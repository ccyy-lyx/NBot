//! 桌面端安装/更新/卸载维护（事项 74 · M3/S14）
//! 职责：
//! 1. 按 `02` §6.3 与 DR-07 提供同用户维护锁（安装器与桌面壳共用排他句柄）；
//! 2. 预停请求/回执协议：旧壳停派、回收托管 Job，回执须记录托管子孙归零与退出请求，安装器再核对旧壳退出；
//! 3. 版本切换记录与完整新旧资源集：更新前备份旧安装并逐文件摘要，替换失败或中断时恢复完整旧版后解除锁；
//! 4. 更新保留桌面 DPAPI 密文与安装号；显式卸载仅清理本产品当前用户专属目录，不触碰独立 CLI 目录。
//! 红线：不按进程名结束任何进程；维护记录与非秘密回执不含凭证、私钥或 token。
//! 本模块的 CLI 入口由 `main.rs` 在进入 Tauri 前调用（`--nbot-maintenance <子命令>`），沿用同一口径。

use crate::worker_session::now_unix_ms;
use crate::worker_storage::{apply_private_acl, is_canonical_uuid};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const PRODUCT_DIR_NAME: &str = "com.nbot.desktop";
pub const MAINTENANCE_DIR_NAME: &str = "maintenance";
pub const MAINTENANCE_LOCK_FILE: &str = "maintenance.lock";
pub const SWITCH_STATE_FILE: &str = "switch-state.ini";
pub const SWITCH_HISTORY_FILE: &str = "switch-history.log";
pub const PRESTOP_REQUEST_FILE: &str = "prestop-request.ini";
pub const PRESTOP_RECEIPT_FILE: &str = "prestop-receipt.ini";
pub const CAPABILITY_MARKER_FILE: &str = "maintenance-capability";
pub const SHELL_RUNTIME_PID_FILE: &str = "shell-runtime.pid";
pub const RESOURCE_SET_SCHEMA_VERSION: u32 = 1;

/// 显式卸载前的固定提示：明确尚未补交的停工记录会丢失、离线可卸载、独立 CLI 不受影响、远端旧登记须另机停用。
pub const UNINSTALL_PROMPT_TEXT: &str = "卸载将清除本机 NBot 桌面凭证、设备身份与尚未补交的停工记录（这些记录会丢失）。\n\n离线也可以卸载；独立命令行 CLI 的配置和目录不受影响。\n卸载后中枢上的旧设备登记可由主人在其他设备上单独停用。\n\n是否继续卸载？";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaintenanceErrorKind {
    LockBusy,
    Io,
    InvalidState,
    UnsafePath,
    TreeNotStopped,
    ReceiptMissing,
    ReceiptMismatch,
    SnapshotMismatch,
    VerificationFailed,
    RollbackFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaintenanceError {
    pub kind: MaintenanceErrorKind,
    pub detail: String,
}

impl MaintenanceError {
    fn new(kind: MaintenanceErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for MaintenanceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "桌面维护失败（{:?}）：{}", self.kind, self.detail)
    }
}

impl std::error::Error for MaintenanceError {}

fn io_err(context: &str, error: std::io::Error) -> MaintenanceError {
    MaintenanceError::new(
        MaintenanceErrorKind::Io,
        format!("{context}（OS 错误码 {}）", error.raw_os_error().unwrap_or(0)),
    )
}

/// 桌面产品在当前用户下的数据根目录（仅本产品专属）。
pub fn product_root(local_app_data_root: &Path) -> PathBuf {
    local_app_data_root.join(PRODUCT_DIR_NAME)
}

/// 维护目录：`<LOCALAPPDATA>/com.nbot.desktop/maintenance`。
pub fn maintenance_root(local_app_data_root: &Path) -> PathBuf {
    product_root(local_app_data_root).join(MAINTENANCE_DIR_NAME)
}

/// 桌面安全存储根：`<LOCALAPPDATA>/com.nbot.desktop/worker`。
pub fn desktop_storage_root(local_app_data_root: &Path) -> PathBuf {
    product_root(local_app_data_root).join("worker")
}

/// 默认当前用户 `LOCALAPPDATA`。
pub fn default_local_app_data() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .unwrap_or_default()
                .join("AppData")
                .join("Local")
        })
}

fn ensure_private_dir(path: &Path) -> Result<(), MaintenanceError> {
    reject_unsafe_existing_dir(path)?;
    fs::create_dir_all(path).map_err(|error| io_err("创建桌面维护目录失败", error))?;
    reject_unsafe_existing_dir(path)?;
    apply_private_acl(path).map_err(|error| {
        MaintenanceError::new(
            MaintenanceErrorKind::Io,
            format!("设置桌面维护目录 ACL 失败：{:?}", error.kind),
        )
    })?;
    verify_private_acl(path)
}

/// 已有路径若为链接/重解析点或非目录，直接拒绝，避免沿链接创建或遍历维护目录。
fn reject_unsafe_existing_dir(path: &Path) -> Result<(), MaintenanceError> {
    if is_reparse_point(path)? {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护目录为链接或重解析点",
        ));
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_dir() => Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护路径不是目录",
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_err("读取维护目录属性失败", error)),
    }
}

#[cfg(target_os = "windows")]
fn is_reparse_point(path: &Path) -> Result<bool, MaintenanceError> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_REPARSE_POINT, INVALID_FILE_ATTRIBUTES,
    };
    let wide: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let attributes = unsafe { GetFileAttributesW(PCWSTR(wide.as_ptr())) };
    if attributes == INVALID_FILE_ATTRIBUTES {
        return Ok(false);
    }
    Ok(attributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0)
}

#[cfg(not(target_os = "windows"))]
fn is_reparse_point(path: &Path) -> Result<bool, MaintenanceError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(meta.file_type().is_symlink()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io_err("读取路径属性失败", error)),
    }
}

/// 私有 ACL 回读校验：保护 DACL、仅授予当前用户（或 Windows 内置别名 LA/DA），且不向 Everyone/Users/Authenticated Users 授权。
#[cfg(target_os = "windows")]
fn verify_private_acl(path: &Path) -> Result<(), MaintenanceError> {
    let sid = crate::worker_storage::current_user_sid_string().map_err(|error| {
        MaintenanceError::new(
            MaintenanceErrorKind::Io,
            format!("读取当前用户 SID 失败：{:?}", error.kind),
        )
    })?;
    let sddl = crate::worker_storage::read_dacl_sddl(path).map_err(|error| {
        MaintenanceError::new(
            MaintenanceErrorKind::Io,
            format!("读取维护目录 ACL 失败：{:?}", error.kind),
        )
    })?;
    let grants_current_user = sddl.contains(&sid)
        || (sid.ends_with("-500") && sddl.contains(";;;LA)"))
        || (sid.ends_with("-512") && sddl.contains(";;;DA)"));
    if !sddl.contains("D:P")
        || !grants_current_user
        || sddl.contains(";;;WD)")
        || sddl.contains(";;;BU)")
        || sddl.contains(";;;AU)")
    {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护目录私有 ACL 校验失败",
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn verify_private_acl(_path: &Path) -> Result<(), MaintenanceError> {
    Ok(())
}

/// 创建并校验产品根与维护目录（非重解析点、仅当前用户私有 ACL），供安装器与桌面壳启动共用。
pub fn prepare_private_root(
    product_root: &Path,
    maintenance_root: &Path,
) -> Result<(), MaintenanceError> {
    if maintenance_root != product_root.join(MAINTENANCE_DIR_NAME) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护目录必须位于产品根下",
        ));
    }
    ensure_private_dir(product_root)?;
    ensure_private_dir(maintenance_root)?;
    Ok(())
}

fn reject_install_dir_reparse(install_dir: &Path) -> Result<(), MaintenanceError> {
    if is_reparse_point(install_dir)? {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "安装目录为链接或重解析点",
        ));
    }
    Ok(())
}

fn reject_reparse_chain(root: &Path, relative: &str) -> Result<(), MaintenanceError> {
    if is_reparse_point(root)? {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护目录为链接或重解析点",
        ));
    }
    let mut current = root.to_path_buf();
    for segment in relative.split('/') {
        current.push(segment);
        if is_reparse_point(&current)? {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::UnsafePath,
                "维护记录路径包含链接或重解析点",
            ));
        }
    }
    Ok(())
}

fn sanitize_relative(value: &str) -> Result<&str, MaintenanceError> {
    if value.is_empty()
        || value.contains('\\')
        || value.contains(':')
        || value.starts_with('/')
        || value.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        || value.chars().any(|ch| ch.is_control())
    {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护记录包含不安全的相对路径",
        ));
    }
    Ok(value)
}

fn resolve_under(root: &Path, relative: &str) -> Result<PathBuf, MaintenanceError> {
    // NSIS 钩子以反斜杠写入相对路径，统一规范为安全可校验的相对段。
    let normalized = relative.replace('\\', "/");
    if normalized.starts_with('/') || normalized.starts_with("\\") {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "维护记录包含不安全的相对路径",
        ));
    }
    let safe = sanitize_relative(&normalized)?;
    reject_reparse_chain(root, safe)?;
    let mut path = root.to_path_buf();
    for segment in safe.split('/') {
        path.push(segment);
    }
    Ok(path)
}

// ---------------------------------------------------------------------------
// 同用户维护锁：与 NSIS 钩子共用 CreateFileW(share=0) 句柄，进程退出由内核释放。
// ---------------------------------------------------------------------------

pub struct MaintenanceLock {
    root: PathBuf,
    path: PathBuf,
    #[cfg(target_os = "windows")]
    handle: windows::Win32::Foundation::HANDLE,
    #[cfg(not(target_os = "windows"))]
    _file: File,
}

impl MaintenanceLock {
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl fmt::Debug for MaintenanceLock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MaintenanceLock")
            .field("path", &self.path)
            .finish()
    }
}

#[cfg(target_os = "windows")]
impl Drop for MaintenanceLock {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

/// 获取当前用户排他维护锁；已被安装器/另一维护进程持有时返回 `LockBusy`。
pub fn acquire_maintenance_lock(
    maintenance_root: &Path,
) -> Result<MaintenanceLock, MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    let path = maintenance_root.join(MAINTENANCE_LOCK_FILE);
    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_MODE, OPEN_ALWAYS,
        };
        let wide: Vec<u16> = path
            .as_os_str()
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                0xC000_0000, // GENERIC_READ | GENERIC_WRITE
                FILE_SHARE_MODE(0),
                None,
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };
        match handle {
            Ok(handle) => Ok(MaintenanceLock {
                root: maintenance_root.to_path_buf(),
                path,
                handle,
            }),
            Err(error) => {
                let code = (error.code().0 as u32) & 0xFFFF;
                if matches!(code, 5 | 32 | 33) {
                    Err(MaintenanceError::new(
                        MaintenanceErrorKind::LockBusy,
                        "已有 NBot 安装或维护操作正在进行",
                    ))
                } else {
                    Err(MaintenanceError::new(
                        MaintenanceErrorKind::Io,
                        format!("获取同用户维护锁失败（Win32 {code}）"),
                    ))
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::PermissionDenied {
                    MaintenanceError::new(
                        MaintenanceErrorKind::LockBusy,
                        "已有 NBot 安装或维护操作正在进行",
                    )
                } else {
                    io_err("获取同用户维护锁失败", error)
                }
            })?;
        Ok(MaintenanceLock {
            root: maintenance_root.to_path_buf(),
            path,
            _file: file,
        })
    }
}

/// 当前是否已有其他进程持有同用户维护锁（用于旧壳预停看护判断请求是否仍有效）。
pub fn maintenance_lock_held(maintenance_root: &Path) -> bool {
    let path = maintenance_root.join(MAINTENANCE_LOCK_FILE);
    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_MODE, OPEN_EXISTING,
        };
        let wide: Vec<u16> = path
            .as_os_str()
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let result = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                0xC000_0000,
                FILE_SHARE_MODE(0),
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };
        match result {
            Ok(handle) => {
                unsafe {
                    let _ = windows::Win32::Foundation::CloseHandle(handle);
                }
                false
            }
            Err(error) => {
                let code = (error.code().0 as u32) & 0xFFFF;
                matches!(code, 5 | 32 | 33)
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        false
    }
}

/// 桌面壳启动门禁阻断原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellStartupBlockKind {
    MaintenanceInProgress,
    IncompleteSwitch,
    CorruptSwitchState,
    UnsafeLayout,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellStartupBlock {
    pub kind: ShellStartupBlockKind,
    pub detail: String,
}

impl ShellStartupBlock {
    fn new(kind: ShellStartupBlockKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }

    /// 面向普通用户的通俗提示：不包含路径、记录内容或内部错误码。
    pub fn user_message(&self) -> String {
        match self.kind {
            ShellStartupBlockKind::MaintenanceInProgress => {
                "NBot 正在安装或恢复，请等待完成后再打开 NBot。".to_string()
            }
            ShellStartupBlockKind::IncompleteSwitch => {
                "检测到上次 NBot 安装或恢复尚未完成，请先重新运行 NBot 安装程序完成恢复，再打开 NBot。".to_string()
            }
            ShellStartupBlockKind::CorruptSwitchState => {
                "检测到损坏的 NBot 安装维护记录，已停止启动并保留现场；请重新运行 NBot 安装程序修复后再打开 NBot。".to_string()
            }
            ShellStartupBlockKind::UnsafeLayout => {
                "NBot 维护目录路径不安全或私有权限校验失败，已停止启动；请重新运行 NBot 安装程序修复。".to_string()
            }
        }
    }
}

/// 启动门禁通过后返回的持锁守卫：调用方在 PID 登记完成后释放，运行期不长期占用维护锁。
#[derive(Debug)]
pub struct ShellStartupGuard {
    _lock: MaintenanceLock,
}

/// 普通桌面壳启动门禁：
/// 1. 先创建/校验产品根与维护目录（非重解析点、私有 ACL）；
/// 2. 参与同用户维护锁：安装/恢复进行中则阻断；
/// 3. 读取切换记录：prepared/replacing 或损坏/未识别状态阻断，终态或无记录放行；
/// 4. 持锁清理陈旧预停文件并登记当前壳 PID。
pub fn prepare_shell_startup(
    local_app_data_root: &Path,
) -> Result<ShellStartupGuard, ShellStartupBlock> {
    let product = product_root(local_app_data_root);
    let maint = maintenance_root(local_app_data_root);
    prepare_private_root(&product, &maint)
        .map_err(|error| ShellStartupBlock::new(ShellStartupBlockKind::UnsafeLayout, error.detail))?;
    let lock = match acquire_maintenance_lock(&maint) {
        Ok(lock) => lock,
        Err(error) if error.kind == MaintenanceErrorKind::LockBusy => {
            return Err(ShellStartupBlock::new(
                ShellStartupBlockKind::MaintenanceInProgress,
                error.detail,
            ));
        }
        Err(error) => {
            return Err(ShellStartupBlock::new(
                ShellStartupBlockKind::UnsafeLayout,
                error.detail,
            ));
        }
    };
    match read_switch_record(&maint) {
        Ok(None) => {}
        Ok(Some(record)) => match record.state {
            SwitchState::Prepared | SwitchState::Replacing => {
                return Err(ShellStartupBlock::new(
                    ShellStartupBlockKind::IncompleteSwitch,
                    format!("未完成的版本切换状态：{}", record.state.as_str()),
                ));
            }
            SwitchState::Committed | SwitchState::RolledBack => {}
        },
        Err(error) => {
            return Err(ShellStartupBlock::new(
                ShellStartupBlockKind::CorruptSwitchState,
                error.detail,
            ));
        }
    }
    clear_prestop_files(&maint);
    write_shell_runtime_pid(&maint)
        .map_err(|error| ShellStartupBlock::new(ShellStartupBlockKind::UnsafeLayout, error.detail))?;
    Ok(ShellStartupGuard { _lock: lock })
}

fn ensure_lock_matches(lock: &MaintenanceLock, maintenance_root: &Path) -> Result<(), MaintenanceError> {
    if lock.root() != maintenance_root {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "维护锁与目标维护目录不一致",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 原子文件/目录辅助
// ---------------------------------------------------------------------------

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), MaintenanceError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| io_err("创建维护文件目录失败", error))?;
    }
    let temp = path.with_file_name(format!(
        ".{}.{}.{}.tmp",
        path.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "maintenance".to_string()),
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| -> Result<(), MaintenanceError> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|error| io_err("创建维护临时文件失败", error))?;
        file.write_all(bytes)
            .map_err(|error| io_err("写入维护临时文件失败", error))?;
        file.sync_all()
            .map_err(|error| io_err("同步维护临时文件失败", error))?;
        drop(file);
        let readback = fs::read(&temp).map_err(|error| io_err("回读维护临时文件失败", error))?;
        if readback != bytes {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::SnapshotMismatch,
                "维护文件回读不一致",
            ));
        }
        #[cfg(target_os = "windows")]
        {
            use windows::core::PCWSTR;
            use windows::Win32::Storage::FileSystem::{
                MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
            };
            let temp_wide: Vec<u16> = temp
                .as_os_str()
                .to_string_lossy()
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let target_wide: Vec<u16> = path
                .as_os_str()
                .to_string_lossy()
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            unsafe {
                MoveFileExW(
                    PCWSTR(temp_wide.as_ptr()),
                    PCWSTR(target_wide.as_ptr()),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            }
            .map_err(|error| {
                MaintenanceError::new(
                    MaintenanceErrorKind::Io,
                    format!("原子替换维护文件失败（Win32 {}）", error.code().0),
                )
            })?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            fs::rename(&temp, path).map_err(|error| io_err("原子替换维护文件失败", error))?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn copy_tree(source: &Path, target: &Path) -> Result<(), MaintenanceError> {
    if !source.is_dir() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::Io,
            "待复制的目录不存在",
        ));
    }
    fs::create_dir_all(target).map_err(|error| io_err("创建目录副本失败", error))?;
    let mut entries: Vec<_> = fs::read_dir(source)
        .map_err(|error| io_err("读取目录条目失败", error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| io_err("读取目录条目失败", error))?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if is_reparse_point(&entry.path())? {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::UnsafePath,
                "目录包含不支持的符号链接或重解析点",
            ));
        }
        let file_type = entry
            .file_type()
            .map_err(|error| io_err("读取目录条目类型失败", error))?;
        let destination = target.join(entry.file_name());
        if file_type.is_dir() {
            copy_tree(&entry.path(), &destination)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &destination)
                .map_err(|error| io_err("复制维护资源文件失败", error))?;
        } else {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::UnsafePath,
                "安装目录包含不支持的符号链接或特殊文件",
            ));
        }
    }
    Ok(())
}

fn remove_dir_contents(dir: &Path) -> Result<(), MaintenanceError> {
    if !dir.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(dir)
        .map_err(|error| io_err("读取待清理目录失败", error))?
    {
        let entry = entry.map_err(|error| io_err("读取待清理目录条目失败", error))?;
        let path = entry.path();
        if is_reparse_point(&path)? {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::UnsafePath,
                "待清理目录包含不支持的符号链接或重解析点",
            ));
        }
        let file_type = entry
            .file_type()
            .map_err(|error| io_err("读取待清理条目类型失败", error))?;
        if file_type.is_dir() {
            fs::remove_dir_all(&path).map_err(|error| io_err("清理旧目录失败", error))?;
        } else {
            // 清掉只读属性后再删除，避免旧版本只读资源导致恢复失败。
            let metadata = fs::metadata(&path).map_err(|error| io_err("读取待清理文件属性失败", error))?;
            let mut permissions = metadata.permissions();
            if permissions.readonly() {
                #[allow(clippy::permissions_set_readonly_false)]
                permissions.set_readonly(false);
                let _ = fs::set_permissions(&path, permissions);
            }
            fs::remove_file(&path).map_err(|error| io_err("清理旧文件失败", error))?;
        }
    }
    Ok(())
}

fn sync_tree_from_backup(backup: &Path, target: &Path) -> Result<(), MaintenanceError> {
    if !backup.is_dir() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::RollbackFailed,
            "旧版本完整备份目录缺失",
        ));
    }
    fs::create_dir_all(target).map_err(|error| io_err("重建安装目录失败", error))?;
    remove_dir_contents(target)?;
    copy_tree(backup, target)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 资源集与摘要
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceSet {
    pub schema_version: u32,
    pub version: String,
    pub files: Vec<ResourceFile>,
    pub total_bytes: u64,
}

fn hash_file(path: &Path) -> Result<String, MaintenanceError> {
    let mut file = File::open(path).map_err(|error| io_err("打开资源文件计算摘要失败", error))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| io_err("读取资源文件计算摘要失败", error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(out)
}

fn collect_files(root: &Path, relative: &str, files: &mut Vec<ResourceFile>) -> Result<(), MaintenanceError> {
    let dir = if relative.is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .map_err(|error| io_err("读取安装目录条目失败", error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| io_err("读取安装目录条目失败", error))?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if is_reparse_point(&entry.path())? {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::UnsafePath,
                "安装目录包含不支持的符号链接或重解析点",
            ));
        }
        let file_type = entry
            .file_type()
            .map_err(|error| io_err("读取安装条目类型失败", error))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_rel = if relative.is_empty() {
            name
        } else {
            format!("{relative}/{name}")
        };
        if file_type.is_dir() {
            collect_files(root, &child_rel, files)?;
        } else if file_type.is_file() {
            let metadata = entry
                .metadata()
                .map_err(|error| io_err("读取安装文件属性失败", error))?;
            let sha256 = hash_file(&entry.path())?;
            files.push(ResourceFile {
                path: sanitize_relative(&child_rel)?.to_string(),
                size: metadata.len(),
                sha256,
            });
        } else {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::UnsafePath,
                "安装目录包含不支持的符号链接或特殊文件",
            ));
        }
    }
    Ok(())
}

/// 构建完整资源集（相对路径、大小、逐文件 SHA-256），用于切换记录与失败恢复核对。
pub fn build_resource_set(root: &Path, version: &str) -> Result<ResourceSet, MaintenanceError> {
    if !root.is_dir() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::Io,
            "资源目录不存在",
        ));
    }
    let mut files = Vec::new();
    collect_files(root, "", &mut files)?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let total_bytes = files.iter().map(|file| file.size).sum();
    Ok(ResourceSet {
        schema_version: RESOURCE_SET_SCHEMA_VERSION,
        version: version.to_string(),
        files,
        total_bytes,
    })
}

pub fn write_resource_set(path: &Path, set: &ResourceSet) -> Result<(), MaintenanceError> {
    let bytes = serde_json::to_vec_pretty(set)
        .map_err(|_| MaintenanceError::new(MaintenanceErrorKind::InvalidState, "序列化资源集失败"))?;
    atomic_write(path, &bytes)
}

pub fn read_resource_set(path: &Path) -> Result<ResourceSet, MaintenanceError> {
    let bytes = fs::read(path).map_err(|error| io_err("读取资源集失败", error))?;
    let set: ResourceSet = serde_json::from_slice(&bytes)
        .map_err(|_| MaintenanceError::new(MaintenanceErrorKind::InvalidState, "资源集 JSON 损坏"))?;
    if set.schema_version != RESOURCE_SET_SCHEMA_VERSION {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "资源集版本不受支持",
        ));
    }
    Ok(set)
}

/// 核对目录与持久化资源集完全一致（缺失、多出、改大小或改摘要都失败）。
pub fn verify_resource_set(root: &Path, expected: &ResourceSet) -> Result<(), MaintenanceError> {
    let actual = build_resource_set(root, &expected.version)?;
    if actual.total_bytes != expected.total_bytes || actual.files.len() != expected.files.len() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::SnapshotMismatch,
            format!(
                "资源集规模不一致：期望 {} 个文件/{} 字节，实际 {} 个/{} 字节",
                expected.files.len(),
                expected.total_bytes,
                actual.files.len(),
                actual.total_bytes
            ),
        ));
    }
    for (want, got) in expected.files.iter().zip(actual.files.iter()) {
        if want != got {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::SnapshotMismatch,
                format!("资源文件不一致：{}", want.path),
            ));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 预停请求/回执
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaintenanceMode {
    Fresh,
    Update,
    Uninstall,
}

impl MaintenanceMode {
    pub fn as_str(self) -> &'static str {
        match self {
            MaintenanceMode::Fresh => "fresh",
            MaintenanceMode::Update => "update",
            MaintenanceMode::Uninstall => "uninstall",
        }
    }

    fn parse(value: &str) -> Result<Self, MaintenanceError> {
        match value {
            "fresh" => Ok(MaintenanceMode::Fresh),
            "update" => Ok(MaintenanceMode::Update),
            "uninstall" => Ok(MaintenanceMode::Uninstall),
            _ => Err(MaintenanceError::new(
                MaintenanceErrorKind::InvalidState,
                "维护模式无效",
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreStopRequest {
    pub maintenance_id: String,
    pub mode: MaintenanceMode,
    pub requested_at_ms: u128,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreStopReceipt {
    pub maintenance_id: String,
    pub mode: MaintenanceMode,
    pub shell_pid: u32,
    pub hosted_processes: u32,
    pub job_reaped: bool,
    pub exit_dispatched: bool,
    pub manual_confirmation: bool,
    pub completed_at_ms: u128,
}

fn kv_write(pairs: &[(&str, String)]) -> Vec<u8> {
    let mut text = String::new();
    for (key, value) in pairs {
        text.push_str(key);
        text.push('=');
        text.push_str(value);
        text.push('\n');
    }
    text.into_bytes()
}

fn kv_read(bytes: &[u8]) -> Result<BTreeMap<String, String>, MaintenanceError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| MaintenanceError::new(MaintenanceErrorKind::InvalidState, "维护记录不是 UTF-8"))?;
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::InvalidState,
                "维护记录行格式无效",
            ));
        };
        map.insert(key.to_string(), value.to_string());
    }
    Ok(map)
}

fn kv_required(map: &BTreeMap<String, String>, key: &str) -> Result<String, MaintenanceError> {
    map.get(key)
        .cloned()
        .ok_or_else(|| MaintenanceError::new(MaintenanceErrorKind::InvalidState, format!("维护记录缺少字段 {key}")))
}

fn kv_bool(map: &BTreeMap<String, String>, key: &str) -> Result<bool, MaintenanceError> {
    match kv_required(map, key)?.as_str() {
        "1" | "true" => Ok(true),
        "0" | "false" => Ok(false),
        _ => Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            format!("维护记录布尔字段无效：{key}"),
        )),
    }
}

fn kv_u128(map: &BTreeMap<String, String>, key: &str) -> Result<u128, MaintenanceError> {
    kv_required(map, key)?
        .parse::<u128>()
        .map_err(|_| MaintenanceError::new(MaintenanceErrorKind::InvalidState, format!("维护记录数字字段无效：{key}")))
}

fn kv_u32(map: &BTreeMap<String, String>, key: &str) -> Result<u32, MaintenanceError> {
    kv_required(map, key)?
        .parse::<u32>()
        .map_err(|_| MaintenanceError::new(MaintenanceErrorKind::InvalidState, format!("维护记录数字字段无效：{key}")))
}

/// 托盘壳启动时清理上次残留的预停请求/回执，避免陈旧请求误触发停机。
pub fn clear_prestop_files(maintenance_root: &Path) {
    let _ = fs::remove_file(maintenance_root.join(PRESTOP_REQUEST_FILE));
    let _ = fs::remove_file(maintenance_root.join(PRESTOP_RECEIPT_FILE));
}

/// 托盘壳记录当前 PID，供安装器判断旧壳是否在运行（不按进程名猜测）。
pub fn write_shell_runtime_pid(maintenance_root: &Path) -> Result<(), MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    atomic_write(
        &maintenance_root.join(SHELL_RUNTIME_PID_FILE),
        format!("{}", std::process::id()).as_bytes(),
    )
}

pub fn clear_shell_runtime_pid(maintenance_root: &Path) {
    let _ = fs::remove_file(maintenance_root.join(SHELL_RUNTIME_PID_FILE));
}

pub fn write_prestop_request(    maintenance_root: &Path,
    request: &PreStopRequest,
) -> Result<(), MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    if !is_canonical_uuid(&request.maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "维护标识格式无效",
        ));
    }
    let bytes = kv_write(&[
        ("maintenanceId", request.maintenance_id.clone()),
        ("mode", request.mode.as_str().to_string()),
        ("requestedAtMs", request.requested_at_ms.to_string()),
    ]);
    atomic_write(&maintenance_root.join(PRESTOP_REQUEST_FILE), &bytes)
}

pub fn read_prestop_request(maintenance_root: &Path) -> Result<Option<PreStopRequest>, MaintenanceError> {
    let path = maintenance_root.join(PRESTOP_REQUEST_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_err("读取预停请求失败", error)),
    };
    let map = kv_read(&bytes)?;
    let request = PreStopRequest {
        maintenance_id: kv_required(&map, "maintenanceId")?,
        mode: MaintenanceMode::parse(&kv_required(&map, "mode")?)?,
        requested_at_ms: map
            .get("requestedAtMs")
            .and_then(|value| value.parse::<u128>().ok())
            .unwrap_or_else(now_unix_ms),
    };
    if !is_canonical_uuid(&request.maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "预停请求标识无效",
        ));
    }
    Ok(Some(request))
}

pub fn write_prestop_receipt(
    maintenance_root: &Path,
    receipt: &PreStopReceipt,
) -> Result<(), MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    if !is_canonical_uuid(&receipt.maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "回执维护标识无效",
        ));
    }
    let bytes = kv_write(&[
        ("maintenanceId", receipt.maintenance_id.clone()),
        ("mode", receipt.mode.as_str().to_string()),
        ("shellPid", format!("{:010}", receipt.shell_pid)),
        ("hostedProcesses", receipt.hosted_processes.to_string()),
        ("jobReaped", if receipt.job_reaped { "1" } else { "0" }.to_string()),
        ("exitDispatched", if receipt.exit_dispatched { "1" } else { "0" }.to_string()),
        ("manualConfirmation", if receipt.manual_confirmation { "1" } else { "0" }.to_string()),
        ("completedAtMs", receipt.completed_at_ms.to_string()),
    ]);
    atomic_write(&maintenance_root.join(PRESTOP_RECEIPT_FILE), &bytes)
}

pub fn read_prestop_receipt(maintenance_root: &Path) -> Result<Option<PreStopReceipt>, MaintenanceError> {
    let path = maintenance_root.join(PRESTOP_RECEIPT_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_err("读取预停回执失败", error)),
    };
    let map = kv_read(&bytes)?;
    let receipt = PreStopReceipt {
        maintenance_id: kv_required(&map, "maintenanceId")?,
        mode: MaintenanceMode::parse(&kv_required(&map, "mode")?)?,
        shell_pid: kv_u32(&map, "shellPid")?,
        hosted_processes: kv_u32(&map, "hostedProcesses")?,
        job_reaped: kv_bool(&map, "jobReaped")?,
        exit_dispatched: kv_bool(&map, "exitDispatched")?,
        manual_confirmation: kv_bool(&map, "manualConfirmation")?,
        completed_at_ms: map
            .get("completedAtMs")
            .and_then(|value| value.parse::<u128>().ok())
            .unwrap_or(0),
    };
    if !is_canonical_uuid(&receipt.maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "回执维护标识无效",
        ));
    }
    Ok(Some(receipt))
}

/// 读取当前进程是否仍存活；用于安装器/测试核对回执中的旧壳 PID 已退出。
#[cfg(target_os = "windows")]
pub fn is_process_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let mut code: u32 = 0;
                let ok = GetExitCodeProcess(handle, &mut code).is_ok();
                let _ = CloseHandle(handle);
                ok && code == 259
            }
            Err(_) => false,
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn is_process_alive(pid: u32) -> bool {
    pid == 0
}

/// 预停回执校验：宿主 Job 子孙必须归零、旧壳退出已派发且实际不再存活；
/// 旧版缺回执时的“主人确认已退出”路径仅在明确允许时接受（`manual_confirmation`）。
pub fn validate_prestop_receipt(
    receipt: &PreStopReceipt,
    expected_id: &str,
    expected_mode: MaintenanceMode,
    old_shell_alive: bool,
    allow_manual_confirmation: bool,
) -> Result<(), MaintenanceError> {
    if receipt.maintenance_id != expected_id || receipt.mode != expected_mode {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::ReceiptMismatch,
            "预停回执与本次维护请求不一致",
        ));
    }
    if receipt.hosted_processes != 0 || !receipt.job_reaped {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::TreeNotStopped,
            "旧壳托管 Job 子孙进程尚未归零，禁止替换文件",
        ));
    }
    if !receipt.exit_dispatched {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::TreeNotStopped,
            "旧壳尚未确认退出，禁止替换文件",
        ));
    }
    if receipt.manual_confirmation && !allow_manual_confirmation {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::ReceiptMismatch,
            "当前安装版本可返回可靠停机回执，不接受人工跳过回执",
        ));
    }
    if receipt.shell_pid != 0 && (old_shell_alive || is_process_alive(receipt.shell_pid)) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::TreeNotStopped,
            "旧壳进程仍然存活，禁止替换文件",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 版本切换记录
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchState {
    Prepared,
    Replacing,
    Committed,
    RolledBack,
}

impl SwitchState {
    pub fn as_str(self) -> &'static str {
        match self {
            SwitchState::Prepared => "prepared",
            SwitchState::Replacing => "replacing",
            SwitchState::Committed => "committed",
            SwitchState::RolledBack => "rolledBack",
        }
    }

    fn parse(value: &str) -> Result<Self, MaintenanceError> {
        match value {
            "prepared" => Ok(SwitchState::Prepared),
            "replacing" => Ok(SwitchState::Replacing),
            "committed" => Ok(SwitchState::Committed),
            "rolledBack" => Ok(SwitchState::RolledBack),
            _ => Err(MaintenanceError::new(
                MaintenanceErrorKind::InvalidState,
                "版本切换状态无效",
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitchRecord {
    pub maintenance_id: String,
    pub mode: MaintenanceMode,
    pub state: SwitchState,
    pub old_version: Option<String>,
    pub new_version: String,
    pub backup_dir: Option<String>,
    pub old_resources_file: Option<String>,
    pub new_resources_file: Option<String>,
    pub snapshot_mode: String,
    /// 本次事务绑定的规范安装绝对路径：在改动目标文件前写入（prepared），
    /// 中断恢复、校验、提交与回滚只允许作用于该目录，绝不把快照镜像到其它目录。
    pub target_dir: Option<String>,
    /// 首次安装前目标目录是否已存在（用于失败回滚时决定是否移除本次创建的空目录）。
    pub fresh_dir_existed: Option<bool>,
    pub old_file_count: Option<u64>,
    pub old_total_bytes: Option<u64>,
    pub started_at_ms: u128,
    pub completed_at_ms: Option<u128>,
}

fn option_string(value: &str) -> Option<String> {
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// 校验切换记录绑定的安装目录字符串必须已规范化：接受盘符绝对路径（Windows，反斜杠分隔，
/// 无 `.`/`..`/空段/尾斜杠/引号/通配符）或 POSIX 绝对路径；拒绝相对路径、UNC/设备路径与非法字符。
fn validate_canonical_target_dir(value: &str) -> Result<(), MaintenanceError> {
    let invalid = |detail: &str| {
        MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            format!("版本切换记录的安装目录绑定无效：{detail}"),
        )
    };
    if value.is_empty() || value.len() > 1024 {
        return Err(invalid("为空或过长"));
    }
    if value
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '"' | '*' | '?' | '<' | '>' | '|'))
    {
        return Err(invalid("包含非法字符"));
    }
    #[cfg(target_os = "windows")]
    {
        let bytes = value.as_bytes();
        if bytes.len() < 4
            || !bytes[0].is_ascii_alphabetic()
            || bytes[1] != b':'
            || bytes[2] != b'\\'
        {
            return Err(invalid("必须是盘符绝对路径"));
        }
        let rest = &value[3..];
        if rest.is_empty() || rest.ends_with('\\') {
            return Err(invalid("不能是盘符根目录或带尾斜杠"));
        }
        for part in rest.split('\\') {
            if part.is_empty() || part == "." || part == ".." || part.contains(':') {
                return Err(invalid("包含空路径段、相对段或冒号"));
            }
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        if !value.starts_with('/') || value == "/" || value.ends_with('/') {
            return Err(invalid("必须是已规范化的绝对路径"));
        }
        for part in value[1..].split('/') {
            if part.is_empty() || part == "." || part == ".." {
                return Err(invalid("包含空路径段或相对段"));
            }
        }
        Ok(())
    }
}

/// 把调用方传入的安装目录规范化为绑定字符串（词法规范化，不解析符号链接）。
fn canonical_install_dir_string(install_dir: &Path) -> Result<String, MaintenanceError> {
    let absolute = std::path::absolute(install_dir)
        .map_err(|error| io_err("解析安装目录绝对路径失败", error))?;
    #[cfg(target_os = "windows")]
    let text = absolute
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_string();
    #[cfg(not(target_os = "windows"))]
    let text = absolute
        .to_string_lossy()
        .trim_end_matches('/')
        .to_string();
    validate_canonical_target_dir(&text)?;
    Ok(text)
}

/// 目录比较键：Windows 下忽略大小写并把 `/` 视同 `\\`；POSIX 下保持原样。
fn target_dir_compare_key(value: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        value
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        value.trim_end_matches('/').to_string()
    }
}

/// 进行中的版本切换记录（prepared/replacing）必须绑定规范 targetDir 且与本次安装目录规范相等；
/// 不一致时拒绝恢复、校验、提交或回滚，绝不触碰任何目录。
fn ensure_record_target_matches(
    record: &SwitchRecord,
    install_dir: &Path,
) -> Result<(), MaintenanceError> {
    let target_dir = record.target_dir.as_deref().ok_or_else(|| {
        MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "进行中的版本切换记录缺少绑定安装目录 targetDir",
        )
    })?;
    validate_canonical_target_dir(target_dir)?;
    let install_text = canonical_install_dir_string(install_dir)?;
    if target_dir_compare_key(target_dir) != target_dir_compare_key(&install_text) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录绑定的安装目录与本次安装目录不一致",
        ));
    }
    Ok(())
}

fn option_u64_from_map(map: &BTreeMap<String, String>, key: &str) -> Result<Option<u64>, MaintenanceError> {
    match map.get(key).map(String::as_str).unwrap_or("") {
        "" => Ok(None),
        value => value
            .parse::<u64>()
            .map(Some)
            .map_err(|_| MaintenanceError::new(MaintenanceErrorKind::InvalidState, format!("版本切换记录数字字段无效：{key}"))),
    }
}

fn write_switch_record_locked(
    maintenance_root: &Path,
    record: &SwitchRecord,
) -> Result<(), MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    if !is_canonical_uuid(&record.maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换标识无效",
        ));
    }
    let bytes = kv_write(&[
        ("maintenanceId", record.maintenance_id.clone()),
        ("mode", record.mode.as_str().to_string()),
        ("state", record.state.as_str().to_string()),
        ("oldVersion", record.old_version.clone().unwrap_or_default()),
        ("newVersion", record.new_version.clone()),
        ("backupDir", record.backup_dir.clone().unwrap_or_default()),
        ("oldResourcesFile", record.old_resources_file.clone().unwrap_or_default()),
        ("newResourcesFile", record.new_resources_file.clone().unwrap_or_default()),
        ("snapshotMode", record.snapshot_mode.clone()),
        ("targetDir", record.target_dir.clone().unwrap_or_default()),
        (
            "freshDirExisted",
            record
                .fresh_dir_existed
                .map(|value| if value { "1" } else { "0" }.to_string())
                .unwrap_or_default(),
        ),
        ("oldFileCount", record.old_file_count.map(|v| v.to_string()).unwrap_or_default()),
        ("oldTotalBytes", record.old_total_bytes.map(|v| v.to_string()).unwrap_or_default()),
        ("startedAtMs", record.started_at_ms.to_string()),
        ("completedAtMs", record.completed_at_ms.map(|v| v.to_string()).unwrap_or_default()),
    ]);
    atomic_write(&maintenance_root.join(SWITCH_STATE_FILE), &bytes)
}

pub fn read_switch_record(maintenance_root: &Path) -> Result<Option<SwitchRecord>, MaintenanceError> {
    let path = maintenance_root.join(SWITCH_STATE_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_err("读取版本切换记录失败", error)),
    };
    let map = kv_read(&bytes)?;
    let record = SwitchRecord {
        maintenance_id: kv_required(&map, "maintenanceId")?,
        mode: MaintenanceMode::parse(&kv_required(&map, "mode")?)?,
        state: SwitchState::parse(&kv_required(&map, "state")?)?,
        old_version: option_string(map.get("oldVersion").map(String::as_str).unwrap_or("")),
        new_version: kv_required(&map, "newVersion")?,
        backup_dir: option_string(map.get("backupDir").map(String::as_str).unwrap_or("")),
        old_resources_file: option_string(map.get("oldResourcesFile").map(String::as_str).unwrap_or("")),
        new_resources_file: option_string(map.get("newResourcesFile").map(String::as_str).unwrap_or("")),
        snapshot_mode: map.get("snapshotMode").cloned().unwrap_or_else(|| "legacy".to_string()),
        target_dir: option_string(map.get("targetDir").map(String::as_str).unwrap_or("")),
        fresh_dir_existed: match map.get("freshDirExisted").map(String::as_str).unwrap_or("") {
            "" => None,
            "1" => Some(true),
            "0" => Some(false),
            _ => {
                return Err(MaintenanceError::new(
                    MaintenanceErrorKind::InvalidState,
                    "版本切换记录的首次安装目录标记无效",
                ))
            }
        },
        old_file_count: option_u64_from_map(&map, "oldFileCount")?,
        old_total_bytes: option_u64_from_map(&map, "oldTotalBytes")?,
        started_at_ms: map
            .get("startedAtMs")
            .and_then(|value| value.parse::<u128>().ok())
            .unwrap_or(0),
        completed_at_ms: match map.get("completedAtMs").map(String::as_str).unwrap_or("") {
            "" => None,
            value => Some(value.parse::<u128>().map_err(|_| {
                MaintenanceError::new(MaintenanceErrorKind::InvalidState, "版本切换完成时间无效")
            })?),
        },
    };
    if !is_canonical_uuid(&record.maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录标识无效",
        ));
    }
    Ok(Some(record))
}

/// 进行中的切换记录（prepared/replacing）必须带有规范且非重解析点的 targetDir 绑定。
fn require_active_target_dir(record: &SwitchRecord) -> Result<(), MaintenanceError> {
    let target_dir = record.target_dir.as_deref().ok_or_else(|| {
        MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "进行中的版本切换记录缺少绑定安装目录 targetDir",
        )
    })?;
    validate_canonical_target_dir(target_dir)?;
    if is_reparse_point(Path::new(target_dir))? {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::UnsafePath,
            "版本切换记录绑定的安装目录为链接或重解析点",
        ));
    }
    Ok(())
}

fn validate_switch_record_shape(
    maintenance_root: &Path,
    record: &SwitchRecord,
) -> Result<(), MaintenanceError> {
    if record.mode == MaintenanceMode::Uninstall {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录模式无效",
        ));
    }
    if record.new_version.trim().is_empty() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录缺少新版本号",
        ));
    }
    if let Some(relative) = record.backup_dir.as_deref() {
        let resolved = resolve_under(maintenance_root, relative)?;
        if resolved.exists() && !resolved.is_dir() {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::InvalidState,
                "版本切换记录的旧版本备份路径不是目录",
            ));
        }
    }
    if let Some(relative) = record.old_resources_file.as_deref() {
        let resolved = resolve_under(maintenance_root, relative)?;
        if resolved.exists() && !resolved.is_file() {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::InvalidState,
                "版本切换记录的旧资源集路径不是文件",
            ));
        }
    }
    if let Some(relative) = record.new_resources_file.as_deref() {
        let _ = resolve_under(maintenance_root, relative)?;
    }
    match record.state {
        SwitchState::Prepared | SwitchState::Replacing => match record.mode {
            MaintenanceMode::Fresh => {
                // 全新安装也可记录安装前已存在目录的快照与恢复副本；失败时据此只还原原有内容、
                // 清除本次写入的新文件/目录。若备份字段同时出现但不成对则视为损坏记录。
                if record.backup_dir.is_some() || record.old_resources_file.is_some() {
                    let backup_relative = record.backup_dir.as_deref().ok_or_else(|| {
                        MaintenanceError::new(
                            MaintenanceErrorKind::InvalidState,
                            "首次安装切换记录缺少安装前目录恢复副本路径",
                        )
                    })?;
                    let snapshot_relative = record.old_resources_file.as_deref().ok_or_else(|| {
                        MaintenanceError::new(
                            MaintenanceErrorKind::InvalidState,
                            "首次安装切换记录缺少安装前目录快照路径",
                        )
                    })?;
                    if record.snapshot_mode != "sha256" {
                        return Err(MaintenanceError::new(
                            MaintenanceErrorKind::InvalidState,
                            "首次安装切换记录缺少逐文件哈希快照",
                        ));
                    }
                    let backup_dir = resolve_under(maintenance_root, backup_relative)?;
                    if !backup_dir.is_dir() {
                        return Err(MaintenanceError::new(
                            MaintenanceErrorKind::InvalidState,
                            "首次安装前的目录恢复副本不存在",
                        ));
                    }
                    let snapshot_path = resolve_under(maintenance_root, snapshot_relative)?;
                    if !snapshot_path.is_file() {
                        return Err(MaintenanceError::new(
                            MaintenanceErrorKind::InvalidState,
                            "首次安装前的目录快照不存在",
                        ));
                    }
                    let _ = read_resource_set(&snapshot_path)?;
                }
                require_active_target_dir(record)?;
            }
            MaintenanceMode::Update => {
                if record.snapshot_mode != "sha256" {
                    return Err(MaintenanceError::new(
                        MaintenanceErrorKind::InvalidState,
                        "进行中的旧版切换记录缺少逐文件哈希快照",
                    ));
                }
                let backup_relative = record.backup_dir.as_deref().ok_or_else(|| {
                    MaintenanceError::new(
                        MaintenanceErrorKind::InvalidState,
                        "版本切换记录缺少旧版本备份路径",
                    )
                })?;
                let backup_dir = resolve_under(maintenance_root, backup_relative)?;
                if !backup_dir.is_dir() {
                    return Err(MaintenanceError::new(
                        MaintenanceErrorKind::InvalidState,
                        "旧版本备份目录不存在",
                    ));
                }
                let snapshot_relative = record.old_resources_file.as_deref().ok_or_else(|| {
                    MaintenanceError::new(
                        MaintenanceErrorKind::InvalidState,
                        "版本切换记录缺少旧版本资源集",
                    )
                })?;
                let snapshot_path = resolve_under(maintenance_root, snapshot_relative)?;
                if !snapshot_path.is_file() {
                    return Err(MaintenanceError::new(
                        MaintenanceErrorKind::InvalidState,
                        "旧版本资源快照不存在",
                    ));
                }
                let _ = read_resource_set(&snapshot_path)?;
                require_active_target_dir(record)?;
            }
            MaintenanceMode::Uninstall => unreachable!("已在函数开头拒绝卸载模式"),
        },
        SwitchState::Committed | SwitchState::RolledBack => {
            if let Some(target_dir) = record.target_dir.as_deref() {
                validate_canonical_target_dir(target_dir)?;
            }
            if record.mode == MaintenanceMode::Update
                && record.snapshot_mode != "sha256"
                && record.snapshot_mode != "legacy"
            {
                return Err(MaintenanceError::new(
                    MaintenanceErrorKind::InvalidState,
                    "版本切换记录的快照模式无效",
                ));
            }
        }
    }
    Ok(())
}

/// 供安装钩子恢复前校验既有切换记录：缺失/终态返回 Ok；prepared/replacing 须路径安全、非重解析点且快照可读；
/// 未识别、损坏或不安全路径一律返回错误，调用方须中止并保留现场。
pub fn validate_switch_state_for_recovery(
    maintenance_root: &Path,
    install_dir: &Path,
) -> Result<Option<SwitchRecord>, MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    reject_install_dir_reparse(install_dir)?;
    let Some(record) = read_switch_record(maintenance_root)? else {
        return Ok(None);
    };
    validate_switch_record_shape(maintenance_root, &record)?;
    if matches!(record.state, SwitchState::Prepared | SwitchState::Replacing) {
        // 进行中的事务必须绑定规范化 targetDir，且与本次要恢复/提交的安装目录规范相等。
        ensure_record_target_matches(&record, install_dir)?;
    }
    Ok(Some(record))
}

fn append_switch_history(
    maintenance_root: &Path,
    record: &SwitchRecord,
    detail: &str,
) -> Result<(), MaintenanceError> {
    ensure_private_dir(maintenance_root)?;
    let path = maintenance_root.join(SWITCH_HISTORY_FILE);
    let line = format!(
        "{}|{}|{}|{}|{}|{}|{}\n",
        now_unix_ms(),
        record.maintenance_id,
        record.mode.as_str(),
        record.old_version.as_deref().unwrap_or("-"),
        record.new_version,
        record.state.as_str(),
        detail
    );
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| io_err("追加版本切换历史失败", error))?;
    file.write_all(line.as_bytes())
        .map_err(|error| io_err("写入版本切换历史失败", error))?;
    file.sync_all()
        .map_err(|error| io_err("同步版本切换历史失败", error))
}

#[derive(Debug, Clone)]
pub struct PreparedUpdate {
    pub record: SwitchRecord,
    pub old_set: ResourceSet,
    pub backup_dir: PathBuf,
    pub old_resources_path: PathBuf,
}

/// 更新前准备：校验预停回执 → 备份旧安装完整资源集并逐文件核对 → 写持久切换记录（prepared）。
/// 预停回执缺失/旧树未归零/旧壳仍存活时直接拒绝，不触碰安装目录。
#[allow(clippy::too_many_arguments)]
pub fn prepare_update_switch(
    lock: &MaintenanceLock,
    maintenance_root: &Path,
    install_dir: &Path,
    old_version: &str,
    new_version: &str,
    maintenance_id: &str,
    receipt: &PreStopReceipt,
    old_shell_alive: bool,
    allow_manual_confirmation: bool,
) -> Result<PreparedUpdate, MaintenanceError> {
    ensure_lock_matches(lock, maintenance_root)?;
    reject_install_dir_reparse(install_dir)?;
    if !is_canonical_uuid(maintenance_id) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "维护标识格式无效",
        ));
    }
    validate_prestop_receipt(
        receipt,
        maintenance_id,
        MaintenanceMode::Update,
        old_shell_alive,
        allow_manual_confirmation,
    )?;
    if let Some(existing) = read_switch_record(maintenance_root)? {
        if matches!(existing.state, SwitchState::Prepared | SwitchState::Replacing) {
            recover_interrupted_update_locked(lock, maintenance_root, install_dir)?;
        }
    }
    let old_set = build_resource_set(install_dir, old_version)?;
    if old_set.files.is_empty() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "旧安装目录为空，拒绝以空集合作为恢复基准",
        ));
    }
    let backup_rel = format!("rollback/{maintenance_id}");
    let backup_dir = resolve_under(maintenance_root, &backup_rel)?;
    if backup_dir.exists() {
        fs::remove_dir_all(&backup_dir).map_err(|error| io_err("清理旧恢复副本失败", error))?;
    }
    copy_tree(install_dir, &backup_dir)?;
    let backup_set = build_resource_set(&backup_dir, old_version)?;
    if backup_set != old_set {
        let _ = fs::remove_dir_all(&backup_dir);
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::SnapshotMismatch,
            "旧版本完整备份与安装目录不一致",
        ));
    }
    let old_resources_rel = format!("records/{maintenance_id}/old-resources.json");
    let old_resources_path = resolve_under(maintenance_root, &old_resources_rel)?;
    write_resource_set(&old_resources_path, &old_set)?;
    let target_dir = canonical_install_dir_string(install_dir)?;
    let record = SwitchRecord {
        maintenance_id: maintenance_id.to_string(),
        mode: MaintenanceMode::Update,
        state: SwitchState::Prepared,
        old_version: Some(old_version.to_string()),
        new_version: new_version.to_string(),
        backup_dir: Some(backup_rel),
        old_resources_file: Some(old_resources_rel),
        new_resources_file: None,
        snapshot_mode: "sha256".to_string(),
        target_dir: Some(target_dir),
        fresh_dir_existed: None,
        old_file_count: Some(old_set.files.len() as u64),
        old_total_bytes: Some(old_set.total_bytes),
        started_at_ms: now_unix_ms(),
        completed_at_ms: None,
    };
    write_switch_record_locked(maintenance_root, &record)?;
    Ok(PreparedUpdate {
        record,
        old_set,
        backup_dir,
        old_resources_path,
    })
}

/// 核对恢复副本与快照逐文件一致后，用副本完整镜像回安装目录并再次逐文件校验。
/// 更新回滚与首次安装前目录还原共用；空副本表示安装前目录为空/不存在。
fn restore_backup_into_install(
    maintenance_root: &Path,
    install_dir: &Path,
    backup_rel: &str,
    old_set_rel: &str,
    context: &str,
) -> Result<ResourceSet, MaintenanceError> {
    let backup_dir = resolve_under(maintenance_root, backup_rel)?;
    let old_set = read_resource_set(&resolve_under(maintenance_root, old_set_rel)?)?;
    verify_resource_set(&backup_dir, &old_set).map_err(|error| {
        MaintenanceError::new(
            MaintenanceErrorKind::RollbackFailed,
            format!("{context}备份校验失败，拒绝解锁：{}", error.detail),
        )
    })?;
    if let Err(error) = sync_tree_from_backup(&backup_dir, install_dir) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::RollbackFailed,
            format!("恢复{context}完整资源失败：{}", error.detail),
        ));
    }
    if let Err(error) = verify_resource_set(install_dir, &old_set) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::RollbackFailed,
            format!("恢复后{context}资源校验失败，拒绝解锁：{}", error.detail),
        ));
    }
    Ok(old_set)
}

fn rollback_record_locked(
    maintenance_root: &Path,
    install_dir: &Path,
    record: &SwitchRecord,
    detail: &str,
) -> Result<SwitchRecord, MaintenanceError> {
    if record.mode == MaintenanceMode::Fresh {
        // 全新安装记录了安装前目录快照与恢复副本：只还原安装前已存在的内容，清除本次写入的新文件。
        if let (Some(backup_rel), Some(old_set_rel)) = (
            record.backup_dir.as_deref(),
            record.old_resources_file.as_deref(),
        ) {
            restore_backup_into_install(
                maintenance_root,
                install_dir,
                backup_rel,
                old_set_rel,
                "首次安装前目录",
            )?;
            if record.fresh_dir_existed == Some(false) {
                // 安装前目录不存在：还原为空后移除本次创建的空目录（仅空目录，不递归）。
                match fs::remove_dir(install_dir) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(MaintenanceError::new(
                            MaintenanceErrorKind::RollbackFailed,
                            format!("移除首次安装创建的安装目录失败：{error}"),
                        ))
                    }
                }
            }
        }
        let mut rolled = record.clone();
        rolled.state = SwitchState::RolledBack;
        rolled.completed_at_ms = Some(now_unix_ms());
        write_switch_record_locked(maintenance_root, &rolled)?;
        let _ = append_switch_history(maintenance_root, &rolled, detail);
        return Ok(rolled);
    }
    let backup_rel = record.backup_dir.as_deref().ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::RollbackFailed, "切换记录缺少旧版本备份路径")
    })?;
    let old_set_rel = record.old_resources_file.as_deref().ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::RollbackFailed, "切换记录缺少旧版本资源集")
    })?;
    restore_backup_into_install(
        maintenance_root,
        install_dir,
        backup_rel,
        old_set_rel,
        "旧版本",
    )?;
    let mut rolled = record.clone();
    rolled.state = SwitchState::RolledBack;
    rolled.completed_at_ms = Some(now_unix_ms());
    write_switch_record_locked(maintenance_root, &rolled)?;
    append_switch_history(maintenance_root, &rolled, detail)?;
    Ok(rolled)
}

fn commit_new_resources_locked(
    maintenance_root: &Path,
    install_dir: &Path,
    mut record: SwitchRecord,
) -> Result<SwitchRecord, MaintenanceError> {
    let new_set = build_resource_set(install_dir, &record.new_version)?;
    if new_set.files.is_empty() {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::VerificationFailed,
            "新安装目录为空",
        ));
    }
    let new_resources_rel = format!("switch/{}/new-resources.json", record.maintenance_id);
    let new_resources_path = resolve_under(maintenance_root, &new_resources_rel)?;
    write_resource_set(&new_resources_path, &new_set)?;
    record.new_resources_file = Some(new_resources_rel);
    record.state = SwitchState::Committed;
    record.completed_at_ms = Some(now_unix_ms());
    write_switch_record_locked(maintenance_root, &record)?;
    append_switch_history(maintenance_root, &record, "committed")?;
    Ok(record)
}

/// 替换失败/校验失败时回滚到完整旧版并记录 rolledBack；调用方只在 Ok(rolledBack) 后关闭维护锁。
pub fn rollback_prepared_update(
    lock: &MaintenanceLock,
    maintenance_root: &Path,
    install_dir: &Path,
    prepared: &PreparedUpdate,
    detail: &str,
) -> Result<SwitchRecord, MaintenanceError> {
    ensure_lock_matches(lock, maintenance_root)?;
    ensure_record_target_matches(&prepared.record, install_dir)?;
    rollback_record_locked(maintenance_root, install_dir, &prepared.record, detail)
}

/// 用可注入替换动作模拟/执行文件替换：替换或新资源集核对失败即恢复完整旧版后再返回错误。
pub fn replace_with_rollback<F>(
    lock: &MaintenanceLock,
    maintenance_root: &Path,
    install_dir: &Path,
    prepared: &PreparedUpdate,
    replacement: F,
) -> Result<SwitchRecord, MaintenanceError>
where
    F: FnOnce(&Path) -> Result<(), MaintenanceError>,
{
    ensure_lock_matches(lock, maintenance_root)?;
    ensure_record_target_matches(&prepared.record, install_dir)?;
    let mut replacing = prepared.record.clone();
    replacing.state = SwitchState::Replacing;
    write_switch_record_locked(maintenance_root, &replacing)?;
    let result = replacement(install_dir);
    if let Err(error) = result {
        rollback_record_locked(
            maintenance_root,
            install_dir,
            &replacing,
            &format!("replace-failed:{:?}", error.kind),
        )?;
        return Err(error);
    }
    match commit_new_resources_locked(maintenance_root, install_dir, replacing.clone()) {
        Ok(record) => Ok(record),
        Err(error) => {
            rollback_record_locked(maintenance_root, install_dir, &replacing, "verify-failed")?;
            Err(error)
        }
    }
}

/// 安装器复制完成后校验并提交：校验失败/新资源集损坏时恢复完整旧版，成功才把切换记录置 committed。
pub fn verify_and_record_update<V>(
    lock: &MaintenanceLock,
    maintenance_root: &Path,
    install_dir: &Path,
    maintenance_id: &str,
    new_version: &str,
    validator: V,
) -> Result<SwitchRecord, MaintenanceError>
where
    V: FnOnce(&Path) -> Result<(), String>,
{
    ensure_lock_matches(lock, maintenance_root)?;
    verify_and_record_update_inner(
        maintenance_root,
        install_dir,
        maintenance_id,
        new_version,
        validator,
        true,
    )
}

fn verify_and_record_update_inner<V>(
    maintenance_root: &Path,
    install_dir: &Path,
    maintenance_id: &str,
    new_version: &str,
    validator: V,
    rollback_on_failure: bool,
) -> Result<SwitchRecord, MaintenanceError>
where
    V: FnOnce(&Path) -> Result<(), String>,
{
    let record = read_switch_record(maintenance_root)?.ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少版本切换记录")
    })?;
    if record.maintenance_id != maintenance_id || record.new_version != new_version {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录与本次安装不一致",
        ));
    }
    if !matches!(record.state, SwitchState::Prepared | SwitchState::Replacing) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录不在可提交阶段",
        ));
    }
    ensure_record_target_matches(&record, install_dir)?;
    let mut replacing = record.clone();
    replacing.state = SwitchState::Replacing;
    write_switch_record_locked(maintenance_root, &replacing)?;
    if let Err(detail) = validator(install_dir) {
        if rollback_on_failure {
            rollback_record_locked(maintenance_root, install_dir, &replacing, "validate-failed")?;
        }
        return Err(MaintenanceError::new(MaintenanceErrorKind::VerificationFailed, detail));
    }
    match commit_new_resources_locked(maintenance_root, install_dir, replacing.clone()) {
        Ok(record) => Ok(record),
        Err(error) => {
            if rollback_on_failure {
                rollback_record_locked(maintenance_root, install_dir, &replacing, "verify-failed")?;
            }
            Err(error)
        }
    }
}

/// 安装阶段 A/B 的维护锁前置：CLI 子命令由持有同用户排他锁的 NSIS 安装器调用，
/// 这里只确认锁确实被另一个句柄（安装器）持有，不重复获取/释放。
fn require_installer_lock(maintenance_root: &Path) -> Result<(), MaintenanceError> {
    #[cfg(target_os = "windows")]
    if !maintenance_lock_held(maintenance_root) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "未检测到安装器持有的同用户维护锁，拒绝写入维护状态",
        ));
    }
    #[cfg(not(target_os = "windows"))]
    let _ = maintenance_root;
    Ok(())
}

fn load_active_switch_record(
    maintenance_root: &Path,
    install_dir: &Path,
    maintenance_id: &str,
    new_version: &str,
) -> Result<SwitchRecord, MaintenanceError> {
    let record = read_switch_record(maintenance_root)?.ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少版本切换记录")
    })?;
    if record.maintenance_id != maintenance_id || record.new_version != new_version {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录与本次安装不一致",
        ));
    }
    if !matches!(record.state, SwitchState::Prepared | SwitchState::Replacing) {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录不在可校验阶段",
        ));
    }
    validate_switch_record_shape(maintenance_root, &record)?;
    ensure_record_target_matches(&record, install_dir)?;
    Ok(record)
}

fn fail_after_validation_gate(
    maintenance_root: &Path,
    install_dir: &Path,
    record: &SwitchRecord,
    detail: String,
) -> MaintenanceError {
    match rollback_record_locked(maintenance_root, install_dir, record, "validate-failed") {
        Ok(_) => {
            // 回滚完成并核对一致后才删除切换记录；下一次安装按无活跃记录进入全新/更新链。
            let _ = fs::remove_file(maintenance_root.join(SWITCH_STATE_FILE));
            MaintenanceError::new(MaintenanceErrorKind::VerificationFailed, detail)
        }
        Err(error) => MaintenanceError::new(
            MaintenanceErrorKind::RollbackFailed,
            format!("{detail}；回滚原状态失败：{}", error.detail),
        ),
    }
}

/// 安装阶段 A（持安装器维护锁）：复制后校验新主程序/3 个 worker 核心文件/404 清单与维护能力标记，
/// 并持久化校验通过时的资源集（state 仍为 replacing，不写 committed、不释放维护锁）。
/// 校验或记录任一步失败立即回滚完整旧版（更新）或仅还原安装前目录内容（首次安装）；
/// 回滚成功后删除切换记录并返回 `VerificationFailed`，回滚失败保留记录/副本并返回 `RollbackFailed`。
pub fn validate_install_update<V>(
    maintenance_root: &Path,
    install_dir: &Path,
    maintenance_id: &str,
    new_version: &str,
    validator: V,
) -> Result<SwitchRecord, MaintenanceError>
where
    V: FnOnce(&Path) -> Result<(), String>,
{
    require_installer_lock(maintenance_root)?;
    reject_install_dir_reparse(install_dir)?;
    let record = load_active_switch_record(maintenance_root, install_dir, maintenance_id, new_version)?;
    let mut replacing = record.clone();
    replacing.state = SwitchState::Replacing;
    write_switch_record_locked(maintenance_root, &replacing)?;
    if let Err(detail) = validator(install_dir) {
        return Err(fail_after_validation_gate(
            maintenance_root,
            install_dir,
            &replacing,
            detail,
        ));
    }
    let new_set = match build_resource_set(install_dir, new_version) {
        Ok(set) if !set.files.is_empty() => set,
        Ok(_) => {
            return Err(fail_after_validation_gate(
                maintenance_root,
                install_dir,
                &replacing,
                "新安装目录资源集为空".to_string(),
            ))
        }
        Err(error) => {
            return Err(fail_after_validation_gate(
                maintenance_root,
                install_dir,
                &replacing,
                format!("构建新安装资源集失败：{}", error.detail),
            ))
        }
    };
    let new_rel = format!("switch/{maintenance_id}/new-resources.json");
    let new_path = match resolve_under(maintenance_root, &new_rel) {
        Ok(path) => path,
        Err(error) => {
            return Err(fail_after_validation_gate(
                maintenance_root,
                install_dir,
                &replacing,
                format!("解析新资源集路径失败：{}", error.detail),
            ))
        }
    };
    if let Err(error) = write_resource_set(&new_path, &new_set) {
        return Err(fail_after_validation_gate(
            maintenance_root,
            install_dir,
            &replacing,
            format!("写入新安装资源集失败：{}", error.detail),
        ));
    }
    replacing.new_resources_file = Some(new_rel);
    if let Err(error) = write_switch_record_locked(maintenance_root, &replacing) {
        return Err(fail_after_validation_gate(
            maintenance_root,
            install_dir,
            &replacing,
            format!("写入替换中切换记录失败：{}", error.detail),
        ));
    }
    Ok(replacing)
}

/// 安装阶段 B 提交（仍在安装器维护锁内）：核对阶段 A 校验后的新资源集在系统登记写入后仍一致，
/// 唯一允许新增的是卸载器 uninstall.exe；写入最终新资源集后才持久化 committed。
/// 任何一步失败返回错误且不写 committed，由安装钩子按登记快照补偿并调用回滚子命令恢复原状态。
pub fn commit_install_update(
    maintenance_root: &Path,
    install_dir: &Path,
    maintenance_id: &str,
    new_version: &str,
) -> Result<SwitchRecord, MaintenanceError> {
    require_installer_lock(maintenance_root)?;
    reject_install_dir_reparse(install_dir)?;
    let record = read_switch_record(maintenance_root)?.ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少版本切换记录")
    })?;
    if record.maintenance_id != maintenance_id || record.new_version != new_version {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录与本次安装不一致",
        ));
    }
    if record.state != SwitchState::Replacing {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录尚未通过阶段 A 校验",
        ));
    }
    validate_switch_record_shape(maintenance_root, &record)?;
    ensure_record_target_matches(&record, install_dir)?;
    let validated_rel = record.new_resources_file.as_deref().ok_or_else(|| {
        MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "阶段 A 未记录校验后的新资源集",
        )
    })?;
    let validated = read_resource_set(&resolve_under(maintenance_root, validated_rel)?)?;
    let current = build_resource_set(install_dir, new_version)?;
    let validated_map: BTreeMap<&str, &ResourceFile> = validated
        .files
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    let current_map: BTreeMap<&str, &ResourceFile> = current
        .files
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    for (path, want) in &validated_map {
        // 卸载器由阶段 B 的 WriteUninstaller 写入/覆盖，单列在下面检查。
        if *path == "uninstall.exe" {
            continue;
        }
        match current_map.get(path) {
            Some(got) if *got == *want => {}
            Some(_) => {
                return Err(MaintenanceError::new(
                    MaintenanceErrorKind::VerificationFailed,
                    format!("提交前新安装文件发生变化：{path}"),
                ))
            }
            None => {
                return Err(MaintenanceError::new(
                    MaintenanceErrorKind::VerificationFailed,
                    format!("提交前缺少已校验文件：{path}"),
                ))
            }
        }
    }
    for path in current_map.keys() {
        if *path == "uninstall.exe" || validated_map.contains_key(path) {
            continue;
        }
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::VerificationFailed,
            format!("提交前出现未校验的新增文件：{path}"),
        ));
    }
    match current_map.get("uninstall.exe") {
        Some(file) if file.size > 0 => {}
        _ => {
            return Err(MaintenanceError::new(
                MaintenanceErrorKind::VerificationFailed,
                "提交前未写入有效卸载程序 uninstall.exe",
            ))
        }
    }
    let final_rel = format!("switch/{}/new-resources.json", record.maintenance_id);
    let final_path = resolve_under(maintenance_root, &final_rel)?;
    write_resource_set(&final_path, &current)?;
    let mut committed = record.clone();
    committed.new_resources_file = Some(final_rel);
    committed.state = SwitchState::Committed;
    committed.completed_at_ms = Some(now_unix_ms());
    write_switch_record_locked(maintenance_root, &committed)?;
    // 状态持久化为 committed 即提交点；历史日志失败不改变已提交事实，也不触发回滚。
    let _ = append_switch_history(maintenance_root, &committed, "committed");
    if committed.mode == MaintenanceMode::Fresh {
        // 首次安装提交后不再需要安装前目录备份，避免长期保留用户原有文件副本。
        if let Some(rel) = committed.backup_dir.as_deref() {
            if let Ok(dir) = resolve_under(maintenance_root, rel) {
                let _ = fs::remove_dir_all(dir);
            }
        }
        if let Some(rel) = committed.old_resources_file.as_deref() {
            if let Ok(path) = resolve_under(maintenance_root, rel) {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(committed)
}

/// 阶段 A/B 失败补偿回滚：按当前切换记录恢复完整旧版（更新）或安装前目录内容并只清本次新文件（首次安装），
/// 核对一致后删除切换记录。已提交（committed）记录拒绝回滚；回滚失败保留记录与恢复副本。
pub fn rollback_install_update(
    maintenance_root: &Path,
    install_dir: &Path,
    maintenance_id: &str,
    new_version: &str,
    detail: &str,
) -> Result<SwitchRecord, MaintenanceError> {
    require_installer_lock(maintenance_root)?;
    reject_install_dir_reparse(install_dir)?;
    let record = read_switch_record(maintenance_root)?.ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少版本切换记录")
    })?;
    if record.maintenance_id != maintenance_id || record.new_version != new_version {
        return Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换记录与本次安装不一致",
        ));
    }
    match record.state {
        SwitchState::Prepared | SwitchState::Replacing => {
            validate_switch_record_shape(maintenance_root, &record)?;
            ensure_record_target_matches(&record, install_dir)?;
            let rolled = rollback_record_locked(maintenance_root, install_dir, &record, detail)?;
            let _ = fs::remove_file(maintenance_root.join(SWITCH_STATE_FILE));
            Ok(rolled)
        }
        SwitchState::RolledBack => {
            let _ = fs::remove_file(maintenance_root.join(SWITCH_STATE_FILE));
            Ok(record)
        }
        SwitchState::Committed => Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            "版本切换已提交，拒绝回滚",
        )),
    }
}

fn recover_interrupted_update_locked(
    lock: &MaintenanceLock,
    maintenance_root: &Path,
    install_dir: &Path,
) -> Result<Option<SwitchRecord>, MaintenanceError> {
    ensure_lock_matches(lock, maintenance_root)?;
    reject_install_dir_reparse(install_dir)?;
    let Some(record) = read_switch_record(maintenance_root)? else {
        return Ok(None);
    };
    if !matches!(record.state, SwitchState::Prepared | SwitchState::Replacing) {
        return Ok(None);
    }
    validate_switch_record_shape(maintenance_root, &record)?;
    ensure_record_target_matches(&record, install_dir)?;
    let rolled = rollback_record_locked(
        maintenance_root,
        install_dir,
        &record,
        "interrupted-recovery",
    )?;
    Ok(Some(rolled))
}

/// 安装中断后（下一次安装或恢复入口）先恢复同一完整旧版本并核对资源集，成功后才允许解除维护锁。
pub fn recover_interrupted_update(
    lock: &MaintenanceLock,
    maintenance_root: &Path,
    install_dir: &Path,
) -> Result<Option<SwitchRecord>, MaintenanceError> {
    recover_interrupted_update_locked(lock, maintenance_root, install_dir)
}

/// 旧安装缺少维护能力标记时（旧版升级）判断是否不走可靠回执协议。
pub fn has_maintenance_capability(install_dir: &Path) -> bool {
    install_dir.join(CAPABILITY_MARKER_FILE).is_file()
}

/// 标记当前安装支持预停回执/资源快照 CLI；由新版安装后写入安装目录根。
pub fn write_capability_marker(install_dir: &Path, version: &str) -> Result<(), MaintenanceError> {
    let payload = format!(
        "version={version}\nsnapshotCli=1\nprestopReceipt=1\n"
    );
    atomic_write(&install_dir.join(CAPABILITY_MARKER_FILE), payload.as_bytes())
}

// ---------------------------------------------------------------------------
// 卸载清理：仅删除本产品当前用户专属目录
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeReport {
    pub removed_product_root: PathBuf,
    pub removed_existed: bool,
}

/// 显式卸载清理本产品当前用户资料（DPAPI 凭证、身份分区、待补证记录与维护记录）。
/// 不触碰独立 CLI 目录（例如 `<用户目录>/.nbot` 或其他应用目录），不做任何网络请求，离线也可清理。
pub fn purge_desktop_product_data(
    local_app_data_root: &Path,
) -> Result<PurgeReport, MaintenanceError> {
    let root = product_root(local_app_data_root);
    let existed = root.exists();
    if existed {
        fs::remove_dir_all(&root).map_err(|error| io_err("清理桌面产品专属资料失败", error))?;
    }
    Ok(PurgeReport {
        removed_product_root: root,
        removed_existed: existed,
    })
}

// ---------------------------------------------------------------------------
// CLI 入口（供 NSIS 钩子/诊断复用）
// ---------------------------------------------------------------------------

fn parse_flag(args: &[OsString], name: &str) -> Option<String> {
    args.windows(2)
        .find(|pair| pair[0].to_string_lossy() == name)
        .map(|pair| pair[1].to_string_lossy().into_owned())
}

fn cli_snapshot(args: &[OsString]) -> Result<(), MaintenanceError> {
    let install_dir = PathBuf::from(parse_flag(args, "--install-dir").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --install-dir")
    })?);
    let out = PathBuf::from(parse_flag(args, "--out").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --out")
    })?);
    let version = parse_flag(args, "--version").unwrap_or_else(|| "unknown".to_string());
    let set = build_resource_set(&install_dir, &version)?;
    write_resource_set(&out, &set)?;
    Ok(())
}

fn cli_verify_restore(args: &[OsString]) -> Result<(), MaintenanceError> {
    let install_dir = PathBuf::from(parse_flag(args, "--install-dir").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --install-dir")
    })?);
    let snapshot = PathBuf::from(parse_flag(args, "--snapshot").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --snapshot")
    })?);
    let expected = read_resource_set(&snapshot)?;
    verify_resource_set(&install_dir, &expected)
}

fn cli_verify_and_record(args: &[OsString]) -> Result<(), MaintenanceError> {
    let maintenance_root = PathBuf::from(parse_flag(args, "--maintenance-root").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --maintenance-root")
    })?);
    let install_dir = PathBuf::from(parse_flag(args, "--install-dir").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --install-dir")
    })?);
    let maintenance_id = parse_flag(args, "--maintenance-id").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --maintenance-id")
    })?;
    let new_version = parse_flag(args, "--new-version").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --new-version")
    })?;
    // NSIS 钩子持有排他锁；这里不重复获取，只核对状态并写回切换记录。
    // 安装器进程外仍有 NSIS 负责恢复旧版并校验；这里失败时不尝试覆盖正在运行的自身 exe，
    // 只保留 replacing 状态交给安装钩子按完整资源集 robocopy 回滚，避免自替换失败掩盖原变量。
    let committed = verify_and_record_update_inner(
        &maintenance_root,
        &install_dir,
        &maintenance_id,
        &new_version,
        |dir| {
            for required in ["nbot-desktop.exe", "worker/node.exe", "worker/worker.mjs", "worker/bundle-manifest.json"] {
                if !dir.join(required).is_file() {
                    return Err(format!("缺少随包资源：{required}"));
                }
            }
            crate::worker_supervisor::verify_bundled_resources_at(dir)
                .map_err(|error| error.repair_detail())?;
            // 能力标记写入后新资源集才完整包含它，供下次更新旧版快照与回执能力判定。
            write_capability_marker(dir, &new_version).map_err(|error| error.detail)?;
            Ok(())
        },
        false,
    )?;
    let _ = committed;
    Ok(())
}

fn cli_recover(args: &[OsString]) -> Result<(), MaintenanceError> {
    let maintenance_root = PathBuf::from(parse_flag(args, "--maintenance-root").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --maintenance-root")
    })?);
    let install_dir = PathBuf::from(parse_flag(args, "--install-dir").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --install-dir")
    })?);
    let lock = acquire_maintenance_lock(&maintenance_root)?;
    let _ = recover_interrupted_update(&lock, &maintenance_root, &install_dir)?;
    Ok(())
}

fn cli_prepare_root(args: &[OsString]) -> Result<(), MaintenanceError> {
    let product = PathBuf::from(parse_flag(args, "--product-root").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --product-root")
    })?);
    let maintenance = PathBuf::from(parse_flag(args, "--maintenance-root").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --maintenance-root")
    })?);
    prepare_private_root(&product, &maintenance)
}

fn cli_validate_state(args: &[OsString]) -> Result<(), MaintenanceError> {
    let maintenance_root = PathBuf::from(parse_flag(args, "--maintenance-root").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --maintenance-root")
    })?);
    let install_dir = PathBuf::from(parse_flag(args, "--install-dir").ok_or_else(|| {
        MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --install-dir")
    })?);
    let record = validate_switch_state_for_recovery(&maintenance_root, &install_dir)?;
    match record {
        Some(record) => println!(
            "state={} mode={} maintenanceId={} targetDir={}",
            record.state.as_str(),
            record.mode.as_str(),
            record.maintenance_id,
            record.target_dir.as_deref().unwrap_or("-")
        ),
        None => println!("state=none"),
    }
    Ok(())
}

fn required_flag(args: &[OsString], name: &str) -> Result<String, MaintenanceError> {
    parse_flag(args, name).ok_or_else(|| {
        MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            format!("缺少 {name}"),
        )
    })
}

/// 阶段 A 校验器：新主程序 + 3 个 worker 核心文件 + manifest 404 清单逐文件摘要 + 维护能力标记。
/// 仅写入/刷新新版本能力标记（属于新安装内容，失败回滚时随旧版一起恢复/清除），不写系统登记或 committed。
fn validate_new_install_tree(dir: &Path, new_version: &str) -> Result<(), String> {
    for required in [
        "nbot-desktop.exe",
        "worker/node.exe",
        "worker/worker.mjs",
        "worker/bundle-manifest.json",
    ] {
        let metadata = fs::metadata(dir.join(required))
            .map_err(|_| format!("缺少随包资源：{required}"))?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(format!("随包资源无效或为空：{required}"));
        }
    }
    crate::worker_supervisor::verify_bundled_resources_at(dir)
        .map_err(|error| error.repair_detail())?;
    write_capability_marker(dir, new_version).map_err(|error| error.detail)?;
    let marker = fs::read_to_string(dir.join(CAPABILITY_MARKER_FILE))
        .map_err(|error| format!("读取维护能力标记失败：{error}"))?;
    if !marker.contains(&format!("version={new_version}\n")) {
        return Err("维护能力标记版本与新版本不一致".to_string());
    }
    Ok(())
}

/// CLI `validate-install`：0=校验通过；2=校验失败且已完整回滚；3=前置/回滚失败（现场保留）。
fn cli_validate_install(args: &[OsString]) -> i32 {
    let result = (|| -> Result<(), MaintenanceError> {
        let maintenance_root = PathBuf::from(required_flag(args, "--maintenance-root")?);
        let install_dir = PathBuf::from(required_flag(args, "--install-dir")?);
        let maintenance_id = required_flag(args, "--maintenance-id")?;
        let new_version = required_flag(args, "--new-version")?;
        let _ = validate_install_update(
            &maintenance_root,
            &install_dir,
            &maintenance_id,
            &new_version,
            |dir| validate_new_install_tree(dir, &new_version),
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[nbot-maintenance] {}", error);
            if error.kind == MaintenanceErrorKind::VerificationFailed {
                2
            } else {
                3
            }
        }
    }
}

/// CLI `commit-install`：0=登记回读一致且已持久化 committed；2=失败（状态未提交，由钩子补偿回滚）。
fn cli_commit_install(args: &[OsString]) -> i32 {
    let result = (|| -> Result<(), MaintenanceError> {
        let maintenance_root = PathBuf::from(required_flag(args, "--maintenance-root")?);
        let install_dir = PathBuf::from(required_flag(args, "--install-dir")?);
        let maintenance_id = required_flag(args, "--maintenance-id")?;
        let new_version = required_flag(args, "--new-version")?;
        let _ = commit_install_update(
            &maintenance_root,
            &install_dir,
            &maintenance_id,
            &new_version,
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[nbot-maintenance] {}", error);
            2
        }
    }
}

/// CLI `rollback-install`：0=已按记录恢复原状态并删除切换记录；2=失败（保留恢复副本与记录）。
fn cli_rollback_install(args: &[OsString]) -> i32 {
    let result = (|| -> Result<(), MaintenanceError> {
        let maintenance_root = PathBuf::from(required_flag(args, "--maintenance-root")?);
        let install_dir = PathBuf::from(required_flag(args, "--install-dir")?);
        let maintenance_id = required_flag(args, "--maintenance-id")?;
        let new_version = required_flag(args, "--new-version")?;
        let detail = parse_flag(args, "--detail").unwrap_or_else(|| "rollback-install".to_string());
        let _ = rollback_install_update(
            &maintenance_root,
            &install_dir,
            &maintenance_id,
            &new_version,
            &detail,
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[nbot-maintenance] {}", error);
            2
        }
    }
}

fn run_cli(args: &[OsString]) -> i32 {
    let Some(subcommand) = args.first().map(|arg| arg.to_string_lossy().into_owned()) else {
        eprintln!("[nbot-maintenance] 缺少子命令");
        return 2;
    };
    match subcommand.as_str() {
        "validate-install" => return cli_validate_install(args),
        "commit-install" => return cli_commit_install(args),
        "rollback-install" => return cli_rollback_install(args),
        _ => {}
    }
    let result = match subcommand.as_str() {
        "prepare-root" => cli_prepare_root(args),
        "validate-state" => cli_validate_state(args),
        "snapshot" => cli_snapshot(args),
        "verify-restore" => cli_verify_restore(args),
        "verify-and-record" => cli_verify_and_record(args),
        "recover" => cli_recover(args),
        "purge-uninstall" => parse_flag(args, "--local-app-data-root")
            .ok_or_else(|| MaintenanceError::new(MaintenanceErrorKind::InvalidState, "缺少 --local-app-data-root"))
            .and_then(|root| purge_desktop_product_data(Path::new(&root)).map(|_| ())),
        other => Err(MaintenanceError::new(
            MaintenanceErrorKind::InvalidState,
            format!("未知维护子命令：{other}"),
        )),
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[nbot-maintenance] {}", error);
            2
        }
    }
}

/// 若当前进程带 `--nbot-maintenance` 参数则在进入 Tauri 前执行维护子命令并返回退出码。
pub fn try_run_cli() -> Option<i32> {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let position = args
        .iter()
        .position(|arg| arg.to_string_lossy() == "--nbot-maintenance")?;
    Some(run_cli(&args[position + 1..]))
}
