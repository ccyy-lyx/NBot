//! 桌面端 Worker 边车统一看护器（事项 74 · M1/S3 重写）
//! 职责：
//! 1. 仅由主窗口 `sync_worker_session` 经 `/auth/me` 核验主人身份后启动；setup 不再按环境变量自动拉起；
//! 2. 串行处理会话切换、失效、重启、显式重配与退出清理；本地保存私钥/凭证/未决申请，经私有管道只交付一次性短票；
//! 3. 托管进程经单一 Windows Job 挂起创建并分配，正常退出、崩溃、换号、切服与彻底退出均回收整棵托管树；
//! 4. 所有落盘、建 Job、写票、状态上报都在实际提交点复核完整代际；晚到回执零写入、零状态覆盖；
//! 5. 独立 CLI Worker 使用自己的命令行与环境变量，不进入本 Job，也不受桌面退出影响。
//! 边界声明：本模块只做进程与连接托管，不在 Rust 层重写聊天、记忆、工作流或 ACP 业务逻辑。

use crate::worker_job::{
    resolve_executable, spawn_suspended_in_job, ManagedWorker, SpawnSpec,
};
use crate::worker_pairing::{
    verify_worker_session, HubTransport, PairingError, PairingErrorKind, PairingHooks,
    PairingRuntime, WinHttpTransport,
};
use crate::worker_pipe::{
    spawn_pipe_reader, PipeEventHandler, PipeWriter, RegisteredPayload,
};
use crate::worker_session::{
    derive_worker_ws_url, now_utc_iso, worker_reason, worker_state, ActiveSession, BridgeState,
    BridgeToken, SessionFence, SessionRegistry, SessionVerifyFailure, WorkerSessionEnvelope,
    WorkerSessionSnapshot, WorkerShellStatus,
};
use crate::worker_storage::{
    random_uuid_v4, PartitionStorage, SecretCipher, WorkerStorage,
};
use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 主窗口可订阅的脱敏状态事件名；载荷字段与 `WorkerShellStatus` 一致。
pub const WORKER_STATUS_EVENT: &str = "nbot:worker-status";
const STALE_WINDOW_MESSAGE: &str = "窗口会话已失效，请刷新页面后重试";
const OWNER_REQUIRED_MESSAGE: &str = "需要主人登录后才能管理这台电脑的本地代理";
const WORKER_ENTRY_FALLBACK: &str = "../../../packages/worker/dist/cli.js";

/// 状态事件接收器（主进程注入 Tauri `emit`，测试注入内存收集器）。
pub type StatusSink = Arc<dyn Fn(WorkerShellStatus) + Send + Sync>;
/// 测试提交点钩子：仅用于在关键阶段挂起并切代验证零副作用。
pub type TestHook = Arc<dyn Fn(&'static str) + Send + Sync>;

/// 托管 Worker 启动方式：生产按 Node + 构建入口解析；自动化测试可注入固定可执行文件与参数。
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
        let storage_root = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .map(|base| base.join("com.nbot.desktop").join("worker"))
            .unwrap_or_default();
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

struct PendingConnection {
    connection_id: String,
    revision: u64,
}

struct ActiveWorker {
    id: u64,
    fence: SessionFence,
    install_id: String,
    pid: u32,
    writer: Arc<PipeWriter>,
    managed: Arc<ManagedWorker>,
    pending_connection: Mutex<Option<PendingConnection>>,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
    terminal: std::sync::atomic::AtomicBool,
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
    /// 供 S5/主进程复用：解析 Worker 入口（开发态支持环境变量覆盖与相对路径）。
    pub fn resolve_worker_entry() -> Option<PathBuf> {
        resolve_worker_entry_default()
    }
}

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

impl SupervisorInner {
    fn lock_state(&self) -> std::sync::MutexGuard<'_, SupervisorState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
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

    fn stop_taken_worker(&self, worker: &Arc<ActiveWorker>) {
        worker.terminal.store(true, Ordering::SeqCst);
        // 先封私有管道写端，再终止 Job 内整棵进程树并等待活动进程归零；只影响本 Job。
        worker.writer.close();
        let _ = worker.managed.terminate_and_wait(Duration::from_secs(5));
        // 读线程句柄保留在 ActiveWorker 中，随 Arc 释放自动分离；其后续票据写入因代际不符被拒绝。
        let _ = worker.reader_handle.lock().map(|mut slot| slot.take());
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
                    self.stop_taken_worker(worker);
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
                        self.stop_taken_worker(worker);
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
                self.stop_taken_worker(worker);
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
            self.stop_taken_worker(worker);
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
            self.stop_taken_worker(worker);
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
                    self.stop_taken_worker(worker);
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
            self.stop_taken_worker(worker);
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
                        SpawnOutcome::SpawnFailed { reason_code, .. } => {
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
            WorkerLaunch::Default => {
                let node_raw = env::var("NBOT_NODE_BIN")
                    .ok()
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| "node".to_string());
                let node = match resolve_executable(node_raw.trim()) {
                    Ok(path) => path,
                    Err(_) => {
                        return SpawnOutcome::SpawnFailed {
                            reason_code: worker_reason::WORKER_SPAWN_FAILED,
                            detail: "未找到可用的 Node 运行环境".to_string(),
                        }
                    }
                };
                let Some(entry) = resolve_worker_entry_default() else {
                    return SpawnOutcome::SpawnFailed {
                        reason_code: worker_reason::WORKER_MISSING,
                        detail: "未找到本地 Worker 构建入口".to_string(),
                    };
                };
                (node, vec![entry.to_string_lossy().into_owned()])
            }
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
            pending_connection: Mutex::new(None),
            reader_handle: Mutex::new(None),
            terminal: std::sync::atomic::AtomicBool::new(false),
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
        &self,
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
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown || state.worker.as_ref().map(|w| w.id) != Some(worker_id) {
                return;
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
        });
    }

    fn handle_unregistered(&self, worker_id: u64, fence: &SessionFence) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown || state.worker.as_ref().map(|w| w.id) != Some(worker_id) {
                return;
            }
            if state.terminal_reason.is_some() {
                return;
            }
            if let Some(worker) = state.worker.as_ref() {
                if let Ok(mut slot) = worker.pending_connection.lock() {
                    *slot = None;
                }
            }
            if state.status.state == worker_state::ONLINE
                || state.status.state == worker_state::CONNECTING
            {
                state.status.connection_id = None;
                state.status.state = worker_state::OFFLINE.to_string();
                state.status.reason_code = Some(worker_reason::CONNECTION_LOST.to_string());
                let status = state.status.clone();
                self.emit_status(&status);
            }
        });
    }

    fn handle_channel_closed(&self, worker_id: u64, fence: &SessionFence) {
        self.registry.with_current(fence, || {
            let mut state = self.lock_state();
            if state.shutdown || state.worker.as_ref().map(|w| w.id) != Some(worker_id) {
                return;
            }
            if state.terminal_reason.is_some() {
                return;
            }
            if let Some(worker) = state.worker.as_ref() {
                if let Ok(mut slot) = worker.pending_connection.lock() {
                    *slot = None;
                }
            }
            if state.status.state == worker_state::ONLINE
                || state.status.state == worker_state::CONNECTING
            {
                state.status.connection_id = None;
                state.status.state = worker_state::OFFLINE.to_string();
                state.status.reason_code = Some(worker_reason::CONNECTION_LOST.to_string());
                let status = state.status.clone();
                self.emit_status(&status);
            }
        });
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
        // 进程意外退出时同样终止 Job 内遗留的后代进程，避免托管树脱管。
        if let Some(worker) = &worker {
            let _ = worker.managed.terminate_and_wait(Duration::from_secs(2));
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
                    self.stop_taken_worker(worker);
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
                self.stop_taken_worker(worker);
            }
        }
    }
}

struct WorkerPipeHandler {
    inner: Weak<SupervisorInner>,
    worker_id: u64,
    fence: SessionFence,
    install_id: String,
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
