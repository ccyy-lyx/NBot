//! 桌面端 Worker 安全存储（事项 74 · M1/S3）
//! 职责：
//! 1. 以 Windows 当前用户 DPAPI 保护安装 Ed25519 私钥、设备凭证与 pendingPairing；
//! 2. 分区严格绑定 `(规范化中枢基址, 主人账号)`，私有目录仅当前用户 ACL；
//! 3. 每次保存都走「唯一临时密文文件 → 原子替换 → 回读校验」，失败或回读异常由上层阻止取票/启动。
//! 红线：明文私钥、设备凭证或 token 绝不写入普通 JSON、日志或子进程环境变量；本模块不输出任何秘密日志。

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use zeroize::Zeroize;

/// 安全记录封装格式版本；升级字段或 DPAPI 绑定口径时必须同步递增。
pub const STORAGE_RECORD_VERSION: u32 = 1;
/// 单条明文安全记录上限（私钥/凭证/pendingPairing 均远小于此值）。
pub const MAX_STORED_RECORD_BYTES: usize = 64 * 1024;
/// 密文封装文件上限，防止损坏或超大文件拖垮解析。
pub const MAX_ENVELOPE_BYTES: usize = 128 * 1024;

const SIGNING_KEY_RECORD_KIND: &str = "signing-key";
const PENDING_PAIRING_RECORD_KIND: &str = "pending-pairing";
const CREDENTIAL_RECORD_KIND: &str = "credential";
const SIGNING_KEY_FILE: &str = "signing-key.dpapi";
const PENDING_PAIRING_FILE: &str = "pending-pairing.dpapi";
const CREDENTIAL_FILE: &str = "credential.dpapi";
const IDENTITY_FILE: &str = "device-identity.json";
/// M2/S10 停工账本：同一分区受保护密文，信封只绑定 `(kind, base, owner)`，条目自带安装号，
/// 使显式重配/换发后仍保留历史待补证记录，不被常规派发收据的 500 条淘汰影响。
pub const STOP_LEDGER_RECORD_KIND: &str = "stop-ledger";
const STOP_LEDGER_FILE: &str = "stop-ledger.dpapi";
pub const STOP_LEDGER_VERSION: u32 = 1;
pub const STOP_LEDGER_MAX_ENTRIES: usize = 128;
const STOP_LEDGER_MAX_TEXT_CHARS: usize = 160;

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// 存储错误分类；只保存可安全展示的短说明，绝不携带秘密内容。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageErrorKind {
    Io,
    DpapiProtect,
    DpapiUnprotect,
    Corrupt,
    ContextMismatch,
    ReadbackMismatch,
    TooLarge,
    Acl,
    Unsupported,
}

/// 本机安全存储错误；`detail` 仅含状态与系统错误码，不含明文秘密。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageError {
    pub kind: StorageErrorKind,
    pub detail: String,
}

impl StorageError {
    pub fn new(kind: StorageErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "本机安全存储异常（{:?}）：{}", self.kind, self.detail)
    }
}

impl std::error::Error for StorageError {}

fn io_error(context: &str, error: std::io::Error) -> StorageError {
    StorageError::new(StorageErrorKind::Io, format!("{context}（OS 错误码 {}）", error.raw_os_error().unwrap_or(0)))
}

/// 以 UTF-8 字节做 SHA-256。
pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(input);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// 以 UTF-8 字节做 SHA-256 并输出小写十六进制。
pub fn sha256_hex(input: &[u8]) -> String {
    let digest = sha256_bytes(input);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 32 字节值（公钥、指纹、凭证）的规范无填充 base64url 编码。
pub fn base64url_encode(input: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(input)
}

/// 解码无填充 base64url；拒绝非法字符与不规范填充。
pub fn base64url_decode(input: &str) -> Result<Vec<u8>, StorageError> {
    URL_SAFE_NO_PAD
        .decode(input.as_bytes())
        .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "base64url 编码无效"))
}

/// 判断字符串是否为指定长度的无填充 base64url。
pub fn is_base64url_len(value: &str, expected_len: usize) -> bool {
    value.len() == expected_len
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// 判断字符串是否为规范 UUID 文本（8-4-4-4-12 十六进制）。
pub fn is_canonical_uuid(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    let bytes = value.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        let is_dash_position = index == 8 || index == 13 || index == 18 || index == 23;
        if is_dash_position {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// 生成系统安全随机字节（Windows 使用 CNG `BCryptGenRandom`）。
pub fn os_random_bytes(len: usize) -> Result<Vec<u8>, StorageError> {
    let mut buffer = vec![0u8; len];
    if len == 0 {
        return Ok(buffer);
    }
    fill_os_random(&mut buffer)?;
    Ok(buffer)
}

#[cfg(target_os = "windows")]
fn fill_os_random(buffer: &mut [u8]) -> Result<(), StorageError> {
    use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
    let status = unsafe { BCryptGenRandom(None, buffer, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    if status.0 != 0 {
        return Err(StorageError::new(
            StorageErrorKind::DpapiProtect,
            format!("系统随机源不可用（NTSTATUS 0x{:08x}）", status.0 as u32),
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn fill_os_random(_buffer: &mut [u8]) -> Result<(), StorageError> {
    Err(StorageError::new(
        StorageErrorKind::Unsupported,
        "当前平台不支持 Windows 当前用户安全存储",
    ))
}

/// 生成 RFC 4122 v4 UUID（小写规范文本），用于安装号、申请号、连接标识与壳代际标识。
pub fn random_uuid_v4() -> Result<String, StorageError> {
    let mut bytes = os_random_bytes(16)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

/// 当前 Windows 用户 SID 字符串；用于私有目录 ACL 与命名内核对象。
#[cfg(target_os = "windows")]
pub fn current_user_sid_string() -> Result<String, StorageError> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HLOCAL};
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = windows::Win32::Foundation::HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(|error| {
            StorageError::new(
                StorageErrorKind::Acl,
                format!("打开当前用户令牌失败（Win32 {}）", error.code().0),
            )
        })?;
        let result = (|| -> Result<String, StorageError> {
            let mut needed: u32 = 0;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            if needed == 0 {
                return Err(StorageError::new(
                    StorageErrorKind::Acl,
                    "读取当前用户令牌信息失败",
                ));
            }
            let mut buffer = vec![0u8; needed as usize];
            GetTokenInformation(
                token,
                TokenUser,
                Some(buffer.as_mut_ptr() as *mut core::ffi::c_void),
                needed,
                &mut needed,
            )
            .map_err(|error| {
                StorageError::new(
                    StorageErrorKind::Acl,
                    format!("读取当前用户令牌信息失败（Win32 {}）", error.code().0),
                )
            })?;
            let token_user = &*(buffer.as_ptr() as *const TOKEN_USER);
            let mut sid_text = PWSTR::null();
            ConvertSidToStringSidW(token_user.User.Sid, &mut sid_text).map_err(|error| {
                StorageError::new(
                    StorageErrorKind::Acl,
                    format!("转换当前用户 SID 失败（Win32 {}）", error.code().0),
                )
            })?;
            let sid = sid_text.to_string().map_err(|_| {
                StorageError::new(StorageErrorKind::Acl, "当前用户 SID 文本无效")
            });
            let _ = LocalFree(Some(HLOCAL(sid_text.0 as *mut core::ffi::c_void)));
            sid
        })();
        let _ = CloseHandle(token);
        result
    }
}

#[cfg(not(target_os = "windows"))]
pub fn current_user_sid_string() -> Result<String, StorageError> {
    Err(StorageError::new(
        StorageErrorKind::Unsupported,
        "当前平台不支持 Windows 当前用户 SID",
    ))
}

/// 机密数据保护器抽象；生产实现固定为 Windows 当前用户 DPAPI，测试可注入受控失败。
pub trait SecretCipher: Send + Sync {
    fn protect(&self, plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError>;
    fn unprotect(&self, ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError>;
}

/// Windows 当前用户 DPAPI 实现（`CryptProtectData` / `CryptUnprotectData`，不带 `CRYPTPROTECT_LOCAL_MACHINE`）。
pub struct DpapiCipher;

#[cfg(target_os = "windows")]
impl SecretCipher for DpapiCipher {
    fn protect(&self, plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        dpapi_call(true, plaintext, entropy).map_err(|code| {
            StorageError::new(
                StorageErrorKind::DpapiProtect,
                format!("DPAPI 加密失败（Win32 {code}）"),
            )
        })
    }

    fn unprotect(&self, ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        dpapi_call(false, ciphertext, entropy).map_err(|code| {
            StorageError::new(
                StorageErrorKind::DpapiUnprotect,
                format!("DPAPI 解密失败（Win32 {code}）"),
            )
        })
    }
}

#[cfg(target_os = "windows")]
fn dpapi_call(protect: bool, input: &[u8], entropy: &[u8]) -> Result<Vec<u8>, u32> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    unsafe {
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: input.len() as u32,
            pbData: input.as_ptr() as *mut u8,
        };
        let mut entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: entropy.len() as u32,
            pbData: entropy.as_ptr() as *mut u8,
        };
        let entropy_ptr = if entropy.is_empty() {
            None
        } else {
            Some(&entropy_blob as *const CRYPT_INTEGER_BLOB)
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        let call_result = if protect {
            // 不传 CRYPTPROTECT_LOCAL_MACHINE：强制当前用户范围；禁止弹 UI，后台调用失败即报错。
            CryptProtectData(
                &in_blob,
                PCWSTR::null(),
                entropy_ptr,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        } else {
            // 解密时同样使用当前用户范围、附加熵与禁止 UI。
            CryptUnprotectData(
                &in_blob,
                None,
                entropy_ptr,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if let Err(error) = call_result {
            return Err(error.code().0 as u32);
        }
        let result = if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            Err(0)
        } else {
            Ok(std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec())
        };
        if !out_blob.pbData.is_null() {
            let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut core::ffi::c_void)));
        }
        result
    }
}

#[cfg(not(target_os = "windows"))]
impl SecretCipher for DpapiCipher {
    fn protect(&self, _plaintext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        Err(StorageError::new(
            StorageErrorKind::Unsupported,
            "当前平台不支持 Windows 当前用户 DPAPI",
        ))
    }

    fn unprotect(&self, _ciphertext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        Err(StorageError::new(
            StorageErrorKind::Unsupported,
            "当前平台不支持 Windows 当前用户 DPAPI",
        ))
    }
}

/// 当前用户私有目录 ACL：仅授予当前用户完全控制并移除继承，其他用户/SYSTEM 组不继承。
/// S14：供桌面维护目录复用同一当前用户 ACL 口径，避免维护记录或回滚快照对其他用户可读。
pub fn apply_private_acl(path: &Path) -> Result<(), StorageError> {
    apply_current_user_acl(path)
}

#[cfg(target_os = "windows")]
fn apply_current_user_acl(path: &Path) -> Result<(), StorageError> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        SetFileSecurityW, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR,
    };

    let sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;OICI;FA;;;{sid})");
    let sddl_wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let path_wide: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(|error| {
            StorageError::new(
                StorageErrorKind::Acl,
                format!("构造私有目录 ACL 失败（Win32 {}）", error.code().0),
            )
        })?;
        let result = SetFileSecurityW(
            PCWSTR(path_wide.as_ptr()),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        );
        let ok = result.as_bool();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
            descriptor.0 as *mut core::ffi::c_void,
        )));
        if !ok {
            return Err(StorageError::new(
                StorageErrorKind::Acl,
                "设置私有目录仅当前用户 ACL 失败",
            ));
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn apply_current_user_acl(_path: &Path) -> Result<(), StorageError> {
    Err(StorageError::new(
        StorageErrorKind::Unsupported,
        "当前平台不支持 Windows 目录 ACL",
    ))
}

/// 读取目录/文件 DACL 的 SDDL 文本，供自动化测试核对私有目录仅当前用户可访问。
#[cfg(target_os = "windows")]
pub fn read_dacl_sddl(path: &Path) -> Result<String, StorageError> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};

    let path_wide: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        let error = GetNamedSecurityInfoW(
            windows::core::PCWSTR(path_wide.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            None,
            None,
            &mut descriptor,
        );
        if error != ERROR_SUCCESS {
            return Err(StorageError::new(
                StorageErrorKind::Acl,
                format!("读取目录 ACL 失败（Win32 {}）", error.0),
            ));
        }
        let mut text = PWSTR::null();
        let convert_result = ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor,
            1,
            DACL_SECURITY_INFORMATION,
            &mut text,
            None,
        );
        let out = if convert_result.is_ok() {
            text.to_string()
                .map_err(|_| StorageError::new(StorageErrorKind::Acl, "ACL SDDL 文本无效"))
        } else {
            Err(StorageError::new(
                StorageErrorKind::Acl,
                "转换为可读 ACL 文本失败",
            ))
        };
        let _ = LocalFree(Some(HLOCAL(descriptor.0 as *mut core::ffi::c_void)));
        out
    }
}

#[cfg(not(target_os = "windows"))]
pub fn read_dacl_sddl(_path: &Path) -> Result<String, StorageError> {
    Err(StorageError::new(
        StorageErrorKind::Unsupported,
        "当前平台不支持 Windows 目录 ACL",
    ))
}

/// Ed25519 安装签名密钥对（私钥种子只在内存与 DPAPI 密文中出现，绝不外传）。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SigningKeyMaterial {
    /// 32 字节 Ed25519 私钥种子（base64url 无填充）。
    pub private_key_seed: String,
    /// 对应 32 字节 Ed25519 原始公钥（base64url 无填充）。
    pub public_key: String,
}

impl fmt::Debug for SigningKeyMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SigningKeyMaterial")
            .field("private_key_seed", &"<redacted>")
            .field("public_key", &self.public_key)
            .finish()
    }
}

impl PartialEq for SigningKeyMaterial {
    fn eq(&self, other: &Self) -> bool {
        self.private_key_seed == other.private_key_seed && self.public_key == other.public_key
    }
}

impl Eq for SigningKeyMaterial {}

impl Drop for SigningKeyMaterial {
    fn drop(&mut self) {
        self.private_key_seed.zeroize();
    }
}

impl SigningKeyMaterial {
    /// 校验密钥材料格式（32 字节私钥种子与 32 字节公钥的规范 base64url）。
    pub fn validate(&self) -> Result<(), StorageError> {
        if !is_base64url_len(&self.private_key_seed, 43) || !is_base64url_len(&self.public_key, 43) {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "安装签名密钥格式无效",
            ));
        }
        let seed = base64url_decode(&self.private_key_seed)?;
        let public = base64url_decode(&self.public_key)?;
        if seed.len() != 32 || public.len() != 32 {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "安装签名密钥长度无效",
            ));
        }
        Ok(())
    }
}

impl Clone for SigningKeyMaterial {
    fn clone(&self) -> Self {
        Self {
            private_key_seed: self.private_key_seed.clone(),
            public_key: self.public_key.clone(),
        }
    }
}

/// 设备长期凭证记录；撤销时 `phase = "revoked"` 且 `credential = None`，防止后台重试自行恢复权限。
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CredentialRecord {
    pub install_id: String,
    pub revision: u64,
    pub data_epoch: String,
    pub hostname: String,
    pub credential: Option<String>,
    pub phase: String,
}

impl fmt::Debug for CredentialRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredentialRecord")
            .field("install_id", &self.install_id)
            .field("revision", &self.revision)
            .field("data_epoch", &self.data_epoch)
            .field("hostname", &self.hostname)
            .field("credential", &self.credential.as_ref().map(|_| "<redacted>"))
            .field("phase", &self.phase)
            .finish()
    }
}

impl Clone for CredentialRecord {
    fn clone(&self) -> Self {
        Self {
            install_id: self.install_id.clone(),
            revision: self.revision,
            data_epoch: self.data_epoch.clone(),
            hostname: self.hostname.clone(),
            credential: self.credential.clone(),
            phase: self.phase.clone(),
        }
    }
}

impl Drop for CredentialRecord {
    fn drop(&mut self) {
        if let Some(credential) = self.credential.as_mut() {
            credential.zeroize();
        }
    }
}

impl CredentialRecord {
    /// 校验本地凭证记录字段与阶段不变量；损坏或不一致时按存储异常处理，不尝试容错覆盖。
    pub fn validate(&self) -> Result<(), StorageError> {
        if !is_canonical_uuid(&self.install_id) {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "设备凭证记录中的安装号无效",
            ));
        }
        if self.revision == 0 {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "设备凭证记录版本号无效",
            ));
        }
        if self.data_epoch.trim().is_empty() || self.hostname.trim().is_empty() {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "设备凭证记录缺少数据代或主机名",
            ));
        }
        match self.phase.as_str() {
            "pending" | "active" => {
                let valid = self
                    .credential
                    .as_deref()
                    .map(|value| is_base64url_len(value, 43))
                    .unwrap_or(false);
                if !valid {
                    return Err(StorageError::new(
                        StorageErrorKind::Corrupt,
                        "设备凭证格式无效",
                    ));
                }
            }
            "revoked" => {
                if self.credential.is_some() {
                    return Err(StorageError::new(
                        StorageErrorKind::Corrupt,
                        "已停用凭证记录不得保留明文凭证",
                    ));
                }
            }
            _ => {
                return Err(StorageError::new(
                    StorageErrorKind::Corrupt,
                    "设备凭证阶段无效",
                ));
            }
        }
        Ok(())
    }

    /// 是否为撤销墓碑（后续自动重试必须直接停止，不得自行恢复权限）。
    pub fn is_revoked(&self) -> bool {
        self.phase == "revoked"
    }
}

/// 非秘密安装身份标记（安装号可明存）：用于凭证丢失后的原安装重配与恢复流程定位；
/// 不含凭证、私钥或 token，文件放在分区私有目录内。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceIdentityRecord {
    pub install_id: String,
    pub revision: u64,
    pub data_epoch: String,
    pub hostname: String,
}

impl DeviceIdentityRecord {
    pub fn validate(&self) -> Result<(), StorageError> {
        if !is_canonical_uuid(&self.install_id) {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "安装身份标记中的安装号无效",
            ));
        }
        if self.revision == 0 || self.data_epoch.trim().is_empty() || self.hostname.trim().is_empty() {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "安装身份标记字段无效",
            ));
        }
        Ok(())
    }
}

/// 本机未决配对申请记录（发送首次请求前必须先落盘，找回原号后先补存 installId 再发 issue）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingPairingRecord {
    pub client_request_id: String,
    pub attempt_id: String,
    /// initial | recoverPending | repair | successor
    pub intent: String,
    pub install_id: Option<String>,
    pub expected_revision: Option<u64>,
    pub previous_attempt_id: Option<String>,
    pub previous_client_request_id: Option<String>,
    pub data_epoch: String,
    pub public_key_fingerprint: String,
    pub public_key: String,
    pub hostname: String,
}

impl PendingPairingRecord {
    pub fn validate(&self) -> Result<(), StorageError> {
        if !is_canonical_uuid(&self.client_request_id) || !is_canonical_uuid(&self.attempt_id) {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "未决配对申请标识无效",
            ));
        }
        if !matches!(
            self.intent.as_str(),
            "initial" | "recoverPending" | "repair" | "successor"
        ) {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "未决配对用途无效",
            ));
        }
        if let Some(install_id) = &self.install_id {
            if !is_canonical_uuid(install_id) {
                return Err(StorageError::new(
                    StorageErrorKind::Corrupt,
                    "未决配对申请中的安装号无效",
                ));
            }
        }
        if let Some(previous) = &self.previous_attempt_id {
            if !is_canonical_uuid(previous) {
                return Err(StorageError::new(
                    StorageErrorKind::Corrupt,
                    "未决配对上一尝试标识无效",
                ));
            }
        }
        if let Some(previous) = &self.previous_client_request_id {
            if !is_canonical_uuid(previous) {
                return Err(StorageError::new(
                    StorageErrorKind::Corrupt,
                    "未决配对前件申请号无效",
                ));
            }
        }
        if self.expected_revision == Some(0) {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "未决配对版本必须为正整数",
            ));
        }
        if self.data_epoch.trim().is_empty() || self.hostname.trim().is_empty() {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "未决配对缺少数据代或主机名",
            ));
        }
        if !is_base64url_len(&self.public_key_fingerprint, 43)
            || !is_base64url_len(&self.public_key, 43)
        {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "未决配对公钥指纹格式无效",
            ));
        }
        Ok(())
    }
}

/// 非负十进制版本号字符串（与 Worker 派发账本 `readDispatchVersion` 同口径）。
pub fn is_canonical_version(value: &str) -> bool {
    if value.is_empty() || value.len() > 19 {
        return false;
    }
    if value == "0" {
        return true;
    }
    let bytes = value.as_bytes();
    if bytes[0] == b'0' {
        return false;
    }
    bytes.iter().all(|byte| byte.is_ascii_digit())
}

/// 单条停工账本记录：原始派发键 + Job 关联 + 停止意图 + 进程归零后的停止事实 + 停止水位/补证进度。
/// 本结构只含非秘密标识、枚举、时间与摘要；不保存凭证、签名原文或正文。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopLedgerEntry {
    pub install_id: String,
    pub receipt_store_id: String,
    pub session_id: String,
    pub client_msg_id: String,
    pub dispatch_seq: String,
    pub run_id: String,
    /// 原派发帧携带的停止版本（S9 原键之一）
    pub stop_epoch: String,
    pub connection_id: String,
    /// accepted | started | stopping | stopped | finished
    pub phase: String,
    pub accepted_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    /// done | error | aborted
    pub finish_outcome: Option<String>,
    pub stop_intent_at: Option<String>,
    pub stop_reason: Option<String>,
    /// 真实活动进程归零的确认时间（只有此时才写停止结果）
    pub stop_zero_at: Option<String>,
    /// interrupted | canceled | unknown
    pub outcome: Option<String>,
    /// executed_and_stopped | proven_not_started | insufficient_evidence
    pub outcome_basis: Option<String>,
    /// 停止水位：先持久推进到原轮挑战水位才提交补证
    pub stop_watermark: String,
    pub hub_stop_epoch: Option<String>,
    /// 证据摘要（32 字节 SHA-256 的 base64url），纳入规范签名
    pub evidence_digest: Option<String>,
    /// unconfirmed | confirmed
    pub confirmation: String,
    pub hub_receipt_id: Option<String>,
    pub confirmed_at: Option<String>,
    /// 最近一次补证失败的错误码（仅领域码，不含任何秘密或正文）
    pub last_error: Option<String>,
    pub updated_at: String,
}

fn valid_optional_text(value: &Option<String>) -> bool {
    match value {
        None => true,
        Some(text) => {
            !text.is_empty()
                && text.chars().count() <= STOP_LEDGER_MAX_TEXT_CHARS
                && !text.chars().any(|ch| (ch as u32) <= 0x1f || ch == '\u{7f}')
        }
    }
}

impl StopLedgerEntry {
    /// 结构性校验；任何字段越界或枚举未知都按记录损坏拒绝，避免把脏账本当作停止证据。
    pub fn validate(&self) -> Result<(), StorageError> {
        let corrupt = |detail: &str| StorageError::new(StorageErrorKind::Corrupt, detail);
        if !is_canonical_uuid(&self.install_id)
            || !is_canonical_uuid(&self.receipt_store_id)
            || !is_canonical_uuid(&self.session_id)
            || !is_canonical_uuid(&self.run_id)
            || !is_canonical_uuid(&self.connection_id)
        {
            return Err(corrupt("停工账本记录标识无效"));
        }
        if self.client_msg_id.is_empty()
            || self.client_msg_id.chars().count() > 64
            || self.client_msg_id.contains('\0')
            || self.run_id.contains('\0')
        {
            return Err(corrupt("停工账本原输入字段无效"));
        }
        if !is_canonical_version(&self.dispatch_seq)
            || self.dispatch_seq == "0"
            || !is_canonical_version(&self.stop_epoch)
            || !is_canonical_version(&self.stop_watermark)
        {
            return Err(corrupt("停工账本版本号字段无效"));
        }
        if !matches!(
            self.phase.as_str(),
            "accepted" | "started" | "stopping" | "stopped" | "finished"
        ) {
            return Err(corrupt("停工账本阶段无效"));
        }
        if !matches!(self.confirmation.as_str(), "unconfirmed" | "confirmed") {
            return Err(corrupt("停工账本补证状态无效"));
        }
        if let Some(outcome) = &self.outcome {
            if !matches!(outcome.as_str(), "interrupted" | "canceled" | "unknown") {
                return Err(corrupt("停工账本停止结果无效"));
            }
        }
        if let Some(basis) = &self.outcome_basis {
            if !matches!(
                basis.as_str(),
                "executed_and_stopped" | "proven_not_started" | "insufficient_evidence"
            ) {
                return Err(corrupt("停工账本停止依据无效"));
            }
        }
        if let Some(finish) = &self.finish_outcome {
            if !matches!(finish.as_str(), "done" | "error" | "aborted") {
                return Err(corrupt("停工账本完成结果无效"));
            }
        }
        if let Some(digest) = &self.evidence_digest {
            if !is_base64url_len(digest, 43) {
                return Err(corrupt("停工账本证据摘要无效"));
            }
        }
        if let Some(receipt) = &self.hub_receipt_id {
            if !is_canonical_uuid(receipt) {
                return Err(corrupt("停工账本回执标识无效"));
            }
        }
        if let Some(hub_epoch) = &self.hub_stop_epoch {
            if !is_canonical_version(hub_epoch) || hub_epoch == "0" {
                return Err(corrupt("停工账本中枢停止版本无效"));
            }
        }
        if self.accepted_at.is_empty() || self.updated_at.is_empty() {
            return Err(corrupt("停工账本缺少时间字段"));
        }
        for value in [
            &self.started_at,
            &self.finished_at,
            &self.stop_intent_at,
            &self.stop_reason,
            &self.stop_zero_at,
            &self.confirmed_at,
            &self.last_error,
        ] {
            if let Some(text) = value {
                if text.is_empty()
                    || text.chars().count() > STOP_LEDGER_MAX_TEXT_CHARS
                    || !valid_optional_text(&Some(text.clone()))
                {
                    return Err(corrupt("停工账本时间或原因字段无效"));
                }
            }
        }
        Ok(())
    }

    /// 尚在运行/待停状态，进程归零前不得写停止事实。
    pub fn is_active_for_stop(&self) -> bool {
        matches!(self.phase.as_str(), "accepted" | "started" | "stopping")
    }

    /// 已有可提交的停止事实但尚未获 Hub 确认：跨重启保留、不被收据条数淘汰。
    pub fn needs_evidence(&self) -> bool {
        self.phase == "stopped"
            && self.confirmation != "confirmed"
            && matches!(self.outcome.as_deref(), Some("interrupted") | Some("canceled"))
    }
}

/// 分区级停工账本记录（版本 + 条目）；未确认条目永远保留，已确认/已完成旧条目超过上限才修剪。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopLedgerRecord {
    pub version: u32,
    pub entries: Vec<StopLedgerEntry>,
}

impl StopLedgerRecord {
    pub fn empty() -> Self {
        Self {
            version: STOP_LEDGER_VERSION,
            entries: Vec::new(),
        }
    }

    pub fn validate(&self) -> Result<(), StorageError> {
        if self.version != STOP_LEDGER_VERSION {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "停工账本版本不受支持",
            ));
        }
        if self.entries.len() > STOP_LEDGER_MAX_ENTRIES {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "停工账本条目数超过上限",
            ));
        }
        let mut seen = std::collections::HashSet::new();
        for entry in &self.entries {
            entry.validate()?;
            if !seen.insert(entry.run_id.as_str()) {
                return Err(StorageError::new(
                    StorageErrorKind::Corrupt,
                    "停工账本存在重复运行标识",
                ));
            }
        }
        Ok(())
    }

    /// 超上限时只修剪已确认/已完成的旧条目；未获 Hub 确认的待补证条目一律保留。
    pub fn prune(&mut self) {
        if self.entries.len() <= STOP_LEDGER_MAX_ENTRIES {
            return;
        }
        let mut removable: Vec<usize> = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| !entry.needs_evidence() && entry.is_active_for_stop() == false)
            .map(|(index, _)| index)
            .collect();
        removable.sort_by(|a, b| self.entries[*a].updated_at.cmp(&self.entries[*b].updated_at));
        let excess = self.entries.len() - STOP_LEDGER_MAX_ENTRIES;
        let mut drop_indices: Vec<usize> = removable.into_iter().take(excess).collect();
        drop_indices.sort_unstable_by(|a, b| b.cmp(a));
        for index in drop_indices {
            self.entries.remove(index);
        }
    }
}

/// 密文封装：上下文字段明文保存便于绑定核对，真实机密只在 DPAPI 密文中。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretEnvelope {
    version: u32,
    kind: String,
    hub_base: String,
    owner_id: String,
    install_id: Option<String>,
    revision: Option<u64>,
    ciphertext: String,
}

/// 分区上下文推导的 DPAPI 附加熵，确保密文离开 `(kind, base, owner, installId, revision)` 无法解开。
fn record_entropy(
    kind: &str,
    hub_base: &str,
    owner_id: &str,
    install_id: Option<&str>,
    revision: Option<u64>,
) -> [u8; 32] {
    let material = format!(
        "nbot-desktop-worker-storage:v1\n{kind}\n{hub_base}\n{owner_id}\n{}\n{}",
        install_id.unwrap_or(""),
        revision.map(|value| value.to_string()).unwrap_or_default()
    );
    sha256_bytes(material.as_bytes())
}

fn validate_hub_base_key(hub_base: &str) -> Result<(), StorageError> {
    if hub_base.trim().is_empty() || hub_base.contains('\n') || hub_base.contains('\r') {
        return Err(StorageError::new(
            StorageErrorKind::ContextMismatch,
            "中枢基址无效，无法定位安全存储分区",
        ));
    }
    Ok(())
}

fn validate_owner_key(owner_id: &str) -> Result<(), StorageError> {
    if !is_canonical_uuid(owner_id) {
        return Err(StorageError::new(
            StorageErrorKind::ContextMismatch,
            "主人账号标识无效，无法定位安全存储分区",
        ));
    }
    Ok(())
}

/// 桌面端安全存储根：按 `(规范化中枢基址, 主人账号)` 计算独立私有分区。
#[derive(Clone)]
pub struct WorkerStorage {
    root: PathBuf,
    cipher: Arc<dyn SecretCipher>,
}

impl WorkerStorage {
    /// 使用 Windows 当前用户 DPAPI 创建存储。
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            cipher: Arc::new(DpapiCipher),
        }
    }

    /// 注入自定义保护器（仅自动化测试用于模拟 DPAPI 失败/回读异常）。
    pub fn with_cipher(root: impl Into<PathBuf>, cipher: Arc<dyn SecretCipher>) -> Self {
        Self {
            root: root.into(),
            cipher,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 计算某主人与中枢的分区；只做路径推导，不创建目录（未提交前不产生任何磁盘副作用）。
    pub fn partition(&self, normalized_hub_base: &str, owner_id: &str) -> PartitionStorage {
        let digest = sha256_hex_native(format!(
            "nbot-desktop-worker-partition:v1\n{normalized_hub_base}\n{owner_id}"
        ));
        let dir = self.root.join("partitions").join(digest);
        PartitionStorage {
            root: self.root.clone(),
            dir,
            hub_base: normalized_hub_base.to_string(),
            owner_id: owner_id.to_string(),
            cipher: Arc::clone(&self.cipher),
        }
    }
}

fn sha256_hex_native(text: String) -> String {
    sha256_hex(text.as_bytes())
}

/// 按中枢与主人隔离的安全分区；文件系统中仅出现哈希目录名，不暴露基址或账号原文。
#[derive(Clone)]
pub struct PartitionStorage {
    root: PathBuf,
    dir: PathBuf,
    hub_base: String,
    owner_id: String,
    cipher: Arc<dyn SecretCipher>,
}

impl PartitionStorage {
    pub fn hub_base(&self) -> &str {
        &self.hub_base
    }

    pub fn owner_id(&self) -> &str {
        &self.owner_id
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// 独立 Worker 运行目录（回执、进程登记、运行锁均不与其他主人/中枢/CLI 共享）。
    pub fn worker_home(&self) -> PathBuf {
        self.dir.join("worker-home")
    }

    fn ensure_private_dirs(&self) -> Result<(), StorageError> {
        validate_hub_base_key(&self.hub_base)?;
        validate_owner_key(&self.owner_id)?;
        fs::create_dir_all(&self.root)
            .map_err(|error| io_error("创建桌面安全存储根目录失败", error))?;
        apply_current_user_acl(&self.root)?;
        let partitions_dir = self.root.join("partitions");
        fs::create_dir_all(&partitions_dir)
            .map_err(|error| io_error("创建安全存储分区根目录失败", error))?;
        apply_current_user_acl(&partitions_dir)?;
        fs::create_dir_all(&self.dir)
            .map_err(|error| io_error("创建安全存储分区目录失败", error))?;
        apply_current_user_acl(&self.dir)?;
        Ok(())
    }

    /// 确保分区与 Worker 运行目录存在且仅当前用户可访问；不写任何凭证文件。
    pub fn ensure_worker_home(&self) -> Result<PathBuf, StorageError> {
        self.ensure_private_dirs()?;
        let home = self.worker_home();
        fs::create_dir_all(&home)
            .map_err(|error| io_error("创建本机 Worker 隔离目录失败", error))?;
        apply_current_user_acl(&home)?;
        Ok(home)
    }

    /// 读取并解密一个安全记录；不存在返回 `Ok(None)`，损坏/上下文不符/DPAPI 失败返回错误。
    fn load_record(
        &self,
        kind: &str,
        file_name: &str,
    ) -> Result<Option<(SecretEnvelope, Vec<u8>)>, StorageError> {
        validate_hub_base_key(&self.hub_base)?;
        validate_owner_key(&self.owner_id)?;
        let path = self.dir.join(file_name);
        match fs::metadata(&path) {
            Ok(meta) => {
                if meta.len() as usize > MAX_ENVELOPE_BYTES {
                    return Err(StorageError::new(
                        StorageErrorKind::TooLarge,
                        "安全存储记录文件过大",
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io_error("读取安全存储记录元数据失败", error)),
        }
        let raw = self.read_limited(&path)?;
        let envelope: SecretEnvelope = serde_json::from_slice(&raw)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "安全存储记录封装损坏"))?;
        if envelope.version != STORAGE_RECORD_VERSION {
            return Err(StorageError::new(
                StorageErrorKind::Corrupt,
                "安全存储记录版本不受支持",
            ));
        }
        if envelope.kind != kind {
            return Err(StorageError::new(
                StorageErrorKind::ContextMismatch,
                "安全存储记录类型与分区用途不符",
            ));
        }
        if envelope.hub_base != self.hub_base || envelope.owner_id != self.owner_id {
            return Err(StorageError::new(
                StorageErrorKind::ContextMismatch,
                "安全存储记录与当前中枢或主人分区不符",
            ));
        }
        let ciphertext = base64url_decode(&envelope.ciphertext)?;
        let entropy = record_entropy(
            kind,
            &self.hub_base,
            &self.owner_id,
            envelope.install_id.as_deref(),
            envelope.revision,
        );
        let plaintext = self.cipher.unprotect(&ciphertext, &entropy)?;
        Ok(Some((envelope, plaintext)))
    }

    fn read_limited(&self, path: &Path) -> Result<Vec<u8>, StorageError> {
        let file = File::open(path).map_err(|error| io_error("打开安全存储记录失败", error))?;
        let mut limited = file.take((MAX_ENVELOPE_BYTES + 1) as u64);
        let mut bytes = Vec::new();
        limited
            .read_to_end(&mut bytes)
            .map_err(|error| io_error("读取安全存储记录失败", error))?;
        if bytes.len() > MAX_ENVELOPE_BYTES {
            return Err(StorageError::new(
                StorageErrorKind::TooLarge,
                "安全存储记录文件过大",
            ));
        }
        Ok(bytes)
    }

    /// 保存一条加密记录：唯一临时密文文件 → 临时文件回读 → 原子替换 → 目标回读校验。
    fn save_record(
        &self,
        kind: &str,
        file_name: &str,
        install_id: Option<&str>,
        revision: Option<u64>,
        payload: &[u8],
    ) -> Result<(), StorageError> {
        if payload.len() > MAX_STORED_RECORD_BYTES {
            return Err(StorageError::new(
                StorageErrorKind::TooLarge,
                "待保存的安全记录超过上限",
            ));
        }
        self.ensure_private_dirs()?;
        let entropy = record_entropy(kind, &self.hub_base, &self.owner_id, install_id, revision);
        let ciphertext = self.cipher.protect(payload, &entropy)?;
        let envelope = SecretEnvelope {
            version: STORAGE_RECORD_VERSION,
            kind: kind.to_string(),
            hub_base: self.hub_base.clone(),
            owner_id: self.owner_id.clone(),
            install_id: install_id.map(str::to_string),
            revision,
            ciphertext: base64url_encode(&ciphertext),
        };
        let bytes = serde_json::to_vec(&envelope)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "序列化安全存储封装失败"))?;
        if bytes.len() > MAX_ENVELOPE_BYTES {
            return Err(StorageError::new(
                StorageErrorKind::TooLarge,
                "加密后的安全存储记录超过上限",
            ));
        }
        let target = self.dir.join(file_name);
        let temp = self.dir.join(format!(
            ".{file_name}.{}.{}.tmp",
            std::process::id(),
            TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));

        let result = (|| -> Result<(), StorageError> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)
                .map_err(|error| io_error("创建临时密文文件失败", error))?;
            file.write_all(&bytes)
                .map_err(|error| io_error("写入临时密文文件失败", error))?;
            file.sync_all()
                .map_err(|error| io_error("同步临时密文文件失败", error))?;
            drop(file);
            // 替换前先校验临时密文可回读解密，并核对明文与原载荷语义一致。
            self.verify_file_payload(
                &temp,
                kind,
                install_id,
                revision,
                payload,
                StorageErrorKind::ReadbackMismatch,
            )?;
            atomic_replace_file(&temp, &target)?;
            // 替换后再次回读目标文件；失败保留现场并返回错误，绝不宣告保存成功。
            self.verify_file_payload(
                &target,
                kind,
                install_id,
                revision,
                payload,
                StorageErrorKind::ReadbackMismatch,
            )?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    fn verify_file_payload(
        &self,
        path: &Path,
        kind: &str,
        install_id: Option<&str>,
        revision: Option<u64>,
        expected_payload: &[u8],
        mismatch_kind: StorageErrorKind,
    ) -> Result<(), StorageError> {
        let raw = read_limited_file(path)
            .map_err(|error| StorageError::new(mismatch_kind, format!("回读失败：{}", error.detail)))?;
        let envelope: SecretEnvelope = serde_json::from_slice(&raw)
            .map_err(|_| StorageError::new(mismatch_kind, "回读封装解析失败"))?;
        if envelope.version != STORAGE_RECORD_VERSION
            || envelope.kind != kind
            || envelope.hub_base != self.hub_base
            || envelope.owner_id != self.owner_id
            || envelope.install_id.as_deref() != install_id
            || envelope.revision != revision
        {
            return Err(StorageError::new(
                mismatch_kind,
                "回读上下文与写入上下文不一致",
            ));
        }
        let ciphertext = base64url_decode(&envelope.ciphertext).map_err(|_| {
            StorageError::new(mismatch_kind, "回读密文编码无效")
        })?;
        let entropy = record_entropy(kind, &self.hub_base, &self.owner_id, install_id, revision);
        let plaintext = self.cipher.unprotect(&ciphertext, &entropy).map_err(|error| {
            StorageError::new(mismatch_kind, format!("回读解密失败：{}", error.detail))
        })?;
        let expected: serde_json::Value = serde_json::from_slice(expected_payload).map_err(|_| {
            StorageError::new(StorageErrorKind::Corrupt, "待保存载荷不是合法 JSON")
        })?;
        let actual: serde_json::Value = serde_json::from_slice(&plaintext).map_err(|_| {
            StorageError::new(mismatch_kind, "回读明文解析失败")
        })?;
        if actual != expected {
            return Err(StorageError::new(
                mismatch_kind,
                "回读明文与写入内容不一致",
            ));
        }
        Ok(())
    }

    /// 读取分区安装签名密钥；不存在返回 None。
    pub fn load_signing_key(&self) -> Result<Option<SigningKeyMaterial>, StorageError> {
        let Some((envelope, plaintext)) =
            self.load_record(SIGNING_KEY_RECORD_KIND, SIGNING_KEY_FILE)?
        else {
            return Ok(None);
        };
        if envelope.install_id.is_some() || envelope.revision.is_some() {
            return Err(StorageError::new(
                StorageErrorKind::ContextMismatch,
                "安装签名密钥记录上下文不符",
            ));
        }
        let key: SigningKeyMaterial = serde_json::from_slice(&plaintext)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "安装签名密钥记录损坏"))?;
        key.validate()?;
        Ok(Some(key))
    }

    /// 原子保存并回读校验分区安装签名密钥；失败时禁止继续配对。
    pub fn save_signing_key(&self, key: &SigningKeyMaterial) -> Result<(), StorageError> {
        key.validate()?;
        let payload = serde_json::to_vec(key)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "序列化安装签名密钥失败"))?;
        self.save_record(SIGNING_KEY_RECORD_KIND, SIGNING_KEY_FILE, None, None, &payload)
    }

    /// 读取未决配对申请；不存在返回 None。
    pub fn load_pending_pairing(&self) -> Result<Option<PendingPairingRecord>, StorageError> {
        let Some((envelope, plaintext)) =
            self.load_record(PENDING_PAIRING_RECORD_KIND, PENDING_PAIRING_FILE)?
        else {
            return Ok(None);
        };
        let pending: PendingPairingRecord = serde_json::from_slice(&plaintext).map_err(|_| {
            StorageError::new(StorageErrorKind::Corrupt, "未决配对申请记录损坏")
        })?;
        pending.validate()?;
        if envelope.install_id != pending.install_id || envelope.revision != pending.expected_revision {
            return Err(StorageError::new(
                StorageErrorKind::ContextMismatch,
                "未决配对申请记录上下文不符",
            ));
        }
        Ok(Some(pending))
    }

    /// 在发送任何配对请求前原子保存未决申请；失败即禁止发请求。
    pub fn save_pending_pairing(&self, pending: &PendingPairingRecord) -> Result<(), StorageError> {
        pending.validate()?;
        let payload = serde_json::to_vec(pending).map_err(|_| {
            StorageError::new(StorageErrorKind::Corrupt, "序列化未决配对申请失败")
        })?;
        self.save_record(
            PENDING_PAIRING_RECORD_KIND,
            PENDING_PAIRING_FILE,
            pending.install_id.as_deref(),
            pending.expected_revision,
            &payload,
        )
    }

    /// 清理未决配对申请文件（幂等；文件不存在不算错误）。
    pub fn clear_pending_pairing(&self) -> Result<(), StorageError> {
        let path = self.dir.join(PENDING_PAIRING_FILE);
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(io_error("清理未决配对申请失败", error)),
        }
    }

    /// 读取设备凭证记录；不存在返回 None；损坏/回读异常返回错误并阻止取票。
    pub fn load_credential(&self) -> Result<Option<CredentialRecord>, StorageError> {
        let Some((envelope, plaintext)) =
            self.load_record(CREDENTIAL_RECORD_KIND, CREDENTIAL_FILE)?
        else {
            return Ok(None);
        };
        let record: CredentialRecord = serde_json::from_slice(&plaintext)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "设备凭证记录损坏"))?;
        record.validate()?;
        if envelope.install_id.as_deref() != Some(record.install_id.as_str())
            || envelope.revision != Some(record.revision)
        {
            return Err(StorageError::new(
                StorageErrorKind::ContextMismatch,
                "设备凭证记录上下文不符",
            ));
        }
        Ok(Some(record))
    }

    /// 原子保存并回读校验设备凭证；新增、换发与撤销墓碑都走同一加密绑定路径。
    pub fn save_credential(&self, record: &CredentialRecord) -> Result<(), StorageError> {
        record.validate()?;
        let payload = serde_json::to_vec(record)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "序列化设备凭证失败"))?;
        self.save_record(
            CREDENTIAL_RECORD_KIND,
            CREDENTIAL_FILE,
            Some(record.install_id.as_str()),
            Some(record.revision),
            &payload,
        )
    }

    /// 写入撤销墓碑：立即清除本机明文凭证并保留阶段与安装号，后台重试不得自行恢复权限。
    pub fn mark_credential_revoked(
        &self,
        install_id: &str,
        revision: u64,
        data_epoch: &str,
        hostname: &str,
    ) -> Result<(), StorageError> {
        let record = CredentialRecord {
            install_id: install_id.to_string(),
            revision,
            data_epoch: data_epoch.to_string(),
            hostname: if hostname.trim().is_empty() {
                "desktop".to_string()
            } else {
                hostname.to_string()
            },
            credential: None,
            phase: "revoked".to_string(),
        };
        self.save_credential(&record)
    }

    /// 读取非秘密安装身份标记；不存在返回 None。
    pub fn load_identity_marker(&self) -> Result<Option<DeviceIdentityRecord>, StorageError> {
        let path = self.dir.join(IDENTITY_FILE);
        match fs::read(&path) {
            Ok(raw) => {
                if raw.len() > 4096 {
                    return Err(StorageError::new(
                        StorageErrorKind::TooLarge,
                        "安装身份标记文件过大",
                    ));
                }
                let record: DeviceIdentityRecord = serde_json::from_slice(&raw).map_err(|_| {
                    StorageError::new(StorageErrorKind::Corrupt, "安装身份标记损坏")
                })?;
                record.validate()?;
                Ok(Some(record))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(io_error("读取安装身份标记失败", error)),
        }
    }

    /// 原子保存非秘密安装身份标记（只含安装号、版本、数据代与主机名）。
    pub fn save_identity_marker(&self, record: &DeviceIdentityRecord) -> Result<(), StorageError> {
        record.validate()?;
        self.ensure_private_dirs()?;
        let payload = serde_json::to_vec(record).map_err(|_| {
            StorageError::new(StorageErrorKind::Corrupt, "序列化安装身份标记失败")
        })?;
        let target = self.dir.join(IDENTITY_FILE);
        let temp = self.dir.join(format!(
            ".{IDENTITY_FILE}.{}.{}.tmp",
            std::process::id(),
            TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let result = (|| -> Result<(), StorageError> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)
                .map_err(|error| io_error("创建安装身份临时文件失败", error))?;
            file.write_all(&payload)
                .map_err(|error| io_error("写入安装身份临时文件失败", error))?;
            file.sync_all()
                .map_err(|error| io_error("同步安装身份临时文件失败", error))?;
            drop(file);
            let readback = fs::read(&temp)
                .map_err(|error| io_error("回读安装身份临时文件失败", error))?;
            let parsed: DeviceIdentityRecord = serde_json::from_slice(&readback).map_err(|_| {
                StorageError::new(StorageErrorKind::ReadbackMismatch, "安装身份回读解析失败")
            })?;
            if parsed != *record {
                return Err(StorageError::new(
                    StorageErrorKind::ReadbackMismatch,
                    "安装身份回读内容不一致",
                ));
            }
            atomic_replace_file(&temp, &target)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    /// 清理非秘密安装身份标记（显式全新配对前）。
    pub fn clear_identity_marker(&self) -> Result<(), StorageError> {
        let path = self.dir.join(IDENTITY_FILE);
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(io_error("清理安装身份标记失败", error)),
        }
    }

    /// 读取本分区停工账本；不存在返回空账本。损坏或上下文不符一律报错，绝不静默丢失等待补证事实。
    pub fn load_stop_ledger(&self) -> Result<StopLedgerRecord, StorageError> {
        let Some((envelope, plaintext)) =
            self.load_record(STOP_LEDGER_RECORD_KIND, STOP_LEDGER_FILE)?
        else {
            return Ok(StopLedgerRecord::empty());
        };
        if envelope.install_id.is_some() || envelope.revision.is_some() {
            return Err(StorageError::new(
                StorageErrorKind::ContextMismatch,
                "停工账本记录上下文不符",
            ));
        }
        let record: StopLedgerRecord = serde_json::from_slice(&plaintext)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "停工账本记录损坏"))?;
        record.validate()?;
        Ok(record)
    }

    /// 原子保存并回读校验停工账本密文；写入失败时调用方不得宣告已停或提交补证。
    pub fn save_stop_ledger(&self, record: &StopLedgerRecord) -> Result<(), StorageError> {
        record.validate()?;
        let payload = serde_json::to_vec(record)
            .map_err(|_| StorageError::new(StorageErrorKind::Corrupt, "序列化停工账本失败"))?;
        self.save_record(STOP_LEDGER_RECORD_KIND, STOP_LEDGER_FILE, None, None, &payload)
    }

    /// 显式主人确认后的全新配对：清空本分区密钥、凭证与未决申请，绝不触碰其他分区。
    /// 停工账本（待补证记录）刻意保留：显式重配后仍需按原安装号核对历史停工事实。
    pub fn wipe_partition(&self) -> Result<(), StorageError> {
        for file_name in [
            SIGNING_KEY_FILE,
            PENDING_PAIRING_FILE,
            CREDENTIAL_FILE,
            IDENTITY_FILE,
        ] {
            let path = self.dir.join(file_name);
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(io_error("清理本分区配对材料失败", error)),
            }
        }
        Ok(())
    }
}

fn read_limited_file(path: &Path) -> Result<Vec<u8>, StorageError> {
    let file = File::open(path).map_err(|error| io_error("打开回读文件失败", error))?;
    let mut limited = file.take((MAX_ENVELOPE_BYTES + 1) as u64);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|error| io_error("回读安全存储记录失败", error))?;
    if bytes.len() > MAX_ENVELOPE_BYTES {
        return Err(StorageError::new(
            StorageErrorKind::TooLarge,
            "回读的安全存储记录文件过大",
        ));
    }
    Ok(bytes)
}

#[cfg(target_os = "windows")]
fn atomic_replace_file(temp: &Path, target: &Path) -> Result<(), StorageError> {
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let temp_wide: Vec<u16> = temp
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let target_wide: Vec<u16> = target
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // Windows 上目标文件被短暂读取（扫描器、备份、测试轮询）时会返回共享冲突/拒绝访问；
    // 与 Worker 账本写入同口径做有限次退避重试，仍失败才报错（绝不跳过回读校验）。
    let mut attempt = 0u32;
    loop {
        let result = unsafe {
            MoveFileExW(
                windows::core::PCWSTR(temp_wide.as_ptr()),
                windows::core::PCWSTR(target_wide.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        match result {
            Ok(()) => return Ok(()),
            Err(error) => {
                let win32 = (error.code().0 as u32) & 0xFFFF;
                let transient = matches!(win32, 5 | 32 | 33);
                if !transient || attempt >= 6 {
                    return Err(StorageError::new(
                        StorageErrorKind::Io,
                        format!("原子替换安全存储文件失败（Win32 {}）", error.code().0),
                    ));
                }
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(10 * u64::from(attempt)));
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn atomic_replace_file(temp: &Path, target: &Path) -> Result<(), StorageError> {
    fs::rename(temp, target).map_err(|error| io_error("原子替换安全存储文件失败", error))
}

/// 格式化当前时间为 UTC ISO-8601（毫秒精度，Z 结尾），用于状态 `lastConfirmedAt`。
pub fn format_unix_ms_utc_iso(ms: u128) -> String {
    let total_seconds = (ms / 1000) as i64;
    let millis = (ms % 1000) as u32;
    let days = total_seconds.div_euclid(86_400);
    let seconds_of_day = total_seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    )
}

/// 把 Unix 纪元天数转换成公历年月日（Howard Hinnant civil_from_days 算法）。
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month as u32, day as u32)
}

impl WorkerStorage {
    /// 当前 UTC 毫秒时间戳；独立函数便于测试注入固定时刻。
    pub fn now_unix_ms() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_time_is_utc_iso8601() {
        assert_eq!(format_unix_ms_utc_iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_unix_ms_utc_iso(1_782_380_000_123),
            "2026-06-25T09:33:20.123Z"
        );
    }
}
