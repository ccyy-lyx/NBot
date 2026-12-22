//! Windows 单一 Job 对象与本机进程整理（事项 74 · M1/S3）
//! 职责：
//! 1. 创建仅壳持有关闭权的单一 Windows Job（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），禁 breakaway；
//! 2. `CREATE_SUSPENDED` 挂起创建托管 Worker，分配进 Job 成功后才恢复执行；
//! 3. 通过 `TerminateJobObject` + 活动进程计数确认，完整回收托管进程树，不按进程名误杀独立 CLI Worker。
//! 约束：只回收分配进本 Job 的进程；子进程句柄与 Job 句柄都不进入继承列表，私有管道才允许继承。

use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Job/进程相关错误分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobErrorKind {
    Unsupported,
    CreateJob,
    SetInfo,
    CreatePipe,
    ConfigureProcess,
    CreateProcess,
    Assign,
    Resume,
    Terminate,
    Query,
    ResolveExecutable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobError {
    pub kind: JobErrorKind,
    pub detail: String,
}

impl JobError {
    fn new(kind: JobErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for JobError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "本机进程托管失败（{:?}）：{}", self.kind, self.detail)
    }
}

impl std::error::Error for JobError {}

/// 托管 Worker 启动规格：显式可执行文件、参数与完整环境变量（由调用方按白名单构造）。
#[derive(Debug, Clone)]
pub struct SpawnSpec {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub current_dir: Option<PathBuf>,
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::io::{FromRawHandle, RawHandle};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Pipes::CreatePipe;
    use windows::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, ResumeThread, TerminateProcess,
        UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, STARTUPINFOW,
    };
    use windows::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};

    struct OwnedHandle(HANDLE);

    impl OwnedHandle {
        fn new(handle: HANDLE) -> Self {
            Self(handle)
        }

        fn get(&self) -> HANDLE {
            self.0
        }

        fn into_raw(self) -> HANDLE {
            let handle = self.0;
            std::mem::forget(self);
            handle
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    /// 单一 Windows Job 对象：`KILL_ON_JOB_CLOSE` 且不启用任何 breakaway 标志。
    pub struct JobObject {
        handle: OwnedHandle,
    }

    // 内核 HANDLE 本身可在多个线程安全使用；关闭只发生在本对象 Drop 时。
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn new() -> Result<Self, JobError> {
            unsafe {
                let raw = CreateJobObjectW(None, PCWSTR::null()).map_err(|error| {
                    JobError::new(
                        JobErrorKind::CreateJob,
                        format!("创建 Job 对象失败（Win32 {}）", error.code().0),
                    )
                })?;
                let handle = OwnedHandle::new(raw);
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    handle.get(),
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .map_err(|error| {
                    JobError::new(
                        JobErrorKind::SetInfo,
                        format!("配置 Job 关闭即终止失败（Win32 {}）", error.code().0),
                    )
                })?;
                Ok(Self { handle })
            }
        }

        /// Job 句柄是否不可继承（仅壳持有关闭权，禁止后代继承 Job 句柄）。
        pub fn is_handle_inheritable(&self) -> Result<bool, JobError> {
            let mut flags: u32 = 0;
            unsafe {
                windows::Win32::Foundation::GetHandleInformation(self.handle.get(), &mut flags)
                    .map_err(|error| {
                        JobError::new(
                            JobErrorKind::Query,
                            format!("读取 Job 句柄属性失败（Win32 {}）", error.code().0),
                        )
                    })?;
            }
            Ok(flags & HANDLE_FLAG_INHERIT.0 != 0)
        }

        /// 当前仍在 Job 中活动的进程数量（含已启动的子孙进程）。
        pub fn active_processes(&self) -> Result<u32, JobError> {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            unsafe {
                QueryInformationJobObject(
                    Some(self.handle.get()),
                    JobObjectBasicAccountingInformation,
                    &mut info as *mut _ as *mut c_void,
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    None,
                )
                .map_err(|error| {
                    JobError::new(
                        JobErrorKind::Query,
                        format!("查询 Job 活动进程失败（Win32 {}）", error.code().0),
                    )
                })?;
            }
            Ok(info.ActiveProcesses)
        }

        /// 强制终止 Job 内全部进程（只影响本 Job 托管的树）。
        pub fn terminate(&self) -> Result<(), JobError> {
            unsafe {
                TerminateJobObject(self.handle.get(), 137).map_err(|error| {
                    JobError::new(
                        JobErrorKind::Terminate,
                        format!("终止 Job 进程树失败（Win32 {}）", error.code().0),
                    )
                })
            }
        }

        /// 轮询等待 Job 活动进程归零；超时返回 false（句柄关闭时系统仍会因 KILL_ON_JOB_CLOSE 兜底回收）。
        pub fn wait_empty(&self, timeout: Duration) -> bool {
            let deadline = Instant::now() + timeout;
            loop {
                match self.active_processes() {
                    Ok(0) => return true,
                    Ok(_) => {}
                    Err(_) => return false,
                }
                if Instant::now() >= deadline {
                    return false;
                }
                thread::sleep(Duration::from_millis(10));
            }
        }

        fn assign(&self, process: HANDLE) -> Result<(), JobError> {
            unsafe {
                AssignProcessToJobObject(self.handle.get(), process).map_err(|error| {
                    JobError::new(
                        JobErrorKind::Assign,
                        format!("挂起进程分配进 Job 失败（Win32 {}）", error.code().0),
                    )
                })
            }
        }
    }

    /// 已挂起创建、尚未允许执行的进程；仅在分配 Job 成功并显式恢复后才开始运行。
    pub struct SuspendedProcess {
        process: OwnedHandle,
        thread: Option<OwnedHandle>,
        pid: u32,
        stdin: Option<File>,
        stdout: Option<File>,
        stderr: Option<File>,
        assigned: bool,
    }

    impl SuspendedProcess {
        /// 以 `CREATE_SUSPENDED` 创建进程并建立私有继承管道（仅 stdin/stdout/stderr 三根句柄可继承）。
        pub fn spawn(spec: &SpawnSpec) -> Result<Self, JobError> {
            let executable_wide = wide_null(&spec.executable.as_os_str().to_string_lossy());
            let command_line = build_command_line(&spec.executable, &spec.args);
            let mut command_line_wide: Vec<u16> = command_line.encode_utf16().collect();
            command_line_wide.push(0);
            let environment_block = build_environment_block(&spec.env)?;
            let current_dir_wide = spec
                .current_dir
                .as_ref()
                .map(|dir| wide_null(&dir.as_os_str().to_string_lossy()));

            unsafe {
                // 三条私有管道：子进程侧句柄可继承，父进程侧句柄不继承。
                let (stdin_read, stdin_write) = create_pipe()?;
                let (stdout_read, stdout_write) = create_pipe()?;
                let (stderr_read, stderr_write) = create_pipe()?;

                let mut guards = [
                    Some(OwnedHandle::new(stdin_read)),
                    Some(OwnedHandle::new(stdin_write)),
                    Some(OwnedHandle::new(stdout_read)),
                    Some(OwnedHandle::new(stdout_write)),
                    Some(OwnedHandle::new(stderr_read)),
                    Some(OwnedHandle::new(stderr_write)),
                ];
                let inheritable_child_handles = [
                    guards[0].as_ref().unwrap().get(), // stdin read (child)
                    guards[3].as_ref().unwrap().get(), // stdout write (child)
                    guards[5].as_ref().unwrap().get(), // stderr write (child)
                ];
                for handle in inheritable_child_handles {
                    SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT)
                        .map_err(|error| {
                            JobError::new(
                                JobErrorKind::CreatePipe,
                                format!("设置私有管道继承失败（Win32 {}）", error.code().0),
                            )
                        })?;
                }

                // 仅把三根私有管道放进继承列表；Job 句柄与进程/线程句柄不在列表中，子进程无法继承。
                let mut attr_size: usize = 0;
                let _ = InitializeProcThreadAttributeList(None, 1, None, &mut attr_size);
                if attr_size == 0 {
                    return Err(JobError::new(
                        JobErrorKind::ConfigureProcess,
                        "初始化进程属性列表大小失败",
                    ));
                }
                let align = size_of::<usize>();
                let mut attr_buffer = vec![0usize; (attr_size + align - 1) / align];
                let attr_list = LPPROC_THREAD_ATTRIBUTE_LIST(attr_buffer.as_mut_ptr() as *mut c_void);
                InitializeProcThreadAttributeList(Some(attr_list), 1, None, &mut attr_size)
                    .map_err(|error| {
                        JobError::new(
                            JobErrorKind::ConfigureProcess,
                            format!("初始化进程属性列表失败（Win32 {}）", error.code().0),
                        )
                    })?;
                let attr_result = UpdateProcThreadAttribute(
                    attr_list,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    Some(inheritable_child_handles.as_ptr() as *const c_void),
                    size_of::<[HANDLE; 3]>(),
                    None,
                    None,
                );
                if let Err(error) = attr_result {
                    DeleteProcThreadAttributeList(attr_list);
                    return Err(JobError::new(
                        JobErrorKind::ConfigureProcess,
                        format!("设置私有管道继承列表失败（Win32 {}）", error.code().0),
                    ));
                }

                let mut startup = STARTUPINFOEXW::default();
                startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
                startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
                startup.StartupInfo.hStdInput = inheritable_child_handles[0];
                startup.StartupInfo.hStdOutput = inheritable_child_handles[1];
                startup.StartupInfo.hStdError = inheritable_child_handles[2];
                startup.lpAttributeList = attr_list;

                let mut process_info = PROCESS_INFORMATION::default();
                let creation_flags = CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT
                    | CREATE_NO_WINDOW
                    | EXTENDED_STARTUPINFO_PRESENT;
                let current_dir_ptr = match &current_dir_wide {
                    Some(wide) => PCWSTR(wide.as_ptr()),
                    None => PCWSTR::null(),
                };
                let create_result = CreateProcessW(
                    PCWSTR(executable_wide.as_ptr()),
                    Some(PWSTR(command_line_wide.as_mut_ptr())),
                    None,
                    None,
                    true,
                    creation_flags,
                    Some(environment_block.as_ptr() as *const c_void),
                    current_dir_ptr,
                    &startup as *const STARTUPINFOEXW as *const STARTUPINFOW,
                    &mut process_info,
                );
                DeleteProcThreadAttributeList(attr_list);
                create_result.map_err(|error| {
                    JobError::new(
                        JobErrorKind::CreateProcess,
                        format!("挂起创建 Worker 失败（Win32 {}）", error.code().0),
                    )
                })?;

                let process = OwnedHandle::new(process_info.hProcess);
                let thread = OwnedHandle::new(process_info.hThread);
                let pid = process_info.dwProcessId;

                // 父进程侧关闭子端句柄，只保留父端：stdin 写、stdout 读、stderr 读。
                drop(guards[0].take()); // stdin read (child)
                drop(guards[3].take()); // stdout write (child)
                drop(guards[5].take()); // stderr write (child)
                let stdin_parent = File::from_raw_handle(
                    guards[1].take().unwrap().into_raw().0 as RawHandle,
                );
                let stdout_parent = File::from_raw_handle(
                    guards[2].take().unwrap().into_raw().0 as RawHandle,
                );
                let stderr_parent = File::from_raw_handle(
                    guards[4].take().unwrap().into_raw().0 as RawHandle,
                );

                Ok(Self {
                    process,
                    thread: Some(thread),
                    pid,
                    stdin: Some(stdin_parent),
                    stdout: Some(stdout_parent),
                    stderr: Some(stderr_parent),
                    assigned: false,
                })
            }
        }

        pub fn pid(&self) -> u32 {
            self.pid
        }

        /// 挂起态分配进 Job；分配失败后上层必须终止未运行子进程。
        pub fn assign_to(&mut self, job: &JobObject) -> Result<(), JobError> {
            job.assign(self.process.get())?;
            self.assigned = true;
            Ok(())
        }

        /// 进程是否仍在运行（挂起时仍视为运行）。
        pub fn is_running(&self) -> Result<bool, JobError> {
            let mut code: u32 = 0;
            unsafe {
                GetExitCodeProcess(self.process.get(), &mut code).map_err(|error| {
                    JobError::new(
                        JobErrorKind::Query,
                        format!("读取挂起进程状态失败（Win32 {}）", error.code().0),
                    )
                })?;
            }
            Ok(code == 259) // STILL_ACTIVE
        }

        /// 恢复挂起线程并接管 Job；必须已先成功分配进 Job。
        pub fn resume(mut self, job: JobObject) -> Result<ManagedWorker, JobError> {
            if !self.assigned {
                self.kill_now();
                return Err(JobError::new(
                    JobErrorKind::Assign,
                    "拒绝在分配进 Job 前恢复子进程",
                ));
            }
            let thread = match self.thread.take() {
                Some(thread) => thread,
                None => {
                    self.kill_now();
                    return Err(JobError::new(
                        JobErrorKind::Resume,
                        "子进程线程句柄缺失",
                    ));
                }
            };
            let resumed = unsafe { ResumeThread(thread.get()) };
            drop(thread);
            if resumed == u32::MAX {
                let code = unsafe { GetLastError() };
                self.kill_now();
                return Err(JobError::new(
                    JobErrorKind::Resume,
                    format!("恢复挂起 Worker 失败（Win32 {}）", code.0),
                ));
            }
            let stderr = self.stderr.take();
            let stderr_drain = stderr.map(spawn_stderr_drain);
            Ok(ManagedWorker {
                job: Arc::new(job),
                process: self.process.take(),
                pid: self.pid,
                stdin: self.stdin.take(),
                stdout: self.stdout.take(),
                stderr_drain,
            })
        }

        /// 创建/分配/恢复任一步失败时立即终止未运行或已挂起的子进程并回收句柄。
        pub fn terminate_suspended(mut self) {
            self.kill_now();
        }

        fn kill_now(&mut self) {
            let process = self.process.take();
            if let Some(process) = process {
                unsafe {
                    let _ = TerminateProcess(process.get(), 1);
                }
                drop(process);
            }
            drop(self.thread.take());
            drop(self.stdin.take());
            drop(self.stdout.take());
            drop(self.stderr.take());
        }
    }

    impl Drop for SuspendedProcess {
        fn drop(&mut self) {
            self.kill_now();
        }
    }

    impl OwnedHandle {
        fn take(&mut self) -> Option<Self> {
            if self.0.is_invalid() {
                None
            } else {
                let handle = self.0;
                self.0 = HANDLE::default();
                Some(OwnedHandle(handle))
            }
        }
    }

    /// 已恢复执行的托管 Worker：独占 Job、进程句柄与父端管道；Drop 时兜底终止整棵进程树。
    pub struct ManagedWorker {
        job: Arc<JobObject>,
        process: Option<OwnedHandle>,
        pid: u32,
        stdin: Option<File>,
        stdout: Option<File>,
        stderr_drain: Option<JoinHandle<()>>,
    }

    unsafe impl Send for ManagedWorker {}
    unsafe impl Sync for ManagedWorker {}

    impl ManagedWorker {
        pub fn pid(&self) -> u32 {
            self.pid
        }

        pub fn job(&self) -> &Arc<JobObject> {
            &self.job
        }

        pub fn take_stdin(&mut self) -> Option<File> {
            self.stdin.take()
        }

        pub fn take_stdout(&mut self) -> Option<File> {
            self.stdout.take()
        }

        /// 当前托管 Job 活动进程数（含孙进程）；进程退出后应为 0。
        pub fn active_processes(&self) -> Result<u32, JobError> {
            self.job.active_processes()
        }

        /// 等待 Worker 主进程退出或超时。
        pub fn wait_for_exit(&self, timeout: Duration) -> bool {
            let Some(process) = self.process.as_ref() else {
                return true;
            };
            let millis = timeout.as_millis().min(u32::MAX as u128) as u32;
            let wait = unsafe { WaitForSingleObject(process.get(), millis) };
            wait == WAIT_OBJECT_0
        }

        pub fn is_process_exited(&self) -> bool {
            self.wait_for_exit(Duration::from_millis(0))
        }

        /// 终止托管进程树并等待归零/主进程退出；只影响本 Job，不影响独立 CLI 进程。
        pub fn terminate_and_wait(&self, timeout: Duration) -> bool {
            let _ = self.job.terminate();
            let deadline = Instant::now() + timeout;
            let mut empty = self.job.wait_empty(timeout);
            if let Some(process) = self.process.as_ref() {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let wait = unsafe {
                    WaitForSingleObject(
                        process.get(),
                        remaining.as_millis().min(u32::MAX as u128) as u32,
                    )
                };
                if wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT {
                    empty = false;
                }
            }
            empty
        }
    }

    impl Drop for ManagedWorker {
        fn drop(&mut self) {
            // 任何异常出口都先终止 Job 内进程树；Job 句柄最终关闭时 KILL_ON_JOB_CLOSE 再兜底一次。
            let _ = self.job.terminate();
            let _ = self.job.wait_empty(Duration::from_millis(200));
            drop(self.process.take());
            drop(self.stdin.take());
            drop(self.stdout.take());
            if let Some(thread) = self.stderr_drain.take() {
                let _ = thread.join();
            }
        }
    }

    fn create_pipe() -> Result<(HANDLE, HANDLE), JobError> {
        let mut read = HANDLE::default();
        let mut write = HANDLE::default();
        unsafe {
            CreatePipe(&mut read, &mut write, None, 0).map_err(|error| {
                JobError::new(
                    JobErrorKind::CreatePipe,
                    format!("创建私有管道失败（Win32 {}）", error.code().0),
                )
            })?;
        }
        Ok((read, write))
    }

    fn wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn build_environment_block(env: &[(String, String)]) -> Result<Vec<u16>, JobError> {
        let mut block: Vec<u16> = Vec::new();
        for (key, value) in env {
            if key.is_empty()
                || key.contains('=')
                || key.contains('\0')
                || value.contains('\0')
            {
                return Err(JobError::new(
                    JobErrorKind::ConfigureProcess,
                    "子进程环境变量名称或值包含非法字符",
                ));
            }
            let entry = format!("{key}={value}");
            block.extend(entry.encode_utf16());
            block.push(0);
        }
        block.push(0);
        Ok(block)
    }

    /// 按 Windows 命令行引用规则拼接 argv（仅供 CreateProcessW 使用，不含任何凭证）。
    fn build_command_line(executable: &Path, args: &[String]) -> String {
        let mut parts: Vec<String> = Vec::with_capacity(args.len() + 1);
        parts.push(quote_windows_arg(&executable.as_os_str().to_string_lossy()));
        for arg in args {
            parts.push(quote_windows_arg(arg));
        }
        parts.join(" ")
    }

    fn quote_windows_arg(arg: &str) -> String {
        if !arg.is_empty() && !arg.chars().any(|ch| matches!(ch, ' ' | '\t' | '"' | '\n' | '\u{0b}')) {
            return arg.to_string();
        }
        let mut quoted = String::with_capacity(arg.len() + 2);
        quoted.push('"');
        let mut backslashes = 0usize;
        for ch in arg.chars() {
            match ch {
                '\\' => backslashes += 1,
                '"' => {
                    quoted.extend(std::iter::repeat('\\').take(backslashes * 2 + 1));
                    quoted.push('"');
                    backslashes = 0;
                }
                other => {
                    quoted.extend(std::iter::repeat('\\').take(backslashes));
                    quoted.push(other);
                    backslashes = 0;
                }
            }
        }
        quoted.extend(std::iter::repeat('\\').take(backslashes * 2));
        quoted.push('"');
        quoted
    }

    fn spawn_stderr_drain(mut stderr: File) -> JoinHandle<()> {
        thread::spawn(move || {
            // 只排空不落盘：不把子进程 stderr 原始输出写入日志，避免潜在秘密外泄。
            let mut buffer = [0u8; 4096];
            loop {
                match stderr.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        })
    }

    /// 解析可执行文件：含路径分隔符则直接使用；裸名称按 PATH 与 `.exe` 后缀查找。
    pub fn resolve_executable(program: &str) -> Result<PathBuf, JobError> {
        let candidate = PathBuf::from(program);
        if program.contains('\\') || program.contains('/') {
            if candidate.exists() {
                return Ok(candidate);
            }
            return Err(JobError::new(
                JobErrorKind::ResolveExecutable,
                "指定的 Worker 可执行文件不存在",
            ));
        }
        let mut names = vec![program.to_string()];
        if !program.to_ascii_lowercase().ends_with(".exe") {
            names.push(format!("{program}.exe"));
        }
        let path_var = std::env::var_os("PATH").unwrap_or_default();
        for dir in std::env::split_paths(&path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            for name in &names {
                let full = dir.join(name);
                if full.is_file() {
                    return Ok(full);
                }
            }
        }
        Err(JobError::new(
            JobErrorKind::ResolveExecutable,
            format!("在 PATH 中未找到可执行文件 {program}"),
        ))
    }

    /// 一步完成「建 Job → 挂起创建 → 分配进 Job → 恢复执行」；任一步失败立即终止未运行子进程。
    pub fn spawn_suspended_in_job(spec: &SpawnSpec) -> Result<ManagedWorker, JobError> {
        let job = JobObject::new()?;
        let mut suspended = SuspendedProcess::spawn(spec)?;
        if let Err(error) = suspended.assign_to(&job) {
            suspended.terminate_suspended();
            drop(job);
            return Err(error);
        }
        match suspended.resume(job) {
            Ok(worker) => Ok(worker),
            Err(error) => Err(error),
        }
    }
}

#[cfg(target_os = "windows")]
pub use windows_impl::{
    resolve_executable, spawn_suspended_in_job, JobObject, ManagedWorker, SuspendedProcess,
};

#[cfg(not(target_os = "windows"))]
mod fallback_impl {
    use super::*;

    pub struct JobObject;

    impl JobObject {
        pub fn new() -> Result<Self, JobError> {
            Err(JobError::new(JobErrorKind::Unsupported, "当前平台不支持 Windows Job 对象"))
        }
    }

    pub struct SuspendedProcess;

    pub struct ManagedWorker;

    pub fn resolve_executable(_program: &str) -> Result<PathBuf, JobError> {
        Err(JobError::new(JobErrorKind::Unsupported, "当前平台不支持 Windows 进程托管"))
    }

    pub fn spawn_suspended_in_job(_spec: &SpawnSpec) -> Result<ManagedWorker, JobError> {
        Err(JobError::new(JobErrorKind::Unsupported, "当前平台不支持 Windows Job 对象"))
    }
}

#[cfg(not(target_os = "windows"))]
pub use fallback_impl::{
    resolve_executable, spawn_suspended_in_job, JobObject, ManagedWorker, SuspendedProcess,
};
