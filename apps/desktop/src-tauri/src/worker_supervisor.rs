//! 桌面端 Worker 边车统一看护器（事项 74 · M1/S3 重写）
//! 职责：
//! 1. 仅由主窗口 `sync_worker_session` 经 `/auth/me` 核验主人身份后启动；setup 不再按环境变量自动拉起；
//! 2. 串行处理会话切换、失效、重启、显式重配与退出清理；本地保存私钥/凭证/未决申请，经私有管道只交付一次性短票；
//! 3. 托管进程经单一 Windows Job 挂起创建并分配，正常退出、崩溃、换号、切服与彻底退出均回收整棵托管树；
//! 4. 所有落盘、建 Job、写票、状态上报都在实际提交点复核完整代际；晚到回执零写入、零状态覆盖；
//! 5. 独立 CLI Worker 使用自己的命令行与环境变量，不进入本 Job，也不受桌面退出影响。
//! 6. M1/S5：发布构建只从 `app.path().resource_dir()` 下的固定路径 `worker/node.exe` 与 `worker/worker.mjs` 启动，
//!    先用编译期嵌入的资源清单摘要核对包装清单，再逐文件校验大小与 SHA-256；缺失/损坏仅提示修复，绝不回退 PATH、
//!    仓库相对路径或 `NBOT_NODE_BIN`/`NBOT_WORKER_ENTRY`；调试构建保留开发入口便于本地联调。
//! 边界声明：本模块只做进程与连接托管，不在 Rust 层重写聊天、记忆、工作流或 ACP 业务逻辑。

use crate::worker_job::{
    resolve_executable, spawn_suspended_in_job, ManagedWorker, SpawnSpec,
};
#[path = "worker_execution.rs"]
pub mod worker_execution;

use self::worker_execution::{
    confirmed_pipe_notice, ledger_accept_job, ledger_begin_stop, ledger_finalize_stop_with_proof,
    ledger_mark_finished, ledger_mark_started, reconcile_stop_evidence_entry,
    write_pending_stop_marker, ExecutionClock, LedgerAcceptInput, PermitAction, PermitTracker,
    StopEvidenceContext, StopLedgerStore, SystemExecutionClock, PERMIT_TIMER_POLL_INTERVAL_MS,
};
use crate::worker_pairing::{
    verify_worker_session, HubTransport, PairingError, PairingErrorKind, PairingHooks,
    PairingRuntime, WinHttpTransport,
};
use crate::worker_pipe::{
    encode_job_ack, encode_permit_arm, encode_permit_request, encode_stop_confirmed,
    encode_stop_pending, spawn_pipe_reader, JobAcceptedPayload, PermitFramePayload, PipeEventHandler,
    PipeWriter, RegisteredPayload,
};
use crate::worker_session::{
    derive_worker_ws_url, now_utc_iso, worker_reason, worker_state, ActiveSession, BridgeState,
    BridgeToken, SessionFence, SessionRegistry, SessionVerifyFailure, WorkerSessionEnvelope,
    WorkerSessionSnapshot, WorkerShellStatus,
};
use crate::worker_storage::{
    random_uuid_v4, PartitionStorage, SecretCipher, StorageError, WorkerStorage,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 主窗口可订阅的脱敏状态事件名；载荷字段与 `WorkerShellStatus` 一致。
pub const WORKER_STATUS_EVENT: &str = "nbot:worker-status";
const STALE_WINDOW_MESSAGE: &str = "窗口会话已失效，请刷新页面后重试";
const OWNER_REQUIRED_MESSAGE: &str = "需要主人登录后才能管理这台电脑的本地代理";
/// 开发构建的旧仓库入口候选；发布构建禁止使用（仅 `resolve_worker_entry_default` 的开发路径引用）。
const WORKER_ENTRY_FALLBACK: &str = "../../../packages/worker/dist/cli.js";
/// 随包 Worker 固定相对路径（相对 `app.path().resource_dir()`）；发布构建只允许这两个入口。
pub const BUNDLED_WORKER_NODE_REL: &str = "worker/node.exe";
pub const BUNDLED_WORKER_ENTRY_REL: &str = "worker/worker.mjs";
pub const BUNDLED_WORKER_MANIFEST_REL: &str = "worker/bundle-manifest.json";
/// 组件缺失/损坏时的修复提示（状态 reasonCode 由前端映射通俗文案；该详情用于诊断与测试）。
const BUNDLED_WORKER_REPAIR_HINT: &str = "随包本机代理组件缺失或损坏，请修复或重新安装 NBot 桌面端";

/// 由 `build.rs` 生成的编译期资源清单摘要常量（`BUNDLED_MANIFEST_PRESENT` / `BUNDLED_MANIFEST_SHA256`）。
mod bundled_manifest {
    include!(concat!(env!("OUT_DIR"), "/worker_bundle_manifest.rs"));
}

/// 状态事件接收器（主进程注入 Tauri `emit`，测试注入内存收集器）。
pub type StatusSink = Arc<dyn Fn(WorkerShellStatus) + Send + Sync>;
/// 测试提交点钩子：仅用于在关键阶段挂起并切代验证零副作用。
pub type TestHook = Arc<dyn Fn(&'static str) + Send + Sync>;

/// 托管 Worker 启动方式：生产按随包固定资源（发布）或开发入口（调试）解析；自动化测试可注入固定可执行文件与参数。
#[derive(Clone)]
pub enum WorkerLaunch {
    Default,
    Fixed {
        executable: PathBuf,
        args: Vec<String>,
    },
}

impl std::fmt::Debug for WorkerLaunch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorkerLaunch::Default => write!(f, "WorkerLaunch::Default"),
            WorkerLaunch::Fixed { executable, args } => f
                .debug_struct("WorkerLaunch::Fixed")
                .field("executable", executable)
                .field("args_len", &args.len())
                .finish(),
        }
    }
}

/// 测试挂起钩子集合（生产配置全部为 None）。
#[derive(Clone, Default)]
pub struct SupervisorHooks {
    pub before_spawn: Option<TestHook>,
    pub before_register_commit: Option<TestHook>,
    pub before_ticket_write: Option<TestHook>,
}

/// 看护器配置；`WorkerSupervisor::new()` 使用生产默认值。
#[derive(Clone)]
pub struct WorkerSupervisorConfig {
    pub storage_root: PathBuf,
    pub cipher: Option<Arc<dyn SecretCipher>>,
    pub transport: Arc<dyn HubTransport>,
    pub hostname: String,
    pub hooks: PairingHooks,
    pub supervisor_hooks: SupervisorHooks,
    pub launch: WorkerLaunch,
    pub node_key: Option<String>,
    pub retry_base: Duration,
    pub retry_max: Duration,
    pub status_sink: Option<StatusSink>,
}

impl WorkerSupervisorConfig {
    /// 生产默认：`%LOCALAPPDATA%/com.nbot.desktop/worker`、WinHTTP、系统主机名与退避。
    pub fn production() -> Self {
        let storage_root = production_storage_root(env::var_os("LOCALAPPDATA"));
        let hostname = env::var("COMPUTERNAME")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "desktop".to_string());
        Self {
            storage_root,
            cipher: None,
            transport: Arc::new(WinHttpTransport::new()),
            hostname,
            hooks: PairingHooks::default(),
            supervisor_hooks: SupervisorHooks::default(),
            launch: WorkerLaunch::Default,
            node_key: None,
            retry_base: Duration::from_secs(2),
            retry_max: Duration::from_secs(30),
            status_sink: None,
        }
    }
}

impl Default for WorkerSupervisorConfig {
    fn default() -> Self {
        Self::production()
    }
}

/// 生产存储根（同时决定托管 Worker 的 `cwd` 与 `NBOT_HOME`）：由 `%LOCALAPPDATA%` 推导，
/// 在 Windows 上先归一化可能存在的 `\\?\` 逐字前缀，确保传给子进程的工作目录为标准路径。
fn production_storage_root(local_app_data: Option<std::ffi::OsString>) -> PathBuf {
    local_app_data
        .map(PathBuf::from)
        .map(normalize_windows_path)
        .map(|base| base.join("com.nbot.desktop").join("worker"))
        .unwrap_or_default()
}

struct PendingConnection {
    connection_id: String,
    revision: u64,
}

/// 每个托管 Worker 实例的执行许可/登记运行态（M2/S10）。
struct WorkerExecutionRuntime {
    permit: PermitTracker,
    /// 本进程内观察到 `job.started` 的运行标识（即使落盘失败也用于停止事实判定）。
    observed_started: HashSet<String>,
}

impl WorkerExecutionRuntime {
    fn new() -> Self {
        Self {
            permit: PermitTracker::new(),
            observed_started: HashSet::new(),
        }
    }
}

struct ActiveWorker {
    id: u64,
    fence: SessionFence,
    install_id: String,
    pid: u32,
    writer: Arc<PipeWriter>,
    managed: Arc<ManagedWorker>,
    worker_home: PathBuf,
    pending_connection: Mutex<Option<PendingConnection>>,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
    terminal: std::sync::atomic::AtomicBool,
    execution: Mutex<WorkerExecutionRuntime>,
}

/// 待恢复的停工收口记录：停工阶段账本落盘失败时保留原条目与停止事实，
/// 待锁释放或重连（重新注册）后按同一停止事实重放收口，绝不伪造已停或重复执行。
#[derive(Clone)]
struct PendingStopRecovery {
    partition: PartitionStorage,
    install_id: String,
    connection_id: String,
    reason: String,
    intent_persisted: bool,
    zero_confirmed: bool,
    observed_started: HashSet<String>,
    attempts: u32,
}

/// 执行许可观察口（诊断/测试）：记录当前连接代、首许可/最后获准请求/本机截止与晚到帧计数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionObservation {
    pub connection_id: Option<String>,
    pub armed: bool,
    pub armed_sequence: Option<u64>,
    pub deadline_ms: Option<u64>,
    pub last_granted_request_sent_ms: Option<u64>,
    pub pending_request_sent_ms: Option<u64>,
    pub sealed: bool,
    pub armed_events: u64,
    pub ignored_frames: u64,
    pub last_ignored: Option<&'static str>,
    pub observed_started: Vec<String>,
}

struct SupervisorState {
    status: WorkerShellStatus,
    worker: Option<Arc<ActiveWorker>>,
    start_thread_active: bool,
    start_loop_token: u64,
    desired_run: bool,
    terminal_reason: Option<String>,
    shutdown: bool,
    exit_backoff_idx: u32,
}

#[derive(Clone, Copy)]
enum StartMode {
    Normal,
    Repair,
}

enum SpawnOutcome {
    Started,
    Superseded,
    Terminal(PairingError),
    SpawnFailed {
        reason_code: &'static str,
        detail: String,
    },
}

enum SpawnAttemptError {
    Storage(crate::worker_storage::StorageError),
    Job(crate::worker_job::JobError),
}

struct SupervisorInner {
    storage: WorkerStorage,
    registry: SessionRegistry,
    transport: Arc<dyn HubTransport>,
    hostname: String,
    hooks: PairingHooks,
    test_hooks: SupervisorHooks,
    launch: WorkerLaunch,
    node_key: Option<String>,
    retry_base: Duration,
    retry_max: Duration,
    status_sink: Mutex<Option<StatusSink>>,
    state: Mutex<SupervisorState>,
    lifecycle: Mutex<()>,
    sync_lock: Mutex<()>,
    stop_signal: (Mutex<bool>, Condvar),
    wake_signal: (Mutex<u64>, Condvar),
    worker_seq: AtomicU64,
    /// 随包资源根目录：主进程在 setup 阶段经 `app.path().resource_dir()` 注入。
    resource_root: Mutex<Option<PathBuf>>,
    /// 仅测试/诊断：强制按发布严格策略校验指定资源根与预期清单摘要。
    strict_bundle_override: Mutex<Option<StrictBundleOverride>>,
    /// 执行许可单调时钟（测试可注入假钟；默认系统单调钟）。
    execution_clock: Mutex<Arc<dyn ExecutionClock>>,
    /// 分区级停工账本存取（串行读改写，失败不宣告已停）。
    stop_ledger: StopLedgerStore,
    /// 停工阶段落盘失败后保留的待恢复收口记录（按分区隔离，等待重试/重连收口）。
    pending_stop_recoveries: Mutex<Vec<PendingStopRecovery>>,
    /// 防止补证线程并发重入。
    stop_evidence_running: AtomicBool,
    /// M3/S14：最近一次维护关停的托管 Job 子孙是否确认归零（预停回执只认真实归零，不以状态字段代替）。
    maintenance_job_zero: AtomicBool,
}

#[derive(Clone, Debug)]
struct StrictBundleOverride {
    resource_dir: PathBuf,
    expected_manifest_sha256: String,
}

/// 线程安全的桌面 Worker 看护器；主进程以 Tauri managed state 持有，前端只经窄命令访问。
#[derive(Clone)]
pub struct WorkerSupervisor {
    inner: Arc<SupervisorInner>,
}

impl WorkerSupervisor {
    /// 生产入口：读取 `%LOCALAPPDATA%` 私有目录，使用 WinHTTP 与默认 Node 入口。
    pub fn new() -> Self {
        Self::with_config(WorkerSupervisorConfig::production())
    }

    /// 测试/隔离入口：注入临时存储根、传输替身与测试钩子。
    pub fn with_config(config: WorkerSupervisorConfig) -> Self {
        let storage = match config.cipher {
            Some(cipher) => WorkerStorage::with_cipher(config.storage_root, cipher),
            None => WorkerStorage::new(config.storage_root),
        };
        let inner = SupervisorInner {
            storage,
            registry: SessionRegistry::new(),
            transport: config.transport,
            hostname: crate::worker_session::sanitize_hostname(&config.hostname),
            hooks: config.hooks,
            test_hooks: config.supervisor_hooks,
            launch: config.launch,
            node_key: config.node_key,
            retry_base: config.retry_base,
            retry_max: config.retry_max,
            status_sink: Mutex::new(config.status_sink),
            state: Mutex::new(SupervisorState {
                status: WorkerShellStatus::initial(),
                worker: None,
                start_thread_active: false,
                start_loop_token: 0,
                desired_run: false,
                terminal_reason: None,
                shutdown: false,
                exit_backoff_idx: 0,
            }),
            lifecycle: Mutex::new(()),
            sync_lock: Mutex::new(()),
            stop_signal: (Mutex::new(false), Condvar::new()),
            wake_signal: (Mutex::new(0), Condvar::new()),
            worker_seq: AtomicU64::new(0),
            resource_root: Mutex::new(None),
            strict_bundle_override: Mutex::new(None),
            execution_clock: Mutex::new(Arc::new(SystemExecutionClock::new())),
            stop_ledger: StopLedgerStore::new(),
            pending_stop_recoveries: Mutex::new(Vec::new()),
            stop_evidence_running: AtomicBool::new(false),
            maintenance_job_zero: AtomicBool::new(true),
        };
        Self {
            inner: Arc::new(inner),
        }
    }

    /// 绑定 Tauri 事件出口；只发送脱敏状态 DTO。
    pub fn set_status_sink(&self, sink: StatusSink) {
        if let Ok(mut slot) = self.inner.status_sink.lock() {
            *slot = Some(sink);
        }
    }

    /// 当前脱敏壳状态。
    pub fn status(&self) -> WorkerShellStatus {
        self.inner.status()
    }

    /// 同步当前登录快照并触发核验/配对（新窗口首次调用视为握手，旧窗口句柄随之作废）。
    pub fn sync_worker_session(
        &self,
        snapshot: WorkerSessionSnapshot,
    ) -> Result<WorkerSessionEnvelope, String> {
        self.inner.sync_worker_session(snapshot)
    }

    /// 查询脱敏壳状态；携带当前窗口句柄与单调序号。
    pub fn get_worker_runtime_status(
        &self,
        token: Option<BridgeToken>,
    ) -> Result<WorkerSessionEnvelope, String> {
        self.inner.get_worker_runtime_status(token)
    }

    /// 普通重启：复用同一配对，回收旧 Job 后拉起新 Worker；重复控制收敛到原进程。
    pub fn restart_worker_runtime(
        &self,
        token: Option<BridgeToken>,
    ) -> Result<WorkerSessionEnvelope, String> {
        self.inner.restart_worker_runtime(token)
    }

    /// 主人明确确认后的重新配对/重配入口。
    pub fn confirm_worker_pairing(
        &self,
        token: Option<BridgeToken>,
    ) -> Result<WorkerSessionEnvelope, String> {
        self.inner.confirm_worker_pairing(token)
    }

    /// 退出登录/切服/清本地会话的同步失效通知：立即封旧代并回收托管进程树（断网同样生效）。
    pub fn invalidate_worker_session(
        &self,
        token: Option<BridgeToken>,
        reason: Option<String>,
    ) -> Result<WorkerSessionEnvelope, String> {
        self.inner.invalidate_worker_session(token, reason)
    }

    /// 彻底退出应用：停止 Job、回收进程树并保留密文分区（下次启动重新核验登录）。
    pub fn shutdown(&self) {
        self.inner.shutdown();
    }

    /// 当前托管 Job 活动进程数（诊断/测试用；无托管 Worker 时为 0）。
    pub fn active_hosted_processes(&self) -> Option<u32> {
        self.inner.active_hosted_processes()
    }

    /// M3/S14：维护预停调用 shutdown 后读取真实 Job 子孙归零证据（无托管 Worker 时为 true）。
    pub fn maintenance_job_zero(&self) -> bool {
        self.inner.maintenance_job_zero.load(Ordering::SeqCst)
    }

    /// 当前托管 Worker 主进程 PID（诊断/测试用）。
    pub fn worker_pid(&self) -> Option<u32> {
        let state = self.inner.lock_state();
        state.worker.as_ref().map(|worker| worker.pid)
    }

    /// 测试/诊断辅助：当前窗口句柄与下一序号。
    pub fn current_bridge(&self) -> Option<(String, u64)> {
        self.inner.registry.current_bridge()
    }
}

impl Default for WorkerSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkerSupervisor {
    /// 注入随包资源根目录（主进程 setup 阶段调用 `app.path().resource_dir()`）。
    /// 发布构建只从该固定根解析 `worker/node.exe` 与 `worker/worker.mjs`，忽略 PATH/仓库/环境变量回退。
    pub fn set_resource_dir(&self, resource_dir: PathBuf) {
        if let Ok(mut slot) = self.inner.resource_root.lock() {
            // 发布构建 Tauri `resource_dir()` 可能是 `\\?\C:\...` 逐字路径；入口即归一化，避免传给子进程。
            *slot = Some(normalize_windows_path(resource_dir));
        }
    }

    /// 测试观察口：当前注入的随包资源根目录（用于验证 `\\?\` 逐字前缀在入口即被归一化）。
    #[cfg(test)]
    fn resource_root_for_test(&self) -> Option<PathBuf> {
        self.inner
            .resource_root
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
    }

    /// 仅测试：强制按发布严格策略校验指定资源根与预期清单摘要。
    #[cfg(test)]
    pub fn force_strict_bundle_for_test(
        &self,
        resource_dir: PathBuf,
        expected_manifest_sha256: String,
    ) {
        if let Ok(mut slot) = self.inner.strict_bundle_override.lock() {
            *slot = Some(StrictBundleOverride {
                resource_dir: normalize_windows_path(resource_dir),
                expected_manifest_sha256,
            });
        }
    }

    /// 测试/诊断：注入执行许可单调时钟（假钟）；生产默认系统单调钟，绝不比较墙上时间。
    pub fn set_execution_clock(&self, clock: Arc<dyn ExecutionClock>) {
        if let Ok(mut slot) = self.inner.execution_clock.lock() {
            *slot = clock;
        }
    }

    /// 测试/诊断观察口：当前仍在等待恢复收口的停工记录数（落盘失败后保留的恢复入口）。
    pub fn pending_stop_recovery_count(&self) -> usize {
        self.inner
            .pending_stop_recoveries
            .lock()
            .map(|guard| guard.len())
            .unwrap_or(0)
    }

    /// 测试/诊断观察口：当前托管 Worker 的执行许可状态（连接代、首许可/最后获准请求/本机截止、晚到帧计数）。
    pub fn execution_observation(&self) -> Option<ExecutionObservation> {
        let worker = self.inner.lock_state().worker.clone()?;
        let execution = worker
            .execution
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let permit = &execution.permit;
        Some(ExecutionObservation {
            connection_id: permit.connection_id().map(str::to_string),
            armed: permit.armed(),
            armed_sequence: permit.armed_sequence(),
            deadline_ms: permit.deadline_ms(),
            last_granted_request_sent_ms: permit.last_granted_request_sent_ms(),
            pending_request_sent_ms: permit.pending_request_sent_ms(),
            sealed: permit.is_sealed(),
            armed_events: permit.armed_events(),
            ignored_frames: permit.ignored_frames(),
            last_ignored: permit.last_ignored(),
            observed_started: {
                let mut values: Vec<String> = execution.observed_started.iter().cloned().collect();
                values.sort();
                values
            },
        })
    }

    /// 供开发/诊断复用：解析开发态 Worker 入口（发布构建不得使用；发布只认随包固定路径）。
    pub fn resolve_worker_entry() -> Option<PathBuf> {
        resolve_worker_entry_default()
    }
}

/// 开发态入口解析（`tauri dev` / 调试构建）：支持 `NBOT_WORKER_ENTRY` 覆盖与仓库相对路径；
/// 发布构建的启动路径不调用本函数，只读取 `resource_dir()/worker/worker.mjs`。
fn resolve_worker_entry_default() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("NBOT_WORKER_ENTRY") {
        let candidate = PathBuf::from(explicit);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    let mut candidates = vec![
        // tauri dev 默认工作目录位于 apps/desktop/src-tauri/
        PathBuf::from(WORKER_ENTRY_FALLBACK),
        PathBuf::from("../../packages/worker/dist/cli.js"),
        PathBuf::from("packages/worker/dist/cli.js"),
        PathBuf::from("resources/worker/cli.js"),
    ];
    if let Ok(exe_path) = env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            candidates.push(exe_dir.join("resources").join("worker").join("cli.js"));
            candidates.push(exe_dir.join("worker").join("cli.js"));
        }
    }
    candidates.into_iter().find(|candidate| candidate.exists())
}

/// 严格随包启动结果：固定便携 Node 与单文件 `worker.mjs` 入口。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledWorkerLaunch {
    pub node: PathBuf,
    pub entry: PathBuf,
}

/// 随包资源校验失败分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundleResolveErrorKind {
    ManifestNotEmbedded,
    MissingManifest,
    ManifestDigestMismatch,
    InvalidManifest,
    MissingComponent,
    ComponentDigestMismatch,
}

/// 随包资源校验错误；只携带相对组件名，不含用户目录或凭据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleResolveError {
    pub kind: BundleResolveErrorKind,
    pub component: String,
}

impl BundleResolveError {
    fn new(kind: BundleResolveErrorKind, component: impl Into<String>) -> Self {
        Self {
            kind,
            component: component.into(),
        }
    }

    /// 面向诊断与测试的修复提示；前端状态仍只收到脱敏 reasonCode（`worker_missing`）。
    pub fn repair_detail(&self) -> String {
        format!("{BUNDLED_WORKER_REPAIR_HINT}（{}）", self.component)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleManifest {
    schema_version: u32,
    node: BundleManifestBinary,
    entry: BundleManifestBinary,
    files: Vec<BundleManifestFile>,
}

#[derive(Deserialize)]
struct BundleManifestBinary {
    path: String,
    sha256: String,
    size: u64,
}

#[derive(Deserialize)]
struct BundleManifestFile {
    path: String,
    sha256: String,
    size: u64,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_lower(digest.as_slice())
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_lower(hasher.finalize().as_slice()))
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// 清单路径必须位于 `worker/` 下且只含普通路径段，阻止目录穿越与盘符/UNC 注入。
fn is_safe_bundle_rel_path(value: &str) -> bool {
    if !value.starts_with("worker/") {
        return false;
    }
    let segments: Vec<&str> = value.split('/').collect();
    segments.len() > 1
        && segments.iter().all(|segment| {
            !segment.is_empty()
                && *segment != "."
                && *segment != ".."
                && !segment.contains('\\')
                && !segment.contains(':')
                && !segment.chars().any(|ch| ch.is_control())
        })
}

/// Windows 传统路径长度上限（`MAX_PATH`，按 UTF-16 码元计并包含终止 NUL）。
const WINDOWS_MAX_PATH_UNITS: usize = 260;

/// Windows 逐字（verbatim）路径前缀；Tauri `app.path().resource_dir()` 在 Windows 发布构建中
/// 会返回 `\\?\C:\...` 形式。
const WINDOWS_VERBATIM_PREFIX: &str = r"\\?\";

/// 将 Windows 逐字路径归一化为 `CreateProcessW` 与 Node 可直接识别的传统写法：
/// - `\\?\UNC\server\share\...` → `\\server\share\...`；
/// - `\\?\C:\...` → `C:\...`；
/// - 卷 GUID 等其他逐字形态、畸形 UNC、以及归一化后按 UTF-16 码元达到/超过 260 的路径原样保留，
///   以免超长路径失去逐字前缀后在传统 Win32 API 下失效。
///
/// 该函数是纯字符串变换（便于跨平台单测）；调用方 `normalize_windows_path` 仅在 Windows 上启用。
fn normalize_windows_verbatim_path(path: &str) -> String {
    let Some(rest) = path.strip_prefix(WINDOWS_VERBATIM_PREFIX) else {
        return path.to_string();
    };
    let rest_bytes = rest.as_bytes();
    let candidate = if rest_bytes.len() >= 4 && rest_bytes[..4].eq_ignore_ascii_case(b"UNC\\") {
        let tail = &rest[4..];
        let mut parts = tail.splitn(3, '\\');
        let server = parts.next().unwrap_or_default();
        let share = parts.next().unwrap_or_default();
        if server.is_empty() || share.is_empty() {
            None
        } else {
            Some(format!(r"\\{tail}"))
        }
    } else if rest_bytes.len() >= 3
        && rest_bytes[0].is_ascii_alphabetic()
        && rest_bytes[1] == b':'
        && rest_bytes[2] == b'\\'
    {
        Some(rest.to_string())
    } else {
        None
    };
    match candidate {
        Some(stripped) if stripped.encode_utf16().count() < WINDOWS_MAX_PATH_UNITS => stripped,
        _ => path.to_string(),
    }
}

/// 仅在 Windows 上归一化资源目录等传给子进程的路径；其他平台与无法按 UTF-8 表示的原路径保持不变。
fn normalize_windows_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(text) = path.to_str() {
            let normalized = normalize_windows_verbatim_path(text);
            if normalized != text {
                return PathBuf::from(normalized);
            }
        }
    }
    path
}

fn join_resource_path(resource_dir: &Path, relative: &str) -> PathBuf {
    let mut path = resource_dir.to_path_buf();
    for segment in relative.split('/') {
        path.push(segment);
    }
    path
}

/// S14：供安装后校验与维护流程复用同一编入摘要口径，核对安装目录内随包 Worker 资源完整性。
pub fn verify_bundled_resources_at(resource_dir: &Path) -> Result<(), BundleResolveError> {
    if !bundled_manifest::BUNDLED_MANIFEST_PRESENT
        || bundled_manifest::BUNDLED_MANIFEST_SHA256.is_empty()
    {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::ManifestNotEmbedded,
            "发布构建未嵌入资源清单摘要",
        ));
    }
    resolve_bundled_worker_launch(resource_dir, bundled_manifest::BUNDLED_MANIFEST_SHA256)
        .map(|_| ())
}

/// 发布版严格解析随包 Worker（固定 `worker/node.exe` + `worker/worker.mjs`）：
/// 1. 校验编译期嵌入的清单摘要与磁盘 `worker/bundle-manifest.json` 一致（防止清单与文件一起被替换）；
/// 2. 解析清单，要求 schemaVersion=1、固定 node/entry 路径且列入 files；
/// 3. 逐文件核对普通文件存在、大小与 SHA-256；任何缺失或损坏返回 `BundleResolveError`，不做任何回退查找。
pub fn resolve_bundled_worker_launch(
    resource_dir: &Path,
    expected_manifest_sha256: &str,
) -> Result<BundledWorkerLaunch, BundleResolveError> {
    // 无论来自 Tauri 资源目录还是维护工具传入的安装目录，入口先归一化逐字路径，
    // 确保后续返回的 node.exe 与 worker.mjs 都是标准 Windows 路径（超长路径保留 `\\?\`）。
    let normalized_resource_dir = normalize_windows_path(resource_dir.to_path_buf());
    let resource_dir = normalized_resource_dir.as_path();
    if !is_valid_sha256_hex(expected_manifest_sha256) {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::ManifestNotEmbedded,
            "编译期资源清单摘要不可用",
        ));
    }
    if !resource_dir.is_dir() {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::MissingManifest,
            "随包资源目录不可用",
        ));
    }
    let manifest_path = join_resource_path(resource_dir, BUNDLED_WORKER_MANIFEST_REL);
    let manifest_bytes = match fs::read(&manifest_path) {
        Ok(bytes) => bytes,
        Err(_) => {
            return Err(BundleResolveError::new(
                BundleResolveErrorKind::MissingManifest,
                BUNDLED_WORKER_MANIFEST_REL,
            ))
        }
    };
    if !sha256_hex(&manifest_bytes).eq_ignore_ascii_case(expected_manifest_sha256) {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::ManifestDigestMismatch,
            BUNDLED_WORKER_MANIFEST_REL,
        ));
    }
    let manifest: BundleManifest = serde_json::from_slice(&manifest_bytes).map_err(|_| {
        BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            BUNDLED_WORKER_MANIFEST_REL,
        )
    })?;
    if manifest.schema_version != 1 {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            "资源清单版本不受支持",
        ));
    }
    if manifest.node.path != BUNDLED_WORKER_NODE_REL
        || manifest.entry.path != BUNDLED_WORKER_ENTRY_REL
    {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            "资源清单固定入口路径非法",
        ));
    }
    if !is_valid_sha256_hex(&manifest.node.sha256)
        || !is_valid_sha256_hex(&manifest.entry.sha256)
    {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            "资源清单固定入口摘要非法",
        ));
    }
    if manifest.files.is_empty() {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            "资源清单文件列表为空",
        ));
    }

    let mut has_node = false;
    let mut has_entry = false;
    for file in &manifest.files {
        if !is_safe_bundle_rel_path(&file.path) || !is_valid_sha256_hex(&file.sha256) {
            return Err(BundleResolveError::new(
                BundleResolveErrorKind::InvalidManifest,
                format!("资源清单条目非法：{}", file.path),
            ));
        }
        if file.path == BUNDLED_WORKER_NODE_REL {
            has_node = true;
            if file.size != manifest.node.size
                || !file.sha256.eq_ignore_ascii_case(&manifest.node.sha256)
            {
                return Err(BundleResolveError::new(
                    BundleResolveErrorKind::InvalidManifest,
                    BUNDLED_WORKER_NODE_REL,
                ));
            }
        }
        if file.path == BUNDLED_WORKER_ENTRY_REL {
            has_entry = true;
            if file.size != manifest.entry.size
                || !file.sha256.eq_ignore_ascii_case(&manifest.entry.sha256)
            {
                return Err(BundleResolveError::new(
                    BundleResolveErrorKind::InvalidManifest,
                    BUNDLED_WORKER_ENTRY_REL,
                ));
            }
        }
        let disk_path = join_resource_path(resource_dir, &file.path);
        let metadata = match fs::metadata(&disk_path) {
            Ok(metadata) if metadata.is_file() => metadata,
            _ => {
                return Err(BundleResolveError::new(
                    BundleResolveErrorKind::MissingComponent,
                    file.path.clone(),
                ))
            }
        };
        if metadata.len() != file.size {
            return Err(BundleResolveError::new(
                BundleResolveErrorKind::ComponentDigestMismatch,
                file.path.clone(),
            ));
        }
        let actual_sha = sha256_file(&disk_path).map_err(|_| {
            BundleResolveError::new(BundleResolveErrorKind::MissingComponent, file.path.clone())
        })?;
        if !actual_sha.eq_ignore_ascii_case(&file.sha256) {
            return Err(BundleResolveError::new(
                BundleResolveErrorKind::ComponentDigestMismatch,
                file.path.clone(),
            ));
        }
    }
    if !has_node {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            BUNDLED_WORKER_NODE_REL,
        ));
    }
    if !has_entry {
        return Err(BundleResolveError::new(
            BundleResolveErrorKind::InvalidManifest,
            BUNDLED_WORKER_ENTRY_REL,
        ));
    }
    Ok(BundledWorkerLaunch {
        node: join_resource_path(resource_dir, BUNDLED_WORKER_NODE_REL),
        entry: join_resource_path(resource_dir, BUNDLED_WORKER_ENTRY_REL),
    })
}

/// 停工账本写入的有界重试：先吸收短暂共享冲突（原子替换层另有退避），
/// 仍失败则保留原条目并交由待恢复记录在重连/重试时重新收口，绝不吞掉错误或伪造已停。
fn retry_stop_ledger<T>(mut op: impl FnMut() -> Result<T, StorageError>) -> Result<T, StorageError> {
    let mut attempt = 0u32;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(error) => {
                if attempt >= 1 {
                    return Err(error);
                }
                attempt += 1;
                thread::sleep(Duration::from_millis(40));
            }
        }
    }
}

impl SupervisorInner {
    fn lock_state(&self) -> std::sync::MutexGuard<'_, SupervisorState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 解析默认 Worker 启动方式：
    /// - 测试强制严格策略或发布构建：只允许固定随包资源（按编译期清单摘要校验），缺失/损坏即失败并提示修复；
    ///   绝不读取 PATH、`NBOT_NODE_BIN`、`NBOT_WORKER_ENTRY` 或仓库相对路径；
    /// - 调试构建：保留既有开发候选（环境变量覆盖 + 仓库 `dist/cli.js` + PATH `node`），便于本地联调。
    fn resolve_default_worker_launch(&self) -> Result<BundledWorkerLaunch, (&'static str, String)> {
        if let Some(override_policy) = self
            .strict_bundle_override
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
        {
            return resolve_bundled_worker_launch(
                &override_policy.resource_dir,
                &override_policy.expected_manifest_sha256,
            )
            .map_err(|error| (worker_reason::WORKER_MISSING, error.repair_detail()));
        }
        if !cfg!(debug_assertions) {
            let resource_dir = self
                .resource_root
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            let Some(resource_dir) = resource_dir else {
                return Err((
                    worker_reason::WORKER_MISSING,
                    format!("{BUNDLED_WORKER_REPAIR_HINT}（未取得随包资源目录）"),
                ));
            };
            if !bundled_manifest::BUNDLED_MANIFEST_PRESENT
                || bundled_manifest::BUNDLED_MANIFEST_SHA256.is_empty()
            {
                return Err((
                    worker_reason::WORKER_MISSING,
                    format!("{BUNDLED_WORKER_REPAIR_HINT}（发布构建未嵌入资源清单摘要）"),
                ));
            }
            return resolve_bundled_worker_launch(
                &resource_dir,
                bundled_manifest::BUNDLED_MANIFEST_SHA256,
            )
            .map_err(|error| (worker_reason::WORKER_MISSING, error.repair_detail()));
        }
        // 以下仅调试构建可达：保持既有开发入口与环境变量覆盖；独立 CLI 进程不经过本函数。
        let node_raw = env::var("NBOT_NODE_BIN")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "node".to_string());
        let node = match resolve_executable(node_raw.trim()) {
            Ok(path) => path,
            Err(_) => {
                return Err((
                    worker_reason::WORKER_SPAWN_FAILED,
                    "未找到可用的 Node 运行环境".to_string(),
                ))
            }
        };
        let entry = resolve_worker_entry_default().ok_or_else(|| {
            (
                worker_reason::WORKER_MISSING,
                "未找到本地 Worker 构建入口".to_string(),
            )
        })?;
        Ok(BundledWorkerLaunch { node, entry })
    }

    fn status(&self) -> WorkerShellStatus {
        self.lock_state().status.clone()
    }

    fn emit_status(&self, status: &WorkerShellStatus) {
        if let Ok(guard) = self.status_sink.lock() {
            if let Some(sink) = guard.as_ref() {
                sink(status.clone());
            }
        }
    }

    fn storage_ready(&self) -> bool {
        !self.storage.root().as_os_str().is_empty()
    }

    fn partition_for(&self, fence: &SessionFence) -> PartitionStorage {
        self.storage.partition(&fence.base, &fence.user_id)
    }

    fn envelope_with(
        &self,
        status: WorkerShellStatus,
        fallback_handle: &str,
        fallback_sequence: u64,
    ) -> WorkerSessionEnvelope {
        match self.registry.current_bridge() {
            Some((handle, _)) if handle == fallback_handle => {
                WorkerSessionEnvelope::new(status, handle, fallback_sequence)
            }
            Some((handle, next)) => WorkerSessionEnvelope::new(status, handle, next),
            None => WorkerSessionEnvelope::new(status, String::new(), 0),
        }
    }

    fn advance_bridge(
        &self,
        token: Option<&BridgeToken>,
        allow_new_handle: bool,
    ) -> Result<(String, u64), String> {
        self.registry
            .with_write(|state| match token {
                Some(token) => match state.bridge.as_mut() {
                    Some(bridge)
                        if bridge.handle == token.handle
                            && bridge.next_sequence == token.sequence =>
                    {
                        bridge.next_sequence = bridge.next_sequence.saturating_add(1);
                        Ok((bridge.handle.clone(), bridge.next_sequence))
                    }
                    _ => Err(()),
                },
                None if allow_new_handle => {
                    let handle = random_uuid_v4().map_err(|_| ())?;
                    state.bridge = Some(BridgeState {
                        handle: handle.clone(),
                        next_sequence: 1,
                    });
                    Ok((handle, 1))
                }
                None => Err(()),
            })
            .map_err(|_| STALE_WINDOW_MESSAGE.to_string())
    }

    fn notify_wake(&self) {
        if let Ok(mut generation) = self.wake_signal.0.lock() {
            *generation = generation.wrapping_add(1);
            self.wake_signal.1.notify_all();
        }
    }

    fn wait_interruptible(&self, wait: Duration, fence: &SessionFence, token: u64) -> bool {
        let deadline = Instant::now() + wait;
        loop {
            if !self.start_loop_should_continue(fence, token) {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return true;
            }
            let step = (deadline - now).min(Duration::from_millis(100));
            let guard = self
                .wake_signal
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _ = self.wake_signal.1.wait_timeout(guard, step);
        }
    }

    fn start_loop_should_continue(&self, fence: &SessionFence, token: u64) -> bool {
        if !self.registry.is_current(fence) {
            return false;
        }
        let state = self.lock_state();
        !state.shutdown
            && state.start_thread_active
            && state.start_loop_token == token
            && state.desired_run
            && state.terminal_reason.is_none()
            && state.worker.is_none()
    }

    /// 停止一个已从状态中取出的托管 Worker：封执行门 → 落盘停工意图 → 终止 Job 进程树并等待归零 →
    /// 仅在真实活动进程归零后写停止事实；落盘失败时保留原账本与停止事实，等待有界重试或重连重新收口。
    /// 最后关闭管道读句柄（读线程随进程退出自行收尾）。
    fn stop_taken_worker(&self, worker: &Arc<ActiveWorker>, reason: &str) {
        worker.terminal.store(true, Ordering::SeqCst);
        let partition = self.partition_for(&worker.fence);
        let (connection_id, observed_started) = {
            let mut execution = worker
                .execution
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            execution.permit.seal("stopped");
            (
                execution
                    .permit
                    .connection_id()
                    .map(str::to_string)
                    .unwrap_or_default(),
                execution.observed_started.clone(),
            )
        };
        let mut intent_persisted = false;
        if !connection_id.is_empty() {
            let now = now_utc_iso();
            intent_persisted = retry_stop_ledger(|| {
                ledger_begin_stop(
                    &self.stop_ledger,
                    &partition,
                    &worker.install_id,
                    &connection_id,
                    reason,
                    &now,
                )
            })
            .is_ok();
        }
        // 先封私有管道写端，再终止 Job 内整棵进程树并等待活动进程归零；只影响本 Job。
        worker.writer.close();
        let _ = worker.managed.terminate_and_wait(Duration::from_secs(5));
        let zero = worker
            .managed
            .active_processes()
            .map(|count| count == 0)
            .unwrap_or(false);
        if reason == "shutdown" {
            self.maintenance_job_zero.store(zero, Ordering::SeqCst);
        }
        if !connection_id.is_empty() {
            let now = now_utc_iso();
            let finalized = self.complete_stop_finalize(
                &partition,
                &worker.worker_home,
                &worker.install_id,
                &connection_id,
                reason,
                intent_persisted,
                zero,
                &observed_started,
                &now,
            );
            match finalized {
                Ok(()) => self.remove_pending_stop_recovery(
                    &partition,
                    &worker.install_id,
                    &connection_id,
                ),
                Err(_) => {
                    // 账本落盘失败：保留原条目与本次停止事实（含是否已确认归零），等待锁释放/重连后重放。
                    self.remember_pending_stop_recovery(PendingStopRecovery {
                        partition: partition.clone(),
                        install_id: worker.install_id.clone(),
                        connection_id: connection_id.clone(),
                        reason: reason.to_string(),
                        intent_persisted,
                        zero_confirmed: zero,
                        observed_started: observed_started.clone(),
                        attempts: 1,
                    });
                }
            }
        }
        // 读线程句柄保留在 ActiveWorker 中，随 Arc 释放自动分离；其后续票据写入因代际不符被拒绝。
        let _ = worker.reader_handle.lock().map(|mut slot| slot.take());
    }

    /// 完成一次停工收口：意图未落盘时先补写意图，再在真实归零证明下写入停止事实；
    /// 任一步失败都返回错误，由调用方保留待恢复记录，绝不伪造已停。
    fn complete_stop_finalize(
        &self,
        partition: &PartitionStorage,
        worker_home: &Path,
        install_id: &str,
        connection_id: &str,
        reason: &str,
        intent_persisted: bool,
        zero_confirmed: bool,
        observed_started: &HashSet<String>,
        now_iso: &str,
    ) -> Result<(), StorageError> {
        if connection_id.is_empty() {
            return Ok(());
        }
        if !intent_persisted {
            retry_stop_ledger(|| {
                ledger_begin_stop(
                    &self.stop_ledger,
                    partition,
                    install_id,
                    connection_id,
                    reason,
                    now_iso,
                )
            })?;
        }
        retry_stop_ledger(|| {
            ledger_finalize_stop_with_proof(
                &self.stop_ledger,
                partition,
                worker_home,
                install_id,
                connection_id,
                observed_started,
                zero_confirmed,
                now_iso,
            )
        })?;
        Ok(())
    }

    fn remember_pending_stop_recovery(&self, record: PendingStopRecovery) {
        let mut guard = self
            .pending_stop_recoveries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = guard.iter_mut().find(|item| {
            item.partition.dir() == record.partition.dir()
                && item.install_id == record.install_id
                && item.connection_id == record.connection_id
        }) {
            *existing = record;
        } else {
            guard.push(record);
        }
    }

    fn remove_pending_stop_recovery(
        &self,
        partition: &PartitionStorage,
        install_id: &str,
        connection_id: &str,
    ) {
        let mut guard = self
            .pending_stop_recoveries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|item| {
            !(item.partition.dir() == partition.dir()
                && item.install_id == install_id
                && item.connection_id == connection_id)
        });
    }

    /// 重连注册后的重新收口：先重放本分区待恢复记录（保留原归零证据与观察到的开始事实），
    /// 再把旧连接遗留且已无归零证明的活动条目显式收敛为 unknown（绝不伪造已停或产生可上报证据）。
    fn recover_pending_stop_state(
        &self,
        partition: &PartitionStorage,
        install_id: &str,
        current_connection_id: Option<&str>,
        now_iso: &str,
    ) {
        let pending: Vec<PendingStopRecovery> = {
            let guard = self
                .pending_stop_recoveries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .iter()
                .filter(|item| item.partition.dir() == partition.dir() && item.install_id == install_id)
                .cloned()
                .collect()
        };
        let protected_connections: HashSet<String> = pending
            .iter()
            .map(|item| item.connection_id.clone())
            .collect();
        for record in pending {
            let worker_home = record.partition.worker_home();
            let outcome = self.complete_stop_finalize(
                &record.partition,
                &worker_home,
                &record.install_id,
                &record.connection_id,
                &record.reason,
                record.intent_persisted,
                record.zero_confirmed,
                &record.observed_started,
                now_iso,
            );
            if outcome.is_ok() {
                self.remove_pending_stop_recovery(
                    &record.partition,
                    &record.install_id,
                    &record.connection_id,
                );
            } else {
                let mut guard = self
                    .pending_stop_recoveries
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(item) = guard.iter_mut().find(|item| {
                    item.partition.dir() == record.partition.dir()
                        && item.install_id == record.install_id
                        && item.connection_id == record.connection_id
                }) {
                    item.attempts = item.attempts.saturating_add(1);
                }
            }
        }
        let Some(current_connection) = current_connection_id else {
            return;
        };
        let Ok(snapshot) = retry_stop_ledger(|| self.stop_ledger.snapshot(partition)) else {
            return;
        };
        for entry in snapshot.entries.iter().filter(|entry| {
            entry.install_id == install_id
                && entry.connection_id != current_connection
                && !protected_connections.contains(&entry.connection_id)
                && entry.is_active_for_stop()
        }) {
            // 已显式留在 unknown 且无归零时间的旧条目保持原样，不重复改写。
            if entry.stop_zero_at.is_none()
                && entry.outcome.as_deref() == Some("unknown")
                && entry.last_error.as_deref() == Some("stop_zero_unconfirmed")
            {
                continue;
            }
            let _ = retry_stop_ledger(|| {
                ledger_finalize_stop_with_proof(
                    &self.stop_ledger,
                    partition,
                    &partition.worker_home(),
                    install_id,
                    &entry.connection_id,
                    &HashSet::new(),
                    false,
                    now_iso,
                )
            });
        }
    }

    /// 当前单调时钟读数（毫秒）；只读取注入的单调钟，从不比较墙上时间。
    fn execution_now_ms(&self) -> u64 {
        self.execution_clock
            .lock()
            .ok()
            .map(|clock| clock.now_ms())
            .unwrap_or(0)
    }

    fn current_worker(&self, worker_id: u64) -> Option<Arc<ActiveWorker>> {
        let state = self.lock_state();
        match state.worker.as_ref() {
            Some(worker) if worker.id == worker_id => Some(Arc::clone(worker)),
            _ => None,
        }
    }

    /// 处理 Hub 转发的执行许可挑战：校验连接代/序号后经私有管道下发 `permit.request`。
    fn handle_permit_challenge(
        self: &Arc<Self>,
        worker_id: u64,
        fence: &SessionFence,
        install_id: &str,
        payload: PermitFramePayload,
        writer: &PipeWriter,
    ) {
        let Some(worker) = self.current_worker(worker_id) else {
            return;
        };
        if worker.install_id != install_id || !self.registry.is_current(fence) {
            return;
        }
        let now_ms = self.execution_now_ms();
        let action = {
            let mut execution = worker
                .execution
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            execution.permit.on_challenge(
                &payload.connection_id,
                payload.sequence,
                &payload.challenge_id,
                payload.expires_in_ms,
                now_ms,
            )
        };
        match action {
            PermitAction::SendRequest {
                connection_id,
                sequence,
                challenge_id,
                ..
            } => {
                if let Ok(line) = encode_permit_request(&connection_id, sequence, &challenge_id) {
                    let _ = writer.write_line(&line);
                }
            }
            PermitAction::Expired { .. } => self.expire_worker_permit(worker_id, fence),
            _ => {}
        }
    }

    /// 处理 Hub 转发的执行许可授予：仅在当前连接代、当前序号且严格早于本机截止时武装执行门。
    fn handle_permit_granted(
        self: &Arc<Self>,
        worker_id: u64,
        fence: &SessionFence,
        install_id: &str,
        payload: PermitFramePayload,
        writer: &PipeWriter,
    ) {
        let Some(worker) = self.current_worker(worker_id) else {
            return;
        };
        if worker.install_id != install_id || !self.registry.is_current(fence) {
            return;
        }
        let now_ms = self.execution_now_ms();
        let action = {
            let mut execution = worker
                .execution
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            execution.permit.on_granted(
                &payload.connection_id,
                payload.sequence,
                &payload.challenge_id,
                payload.expires_in_ms,
                now_ms,
            )
        };
        match action {
            PermitAction::Arm {
                connection_id,
                sequence,
                challenge_id,
                remaining_ms,
                ..
            } => {
                if let Ok(line) =
                    encode_permit_arm(&connection_id, sequence, &challenge_id, remaining_ms)
                {
                    let _ = writer.write_line(&line);
                }
            }
            PermitAction::Expired { .. } => self.expire_worker_permit(worker_id, fence),
            _ => {}
        }
    }

    /// 执行前登记：只在当前代际、当前连接且执行门已武装时持久落盘并回 `job.ack`。
    fn handle_job_accepted(
        &self,
        worker_id: u64,
        fence: &SessionFence,
        install_id: &str,
        payload: JobAcceptedPayload,
        writer: &PipeWriter,
    ) {
        let Some(worker) = self.current_worker(worker_id) else {
            return;
        };
        if worker.install_id != install_id || !self.registry.is_current(fence) {
            return;
        }
        let now_ms = self.execution_now_ms();
        let connection_id = {
            let execution = worker
                .execution
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if execution.permit.gate_open_at(now_ms) && execution.permit.connection_id().is_some() {
                execution.permit.connection_id().map(str::to_string)
            } else {
                None
            }
        };
        let ok = match connection_id {
            Some(connection_id) => {
                let partition = self.partition_for(fence);
                let input = LedgerAcceptInput {
                    install_id: &worker.install_id,
                    connection_id: &connection_id,
                    receipt_store_id: &payload.receipt_store_id,
                    session_id: &payload.session_id,
                    client_msg_id: &payload.client_msg_id,
                    dispatch_seq: &payload.dispatch_seq,
                    run_id: &payload.run_id,
                    stop_epoch: &payload.stop_epoch,
                };
                ledger_accept_job(&self.stop_ledger, &partition, &input, &now_utc_iso()).is_ok()
            }
            None => false,
        };
        if let Ok(line) = encode_job_ack(&payload.run_id, ok) {
            let _ = writer.write_line(&line);
        }
    }

    /// 开始执行证明：持久记录 `startedAt`，并在内存中保留观察结果供本次停止判定使用。
    fn handle_job_started(&self, worker_id: u64, fence: &SessionFence, install_id: &str, run_id: &str) {
        let Some(worker) = self.current_worker(worker_id) else {
            return;
        };
        if worker.install_id != install_id || !self.registry.is_current(fence) {
            return;
        }
        {
            let mut execution = worker
                .execution
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            execution.observed_started.insert(run_id.to_string());
        }
        let partition = self.partition_for(fence);
        let _ = ledger_mark_started(
            &self.stop_ledger,
            &partition,
            &worker.install_id,
            run_id,
            &now_utc_iso(),
        );
    }

    /// 本轮自然结束：记录完成事实；停止流程中的条目保留停止阶段，等待进程归零后统一封口。
    fn handle_job_finished(
        &self,
        worker_id: u64,
        fence: &SessionFence,
        install_id: &str,
        run_id: &str,
        outcome: &str,
    ) {
        let Some(worker) = self.current_worker(worker_id) else {
            return;
        };
        if worker.install_id != install_id || !self.registry.is_current(fence) {
            return;
        }
        let partition = self.partition_for(fence);
        let _ = ledger_mark_finished(
            &self.stop_ledger,
            &partition,
            &worker.install_id,
            run_id,
            outcome,
            &now_utc_iso(),
        );
    }

    /// 定时检查当前托管 Worker 的本机执行许可截止；返回 false 表示检查线程应退出。
    fn check_worker_permit_deadline(self: &Arc<Self>, worker_id: u64, fence: &SessionFence) -> bool {
        if !self.registry.is_current(fence) {
            return false;
        }
        let worker = {
            let state = self.lock_state();
            match state.worker.as_ref() {
                Some(worker) if worker.id == worker_id && !state.shutdown => Some(Arc::clone(worker)),
                _ => None,
            }
        };
        let Some(worker) = worker else {
            return false;
        };
        let now_ms = self.execution_now_ms();
        let expired = {
            let mut execution = worker
                .execution
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            matches!(execution.permit.check_deadline(now_ms), Some(PermitAction::Expired { .. }))
        };
        if expired {
            self.expire_worker_permit(worker_id, fence);
            return false;
        }
        true
    }

    /// 到期封代：立即停止当前 Job 进程树并落盘停止事实，随后按退避重新拉起（新票/新连接代）。
    fn expire_worker_permit(self: &Arc<Self>, worker_id: u64, fence: &SessionFence) {
        let (taken, delay) = self.take_worker_for_stop(worker_id, fence, worker_reason::PERMIT_EXPIRED);
        let Some(worker) = taken else {
            return;
        };
        self.stop_taken_worker(&worker, "permit_expired");
        drop(worker);
        self.restart_after_stop(fence, delay);
    }

    /// 连接真实关闭/管道断开：不等待到期，立即封代停 Job 并落盘停止事实。
    fn handle_worker_connection_lost(self: &Arc<Self>, worker_id: u64, fence: &SessionFence) {
        let (taken, delay) = self.take_worker_for_stop(worker_id, fence, worker_reason::CONNECTION_LOST);
        let Some(worker) = taken else {
            return;
        };
        self.stop_taken_worker(&worker, "connection_lost");
        drop(worker);
        self.restart_after_stop(fence, delay);
    }

    /// 原子取出当前托管 Worker 并更新离线状态/退避计数；终态或已停机时不做任何事。
    fn take_worker_for_stop(
        &self,
        worker_id: u64,
        fence: &SessionFence,
        reason_code: &str,
    ) -> (Option<Arc<ActiveWorker>>, Duration) {
        let base = self.retry_base;
        let max = self.retry_max;
        let outcome = self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown || state.worker.as_ref().map(|worker| worker.id) != Some(worker_id) {
                return None;
            }
            if state.terminal_reason.is_some() {
                return None;
            }
            let worker = state.worker.take();
            state.status.connection_id = None;
            state.status.state = worker_state::OFFLINE.to_string();
            state.status.reason_code = Some(reason_code.to_string());
            let status = state.status.clone();
            self.emit_status(&status);
            let idx = state.exit_backoff_idx;
            state.exit_backoff_idx = idx.saturating_add(1);
            let delay = base.saturating_mul(1u32 << idx.min(5)).min(max);
            Some((worker, delay))
        });
        match outcome {
            Some(Some(pair)) => pair,
            _ => (None, Duration::ZERO),
        }
    }

    /// 停止后按退避重新拉起：仅在仍希望运行、非终态、未停机且当前没有 Worker 时调度。
    fn restart_after_stop(self: &Arc<Self>, fence: &SessionFence, delay: Duration) {
        let should_restart = {
            if !self.registry.is_current(fence) {
                return;
            }
            let state = self.lock_state();
            !state.shutdown
                && state.desired_run
                && state.terminal_reason.is_none()
                && state.worker.is_none()
                && !state.start_thread_active
        };
        if should_restart {
            self.schedule_start(fence.clone(), delay, StartMode::Normal);
        }
    }

    /// 注册确认后：通知 Worker 待补证会话集，并异步尝试补交停工证据（只用当前新 sid 与原安装证明）。
    fn schedule_stop_evidence_reconcile(self: &Arc<Self>, worker_id: u64, fence: SessionFence) {
        if self.stop_evidence_running.swap(true, Ordering::SeqCst) {
            return;
        }
        let inner = Arc::clone(self);
        thread::spawn(move || {
            inner.run_stop_evidence_reconcile(worker_id, &fence);
            inner.stop_evidence_running.store(false, Ordering::SeqCst);
        });
    }

    fn run_stop_evidence_reconcile(&self, worker_id: u64, fence: &SessionFence) {
        if fence.role != "owner" || !self.registry.is_current(fence) {
            return;
        }
        let Some(current_fence) = self.registry.current_fence() else {
            return;
        };
        if current_fence.install_id.as_deref() != Some(fence.install_id.as_deref().unwrap_or("")) {
            return;
        }
        let Some(install_id) = current_fence.install_id.clone() else {
            return;
        };
        let partition = self.partition_for(&current_fence);
        let current_connection_id = self.current_worker(worker_id).and_then(|worker| {
            worker
                .execution
                .lock()
                .ok()
                .and_then(|execution| execution.permit.connection_id().map(str::to_string))
        });
        // 先重放停工阶段落盘失败留下的待恢复条目，再筛选待补证条目统一提交。
        self.recover_pending_stop_state(
            &partition,
            &install_id,
            current_connection_id.as_deref(),
            &now_utc_iso(),
        );
        let record = match retry_stop_ledger(|| self.stop_ledger.snapshot(&partition)) {
            Ok(record) => record,
            Err(_) => return,
        };
        let pending: Vec<String> = record
            .entries
            .iter()
            .filter(|entry| entry.install_id == install_id && entry.needs_evidence())
            .map(|entry| entry.run_id.clone())
            .collect();
        if pending.is_empty() {
            let _ = write_pending_stop_marker(
                &self.stop_ledger,
                &partition,
                &partition.worker_home(),
            );
            return;
        }
        // 先按固定顺序告知当前 Worker 哪些会话仍待补证（不得用普通 abort_ack 代替），再逐条补交并通知确认。
        let mut pending_sessions: Vec<String> = record
            .entries
            .iter()
            .filter(|entry| entry.install_id == install_id && entry.needs_evidence())
            .map(|entry| entry.session_id.clone())
            .collect();
        pending_sessions.sort();
        pending_sessions.dedup();
        if let Some(worker) = self.current_worker(worker_id) {
            if let Ok(line) = encode_stop_pending(&pending_sessions) {
                let _ = worker.writer.write_line(&line);
            }
        }
        // 设备凭证与安装私钥都从受保护分区回读；缺失/撤销/换发不匹配一律不补证。
        let credential = match partition.load_credential() {
            Ok(Some(record)) => record,
            _ => return,
        };
        let Some(credential_secret) = credential.credential.clone() else {
            return;
        };
        if credential.is_revoked()
            || credential.install_id != install_id
            || credential.data_epoch != current_fence.data_epoch
        {
            return;
        }
        let Ok(Some(signing_key)) = partition.load_signing_key() else {
            return;
        };
        let Some(session) = self.registry.session_for_fence(&current_fence) else {
            return;
        };
        let worker_home = partition.worker_home();
        let context = StopEvidenceContext {
            partition: &partition,
            worker_home: &worker_home,
            install_id: &install_id,
            access_token: &session.access_token,
            fence: &current_fence,
            credential_secret: &credential_secret,
            credential_revision: credential.revision,
            signing_key: &signing_key,
            transport: self.transport.as_ref(),
            store: &self.stop_ledger,
        };
        for run_id in pending {
            if !self.registry.is_current(&current_fence) {
                break;
            }
            let step = reconcile_stop_evidence_entry(&context, &run_id);
            if let Some((session_id, stop_epoch, outcome)) = confirmed_pipe_notice(&step) {
                self.notify_worker_stop_confirmed(worker_id, &session_id, &stop_epoch, &outcome);
            }
        }
        let _ = write_pending_stop_marker(&self.stop_ledger, &partition, &worker_home);
    }

    fn notify_worker_stop_confirmed(
        &self,
        worker_id: u64,
        session_id: &str,
        stop_epoch: &str,
        outcome: &str,
    ) {
        let Some(worker) = self.current_worker(worker_id) else {
            return;
        };
        if let Ok(line) = encode_stop_confirmed(session_id, stop_epoch, outcome) {
            let _ = worker.writer.write_line(&line);
        }
    }

    fn seal_session_keep_bridge(&self, reason: &str) -> Option<Arc<ActiveWorker>> {
        self.registry.with_write(|registry| {
            registry.generation = registry.generation.saturating_add(1);
            registry.session = None;
            let generation = registry.generation;
            let mut state = self.lock_state();
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            state.start_thread_active = false;
            state.desired_run = false;
            state.terminal_reason = None;
            let worker = state.worker.take();
            let status = WorkerShellStatus::needs_owner(generation, reason);
            state.status = status.clone();
            self.emit_status(&status);
            worker
        })
    }

    fn seal_for_new_identity(&self) -> (u64, Option<Arc<ActiveWorker>>) {
        self.registry.with_write(|registry| {
            registry.generation = registry.generation.saturating_add(1);
            registry.session = None;
            let generation = registry.generation;
            let mut state = self.lock_state();
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            state.start_thread_active = false;
            state.desired_run = false;
            state.terminal_reason = None;
            let worker = state.worker.take();
            let status = WorkerShellStatus {
                generation,
                install_id: None,
                connection_id: None,
                state: worker_state::CHECKING.to_string(),
                reason_code: None,
                last_confirmed_at: None,
            };
            state.status = status.clone();
            self.emit_status(&status);
            (generation, worker)
        })
    }

    fn update_renewal_offline(&self, fence: &SessionFence, reason: &str) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.status.generation != fence.generation {
                return;
            }
            // 在线态由托管 Worker 的真实注册确认决定；这里只做续期核验的瞬时网络提示，
            // 不把已在线 Worker 改成离线（否则后续续期成功也没有路径恢复在线）。
            if state.status.state == worker_state::ONLINE {
                return;
            }
            state.status.state = worker_state::OFFLINE.to_string();
            state.status.reason_code = Some(reason.to_string());
            state.status.connection_id = None;
            let status = state.status.clone();
            self.emit_status(&status);
        });
    }

    fn ensure_running_if_idle(self: &Arc<Self>, fence: &SessionFence) {
        let should_start = {
            if !self.registry.is_current(fence) {
                return;
            }
            let state = self.lock_state();
            state.desired_run
                && state.terminal_reason.is_none()
                && state.worker.is_none()
                && !state.start_thread_active
        };
        if should_start {
            self.schedule_start(fence.clone(), Duration::ZERO, StartMode::Normal);
        }
    }

    fn sync_worker_session(
        self: &Arc<Self>,
        snapshot: WorkerSessionSnapshot,
    ) -> Result<WorkerSessionEnvelope, String> {
        let normalized_base = snapshot.validate_shape().map_err(|reason| {
            if reason.starts_with("base_") {
                "中枢地址格式不正确，请检查后重试".to_string()
            } else {
                "登录会话信息不完整，请重新登录".to_string()
            }
        })?;
        let _sync_guard = self
            .sync_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let token = match (&snapshot.bridge_handle, snapshot.bridge_sequence) {
            (Some(handle), Some(sequence)) => Some(BridgeToken {
                handle: handle.clone(),
                sequence,
            }),
            (None, None) => None,
            _ => return Err(STALE_WINDOW_MESSAGE.to_string()),
        };
        // 新窗口握手轮换句柄并立即作废旧窗口；同窗口续期消耗下一单调序号。
        let (bridge_handle, bridge_sequence) = self.advance_bridge(token.as_ref(), true)?;

        if snapshot.role != "owner" {
            let taken = {
                let _lifecycle = self
                    .lifecycle
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let taken = self.seal_session_keep_bridge(worker_reason::OWNER_REQUIRED);
                if let Some(worker) = &taken {
                    self.stop_taken_worker(worker, "owner_required");
                }
                taken
            };
            drop(taken);
            let status = self.status();
            return Ok(self.envelope_with(status, &bridge_handle, bridge_sequence));
        }

        let renewal_candidate = ActiveSession {
            login_instance_id: snapshot.login_instance_id.clone(),
            sid: snapshot.sid.clone(),
            user_id: snapshot.user_id.clone(),
            role: "owner".to_string(),
            data_epoch: snapshot.data_epoch.clone(),
            permission_generation: snapshot.permission_generation.clone(),
            base: normalized_base.clone(),
            service_generation: snapshot.service_generation,
            access_token: String::new(),
            install_id: None,
        };
        let is_renewal = self.registry.is_renewal_match(&renewal_candidate);
        if is_renewal {
            let fence_before = match self.registry.current_fence() {
                Some(fence) => fence,
                None => {
                    let status = self.status();
                    return Ok(self.envelope_with(status, &bridge_handle, bridge_sequence));
                }
            };
            match verify_worker_session(self.transport.as_ref(), &snapshot) {
                Ok(_) => {
                    let committed = self.registry.with_write(|registry| {
                        if !registry.matches_fence(&fence_before) {
                            return false;
                        }
                        if let Some(session) = registry.session.as_mut() {
                            session.access_token = snapshot.access_token.clone();
                        }
                        true
                    });
                    if committed {
                        self.ensure_running_if_idle(&fence_before);
                    }
                    let status = self.status();
                    return Ok(self.envelope_with(status, &bridge_handle, bridge_sequence));
                }
                Err(
                    failure @ (SessionVerifyFailure::Network
                    | SessionVerifyFailure::HubUnavailable),
                ) => {
                    let reason = match failure {
                        SessionVerifyFailure::Network => worker_reason::NETWORK_UNREACHABLE,
                        _ => worker_reason::HUB_UNAVAILABLE,
                    };
                    self.update_renewal_offline(&fence_before, reason);
                    let status = self.status();
                    return Ok(self.envelope_with(status, &bridge_handle, bridge_sequence));
                }
                Err(failure) => {
                    let reason = match failure {
                        SessionVerifyFailure::NotOwner => worker_reason::OWNER_REQUIRED,
                        SessionVerifyFailure::LoginExpired => worker_reason::LOGIN_EXPIRED,
                        SessionVerifyFailure::SessionInvalid => worker_reason::SESSION_MISMATCH,
                        _ => worker_reason::UNEXPECTED_ERROR,
                    };
                    let _lifecycle = self
                        .lifecycle
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let taken = self.seal_session_keep_bridge(reason);
                    if let Some(worker) = &taken {
                        self.stop_taken_worker(worker, "session_invalid");
                    }
                    drop(taken);
                    let status = self.status();
                    return Ok(self.envelope_with(status, &bridge_handle, bridge_sequence));
                }
            }
        }

        // 新身份或冷启动：先封旧代、同步回收旧 Job，再向中枢核验新身份。
        let base_generation = {
            let _lifecycle = self
                .lifecycle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let (generation, taken) = self.seal_for_new_identity();
            if let Some(worker) = &taken {
                self.stop_taken_worker(worker, "identity_switched");
            }
            drop(taken);
            generation
        };

        match verify_worker_session(self.transport.as_ref(), &snapshot) {
            Ok(_) => {
                let session = ActiveSession::from_verified_snapshot(snapshot, normalized_base);
                let _lifecycle = self
                    .lifecycle
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let activated = self.registry.with_write(|registry| {
                    if registry.generation != base_generation || registry.session.is_some() {
                        return None;
                    }
                    registry.generation = registry.generation.saturating_add(1);
                    registry.session = Some(session);
                    let fence = registry.current_fence()?;
                    let mut state = self.lock_state();
                    state.terminal_reason = None;
                    state.desired_run = true;
                    state.start_thread_active = false;
                    state.start_loop_token = state.start_loop_token.saturating_add(1);
                    state.exit_backoff_idx = 0;
                    let status = WorkerShellStatus {
                        generation: fence.generation,
                        install_id: None,
                        connection_id: None,
                        state: worker_state::CHECKING.to_string(),
                        reason_code: None,
                        last_confirmed_at: None,
                    };
                    state.status = status.clone();
                    self.emit_status(&status);
                    Some((fence, status))
                });
                match activated {
                    Some((fence, status)) => {
                        self.schedule_start(fence, Duration::ZERO, StartMode::Normal);
                        Ok(self.envelope_with(status, &bridge_handle, bridge_sequence))
                    }
                    None => {
                        let status = self.status();
                        Ok(self.envelope_with(status, &bridge_handle, bridge_sequence))
                    }
                }
            }
            Err(failure) => {
                let (state_name, reason) = match failure {
                    SessionVerifyFailure::NotOwner => {
                        (worker_state::NEEDS_OWNER, worker_reason::OWNER_REQUIRED)
                    }
                    SessionVerifyFailure::LoginExpired => {
                        (worker_state::NEEDS_OWNER, worker_reason::LOGIN_EXPIRED)
                    }
                    SessionVerifyFailure::SessionInvalid => {
                        (worker_state::NEEDS_OWNER, worker_reason::SESSION_MISMATCH)
                    }
                    SessionVerifyFailure::Network => {
                        (worker_state::OFFLINE, worker_reason::NETWORK_UNREACHABLE)
                    }
                    SessionVerifyFailure::HubUnavailable => {
                        (worker_state::OFFLINE, worker_reason::HUB_UNAVAILABLE)
                    }
                    SessionVerifyFailure::Protocol => {
                        (worker_state::ERROR, worker_reason::UNEXPECTED_ERROR)
                    }
                };
                let status = self.registry.with_write(|registry| {
                    if registry.generation != base_generation {
                        return self.status();
                    }
                    let mut state = self.lock_state();
                    let status = WorkerShellStatus {
                        generation: base_generation,
                        install_id: None,
                        connection_id: None,
                        state: state_name.to_string(),
                        reason_code: Some(reason.to_string()),
                        last_confirmed_at: None,
                    };
                    state.status = status.clone();
                    self.emit_status(&status);
                    status
                });
                Ok(self.envelope_with(status, &bridge_handle, bridge_sequence))
            }
        }
    }

    fn get_worker_runtime_status(
        &self,
        token: Option<BridgeToken>,
    ) -> Result<WorkerSessionEnvelope, String> {
        match token {
            Some(token) => {
                let (handle, next_sequence) =
                    self.advance_bridge(Some(&token), false)?;
                let status = self.status();
                Ok(self.envelope_with(status, &handle, next_sequence))
            }
            None => {
                if self.registry.has_active_bridge() {
                    return Err(STALE_WINDOW_MESSAGE.to_string());
                }
                let status = self.status();
                Ok(WorkerSessionEnvelope::new(status, String::new(), 0))
            }
        }
    }

    fn restart_worker_runtime(
        self: &Arc<Self>,
        token: Option<BridgeToken>,
    ) -> Result<WorkerSessionEnvelope, String> {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (handle, next_sequence) = match token.as_ref() {
            Some(token) => self.advance_bridge(Some(token), false)?,
            None => {
                if self.registry.has_active_bridge() {
                    return Err(STALE_WINDOW_MESSAGE.to_string());
                }
                (String::new(), 0)
            }
        };
        let Some(fence) = self.registry.current_fence() else {
            return Err(OWNER_REQUIRED_MESSAGE.to_string());
        };
        if fence.role != "owner" {
            return Err(OWNER_REQUIRED_MESSAGE.to_string());
        }
        let (taken, converged) = {
            let mut state = self.lock_state();
            if state.shutdown {
                return Err("桌面壳正在退出".to_string());
            }
            if state.start_thread_active && state.worker.is_none() {
                self.notify_wake();
                (None, true)
            } else {
                let worker = state.worker.take();
                state.start_loop_token = state.start_loop_token.saturating_add(1);
                state.start_thread_active = false;
                state.terminal_reason = None;
                state.desired_run = true;
                state.exit_backoff_idx = 0;
                let mut status = state.status.clone();
                status.generation = fence.generation;
                status.install_id = fence.install_id.clone();
                status.connection_id = None;
                status.state = if fence.install_id.is_some() {
                    worker_state::CONNECTING.to_string()
                } else {
                    worker_state::PAIRING.to_string()
                };
                status.reason_code = None;
                state.status = status.clone();
                self.emit_status(&status);
                (worker, false)
            }
        };
        if let Some(worker) = &taken {
            self.stop_taken_worker(worker, "restart");
        }
        if converged {
            let status = self.status();
            return Ok(self.envelope_with(status, &handle, next_sequence));
        }
        self.schedule_start(fence, Duration::ZERO, StartMode::Normal);
        let status = self.status();
        Ok(self.envelope_with(status, &handle, next_sequence))
    }

    fn confirm_worker_pairing(
        self: &Arc<Self>,
        token: Option<BridgeToken>,
    ) -> Result<WorkerSessionEnvelope, String> {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(token) = token.as_ref() else {
            return Err("需要当前窗口会话才能重新配对，请刷新页面后重试".to_string());
        };
        let (handle, next_sequence) = self.advance_bridge(Some(token), false)?;
        let Some(fence) = self.registry.current_fence() else {
            return Err("需要主人登录后才能重新配对这台电脑".to_string());
        };
        if fence.role != "owner" {
            return Err("需要主人登录后才能重新配对这台电脑".to_string());
        }
        let (taken, converged) = {
            let mut state = self.lock_state();
            if state.shutdown {
                return Err("桌面壳正在退出".to_string());
            }
            if state.start_thread_active && state.worker.is_none() {
                self.notify_wake();
                (None, true)
            } else {
                let worker = state.worker.take();
                state.start_loop_token = state.start_loop_token.saturating_add(1);
                state.start_thread_active = false;
                state.terminal_reason = None;
                state.desired_run = true;
                state.exit_backoff_idx = 0;
                let mut status = state.status.clone();
                status.generation = fence.generation;
                status.install_id = fence.install_id.clone();
                status.connection_id = None;
                status.state = worker_state::PAIRING.to_string();
                status.reason_code = None;
                state.status = status.clone();
                self.emit_status(&status);
                (worker, false)
            }
        };
        if let Some(worker) = &taken {
            self.stop_taken_worker(worker, "repair");
        }
        if converged {
            let status = self.status();
            return Ok(self.envelope_with(status, &handle, next_sequence));
        }
        self.schedule_start(fence, Duration::ZERO, StartMode::Repair);
        let status = self.status();
        Ok(self.envelope_with(status, &handle, next_sequence))
    }

    fn invalidate_worker_session(
        &self,
        token: Option<BridgeToken>,
        _reason: Option<String>,
    ) -> Result<WorkerSessionEnvelope, String> {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let outcome = self.registry.with_write(|registry| {
            match token.as_ref() {
                Some(token) => match registry.bridge.as_ref() {
                    Some(bridge)
                        if bridge.handle == token.handle
                            && bridge.next_sequence == token.sequence => {}
                    _ => return Err(()),
                },
                None => {
                    if registry.bridge.is_some() {
                        return Err(());
                    }
                }
            }
            registry.generation = registry.generation.saturating_add(1);
            registry.session = None;
            registry.bridge = None;
            let generation = registry.generation;
            let mut state = self.lock_state();
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            state.start_thread_active = false;
            state.desired_run = false;
            state.terminal_reason = None;
            let worker = state.worker.take();
            let status = WorkerShellStatus::needs_owner(generation, worker_reason::LOGIN_REQUIRED);
            state.status = status.clone();
            self.emit_status(&status);
            Ok(worker)
        });
        match outcome {
            Ok(worker) => {
                if let Some(worker) = &worker {
                    self.stop_taken_worker(worker, "session_invalidated");
                }
                drop(worker);
                let status = self.status();
                Ok(WorkerSessionEnvelope::new(status, String::new(), 0))
            }
            Err(()) => Err(STALE_WINDOW_MESSAGE.to_string()),
        }
    }

    fn shutdown(&self) {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let mut stop = self
                .stop_signal
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *stop = true;
            self.stop_signal.1.notify_all();
        }
        self.notify_wake();
        let worker = self.registry.with_write(|registry| {
            registry.generation = registry.generation.saturating_add(1);
            registry.session = None;
            registry.bridge = None;
            let mut state = self.lock_state();
            state.shutdown = true;
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            state.start_thread_active = false;
            state.desired_run = false;
            state.terminal_reason = None;
            state.worker.take()
        });
        if let Some(worker) = &worker {
            self.stop_taken_worker(worker, "shutdown");
        } else {
            self.maintenance_job_zero.store(true, Ordering::SeqCst);
        }
        drop(worker);
    }

    fn active_hosted_processes(&self) -> Option<u32> {
        let worker = self.lock_state().worker.clone();
        match worker {
            Some(worker) => worker.managed.active_processes().ok(),
            None => Some(0),
        }
    }

    fn attach_install_id(&self, fence: &SessionFence, install_id: &str) -> Option<SessionFence> {
        self.registry.with_write(|registry| {
            if !registry.matches_fence(fence) {
                return None;
            }
            let session = registry.session.as_mut()?;
            session.install_id = Some(install_id.to_string());
            registry.current_fence()
        })
    }

    fn schedule_start(self: &Arc<Self>, fence: SessionFence, delay: Duration, mode: StartMode) {
        if !self.registry.is_current(&fence) {
            return;
        }
        let token = {
            let mut state = self.lock_state();
            if state.shutdown
                || state.terminal_reason.is_some()
                || !state.desired_run
                || state.start_thread_active
                || state.worker.is_some()
            {
                return;
            }
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            state.start_thread_active = true;
            state.start_loop_token
        };
        let inner = Arc::clone(self);
        thread::spawn(move || {
            inner.run_start_loop(fence, delay, mode, token);
        });
    }

    fn update_status_checking(&self, fence: &SessionFence, token: u64, mode: StartMode) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown
                || !state.start_thread_active
                || state.start_loop_token != token
                || state.worker.is_some()
                || state.status.generation != fence.generation
            {
                return;
            }
            state.status.install_id = fence.install_id.clone();
            state.status.connection_id = None;
            state.status.state = match mode {
                StartMode::Repair => worker_state::PAIRING.to_string(),
                StartMode::Normal => worker_state::CONNECTING.to_string(),
            };
            state.status.reason_code = None;
            let status = state.status.clone();
            self.emit_status(&status);
        });
    }

    fn update_status_connecting(&self, fence: &SessionFence, token: u64, install_id: &str) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown
                || !state.start_thread_active
                || state.start_loop_token != token
                || state.worker.is_some()
                || state.status.generation != fence.generation
            {
                return;
            }
            state.status.install_id = Some(install_id.to_string());
            state.status.connection_id = None;
            state.status.state = worker_state::CONNECTING.to_string();
            state.status.reason_code = None;
            let status = state.status.clone();
            self.emit_status(&status);
        });
    }

    fn update_status_offline(&self, fence: &SessionFence, token: u64, error: &PairingError) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown
                || !state.start_thread_active
                || state.start_loop_token != token
                || state.worker.is_some()
                || state.terminal_reason.is_some()
                || state.status.generation != fence.generation
            {
                return;
            }
            state.status.install_id = fence.install_id.clone();
            state.status.connection_id = None;
            state.status.state = worker_state::OFFLINE.to_string();
            state.status.reason_code = Some(error.reason_code().to_string());
            let status = state.status.clone();
            self.emit_status(&status);
        });
    }

    fn run_start_loop(
        self: Arc<Self>,
        fence: SessionFence,
        delay: Duration,
        mode: StartMode,
        token: u64,
    ) {
        if !delay.is_zero() && !self.wait_interruptible(delay, &fence, token) {
            self.finish_start_loop(token);
            return;
        }
        let mut backoff = self.retry_base;
        loop {
            if !self.start_loop_should_continue(&fence, token) {
                break;
            }
            self.update_status_checking(&fence, token, mode);
            let outcome = if !self.storage_ready() {
                Err(PairingError::new(
                    PairingErrorKind::Storage,
                    "桌面安全存储根目录不可用",
                ))
            } else {
                let partition = self.partition_for(&fence);
                let runtime = PairingRuntime::new(
                    &partition,
                    &self.registry,
                    self.transport.as_ref(),
                    &self.hostname,
                    &self.hooks,
                );
                match mode {
                    StartMode::Normal => runtime.ensure_ready_for(&fence),
                    StartMode::Repair => runtime.explicit_confirm_re_pair_for(&fence),
                }
            };
            match outcome {
                Ok(record) => {
                    let Some(new_fence) = self.attach_install_id(&fence, &record.install_id) else {
                        break;
                    };
                    self.update_status_connecting(&new_fence, token, &record.install_id);
                    match self.spawn_worker(&new_fence, token) {
                        SpawnOutcome::Started => return,
                        SpawnOutcome::Superseded => break,
                        SpawnOutcome::Terminal(error) => {
                            self.apply_terminal_error(None, &new_fence, &error);
                            break;
                        }
                        SpawnOutcome::SpawnFailed { reason_code, detail } => {
                            eprintln!(
                                "[nbot-desktop] 托管本机代理启动失败（{reason_code}）：{detail}"
                            );
                            self.apply_spawn_failure(&new_fence, token, reason_code);
                            break;
                        }
                    }
                }
                Err(error) if error.kind == PairingErrorKind::Superseded => break,
                Err(error) if error.is_transient() => {
                    self.update_status_offline(&fence, token, &error);
                    if !self.wait_interruptible(backoff, &fence, token) {
                        break;
                    }
                    backoff = backoff.saturating_mul(2).min(self.retry_max);
                }
                Err(error) => {
                    self.apply_terminal_error(None, &fence, &error);
                    break;
                }
            }
        }
        self.finish_start_loop(token);
    }

    fn finish_start_loop(&self, token: u64) {
        let mut state = self.lock_state();
        if state.start_loop_token == token {
            state.start_thread_active = false;
        }
    }

    fn spawn_worker(self: &Arc<Self>, fence: &SessionFence, token: u64) -> SpawnOutcome {
        if !self.storage_ready() {
            return SpawnOutcome::Terminal(PairingError::new(
                PairingErrorKind::Storage,
                "桌面安全存储根目录不可用",
            ));
        }
        let partition = self.partition_for(fence);
        let install_id = match &fence.install_id {
            Some(install_id) => install_id.clone(),
            None => {
                return SpawnOutcome::Terminal(PairingError::new(
                    PairingErrorKind::Storage,
                    "缺少安装号，无法启动托管 Worker",
                ))
            }
        };
        let (executable, args) = match &self.launch {
            WorkerLaunch::Fixed { executable, args } => (executable.clone(), args.clone()),
            WorkerLaunch::Default => match self.resolve_default_worker_launch() {
                Ok(launch) => (
                    launch.node,
                    vec![launch.entry.to_string_lossy().into_owned()],
                ),
                Err((reason_code, detail)) => {
                    return SpawnOutcome::SpawnFailed { reason_code, detail };
                }
            },
        };
        let ws_url = match derive_worker_ws_url(&fence.base) {
            Ok(url) => url,
            Err(_) => {
                return SpawnOutcome::Terminal(PairingError::new(
                    PairingErrorKind::Protocol,
                    "无法推导中枢 WebSocket 地址",
                ))
            }
        };
        let parent_env: Vec<(String, String)> = env::vars_os()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value.to_string_lossy().into_owned(),
                )
            })
            .collect();
        let node_key = self
            .node_key
            .clone()
            .unwrap_or_else(|| format!("desktop-{}", &install_id[..install_id.len().min(8)]));
        let env_vars = build_worker_environment(
            &parent_env,
            &ws_url,
            &install_id,
            &node_key,
            &partition.worker_home(),
        );

        if let Some(hook) = &self.test_hooks.before_spawn {
            hook("before-spawn");
        }
        if !self.registry.is_current(fence) {
            return SpawnOutcome::Superseded;
        }
        if !self.start_loop_should_continue(fence, token) {
            return SpawnOutcome::Superseded;
        }
        // 拉起前刷新待补证会话清单：新 Worker 启动即读取，避免把离线停止误当普通 abort 直接确认。
        let _ = write_pending_stop_marker(&self.stop_ledger, &partition, &partition.worker_home());

        let attempt = self.registry.with_current(fence, || -> Result<ManagedWorker, SpawnAttemptError> {
            let home = partition
                .ensure_worker_home()
                .map_err(SpawnAttemptError::Storage)?;
            let spec = SpawnSpec {
                executable: executable.clone(),
                args: args.clone(),
                env: env_vars.clone(),
                current_dir: Some(home),
            };
            spawn_suspended_in_job(&spec).map_err(SpawnAttemptError::Job)
        });
        let Some(attempt) = attempt else {
            return SpawnOutcome::Superseded;
        };
        let mut managed = match attempt {
            Ok(managed) => managed,
            Err(SpawnAttemptError::Storage(error)) => {
                return SpawnOutcome::Terminal(PairingError::new(
                    PairingErrorKind::Storage,
                    format!("准备工作目录失败：{:?}", error.kind),
                ))
            }
            Err(SpawnAttemptError::Job(error)) => {
                return SpawnOutcome::SpawnFailed {
                    reason_code: worker_reason::WORKER_SPAWN_FAILED,
                    detail: format!("{:?}", error.kind),
                }
            }
        };
        let stdin = managed.take_stdin();
        let stdout = managed.take_stdout();
        let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
            drop(managed);
            return SpawnOutcome::SpawnFailed {
                reason_code: worker_reason::WORKER_SPAWN_FAILED,
                detail: "托管进程私有管道句柄缺失".to_string(),
            };
        };
        let writer = Arc::new(PipeWriter::new(stdin));
        let managed = Arc::new(managed);
        let worker_id = self.worker_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let pid = managed.pid();
        let active = Arc::new(ActiveWorker {
            id: worker_id,
            fence: fence.clone(),
            install_id: install_id.clone(),
            pid,
            writer: writer.clone(),
            managed: managed.clone(),
            worker_home: partition.worker_home(),
            pending_connection: Mutex::new(None),
            reader_handle: Mutex::new(None),
            terminal: std::sync::atomic::AtomicBool::new(false),
            execution: Mutex::new(WorkerExecutionRuntime::new()),
        });

        // 原子登记当前托管 Worker 并切换状态；代际或启动令牌变化时丢弃刚创建进程（Drop 回收 Job）。
        let stored = self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown
                || !state.start_thread_active
                || state.start_loop_token != token
                || state.worker.is_some()
            {
                return false;
            }
            state.worker = Some(active.clone());
            state.start_thread_active = false;
            let mut status = state.status.clone();
            status.generation = fence.generation;
            status.install_id = Some(install_id.clone());
            status.connection_id = None;
            status.state = worker_state::CONNECTING.to_string();
            status.reason_code = None;
            state.status = status.clone();
            self.emit_status(&status);
            true
        })
        .unwrap_or(false);
        if !stored {
            let _ = active.managed.terminate_and_wait(Duration::from_secs(2));
            return SpawnOutcome::Superseded;
        }

        let handler: Arc<dyn PipeEventHandler> = Arc::new(WorkerPipeHandler {
            inner: Arc::downgrade(self),
            worker_id,
            fence: fence.clone(),
            install_id: install_id.clone(),
            writer: writer.clone(),
        });
        let reader = spawn_pipe_reader(stdout, writer, handler);
        if let Ok(mut slot) = active.reader_handle.lock() {
            *slot = Some(reader);
        }
        let monitor_inner = Arc::clone(self);
        let monitor_managed = managed;
        let monitor_fence = fence.clone();
        thread::spawn(move || {
            loop {
                if monitor_managed.wait_for_exit(Duration::from_millis(150)) {
                    break;
                }
            }
            monitor_inner.handle_worker_exit(worker_id, &monitor_fence);
        });
        // M2/S10：执行许可截止检查线程；到期未续期即封代停 Job（等于截止即过期）。
        let deadline_inner = Arc::clone(self);
        let deadline_fence = fence.clone();
        thread::spawn(move || {
            loop {
                thread::sleep(Duration::from_millis(PERMIT_TIMER_POLL_INTERVAL_MS));
                if !deadline_inner.check_worker_permit_deadline(worker_id, &deadline_fence) {
                    break;
                }
            }
        });
        SpawnOutcome::Started
    }

    fn current_worker_matches(&self, worker_id: u64) -> bool {
        let state = self.lock_state();
        state.worker.as_ref().map(|worker| worker.id) == Some(worker_id)
    }

    fn update_status_for_worker(
        &self,
        fence: &SessionFence,
        worker_id: u64,
        mutate: impl FnOnce(&mut WorkerShellStatus),
    ) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown || state.worker.as_ref().map(|w| w.id) != Some(worker_id) {
                return;
            }
            mutate(&mut state.status);
            state.status.generation = fence.generation;
            let status = state.status.clone();
            self.emit_status(&status);
        });
    }

    fn handle_registered(
        self: &Arc<Self>,
        worker_id: u64,
        fence: &SessionFence,
        expected_install_id: &str,
        payload: RegisteredPayload,
    ) {
        if payload.install_id != expected_install_id {
            self.handle_protocol_violation(worker_id, fence, "registered_install_mismatch");
            return;
        }
        let worker = {
            let state = self.lock_state();
            match state.worker.as_ref() {
                Some(worker) if worker.id == worker_id => Some(Arc::clone(worker)),
                _ => None,
            }
        };
        let Some(worker) = worker else {
            return;
        };
        let pending = match worker.pending_connection.lock() {
            Ok(mut slot) => slot.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        let Some(pending) = pending else {
            self.handle_protocol_violation(worker_id, fence, "registered_without_ticket");
            return;
        };
        if pending.connection_id != payload.connection_id || pending.revision != payload.revision {
            self.handle_protocol_violation(worker_id, fence, "registered_connection_mismatch");
            return;
        }
        if let Some(hook) = &self.test_hooks.before_register_commit {
            hook("before-register-commit");
        }
        let confirmed_at = now_utc_iso();
        // 迟到注册确认只在当前代与当前托管进程仍匹配时生效；否则零状态覆盖。
        let committed = self
            .registry
            .with_current(fence, || {
                let mut state = self.lock_state();
                if state.shutdown || state.worker.as_ref().map(|w| w.id) != Some(worker_id) {
                    return false;
                }
                // M2/S10：新连接代绑定执行许可状态机；首份许可确认前执行门保持关闭。
                {
                    let mut execution = worker
                        .execution
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    execution.permit.bind_connection(&payload.connection_id);
                }
                state.exit_backoff_idx = 0;
                state.status.generation = fence.generation;
                state.status.install_id = Some(expected_install_id.to_string());
                state.status.connection_id = Some(payload.connection_id.clone());
                state.status.state = worker_state::ONLINE.to_string();
                state.status.reason_code = None;
                state.status.last_confirmed_at = Some(confirmed_at.clone());
                let status = state.status.clone();
                self.emit_status(&status);
                true
            })
            .unwrap_or(false);
        if !committed {
            return;
        }
        // M2/S10：待补证会话清单与补证通知统一由补证线程按固定顺序下发（先 stop.pending 后 stop.confirmed），
        // 避免两个线程并发写管道造成 Worker 先收到确认再被重新标记待补证。
        self.schedule_stop_evidence_reconcile(worker_id, fence.clone());
    }

    /// Worker 报告连接失联（真实 close）：不等许可到期，立即封代、停 Job 并落盘停止事实。
    fn handle_unregistered(self: &Arc<Self>, worker_id: u64, fence: &SessionFence) {
        self.handle_worker_connection_lost(worker_id, fence);
    }

    /// 私有管道关闭（Worker 异常退出/被杀）：同样封代停净并落盘停止事实。
    fn handle_channel_closed(self: &Arc<Self>, worker_id: u64, fence: &SessionFence) {
        self.handle_worker_connection_lost(worker_id, fence);
    }

    fn handle_protocol_violation(&self, worker_id: u64, fence: &SessionFence, reason: &str) {
        let error = PairingError::new(
            PairingErrorKind::Protocol,
            format!("托管 Worker 私有通道协议违例：{reason}"),
        );
        self.apply_terminal_error(Some(worker_id), fence, &error);
    }

    fn handle_ticket_request(
        &self,
        worker_id: u64,
        fence: &SessionFence,
        install_id: &str,
    ) -> Result<String, String> {
        let current_worker = {
            let state = self.lock_state();
            match state.worker.as_ref() {
                Some(worker) if worker.id == worker_id && worker.install_id == install_id => {
                    Some(Arc::clone(worker))
                }
                _ => None,
            }
        };
        let Some(current_worker) = current_worker else {
            return Err("当前托管进程已更换，请重试".to_string());
        };
        if !self.registry.is_current(fence) {
            return Err("会话已切换，请重试".to_string());
        }
        let partition = self.partition_for(fence);
        // 取票前重新从磁盘回读并解密凭证：保存失败或回读异常一律阻断取票。
        let loaded = self
            .registry
            .with_current(fence, || partition.load_credential());
        let record = match loaded {
            None => return Err("会话已切换，请重试".to_string()),
            Some(Ok(Some(record))) => record,
            Some(Ok(None)) => {
                let error = PairingError::new(PairingErrorKind::CredentialLost, "本机缺少设备凭证");
                self.apply_terminal_error(Some(worker_id), fence, &error);
                return Err(error.pipe_message().to_string());
            }
            Some(Err(error)) => {
                let error = PairingError::new(
                    PairingErrorKind::Storage,
                    format!("回读设备凭证失败：{:?}", error.kind),
                );
                self.apply_terminal_error(Some(worker_id), fence, &error);
                return Err(error.pipe_message().to_string());
            }
        };
        if record.is_revoked() {
            let error = PairingError::new(PairingErrorKind::DeviceRevoked, "本机设备凭证已停用");
            self.apply_terminal_error(Some(worker_id), fence, &error);
            return Err(error.pipe_message().to_string());
        }
        let runtime = PairingRuntime::new(
            &partition,
            &self.registry,
            self.transport.as_ref(),
            &self.hostname,
            &self.hooks,
        );
        match runtime.request_ticket_for(fence, &record) {
            Ok(grant) => {
                {
                    let mut slot = current_worker
                        .pending_connection
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    *slot = Some(PendingConnection {
                        connection_id: grant.connection_id.clone(),
                        revision: grant.revision,
                    });
                }
                self.update_status_for_worker(fence, worker_id, |status| {
                    status.install_id = Some(install_id.to_string());
                    status.connection_id = None;
                    status.state = worker_state::CONNECTING.to_string();
                    status.reason_code = None;
                });
                Ok(grant.ticket.clone())
            }
            Err(error) if error.kind == PairingErrorKind::Superseded => {
                Err("会话已切换，请重试".to_string())
            }
            Err(error) if error.is_transient() => {
                let reason = error.reason_code();
                self.update_status_for_worker(fence, worker_id, |status| {
                    status.connection_id = None;
                    status.state = worker_state::OFFLINE.to_string();
                    status.reason_code = Some(reason.to_string());
                });
                Err(error.pipe_message().to_string())
            }
            Err(error) => {
                self.apply_terminal_error(Some(worker_id), fence, &error);
                Err(error.pipe_message().to_string())
            }
        }
    }

    fn confirm_ticket_writable(&self, worker_id: u64, fence: &SessionFence) -> bool {
        if let Some(hook) = &self.test_hooks.before_ticket_write {
            hook("before-ticket-write");
        }
        self.current_worker_matches(worker_id) && self.registry.is_current(fence)
    }

    fn handle_worker_exit(self: &Arc<Self>, worker_id: u64, fence: &SessionFence) {
        let outcome = self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.worker.as_ref().map(|worker| worker.id) != Some(worker_id) {
                return None;
            }
            let worker = state.worker.take();
            let terminal = state.terminal_reason.is_some() || state.shutdown || !state.desired_run;
            if !terminal {
                state.status.connection_id = None;
                state.status.state = worker_state::OFFLINE.to_string();
                state.status.reason_code = Some(worker_reason::WORKER_EXITED.to_string());
                let status = state.status.clone();
                self.emit_status(&status);
            }
            let base = self.retry_base;
            let max = self.retry_max;
            let idx = state.exit_backoff_idx;
            state.exit_backoff_idx = idx.saturating_add(1);
            let factor = 1u32 << idx.min(5);
            let delay = base.saturating_mul(factor).min(max);
            Some((worker, !terminal, delay))
        });
        let Some(Some((worker, should_restart, delay))) = outcome else {
            return;
        };
        // 进程意外退出时同样封代停净、写停工账本并终止 Job 内遗留后代进程，避免托管树脱管。
        if let Some(worker) = &worker {
            self.stop_taken_worker(worker, "worker_exited");
        }
        drop(worker);
        if should_restart {
            self.schedule_start(fence.clone(), delay, StartMode::Normal);
        }
    }

    fn apply_spawn_failure(&self, fence: &SessionFence, token: u64, reason_code: &'static str) {        let state_name = worker_state::ERROR;
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.start_loop_token != token || state.status.generation != fence.generation {
                return;
            }
            state.terminal_reason = Some(reason_code.to_string());
            state.desired_run = false;
            state.start_thread_active = false;
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            state.status.install_id = fence.install_id.clone();
            state.status.connection_id = None;
            state.status.state = state_name.to_string();
            state.status.reason_code = Some(reason_code.to_string());
            let status = state.status.clone();
            self.emit_status(&status);
        });
    }

    fn apply_terminal_error(
        &self,
        worker_id: Option<u64>,
        fence: &SessionFence,
        error: &PairingError,
    ) {
        // 中枢确认已撤销：立即在当前分区写入撤销墓碑并清除本机明文凭证，
        // 后台重试与普通重启不得自行恢复权限；后续显式重配走全新身份。
        if error.kind == PairingErrorKind::DeviceRevoked {
            let _ = self.registry.with_current(fence, || {
                let partition = self.partition_for(fence);
                let (install_id, revision, hostname) = match partition.load_credential() {
                    Ok(Some(record)) => (
                        record.install_id.clone(),
                        record.revision,
                        record.hostname.clone(),
                    ),
                    _ => match fence.install_id.clone() {
                        Some(install_id) => (install_id, 1, self.hostname.clone()),
                        None => return,
                    },
                };
                let _ = partition.mark_credential_revoked(
                    &install_id,
                    revision,
                    &fence.data_epoch,
                    &hostname,
                );
            });
        }
        let (state_name, reason_code) = match error.kind {
            PairingErrorKind::Storage => {
                (worker_state::STORAGE_ERROR, worker_reason::CREDENTIAL_STORAGE_FAILED)
            }
            PairingErrorKind::Unauthorized => (worker_state::NEEDS_OWNER, worker_reason::LOGIN_EXPIRED),
            PairingErrorKind::Forbidden => (worker_state::NEEDS_OWNER, worker_reason::HUB_FORBIDDEN),
            PairingErrorKind::PairingSessionForbidden => {
                (worker_state::NEEDS_OWNER, worker_reason::OWNER_REQUIRED)
            }
            PairingErrorKind::DeviceRevoked => {
                (worker_state::REVOKED, worker_reason::CREDENTIAL_REVOKED)
            }
            PairingErrorKind::CredentialInvalid => {
                (worker_state::NEEDS_REPAIR, worker_reason::CREDENTIAL_INVALID)
            }
            PairingErrorKind::CredentialLost | PairingErrorKind::ConfirmationRequired => {
                (worker_state::NEEDS_REPAIR, worker_reason::CREDENTIAL_LOST)
            }
            PairingErrorKind::DataEpochChanged => {
                (worker_state::NEEDS_REPAIR, worker_reason::DATA_EPOCH_CHANGED)
            }
            PairingErrorKind::FirstPairingPendingConfirm => (
                worker_state::NEEDS_REPAIR,
                worker_reason::FIRST_PAIRING_PENDING_CONFIRM,
            ),
            PairingErrorKind::PairingPendingConfirm => {
                (worker_state::NEEDS_REPAIR, worker_reason::PAIRING_CONFIRM_REQUIRED)
            }
            PairingErrorKind::PairingCancelled => {
                (worker_state::NEEDS_REPAIR, worker_reason::PAIRING_CANCELLED)
            }
            PairingErrorKind::PairingConflict => {
                (worker_state::NEEDS_REPAIR, worker_reason::PAIRING_CONFLICT)
            }
            PairingErrorKind::ChallengeInvalid => {
                (worker_state::NEEDS_REPAIR, worker_reason::CHALLENGE_REJECTED)
            }
            PairingErrorKind::ProofInvalid => {
                (worker_state::NEEDS_REPAIR, worker_reason::PROOF_REJECTED)
            }
            PairingErrorKind::RevisionConflict => {
                (worker_state::NEEDS_REPAIR, worker_reason::REVISION_CONFLICT)
            }
            PairingErrorKind::DeviceNotFound => {
                (worker_state::NEEDS_REPAIR, worker_reason::DEVICE_NOT_FOUND)
            }
            PairingErrorKind::UpgradeRequired => {
                (worker_state::ERROR, worker_reason::HUB_UPGRADE_REQUIRED)
            }
            _ => (worker_state::ERROR, worker_reason::UNEXPECTED_ERROR),
        };

        if state_name == worker_state::NEEDS_OWNER {
            // 登录会话/角色失效：清空当前身份与详情，避免旧会话继续被重试使用。
            let taken = self.registry.with_write(|registry| {
                if !registry.matches_fence(fence) {
                    return None;
                }
                let worker_matches = worker_id
                    .map(|id| registry.current_fence().is_some() && self.current_worker_matches(id))
                    .unwrap_or(true);
                if !worker_matches {
                    return None;
                }
                registry.generation = registry.generation.saturating_add(1);
                registry.session = None;
                let generation = registry.generation;
                let mut state = self.lock_state();
                state.terminal_reason = Some(reason_code.to_string());
                state.desired_run = false;
                state.start_thread_active = false;
                state.start_loop_token = state.start_loop_token.saturating_add(1);
                let worker = state.worker.take();
                let status = WorkerShellStatus::needs_owner(generation, reason_code);
                state.status = status.clone();
                self.emit_status(&status);
                Some(worker)
            });
            if let Some(worker) = taken {
                if let Some(worker) = &worker {
                    self.stop_taken_worker(worker, "session_ended");
                }
            }
            return;
        }

        let taken = self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if worker_id.is_some() && state.worker.as_ref().map(|w| w.id) != worker_id {
                return None;
            }
            state.terminal_reason = Some(reason_code.to_string());
            state.desired_run = false;
            state.start_thread_active = false;
            state.start_loop_token = state.start_loop_token.saturating_add(1);
            let worker = state.worker.take();
            state.status.generation = fence.generation;
            state.status.install_id = fence.install_id.clone();
            state.status.connection_id = None;
            state.status.state = state_name.to_string();
            state.status.reason_code = Some(reason_code.to_string());
            let status = state.status.clone();
            self.emit_status(&status);
            worker
        });
        if let Some(worker) = taken {
            if let Some(worker) = &worker {
                self.stop_taken_worker(worker, "terminal_error");
            }
        }
    }
}

struct WorkerPipeHandler {
    inner: Weak<SupervisorInner>,
    worker_id: u64,
    fence: SessionFence,
    install_id: String,
    writer: Arc<PipeWriter>,
}

impl PipeEventHandler for WorkerPipeHandler {
    fn on_ticket_request(&self, _request_id: &str) -> Result<String, String> {
        let Some(inner) = self.inner.upgrade() else {
            return Err("桌面壳已退出".to_string());
        };
        inner.handle_ticket_request(self.worker_id, &self.fence, &self.install_id)
    }

    fn confirm_ticket_writable(&self, _request_id: &str) -> bool {
        match self.inner.upgrade() {
            Some(inner) => inner.confirm_ticket_writable(self.worker_id, &self.fence),
            None => false,
        }
    }

    fn on_registered(&self, payload: RegisteredPayload) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_registered(self.worker_id, &self.fence, &self.install_id, payload);
        }
    }

    fn on_unregistered(&self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_unregistered(self.worker_id, &self.fence);
        }
    }

    fn on_protocol_violation(&self, reason: &str) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_protocol_violation(self.worker_id, &self.fence, reason);
        }
    }

    fn on_channel_closed(&self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_channel_closed(self.worker_id, &self.fence);
        }
    }

    fn on_permit_challenge(&self, payload: PermitFramePayload) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_permit_challenge(
                self.worker_id,
                &self.fence,
                &self.install_id,
                payload,
                &self.writer,
            );
        }
    }

    fn on_permit_granted(&self, payload: PermitFramePayload) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_permit_granted(
                self.worker_id,
                &self.fence,
                &self.install_id,
                payload,
                &self.writer,
            );
        }
    }

    fn on_job_accepted(&self, payload: JobAcceptedPayload) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_job_accepted(
                self.worker_id,
                &self.fence,
                &self.install_id,
                payload,
                &self.writer,
            );
        }
    }

    fn on_job_started(&self, run_id: &str) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_job_started(self.worker_id, &self.fence, &self.install_id, run_id);
        }
    }

    fn on_job_finished(&self, run_id: &str, outcome: &str) {
        if let Some(inner) = self.inner.upgrade() {
            inner.handle_job_finished(
                self.worker_id,
                &self.fence,
                &self.install_id,
                run_id,
                outcome,
            );
        }
    }
}

/// 桌面子进程允许继承的系统环境变量白名单（不含任何认证、注入或测试覆盖项）。
const INHERITED_ENV_ALLOWLIST: &[&str] = &[
    "SYSTEMROOT",
    "WINDIR",
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_ARCHITEW6432",
    "OS",
    "COMPUTERNAME",
    "USERNAME",
    "SYSTEMDRIVE",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
];

/// 构造托管 Worker 的完整显式环境：只继承系统白名单 + 固定桌面设备票模式变量；
/// 显式剔除 `NBOT_WORKER_TOKEN`/`WORKER_TOKEN`/`NBOT_AUTHORIZED_DIRS`/Node 注入与父进程认证配置。
pub fn build_worker_environment(
    parent_env: &[(String, String)],
    ws_url: &str,
    install_id: &str,
    node_key: &str,
    nbot_home: &std::path::Path,
) -> Vec<(String, String)> {
    let mut lookup: HashMap<String, (String, String)> = HashMap::new();
    for (key, value) in parent_env {
        lookup.insert(key.to_ascii_uppercase(), (key.clone(), value.clone()));
    }
    let mut env_map: HashMap<String, String> = HashMap::new();
    for allowed in INHERITED_ENV_ALLOWLIST {
        if let Some((original_key, value)) = lookup.get(*allowed) {
            env_map.insert(original_key.clone(), value.clone());
        }
    }
    env_map.insert("NBOT_HUB_WS_URL".to_string(), ws_url.to_string());
    env_map.insert("NBOT_WORKER_AUTH_MODE".to_string(), "device-ticket".to_string());
    env_map.insert("NBOT_WORKER_INSTALL_ID".to_string(), install_id.to_string());
    env_map.insert("NBOT_NODE_KEY".to_string(), node_key.to_string());
    env_map.insert(
        "NBOT_HOME".to_string(),
        nbot_home.to_string_lossy().into_owned(),
    );
    // 再次显式清除任何意外的认证/加载注入键（白名单构建本身已保证不继承）。
    for forbidden in [
        "NBOT_WORKER_TOKEN",
        "WORKER_TOKEN",
        "NBOT_AUTHORIZED_DIRS",
        "NODE_OPTIONS",
        "NODE_PATH",
        "NODE_EXTRA_CA_CERTS",
        "NBOT_TEST_TOKEN",
    ] {
        env_map.remove(forbidden);
    }
    let mut entries: Vec<(String, String)> = env_map.into_iter().collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

/// 供测试与诊断读取最终子进程环境白名单（生产逻辑同用 `build_worker_environment`）。
pub fn inherited_env_allowlist() -> &'static [&'static str] {
    INHERITED_ENV_ALLOWLIST
}

#[cfg(test)]
mod bundle_tests {
    use super::*;
    use crate::worker_pairing::{PairingHooks, WinHttpTransport};
    use serde_json::json;

    /// 串行化会修改 NBOT_NODE_BIN / NBOT_WORKER_ENTRY 的用例，避免并行互相污染。
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nonce = random_uuid_v4()
                .unwrap_or_else(|_| format!("{}-{}", std::process::id(), tag));
            let path = std::env::temp_dir().join(format!("nbot-s5-{tag}-{nonce}"));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    struct EnvGuard {
        saved: Vec<(String, Option<String>)>,
    }

    impl EnvGuard {
        fn set(vars: &[(&str, &str)]) -> Self {
            let mut saved = Vec::new();
            for (key, value) in vars {
                saved.push(((*key).to_string(), env::var(key).ok()));
                env::set_var(key, value);
            }
            Self { saved }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            for (key, value) in &self.saved {
                match value {
                    Some(original) => env::set_var(key, original),
                    None => env::remove_var(key),
                }
            }
        }
    }

    /// 写入最小合法随包资源夹具（node.exe + worker.mjs + 清单），返回 (资源根, 清单 SHA-256)。
    fn write_fixture_bundle(
        root: &Path,
        node_bytes: &[u8],
        worker_bytes: &[u8],
    ) -> (PathBuf, String) {
        let worker_dir = root.join("worker");
        fs::create_dir_all(&worker_dir).expect("create worker dir");
        fs::write(worker_dir.join("node.exe"), node_bytes).expect("write node");
        fs::write(worker_dir.join("worker.mjs"), worker_bytes).expect("write worker");
        let manifest = json!({
            "schemaVersion": 1,
            "node": {
                "path": BUNDLED_WORKER_NODE_REL,
                "sha256": sha256_hex(node_bytes),
                "size": node_bytes.len() as u64,
            },
            "entry": {
                "path": BUNDLED_WORKER_ENTRY_REL,
                "sha256": sha256_hex(worker_bytes),
                "size": worker_bytes.len() as u64,
            },
            "files": [
                {
                    "path": BUNDLED_WORKER_NODE_REL,
                    "role": "node",
                    "sha256": sha256_hex(node_bytes),
                    "size": node_bytes.len() as u64,
                },
                {
                    "path": BUNDLED_WORKER_ENTRY_REL,
                    "role": "worker",
                    "sha256": sha256_hex(worker_bytes),
                    "size": worker_bytes.len() as u64,
                },
            ],
        });
        let manifest_bytes = serde_json::to_vec(&manifest).expect("serialize manifest");
        fs::write(worker_dir.join("bundle-manifest.json"), &manifest_bytes)
            .expect("write manifest");
        (root.to_path_buf(), sha256_hex(&manifest_bytes))
    }

    fn make_supervisor(storage_root: PathBuf) -> WorkerSupervisor {
        WorkerSupervisor::with_config(WorkerSupervisorConfig {
            storage_root,
            cipher: None,
            transport: Arc::new(WinHttpTransport::new()),
            hostname: "fixture-host".to_string(),
            hooks: PairingHooks::default(),
            supervisor_hooks: SupervisorHooks::default(),
            launch: WorkerLaunch::Default,
            node_key: None,
            retry_base: Duration::from_millis(10),
            retry_max: Duration::from_millis(20),
            status_sink: None,
        })
    }

    #[test]
    fn strict_bundle_resolves_only_fixed_worker_paths() {
        let temp = TempDir::new("strict-ok");
        let root = temp.path.join("resources");
        let (resource_dir, expected) = write_fixture_bundle(&root, b"fixture-node", b"fixture-worker");
        let launch = resolve_bundled_worker_launch(&resource_dir, &expected).expect("valid bundle");
        assert_eq!(launch.node, resource_dir.join("worker").join("node.exe"));
        assert_eq!(launch.entry, resource_dir.join("worker").join("worker.mjs"));
        assert!(launch.node != launch.entry);
    }

    #[test]
    fn strict_bundle_rejects_missing_and_tampered_components_without_fallback() {
        let temp = TempDir::new("strict-negative");
        let root = temp.path.join("resources");
        let (resource_dir, expected) = write_fixture_bundle(&root, b"fixture-node", b"fixture-worker");
        let worker_mjs = resource_dir.join("worker").join("worker.mjs");
        let node_exe = resource_dir.join("worker").join("node.exe");
        let manifest_path = resource_dir.join("worker").join("bundle-manifest.json");

        // 1) 缺失 worker.mjs：只报缺失组件并带修复提示。
        fs::remove_file(&worker_mjs).unwrap();
        let err = resolve_bundled_worker_launch(&resource_dir, &expected).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::MissingComponent);
        assert_eq!(err.component, BUNDLED_WORKER_ENTRY_REL);
        assert!(err.repair_detail().contains("请修复或重新安装 NBot 桌面端"));
        assert!(err.repair_detail().contains("worker/worker.mjs"));

        // 2) 恢复后同大小篡改 worker.mjs：摘要校验失败。
        fs::write(&worker_mjs, b"fixture-workeR").unwrap();
        let err = resolve_bundled_worker_launch(&resource_dir, &expected).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::ComponentDigestMismatch);
        assert_eq!(err.component, BUNDLED_WORKER_ENTRY_REL);

        // 3) 篡改 node.exe：摘要校验失败。
        fs::write(&worker_mjs, b"fixture-worker").unwrap();
        fs::write(&node_exe, b"fixture-nodE").unwrap();
        let err = resolve_bundled_worker_launch(&resource_dir, &expected).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::ComponentDigestMismatch);
        assert_eq!(err.component, BUNDLED_WORKER_NODE_REL);

        // 4) 清单被改动但与编译期摘要不一致：拒绝。
        fs::write(&node_exe, b"fixture-node").unwrap();
        let original_manifest = fs::read(&manifest_path).unwrap();
        fs::write(&manifest_path, b"{\"schemaVersion\":1}").unwrap();
        let err = resolve_bundled_worker_launch(&resource_dir, &expected).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::ManifestDigestMismatch);
        assert_eq!(err.component, BUNDLED_WORKER_MANIFEST_REL);

        // 5) 清单缺失：拒绝。
        fs::remove_file(&manifest_path).unwrap();
        let err = resolve_bundled_worker_launch(&resource_dir, &expected).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::MissingManifest);

        // 6) 预期摘要为空/非法（发布构建未嵌入摘要）：拒绝。
        let err = resolve_bundled_worker_launch(&resource_dir, "").unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::ManifestNotEmbedded);

        // 7) 清单自身摘要匹配但内容非法：拒绝。
        fs::write(&manifest_path, b"{not-json").unwrap();
        let invalid_expected = sha256_hex(b"{not-json");
        let err = resolve_bundled_worker_launch(&resource_dir, &invalid_expected).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::InvalidManifest);

        // 8) 清单含目录穿越路径：在读取文件前就拒绝。
        fs::write(&manifest_path, &original_manifest).unwrap();
        let mut parsed: serde_json::Value = serde_json::from_slice(&original_manifest).unwrap();
        parsed["files"][0]["path"] = json!("worker/../escape.exe");
        let traversal = serde_json::to_vec(&parsed).unwrap();
        fs::write(&manifest_path, &traversal).unwrap();
        let err = resolve_bundled_worker_launch(&resource_dir, &sha256_hex(&traversal)).unwrap_err();
        assert_eq!(err.kind, BundleResolveErrorKind::InvalidManifest);
    }

    #[test]
    fn strict_release_policy_ignores_env_and_path_fallback() {
        let _env_lock = ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let temp = TempDir::new("strict-policy");
        let decoy_node = temp.path.join("decoy-node.exe");
        let decoy_entry = temp.path.join("decoy-entry.mjs");
        fs::write(&decoy_node, b"decoy-node").unwrap();
        fs::write(&decoy_entry, b"decoy-entry").unwrap();
        let _env_guard = EnvGuard::set(&[
            ("NBOT_NODE_BIN", decoy_node.to_str().unwrap()),
            ("NBOT_WORKER_ENTRY", decoy_entry.to_str().unwrap()),
        ]);
        // 环境 PATH 上确实存在可解析的 node（旧实现会借此回退），但严格策略必须完全忽略它。
        assert!(
            resolve_executable("node").is_ok(),
            "测试前提：PATH 中存在可用 node 才能证明严格策略没有回退"
        );

        // A) 合法随包资源：无论环境变量指向何处，都返回固定随包路径。
        let valid_root = temp.path.join("valid");
        let (resource_dir, expected) = write_fixture_bundle(&valid_root, b"fixture-node", b"fixture-worker");
        let supervisor = make_supervisor(temp.path.join("storage-valid"));
        supervisor.force_strict_bundle_for_test(resource_dir.clone(), expected.clone());
        let launch = supervisor
            .inner
            .resolve_default_worker_launch()
            .expect("strict policy should resolve bundled fixture");
        assert_eq!(launch.node, resource_dir.join("worker").join("node.exe"));
        assert_eq!(launch.entry, resource_dir.join("worker").join("worker.mjs"));
        assert_ne!(launch.node, decoy_node);
        assert_ne!(launch.entry, decoy_entry);

        // B) 资源目录缺失清单：失败为 worker_missing 并提示修复，绝不使用 NBOT_NODE_BIN/NBOT_WORKER_ENTRY/PATH。
        let empty_root = temp.path.join("empty");
        fs::create_dir_all(&empty_root).unwrap();
        let supervisor_missing = make_supervisor(temp.path.join("storage-missing"));
        supervisor_missing.force_strict_bundle_for_test(empty_root, expected.clone());
        let (reason, detail) = supervisor_missing
            .inner
            .resolve_default_worker_launch()
            .expect_err("missing bundle must fail closed");
        assert_eq!(reason, worker_reason::WORKER_MISSING);
        assert!(detail.contains("请修复或重新安装 NBot 桌面端"), "detail={detail}");
        assert!(detail.contains("worker/bundle-manifest.json"), "detail={detail}");
        assert!(!detail.contains("decoy"));

        // C) 随包组件损坏：同样失败并提示修复，不回退到环境变量指定的替身。
        let broken_root = temp.path.join("broken");
        let (broken_dir, broken_expected) =
            write_fixture_bundle(&broken_root, b"fixture-node", b"fixture-worker");
        fs::write(broken_dir.join("worker").join("worker.mjs"), b"fixture-workeR").unwrap();
        let supervisor_broken = make_supervisor(temp.path.join("storage-broken"));
        supervisor_broken.force_strict_bundle_for_test(broken_dir, broken_expected);
        let (reason, detail) = supervisor_broken
            .inner
            .resolve_default_worker_launch()
            .expect_err("tampered bundle must fail closed");
        assert_eq!(reason, worker_reason::WORKER_MISSING);
        assert!(detail.contains("worker/worker.mjs"), "detail={detail}");
        assert!(detail.contains("请修复或重新安装 NBot 桌面端"), "detail={detail}");
    }

    #[cfg(debug_assertions)]
    #[test]
    fn debug_default_resolution_keeps_dev_env_override() {
        let _env_lock = ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let temp = TempDir::new("dev-env");
        let dev_node = temp.path.join("dev-node.exe");
        let dev_entry = temp.path.join("dev-cli.js");
        fs::write(&dev_node, b"dev-node").unwrap();
        fs::write(&dev_entry, b"dev-entry").unwrap();
        let _env_guard = EnvGuard::set(&[
            ("NBOT_NODE_BIN", dev_node.to_str().unwrap()),
            ("NBOT_WORKER_ENTRY", dev_entry.to_str().unwrap()),
        ]);
        let supervisor = make_supervisor(temp.path.join("storage-dev"));
        let launch = supervisor
            .inner
            .resolve_default_worker_launch()
            .expect("debug build keeps dev env override");
        assert_eq!(launch.node, dev_node);
        assert_eq!(launch.entry, dev_entry);
    }

    /// 纯函数单测：盘符/UNC 逐字前缀、其他逐字形态与 260 码元边界。
    #[test]
    fn windows_verbatim_path_normalization_handles_drive_unc_and_boundary() {
        // 普通路径与无逐字前缀的 UNC 路径保持不变。
        assert_eq!(
            normalize_windows_verbatim_path(r"C:\Users\NBot\resources"),
            r"C:\Users\NBot\resources"
        );
        assert_eq!(
            normalize_windows_verbatim_path(r"\\fileserver\share\NBot\worker"),
            r"\\fileserver\share\NBot\worker"
        );
        // 盘符逐字路径与 UNC 逐字路径剥离前缀。
        assert_eq!(
            normalize_windows_verbatim_path(r"\\?\C:\Users\NBot\resources"),
            r"C:\Users\NBot\resources"
        );
        assert_eq!(
            normalize_windows_verbatim_path(r"\\?\c:\Users\NBot\resources"),
            r"c:\Users\NBot\resources"
        );
        assert_eq!(
            normalize_windows_verbatim_path(r"\\?\UNC\fileserver\share\NBot\worker"),
            r"\\fileserver\share\NBot\worker"
        );
        // 卷 GUID 等非盘符/UNC 形态、畸形 UNC 与缺少分隔符的盘符保持原样，避免破坏有效路径。
        assert_eq!(
            normalize_windows_verbatim_path(
                r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\worker"
            ),
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\worker"
        );
        assert_eq!(
            normalize_windows_verbatim_path(r"\\?\UNC\fileserver"),
            r"\\?\UNC\fileserver"
        );
        assert_eq!(normalize_windows_verbatim_path(r"\\?\C:"), r"\\?\C:");

        // 长度边界：归一化结果 259 个 UTF-16 码元可剥离；达到 260（MAX_PATH）保留逐字前缀。
        let prefix = r"C:\";
        let path_259 = format!("{prefix}{}", "a".repeat(259 - prefix.len()));
        assert_eq!(path_259.encode_utf16().count(), 259);
        assert_eq!(
            normalize_windows_verbatim_path(&format!(r"\\?\{path_259}")),
            path_259
        );
        let path_260 = format!("{prefix}{}", "a".repeat(260 - prefix.len()));
        assert_eq!(path_260.encode_utf16().count(), 260);
        assert_eq!(
            normalize_windows_verbatim_path(&format!(r"\\?\{path_260}")),
            format!(r"\\?\{path_260}")
        );
    }

    /// 回归 V5-WIN-01：`set_resource_dir` 与 `resolve_bundled_worker_launch` 真实接收 `\\?\` 前缀时，
    /// 仍能校验资源清单，且返回给 `CreateProcessW`/argv 的 node.exe 与 worker.mjs 均为标准 Windows 路径。
    #[cfg(target_os = "windows")]
    #[test]
    fn verbatim_resource_dir_is_normalized_for_set_and_bundle_resolution() {
        let temp = TempDir::new("verbatim-resource");
        let root = temp.path.join("resources");
        fs::create_dir_all(&root).unwrap();
        let (resource_dir, expected) =
            write_fixture_bundle(&root, b"fixture-node", b"fixture-worker");
        let verbatim_root = PathBuf::from(format!(r"\\?\{}", resource_dir.display()));
        assert!(verbatim_root.to_string_lossy().starts_with(r"\\?\"));

        // 1) resolve_bundled_worker_launch 直接接收 `\\?\` 前缀输入：仍能读取清单与校验摘要，并输出标准路径。
        let launch =
            resolve_bundled_worker_launch(&verbatim_root, &expected).expect("verbatim bundle");
        assert_eq!(launch.node, resource_dir.join("worker").join("node.exe"));
        assert_eq!(launch.entry, resource_dir.join("worker").join("worker.mjs"));
        assert!(!launch.node.to_string_lossy().starts_with(r"\\?\"));
        assert!(!launch.entry.to_string_lossy().starts_with(r"\\?\"));

        // 2) set_resource_dir 注入 `\\?\` 前缀后，资源根在入口即归一化为标准路径。
        let supervisor = make_supervisor(temp.path.join("storage-verbatim"));
        supervisor.set_resource_dir(verbatim_root.clone());
        assert_eq!(supervisor.resource_root_for_test(), Some(resource_dir.clone()));

        // 3) 严格随包策略使用的强制入口同样得到标准路径（与发布构建解析分支共用同一函数）。
        let supervisor_strict = make_supervisor(temp.path.join("storage-verbatim-strict"));
        supervisor_strict.force_strict_bundle_for_test(verbatim_root, expected);
        let launch_strict = supervisor_strict
            .inner
            .resolve_default_worker_launch()
            .expect("strict policy should resolve verbatim bundle fixture");
        assert_eq!(
            launch_strict.node,
            resource_dir.join("worker").join("node.exe")
        );
        assert_eq!(
            launch_strict.entry,
            resource_dir.join("worker").join("worker.mjs")
        );

        // 4) 工作目录与 NBOT_HOME 的生产来源（LOCALAPPDATA）若为 `\\?\` 前缀，同样归一化为标准路径。
        let storage_root = production_storage_root(Some(std::ffi::OsString::from(
            r"\\?\C:\Users\NBot\AppData\Local",
        )));
        assert_eq!(
            storage_root,
            PathBuf::from(r"C:\Users\NBot\AppData\Local\com.nbot.desktop\worker")
        );
    }
}
