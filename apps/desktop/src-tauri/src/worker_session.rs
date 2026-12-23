//! 桌面壳会话、代际栅栏与脱敏状态（事项 74 · M1/S3）
//! 职责：
//! 1. 维护壳会话 `(bootNonce, generation, serviceGeneration, loginInstanceId, sid, userId, role,
//!    dataEpoch, permissionGeneration, base, installId)` 与脱敏 Tauri 状态 DTO；
//! 2. 以读写栅栏保证本地落盘、建 Job、管道写票与状态上报都在实际提交点复核完整代际，
//!    切代后晚到回执零写入、零状态覆盖；
//! 3. 管理桥接窗口句柄与单调序号，新窗口握手后旧窗口句柄作废。
//! 安全口径：access token 只在壳内存参与 `/auth/me`、签发与取票请求，绝不进入状态、日志或事件。

use crate::worker_storage::{
    base64url_encode, format_unix_ms_utc_iso, random_uuid_v4, sha256_bytes,
};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::{Mutex, RwLock};
use url::Url;
use zeroize::Zeroize;

/// 壳状态枚举（脱敏展示给 S4 浮层；不含任何凭证或内部错误堆栈）。
pub mod worker_state {
    /// 未登录、家人身份或会话无效：需主人登录后才能使用本机代理。
    pub const NEEDS_OWNER: &str = "needs_owner";
    /// 正在核验当前身份或准备配对材料。
    pub const CHECKING: &str = "checking";
    /// 首次配对/重配已提交，等待中枢确认并保存凭证。
    pub const PAIRING: &str = "pairing";
    /// 正在启动并等待本机 Worker 收到 `worker.registered` 确认。
    pub const CONNECTING: &str = "connecting";
    /// 当前安装已获中枢确认在线。
    pub const ONLINE: &str = "online";
    /// 断网或连接断开，保留重试入口。
    pub const OFFLINE: &str = "offline";
    /// 需主人明确确认重新配对（凭证丢失、数据代变化、未决申请待核对等）。
    pub const NEEDS_REPAIR: &str = "needs_repair";
    /// 设备已停用：后台重试不能自行恢复，需主人重新配对。
    pub const REVOKED: &str = "revoked";
    /// 本机安全存储保存失败或回读异常：修复前禁止取票与启动。
    pub const STORAGE_ERROR: &str = "storage_error";
    /// 组件缺失、启动失败或其他本地错误。
    pub const ERROR: &str = "error";
}

/// 脱敏原因标识；具体通俗文案由 S4 浮层映射，家人/未授权响应只给通俗原因。
pub mod worker_reason {
    pub const LOGIN_REQUIRED: &str = "login_required";
    pub const OWNER_REQUIRED: &str = "owner_required";
    pub const SESSION_INVALID: &str = "session_invalid";
    pub const LOGIN_EXPIRED: &str = "login_expired";
    pub const SESSION_MISMATCH: &str = "session_mismatch";
    pub const NETWORK_UNREACHABLE: &str = "network_unreachable";
    pub const HUB_UNAVAILABLE: &str = "hub_unavailable";
    pub const PAIRING_PENDING: &str = "pairing_pending";
    pub const PAIRING_CONFIRM_REQUIRED: &str = "pairing_confirm_required";
    /// S14：首次未决配对暂时 404/离线，沿原申请继续核对，不开新号或新密钥。
    pub const FIRST_PAIRING_PENDING_CONFIRM: &str = "first_pairing_pending_confirm";
    pub const PAIRING_CANCELLED: &str = "pairing_cancelled";
    pub const PAIRING_CONFLICT: &str = "pairing_conflict";
    pub const CHALLENGE_REJECTED: &str = "challenge_rejected";
    pub const PROOF_REJECTED: &str = "proof_rejected";
    pub const CREDENTIAL_STORAGE_FAILED: &str = "credential_storage_failed";
    pub const CREDENTIAL_REVOKED: &str = "credential_revoked";
    pub const CREDENTIAL_INVALID: &str = "credential_invalid";
    pub const CREDENTIAL_LOST: &str = "credential_lost";
    pub const REVISION_CONFLICT: &str = "revision_conflict";
    pub const DEVICE_NOT_FOUND: &str = "device_not_found";
    pub const DATA_EPOCH_CHANGED: &str = "data_epoch_changed";
    pub const WORKER_EXITED: &str = "worker_exited";
    /// M2/S10：本机执行许可到期未续期，已封代并停止当前 Job（等待重新取票/首许可确认）。
    pub const PERMIT_EXPIRED: &str = "permit_expired";
    pub const WORKER_MISSING: &str = "worker_missing";
    pub const WORKER_SPAWN_FAILED: &str = "worker_spawn_failed";
    pub const CONNECTION_LOST: &str = "connection_lost";
    pub const HUB_FORBIDDEN: &str = "hub_forbidden";
    pub const HUB_UPGRADE_REQUIRED: &str = "hub_upgrade_required";
    pub const WINDOW_STALE: &str = "window_stale";
    pub const UNEXPECTED_ERROR: &str = "unexpected_error";
}

/// 对外只读脱敏状态 DTO：与 `02` §6.2 约定字段一致；无权时 `installId`/`connectionId` 为空。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerShellStatus {
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_confirmed_at: Option<String>,
}

impl WorkerShellStatus {
    /// 启动初始态：尚未收到任何已核验主人会话，需主人登录。
    pub fn initial() -> Self {
        Self {
            generation: 0,
            install_id: None,
            connection_id: None,
            state: worker_state::NEEDS_OWNER.to_string(),
            reason_code: Some(worker_reason::LOGIN_REQUIRED.to_string()),
            last_confirmed_at: None,
        }
    }

    /// 无主人权限的脱敏状态：清空安装与连接详情，只保留状态与通俗原因。
    pub fn needs_owner(generation: u64, reason: &str) -> Self {
        Self {
            generation,
            install_id: None,
            connection_id: None,
            state: worker_state::NEEDS_OWNER.to_string(),
            reason_code: Some(reason.to_string()),
            last_confirmed_at: None,
        }
    }
}

/// 前端桥接窗口令牌：壳颁发句柄 + 单调序号；新窗口握手后旧句柄的调用一律作废。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BridgeToken {
    pub handle: String,
    pub sequence: u64,
}

/// 命令响应信封：展平状态字段并附带调用方下次应使用的窗口句柄与序号。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSessionEnvelope {
    #[serde(flatten)]
    pub status: WorkerShellStatus,
    pub bridge_handle: String,
    pub bridge_sequence: u64,
}

impl WorkerSessionEnvelope {
    pub fn new(status: WorkerShellStatus, bridge_handle: String, bridge_sequence: u64) -> Self {
        Self {
            status,
            bridge_handle,
            bridge_sequence,
        }
    }
}

/// AuthContext 已核验的登录快照与当前 access token（仅 Rust 内存使用，绝不出现在响应/日志）。
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerSessionSnapshot {
    pub base: String,
    pub access_token: String,
    pub user_id: String,
    pub sid: String,
    pub role: String,
    pub data_epoch: String,
    pub permission_generation: String,
    pub login_instance_id: String,
    #[serde(default)]
    pub service_generation: u64,
    #[serde(default)]
    pub bridge_handle: Option<String>,
    #[serde(default)]
    pub bridge_sequence: Option<u64>,
}

impl fmt::Debug for WorkerSessionSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkerSessionSnapshot")
            .field("base", &self.base)
            .field("access_token", &"<redacted>")
            .field("user_id", &self.user_id)
            .field("sid", &self.sid)
            .field("role", &self.role)
            .field("data_epoch", &self.data_epoch)
            .field("permission_generation", &self.permission_generation)
            .field("login_instance_id", &self.login_instance_id)
            .field("service_generation", &self.service_generation)
            .field("bridge_handle", &self.bridge_handle)
            .field("bridge_sequence", &self.bridge_sequence)
            .finish()
    }
}

impl Drop for WorkerSessionSnapshot {
    fn drop(&mut self) {
        self.access_token.zeroize();
    }
}

impl WorkerSessionSnapshot {
    /// 基础字段存在性与格式校验（不访问网络）；非法输入直接拒绝，不替换当前身份。
    pub fn validate_shape(&self) -> Result<String, &'static str> {
        let normalized_base = normalize_hub_base(&self.base)?;
        if self.access_token.trim().is_empty() {
            return Err("access_token_required");
        }
        if !is_canonical_uuid_like(&self.user_id) {
            return Err("user_id_invalid");
        }
        if self.sid.trim().is_empty() || self.sid.len() > 128 {
            return Err("sid_invalid");
        }
        if self.role != "owner" && self.role != "family" {
            return Err("role_invalid");
        }
        if !is_canonical_uuid_like(&self.data_epoch) {
            return Err("data_epoch_invalid");
        }
        if self.permission_generation.trim().is_empty()
            || self.permission_generation.len() > 64
            || !self
                .permission_generation
                .bytes()
                .all(|b| b.is_ascii_digit() || b == b'-' || b == b'_')
        {
            return Err("permission_generation_invalid");
        }
        if self.login_instance_id.trim().is_empty() || self.login_instance_id.len() > 128 {
            return Err("login_instance_id_invalid");
        }
        Ok(normalized_base)
    }
}

fn is_canonical_uuid_like(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

/// `/api/v1/auth/me` 的 `data.user` 结构（只取校验所需字段）。
#[derive(Debug, Clone, Deserialize)]
pub struct AuthMeUser {
    pub id: String,
    pub role: String,
    #[serde(default)]
    pub status: Option<String>,
}

/// `/api/v1/auth/me` 的 `data` 结构；缺字段按核验失败处理，绝不回退信任前端快照。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthMeData {
    pub user: AuthMeUser,
    #[serde(default)]
    pub sid: Option<String>,
    #[serde(default)]
    pub device_type: Option<String>,
    #[serde(default)]
    pub data_epoch: Option<String>,
    #[serde(default)]
    pub permission_generation: Option<String>,
}

/// 身份核验失败分类；用于把失败映射为脱敏状态原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionVerifyFailure {
    NotOwner,
    SessionInvalid,
    LoginExpired,
    Network,
    HubUnavailable,
    Protocol,
}

impl SessionVerifyFailure {
    pub fn reason_code(self) -> &'static str {
        match self {
            SessionVerifyFailure::NotOwner => worker_reason::OWNER_REQUIRED,
            SessionVerifyFailure::SessionInvalid => worker_reason::SESSION_MISMATCH,
            SessionVerifyFailure::LoginExpired => worker_reason::LOGIN_EXPIRED,
            SessionVerifyFailure::Network => worker_reason::NETWORK_UNREACHABLE,
            SessionVerifyFailure::HubUnavailable => worker_reason::HUB_UNAVAILABLE,
            SessionVerifyFailure::Protocol => worker_reason::UNEXPECTED_ERROR,
        }
    }
}

/// 逐项核对 `/auth/me` 返回与前端快照：必须当前有效主人、桌面登录会话、同 sid/数据代/权限代。
pub fn evaluate_auth_me(
    snapshot: &WorkerSessionSnapshot,
    me: &AuthMeData,
) -> Result<(), SessionVerifyFailure> {
    if snapshot.role != "owner" {
        return Err(SessionVerifyFailure::NotOwner);
    }
    if me.user.role != "owner" {
        return Err(SessionVerifyFailure::NotOwner);
    }
    if let Some(status) = &me.user.status {
        if status != "active" {
            return Err(SessionVerifyFailure::LoginExpired);
        }
    }
    if me.user.id != snapshot.user_id {
        return Err(SessionVerifyFailure::SessionInvalid);
    }
    if me.device_type.as_deref() != Some("desktop") {
        return Err(SessionVerifyFailure::NotOwner);
    }
    if me.sid.as_deref() != Some(snapshot.sid.as_str()) {
        return Err(SessionVerifyFailure::SessionInvalid);
    }
    if me.data_epoch.as_deref() != Some(snapshot.data_epoch.as_str()) {
        return Err(SessionVerifyFailure::SessionInvalid);
    }
    if me.permission_generation.as_deref() != Some(snapshot.permission_generation.as_str()) {
        return Err(SessionVerifyFailure::SessionInvalid);
    }
    Ok(())
}

/// 已核验的壳活动会话（access token 只存内存，Drop 清零）。
#[derive(Clone)]
pub struct ActiveSession {
    pub login_instance_id: String,
    pub sid: String,
    pub user_id: String,
    pub role: String,
    pub data_epoch: String,
    pub permission_generation: String,
    pub base: String,
    pub service_generation: u64,
    pub access_token: String,
    pub install_id: Option<String>,
}

impl fmt::Debug for ActiveSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActiveSession")
            .field("login_instance_id", &self.login_instance_id)
            .field("sid", &self.sid)
            .field("user_id", &self.user_id)
            .field("role", &self.role)
            .field("data_epoch", &self.data_epoch)
            .field("permission_generation", &self.permission_generation)
            .field("base", &self.base)
            .field("service_generation", &self.service_generation)
            .field("access_token", &"<redacted>")
            .field("install_id", &self.install_id)
            .finish()
    }
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.access_token.zeroize();
    }
}

impl ActiveSession {
    /// 用通过 `/auth/me` 核验的快照构造活动会话；access token 归壳内存独占。
    pub fn from_verified_snapshot(snapshot: WorkerSessionSnapshot, normalized_base: String) -> Self {
        Self {
            login_instance_id: snapshot.login_instance_id.clone(),
            sid: snapshot.sid.clone(),
            user_id: snapshot.user_id.clone(),
            role: "owner".to_string(),
            data_epoch: snapshot.data_epoch.clone(),
            permission_generation: snapshot.permission_generation.clone(),
            base: normalized_base,
            service_generation: snapshot.service_generation,
            access_token: snapshot.access_token.clone(),
            install_id: None,
        }
    }

    /// 同主体同 sid 续期判定键：这些字段不变时仅更新 access token，不换代、不重启 Worker。
    pub fn renewal_matches(&self, other: &ActiveSession) -> bool {
        self.login_instance_id == other.login_instance_id
            && self.sid == other.sid
            && self.user_id == other.user_id
            && self.role == other.role
            && self.data_epoch == other.data_epoch
            && self.permission_generation == other.permission_generation
            && self.base == other.base
            && self.service_generation == other.service_generation
    }
}

/// 一次本地提交（落盘、建 Job、写票、状态上报）必须完整匹配的代际栅栏。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionFence {
    pub boot_nonce: String,
    pub generation: u64,
    pub service_generation: u64,
    pub login_instance_id: String,
    pub sid: String,
    pub user_id: String,
    pub role: String,
    pub data_epoch: String,
    pub permission_generation: String,
    pub base: String,
    pub install_id: Option<String>,
}

impl SessionFence {
    fn from_parts(boot_nonce: &str, generation: u64, session: &ActiveSession) -> Self {
        Self {
            boot_nonce: boot_nonce.to_string(),
            generation,
            service_generation: session.service_generation,
            login_instance_id: session.login_instance_id.clone(),
            sid: session.sid.clone(),
            user_id: session.user_id.clone(),
            role: session.role.clone(),
            data_epoch: session.data_epoch.clone(),
            permission_generation: session.permission_generation.clone(),
            base: session.base.clone(),
            install_id: session.install_id.clone(),
        }
    }
}

/// 桥接窗口状态：句柄 + 调用方下一次必须携带的单调序号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeState {
    pub handle: String,
    pub next_sequence: u64,
}

/// 会话注册表内部状态；所有变更都需持有写栅栏（见 `SessionRegistry::with_write`）。
pub struct RegistryState {
    pub boot_nonce: String,
    pub generation: u64,
    pub session: Option<ActiveSession>,
    pub bridge: Option<BridgeState>,
}

impl RegistryState {
    /// 完整代际比对：任一字段（含 installId）变化都视为过代。
    pub fn matches_fence(&self, fence: &SessionFence) -> bool {
        if self.boot_nonce != fence.boot_nonce || self.generation != fence.generation {
            return false;
        }
        let Some(session) = &self.session else {
            return false;
        };
        session.service_generation == fence.service_generation
            && session.login_instance_id == fence.login_instance_id
            && session.sid == fence.sid
            && session.user_id == fence.user_id
            && session.role == fence.role
            && session.data_epoch == fence.data_epoch
            && session.permission_generation == fence.permission_generation
            && session.base == fence.base
            && session.install_id == fence.install_id
    }

    pub fn current_fence(&self) -> Option<SessionFence> {
        self.session
            .as_ref()
            .map(|session| SessionFence::from_parts(&self.boot_nonce, self.generation, session))
    }
}

/// 掌握切代栅栏的会话注册表：
/// - `with_write` 独占写栅栏，切换/失效与窗口握手在此完成；
/// - `with_current` 持读栅栏校验完整代际后执行提交（磁盘写入、建 Job、写票、状态上报），
///   与 `with_write` 互斥，保证提交要么全部发生在切代前，要么在切代后零执行；
/// - 普通只读查询不阻塞网络 I/O，也不持有栅栏。
pub struct SessionRegistry {
    state: Mutex<RegistryState>,
    gate: RwLock<()>,
}

impl SessionRegistry {
    pub fn new() -> Self {
        let boot_nonce = random_uuid_v4().unwrap_or_else(|_| "boot-nonce-unavailable".to_string());
        Self {
            state: Mutex::new(RegistryState {
                boot_nonce,
                generation: 0,
                session: None,
                bridge: None,
            }),
            gate: RwLock::new(()),
        }
    }

    pub fn boot_nonce(&self) -> String {
        self.lock_state().boot_nonce.clone()
    }

    pub fn current_generation(&self) -> u64 {
        self.lock_state().generation
    }

    pub fn current_fence(&self) -> Option<SessionFence> {
        self.lock_state().current_fence()
    }

    pub fn is_current(&self, fence: &SessionFence) -> bool {
        self.lock_state().matches_fence(fence)
    }

    /// 当前活动会话副本（含 access token）；仅供壳内存组装受控 HTTP 请求。
    pub fn current_session(&self) -> Option<ActiveSession> {
        self.lock_state().session.clone()
    }

    /// 仅当完整代际栅栏仍然匹配时返回活动会话副本；过代返回 None。
    pub fn session_for_fence(&self, fence: &SessionFence) -> Option<ActiveSession> {
        let state = self.lock_state();
        if !state.matches_fence(fence) {
            return None;
        }
        state.session.clone()
    }

    /// 只读判定：候选会话是否与当前已验证会话属于同主体同 sid 续期。
    pub fn is_renewal_match(&self, candidate: &ActiveSession) -> bool {
        self.lock_state()
            .session
            .as_ref()
            .map(|current| current.renewal_matches(candidate))
            .unwrap_or(false)
    }

    /// 独占写栅栏执行状态变更；调用方在此完成代际递增、清空会话、轮换窗口句柄与状态发布。
    pub fn with_write<T>(&self, f: impl FnOnce(&mut RegistryState) -> T) -> T {
        let _gate = self.gate.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut state = self.lock_state();
        f(&mut state)
    }

    /// 读栅栏下校验完整代际后执行提交闭包；切代与之互斥，过代直接返回 `None` 且不执行闭包。
    pub fn with_current<T>(&self, fence: &SessionFence, f: impl FnOnce() -> T) -> Option<T> {
        let _gate = self.gate.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let state = self.lock_state();
            if !state.matches_fence(fence) {
                return None;
            }
        }
        Some(f())
    }

    /// 轮换/验证窗口令牌：`token = None` 表示新窗口握手，生成新句柄并使旧句柄永久失效。
    /// 返回调用方下一次请求必须使用的 `(handle, sequence)`。
    pub fn authorize_bridge(&self, token: Option<&BridgeToken>) -> Result<(String, u64), BridgeDenied> {
        let _gate = self.gate.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut state = self.lock_state();
        let Some(bridge) = state.bridge.as_mut() else {
            return Err(BridgeDenied);
        };
        let Some(token) = token else {
            return Err(BridgeDenied);
        };
        if token.handle != bridge.handle || token.sequence != bridge.next_sequence {
            return Err(BridgeDenied);
        }
        bridge.next_sequence = bridge.next_sequence.saturating_add(1);
        Ok((bridge.handle.clone(), bridge.next_sequence))
    }

    /// 只读核对窗口令牌是否仍为当前句柄与下一序号（不推进序号）。
    pub fn peek_bridge(&self, token: &BridgeToken) -> bool {
        self.lock_state()
            .bridge
            .as_ref()
            .map(|bridge| bridge.handle == token.handle && bridge.next_sequence == token.sequence)
            .unwrap_or(false)
    }

    /// 当前窗口句柄与下一序号快照；没有有效窗口令牌时返回 None。
    pub fn current_bridge(&self) -> Option<(String, u64)> {
        self.lock_state()
            .bridge
            .as_ref()
            .map(|bridge| (bridge.handle.clone(), bridge.next_sequence))
    }

    /// 读取当前窗口句柄与下一序号（用于没有窗口令牌时的旧页兼容判断）。
    pub fn has_active_bridge(&self) -> bool {
        self.lock_state().bridge.is_some()
    }

    /// 在写栅栏内轮换新窗口句柄：只在没有有效句柄或显式握手时调用。
    pub fn rotate_bridge_in(&mut self, state: &mut RegistryState) -> Result<(String, u64), ()> {
        let handle = random_uuid_v4().map_err(|_| ())?;
        state.bridge = Some(BridgeState {
            handle: handle.clone(),
            next_sequence: 1,
        });
        Ok((handle, 1))
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, RegistryState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for SessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// 窗口句柄/序号不匹配（旧页、旧窗口或重放命令）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BridgeDenied;

/// 规范化 Hub 基址：
/// - 只接受 http/https，拒绝 userinfo、query、fragment 与非根路径之外的任意跳转面；
/// - 去除默认端口与末尾斜杠、主机小写化；
/// - 非 loopback 必须使用 HTTPS，loopback 允许 http 以便本地隔离测试。
pub fn normalize_hub_base(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("base_required");
    }
    let parsed = Url::parse(trimmed).map_err(|_| "base_invalid")?;
    match parsed.scheme() {
        "https" | "http" => {}
        _ => return Err("base_scheme_invalid"),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("base_userinfo_forbidden");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("base_query_forbidden");
    }
    let host = parsed.host_str().ok_or("base_host_required")?;
    let is_loopback = is_loopback_host(host);
    if parsed.scheme() == "http" && !is_loopback {
        return Err("base_https_required");
    }
    let path = parsed.path().trim_end_matches('/');
    let mut normalized = format!(
        "{}://{}",
        parsed.scheme(),
        parsed.host_str().ok_or("base_host_required")?
    );
    if let Some(port) = parsed.port() {
        normalized.push_str(&format!(":{port}"));
    }
    if !path.is_empty() {
        normalized.push_str(path);
    }
    Ok(normalized)
}

/// 判断主机是否为本机回环地址（仅此类地址允许 http 本地隔离测试）。
pub fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    trimmed
        .parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// 由规范化基址推导 Worker 反向连接 WebSocket 地址（`/ws/worker`），不携带任何凭据。
pub fn derive_worker_ws_url(normalized_base: &str) -> Result<String, &'static str> {
    let parsed = Url::parse(normalized_base).map_err(|_| "base_invalid")?;
    let scheme = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        _ => return Err("base_scheme_invalid"),
    };
    let host = parsed.host_str().ok_or("base_host_required")?;
    let host_part = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let port_part = parsed.port().map(|port| format!(":{port}")).unwrap_or_default();
    Ok(format!("{scheme}://{host_part}{port_part}/ws/worker"))
}

/// 解析 RFC 3339/ISO-8601 UTC 时间戳为 Unix 毫秒（用于挑战与票有效期核对）。
pub fn parse_rfc3339_utc_ms(value: &str) -> Result<u128, String> {
    let text = value.trim();
    if text.len() < 20 {
        return Err("时间格式无效".to_string());
    }
    let bytes = text.as_bytes();
    let parse_num = |range: std::ops::Range<usize>| -> Result<i64, String> {
        let slice = std::str::from_utf8(&bytes[range]).map_err(|_| "时间格式无效".to_string())?;
        slice.parse::<i64>().map_err(|_| "时间格式无效".to_string())
    };
    let year = parse_num(0..4)?;
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' || bytes[13] != b':' || bytes[16] != b':' {
        return Err("时间格式无效".to_string());
    }
    let month = parse_num(5..7)?;
    let day = parse_num(8..10)?;
    let hour = parse_num(11..13)?;
    let minute = parse_num(14..16)?;
    let second = parse_num(17..19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return Err("时间值超出范围".to_string());
    }
    let mut index = 19;
    let mut millis: i64 = 0;
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        let frac = &text[start..index];
        if frac.is_empty() {
            return Err("时间小数位无效".to_string());
        }
        let padded = format!("{:0<3}", &frac[..frac.len().min(3)]);
        millis = padded.parse::<i64>().map_err(|_| "时间小数位无效".to_string())?;
    }
    let offset_seconds: i64;
    if index < bytes.len() && (bytes[index] == b'Z' || bytes[index] == b'z') {
        offset_seconds = 0;
        index += 1;
    } else if index + 6 <= bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        let sign = if bytes[index] == b'+' { 1 } else { -1 };
        if bytes[index + 3] != b':' {
            return Err("时间偏移格式无效".to_string());
        }
        let offset_hour = parse_num(index + 1..index + 3)?;
        let offset_minute = parse_num(index + 4..index + 6)?;
        offset_seconds = sign * (offset_hour * 3600 + offset_minute * 60);
        index += 6;
    } else {
        return Err("时间缺少时区".to_string());
    }
    if index != bytes.len() {
        return Err("时间尾随字符无效".to_string());
    }
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds;
    if seconds < 0 {
        return Err("时间早于 Unix 纪元".to_string());
    }
    Ok((seconds as u128) * 1000 + millis as u128)
}

/// 公历日期转 Unix 纪元天数（与 `worker_storage::civil_from_days` 互逆）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// 当前 UTC 毫秒时间戳。
pub fn now_unix_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

/// 当前 UTC ISO-8601 文本（毫秒精度）。
pub fn now_utc_iso() -> String {
    format_unix_ms_utc_iso(now_unix_ms())
}

/// 生成与 `packages/shared/src/workerDevices.ts` 同口径的安装公钥指纹：`base64url(sha256(rawPublicKey))`。
pub fn public_key_fingerprint(public_key_raw: &[u8; 32]) -> String {
    base64url_encode(&sha256_bytes(public_key_raw))
}

/// 对显示用主机名去除控制字符并裁剪；1–128 字符，与 Hub 端清洗规则一致。
pub fn sanitize_hostname(input: &str) -> String {
    let mut cleaned = String::new();
    for ch in input.chars() {
        let code = ch as u32;
        if code <= 0x1f || (0x7f..=0x9f).contains(&code) {
            continue;
        }
        cleaned.push(ch);
    }
    let trimmed = cleaned.trim();
    let bounded: String = trimmed.chars().take(128).collect();
    if bounded.is_empty() {
        "desktop".to_string()
    } else {
        bounded
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_base_normalization_rules() {
        assert_eq!(
            normalize_hub_base("  https://Example.COM:443/hub/  ").unwrap(),
            "https://example.com/hub"
        );
        assert_eq!(
            normalize_hub_base("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            normalize_hub_base("http://[::1]:9000/").unwrap(),
            "http://[::1]:9000"
        );
        assert!(normalize_hub_base("http://example.com").is_err());
        assert!(normalize_hub_base("ftp://example.com").is_err());
        assert!(normalize_hub_base("https://user:pw@example.com").is_err());
        assert!(normalize_hub_base("https://example.com/?x=1").is_err());
        assert!(normalize_hub_base("").is_err());
    }

    #[test]
    fn ws_url_derivation() {
        assert_eq!(
            derive_worker_ws_url("https://hub.example.com").unwrap(),
            "wss://hub.example.com/ws/worker"
        );
        assert_eq!(
            derive_worker_ws_url("http://127.0.0.1:8787").unwrap(),
            "ws://127.0.0.1:8787/ws/worker"
        );
    }

    #[test]
    fn rfc3339_parse_matches_storage_formatter() {
        let ms = 1_782_380_000_123u128;
        let text = format_unix_ms_utc_iso(ms);
        assert_eq!(parse_rfc3339_utc_ms(&text).unwrap(), ms);
        assert_eq!(
            parse_rfc3339_utc_ms("2026-06-25T17:33:20.123+08:00").unwrap(),
            ms
        );
        assert!(parse_rfc3339_utc_ms("not-a-time").is_err());
    }
}
