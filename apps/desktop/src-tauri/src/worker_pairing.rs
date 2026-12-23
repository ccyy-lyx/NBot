//! 桌面 Shell 配对、签发、取票与本机凭证材料（事项 74 · M1/S3）
//! 职责：
//! 1. 按 `02` §6.2/§6.5 驱动首次配对、找回原申请、显式重配与撤销墓碑；Ed25519 安装证明原文逐项核对后签名；
//! 2. 发首次请求前先原子落盘 `pendingPairing`，找回/收到 `installId` 后先补存再发 `issue`；
//! 3. 取票前重新回读 DPAPI 凭证；保存/回读异常一律阻断取票；一切本地提交都经 `SessionRegistry` 完整代际复核；
//! 4. 提供无第三方运行时依赖的 WinHTTP JSON 传输（禁跨源重定向、默认证书校验）供壳与隔离测试使用。
//! 安全口径：秘密只经内存传递；错误与日志只含状态/错误码，不包含票据、凭证、私钥或 access token。

use crate::worker_session::{
    evaluate_auth_me, now_unix_ms, parse_rfc3339_utc_ms, public_key_fingerprint,
    sanitize_hostname, AuthMeData, SessionFence, SessionRegistry, SessionVerifyFailure,
    WorkerSessionSnapshot,
};
use crate::worker_storage::{
    base64url_decode, base64url_encode, is_base64url_len, is_canonical_uuid, random_uuid_v4,
    CredentialRecord, DeviceIdentityRecord, PartitionStorage, PendingPairingRecord, StorageError,
};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Map, Value};
use std::fmt;
use std::sync::Arc;
use url::Url;
use zeroize::Zeroize;

/// 与 `packages/shared/src/workerDevices.ts` 同值的协议常量。
pub const WORKER_DEVICE_PROTOCOL_VERSION: u64 = 1;
pub const WORKER_DEVICE_HUB_SERVICE: &str = "nbot-hub";
pub const WORKER_DEVICE_HOSTNAME_MAX: usize = 128;
pub const MAX_HTTP_RESPONSE_BYTES: usize = 1024 * 1024;
const ED25519_PUBLIC_BYTES: usize = 32;
const ED25519_SIGNATURE_CHARS: usize = 86;

/// 配对/取票错误分类；仅携带安全短说明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingErrorKind {
    Superseded,
    Storage,
    Network,
    HubUnavailable,
    Unauthorized,
    Forbidden,
    PairingSessionForbidden,
    DeviceRevoked,
    CredentialInvalid,
    CredentialLost,
    ConfirmationRequired,
    DataEpochChanged,
    FirstPairingPendingConfirm,
    PairingPendingConfirm,
    PairingCancelled,
    PairingConflict,
    ChallengeInvalid,
    ProofInvalid,
    RevisionConflict,
    DeviceNotFound,
    UpgradeRequired,
    Protocol,
}

/// 配对/取票错误：`kind` 决定状态映射与是否可自动重试，`detail` 绝不包含秘密。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingError {
    pub kind: PairingErrorKind,
    pub detail: String,
}

impl PairingError {
    pub fn new(kind: PairingErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }

    /// 映射到脱敏状态 `reasonCode`。
    pub fn reason_code(&self) -> &'static str {
        use crate::worker_session::worker_reason as reason;
        match self.kind {
            PairingErrorKind::Superseded => "superseded",
            PairingErrorKind::Storage => reason::CREDENTIAL_STORAGE_FAILED,
            PairingErrorKind::Network => reason::NETWORK_UNREACHABLE,
            PairingErrorKind::HubUnavailable => reason::HUB_UNAVAILABLE,
            PairingErrorKind::Unauthorized => reason::LOGIN_EXPIRED,
            PairingErrorKind::Forbidden => reason::HUB_FORBIDDEN,
            PairingErrorKind::PairingSessionForbidden => reason::OWNER_REQUIRED,
            PairingErrorKind::DeviceRevoked => reason::CREDENTIAL_REVOKED,
            PairingErrorKind::CredentialInvalid => reason::CREDENTIAL_INVALID,
            PairingErrorKind::CredentialLost | PairingErrorKind::ConfirmationRequired => {
                reason::CREDENTIAL_LOST
            }
            PairingErrorKind::DataEpochChanged => reason::DATA_EPOCH_CHANGED,
            PairingErrorKind::FirstPairingPendingConfirm => {
                reason::FIRST_PAIRING_PENDING_CONFIRM
            }
            PairingErrorKind::PairingPendingConfirm => reason::FIRST_PAIRING_PENDING_CONFIRM,
            PairingErrorKind::PairingCancelled => reason::PAIRING_CANCELLED,
            PairingErrorKind::PairingConflict => reason::PAIRING_CONFLICT,
            PairingErrorKind::ChallengeInvalid => reason::CHALLENGE_REJECTED,
            PairingErrorKind::ProofInvalid => reason::PROOF_REJECTED,
            PairingErrorKind::RevisionConflict => reason::REVISION_CONFLICT,
            PairingErrorKind::DeviceNotFound => reason::DEVICE_NOT_FOUND,
            PairingErrorKind::UpgradeRequired => reason::HUB_UPGRADE_REQUIRED,
            PairingErrorKind::Protocol => reason::UNEXPECTED_ERROR,
        }
    }

    /// 是否可自动退避重试（仅网络与中枢临时不可用）。
    pub fn is_transient(&self) -> bool {
        matches!(self.kind, PairingErrorKind::Network | PairingErrorKind::HubUnavailable)
    }

    /// 返回给私有管道的固定中文短句（不拼接服务器原文）。
    pub fn pipe_message(&self) -> &'static str {
        match self.kind {
            PairingErrorKind::Superseded => "会话已切换，请重试",
            PairingErrorKind::Storage => "本机安全存储异常，请修复后重试",
            PairingErrorKind::Network | PairingErrorKind::HubUnavailable => {
                "网络暂时不可用，请稍后重试"
            }
            PairingErrorKind::Unauthorized => "登录状态已变化，请重新登录",
            PairingErrorKind::Forbidden | PairingErrorKind::PairingSessionForbidden => {
                "需要主人登录后重试"
            }
            PairingErrorKind::DeviceRevoked => "这台电脑已停用，需主人重新配对",
            PairingErrorKind::CredentialInvalid => "设备凭证无效，需主人重新配对",
            PairingErrorKind::CredentialLost
            | PairingErrorKind::ConfirmationRequired
            | PairingErrorKind::DataEpochChanged
            | PairingErrorKind::PairingPendingConfirm
            | PairingErrorKind::PairingCancelled
            | PairingErrorKind::PairingConflict
            | PairingErrorKind::DeviceNotFound => "需主人确认重新配对",
            PairingErrorKind::FirstPairingPendingConfirm => "首次配对待确认，将沿原申请继续核对",
            PairingErrorKind::RevisionConflict => "设备状态已变化，请重试",
            PairingErrorKind::ChallengeInvalid | PairingErrorKind::ProofInvalid => {
                "配对挑战已失效，请重试"
            }
            PairingErrorKind::UpgradeRequired => "桌面端与中枢版本不兼容，请更新",
            PairingErrorKind::Protocol => "中枢响应异常，请稍后重试",
        }
    }
}

fn superseded() -> PairingError {
    PairingError::new(PairingErrorKind::Superseded, "会话代际已变化，本次操作作废")
}

fn protocol_error(detail: &str) -> PairingError {
    PairingError::new(PairingErrorKind::Protocol, detail)
}

fn storage_error(error: StorageError) -> PairingError {
    PairingError::new(
        PairingErrorKind::Storage,
        format!("本机安全存储失败：{:?}", error.kind),
    )
}

/// 网络传输错误分类（不包含请求头、令牌或响应正文）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportErrorKind {
    InvalidUrl,
    Timeout,
    Connect,
    Tls,
    Protocol,
    TooLarge,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportError {
    pub kind: TransportErrorKind,
    pub detail: String,
}

impl TransportError {
    fn new(kind: TransportErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "中枢 HTTP 请求失败（{:?}）：{}", self.kind, self.detail)
    }
}

impl std::error::Error for TransportError {}

/// HTTP 请求结构；`Debug` 对 Authorization 请求头脱敏，`Drop` 清零请求头与正文中的秘密。
pub struct HttpRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

impl fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let headers: Vec<(String, &str)> = self
            .headers
            .iter()
            .map(|(name, value)| {
                if name.eq_ignore_ascii_case("authorization") {
                    (name.clone(), "<redacted>")
                } else {
                    (name.clone(), value.as_str())
                }
            })
            .collect();
        f.debug_struct("HttpRequest")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("headers", &headers)
            .field("body_len", &self.body.as_ref().map(|b| b.len()))
            .finish()
    }
}

impl Drop for HttpRequest {
    fn drop(&mut self) {
        for (_, value) in self.headers.iter_mut() {
            value.zeroize();
        }
        if let Some(body) = self.body.as_mut() {
            body.zeroize();
        }
    }
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Drop for HttpResponse {
    fn drop(&mut self) {
        // 响应可能含一次性票或凭证；用完即清零，减少内存残留。
        self.body.zeroize();
    }
}

/// 中枢 JSON 传输抽象；生产使用 WinHTTP，集成测试可注入受控延迟/故障或本地回环服务。
pub trait HubTransport: Send + Sync {
    fn send(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError>;
}

/// 传输超时配置（毫秒）。
#[derive(Debug, Clone, Copy)]
pub struct HttpTimeouts {
    pub resolve_ms: u32,
    pub connect_ms: u32,
    pub send_ms: u32,
    pub receive_ms: u32,
}

impl Default for HttpTimeouts {
    fn default() -> Self {
        Self {
            resolve_ms: 5_000,
            connect_ms: 8_000,
            send_ms: 15_000,
            receive_ms: 15_000,
        }
    }
}

/// WinHTTP 同步客户端：默认 TLS 证书/主机名校验、禁用自动重定向、限制响应体大小。
pub struct WinHttpTransport {
    pub timeouts: HttpTimeouts,
}

impl WinHttpTransport {
    pub fn new() -> Self {
        Self {
            timeouts: HttpTimeouts::default(),
        }
    }

    pub fn with_timeouts(timeouts: HttpTimeouts) -> Self {
        Self { timeouts }
    }
}

impl Default for WinHttpTransport {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "windows")]
mod winhttp_impl {
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::GetLastError;
    use windows::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
        WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetOption, WinHttpSetTimeouts,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_DISABLE_REDIRECTS, WINHTTP_FLAG_SECURE,
        WINHTTP_OPEN_REQUEST_FLAGS, WINHTTP_OPTION_DISABLE_FEATURE, WINHTTP_OPTION_REDIRECT_POLICY,
        WINHTTP_OPTION_REDIRECT_POLICY_NEVER, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };

    struct InternetHandle(*mut c_void);

    impl Drop for InternetHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn win32_error(kind: TransportErrorKind, code: u32) -> TransportError {
        let normalized = code & 0xFFFF;
        let kind = match normalized {
            12002 => TransportErrorKind::Timeout,
            12007 | 12029 | 12030 => TransportErrorKind::Connect,
            12037 | 12045 | 12169 | 12175 => TransportErrorKind::Tls,
            _ => kind,
        };
        TransportError::new(kind, format!("WinHTTP 错误 {}（Win32 {normalized}）", normalized))
    }

    fn classify_raw_error() -> TransportError {
        let code = unsafe { GetLastError().0 };
        win32_error(TransportErrorKind::Other, code)
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn send_winhttp(
        timeouts: &HttpTimeouts,
        request: &HttpRequest,
    ) -> Result<HttpResponse, TransportError> {
        let parsed = Url::parse(&request.url)
            .map_err(|_| TransportError::new(TransportErrorKind::InvalidUrl, "中枢请求地址无效"))?;
        let secure = match parsed.scheme() {
            "https" => true,
            "http" => false,
            _ => {
                return Err(TransportError::new(
                    TransportErrorKind::InvalidUrl,
                    "中枢请求仅允许 http/https",
                ))
            }
        };
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(TransportError::new(
                TransportErrorKind::InvalidUrl,
                "中枢请求地址不得包含登录信息",
            ));
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| TransportError::new(TransportErrorKind::InvalidUrl, "中枢请求缺少主机"))?;
        let host_clean = host.trim_start_matches('[').trim_end_matches(']');
        let port = parsed
            .port_or_known_default()
            .ok_or_else(|| TransportError::new(TransportErrorKind::InvalidUrl, "中枢请求端口无效"))?;
        let mut path = parsed.path().to_string();
        if path.is_empty() {
            path.push('/');
        }
        if let Some(query) = parsed.query() {
            path.push('?');
            path.push_str(query);
        }

        let agent = wide("NBotDesktop/0.1");
        let host_wide = wide(host_clean);
        let method_wide = wide(request.method);
        let path_wide = wide(&path);

        let session_raw = unsafe {
            WinHttpOpen(
                PCWSTR(agent.as_ptr()),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            )
        };
        if session_raw.is_null() {
            return Err(classify_raw_error());
        }
        let session = InternetHandle(session_raw);

        unsafe {
            WinHttpSetTimeouts(
                session.0,
                timeouts.resolve_ms as i32,
                timeouts.connect_ms as i32,
                timeouts.send_ms as i32,
                timeouts.receive_ms as i32,
            )
            .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
        }

        let connect_raw = unsafe {
            WinHttpConnect(session.0, PCWSTR(host_wide.as_ptr()), port as u16, 0)
        };
        if connect_raw.is_null() {
            return Err(classify_raw_error());
        }
        let connect = InternetHandle(connect_raw);

        let flags = if secure {
            WINHTTP_FLAG_SECURE
        } else {
            WINHTTP_OPEN_REQUEST_FLAGS(0)
        };
        let request_raw = unsafe {
            WinHttpOpenRequest(
                connect.0,
                PCWSTR(method_wide.as_ptr()),
                PCWSTR(path_wide.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                std::ptr::null(),
                flags,
            )
        };
        if request_raw.is_null() {
            return Err(classify_raw_error());
        }
        let request_handle = InternetHandle(request_raw);

        // 明确禁止重定向：跨源/同源重定向都不跟随，避免令牌被带到重定向目标。
        let disable_redirects = WINHTTP_DISABLE_REDIRECTS.to_ne_bytes();
        unsafe {
            WinHttpSetOption(
                Some(request_handle.0),
                WINHTTP_OPTION_DISABLE_FEATURE,
                Some(&disable_redirects),
            )
            .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
            let policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER.to_ne_bytes();
            WinHttpSetOption(
                Some(request_handle.0),
                WINHTTP_OPTION_REDIRECT_POLICY,
                Some(&policy),
            )
            .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
        }

        let mut header_text = String::new();
        for (name, value) in &request.headers {
            if name.is_empty()
                || name.bytes().any(|b| b == b'\r' || b == b'\n' || b == b':' || b == 0)
                || value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
            {
                return Err(TransportError::new(
                    TransportErrorKind::InvalidUrl,
                    "请求头包含非法字符",
                ));
            }
            header_text.push_str(name);
            header_text.push_str(": ");
            header_text.push_str(value);
            header_text.push_str("\r\n");
        }
        let headers_wide: Vec<u16> = header_text.encode_utf16().collect();
        header_text.zeroize();

        let body_len = request.body.as_ref().map(|b| b.len()).unwrap_or(0);
        let body_ptr = request
            .body
            .as_ref()
            .map(|b| b.as_ptr() as *const c_void);
        unsafe {
            WinHttpSendRequest(
                request_handle.0,
                if headers_wide.is_empty() {
                    None
                } else {
                    Some(headers_wide.as_slice())
                },
                body_ptr,
                body_len as u32,
                body_len as u32,
                0,
            )
            .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
            WinHttpReceiveResponse(request_handle.0, std::ptr::null_mut())
                .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
        }

        let mut status: u32 = 0;
        let mut status_len = size_of::<u32>() as u32;
        unsafe {
            if let Err(error) = WinHttpQueryHeaders(
                request_handle.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                PCWSTR::null(),
                Some(&mut status as *mut u32 as *mut c_void),
                &mut status_len,
                std::ptr::null_mut(),
            ) {
                return Err(win32_error(TransportErrorKind::Protocol, error.code().0 as u32));
            }
        }
        if status > u16::MAX as u32 {
            return Err(TransportError::new(
                TransportErrorKind::Protocol,
                "中枢返回了非法 HTTP 状态码",
            ));
        }

        let mut body: Vec<u8> = Vec::new();
        loop {
            let mut available: u32 = 0;
            unsafe {
                WinHttpQueryDataAvailable(request_handle.0, &mut available)
                    .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
            }
            if available == 0 {
                break;
            }
            let mut buffer = [0u8; 8192];
            let mut read: u32 = 0;
            let to_read = available.min(buffer.len() as u32);
            unsafe {
                WinHttpReadData(
                    request_handle.0,
                    buffer.as_mut_ptr() as *mut c_void,
                    to_read,
                    &mut read,
                )
                .map_err(|error| win32_error(TransportErrorKind::Other, error.code().0 as u32))?;
            }
            if read == 0 {
                break;
            }
            if body.len() + read as usize > MAX_HTTP_RESPONSE_BYTES {
                return Err(TransportError::new(
                    TransportErrorKind::TooLarge,
                    "中枢响应超过大小上限",
                ));
            }
            body.extend_from_slice(&buffer[..read as usize]);
        }

        Ok(HttpResponse {
            status: status as u16,
            body,
        })
    }
}

#[cfg(target_os = "windows")]
impl HubTransport for WinHttpTransport {
    fn send(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        winhttp_impl::send_winhttp(&self.timeouts, request)
    }
}

#[cfg(not(target_os = "windows"))]
impl HubTransport for WinHttpTransport {
    fn send(&self, _request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::new(
            TransportErrorKind::Other,
            "当前平台不支持 WinHTTP 客户端",
        ))
    }
}

fn map_transport_error(error: &TransportError) -> PairingError {
    match error.kind {
        TransportErrorKind::Timeout
        | TransportErrorKind::Connect
        | TransportErrorKind::Tls => PairingError::new(PairingErrorKind::Network, error.detail.clone()),
        _ => PairingError::new(PairingErrorKind::Protocol, error.detail.clone()),
    }
}

/// 解析统一成功信封 `{ ok: true, data: ... }` 并返回 `data` 对象。
fn success_data(response: &HttpResponse) -> Result<Value, PairingError> {
    if !(200..=299).contains(&response.status) {
        return Err(protocol_error("中枢响应状态不是成功状态"));
    }
    let value: Value = serde_json::from_slice(&response.body)
        .map_err(|_| protocol_error("中枢成功响应不是合法 JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| protocol_error("中枢成功响应不是 JSON 对象"))?;
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(protocol_error("中枢成功响应缺少 ok=true"));
    }
    match object.get("data") {
        Some(data) if data.is_object() => Ok(data.clone()),
        _ => Err(protocol_error("中枢成功响应缺少 data 对象")),
    }
}

/// 解析统一失败信封 `{ ok: false, error: { code, message, userMessage } }` 中的状态码与领域码。
struct ApiFailure {
    status: u16,
    code: Option<String>,
}

fn parse_api_failure(response: &HttpResponse) -> ApiFailure {
    let code = serde_json::from_slice::<Value>(&response.body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    ApiFailure {
        status: response.status,
        code,
    }
}

fn map_api_failure(failure: &ApiFailure) -> PairingError {
    let code = failure.code.as_deref();
    match failure.status {
        401 => PairingError::new(PairingErrorKind::Unauthorized, "中枢登录会话已失效"),
        403 => match code {
            Some("PAIRING_SESSION_FORBIDDEN") => {
                PairingError::new(PairingErrorKind::PairingSessionForbidden, "当前会话无权办理配对")
            }
            Some("WORKER_DEVICE_REVOKED") => {
                PairingError::new(PairingErrorKind::DeviceRevoked, "设备绑定已停用或脱节")
            }
            Some("WORKER_DEVICE_CREDENTIAL_INVALID") => {
                PairingError::new(PairingErrorKind::CredentialInvalid, "设备凭证与中枢记录不符")
            }
            Some("PAIRING_PROOF_INVALID") => {
                PairingError::new(PairingErrorKind::ProofInvalid, "安装证明签名未通过")
            }
            _ => PairingError::new(PairingErrorKind::Forbidden, "中枢拒绝当前身份"),
        },
        404 => PairingError::new(PairingErrorKind::DeviceNotFound, "中枢未找到对应设备记录"),
        409 => match code {
            Some("PAIRING_REVISION_CONFLICT") => {
                PairingError::new(PairingErrorKind::RevisionConflict, "设备版本与中枢不一致")
            }
            Some("PAIRING_CHALLENGE_INVALID") => {
                PairingError::new(PairingErrorKind::ChallengeInvalid, "配对挑战已失效")
            }
            Some("PAIRING_REQUEST_CANCELLED") => {
                PairingError::new(PairingErrorKind::PairingCancelled, "原配对申请已取消")
            }
            _ => PairingError::new(PairingErrorKind::PairingConflict, "配对申请冲突"),
        },
        400 | 422 => PairingError::new(PairingErrorKind::PairingConflict, "中枢拒绝配对请求参数"),
        429 => PairingError::new(PairingErrorKind::HubUnavailable, "中枢繁忙，请稍后重试"),
        status if status >= 500 => {
            PairingError::new(PairingErrorKind::HubUnavailable, "中枢暂时不可用")
        }
        _ => PairingError::new(PairingErrorKind::Protocol, "中枢返回未预期的失败状态"),
    }
}

fn req_str<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, PairingError> {
    object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| protocol_error("中枢响应缺少字符串字段"))
}

fn opt_str<'a>(
    object: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, PairingError> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.as_str())),
        _ => Err(protocol_error("中枢响应字段类型无效")),
    }
}

fn req_u64(object: &Map<String, Value>, key: &str) -> Result<u64, PairingError> {
    object
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| protocol_error("中枢响应缺少整数字段"))
}

fn ensure_future_timestamp(expires_at: &str, detail: &str) -> Result<u128, PairingError> {
    let expires_ms =
        parse_rfc3339_utc_ms(expires_at).map_err(|_| protocol_error("中枢时间字段格式无效"))?;
    if expires_ms <= now_unix_ms() {
        return Err(PairingError::new(PairingErrorKind::ChallengeInvalid, detail));
    }
    Ok(expires_ms)
}

/// 逐项核对 `/api/v1/auth/me`：必须有效主人、桌面登录会话，且同 sid/数据代/权限代。
pub fn verify_worker_session(
    transport: &dyn HubTransport,
    snapshot: &WorkerSessionSnapshot,
) -> Result<AuthMeData, SessionVerifyFailure> {
    let normalized_base = snapshot.validate_shape().map_err(|reason| {
        if reason == "role_invalid" {
            SessionVerifyFailure::NotOwner
        } else {
            SessionVerifyFailure::SessionInvalid
        }
    })?;
    if snapshot.role != "owner" {
        return Err(SessionVerifyFailure::NotOwner);
    }
    let request = HttpRequest {
        method: "GET",
        url: format!("{normalized_base}/api/v1/auth/me"),
        headers: vec![
            ("Accept".to_string(), "application/json".to_string()),
            (
                "Authorization".to_string(),
                format!("Bearer {}", snapshot.access_token),
            ),
        ],
        body: None,
    };
    let response = transport
        .send(&request)
        .map_err(|error| match error.kind {
            TransportErrorKind::Timeout
            | TransportErrorKind::Connect
            | TransportErrorKind::Tls => SessionVerifyFailure::Network,
            _ => SessionVerifyFailure::Protocol,
        })?;
    match response.status {
        200 => {}
        401 => return Err(SessionVerifyFailure::LoginExpired),
        403 => return Err(SessionVerifyFailure::NotOwner),
        429 => return Err(SessionVerifyFailure::HubUnavailable),
        status if status >= 500 => return Err(SessionVerifyFailure::HubUnavailable),
        _ => return Err(SessionVerifyFailure::SessionInvalid),
    }
    let value: Value = serde_json::from_slice(&response.body)
        .map_err(|_| SessionVerifyFailure::Protocol)?;
    let object = value.as_object().ok_or(SessionVerifyFailure::Protocol)?;
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(SessionVerifyFailure::SessionInvalid);
    }
    let data = object.get("data").ok_or(SessionVerifyFailure::Protocol)?;
    let me: AuthMeData = serde_json::from_value(data.clone()).map_err(|_| SessionVerifyFailure::Protocol)?;
    evaluate_auth_me(snapshot, &me)?;
    Ok(me)
}

/// 本地发起操作的预期签名上下文；用于逐项核对 Hub 下发 `signingBytes`，防止签下被篡改或串用上下文的原文。
struct ExpectedSigning<'a> {
    purpose: &'a str,
    data_epoch: &'a str,
    owner_id: &'a str,
    sid: &'a str,
    install_id: &'a str,
    public_key_fingerprint: &'a str,
    expected_revision: u64,
    attempt_id: &'a str,
    hostname: &'a str,
    client_request_id: Option<&'a str>,
    previous_client_request_id: Option<&'a str>,
    previous_attempt_id: Option<&'a str>,
}

fn exact_keys(object: &Map<String, Value>, expected: &[&str]) -> Result<(), PairingError> {
    if object.len() != expected.len() || expected.iter().any(|key| !object.contains_key(*key)) {
        return Err(protocol_error("签名上下文包含未预期或缺失字段"));
    }
    Ok(())
}

/// 解码并逐项核对 Hub 的签名原文；任何字段不一致都拒绝签名（不产生任何本地写入）。
fn verify_signing_context(
    signing_bytes_b64: &str,
    expected: &ExpectedSigning<'_>,
) -> Result<Vec<u8>, PairingError> {
    let decoded = base64url_decode(signing_bytes_b64)
        .map_err(|_| protocol_error("签名原文编码无效"))?;
    let text = std::str::from_utf8(&decoded).map_err(|_| protocol_error("签名原文不是 UTF-8"))?;
    let value: Value = serde_json::from_str(text).map_err(|_| protocol_error("签名原文不是合法 JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| protocol_error("签名原文顶层不是对象"))?;
    exact_keys(
        object,
        &[
            "version",
            "purpose",
            "nonce",
            "service",
            "dataEpoch",
            "ownerId",
            "sid",
            "installId",
            "publicKeyFingerprint",
            "expectedRevision",
            "attemptId",
            "params",
        ],
    )?;
    if req_u64(object, "version")? != WORKER_DEVICE_PROTOCOL_VERSION {
        return Err(protocol_error("签名原文协议版本不匹配"));
    }
    if req_str(object, "purpose")? != expected.purpose
        || req_str(object, "service")? != WORKER_DEVICE_HUB_SERVICE
        || req_str(object, "dataEpoch")? != expected.data_epoch
        || req_str(object, "ownerId")? != expected.owner_id
        || req_str(object, "sid")? != expected.sid
        || req_str(object, "installId")? != expected.install_id
        || req_str(object, "publicKeyFingerprint")? != expected.public_key_fingerprint
        || req_u64(object, "expectedRevision")? != expected.expected_revision
        || req_str(object, "attemptId")? != expected.attempt_id
    {
        return Err(protocol_error("签名上下文与本次本机操作不一致"));
    }
    let nonce = req_str(object, "nonce")?;
    if !is_base64url_len(nonce, 43) {
        return Err(protocol_error("签名上下文 nonce 格式无效"));
    }
    let params = object
        .get("params")
        .and_then(Value::as_object)
        .ok_or_else(|| protocol_error("签名上下文缺少 params"))?;
    match expected.purpose {
        "initial" => {
            exact_keys(
                params,
                &[
                    "kind",
                    "clientRequestId",
                    "previousClientRequestId",
                    "hostname",
                ],
            )?;
            if req_str(params, "kind")? != "initial"
                || opt_str(params, "clientRequestId")? != expected.client_request_id
                || opt_str(params, "previousClientRequestId")?
                    != expected.previous_client_request_id
                || req_str(params, "hostname")? != expected.hostname
            {
                return Err(protocol_error("首次配对签名参数与本机请求不一致"));
            }
        }
        "recoverPending" => {
            exact_keys(params, &["kind", "previousAttemptId", "hostname"])?;
            if req_str(params, "kind")? != "recoverPending"
                || opt_str(params, "previousAttemptId")? != expected.previous_attempt_id
                || req_str(params, "hostname")? != expected.hostname
            {
                return Err(protocol_error("找回未决签发签名参数与本机请求不一致"));
            }
        }
        "repair" => {
            exact_keys(params, &["kind", "previousAttemptId", "hostname"])?;
            if req_str(params, "kind")? != "repair"
                || opt_str(params, "previousAttemptId")? != expected.previous_attempt_id
                || req_str(params, "hostname")? != expected.hostname
            {
                return Err(protocol_error("重配签名参数与本机请求不一致"));
            }
        }
        _ => return Err(protocol_error("未知签名用途")),
    }
    Ok(decoded)
}

/// 由存放的 base64url 公钥计算指纹（`base64url(sha256(rawPublicKey))`）。
fn fingerprint_from_public(public_key_b64: &str) -> Result<String, PairingError> {
    let raw = base64url_decode(public_key_b64).map_err(|_| storage_error_corrupt())?;
    if raw.len() != ED25519_PUBLIC_BYTES {
        return Err(storage_error_corrupt());
    }
    let mut bytes = [0u8; ED25519_PUBLIC_BYTES];
    bytes.copy_from_slice(&raw);
    Ok(public_key_fingerprint(&bytes))
}

/// M2/S10：用本机 DPAPI 保护的安装私钥对规范原文（如停工证据提交原文）签名。
/// 返回 64 字节 Ed25519 签名的 base64url 编码；密钥材料校验失败或原文异常一律返回错误，绝不输出私钥。
pub fn sign_installation_message(
    material: &crate::worker_storage::SigningKeyMaterial,
    message: &[u8],
) -> Result<String, PairingError> {
    material.validate().map_err(storage_error)?;
    let view = SigningKeyMaterialView {
        private_key_seed: &material.private_key_seed,
        public_key: &material.public_key,
    };
    let signing_key = decode_signing_key(&view)?;
    let signature = signing_key.sign(message);
    Ok(base64url_encode(&signature.to_bytes()))
}

fn storage_error_corrupt() -> PairingError {
    PairingError::new(PairingErrorKind::Storage, "本机安装密钥材料格式无效")
}

/// 由 `SigningKeyMaterial` 还原签名密钥并核对私钥与公钥一致。
fn decode_signing_key(material: &SigningKeyMaterialView<'_>) -> Result<SigningKey, PairingError> {
    let seed_vec = base64url_decode(material.private_key_seed).map_err(|_| storage_error_corrupt())?;
    let public_vec = base64url_decode(material.public_key).map_err(|_| storage_error_corrupt())?;
    if seed_vec.len() != 32 || public_vec.len() != ED25519_PUBLIC_BYTES {
        return Err(storage_error_corrupt());
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&seed_vec);
    let signing_key = SigningKey::from_bytes(&seed);
    seed.zeroize();
    let derived = signing_key.verifying_key().to_bytes();
    if derived.as_slice() != public_vec.as_slice() {
        return Err(storage_error_corrupt());
    }
    Ok(signing_key)
}

/// 只借用签名密钥材料的视图，避免不必要复制含私钥的结构。
struct SigningKeyMaterialView<'a> {
    private_key_seed: &'a str,
    public_key: &'a str,
}

fn generate_signing_key() -> Result<(crate::worker_storage::SigningKeyMaterial, SigningKey), PairingError> {
    let seed_vec = crate::worker_storage::os_random_bytes(32).map_err(storage_error)?;
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&seed_vec);
    let signing_key = SigningKey::from_bytes(&seed);
    seed.zeroize();
    let public = signing_key.verifying_key().to_bytes();
    let material = crate::worker_storage::SigningKeyMaterial {
        private_key_seed: base64url_encode(&seed_vec),
        public_key: base64url_encode(&public),
    };
    Ok((material, signing_key))
}

/// 私有管道/状态用的单次连接票：Drop 清零，不实现 Debug 输出票据内容。
pub struct TicketGrant {
    pub ticket: String,
    pub install_id: String,
    pub revision: u64,
    pub connection_id: String,
    pub expires_at_ms: u128,
}

impl fmt::Debug for TicketGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TicketGrant")
            .field("ticket", &"<redacted>")
            .field("install_id", &self.install_id)
            .field("revision", &self.revision)
            .field("connection_id", &self.connection_id)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

impl Drop for TicketGrant {
    fn drop(&mut self) {
        self.ticket.zeroize();
    }
}

/// 测试与调试可挂接的提交点钩子（生产为空）；挂起后切代可验证晚到回执零写入。
pub type PairingHook = Arc<dyn Fn(&'static str) + Send + Sync>;

#[derive(Clone, Default)]
pub struct PairingHooks {
    /// 在 `SessionRegistry::with_current` 提交前调用（参数为提交点名称）。
    pub before_commit: Option<PairingHook>,
    /// 在发出中枢 HTTP 请求前调用（参数为请求阶段名称）。
    pub before_request: Option<PairingHook>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceStatusDoc {
    pub install_id: String,
    pub phase: String,
    pub revision: u64,
}

enum CancelOutcome {
    Issued {
        install_id: String,
        attempt_id: String,
        revision: u64,
        phase: String,
        client_request_id: String,
    },
    Cancelled {
        client_request_id: String,
        successor: Option<(String, String, String)>,
    },
    NotFound,
}

enum PendingStep {
    Done(CredentialRecord),
    Continue(PendingPairingRecord),
}

/// 配对/取票运行时：绑定当前分区、会话注册表、传输与主机名。
pub struct PairingRuntime<'a> {
    pub partition: &'a PartitionStorage,
    pub registry: &'a SessionRegistry,
    pub transport: &'a dyn HubTransport,
    pub hostname: String,
    pub hooks: &'a PairingHooks,
}

impl<'a> PairingRuntime<'a> {
    pub fn new(
        partition: &'a PartitionStorage,
        registry: &'a SessionRegistry,
        transport: &'a dyn HubTransport,
        hostname: &str,
        hooks: &'a PairingHooks,
    ) -> Self {
        Self {
            partition,
            registry,
            transport,
            hostname: sanitize_hostname(hostname),
            hooks,
        }
    }

    fn current_owner_fence(&self) -> Result<SessionFence, PairingError> {
        let fence = self
            .registry
            .current_fence()
            .ok_or_else(|| PairingError::new(PairingErrorKind::Unauthorized, "当前没有已核验的主人会话"))?;
        if fence.role != "owner" {
            return Err(PairingError::new(
                PairingErrorKind::PairingSessionForbidden,
                "当前会话不是主人身份",
            ));
        }
        Ok(fence)
    }

    fn ensure_current(&self, fence: &SessionFence) -> Result<(), PairingError> {
        if self.registry.is_current(fence) {
            Ok(())
        } else {
            Err(superseded())
        }
    }

    fn persist_pending(
        &self,
        fence: &SessionFence,
        pending: &PendingPairingRecord,
        hook: &'static str,
    ) -> Result<(), PairingError> {
        if let Some(callback) = &self.hooks.before_commit {
            callback(hook);
        }
        match self
            .registry
            .with_current(fence, || self.partition.save_pending_pairing(pending))
        {
            None => Err(superseded()),
            Some(Ok(())) => Ok(()),
            Some(Err(error)) => Err(storage_error(error)),
        }
    }

    fn clear_pending(&self, fence: &SessionFence) -> Result<(), PairingError> {
        match self
            .registry
            .with_current(fence, || self.partition.clear_pending_pairing())
        {
            None => Err(superseded()),
            Some(Ok(())) => Ok(()),
            Some(Err(error)) => Err(storage_error(error)),
        }
    }

    fn persist_credential(
        &self,
        fence: &SessionFence,
        record: &CredentialRecord,
    ) -> Result<CredentialRecord, PairingError> {
        if let Some(callback) = &self.hooks.before_commit {
            callback("save-credential");
        }
        let identity = DeviceIdentityRecord {
            install_id: record.install_id.clone(),
            revision: record.revision,
            data_epoch: record.data_epoch.clone(),
            hostname: record.hostname.clone(),
        };
        let outcome = self.registry.with_current(fence, || -> Result<CredentialRecord, StorageError> {
            // 先落身份标记再落凭证；任一保存/回读失败都返回错误并阻止启动/取票。
            self.partition.save_identity_marker(&identity)?;
            self.partition.save_credential(record)?;
            Ok(record.clone())
        });
        match outcome {
            None => Err(superseded()),
            Some(Ok(record)) => Ok(record),
            Some(Err(error)) => Err(storage_error(error)),
        }
    }

    fn persist_revoked(
        &self,
        fence: &SessionFence,
        install_id: &str,
        revision: u64,
        hostname: &str,
    ) -> Result<(), PairingError> {
        if let Some(callback) = &self.hooks.before_commit {
            callback("save-revoked");
        }
        let record = CredentialRecord {
            install_id: install_id.to_string(),
            revision,
            data_epoch: fence.data_epoch.clone(),
            hostname: if hostname.trim().is_empty() {
                self.hostname.clone()
            } else {
                hostname.to_string()
            },
            credential: None,
            phase: "revoked".to_string(),
        };
        match self.registry.with_current(fence, || self.partition.save_credential(&record)) {
            None => Err(superseded()),
            Some(Ok(())) => Ok(()),
            Some(Err(error)) => Err(storage_error(error)),
        }
    }

    /// 发送受控 HTTP 请求：发前复核代际，挂起期间切代则放弃请求；请求头只存在于本次请求内存。
    fn send_hub_request(
        &self,
        fence: &SessionFence,
        phase: &'static str,
        method: &'static str,
        path: &str,
        body: Option<Value>,
    ) -> Result<HttpResponse, PairingError> {
        self.ensure_current(fence)?;
        if let Some(callback) = &self.hooks.before_request {
            callback(phase);
        }
        // 挂起（例如等待测试屏障）期间若已切代，这里直接放弃，不发请求。
        self.ensure_current(fence)?;
        let session = self
            .registry
            .session_for_fence(fence)
            .ok_or_else(superseded)?;
        let body_bytes = match body {
            Some(value) => Some(
                serde_json::to_vec(&value)
                    .map_err(|_| protocol_error("序列化中枢请求失败"))?,
            ),
            None => None,
        };
        let mut headers = vec![
            ("Accept".to_string(), "application/json".to_string()),
            (
                "Authorization".to_string(),
                format!("Bearer {}", session.access_token),
            ),
        ];
        if body_bytes.is_some() {
            headers.push(("Content-Type".to_string(), "application/json".to_string()));
        }
        let request = HttpRequest {
            method,
            url: format!("{}{}", fence.base.trim_end_matches('/'), path),
            headers,
            body: body_bytes,
        };
        let response = self.transport.send(&request).map_err(|error| map_transport_error(&error))?;
        drop(request);
        drop(session);
        Ok(response)
    }

    /// 读取当前设备绑定状态；404 返回 `Ok(None)`，其他错误按领域映射。
    fn query_device_status(
        &self,
        fence: &SessionFence,
        install_id: &str,
    ) -> Result<Option<DeviceStatusDoc>, PairingError> {
        let response = self.send_hub_request(
            fence,
            "device-status-request",
            "GET",
            &format!("/api/v1/code/worker-devices/{install_id}"),
            None,
        )?;
        if response.status == 404 {
            return Ok(None);
        }
        if response.status != 200 {
            return Err(map_api_failure(&parse_api_failure(&response)));
        }
        let data = success_data(&response)?;
        let object = data.as_object().ok_or_else(|| protocol_error("设备状态不是对象"))?;
        let doc = DeviceStatusDoc {
            install_id: req_str(object, "installId")?.to_string(),
            phase: req_str(object, "phase")?.to_string(),
            revision: req_u64(object, "revision")?,
        };
        if !is_canonical_uuid(&doc.install_id) || doc.install_id != install_id {
            return Err(protocol_error("设备状态安装号不匹配"));
        }
        if doc.revision == 0 || !matches!(doc.phase.as_str(), "pending" | "active" | "revoked") {
            return Err(protocol_error("设备状态字段无效"));
        }
        Ok(Some(doc))
    }

    /// 读取本地安装签名密钥；缺失时生成新的 Ed25519 密钥并先落盘回读成功后才继续。
    fn load_or_create_signing_key(
        &self,
        fence: &SessionFence,
    ) -> Result<crate::worker_storage::SigningKeyMaterial, PairingError> {
        if let Some(existing) = self.partition.load_signing_key().map_err(storage_error)? {
            let view = SigningKeyMaterialView {
                private_key_seed: &existing.private_key_seed,
                public_key: &existing.public_key,
            };
            let _ = decode_signing_key(&view)?;
            return Ok(existing);
        }
        let (material, _) = generate_signing_key()?;
        if let Some(callback) = &self.hooks.before_commit {
            callback("save-signing-key");
        }
        let outcome = self
            .registry
            .with_current(fence, || self.partition.save_signing_key(&material));
        match outcome {
            None => Err(superseded()),
            Some(Ok(())) => Ok(material),
            Some(Err(error)) => Err(storage_error(error)),
        }
    }

    fn ensure_partition_matches(&self, fence: &SessionFence) -> Result<(), PairingError> {
        if self.partition.hub_base() != fence.base || self.partition.owner_id() != fence.user_id {
            return Err(PairingError::new(
                PairingErrorKind::Superseded,
                "当前分区与壳会话代际不一致",
            ));
        }
        Ok(())
    }

    /// 读取本地凭证并验证；不存在返回 None，存在则必须可解密且与当前数据代一致。
    pub fn load_healthy_credential(
        &self,
        fence: &SessionFence,
    ) -> Result<Option<CredentialRecord>, PairingError> {
        self.ensure_partition_matches(fence)?;
        self.ensure_current(fence)?;
        let Some(record) = self.partition.load_credential().map_err(storage_error)? else {
            return Ok(None);
        };
        if record.is_revoked() {
            return Err(PairingError::new(
                PairingErrorKind::DeviceRevoked,
                "本机设备凭证已停用",
            ));
        }
        if record.data_epoch != fence.data_epoch {
            return Err(PairingError::new(
                PairingErrorKind::DataEpochChanged,
                "设备数据代已变化，需主人明确重新配对",
            ));
        }
        if record.credential.is_none() {
            return Err(PairingError::new(
                PairingErrorKind::CredentialLost,
                "本机缺少设备凭证",
            ));
        }
        Ok(Some(record))
    }

    /// 确保当前分区拥有可用设备凭证；没有则按状态机完成配对/找回/换发并原子落盘。
    pub fn ensure_ready(&self) -> Result<CredentialRecord, PairingError> {
        let fence = self.current_owner_fence()?;
        self.ensure_ready_for(&fence)
    }

    /// 与 `ensure_ready` 相同，但绑定调用方捕获的代际栅栏；切代后不再继续配对或写入。
    pub fn ensure_ready_for(&self, fence: &SessionFence) -> Result<CredentialRecord, PairingError> {
        self.ensure_partition_matches(fence)?;
        if fence.role != "owner" {
            return Err(PairingError::new(
                PairingErrorKind::PairingSessionForbidden,
                "当前会话不是主人身份",
            ));
        }
        self.ensure_current(fence)?;
        if let Some(record) = self.load_healthy_credential(fence)? {
            return Ok(record);
        }
        // 仅全新分区可自动首次配对：已有安装身份标记但本地凭证缺失属于已配对分区缺行，
        // 必须先由主人明确确认重配（不自动生成新密钥或新安装号）。
        if let Some(identity) = self
            .partition
            .load_identity_marker()
            .map_err(storage_error)?
        {
            if identity.data_epoch != fence.data_epoch {
                return Err(PairingError::new(
                    PairingErrorKind::DataEpochChanged,
                    "本机安装标记属于旧数据代，需主人明确确认后重新配对",
                ));
            }
            return Err(PairingError::new(
                PairingErrorKind::CredentialLost,
                "本机设备凭证缺失，需主人明确重新配对",
            ));
        }
        // 旧数据代的未决申请已失效：先要求主人明确确认，绝不静默开新号。
        if let Some(pending) = self.partition.load_pending_pairing().map_err(storage_error)? {
            if pending.data_epoch != fence.data_epoch {
                return Err(PairingError::new(
                    PairingErrorKind::DataEpochChanged,
                    "未决配对申请属于旧数据代，需主人明确确认后重新配对",
                ));
            }
        }
        let key_material = self.load_or_create_signing_key(fence)?;
        let signing_key = decode_signing_key(&SigningKeyMaterialView {
            private_key_seed: &key_material.private_key_seed,
            public_key: &key_material.public_key,
        })?;
        let pending = match self.partition.load_pending_pairing().map_err(storage_error)? {
            Some(pending) => pending,
            None => {
                let public_key = key_material.public_key.clone();
                let fingerprint = fingerprint_from_public(&public_key)?;
                let pending = PendingPairingRecord {
                    client_request_id: random_uuid_v4().map_err(storage_error)?,
                    attempt_id: random_uuid_v4().map_err(storage_error)?,
                    intent: "initial".to_string(),
                    install_id: None,
                    expected_revision: None,
                    previous_attempt_id: None,
                    previous_client_request_id: None,
                    data_epoch: fence.data_epoch.clone(),
                    public_key_fingerprint: fingerprint,
                    public_key,
                    hostname: self.hostname.clone(),
                };
                // 首次 POST /challenges 之前原子落盘 pendingPairing；保存失败不得发请求。
                self.persist_pending(fence, &pending, "save-pending")?;
                pending
            }
        };
        self.drive_pending(fence, &signing_key, &key_material, pending)
    }

    fn drive_pending(
        &self,
        fence: &SessionFence,
        signing_key: &SigningKey,
        key_material: &crate::worker_storage::SigningKeyMaterial,
        mut pending: PendingPairingRecord,
    ) -> Result<CredentialRecord, PairingError> {
        for _ in 0..8 {
            match self.step_pending(fence, signing_key, key_material, pending)? {
                PendingStep::Done(record) => return Ok(record),
                PendingStep::Continue(next) => pending = next,
            }
        }
        Err(protocol_error("配对状态转换次数超过上限"))
    }

    fn step_pending(
        &self,
        fence: &SessionFence,
        signing_key: &SigningKey,
        key_material: &crate::worker_storage::SigningKeyMaterial,
        mut pending: PendingPairingRecord,
    ) -> Result<PendingStep, PairingError> {
        self.ensure_current(fence)?;
        let expected_fingerprint = fingerprint_from_public(&key_material.public_key)?;
        if pending.public_key != key_material.public_key
            || pending.public_key_fingerprint != expected_fingerprint
        {
            return Err(PairingError::new(
                PairingErrorKind::PairingConflict,
                "未决申请公钥与本机安装密钥不一致，需主人明确重新配对",
            ));
        }
        if pending.data_epoch != fence.data_epoch {
            return Err(PairingError::new(
                PairingErrorKind::DataEpochChanged,
                "未决申请属于旧数据代，需主人明确确认后重新配对",
            ));
        }

        // 已存 installId 时先查中枢当前绑定状态；404 时仅允许原初始申请继续找回原申请，不新开号/新密钥。
        if let Some(install_id) = pending.install_id.clone() {
            if !is_canonical_uuid(&install_id) {
                return Err(protocol_error("未决申请安装号无效"));
            }
            match self.query_device_status(fence, &install_id)? {
                None => {
                    if matches!(pending.intent.as_str(), "initial" | "successor") {
                        // 首次/后继未决申请暂时看不到设备行：沿原 clientRequestId 继续核对，
                        // 不开新号、不换密钥；若申请本身也 404 则在下方返回「首次配对待确认」。
                    } else {
                        return Err(PairingError::new(
                            PairingErrorKind::DeviceNotFound,
                            "未决申请对应的设备记录已不存在，需先核对原安装",
                        ));
                    }
                }
                Some(status) => match status.phase.as_str() {
                    "revoked" => {
                        self.persist_revoked(fence, &install_id, status.revision, &pending.hostname)?;
                        return Err(PairingError::new(
                            PairingErrorKind::DeviceRevoked,
                            "设备绑定已停用，需主人重新配对",
                        ));
                    }
                    "active" => {
                        if pending.intent == "repair" {
                            let mut updated = pending.clone();
                            let mut changed = false;
                            if updated.expected_revision != Some(status.revision) {
                                updated.expected_revision = Some(status.revision);
                                changed = true;
                            }
                            if updated.previous_attempt_id.is_some() {
                                updated.previous_attempt_id = None;
                                changed = true;
                            }
                            if changed {
                                self.persist_pending(fence, &updated, "save-pending")?;
                            }
                            pending = updated;
                        } else {
                            return Err(PairingError::new(
                                PairingErrorKind::ConfirmationRequired,
                                "设备已激活但本机缺失凭证，需主人明确重新配对",
                            ));
                        }
                    }
                    "pending" => match pending.intent.as_str() {
                        "initial" | "successor" => {
                            // 首次签发已在中枢落库但本机未存下凭证：以原申请 attempt 自动找回 pending 绑定。
                            let mut next = pending.clone();
                            next.intent = "recoverPending".to_string();
                            next.previous_attempt_id = Some(next.attempt_id.clone());
                            next.attempt_id = random_uuid_v4().map_err(storage_error)?;
                            next.expected_revision = Some(status.revision);
                            next.install_id = Some(install_id.clone());
                            next.hostname = self.hostname.clone();
                            self.persist_pending(fence, &next, "save-pending")?;
                            return Ok(PendingStep::Continue(next));
                        }
                        "recoverPending" => {
                            if pending.expected_revision != Some(status.revision) {
                                return Err(PairingError::new(
                                    PairingErrorKind::ConfirmationRequired,
                                    "设备版本已变化，需主人明确重新配对",
                                ));
                            }
                        }
                        "repair" => {
                            let mut updated = pending.clone();
                            if updated.expected_revision != Some(status.revision)
                                || updated.install_id.as_deref() != Some(install_id.as_str())
                            {
                                updated.expected_revision = Some(status.revision);
                                updated.install_id = Some(install_id.clone());
                                self.persist_pending(fence, &updated, "save-pending")?;
                            }
                            pending = updated;
                        }
                        _ => return Err(protocol_error("未知未决配对用途")),
                    },
                    _ => return Err(protocol_error("中枢返回未知设备阶段")),
                },
            }
        }

        let purpose = match pending.intent.as_str() {
            "initial" | "successor" => "initial",
            "recoverPending" => "recoverPending",
            "repair" => "repair",
            _ => return Err(protocol_error("未知未决配对用途")),
        };
        let challenge_body = match purpose {
            "initial" => {
                let mut map = Map::new();
                map.insert("purpose".into(), json!("initial"));
                map.insert("clientRequestId".into(), json!(pending.client_request_id));
                map.insert("attemptId".into(), json!(pending.attempt_id));
                map.insert("installationPublicKey".into(), json!(key_material.public_key));
                map.insert("hostname".into(), json!(pending.hostname));
                if let Some(previous) = &pending.previous_client_request_id {
                    map.insert("previousClientRequestId".into(), json!(previous));
                }
                Value::Object(map)
            }
            "recoverPending" => {
                let install_id = pending.install_id.clone().ok_or_else(|| {
                    PairingError::new(PairingErrorKind::ConfirmationRequired, "缺少安装号，需主人确认")
                })?;
                let previous_attempt = pending.previous_attempt_id.clone().ok_or_else(|| {
                    PairingError::new(PairingErrorKind::ConfirmationRequired, "缺少上次尝试，需主人确认")
                })?;
                let expected_revision = pending.expected_revision.ok_or_else(|| {
                    PairingError::new(PairingErrorKind::ConfirmationRequired, "缺少设备版本，需主人确认")
                })?;
                json!({
                    "purpose": "recoverPending",
                    "installId": install_id,
                    "attemptId": pending.attempt_id,
                    "previousAttemptId": previous_attempt,
                    "expectedRevision": expected_revision,
                    "hostname": pending.hostname,
                })
            }
            _ => {
                let install_id = pending.install_id.clone().ok_or_else(|| {
                    PairingError::new(PairingErrorKind::ConfirmationRequired, "缺少安装号，需主人确认")
                })?;
                let expected_revision = pending.expected_revision.ok_or_else(|| {
                    PairingError::new(PairingErrorKind::ConfirmationRequired, "缺少设备版本，需主人确认")
                })?;
                let mut map = Map::new();
                map.insert("purpose".into(), json!("repair"));
                map.insert("installId".into(), json!(install_id));
                map.insert("attemptId".into(), json!(pending.attempt_id));
                if let Some(previous) = &pending.previous_attempt_id {
                    map.insert("previousAttemptId".into(), json!(previous));
                }
                map.insert("expectedRevision".into(), json!(expected_revision));
                map.insert("hostname".into(), json!(pending.hostname));
                Value::Object(map)
            }
        };

        let response = self.send_hub_request(
            fence,
            "challenge-request",
            "POST",
            "/api/v1/code/worker-devices/challenges",
            Some(challenge_body),
        )?;
        if response.status == 404 {
            return Err(if matches!(pending.intent.as_str(), "initial" | "successor") {
                PairingError::new(
                    PairingErrorKind::FirstPairingPendingConfirm,
                    "中枢暂未确认首次配对申请，将沿原申请继续核对",
                )
            } else {
                PairingError::new(
                    PairingErrorKind::DeviceNotFound,
                    "中枢未找到原配对申请，需先核对原安装",
                )
            });
        }
        if response.status != 200 {
            return Err(map_api_failure(&parse_api_failure(&response)));
        }
        let data = success_data(&response)?;
        let object = data
            .as_object()
            .ok_or_else(|| protocol_error("配对裁决不是对象"))?;
        match req_str(object, "status")? {
            "pending" => self.handle_challenge_grant(fence, signing_key, &pending, object, purpose),
            "issued" => {
                let decision_attempt = opt_str(object, "attemptId")?
                    .ok_or_else(|| protocol_error("已签发裁决缺少 attemptId"))?;
                if decision_attempt != pending.attempt_id {
                    return Err(PairingError::new(
                        PairingErrorKind::PairingConflict,
                        "已签发裁决的尝试与本机未决申请不一致",
                    ));
                }
                let client_request_id = req_str(object, "clientRequestId")?;
                if client_request_id != pending.client_request_id {
                    return Err(PairingError::new(
                        PairingErrorKind::PairingConflict,
                        "已签发裁决的请求号与本机未决申请不一致",
                    ));
                }
                let install_id = req_str(object, "installId")?;
                if !is_canonical_uuid(install_id) {
                    return Err(protocol_error("已签发裁决安装号无效"));
                }
                let revision = req_u64(object, "revision")?;
                let phase = req_str(object, "phase")?;
                self.handle_issued_decision(fence, pending, install_id, revision, phase)
            }
            "cancelled" => self.handle_cancelled_decision(fence, &pending, object),
            _ => Err(protocol_error("中枢返回未知配对裁决")),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_challenge_grant(
        &self,
        fence: &SessionFence,
        signing_key: &SigningKey,
        pending: &PendingPairingRecord,
        object: &Map<String, Value>,
        purpose: &str,
    ) -> Result<PendingStep, PairingError> {
        let grant_client_request_id = opt_str(object, "clientRequestId")?;
        let install_id = req_str(object, "installId")?;
        let attempt_id = req_str(object, "attemptId")?;
        let challenge_id = req_str(object, "challengeId")?;
        let signing_bytes = req_str(object, "signingBytes")?;
        let expires_at = req_str(object, "expiresAt")?;
        if !is_canonical_uuid(install_id) || !is_canonical_uuid(challenge_id) {
            return Err(protocol_error("配对挑战标识无效"));
        }
        if attempt_id != pending.attempt_id {
            return Err(protocol_error("配对挑战 attemptId 与本机不一致"));
        }
        if let Some(existing) = &pending.install_id {
            if existing != install_id {
                return Err(PairingError::new(
                    PairingErrorKind::PairingConflict,
                    "配对挑战安装号与本机未决申请不一致",
                ));
            }
        }
        match purpose {
            "initial" => {
                if grant_client_request_id != Some(pending.client_request_id.as_str()) {
                    return Err(protocol_error("首次配对挑战请求号与本机不一致"));
                }
            }
            _ => {
                if let Some(value) = grant_client_request_id {
                    if value != pending.client_request_id {
                        return Err(protocol_error("换发挑战请求号与本机不一致"));
                    }
                }
            }
        }
        ensure_future_timestamp(expires_at, "配对挑战已过期")?;
        let expected_revision = if purpose == "initial" {
            0
        } else {
            pending.expected_revision.ok_or_else(|| {
                PairingError::new(PairingErrorKind::ConfirmationRequired, "缺少设备版本")
            })?
        };
        let expected = ExpectedSigning {
            purpose,
            data_epoch: &fence.data_epoch,
            owner_id: &fence.user_id,
            sid: &fence.sid,
            install_id,
            public_key_fingerprint: &pending.public_key_fingerprint,
            expected_revision,
            attempt_id: &pending.attempt_id,
            hostname: &pending.hostname,
            client_request_id: if purpose == "initial" {
                Some(pending.client_request_id.as_str())
            } else {
                None
            },
            previous_client_request_id: if purpose == "initial" {
                pending.previous_client_request_id.as_deref()
            } else {
                None
            },
            previous_attempt_id: if purpose == "initial" {
                None
            } else {
                pending.previous_attempt_id.as_deref()
            },
        };
        // 先逐项核对 Hub 签名原文，再落盘 installId；上下文不符绝不签名或写入。
        let signing_bytes_raw = verify_signing_context(signing_bytes, &expected)?;
        let mut updated = pending.clone();
        if updated.install_id.as_deref() != Some(install_id) {
            updated.install_id = Some(install_id.to_string());
            self.persist_pending(fence, &updated, "save-install-id")?;
        }
        let signature = signing_key.sign(&signing_bytes_raw);
        let signature_b64 = base64url_encode(&signature.to_bytes());
        let mut issue_body = Map::new();
        issue_body.insert("expectedRevision".into(), json!(expected_revision));
        issue_body.insert("attemptId".into(), json!(updated.attempt_id));
        issue_body.insert("intent".into(), json!(purpose));
        if purpose != "initial" {
            if let Some(previous) = &updated.previous_attempt_id {
                issue_body.insert("previousAttemptId".into(), json!(previous));
            }
        }
        issue_body.insert("hostname".into(), json!(updated.hostname));
        issue_body.insert(
            "installationProof".into(),
            json!({
                "challengeId": challenge_id,
                "signature": signature_b64,
            }),
        );
        let issue_response = self.send_hub_request(
            fence,
            "issue-request",
            "POST",
            &format!("/api/v1/code/worker-devices/{install_id}/issue"),
            Some(Value::Object(issue_body)),
        )?;
        if issue_response.status == 200 || issue_response.status == 201 {
            if issue_response.status == 200 && purpose == "initial" {
                return Err(protocol_error("首次签发返回了非预期状态码"));
            }
            let data = success_data(&issue_response)?;
            let issue_object = data
                .as_object()
                .ok_or_else(|| protocol_error("签发响应不是对象"))?;
            let issued_install_id = req_str(issue_object, "installId")?;
            let revision = req_u64(issue_object, "revision")?;
            let issued_attempt_id = req_str(issue_object, "attemptId")?;
            let credential = req_str(issue_object, "credential")?;
            if issued_install_id != install_id || issued_attempt_id != updated.attempt_id {
                return Err(protocol_error("签发响应标识与本机请求不一致"));
            }
            if revision == 0 || !is_base64url_len(credential, 43) {
                return Err(protocol_error("签发响应版本或凭证格式无效"));
            }
            let record = CredentialRecord {
                install_id: install_id.to_string(),
                revision,
                data_epoch: fence.data_epoch.clone(),
                hostname: updated.hostname.clone(),
                credential: Some(credential.to_string()),
                phase: "active".to_string(),
            };
            let saved = self.persist_credential(fence, &record)?;
            // 清理未决申请（失败只留无害残留，不影响已回读验证的凭证）。
            let _ = self.clear_pending(fence)?;
            return Ok(PendingStep::Done(saved));
        }
        if issue_response.status == 409 {
            let failure = parse_api_failure(&issue_response);
            if failure.code.as_deref() == Some("ALREADY_ISSUED") {
                let value: Value = serde_json::from_slice(&issue_response.body)
                    .map_err(|_| protocol_error("已签发错误响应不是合法 JSON"))?;
                let top = value.as_object().ok_or_else(|| protocol_error("已签发错误响应格式无效"))?;
                let revision = req_u64(top, "revision")?;
                let phase = req_str(top, "phase")?;
                return self.handle_issued_decision(fence, updated, install_id, revision, phase);
            }
            return Err(map_api_failure(&failure));
        }
        Err(map_api_failure(&parse_api_failure(&issue_response)))
    }

    fn handle_issued_decision(
        &self,
        fence: &SessionFence,
        pending: PendingPairingRecord,
        install_id: &str,
        revision: u64,
        phase: &str,
    ) -> Result<PendingStep, PairingError> {
        if !is_canonical_uuid(install_id) || revision == 0 {
            return Err(protocol_error("已签发裁决字段无效"));
        }
        let mut updated = pending.clone();
        let mut changed = false;
        if updated.install_id.as_deref() != Some(install_id) {
            updated.install_id = Some(install_id.to_string());
            changed = true;
        }
        if updated.expected_revision != Some(revision) {
            updated.expected_revision = Some(revision);
            changed = true;
        }
        if changed {
            self.persist_pending(fence, &updated, "save-install-id")?;
        }
        match phase {
            "revoked" => {
                self.persist_revoked(fence, install_id, revision, &updated.hostname)?;
                Err(PairingError::new(
                    PairingErrorKind::DeviceRevoked,
                    "设备绑定已停用，需主人重新配对",
                ))
            }
            "active" => Err(PairingError::new(
                PairingErrorKind::ConfirmationRequired,
                "设备已激活但本机缺失凭证，需主人明确重新配对",
            )),
            "pending" => {
                if matches!(updated.intent.as_str(), "initial" | "successor") && revision == 1 {
                    // 同 attempt 已签发但响应丢失：转为 recoverPending，以新 attempt 换发新凭证。
                    updated.intent = "recoverPending".to_string();
                    updated.previous_attempt_id = Some(updated.attempt_id.clone());
                    updated.attempt_id = random_uuid_v4().map_err(storage_error)?;
                    updated.expected_revision = Some(revision);
                    updated.install_id = Some(install_id.to_string());
                    updated.hostname = self.hostname.clone();
                    self.persist_pending(fence, &updated, "save-pending")?;
                    Ok(PendingStep::Continue(updated))
                } else {
                    Err(PairingError::new(
                        PairingErrorKind::ConfirmationRequired,
                        "设备已换发且本机缺失凭证，需主人明确重新配对",
                    ))
                }
            }
            _ => Err(protocol_error("已签发裁决阶段无效")),
        }
    }

    fn handle_cancelled_decision(
        &self,
        fence: &SessionFence,
        pending: &PendingPairingRecord,
        object: &Map<String, Value>,
    ) -> Result<PendingStep, PairingError> {
        let client_request_id = req_str(object, "clientRequestId")?;
        if client_request_id != pending.client_request_id {
            return Err(PairingError::new(
                PairingErrorKind::PairingConflict,
                "取消裁决请求号与本机申请不一致",
            ));
        }
        if let Some(successor) = object.get("successor").and_then(Value::as_object) {
            let successor_install = req_str(successor, "installId")?;
            let successor_client = req_str(successor, "clientRequestId")?;
            let successor_attempt = req_str(successor, "attemptId")?;
            if !is_canonical_uuid(successor_install)
                || !is_canonical_uuid(successor_client)
                || !is_canonical_uuid(successor_attempt)
            {
                return Err(protocol_error("取消后继裁决字段无效"));
            }
            // 只有取消已提交的中枢裁决才允许持久切换到唯一后继（仍沿用原安装密钥与公钥指纹）。
            let next = PendingPairingRecord {
                client_request_id: successor_client.to_string(),
                attempt_id: successor_attempt.to_string(),
                intent: "successor".to_string(),
                install_id: Some(successor_install.to_string()),
                expected_revision: None,
                previous_attempt_id: None,
                previous_client_request_id: Some(client_request_id.to_string()),
                data_epoch: fence.data_epoch.clone(),
                public_key_fingerprint: pending.public_key_fingerprint.clone(),
                public_key: pending.public_key.clone(),
                hostname: self.hostname.clone(),
            };
            self.persist_pending(fence, &next, "save-pending")?;
            Ok(PendingStep::Continue(next))
        } else {
            Err(PairingError::new(
                PairingErrorKind::PairingCancelled,
                "配对申请已取消，需主人重新确认配对",
            ))
        }
    }

    /// 取票：每次重新校验凭证记录与代际，经当前主人桌面会话申请 60 秒一次性票。
    pub fn request_ticket(&self, credential: &CredentialRecord) -> Result<TicketGrant, PairingError> {
        let fence = self.current_owner_fence()?;
        self.request_ticket_for(&fence, credential)
    }

    /// 绑定指定代际栅栏的取票入口：旧代 Worker 的迟到取票请求不会落到新会话上。
    pub fn request_ticket_for(
        &self,
        fence: &SessionFence,
        credential: &CredentialRecord,
    ) -> Result<TicketGrant, PairingError> {
        self.ensure_partition_matches(fence)?;
        if fence.role != "owner" {
            return Err(PairingError::new(
                PairingErrorKind::PairingSessionForbidden,
                "当前会话不是主人身份",
            ));
        }
        self.ensure_current(fence)?;
        credential.validate().map_err(storage_error)?;
        if credential.is_revoked() {
            return Err(PairingError::new(
                PairingErrorKind::DeviceRevoked,
                "本机设备凭证已停用",
            ));
        }
        let secret = credential.credential.as_deref().ok_or_else(|| {
            PairingError::new(PairingErrorKind::CredentialLost, "本机缺少设备凭证")
        })?;
        if !is_canonical_uuid(&credential.install_id) || !is_base64url_len(secret, 43) {
            return Err(storage_error_corrupt());
        }
        if credential.data_epoch != fence.data_epoch {
            return Err(PairingError::new(
                PairingErrorKind::DataEpochChanged,
                "设备数据代已变化，需主人明确重新配对",
            ));
        }
        let body = json!({
            "expectedRevision": credential.revision,
            "credential": secret,
        });
        let response = self.send_hub_request(
            fence,
            "ticket-request",
            "POST",
            &format!("/api/v1/code/worker-devices/{}/ticket", credential.install_id),
            Some(body),
        )?;
        if response.status != 200 {
            return Err(map_api_failure(&parse_api_failure(&response)));
        }
        let data = success_data(&response)?;
        let object = data
            .as_object()
            .ok_or_else(|| protocol_error("取票响应不是对象"))?;
        let ticket = req_str(object, "ticket")?;
        let expires_at = req_str(object, "expiresAt")?;
        let connection_id = req_str(object, "connectionId")?;
        if !is_base64url_len(ticket, 43) || !is_canonical_uuid(connection_id) {
            return Err(protocol_error("取票响应票据或连接标识无效"));
        }
        let expires_at_ms = ensure_future_timestamp(expires_at, "连接票已过期")?;
        Ok(TicketGrant {
            ticket: ticket.to_string(),
            install_id: credential.install_id.clone(),
            revision: credential.revision,
            connection_id: connection_id.to_string(),
            expires_at_ms,
        })
    }

    fn cancel_application(
        &self,
        fence: &SessionFence,
        client_request_id: &str,
        public_key: &str,
    ) -> Result<CancelOutcome, PairingError> {
        let body = json!({
            "clientRequestId": client_request_id,
            "installationPublicKey": public_key,
        });
        let response = self.send_hub_request(
            fence,
            "cancel-request",
            "POST",
            "/api/v1/code/worker-devices/challenges/cancel",
            Some(body),
        )?;
        if response.status == 404 {
            return Ok(CancelOutcome::NotFound);
        }
        if response.status != 200 {
            return Err(map_api_failure(&parse_api_failure(&response)));
        }
        let data = success_data(&response)?;
        let object = data
            .as_object()
            .ok_or_else(|| protocol_error("取消裁决不是对象"))?;
        let returned_client = req_str(object, "clientRequestId")?.to_string();
        let returned_install = req_str(object, "installId")?.to_string();
        let returned_attempt = req_str(object, "attemptId")?.to_string();
        if !is_canonical_uuid(&returned_client)
            || !is_canonical_uuid(&returned_install)
            || !is_canonical_uuid(&returned_attempt)
        {
            return Err(protocol_error("取消裁决标识无效"));
        }
        match req_str(object, "status")? {
            "issued" => Ok(CancelOutcome::Issued {
                install_id: returned_install,
                attempt_id: returned_attempt,
                revision: req_u64(object, "revision")?,
                phase: req_str(object, "phase")?.to_string(),
                client_request_id: returned_client,
            }),
            "cancelled" => {
                let successor = match object.get("successor").and_then(Value::as_object) {
                    Some(successor) => {
                        let install_id = req_str(successor, "installId")?.to_string();
                        let client = req_str(successor, "clientRequestId")?.to_string();
                        let attempt = req_str(successor, "attemptId")?.to_string();
                        if !is_canonical_uuid(&install_id)
                            || !is_canonical_uuid(&client)
                            || !is_canonical_uuid(&attempt)
                        {
                            return Err(protocol_error("取消后继标识无效"));
                        }
                        Some((install_id, client, attempt))
                    }
                    None => None,
                };
                Ok(CancelOutcome::Cancelled {
                    client_request_id: returned_client,
                    successor,
                })
            }
            _ => Err(protocol_error("取消裁决状态无效")),
        }
    }

    /// 恢复删行/换数据代后的新号前置证明：只有当前数据代已变化、原设备行确实不存在，
    /// 且旧代未决申请在当前数据代已不可签发（404/取消或旧代冲突）时，才允许主人明确确认后重配新号。
    /// 单凭 404（尤其同数据代或他人/无权隐藏的 404）绝不授权清空本机绑定。
    fn verify_restore_deletion_proven(
        &self,
        fence: &SessionFence,
        old_epoch: &str,
        old_device_ids: &[String],
        old_pending: Option<&PendingPairingRecord>,
    ) -> Result<(), PairingError> {
        if old_epoch == fence.data_epoch {
            return Err(PairingError::new(
                PairingErrorKind::DeviceNotFound,
                "当前中枢数据代未变化，404 不能证明恢复删行；本机保留原绑定且不自动重配",
            ));
        }
        let mut checked: Vec<&str> = Vec::new();
        for install_id in old_device_ids {
            if checked.iter().any(|seen| *seen == install_id.as_str()) {
                continue;
            }
            checked.push(install_id.as_str());
            if !is_canonical_uuid(install_id) {
                return Err(protocol_error("本机旧安装号格式无效"));
            }
            if let Some(status) = self.query_device_status(fence, install_id)? {
                return Err(PairingError::new(
                    PairingErrorKind::DataEpochChanged,
                    format!(
                        "中枢当前数据代仍存在原设备记录（阶段 {}），不得新开安装号",
                        status.phase
                    ),
                ));
            }
        }
        if let Some(pending) = old_pending {
            if pending.data_epoch == fence.data_epoch {
                return Err(PairingError::new(
                    PairingErrorKind::ConfirmationRequired,
                    "未决申请仍属于当前数据代，不能按恢复删行重配新号",
                ));
            }
            match self.cancel_application(
                fence,
                &pending.client_request_id,
                &pending.public_key,
            ) {
                Ok(CancelOutcome::NotFound) | Ok(CancelOutcome::Cancelled { .. }) => {}
                Ok(CancelOutcome::Issued { .. }) => {
                    return Err(PairingError::new(
                        PairingErrorKind::DataEpochChanged,
                        "旧代申请仍显示已签发，不能新开安装号",
                    ))
                }
                Err(error) if error.kind == PairingErrorKind::PairingConflict => {
                    // 服务端判定旧代申请与当前数据代冲突，即旧申请在当前代不可签发。
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    /// 显式主人确认后的重新配对入口：覆盖凭证丢失重配、撤销后新安装与取消后唯一后继。
    pub fn explicit_confirm_re_pair(&self) -> Result<CredentialRecord, PairingError> {
        let fence = self.current_owner_fence()?;
        self.explicit_confirm_re_pair_for(&fence)
    }

    /// 绑定指定代际栅栏的显式重配入口。
    pub fn explicit_confirm_re_pair_for(
        &self,
        fence: &SessionFence,
    ) -> Result<CredentialRecord, PairingError> {
        self.ensure_partition_matches(fence)?;
        if fence.role != "owner" {
            return Err(PairingError::new(
                PairingErrorKind::PairingSessionForbidden,
                "当前会话不是主人身份",
            ));
        }
        self.ensure_current(fence)?;
        let pending = self.partition.load_pending_pairing().map_err(storage_error)?;
        let identity = self.partition.load_identity_marker().map_err(storage_error)?;
        if let Some(record) = self.partition.load_credential().map_err(storage_error)? {
            if record.is_revoked() {
                // 已停用设备不能 repair：主人明确确认后以全新密钥和 Hub 新分配安装号首次绑定。
                return self.wipe_and_pair_fresh(&fence);
            }
            if record.data_epoch != fence.data_epoch {
                let mut ids = vec![record.install_id.clone()];
                if let Some(identity) = &identity {
                    if identity.data_epoch == record.data_epoch {
                        ids.push(identity.install_id.clone());
                    }
                }
                if let Some(pending) = &pending {
                    if pending.data_epoch == record.data_epoch {
                        if let Some(install_id) = &pending.install_id {
                            ids.push(install_id.clone());
                        }
                    }
                }
                self.verify_restore_deletion_proven(
                    &fence,
                    &record.data_epoch,
                    &ids,
                    pending.as_ref(),
                )?;
                return self.wipe_and_pair_fresh(&fence);
            }
            // 本地仍有当前数据代凭证时，明确确认重配也走原安装签发 repair（换发新版本凭证），
            // 不把可能已与中枢不符的旧凭证直接当作修复结果。
        }

        let key_material = match self.partition.load_signing_key().map_err(storage_error)? {
            Some(material) => {
                let view = SigningKeyMaterialView {
                    private_key_seed: &material.private_key_seed,
                    public_key: &material.public_key,
                };
                let _ = decode_signing_key(&view)?;
                Some(material)
            }
            None => None,
        };

        match (key_material.as_ref(), pending.as_ref(), identity.as_ref()) {
            (Some(key), Some(pending_record), _) => {
                if pending_record.data_epoch != fence.data_epoch {
                    let mut ids: Vec<String> = pending_record.install_id.iter().cloned().collect();
                    if let Some(identity) = &identity {
                        if identity.data_epoch == pending_record.data_epoch {
                            ids.push(identity.install_id.clone());
                        }
                    }
                    self.verify_restore_deletion_proven(
                        &fence,
                        &pending_record.data_epoch,
                        &ids,
                        Some(pending_record),
                    )?;
                    return self.wipe_and_pair_fresh(&fence);
                }
                self.explicit_confirm_with_pending(&fence, key, pending_record)
            }
            (None, Some(pending_record), _) => {
                if pending_record.data_epoch != fence.data_epoch {
                    let mut ids: Vec<String> = pending_record.install_id.iter().cloned().collect();
                    if let Some(identity) = &identity {
                        if identity.data_epoch == pending_record.data_epoch {
                            ids.push(identity.install_id.clone());
                        }
                    }
                    self.verify_restore_deletion_proven(
                        &fence,
                        &pending_record.data_epoch,
                        &ids,
                        Some(pending_record),
                    )?;
                    return self.wipe_and_pair_fresh(&fence);
                }
                // 安装密钥丢失：原申请只能用记录里的公钥取消；取消裁决落定前不得新开身份。
                match self.cancel_application(
                    &fence,
                    &pending_record.client_request_id,
                    &pending_record.public_key,
                )? {
                    CancelOutcome::Cancelled { .. } => self.wipe_and_pair_fresh(&fence),
                    CancelOutcome::Issued { .. } => Err(PairingError::new(
                        PairingErrorKind::ConfirmationRequired,
                        "安装密钥已丢失且原申请已签发，请先在中枢停用旧设备后再重新配对",
                    )),
                    CancelOutcome::NotFound => Err(if matches!(
                        pending_record.intent.as_str(),
                        "initial" | "successor"
                    ) {
                        PairingError::new(
                            PairingErrorKind::PairingPendingConfirm,
                            "中枢暂未返回原首次申请记录，将沿原申请继续核对",
                        )
                    } else {
                        PairingError::new(
                            PairingErrorKind::DeviceNotFound,
                            "中枢暂未返回原申请记录，本机保留原绑定",
                        )
                    }),
                }
            }
            (Some(key), None, Some(identity_record)) => {
                if identity_record.data_epoch != fence.data_epoch {
                    self.verify_restore_deletion_proven(
                        &fence,
                        &identity_record.data_epoch,
                        &[identity_record.install_id.clone()],
                        None,
                    )?;
                    return self.wipe_and_pair_fresh(&fence);
                }
                match self.query_device_status(&fence, &identity_record.install_id)? {
                    None => Err(PairingError::new(
                        PairingErrorKind::DeviceNotFound,
                        "当前数据代未找到原设备记录；本机保留原绑定，不自动重配或清空",
                    )),
                    Some(status) if status.phase == "revoked" => self.wipe_and_pair_fresh(&fence),
                    Some(status) => {
                        // 原安装私钥仍在：以原公钥和当前版本走明确重配，保留同一安装号。
                        let next = PendingPairingRecord {
                            client_request_id: random_uuid_v4().map_err(storage_error)?,
                            attempt_id: random_uuid_v4().map_err(storage_error)?,
                            intent: "repair".to_string(),
                            install_id: Some(status.install_id.clone()),
                            expected_revision: Some(status.revision),
                            previous_attempt_id: None,
                            previous_client_request_id: None,
                            data_epoch: fence.data_epoch.clone(),
                            public_key_fingerprint: fingerprint_from_public(&key.public_key)?,
                            public_key: key.public_key.clone(),
                            hostname: self.hostname.clone(),
                        };
                        self.persist_pending(&fence, &next, "save-pending")?;
                        let signing_key = decode_signing_key(&SigningKeyMaterialView {
                            private_key_seed: &key.private_key_seed,
                            public_key: &key.public_key,
                        })?;
                        self.drive_pending(&fence, &signing_key, key, next)
                    }
                }
            }
            (None, None, Some(identity_record)) => {
                if identity_record.data_epoch != fence.data_epoch {
                    self.verify_restore_deletion_proven(
                        &fence,
                        &identity_record.data_epoch,
                        &[identity_record.install_id.clone()],
                        None,
                    )?;
                    return self.wipe_and_pair_fresh(&fence);
                }
                // 私钥丢失：必须先由主人在中枢停用旧设备（墓碑），再以全新密钥首次绑定。
                match self.query_device_status(&fence, &identity_record.install_id)? {
                    Some(status) if status.phase == "revoked" => {
                        self.wipe_and_pair_fresh(&fence)
                    }
                    Some(_) => Err(PairingError::new(
                        PairingErrorKind::ConfirmationRequired,
                        "安装密钥已丢失，请先在中枢停用这台旧设备后再重新配对",
                    )),
                    None => Err(PairingError::new(
                        PairingErrorKind::DeviceNotFound,
                        "当前数据代未找到原设备记录；本机保留原绑定，不自动重配或清空",
                    )),
                }
            }
            (_, None, None) => self.ensure_ready(),
        }
    }

    fn explicit_confirm_with_pending(
        &self,
        fence: &SessionFence,
        key: &crate::worker_storage::SigningKeyMaterial,
        pending: &PendingPairingRecord,
    ) -> Result<CredentialRecord, PairingError> {
        if pending.data_epoch != fence.data_epoch {
            return Err(PairingError::new(
                PairingErrorKind::DataEpochChanged,
                "未决申请属于旧数据代，需主人明确确认后重新配对",
            ));
        }
        let signing_key = decode_signing_key(&SigningKeyMaterialView {
            private_key_seed: &key.private_key_seed,
            public_key: &key.public_key,
        })?;
        if let Some(install_id) = &pending.install_id {
            match self.query_device_status(fence, install_id)? {
                Some(status) if status.phase == "revoked" => {
                    return self.wipe_and_pair_fresh(fence);
                }
                Some(status) => {
                    // 原设备存在：以原公钥走明确 repair，沿用安装号并换发新凭证。
                    let next = PendingPairingRecord {
                        client_request_id: random_uuid_v4().map_err(storage_error)?,
                        attempt_id: random_uuid_v4().map_err(storage_error)?,
                        intent: "repair".to_string(),
                        install_id: Some(status.install_id.clone()),
                        expected_revision: Some(status.revision),
                        previous_attempt_id: None,
                        previous_client_request_id: None,
                        data_epoch: fence.data_epoch.clone(),
                        public_key_fingerprint: fingerprint_from_public(&key.public_key)?,
                        public_key: key.public_key.clone(),
                        hostname: self.hostname.clone(),
                    };
                    self.persist_pending(fence, &next, "save-pending")?;
                    return self.drive_pending(fence, &signing_key, key, next);
                }
                None => {
                    // 中枢无绑定行：先按原请求号确认取消/裁决，再决定唯一后继或全新配对。
                    match self.cancel_application(
                        fence,
                        &pending.client_request_id,
                        &pending.public_key,
                    )? {
                        CancelOutcome::Cancelled {
                            client_request_id,
                            successor,
                        } => {
                            if successor.is_none() {
                                let next = PendingPairingRecord {
                                    client_request_id: random_uuid_v4().map_err(storage_error)?,
                                    attempt_id: random_uuid_v4().map_err(storage_error)?,
                                    intent: "successor".to_string(),
                                    install_id: None,
                                    expected_revision: None,
                                    previous_attempt_id: None,
                                    previous_client_request_id: Some(client_request_id),
                                    data_epoch: fence.data_epoch.clone(),
                                    public_key_fingerprint: fingerprint_from_public(&key.public_key)?,
                                    public_key: key.public_key.clone(),
                                    hostname: self.hostname.clone(),
                                };
                                self.persist_pending(fence, &next, "save-pending")?;
                                return self.drive_pending(fence, &signing_key, key, next);
                            }
                            let (install_id, client, attempt) = successor.unwrap();
                            let next = PendingPairingRecord {
                                client_request_id: client,
                                attempt_id: attempt,
                                intent: "successor".to_string(),
                                install_id: Some(install_id),
                                expected_revision: None,
                                previous_attempt_id: None,
                                previous_client_request_id: Some(client_request_id),
                                data_epoch: fence.data_epoch.clone(),
                                public_key_fingerprint: fingerprint_from_public(&key.public_key)?,
                                public_key: key.public_key.clone(),
                                hostname: self.hostname.clone(),
                            };
                            self.persist_pending(fence, &next, "save-pending")?;
                            return self.drive_pending(fence, &signing_key, key, next);
                        }
                        CancelOutcome::Issued {
                            install_id,
                            revision,
                            phase,
                            ..
                        } => {
                            if phase == "revoked" {
                                return self.wipe_and_pair_fresh(fence);
                            }
                            return self.handle_issued_decision(
                                fence,
                                pending.clone(),
                                &install_id,
                                revision,
                                &phase,
                            )
                            .and_then(|step| match step {
                                PendingStep::Done(record) => Ok(record),
                                PendingStep::Continue(next) => {
                                    self.drive_pending(fence, &signing_key, key, next)
                                }
                            });
                        }
                        CancelOutcome::NotFound => {
                            return Err(if matches!(
                                pending.intent.as_str(),
                                "initial" | "successor"
                            ) {
                                PairingError::new(
                                    PairingErrorKind::PairingPendingConfirm,
                                    "中枢无法确认原首次申请状态，将沿原申请继续核对",
                                )
                            } else {
                                PairingError::new(
                                    PairingErrorKind::DeviceNotFound,
                                    "中枢无法确认原申请状态，本机保留原绑定",
                                )
                            });
                        }
                    }
                }
            }
        }
        // 尚未获得原号：主人明确确认取消后，以原请求键为前件登记唯一后继。
        match self.cancel_application(fence, &pending.client_request_id, &pending.public_key)? {
            CancelOutcome::Cancelled {
                client_request_id,
                successor,
            } => {
                let next = match successor {
                    Some((install_id, client, attempt)) => PendingPairingRecord {
                        client_request_id: client,
                        attempt_id: attempt,
                        intent: "successor".to_string(),
                        install_id: Some(install_id),
                        expected_revision: None,
                        previous_attempt_id: None,
                        previous_client_request_id: Some(client_request_id),
                        data_epoch: fence.data_epoch.clone(),
                        public_key_fingerprint: fingerprint_from_public(&key.public_key)?,
                        public_key: key.public_key.clone(),
                        hostname: self.hostname.clone(),
                    },
                    None => PendingPairingRecord {
                        client_request_id: random_uuid_v4().map_err(storage_error)?,
                        attempt_id: random_uuid_v4().map_err(storage_error)?,
                        intent: "successor".to_string(),
                        install_id: None,
                        expected_revision: None,
                        previous_attempt_id: None,
                        previous_client_request_id: Some(client_request_id),
                        data_epoch: fence.data_epoch.clone(),
                        public_key_fingerprint: fingerprint_from_public(&key.public_key)?,
                        public_key: key.public_key.clone(),
                        hostname: self.hostname.clone(),
                    },
                };
                self.persist_pending(fence, &next, "save-pending")?;
                self.drive_pending(fence, &signing_key, key, next)
            }
            CancelOutcome::Issued {
                install_id,
                revision,
                phase,
                ..
            } => {
                if phase == "revoked" {
                    return self.wipe_and_pair_fresh(fence);
                }
                let mut updated = pending.clone();
                updated.install_id = Some(install_id.clone());
                updated.expected_revision = Some(revision);
                self.persist_pending(fence, &updated, "save-install-id")?;
                match self.handle_issued_decision(fence, updated, &install_id, revision, &phase)? {
                    PendingStep::Done(record) => Ok(record),
                    PendingStep::Continue(next) => self.drive_pending(fence, &signing_key, key, next),
                }
            }
            CancelOutcome::NotFound => Err(if matches!(
                pending.intent.as_str(),
                "initial" | "successor"
            ) {
                PairingError::new(
                    PairingErrorKind::PairingPendingConfirm,
                    "中枢无法确认原首次申请状态，将沿原申请继续核对",
                )
            } else {
                PairingError::new(
                    PairingErrorKind::DeviceNotFound,
                    "中枢无法确认原申请状态，本机保留原绑定",
                )
            }),
        }
    }

    fn wipe_and_pair_fresh(&self, fence: &SessionFence) -> Result<CredentialRecord, PairingError> {
        if let Some(callback) = &self.hooks.before_commit {
            callback("wipe-partition");
        }
        match self.registry.with_current(fence, || self.partition.wipe_partition()) {
            None => return Err(superseded()),
            Some(Ok(())) => {}
            Some(Err(error)) => return Err(storage_error(error)),
        }
        // 清理后重新检查当前代际并走全新首次配对（新密钥 + Hub 新分配安装号）。
        self.ensure_current(fence)?;
        let key_material = self.load_or_create_signing_key(fence)?;
        let public_key = key_material.public_key.clone();
        let pending = PendingPairingRecord {
            client_request_id: random_uuid_v4().map_err(storage_error)?,
            attempt_id: random_uuid_v4().map_err(storage_error)?,
            intent: "initial".to_string(),
            install_id: None,
            expected_revision: None,
            previous_attempt_id: None,
            previous_client_request_id: None,
            data_epoch: fence.data_epoch.clone(),
            public_key_fingerprint: fingerprint_from_public(&public_key)?,
            public_key,
            hostname: self.hostname.clone(),
        };
        self.persist_pending(fence, &pending, "save-pending")?;
        let signing_key = decode_signing_key(&SigningKeyMaterialView {
            private_key_seed: &key_material.private_key_seed,
            public_key: &key_material.public_key,
        })?;
        self.drive_pending(fence, &signing_key, &key_material, pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker_session::WorkerSessionSnapshot;
    use serde_json::json;

    struct StubTransport {
        status: u16,
        body: Vec<u8>,
    }

    impl HubTransport for StubTransport {
        fn send(&self, _request: &HttpRequest) -> Result<HttpResponse, TransportError> {
            Ok(HttpResponse {
                status: self.status,
                body: self.body.clone(),
            })
        }
    }

    fn owner_snapshot() -> WorkerSessionSnapshot {
        WorkerSessionSnapshot {
            base: "https://hub.example.test".to_string(),
            access_token: "fixture-access-token".to_string(),
            user_id: "11111111-1111-4111-8111-111111111111".to_string(),
            sid: "22222222-2222-4222-8222-222222222222".to_string(),
            role: "owner".to_string(),
            data_epoch: "33333333-3333-4333-8333-333333333333".to_string(),
            permission_generation: "42".to_string(),
            login_instance_id: "login-fixture".to_string(),
            service_generation: 1,
            bridge_handle: None,
            bridge_sequence: None,
        }
    }

    #[test]
    fn verify_session_rejects_family_and_mismatched_epoch() {
        let snapshot = owner_snapshot();
        let family = StubTransport {
            status: 200,
            body: serde_json::to_vec(&json!({
                "ok": true,
                "data": { "user": { "id": snapshot.user_id, "role": "family", "status": "active" }, "sid": snapshot.sid, "deviceType": "desktop", "dataEpoch": snapshot.data_epoch, "permissionGeneration": snapshot.permission_generation }
            }))
            .unwrap(),
        };
        assert_eq!(
            verify_worker_session(&family, &snapshot).unwrap_err(),
            SessionVerifyFailure::NotOwner
        );
        let web_session = StubTransport {
            status: 200,
            body: serde_json::to_vec(&json!({
                "ok": true,
                "data": { "user": { "id": snapshot.user_id, "role": "owner", "status": "active" }, "sid": snapshot.sid, "deviceType": "web", "dataEpoch": snapshot.data_epoch, "permissionGeneration": snapshot.permission_generation }
            }))
            .unwrap(),
        };
        assert_eq!(
            verify_worker_session(&web_session, &snapshot).unwrap_err(),
            SessionVerifyFailure::NotOwner
        );
        let stale_epoch = StubTransport {
            status: 200,
            body: serde_json::to_vec(&json!({
                "ok": true,
                "data": { "user": { "id": snapshot.user_id, "role": "owner", "status": "active" }, "sid": snapshot.sid, "deviceType": "desktop", "dataEpoch": "44444444-4444-4444-8444-444444444444", "permissionGeneration": snapshot.permission_generation }
            }))
            .unwrap(),
        };
        assert_eq!(
            verify_worker_session(&stale_epoch, &snapshot).unwrap_err(),
            SessionVerifyFailure::SessionInvalid
        );
        let unauthorized = StubTransport {
            status: 401,
            body: br#"{"ok":false,"error":{"code":"UNAUTHORIZED"}}"#.to_vec(),
        };
        assert_eq!(
            verify_worker_session(&unauthorized, &snapshot).unwrap_err(),
            SessionVerifyFailure::LoginExpired
        );
    }
}
