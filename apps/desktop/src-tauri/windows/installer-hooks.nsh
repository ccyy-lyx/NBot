; NBot Windows NSIS 安装/更新/卸载维护钩子（事项 74 · M3/S14 / DR-07）
; 顺序：创建并校验产品根/维护目录私有 ACL 与非重解析点 → 取同用户维护锁 → 校验既有切换记录相对路径/快照 →
;       预停旧壳并确认托管 Job 归零与旧壳退出 → 才允许中断恢复、完整备份（逐文件 SHA-256）与替换 →
;       校验新资源并提交或恢复完整旧版；卸载全程持同用户维护锁至主程序、资源与专属资料全部删除后才释放。
; 红线：绝不按进程名结束所有 node.exe；仅核对/停止本产品当前用户安装；不触碰独立 CLI 目录与数据。

!ifndef NBOT_MAINTENANCE_HOOKS
!define NBOT_MAINTENANCE_HOOKS

!ifndef NBOT_PRESTOP_TIMEOUT_MS
  !define NBOT_PRESTOP_TIMEOUT_MS 30000
!endif

; 测试钩子：默认取真实当前用户目录；验证脚本可在包含本文件前定义隔离目录。
!ifndef NBOT_LOCAL_APP_DATA
  !define NBOT_LOCAL_APP_DATA "$LOCALAPPDATA"
!endif
!ifndef NBOT_ROAMING_APP_DATA
  !define NBOT_ROAMING_APP_DATA "$APPDATA"
!endif
!ifndef NBOT_SMPROGRAMS
  !define NBOT_SMPROGRAMS "$SMPROGRAMS"
!endif
!ifndef NBOT_DESKTOP
  !define NBOT_DESKTOP "$DESKTOP"
!endif

!define NBOT_UNINSTALL_PROMPT "卸载将清除本机 NBot 桌面凭证、设备身份与尚未补交的停工记录（这些记录会丢失）。$\r$\n$\r$\n离线也可以卸载；独立命令行 CLI 的配置和目录不受影响。$\r$\n卸载后中枢上的旧设备登记可由主人在其他设备上单独停用。$\r$\n$\r$\n是否继续卸载？"

Var /GLOBAL NBotProductRoot
Var /GLOBAL NBotMaintRoot
Var /GLOBAL NBotMaintTool
Var /GLOBAL NBotStateFile
Var /GLOBAL NBotMaintLockHandle
Var /GLOBAL NBotMaintExe
Var /GLOBAL NBotMaintExeName
Var /GLOBAL NBotMaintWorkerExe
Var /GLOBAL NBotMaintId
Var /GLOBAL NBotMaintMode
Var /GLOBAL NBotOldVersion
Var /GLOBAL NBotNewVersion
Var /GLOBAL NBotPrestopVerified
Var /GLOBAL NBotPrestopTimedOut
Var /GLOBAL NBotWaitStart
Var /GLOBAL NBotReceiptOk
Var /GLOBAL NBotReceiptPid
Var /GLOBAL NBotReceiptManual
Var /GLOBAL NBotCheckPid
Var /GLOBAL NBotProcAlive
Var /GLOBAL NBotWaitPid
Var /GLOBAL NBotPidExited
Var /GLOBAL NBotWaitCount
Var /GLOBAL NBotShellPid
Var /GLOBAL NBotShellRunning
Var /GLOBAL NBotShellTaskRunning
Var /GLOBAL NBotBackupOk
Var /GLOBAL NBotVerifyOk
Var /GLOBAL NBotRollbackOk
Var /GLOBAL NBotSwitchMaintenanceId
Var /GLOBAL NBotSwitchMode
Var /GLOBAL NBotSwitchState
Var /GLOBAL NBotSwitchOldVersion
Var /GLOBAL NBotSwitchNewVersion
Var /GLOBAL NBotSwitchBackupDir
Var /GLOBAL NBotSwitchOldResourcesFile
Var /GLOBAL NBotSwitchNewResourcesFile
Var /GLOBAL NBotSwitchSnapshotMode
Var /GLOBAL NBotInitOk
Var /GLOBAL NBotRootOk
Var /GLOBAL NBotStateReadOk
Var /GLOBAL NBotStateWriteOk
Var /GLOBAL NBotStateValidOk
Var /GLOBAL NBotStateActive
Var /GLOBAL NBotCopyCode
Var /GLOBAL NBotCopyOk
Var /GLOBAL NBotNumInput
Var /GLOBAL NBotNumOk
Var /GLOBAL NBotCheckPath
Var /GLOBAL NBotPathOk
Var /GLOBAL NBotAtomicTarget
Var /GLOBAL NBotAtomicText
Var /GLOBAL NBotAtomicOk
Var /GLOBAL NBotCleanupOk
Var /GLOBAL NBotSwitchFreshDirExisted
Var /GLOBAL NBotAllowPartialOld
Var /GLOBAL NBotRestoreBackupOk
Var /GLOBAL NBotFindHandle
Var /GLOBAL NBotFindName
; 安装阶段 A/B 与系统登记快照/补偿
Var /GLOBAL NBotValidateOk
Var /GLOBAL NBotCommitOk
Var /GLOBAL NBotRegCaptureOk
Var /GLOBAL NBotRegVerifyOk
Var /GLOBAL NBotSnapWriteOk
Var /GLOBAL NBotSnapDirId
Var /GLOBAL NBotSnapState
Var /GLOBAL NBotSnapFile
Var /GLOBAL NBotLineIn
Var /GLOBAL NBotLineOut
Var /GLOBAL NBotRestoreOk
Var /GLOBAL NBotSnapUninstExisted
Var /GLOBAL NBotSnapManuExisted
Var /GLOBAL NBotSnapDisplayName
Var /GLOBAL NBotSnapDisplayIcon
Var /GLOBAL NBotSnapDisplayVersion
Var /GLOBAL NBotSnapPublisher
Var /GLOBAL NBotSnapInstallLocation
Var /GLOBAL NBotSnapUninstallString
Var /GLOBAL NBotSnapMainBinaryName
Var /GLOBAL NBotSnapEstimatedSize
Var /GLOBAL NBotSnapNoModify
Var /GLOBAL NBotSnapNoRepair
Var /GLOBAL NBotSnapUrlInfoAbout
Var /GLOBAL NBotSnapUrlUpdateInfo
Var /GLOBAL NBotSnapHelpLink
Var /GLOBAL NBotSnapManuDefault
Var /GLOBAL NBotSnapStartMenuExisted
Var /GLOBAL NBotSnapDesktopExisted
Var /GLOBAL NBotSnapStartMenuPath
Var /GLOBAL NBotSnapDesktopPath
Var /GLOBAL NBotRsvKey
Var /GLOBAL NBotRsvName
Var /GLOBAL NBotRsvValue

; 同一套维护操作同时生成安装器函数与卸载器（un.）函数；两处运行时互不共享栈。
!macro NBot_DefineOps P S

; 基础建目录（卸载器用；安装器使用 NBotPrepareRoot 由私有 ACL 工具创建并校验）。
Function ${P}NBotInit
  StrCpy $NBotInitOk 0
  StrCpy $NBotCheckPath "$NBotProductRoot"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_init_root1 NBot_${S}_init_done
NBot_${S}_init_root1:
  CreateDirectory "$NBotProductRoot"
  StrCpy $NBotCheckPath "$NBotProductRoot"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_init_check2 NBot_${S}_init_done
NBot_${S}_init_check2:
  StrCpy $NBotCheckPath "$NBotMaintRoot"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_init_root2 NBot_${S}_init_done
NBot_${S}_init_root2:
  CreateDirectory "$NBotMaintRoot"
  StrCpy $NBotCheckPath "$NBotMaintRoot"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_init_ok NBot_${S}_init_done
NBot_${S}_init_ok:
  StrCpy $NBotInitOk 1
NBot_${S}_init_done:
FunctionEnd

; 安装器：用新版本自带维护工具的 prepare-root 创建/校验产品根与维护目录（非重解析点、仅当前用户私有 ACL）。
Function ${P}NBotPrepareRoot
  Push $0
  Push $1
  StrCpy $NBotRootOk 0
  StrCmp $NBotMaintTool "" NBot_${S}_pr_done
  IfFileExists "$NBotMaintTool" NBot_${S}_pr_run NBot_${S}_pr_done
NBot_${S}_pr_run:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance prepare-root --product-root "$NBotProductRoot" --maintenance-root "$NBotMaintRoot"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_pr_ok NBot_${S}_pr_done
NBot_${S}_pr_ok:
  StrCpy $NBotRootOk 1
NBot_${S}_pr_done:
  Pop $1
  Pop $0
FunctionEnd

; 已有路径安全性检查：不存在视为可创建；存在则必须是真实目录且非重解析点。
Function ${P}NBotCheckDirSafe
  Push $0
  Push $1
  StrCpy $NBotPathOk 1
  System::Call 'kernel32::GetFileAttributesW(w "$NBotCheckPath") i .r0'
  StrCmp $0 "-1" NBot_${S}_cds_done
  StrCmp $0 "4294967295" NBot_${S}_cds_done
  IntOp $1 $0 & 0x400
  IntCmp $1 0 NBot_${S}_cds_dir NBot_${S}_cds_bad NBot_${S}_cds_bad
NBot_${S}_cds_dir:
  IntOp $1 $0 & 0x10
  IntCmp $1 0 NBot_${S}_cds_bad NBot_${S}_cds_done NBot_${S}_cds_done
NBot_${S}_cds_bad:
  StrCpy $NBotPathOk 0
NBot_${S}_cds_done:
  Pop $1
  Pop $0
FunctionEnd

; 存在路径不得是重解析点（文件或目录均可，不存在视为通过）。
Function ${P}NBotCheckPathNoReparse
  Push $0
  StrCpy $NBotPathOk 1
  System::Call 'kernel32::GetFileAttributesW(w "$NBotCheckPath") i .r0'
  StrCmp $0 "-1" NBot_${S}_cnr_done
  StrCmp $0 "4294967295" NBot_${S}_cnr_done
  IntOp $0 $0 & 0x400
  IntCmp $0 0 NBot_${S}_cnr_done NBot_${S}_cnr_bad NBot_${S}_cnr_bad
NBot_${S}_cnr_bad:
  StrCpy $NBotPathOk 0
NBot_${S}_cnr_done:
  Pop $0
FunctionEnd

; CreateFileW(share=0) 作为当前用户排他维护锁；允许自身 DELETE 标记以便卸载在持锁下清理锁文件。
; 进程异常退出由内核释放句柄。
Function ${P}NBotAcquireLock
  Push $0
  Push $1
  StrCpy $NBotMaintLockHandle ""
  System::Call 'kernel32::CreateFileW(w "$NBotMaintRoot\maintenance.lock", i 0xC0010000, i 4, p 0, i 4, i 128, p 0) p .r0'
  StrCmp $0 "-1" NBot_${S}_lock_busy
  StrCmp $0 "0" NBot_${S}_lock_busy
  StrCpy $NBotMaintLockHandle $0
  Goto NBot_${S}_lock_done
NBot_${S}_lock_busy:
  StrCpy $NBotMaintLockHandle ""
NBot_${S}_lock_done:
  Pop $1
  Pop $0
FunctionEnd

Function ${P}NBotReleaseLock
  Push $0
  StrCmp $NBotMaintLockHandle "" NBot_${S}_rel_done
  StrCpy $0 $NBotMaintLockHandle
  System::Call 'kernel32::CloseHandle(p $0)'
  StrCpy $NBotMaintLockHandle ""
NBot_${S}_rel_done:
  Pop $0
FunctionEnd

Function ${P}NBotNewId
  Push $0
  Push $1
  System::Call 'kernel32::GetTickCount() i .r0'
  System::Call 'kernel32::GetCurrentProcessId() i .r1'
  IntFmt $0 "%08X" $0
  IntFmt $1 "%04X" $1
  StrCpy $NBotMaintId "00000000-0000-4000-8000-$0$1"
  Pop $1
  Pop $0
FunctionEnd

; 通用原子写：临时文件 → 写错误检查 → 回读非空 → MoveFileExW 写穿透替换。
; 输入：$NBotAtomicTarget（目标路径）、$NBotAtomicText（完整内容）；输出：$NBotAtomicOk。
Function ${P}NBotWriteTextAtomic
  Push $0
  Push $1
  Push $2
  StrCpy $NBotAtomicOk 0
  StrCpy $1 "$NBotAtomicTarget.tmp"
  Delete "$1"
  ClearErrors
  FileOpen $0 "$1" w
  IfErrors NBot_${S}_aw_done
  FileWrite $0 "$NBotAtomicText"
  IfErrors NBot_${S}_aw_fail_close
  FileClose $0
  Goto NBot_${S}_aw_verify
NBot_${S}_aw_fail_close:
  FileClose $0
  Goto NBot_${S}_aw_fail
NBot_${S}_aw_verify:
  ClearErrors
  FileOpen $0 "$1" r
  IfErrors NBot_${S}_aw_fail
  FileRead $0 $2
  FileClose $0
  StrCmp $2 "" NBot_${S}_aw_fail NBot_${S}_aw_commit
NBot_${S}_aw_commit:
  System::Call 'kernel32::MoveFileExW(w "$1", w "$NBotAtomicTarget", i 0x9) i .r0'
  IntCmp $0 0 NBot_${S}_aw_fail NBot_${S}_aw_ok NBot_${S}_aw_ok
NBot_${S}_aw_ok:
  StrCpy $NBotAtomicOk 1
  Goto NBot_${S}_aw_done
NBot_${S}_aw_fail:
  Delete "$1"
NBot_${S}_aw_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function ${P}NBotWritePrestopReq
  StrCpy $NBotAtomicTarget "$NBotMaintRoot\prestop-request.ini"
  StrCpy $NBotAtomicText "maintenanceId=$NBotMaintId$\r$\nmode=$NBotMaintMode$\r$\nrequestedAtMs=0$\r$\n"
  Call ${P}NBotWriteTextAtomic
FunctionEnd

; 写停机回执：shellPid=0000000000 表示安装器已确认旧壳未运行或旧版人工确认已清空。
Function ${P}NBotWriteReceipt
  StrCpy $NBotAtomicTarget "$NBotMaintRoot\prestop-receipt.ini"
  StrCpy $NBotAtomicText "maintenanceId=$NBotMaintId$\r$\nmode=$NBotMaintMode$\r$\nshellPid=0000000000$\r$\nhostedProcesses=0$\r$\njobReaped=1$\r$\nexitDispatched=1$\r$\nmanualConfirmation=$NBotReceiptManual$\r$\ncompletedAtMs=0$\r$\n"
  Call ${P}NBotWriteTextAtomic
FunctionEnd

; 解析壳写入的预停回执，必须与本维护号匹配、托管子孙为 0、Job 已回收且已派发退出。
Function ${P}NBotParseReceipt
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  StrCpy $NBotReceiptOk 0
  StrCpy $NBotReceiptPid 0
  ClearErrors
  FileOpen $0 "$NBotMaintRoot\prestop-receipt.ini" r
  IfErrors NBot_${S}_parse_done
  FileRead $0 $1
  FileRead $0 $2
  FileRead $0 $3
  FileRead $0 $4
  FileRead $0 $5
  FileRead $0 $6
  FileRead $0 $7
  FileClose $0
  StrCpy $8 $1 14
  StrCmp $8 "maintenanceId=" NBot_${S}_parse_id 0
  Goto NBot_${S}_parse_done
NBot_${S}_parse_id:
  StrCpy $8 $1 36 14
  StrCmp $8 "$NBotMaintId" 0 NBot_${S}_parse_done
  StrCpy $8 $3 9
  StrCmp $8 "shellPid=" 0 NBot_${S}_parse_done
  StrCpy $NBotReceiptPid $3 10 9
  IntOp $NBotReceiptPid $NBotReceiptPid + 0
  StrCpy $8 $4 17
  StrCmp $8 "hostedProcesses=0" 0 NBot_${S}_parse_done
  StrCpy $8 $5 11
  StrCmp $8 "jobReaped=1" 0 NBot_${S}_parse_done
  StrCpy $8 $6 16
  StrCmp $8 "exitDispatched=1" 0 NBot_${S}_parse_done
  StrCpy $8 $7 20
  StrCmp $8 "manualConfirmation=0" 0 NBot_${S}_parse_done
  StrCpy $NBotReceiptOk 1
NBot_${S}_parse_done:
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 进程是否仍存活（SYNCHRONIZE 等 0ms；找不到进程视为已退出）。
Function ${P}NBotProcessAlive
  Push $0
  Push $1
  StrCpy $NBotProcAlive 0
  IntCmp $NBotCheckPid 0 NBot_${S}_alive_done NBot_${S}_alive_done NBot_${S}_alive_check
NBot_${S}_alive_check:
  System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i $NBotCheckPid) p .r0'
  StrCmp $0 "0" NBot_${S}_alive_done
  StrCmp $0 "-1" NBot_${S}_alive_done
  System::Call 'kernel32::WaitForSingleObject(p $0, i 0) i .r1'
  System::Call 'kernel32::CloseHandle(p $0)'
  IntCmp $1 258 NBot_${S}_alive_yes NBot_${S}_alive_done NBot_${S}_alive_done
NBot_${S}_alive_yes:
  StrCpy $NBotProcAlive 1
NBot_${S}_alive_done:
  Pop $1
  Pop $0
FunctionEnd

; 等待旧壳进程退出（单次最多 5 秒；整体由 NBotPrestopOldTree 截止时间约束）。
Function ${P}NBotWaitPidExit
  Push $0
  Push $1
  StrCpy $NBotPidExited 0
  IntCmp $NBotWaitPid 0 NBot_${S}_exit_gone NBot_${S}_exit_gone NBot_${S}_exit_check
NBot_${S}_exit_check:
  System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i $NBotWaitPid) p .r0'
  StrCmp $0 "0" NBot_${S}_exit_gone
  StrCmp $0 "-1" NBot_${S}_exit_gone
  System::Call 'kernel32::WaitForSingleObject(p $0, i 5000) i .r1'
  System::Call 'kernel32::CloseHandle(p $0)'
  IntCmp $1 0 NBot_${S}_exit_gone NBot_${S}_exit_done NBot_${S}_exit_done
NBot_${S}_exit_gone:
  StrCpy $NBotPidExited 1
NBot_${S}_exit_done:
  Pop $1
  Pop $0
FunctionEnd

; 仅用于旧版无回执路径的“是否仍在运行”核对（不结束任何进程、不按 node 进程名操作）。
Function ${P}NBotTasklistFindShell
  Push $0
  Push $1
  StrCpy $NBotShellTaskRunning 0
  nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq $NBotMaintExeName" /NH | findstr /I /C:"$NBotMaintExeName"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_task_yes NBot_${S}_task_done
NBot_${S}_task_yes:
  StrCpy $NBotShellTaskRunning 1
NBot_${S}_task_done:
  Pop $1
  Pop $0
FunctionEnd

Function ${P}NBotIsShellRunning
  Push $0
  StrCpy $NBotShellPid 0
  StrCpy $NBotShellRunning 0
  ClearErrors
  FileOpen $0 "$NBotMaintRoot\shell-runtime.pid" r
  IfErrors NBot_${S}_isshell_done
  FileRead $0 $NBotShellPid
  FileClose $0
  IntOp $NBotShellPid $NBotShellPid + 0
  StrCmp $NBotShellPid "0" NBot_${S}_isshell_done
  StrCpy $NBotCheckPid $NBotShellPid
  Call ${P}NBotProcessAlive
  StrCmp $NBotProcAlive "1" NBot_${S}_isshell_yes NBot_${S}_isshell_done
NBot_${S}_isshell_yes:
  StrCpy $NBotShellRunning 1
NBot_${S}_isshell_done:
  Pop $0
FunctionEnd

; 预停整体超时判定（含等待回执与等待旧壳退出）。
Function ${P}NBotCheckPrestopTimeout
  Push $0
  StrCpy $NBotPrestopTimedOut 0
  System::Call 'kernel32::GetTickCount() i .r0'
  IntOp $0 $0 - $NBotWaitStart
  IntCmpU $0 ${NBOT_PRESTOP_TIMEOUT_MS} NBot_${S}_pto_yes NBot_${S}_pto_done NBot_${S}_pto_yes
NBot_${S}_pto_yes:
  StrCpy $NBotPrestopTimedOut 1
NBot_${S}_pto_done:
  Pop $0
FunctionEnd

; 预停旧壳：新版必须有同用户维护回执且旧壳已退出；旧版缺回执时提示主人彻底退出并核对已清空。
; 等待期间小于上限必须继续 Sleep 250 轮询；超时失败清理残留预停请求，避免旧壳随后误退。
Function ${P}NBotPrestopOldTree
  StrCpy $NBotPrestopVerified 0
  StrCpy $NBotPrestopTimedOut 0
  System::Call 'kernel32::GetTickCount() i .r0'
  StrCpy $NBotWaitStart $0
  Call ${P}NBotIsShellRunning
  IfFileExists "$NBotMaintExe" NBot_${S}_presto_decide NBot_${S}_presto_no_exe
NBot_${S}_presto_no_exe:
  StrCmp $NBotShellRunning "1" NBot_${S}_presto_decide NBot_${S}_presto_not_running
NBot_${S}_presto_decide:
  IfFileExists "$INSTDIR\maintenance-capability" NBot_${S}_presto_capable NBot_${S}_presto_legacy
NBot_${S}_presto_capable:
  StrCmp $NBotShellRunning "1" NBot_${S}_presto_waiting NBot_${S}_presto_not_running
NBot_${S}_presto_not_running:
  StrCpy $NBotReceiptManual 0
  Call ${P}NBotWriteReceipt
  StrCmp $NBotAtomicOk "1" NBot_${S}_presto_notrunning_ok NBot_${S}_presto_done
NBot_${S}_presto_notrunning_ok:
  StrCpy $NBotPrestopVerified 1
  Goto NBot_${S}_presto_done
NBot_${S}_presto_waiting:
  Delete "$NBotMaintRoot\prestop-request.ini"
  Delete "$NBotMaintRoot\prestop-receipt.ini"
  Call ${P}NBotWritePrestopReq
  StrCmp $NBotAtomicOk "1" NBot_${S}_presto_loop NBot_${S}_presto_done
NBot_${S}_presto_loop:
  IfFileExists "$NBotMaintRoot\prestop-receipt.ini" NBot_${S}_presto_read NBot_${S}_presto_check_timeout
NBot_${S}_presto_read:
  Call ${P}NBotParseReceipt
  StrCmp $NBotReceiptOk "1" NBot_${S}_presto_exit NBot_${S}_presto_check_timeout
NBot_${S}_presto_exit:
  StrCpy $NBotWaitPid $NBotReceiptPid
  Call ${P}NBotWaitPidExit
  StrCmp $NBotPidExited "1" NBot_${S}_presto_ok NBot_${S}_presto_check_timeout
NBot_${S}_presto_ok:
  StrCpy $NBotPrestopVerified 1
  Delete "$NBotMaintRoot\prestop-request.ini"
  Goto NBot_${S}_presto_done
NBot_${S}_presto_check_timeout:
  Call ${P}NBotCheckPrestopTimeout
  StrCmp $NBotPrestopTimedOut "1" NBot_${S}_presto_timeout NBot_${S}_presto_delay
NBot_${S}_presto_delay:
  Sleep 250
  Goto NBot_${S}_presto_loop
NBot_${S}_presto_timeout:
  Delete "$NBotMaintRoot\prestop-request.ini"
  Delete "$NBotMaintRoot\prestop-receipt.ini"
  Goto NBot_${S}_presto_done
NBot_${S}_presto_legacy:
  IfSilent NBot_${S}_presto_legacy_check
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "检测到旧版 NBot 无法返回可靠停机回执。请先彻底退出旧版 NBot 及随包本地代理进程，并确认任务管理器中没有旧进程后点击“确定”继续；点击“取消”将中止安装。" IDOK NBot_${S}_presto_legacy_check IDCANCEL NBot_${S}_presto_done
NBot_${S}_presto_legacy_check:
  Call ${P}NBotTasklistFindShell
  StrCmp $NBotShellTaskRunning "1" NBot_${S}_presto_legacy_running NBot_${S}_presto_legacy_clear
NBot_${S}_presto_legacy_running:
  MessageBox MB_ICONSTOP "旧版 NBot 仍在运行。请彻底退出后重试。"
  Goto NBot_${S}_presto_done
NBot_${S}_presto_legacy_clear:
  Sleep 1000
  StrCpy $NBotReceiptManual 1
  Call ${P}NBotWriteReceipt
  StrCmp $NBotAtomicOk "1" NBot_${S}_presto_legacy_ok NBot_${S}_presto_done
NBot_${S}_presto_legacy_ok:
  StrCpy $NBotPrestopVerified 1
NBot_${S}_presto_done:
FunctionEnd

Function ${P}NBotCleanupPrestopFiles
  Delete "$NBotMaintRoot\prestop-request.ini"
  Delete "$NBotMaintRoot\prestop-receipt.ini"
FunctionEnd

; 写持久版本切换记录：先写同目录临时文件并核对错误/回读关键字段，再 MoveFileExW 写穿透原子替换。
Function ${P}NBotWriteState
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $NBotStateWriteOk 0
  StrCpy $1 "$NBotMaintRoot\switch-state.ini.tmp"
  Delete "$1"
  ClearErrors
  FileOpen $0 "$1" w
  IfErrors NBot_${S}_ws_done
  FileWrite $0 "maintenanceId=$NBotSwitchMaintenanceId$\r$\n"
  FileWrite $0 "mode=$NBotSwitchMode$\r$\n"
  FileWrite $0 "state=$NBotSwitchState$\r$\n"
  FileWrite $0 "oldVersion=$NBotSwitchOldVersion$\r$\n"
  FileWrite $0 "newVersion=$NBotSwitchNewVersion$\r$\n"
  FileWrite $0 "backupDir=$NBotSwitchBackupDir$\r$\n"
  FileWrite $0 "oldResourcesFile=$NBotSwitchOldResourcesFile$\r$\n"
  FileWrite $0 "newResourcesFile=$NBotSwitchNewResourcesFile$\r$\n"
  FileWrite $0 "snapshotMode=$NBotSwitchSnapshotMode$\r$\n"
  FileWrite $0 "freshDirExisted=$NBotSwitchFreshDirExisted$\r$\n"
  FileWrite $0 "oldFileCount=$\r$\n"
  FileWrite $0 "oldTotalBytes=$\r$\n"
  FileWrite $0 "startedAtMs=0$\r$\n"
  FileWrite $0 "completedAtMs=$\r$\n"
  IfErrors NBot_${S}_ws_close_fail
  FileClose $0
  Goto NBot_${S}_ws_verify
NBot_${S}_ws_close_fail:
  FileClose $0
  Goto NBot_${S}_ws_fail
NBot_${S}_ws_verify:
  StrCpy $3 "$NBotSwitchMaintenanceId"
  StrCpy $4 "$NBotSwitchState"
  StrCpy $5 "$NBotSwitchNewVersion"
  StrCpy $2 "$NBotStateFile"
  StrCpy $NBotStateFile "$1"
  Call ${P}NBotLoadState
  StrCpy $NBotStateFile "$2"
  StrCmp $NBotStateReadOk "1" NBot_${S}_ws_check NBot_${S}_ws_fail
NBot_${S}_ws_check:
  StrCmp $NBotSwitchMaintenanceId "$3" 0 NBot_${S}_ws_fail
  StrCmp $NBotSwitchState "$4" 0 NBot_${S}_ws_fail
  StrCmp $NBotSwitchNewVersion "$5" 0 NBot_${S}_ws_fail
  System::Call 'kernel32::MoveFileExW(w "$1", w "$NBotMaintRoot\switch-state.ini", i 0x9) i .r0'
  IntCmp $0 0 NBot_${S}_ws_fail NBot_${S}_ws_ok NBot_${S}_ws_ok
NBot_${S}_ws_ok:
  StrCpy $NBotStateWriteOk 1
  Goto NBot_${S}_ws_done
NBot_${S}_ws_fail:
  Delete "$1"
NBot_${S}_ws_done:
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 读取切换记录；逐行去行尾再按前缀取值。读入后必须通过基本字段校验，否则 $NBotStateReadOk=0。
Function ${P}NBotLoadState
  Push $0
  Push $1
  Push $2
  StrCpy $NBotStateReadOk 0
  StrCpy $NBotSwitchMaintenanceId ""
  StrCpy $NBotSwitchMode ""
  StrCpy $NBotSwitchState ""
  StrCpy $NBotSwitchOldVersion ""
  StrCpy $NBotSwitchNewVersion ""
  StrCpy $NBotSwitchBackupDir ""
  StrCpy $NBotSwitchOldResourcesFile ""
  StrCpy $NBotSwitchNewResourcesFile ""
  StrCpy $NBotSwitchSnapshotMode "legacy"
  StrCpy $NBotSwitchFreshDirExisted ""
  StrCmp $NBotStateFile "" 0 NBot_${S}_load_path_ok
  StrCpy $NBotStateFile "$NBotMaintRoot\switch-state.ini"
NBot_${S}_load_path_ok:
  ClearErrors
  FileOpen $0 "$NBotStateFile" r
  IfErrors NBot_${S}_load_done
NBot_${S}_load_loop:
  ClearErrors
  FileRead $0 $1
  IfErrors NBot_${S}_load_close
  StrCpy $2 $1 1 -1
  StrCmp $2 "$\n" 0 NBot_${S}_load_cr
  StrCpy $1 $1 -1
NBot_${S}_load_cr:
  StrCpy $2 $1 1 -1
  StrCmp $2 "$\r" 0 NBot_${S}_load_fields
  StrCpy $1 $1 -1
NBot_${S}_load_fields:
  StrCpy $2 $1 14
  StrCmp $2 "maintenanceId=" 0 NBot_${S}_load_mode
  StrCpy $NBotSwitchMaintenanceId $1 "" 14
  Goto NBot_${S}_load_loop
NBot_${S}_load_mode:
  StrCpy $2 $1 5
  StrCmp $2 "mode=" 0 NBot_${S}_load_state
  StrCpy $NBotSwitchMode $1 "" 5
  Goto NBot_${S}_load_loop
NBot_${S}_load_state:
  StrCpy $2 $1 6
  StrCmp $2 "state=" 0 NBot_${S}_load_oldv
  StrCpy $NBotSwitchState $1 "" 6
  Goto NBot_${S}_load_loop
NBot_${S}_load_oldv:
  StrCpy $2 $1 11
  StrCmp $2 "oldVersion=" 0 NBot_${S}_load_newv
  StrCpy $NBotSwitchOldVersion $1 "" 11
  Goto NBot_${S}_load_loop
NBot_${S}_load_newv:
  StrCpy $2 $1 11
  StrCmp $2 "newVersion=" 0 NBot_${S}_load_backup
  StrCpy $NBotSwitchNewVersion $1 "" 11
  Goto NBot_${S}_load_loop
NBot_${S}_load_backup:
  StrCpy $2 $1 10
  StrCmp $2 "backupDir=" 0 NBot_${S}_load_oldres
  StrCpy $NBotSwitchBackupDir $1 "" 10
  Goto NBot_${S}_load_loop
NBot_${S}_load_oldres:
  StrCpy $2 $1 17
  StrCmp $2 "oldResourcesFile=" 0 NBot_${S}_load_newres
  StrCpy $NBotSwitchOldResourcesFile $1 "" 17
  Goto NBot_${S}_load_loop
NBot_${S}_load_newres:
  StrCpy $2 $1 17
  StrCmp $2 "newResourcesFile=" 0 NBot_${S}_load_snap
  StrCpy $NBotSwitchNewResourcesFile $1 "" 17
  Goto NBot_${S}_load_loop
NBot_${S}_load_snap:
  StrCpy $2 $1 13
  StrCmp $2 "snapshotMode=" 0 NBot_${S}_load_freshex
  StrCpy $NBotSwitchSnapshotMode $1 "" 13
  Goto NBot_${S}_load_loop
NBot_${S}_load_freshex:
  StrCpy $2 $1 16
  StrCmp $2 "freshDirExisted=" 0 NBot_${S}_load_loop
  StrCpy $NBotSwitchFreshDirExisted $1 "" 16
  Goto NBot_${S}_load_loop
NBot_${S}_load_close:
  FileClose $0
  StrCmp $NBotSwitchMaintenanceId "" NBot_${S}_load_done
  StrCmp $NBotSwitchNewVersion "" NBot_${S}_load_done
  StrCmp $NBotSwitchMode "fresh" NBot_${S}_load_mode_ok
  StrCmp $NBotSwitchMode "update" NBot_${S}_load_mode_ok
  Goto NBot_${S}_load_done
NBot_${S}_load_mode_ok:
  StrCmp $NBotSwitchState "prepared" NBot_${S}_load_state_ok
  StrCmp $NBotSwitchState "replacing" NBot_${S}_load_state_ok
  StrCmp $NBotSwitchState "committed" NBot_${S}_load_state_ok
  StrCmp $NBotSwitchState "rolledBack" NBot_${S}_load_state_ok
  Goto NBot_${S}_load_done
NBot_${S}_load_state_ok:
  StrCpy $NBotStateReadOk 1
NBot_${S}_load_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function ${P}NBotAppendHistory
  Push $0
  FileOpen $0 "$NBotMaintRoot\switch-history.log" a
  ; NSIS 的 a 模式打开已有文件后文件指针在开头，需显式移到末尾才是追加。
  FileSeek $0 0 END
  FileWrite $0 "0|$NBotSwitchMaintenanceId|$NBotSwitchMode|$NBotSwitchOldVersion|$NBotSwitchNewVersion|$NBotSwitchState|nsis$\r$\n"
  FileClose $0
  Pop $0
FunctionEnd

; 检查已有切换记录：先调用新版本维护工具做相对路径/重解析点/快照可读校验，再在 NSIS 侧读取并核对基本字段。
Function ${P}NBotValidateExistingState
  Push $0
  Push $1
  StrCpy $NBotStateValidOk 0
  StrCpy $NBotStateActive 0
  StrCmp $NBotMaintTool "" NBot_${S}_ves_done
  IfFileExists "$NBotMaintTool" NBot_${S}_ves_run NBot_${S}_ves_done
NBot_${S}_ves_run:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance validate-state --maintenance-root "$NBotMaintRoot" --install-dir "$INSTDIR"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_ves_toolok NBot_${S}_ves_done
NBot_${S}_ves_toolok:
  IfFileExists "$NBotMaintRoot\switch-state.ini" NBot_${S}_ves_load NBot_${S}_ves_none
NBot_${S}_ves_none:
  StrCpy $NBotStateValidOk 1
  Goto NBot_${S}_ves_done
NBot_${S}_ves_load:
  StrCpy $NBotStateFile "$NBotMaintRoot\switch-state.ini"
  Call ${P}NBotLoadState
  StrCmp $NBotStateReadOk "1" NBot_${S}_ves_loaded NBot_${S}_ves_done
NBot_${S}_ves_loaded:
  StrCpy $NBotStateValidOk 1
  StrCmp $NBotSwitchState "prepared" NBot_${S}_ves_active
  StrCmp $NBotSwitchState "replacing" NBot_${S}_ves_active
  Goto NBot_${S}_ves_done
NBot_${S}_ves_active:
  StrCpy $NBotStateActive 1
NBot_${S}_ves_done:
  Pop $1
  Pop $0
FunctionEnd

; 上次安装中断（prepared/replacing）时，先恢复完整旧版本（更新）或安装前目录内容（首次安装）
; 并校验完整一致，再允许继续；对应系统登记由调用方在同一恢复流程中还原。
; 损坏/未识别/不安全状态直接中止并保留现场，不删除切换记录或恢复副本。
Function ${P}NBotRecoverInterrupted
  Push $0
  Push $1
  IfFileExists "$NBotMaintRoot\switch-state.ini" NBot_${S}_rec_read NBot_${S}_rec_done
NBot_${S}_rec_read:
  StrCpy $NBotStateFile "$NBotMaintRoot\switch-state.ini"
  Call ${P}NBotLoadState
  StrCmp $NBotStateReadOk "1" NBot_${S}_rec_valid NBot_${S}_rec_abort_preserve
NBot_${S}_rec_valid:
  StrCmp $NBotSwitchState "prepared" NBot_${S}_rec_active
  StrCmp $NBotSwitchState "replacing" NBot_${S}_rec_active
  Goto NBot_${S}_rec_done
NBot_${S}_rec_active:
  Call ${P}NBotIsShellRunning
  StrCmp $NBotShellRunning "1" NBot_${S}_rec_abort_preserve NBot_${S}_rec_mode
NBot_${S}_rec_mode:
  StrCmp $NBotSwitchMode "fresh" NBot_${S}_rec_fresh NBot_${S}_rec_update
NBot_${S}_rec_fresh:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rec_mark
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rec_mark
  Call ${P}NBotRestoreBackupToInstall
  StrCmp $NBotRestoreBackupOk "1" NBot_${S}_rec_fresh_restored NBot_${S}_rec_abort_preserve
NBot_${S}_rec_fresh_restored:
  StrCmp $NBotSwitchFreshDirExisted "0" 0 NBot_${S}_rec_mark
  IfFileExists "$INSTDIR" 0 NBot_${S}_rec_mark
  ClearErrors
  RMDir "$INSTDIR"
  Goto NBot_${S}_rec_mark
NBot_${S}_rec_update:
  Call ${P}NBotRestoreBackupToInstall
  StrCmp $NBotRestoreBackupOk "1" NBot_${S}_rec_mark NBot_${S}_rec_abort_preserve
NBot_${S}_rec_mark:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_${S}_rec_hist NBot_${S}_rec_abort_preserve
NBot_${S}_rec_hist:
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  Goto NBot_${S}_rec_done
NBot_${S}_rec_abort_preserve:
  Call ${P}NBotCleanupPrestopFiles
  Call ${P}NBotReleaseLock
  Abort "上次安装中断后的旧版本恢复未通过完整校验，已停止本次安装并保留恢复副本与切换记录，请联系维护。"
NBot_${S}_rec_done:
  Pop $1
  Pop $0
FunctionEnd

Function ${P}NBotIsUnsignedDecimal
  Push $0
  Push $1
  Push $2
  StrCpy $NBotNumOk 0
  StrLen $0 $NBotNumInput
  IntCmp $0 0 NBot_${S}_uid_done NBot_${S}_uid_len NBot_${S}_uid_len
NBot_${S}_uid_len:
  IntCmp $0 9 NBot_${S}_uid_done NBot_${S}_uid_loop NBot_${S}_uid_done
NBot_${S}_uid_loop:
  StrCpy $1 0
NBot_${S}_uid_next:
  StrCpy $2 $NBotNumInput 1 $1
  StrCmp $2 "0" NBot_${S}_uid_adv
  StrCmp $2 "1" NBot_${S}_uid_adv
  StrCmp $2 "2" NBot_${S}_uid_adv
  StrCmp $2 "3" NBot_${S}_uid_adv
  StrCmp $2 "4" NBot_${S}_uid_adv
  StrCmp $2 "5" NBot_${S}_uid_adv
  StrCmp $2 "6" NBot_${S}_uid_adv
  StrCmp $2 "7" NBot_${S}_uid_adv
  StrCmp $2 "8" NBot_${S}_uid_adv
  StrCmp $2 "9" NBot_${S}_uid_adv
  Goto NBot_${S}_uid_done
NBot_${S}_uid_adv:
  IntOp $1 $1 + 1
  IntCmp $1 $0 NBot_${S}_uid_ok NBot_${S}_uid_next NBot_${S}_uid_next
NBot_${S}_uid_ok:
  StrCpy $NBotNumOk 1
NBot_${S}_uid_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; Robocopy 返回码分类：仅 0–7 为成功；>=8、非数值或启动失败（nsExec 返回 error）均失败。
Function ${P}NBotCheckRobocopyResult
  StrCpy $NBotCopyOk 0
  StrCpy $NBotNumInput $NBotCopyCode
  Call ${P}NBotIsUnsignedDecimal
  StrCmp $NBotNumOk "1" NBot_${S}_rcr_num NBot_${S}_rcr_done
NBot_${S}_rcr_num:
  IntCmp $NBotCopyCode 8 NBot_${S}_rcr_done NBot_${S}_rcr_ok NBot_${S}_rcr_done
NBot_${S}_rcr_ok:
  StrCpy $NBotCopyOk 1
NBot_${S}_rcr_done:
FunctionEnd

; 更新前备份完整旧版本：先取逐文件 SHA-256 资源集（legacy 旧版同样适用），再 robocopy，
; 最后校验必需文件清单与恢复副本逐文件哈希完整一致。
Function ${P}NBotBackupOld
  Push $0
  Push $1
  Push $2
  StrCpy $NBotBackupOk 0
  StrCpy $NBotSwitchBackupDir "rollback\$NBotMaintId"
  StrCpy $NBotSwitchOldResourcesFile ""
  StrCpy $NBotSwitchNewResourcesFile ""
  StrCpy $NBotSwitchSnapshotMode "sha256"
  StrCpy $NBotSwitchOldVersion "$NBotOldVersion"
  StrCpy $NBotSwitchNewVersion "$NBotNewVersion"
  StrCmp $NBotMaintTool "" NBot_${S}_backup_done
  IfFileExists "$NBotMaintTool" NBot_${S}_backup_root NBot_${S}_backup_done
NBot_${S}_backup_root:
  StrCpy $NBotCheckPath "$NBotMaintRoot"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_rollback_dir NBot_${S}_backup_done
NBot_${S}_backup_rollback_dir:
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_rollback_create NBot_${S}_backup_done
NBot_${S}_backup_rollback_create:
  CreateDirectory "$NBotMaintRoot\rollback"
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_target_dir NBot_${S}_backup_done
NBot_${S}_backup_target_dir:
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_target_create NBot_${S}_backup_done
NBot_${S}_backup_target_create:
  CreateDirectory "$NBotMaintRoot\rollback\$NBotMaintId"
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_records_dir NBot_${S}_backup_done
NBot_${S}_backup_records_dir:
  StrCpy $NBotCheckPath "$NBotMaintRoot\records"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_records_create NBot_${S}_backup_done
NBot_${S}_backup_records_create:
  CreateDirectory "$NBotMaintRoot\records"
  StrCpy $NBotCheckPath "$NBotMaintRoot\records"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_record_dir NBot_${S}_backup_done
NBot_${S}_backup_record_dir:
  StrCpy $NBotCheckPath "$NBotMaintRoot\records\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_record_create NBot_${S}_backup_done
NBot_${S}_backup_record_create:
  CreateDirectory "$NBotMaintRoot\records\$NBotMaintId"
  StrCpy $NBotCheckPath "$NBotMaintRoot\records\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_backup_snapshot NBot_${S}_backup_done
NBot_${S}_backup_snapshot:
  StrCpy $NBotSwitchOldResourcesFile "records\$NBotMaintId\old-resources.json"
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance snapshot --install-dir "$INSTDIR" --out "$NBotMaintRoot\$NBotSwitchOldResourcesFile" --version "$NBotOldVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_backup_snap_check NBot_${S}_backup_fail
NBot_${S}_backup_snap_check:
  IfFileExists "$NBotMaintRoot\$NBotSwitchOldResourcesFile" NBot_${S}_backup_copy NBot_${S}_backup_fail
NBot_${S}_backup_copy:
  nsExec::ExecToStack 'robocopy "$INSTDIR" "$NBotMaintRoot\rollback\$NBotMaintId" /E /COPY:DAT /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  StrCpy $NBotCopyCode $0
  Call ${P}NBotCheckRobocopyResult
  StrCmp $NBotCopyOk "1" NBot_${S}_backup_verify NBot_${S}_backup_fail
NBot_${S}_backup_verify:
  ; 正常升级要求恢复副本含 4 个核心文件；卸载失败后的重试状态（主程序已删、uninstall.exe 仍在）
  ; 由 PREINSTALL 显式置 $NBotAllowPartialOld=1 放行，按完整快照恢复该残缺旧状态。
  StrCmp $NBotAllowPartialOld "1" NBot_${S}_backup_verify2
  ; 必需文件清单校验（不能仅凭单个 exe 存在放行）
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\$NBotMaintExeName" 0 NBot_${S}_backup_fail
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\worker\node.exe" 0 NBot_${S}_backup_fail
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\worker\worker.mjs" 0 NBot_${S}_backup_fail
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\worker\bundle-manifest.json" 0 NBot_${S}_backup_fail
NBot_${S}_backup_verify2:
  ; 逐文件 SHA-256 完整性校验（legacy 旧版同样执行）
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$NBotMaintRoot\rollback\$NBotMaintId" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_backup_ok NBot_${S}_backup_fail
NBot_${S}_backup_ok:
  StrCpy $NBotBackupOk 1
  Goto NBot_${S}_backup_done
NBot_${S}_backup_fail:
  RMDir /r "$NBotMaintRoot\rollback\$NBotMaintId"
  Delete "$NBotMaintRoot\records\$NBotMaintId\old-resources.json"
  RMDir "$NBotMaintRoot\records\$NBotMaintId"
NBot_${S}_backup_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 回滚/恢复公共步骤：核对恢复副本与快照逐文件一致 → robocopy /MIR 完整镜像回安装目录 → 再次逐文件校验。
; 更新模式（旧版回滚）与首次安装（恢复安装前已存在目录内容）共用；空副本同样适用（清空全部本次新文件）。
; 输入：$NBotMaintTool、$NBotSwitchBackupDir、$NBotSwitchOldResourcesFile、$NBotSwitchSnapshotMode；
; 输出：$NBotRestoreBackupOk=1 成功；0 失败（调用方保留现场，不得解锁/删除记录）。
Function ${P}NBotRestoreBackupToInstall
  Push $0
  Push $1
  StrCpy $NBotRestoreBackupOk 0
  StrCmp $NBotMaintTool "" NBot_${S}_rbt_done
  IfFileExists "$NBotMaintTool" NBot_${S}_rbt_tool NBot_${S}_rbt_done
NBot_${S}_rbt_tool:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rbt_done
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rbt_done
  StrCmp $NBotSwitchSnapshotMode "sha256" NBot_${S}_rbt_mode NBot_${S}_rbt_done
NBot_${S}_rbt_mode:
  StrCpy $NBotCheckPath "$NBotMaintRoot\$NBotSwitchBackupDir"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_rbt_safe NBot_${S}_rbt_done
NBot_${S}_rbt_safe:
  StrCpy $NBotCheckPath "$NBotMaintRoot\$NBotSwitchOldResourcesFile"
  Call ${P}NBotCheckPathNoReparse
  StrCmp $NBotPathOk "1" NBot_${S}_rbt_snap NBot_${S}_rbt_done
NBot_${S}_rbt_snap:
  IfFileExists "$NBotMaintRoot\$NBotSwitchBackupDir" NBot_${S}_rbt_verify NBot_${S}_rbt_done
NBot_${S}_rbt_verify:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$NBotMaintRoot\$NBotSwitchBackupDir" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rbt_copy NBot_${S}_rbt_done
NBot_${S}_rbt_copy:
  nsExec::ExecToStack 'robocopy "$NBotMaintRoot\$NBotSwitchBackupDir" "$INSTDIR" /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  StrCpy $NBotCopyCode $0
  Call ${P}NBotCheckRobocopyResult
  StrCmp $NBotCopyOk "1" NBot_${S}_rbt_verify2 NBot_${S}_rbt_done
NBot_${S}_rbt_verify2:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$INSTDIR" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rbt_ok NBot_${S}_rbt_done
NBot_${S}_rbt_ok:
  StrCpy $NBotRestoreBackupOk 1
NBot_${S}_rbt_done:
  Pop $1
  Pop $0
FunctionEnd

Function ${P}NBotRollbackToBackup
  Push $0
  Push $1
  StrCpy $NBotRollbackOk 0
  IfFileExists "$NBotMaintRoot\switch-state.ini" NBot_${S}_rb_load NBot_${S}_rb_mode
NBot_${S}_rb_load:
  StrCpy $NBotStateFile "$NBotMaintRoot\switch-state.ini"
  Call ${P}NBotLoadState
  StrCmp $NBotStateReadOk "1" NBot_${S}_rb_mode NBot_${S}_rb_done
NBot_${S}_rb_mode:
  StrCmp $NBotSwitchMode "fresh" NBot_${S}_rb_fresh NBot_${S}_rb_update
NBot_${S}_rb_update:
  Call ${P}NBotRestoreBackupToInstall
  StrCmp $NBotRestoreBackupOk "1" NBot_${S}_rb_restored NBot_${S}_rb_done
NBot_${S}_rb_fresh:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rb_fresh_legacy
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rb_fresh_legacy
  Call ${P}NBotRestoreBackupToInstall
  StrCmp $NBotRestoreBackupOk "1" NBot_${S}_rb_fresh_restored NBot_${S}_rb_done
NBot_${S}_rb_fresh_restored:
  ; 安装前目录不存在：恢复为空后移除本次创建的空目录（只删空目录，不递归）
  StrCmp $NBotSwitchFreshDirExisted "0" 0 NBot_${S}_rb_restored
  IfFileExists "$INSTDIR" 0 NBot_${S}_rb_restored
  ClearErrors
  RMDir "$INSTDIR"
  Goto NBot_${S}_rb_restored
NBot_${S}_rb_fresh_legacy:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_${S}_rb_fresh_hist NBot_${S}_rb_done
NBot_${S}_rb_fresh_hist:
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  StrCpy $NBotRollbackOk 1
  Goto NBot_${S}_rb_done
NBot_${S}_rb_restored:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_${S}_rb_hist NBot_${S}_rb_done
NBot_${S}_rb_hist:
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  StrCpy $NBotRollbackOk 1
NBot_${S}_rb_done:
  Pop $1
  Pop $0
FunctionEnd

; 首次安装前快照：记录并备份安装目录中已存在的全部原有内容（目录不存在时记录空集），
; 供首次安装失败时仅清除本次写入的新文件/目录并完整还原原有无关文件（严禁递归误删用户文件）。
; 输出：$NBotBackupOk=1；$NBotSwitchBackupDir/$NBotSwitchOldResourcesFile/$NBotSwitchSnapshotMode/$NBotSwitchFreshDirExisted。
Function ${P}NBotBackupFreshExisting
  Push $0
  Push $1
  Push $2
  StrCpy $NBotBackupOk 0
  StrCpy $NBotSwitchBackupDir "rollback\$NBotMaintId"
  StrCpy $NBotSwitchOldResourcesFile "records\$NBotMaintId\old-resources.json"
  StrCpy $NBotSwitchSnapshotMode "sha256"
  StrCpy $NBotSwitchFreshDirExisted "0"
  IfFileExists "$INSTDIR" 0 NBot_${S}_bf_exist_done
  StrCpy $NBotSwitchFreshDirExisted "1"
NBot_${S}_bf_exist_done:
  StrCmp $NBotMaintTool "" NBot_${S}_bf_done
  IfFileExists "$NBotMaintTool" NBot_${S}_bf_tool NBot_${S}_bf_done
NBot_${S}_bf_tool:
  StrCpy $NBotCheckPath "$NBotMaintRoot"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_root_ok NBot_${S}_bf_done
NBot_${S}_bf_root_ok:
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_rb_ok NBot_${S}_bf_done
NBot_${S}_bf_rb_ok:
  CreateDirectory "$NBotMaintRoot\rollback"
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_rbdir_ok NBot_${S}_bf_done
NBot_${S}_bf_rbdir_ok:
  CreateDirectory "$NBotMaintRoot\rollback\$NBotMaintId"
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_rec_ok NBot_${S}_bf_done
NBot_${S}_bf_rec_ok:
  StrCpy $NBotCheckPath "$NBotMaintRoot\records"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_rec1_ok NBot_${S}_bf_done
NBot_${S}_bf_rec1_ok:
  CreateDirectory "$NBotMaintRoot\records"
  StrCpy $NBotCheckPath "$NBotMaintRoot\records\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_rec2_ok NBot_${S}_bf_done
NBot_${S}_bf_rec2_ok:
  CreateDirectory "$NBotMaintRoot\records\$NBotMaintId"
  StrCpy $NBotCheckPath "$NBotMaintRoot\records\$NBotMaintId"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_bf_dirs_ok NBot_${S}_bf_done
NBot_${S}_bf_dirs_ok:
  IfFileExists "$INSTDIR" NBot_${S}_bf_has NBot_${S}_bf_absent
NBot_${S}_bf_absent:
  ; 安装前目录不存在：对刚创建的空恢复目录生成 0 文件快照，失败回滚时据此清空并移除本次创建目录
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance snapshot --install-dir "$NBotMaintRoot\rollback\$NBotMaintId" --out "$NBotMaintRoot\$NBotSwitchOldResourcesFile" --version "fresh-existing"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_bf_verify NBot_${S}_bf_fail
NBot_${S}_bf_has:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance snapshot --install-dir "$INSTDIR" --out "$NBotMaintRoot\$NBotSwitchOldResourcesFile" --version "fresh-existing"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_bf_copy NBot_${S}_bf_fail
NBot_${S}_bf_copy:
  nsExec::ExecToStack 'robocopy "$INSTDIR" "$NBotMaintRoot\rollback\$NBotMaintId" /E /COPY:DAT /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  StrCpy $NBotCopyCode $0
  Call ${P}NBotCheckRobocopyResult
  StrCmp $NBotCopyOk "1" NBot_${S}_bf_verify NBot_${S}_bf_fail
NBot_${S}_bf_verify:
  IfFileExists "$NBotMaintRoot\$NBotSwitchOldResourcesFile" NBot_${S}_bf_verify2 NBot_${S}_bf_fail
NBot_${S}_bf_verify2:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$NBotMaintRoot\rollback\$NBotMaintId" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_bf_ok NBot_${S}_bf_fail
NBot_${S}_bf_ok:
  StrCpy $NBotBackupOk 1
  Goto NBot_${S}_bf_done
NBot_${S}_bf_fail:
  RMDir /r "$NBotMaintRoot\rollback\$NBotMaintId"
  Delete "$NBotMaintRoot\$NBotSwitchOldResourcesFile"
  RMDir "$NBotMaintRoot\records\$NBotMaintId"
NBot_${S}_bf_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 卸载清理：删除单个文件并核对结果。路径不存在视为成功；占用、只读或其他失败置 $NBotCleanupOk=0。
; 输入：$NBotCheckPath（目标文件路径）。
Function ${P}NBotDeleteFileChecked
  Push $0
  Push $1
  StrCmp $NBotCleanupOk "1" NBot_${S}_dfc_run NBot_${S}_dfc_done
NBot_${S}_dfc_run:
  ClearErrors
  Delete "$NBotCheckPath"
  IfErrors NBot_${S}_dfc_fail
  System::Call 'kernel32::GetFileAttributesW(w "$NBotCheckPath") i .r0'
  StrCmp $0 "-1" NBot_${S}_dfc_done
  StrCmp $0 "4294967295" NBot_${S}_dfc_done
NBot_${S}_dfc_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_dfc_done:
  Pop $1
  Pop $0
FunctionEnd

; 卸载清理：递归删除目录并核对结果。目录不存在视为成功；删除失败或仍存在置 $NBotCleanupOk=0。
; 输入：$NBotCheckPath（目标目录路径）。
Function ${P}NBotRemoveDirChecked
  Push $0
  Push $1
  StrCmp $NBotCleanupOk "1" NBot_${S}_rmdc_run NBot_${S}_rmdc_done
NBot_${S}_rmdc_run:
  ClearErrors
  RMDir /r "$NBotCheckPath"
  IfErrors NBot_${S}_rmdc_fail
  ; 核对目录确实已不存在（不依赖 GetLastError，避免 System 插件调用影响线程错误码）。
  IfFileExists "$NBotCheckPath" NBot_${S}_rmdc_fail NBot_${S}_rmdc_done
NBot_${S}_rmdc_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_rmdc_done:
  Pop $1
  Pop $0
FunctionEnd

; 显式卸载 PRECOMMIT：先受检删除运行时维护能力标记，再用 FindFirst/FindNext/FindClose 枚举安装目录。
; 严格要求：安装目录必须存在且可枚举（FindFirst 失败/句柄为空/非正常结束一律失败，绝不把查询错误当空目录）；
; 除 "."、".." 与卸载器 uninstall.exe（保留到 FINALIZE 受检删除）外，任何文件或子目录残留都置
; $NBotCleanupOk=0，由调用方在清理本机资料/系统登记之前中止并保留现场与卸载入口。
Function ${P}NBotPreCommitCheckInstallDir
  Push $0
  Push $1
  StrCpy $NBotCleanupOk 1
  StrCpy $NBotCheckPath "$INSTDIR\maintenance-capability"
  Call ${P}NBotDeleteFileChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_cid_enum NBot_${S}_cid_done
NBot_${S}_cid_enum:
  ClearErrors
  FindFirst $0 $1 "$INSTDIR\*"
  IfErrors NBot_${S}_cid_enum_fail
  StrCmp $0 "" NBot_${S}_cid_enum_fail
NBot_${S}_cid_loop:
  StrCmp $1 "" NBot_${S}_cid_end
  StrCmp $1 "." NBot_${S}_cid_next
  StrCmp $1 ".." NBot_${S}_cid_next
  StrCmp $1 "uninstall.exe" NBot_${S}_cid_next
  Goto NBot_${S}_cid_leftover
NBot_${S}_cid_next:
  ClearErrors
  FindNext $0 $1
  IfErrors NBot_${S}_cid_next_err
  Goto NBot_${S}_cid_loop
NBot_${S}_cid_next_err:
  ; FindNext 仅允许“无更多文件”（名称为空）作为正常结束；带名报错按枚举失败处理。
  StrCmp $1 "" NBot_${S}_cid_end NBot_${S}_cid_err_close
NBot_${S}_cid_leftover:
  FindClose $0
  Goto NBot_${S}_cid_enum_fail
NBot_${S}_cid_err_close:
  FindClose $0
  Goto NBot_${S}_cid_enum_fail
NBot_${S}_cid_end:
  FindClose $0
  Goto NBot_${S}_cid_done
NBot_${S}_cid_enum_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_cid_done:
  Pop $1
  Pop $0
FunctionEnd

; 显式卸载：在持有同用户维护锁期间清理本产品当前用户专属资料
; （DPAPI 密文/安装号/身份分区、WebView2 资料、漫游目录、维护副本与切换记录）。
; 不触碰独立 CLI 目录；不删除不改名 maintenance.lock（锁路径与句柄保持到全部删除结束）。
; 输出：$NBotCleanupOk=1 表示全部清理成功；任一失败置 0，由调用方中停止并保留现场。
Function ${P}NBotCleanProductData
  StrCpy $NBotCleanupOk 1
  ; WebView2 浏览器数据目录（Tauri app_local_data_dir 下的 EBWebView）：旧壳退出后其子进程可能稍后释放文件，
  ; 最多等待约 2 秒重试；仍失败则按清理失败处理。
  StrCpy $NBotWaitCount 0
NBot_${S}_cpd_ebw_retry:
  StrCpy $NBotCheckPath "$NBotProductRoot\EBWebView"
  Call ${P}NBotRemoveDirChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_cpd_ebw_done NBot_${S}_cpd_ebw_wait
NBot_${S}_cpd_ebw_wait:
  IntOp $NBotWaitCount $NBotWaitCount + 1
  IntCmp $NBotWaitCount 10 NBot_${S}_cpd_ebw_giveup NBot_${S}_cpd_ebw_sleep NBot_${S}_cpd_ebw_giveup
NBot_${S}_cpd_ebw_sleep:
  Sleep 200
  StrCpy $NBotCleanupOk 1
  Goto NBot_${S}_cpd_ebw_retry
NBot_${S}_cpd_ebw_giveup:
  StrCpy $NBotCleanupOk 0
  Goto NBot_${S}_cpd_done
NBot_${S}_cpd_ebw_done:
  StrCpy $NBotCheckPath "$NBotProductRoot\worker"
  Call ${P}NBotRemoveDirChecked
  StrCpy $NBotCheckPath "${NBOT_ROAMING_APP_DATA}\${BUNDLEID}"
  Call ${P}NBotRemoveDirChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\rollback"
  Call ${P}NBotRemoveDirChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\records"
  Call ${P}NBotRemoveDirChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\switch"
  Call ${P}NBotRemoveDirChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\prestop-request.ini"
  Call ${P}NBotDeleteFileChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\prestop-receipt.ini"
  Call ${P}NBotDeleteFileChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\switch-state.ini"
  Call ${P}NBotDeleteFileChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\switch-history.log"
  Call ${P}NBotDeleteFileChecked
  StrCpy $NBotCheckPath "$NBotMaintRoot\shell-runtime.pid"
  Call ${P}NBotDeleteFileChecked
  ; NSIS 与 Rust 维护工具原子写残留的临时文件（*.tmp，含前导点文件名）。
  StrCmp $NBotCleanupOk "1" NBot_${S}_cpd_tmp NBot_${S}_cpd_done
NBot_${S}_cpd_tmp:
  ClearErrors
  Delete "$NBotMaintRoot\*.tmp"
  IfErrors NBot_${S}_cpd_tmp_fail
  IfFileExists "$NBotMaintRoot\*.tmp" NBot_${S}_cpd_tmp_fail NBot_${S}_cpd_done
NBot_${S}_cpd_tmp_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_cpd_done:
FunctionEnd

; 仅当快捷方式存在且目标确为本安装主程序时取消固定并删除，随后核对确已不存在。
; 输入：$NBotCheckPath；失败置 $NBotCleanupOk=0。注意本函数使用 $0-$3（宏内部），由本函数自行保护栈。
Function ${P}NBotDeleteShortcutIfMine
  Push $0
  Push $1
  Push $2
  Push $3
  IfFileExists "$NBotCheckPath" NBot_${S}_dsm_check NBot_${S}_dsm_done
NBot_${S}_dsm_check:
  !insertmacro IsShortcutTarget "$NBotCheckPath" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $0
  StrCmp $0 "1" NBot_${S}_dsm_del NBot_${S}_dsm_done
NBot_${S}_dsm_del:
  !insertmacro UnpinShortcut "$NBotCheckPath"
  ClearErrors
  Delete "$NBotCheckPath"
  IfErrors NBot_${S}_dsm_fail
  IfFileExists "$NBotCheckPath" NBot_${S}_dsm_fail NBot_${S}_dsm_done
NBot_${S}_dsm_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_dsm_done:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; FINALIZE 第一步：显式卸载（非 /UPDATE）受检清理开始菜单/桌面快捷方式与任务栏固定。
; 先逐项删除并核对结果；任一失败保留 $NBotCleanupOk=0，由调用方在删除系统登记前中止。
Function ${P}NBotCleanupShortcutsChecked
  Push $0
  Push $1
  StrCpy $NBotCleanupOk 1
  StrCmp $UpdateMode "1" NBot_${S}_csc_done NBot_${S}_csc_run
NBot_${S}_csc_run:
  !insertmacro DeleteAppUserModelId
  !if "${STARTMENUFOLDER}" != ""
    StrCmp $AppStartMenuFolder "" NBot_${S}_csc_folder_default NBot_${S}_csc_folder_set
NBot_${S}_csc_folder_default:
    StrCpy $AppStartMenuFolder "${STARTMENUFOLDER}"
NBot_${S}_csc_folder_set:
    StrCpy $NBotCheckPath "${NBOT_SMPROGRAMS}\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
    Call ${P}NBotDeleteShortcutIfMine
    StrCmp $NBotCleanupOk "1" NBot_${S}_csc_folder_rm NBot_${S}_csc_done
NBot_${S}_csc_folder_rm:
    ; 仅删除已空的开始菜单文件夹（非空时 RMDir 无副作用）
    ClearErrors
    RMDir "${NBOT_SMPROGRAMS}\$AppStartMenuFolder"
  !endif
  StrCpy $NBotCheckPath "${NBOT_SMPROGRAMS}\${PRODUCTNAME}.lnk"
  Call ${P}NBotDeleteShortcutIfMine
  StrCmp $NBotCleanupOk "1" NBot_${S}_csc_desktop NBot_${S}_csc_done
NBot_${S}_csc_desktop:
  StrCpy $NBotCheckPath "${NBOT_DESKTOP}\${PRODUCTNAME}.lnk"
  Call ${P}NBotDeleteShortcutIfMine
NBot_${S}_csc_done:
  Pop $1
  Pop $0
FunctionEnd

; FINALIZE 第二步：受检删除 Windows 卸载登记（UNINSTKEY 与 MANUPRODUCTKEY/空 MANUKEY）
; 以及安装器可能写入的 HKCU Run 自启值；删除后回读确认不存在，失败置 $NBotCleanupOk=0。
; 仅在 PRECOMMIT 与快捷方式清理成功后执行；/UPDATE 由调用方跳过，绝不删除登记。
Function ${P}NBotDeleteUninstallRegistrationChecked
  Push $0
  StrCpy $NBotCleanupOk 1
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif
  ClearErrors
  ReadRegStr $0 HKCU "${UNINSTKEY}" "DisplayVersion"
  IfErrors NBot_${S}_dur_uninst_v_none NBot_${S}_dur_reg_fail
NBot_${S}_dur_uninst_v_none:
  ClearErrors
  ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
  IfErrors NBot_${S}_dur_manu_delete NBot_${S}_dur_reg_fail
NBot_${S}_dur_manu_delete:
  DeleteRegKey HKCU "${MANUPRODUCTKEY}"
  DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ClearErrors
  ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" ""
  IfErrors NBot_${S}_dur_manu_lang NBot_${S}_dur_reg_fail
NBot_${S}_dur_manu_lang:
  ClearErrors
  ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" "Installer Language"
  IfErrors NBot_${S}_dur_manu_clean NBot_${S}_dur_reg_fail
NBot_${S}_dur_manu_clean:
  DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
  DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
  DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ; Run 自启值：仅当确实存在时删除并回读确认
  ClearErrors
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  IfErrors NBot_${S}_dur_done
  StrCmp $0 "" NBot_${S}_dur_done
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ClearErrors
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  IfErrors NBot_${S}_dur_done
  StrCmp $0 "" NBot_${S}_dur_done
  Goto NBot_${S}_dur_reg_fail
NBot_${S}_dur_reg_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_dur_done:
  Pop $0
FunctionEnd

; FINALIZE 第三步：受检删除卸载器 uninstall.exe；错误或仍存在均视为失败。
Function ${P}NBotDeleteUninstallerChecked
  StrCpy $NBotCleanupOk 1
  ClearErrors
  Delete "$INSTDIR\uninstall.exe"
  IfErrors NBot_${S}_duc_fail
  IfFileExists "$INSTDIR\uninstall.exe" NBot_${S}_duc_fail NBot_${S}_duc_done
NBot_${S}_duc_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_duc_done:
FunctionEnd

; FINALIZE 第四步：仅移除空目录（不递归、不用 /REBOOTOK 掩盖残留）；日志为空则视为已完成。
; 输入：$NBotCheckPath（目标目录）；目录仍存在或删除失败置 $NBotCleanupOk=0。
Function ${P}NBotRemoveEmptyDirChecked
  Push $0
  StrCpy $NBotCleanupOk 1
  IfFileExists "$NBotCheckPath" NBot_${S}_red_run NBot_${S}_red_done
NBot_${S}_red_run:
  ClearErrors
  RMDir "$NBotCheckPath"
  IfErrors NBot_${S}_red_fail
  IfFileExists "$NBotCheckPath" NBot_${S}_red_fail NBot_${S}_red_done
NBot_${S}_red_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_red_done:
  Pop $0
FunctionEnd

; 显式卸载 FINALIZE（仍持同一维护锁）：仅在 PRECOMMIT 验净与产品专属资料清理全部成功后，
; 按序受检清理快捷方式/关联 → 删除 UNINSTKEY/MANUPRODUCTKEY → 删除卸载器 → 移除空安装目录 →
; 删除维护锁文件并核对 → 释放同一维护锁 → 移除空维护目录与空产品根目录。
; /UPDATE 模式仅删除锁文件并释放维护锁，明确跳过资料与登记/快捷方式/卸载器清理。
Function ${P}NBotFinalizeUninstall
  StrCmp $NBotMaintLockHandle "" NBot_${S}_fin_nolock NBot_${S}_fin_lock_ok
NBot_${S}_fin_nolock:
  Abort "卸载收尾时未持有维护锁，已停止并保留现场。"
NBot_${S}_fin_lock_ok:
  StrCmp $NBotMaintMode "update" NBot_${S}_fin_lock_cleanup NBot_${S}_fin_explicit
NBot_${S}_fin_explicit:
  Call ${P}NBotCleanupShortcutsChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_fin_sc_ok NBot_${S}_fin_sc_fail
NBot_${S}_fin_sc_fail:
  Abort "卸载无法清理 NBot 快捷方式，已停止收尾并保留卸载入口以便重试。"
NBot_${S}_fin_sc_ok:
  Call ${P}NBotDeleteUninstallRegistrationChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_fin_reg_ok NBot_${S}_fin_reg_fail
NBot_${S}_fin_reg_fail:
  Abort "卸载无法注销 NBot 系统登记，已停止收尾并保留卸载入口以便重试。"
NBot_${S}_fin_reg_ok:
  Call ${P}NBotDeleteUninstallerChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_fin_uninst_ok NBot_${S}_fin_uninst_fail
NBot_${S}_fin_uninst_fail:
  Abort "卸载无法删除 NBot 卸载程序，已停止收尾并保留现场。"
NBot_${S}_fin_uninst_ok:
  StrCpy $NBotCheckPath "$INSTDIR"
  Call ${P}NBotRemoveEmptyDirChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_fin_lock_cleanup NBot_${S}_fin_rmdir_fail
NBot_${S}_fin_rmdir_fail:
  Abort "卸载无法移除空的 NBot 安装目录，请手动检查残留目录。"
NBot_${S}_fin_lock_cleanup:
  ; 持锁期间标记删除锁文件（句柄以 DELETE 访问 + FILE_SHARE_DELETE 打开），核对确实不存在后才释放同一句柄。
  System::Call 'kernel32::DeleteFileW(w "$NBotMaintRoot\maintenance.lock") i .r0'
  IntCmp $0 0 NBot_${S}_fin_lock_del_fail NBot_${S}_fin_lock_deleted NBot_${S}_fin_lock_deleted
NBot_${S}_fin_lock_del_fail:
  System::Call 'kernel32::GetLastError() i .r1'
  StrCmp $1 "2" NBot_${S}_fin_lock_deleted
  StrCmp $1 "3" NBot_${S}_fin_lock_deleted
  Call ${P}NBotReleaseLock
  Abort "卸载已清理系统登记与文件，但删除维护锁文件失败，请手动检查残留目录。"
NBot_${S}_fin_lock_deleted:
  IfFileExists "$NBotMaintRoot\maintenance.lock" NBot_${S}_fin_lock_left NBot_${S}_fin_lock_release
NBot_${S}_fin_lock_left:
  Call ${P}NBotReleaseLock
  Abort "卸载未能删除维护锁文件，请手动检查残留目录。"
NBot_${S}_fin_lock_release:
  Call ${P}NBotReleaseLock
  StrCmp $NBotMaintMode "update" NBot_${S}_fin_done NBot_${S}_fin_dirs
NBot_${S}_fin_dirs:
  StrCpy $NBotCheckPath "$NBotMaintRoot"
  Call ${P}NBotRemoveEmptyDirChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_fin_dir1_ok NBot_${S}_fin_final_fail
NBot_${S}_fin_dir1_ok:
  StrCpy $NBotCheckPath "$NBotProductRoot"
  Call ${P}NBotRemoveEmptyDirChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_fin_done NBot_${S}_fin_final_fail
NBot_${S}_fin_final_fail:
  Abort "卸载已清理登记并释放维护锁，但移除空目录失败，请手动检查残留目录。"
NBot_${S}_fin_done:
FunctionEnd

!macroend

!insertmacro NBot_DefineOps "" Inst
!insertmacro NBot_DefineOps "un." Un

; ---------------------------------------------------------------------------
; 安装阶段 A/B 提交边界（持同一维护锁运行维护工具子命令）
; ---------------------------------------------------------------------------

; 阶段 A：校验新版本文件（不写 committed、不释放维护锁）。
; CLI 退出码：0=校验通过并记录校验后的新资源集；2=校验失败且已完整回滚旧版/首次安装新文件；
; 其它（如 3）=回滚失败或前置状态异常，记录与恢复副本保留供维护/恢复。
Function NBotValidateInstall
  Push $0
  Push $1
  StrCpy $NBotValidateOk "0"
  StrCpy $NBotRollbackOk "0"
  ; 模板 SetOutPath 已把安装器工作目录切到 $INSTDIR；切回临时目录后再调用维护工具，
  ; 避免子进程继承的当前目录位于安装目录内导致首次安装失败时无法移除本次创建的空目录。
  SetOutPath "$TEMP"
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance validate-install --maintenance-root "$NBotMaintRoot" --install-dir "$INSTDIR" --maintenance-id "$NBotMaintId" --new-version "$NBotNewVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_vi_ok
  StrCmp $0 "2" NBot_vi_rolled
  Goto NBot_vi_done
NBot_vi_rolled:
  StrCpy $NBotRollbackOk "1"
  Goto NBot_vi_done
NBot_vi_ok:
  StrCpy $NBotValidateOk "1"
NBot_vi_done:
  Pop $1
  Pop $0
FunctionEnd

; 阶段 B 提交：回读校验登记与卸载器全部一致后，持久化 committed 并保留切换记录。
Function NBotCommitInstall
  Push $0
  Push $1
  StrCpy $NBotCommitOk "0"
  SetOutPath "$TEMP"
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance commit-install --maintenance-root "$NBotMaintRoot" --install-dir "$INSTDIR" --maintenance-id "$NBotMaintId" --new-version "$NBotNewVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_ci_ok NBot_ci_done
NBot_ci_ok:
  StrCpy $NBotCommitOk "1"
NBot_ci_done:
  Pop $1
  Pop $0
FunctionEnd

; 失败补偿/提交失败回滚：按维护记录恢复完整旧版（更新）或还原安装前目录内容（首次安装），
; 成功后删除切换记录；失败保留恢复副本与切换记录供下一次 PREINSTALL 恢复。
Function NBotRollbackInstallFiles
  Push $0
  Push $1
  StrCpy $NBotRollbackOk "0"
  SetOutPath "$TEMP"
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance rollback-install --maintenance-root "$NBotMaintRoot" --install-dir "$INSTDIR" --maintenance-id "$NBotMaintId" --new-version "$NBotNewVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_rib_ok NBot_rib_done
NBot_rib_ok:
  StrCpy $NBotRollbackOk "1"
NBot_rib_done:
  Pop $1
  Pop $0
FunctionEnd

; ---------------------------------------------------------------------------
; 系统登记/快捷方式快照、回读核验与补偿还原
; ---------------------------------------------------------------------------

; 去行尾 CR/LF：$NBotLineIn -> $NBotLineOut。
Function NBotChompLine
  Push $0
  Push $1
  StrCpy $0 "$NBotLineIn"
NBot_chomp_loop:
  StrCmp $0 "" NBot_chomp_done
  StrCpy $1 $0 1 -1
  StrCmp $1 "$\r" NBot_chomp_cut
  StrCmp $1 "$\n" NBot_chomp_cut NBot_chomp_done
NBot_chomp_cut:
  StrCpy $0 $0 -1
  Goto NBot_chomp_loop
NBot_chomp_done:
  StrCpy $NBotLineOut "$0"
  Pop $1
  Pop $0
FunctionEnd

; 读取 records\<id>\registration-snapshot.ini。$NBotSnapState：0=不存在，1=有效，2=存在但损坏。
Function NBotLoadRegistrationSnapshot
  Push $0
  Push $1
  Push $2
  StrCpy $NBotSnapState "0"
  StrCpy $NBotSnapUninstExisted ""
  StrCpy $NBotSnapManuExisted ""
  StrCpy $NBotSnapDisplayName ""
  StrCpy $NBotSnapDisplayIcon ""
  StrCpy $NBotSnapDisplayVersion ""
  StrCpy $NBotSnapPublisher ""
  StrCpy $NBotSnapInstallLocation ""
  StrCpy $NBotSnapUninstallString ""
  StrCpy $NBotSnapMainBinaryName ""
  StrCpy $NBotSnapEstimatedSize ""
  StrCpy $NBotSnapNoModify ""
  StrCpy $NBotSnapNoRepair ""
  StrCpy $NBotSnapUrlInfoAbout ""
  StrCpy $NBotSnapUrlUpdateInfo ""
  StrCpy $NBotSnapHelpLink ""
  StrCpy $NBotSnapManuDefault ""
  StrCpy $NBotSnapStartMenuExisted ""
  StrCpy $NBotSnapDesktopExisted ""
  StrCpy $NBotSnapStartMenuPath ""
  StrCpy $NBotSnapDesktopPath ""
  StrCpy $NBotSnapFile "$NBotMaintRoot\records\$NBotSnapDirId\registration-snapshot.ini"
  IfFileExists "$NBotSnapFile" NBot_lrs_open NBot_lrs_done
NBot_lrs_open:
  ; 快照文件存在但无法打开/读取一律按损坏处理（fail closed），不得当作“没有快照”。
  StrCpy $NBotSnapState "2"
  ClearErrors
  FileOpen $0 "$NBotSnapFile" r
  IfErrors NBot_lrs_done
  ClearErrors
  FileRead $0 $1
  IfErrors NBot_lrs_close
  StrCpy $NBotLineIn "$1"
  Call NBotChompLine
  StrCmp $NBotLineOut "version=1" NBot_lrs_loop NBot_lrs_close
NBot_lrs_loop:
  ClearErrors
  FileRead $0 $1
  IfErrors NBot_lrs_finish
  StrCpy $NBotLineIn "$1"
  Call NBotChompLine
  StrCpy $1 "$NBotLineOut"
  StrCmp $1 "" NBot_lrs_loop
  StrCpy $2 $1 17
  StrCmp $2 "uninstKeyExisted=" 0 NBot_lrs_p2
  StrCpy $NBotSnapUninstExisted $1 "" 17
  Goto NBot_lrs_loop
NBot_lrs_p2:
  StrCpy $2 $1 15
  StrCmp $2 "manuKeyExisted=" 0 NBot_lrs_p3
  StrCpy $NBotSnapManuExisted $1 "" 15
  Goto NBot_lrs_loop
NBot_lrs_p3:
  StrCpy $2 $1 12
  StrCmp $2 "displayName=" 0 NBot_lrs_p4
  StrCpy $NBotSnapDisplayName $1 "" 12
  Goto NBot_lrs_loop
NBot_lrs_p4:
  StrCpy $2 $1 12
  StrCmp $2 "displayIcon=" 0 NBot_lrs_p5
  StrCpy $NBotSnapDisplayIcon $1 "" 12
  Goto NBot_lrs_loop
NBot_lrs_p5:
  StrCpy $2 $1 15
  StrCmp $2 "displayVersion=" 0 NBot_lrs_p6
  StrCpy $NBotSnapDisplayVersion $1 "" 15
  Goto NBot_lrs_loop
NBot_lrs_p6:
  StrCpy $2 $1 10
  StrCmp $2 "publisher=" 0 NBot_lrs_p7
  StrCpy $NBotSnapPublisher $1 "" 10
  Goto NBot_lrs_loop
NBot_lrs_p7:
  StrCpy $2 $1 16
  StrCmp $2 "installLocation=" 0 NBot_lrs_p8
  StrCpy $NBotSnapInstallLocation $1 "" 16
  Goto NBot_lrs_loop
NBot_lrs_p8:
  StrCpy $2 $1 16
  StrCmp $2 "uninstallString=" 0 NBot_lrs_p9
  StrCpy $NBotSnapUninstallString $1 "" 16
  Goto NBot_lrs_loop
NBot_lrs_p9:
  StrCpy $2 $1 15
  StrCmp $2 "mainBinaryName=" 0 NBot_lrs_p10
  StrCpy $NBotSnapMainBinaryName $1 "" 15
  Goto NBot_lrs_loop
NBot_lrs_p10:
  StrCpy $2 $1 14
  StrCmp $2 "estimatedSize=" 0 NBot_lrs_p11
  StrCpy $NBotSnapEstimatedSize $1 "" 14
  Goto NBot_lrs_loop
NBot_lrs_p11:
  StrCpy $2 $1 9
  StrCmp $2 "noModify=" 0 NBot_lrs_p12
  StrCpy $NBotSnapNoModify $1 "" 9
  Goto NBot_lrs_loop
NBot_lrs_p12:
  StrCpy $2 $1 9
  StrCmp $2 "noRepair=" 0 NBot_lrs_p13
  StrCpy $NBotSnapNoRepair $1 "" 9
  Goto NBot_lrs_loop
NBot_lrs_p13:
  StrCpy $2 $1 13
  StrCmp $2 "urlInfoAbout=" 0 NBot_lrs_p14
  StrCpy $NBotSnapUrlInfoAbout $1 "" 13
  Goto NBot_lrs_loop
NBot_lrs_p14:
  StrCpy $2 $1 14
  StrCmp $2 "urlUpdateInfo=" 0 NBot_lrs_p15
  StrCpy $NBotSnapUrlUpdateInfo $1 "" 14
  Goto NBot_lrs_loop
NBot_lrs_p15:
  StrCpy $2 $1 9
  StrCmp $2 "helpLink=" 0 NBot_lrs_p16
  StrCpy $NBotSnapHelpLink $1 "" 9
  Goto NBot_lrs_loop
NBot_lrs_p16:
  StrCpy $2 $1 12
  StrCmp $2 "manuDefault=" 0 NBot_lrs_p17
  StrCpy $NBotSnapManuDefault $1 "" 12
  Goto NBot_lrs_loop
NBot_lrs_p17:
  StrCpy $2 $1 17
  StrCmp $2 "startMenuExisted=" 0 NBot_lrs_p18
  StrCpy $NBotSnapStartMenuExisted $1 "" 17
  Goto NBot_lrs_loop
NBot_lrs_p18:
  StrCpy $2 $1 15
  StrCmp $2 "desktopExisted=" 0 NBot_lrs_p19
  StrCpy $NBotSnapDesktopExisted $1 "" 15
  Goto NBot_lrs_loop
NBot_lrs_p19:
  StrCpy $2 $1 14
  StrCmp $2 "startMenuPath=" 0 NBot_lrs_p20
  StrCpy $NBotSnapStartMenuPath $1 "" 14
  Goto NBot_lrs_loop
NBot_lrs_p20:
  StrCpy $2 $1 12
  StrCmp $2 "desktopPath=" 0 NBot_lrs_loop
  StrCpy $NBotSnapDesktopPath $1 "" 12
  Goto NBot_lrs_loop
NBot_lrs_finish:
  FileClose $0
  ; 必需布尔字段必须存在且仅能为 0/1，否则视为损坏快照（fail closed）
  StrCmp $NBotSnapUninstExisted "0" NBot_lrs_b1
  StrCmp $NBotSnapUninstExisted "1" NBot_lrs_b1 NBot_lrs_fail
NBot_lrs_b1:
  StrCmp $NBotSnapManuExisted "0" NBot_lrs_b2
  StrCmp $NBotSnapManuExisted "1" NBot_lrs_b2 NBot_lrs_fail
NBot_lrs_b2:
  StrCmp $NBotSnapStartMenuExisted "0" NBot_lrs_b3
  StrCmp $NBotSnapStartMenuExisted "1" NBot_lrs_b3 NBot_lrs_fail
NBot_lrs_b3:
  StrCmp $NBotSnapDesktopExisted "0" NBot_lrs_ok
  StrCmp $NBotSnapDesktopExisted "1" NBot_lrs_ok NBot_lrs_fail
NBot_lrs_ok:
  ; 有存在快捷方式的记录时，路径与备份文件必须可用
  StrCmp $NBotSnapStartMenuExisted "1" NBot_lrs_sm_need NBot_lrs_sm_ok
NBot_lrs_sm_need:
  StrCmp $NBotSnapStartMenuPath "" NBot_lrs_fail
  IfFileExists "$NBotMaintRoot\records\$NBotSnapDirId\shortcut-startmenu.lnk" NBot_lrs_sm_ok NBot_lrs_fail
NBot_lrs_sm_ok:
  StrCmp $NBotSnapDesktopExisted "1" NBot_lrs_dm_need NBot_lrs_dm_ok
NBot_lrs_dm_need:
  StrCmp $NBotSnapDesktopPath "" NBot_lrs_fail
  IfFileExists "$NBotMaintRoot\records\$NBotSnapDirId\shortcut-desktop.lnk" NBot_lrs_dm_ok NBot_lrs_fail
NBot_lrs_dm_ok:
  StrCpy $NBotSnapState "1"
  Goto NBot_lrs_done
NBot_lrs_fail:
  StrCpy $NBotSnapState "2"
  Goto NBot_lrs_done
NBot_lrs_close:
  FileClose $0
NBot_lrs_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 原子写入系统登记快照（同目录临时文件 → 回读校验失败检查 → MoveFileExW 替换写穿透）。
Function NBotWriteRegistrationSnapshot
  Push $0
  Push $1
  StrCpy $NBotSnapWriteOk "0"
  StrCpy $1 "$NBotMaintRoot\records\$NBotSnapDirId\registration-snapshot.ini.tmp"
  Delete "$1"
  ClearErrors
  FileOpen $0 "$1" w
  IfErrors NBot_wrs_done
  FileWrite $0 "version=1$\r$\n"
  FileWrite $0 "uninstKeyExisted=$NBotSnapUninstExisted$\r$\n"
  FileWrite $0 "manuKeyExisted=$NBotSnapManuExisted$\r$\n"
  FileWrite $0 "displayName=$NBotSnapDisplayName$\r$\n"
  FileWrite $0 "displayIcon=$NBotSnapDisplayIcon$\r$\n"
  FileWrite $0 "displayVersion=$NBotSnapDisplayVersion$\r$\n"
  FileWrite $0 "publisher=$NBotSnapPublisher$\r$\n"
  FileWrite $0 "installLocation=$NBotSnapInstallLocation$\r$\n"
  FileWrite $0 "uninstallString=$NBotSnapUninstallString$\r$\n"
  FileWrite $0 "mainBinaryName=$NBotSnapMainBinaryName$\r$\n"
  FileWrite $0 "estimatedSize=$NBotSnapEstimatedSize$\r$\n"
  FileWrite $0 "noModify=$NBotSnapNoModify$\r$\n"
  FileWrite $0 "noRepair=$NBotSnapNoRepair$\r$\n"
  FileWrite $0 "urlInfoAbout=$NBotSnapUrlInfoAbout$\r$\n"
  FileWrite $0 "urlUpdateInfo=$NBotSnapUrlUpdateInfo$\r$\n"
  FileWrite $0 "helpLink=$NBotSnapHelpLink$\r$\n"
  FileWrite $0 "manuDefault=$NBotSnapManuDefault$\r$\n"
  FileWrite $0 "startMenuExisted=$NBotSnapStartMenuExisted$\r$\n"
  FileWrite $0 "desktopExisted=$NBotSnapDesktopExisted$\r$\n"
  FileWrite $0 "startMenuPath=$NBotSnapStartMenuPath$\r$\n"
  FileWrite $0 "desktopPath=$NBotSnapDesktopPath$\r$\n"
  IfErrors NBot_wrs_close_fail
  FileClose $0
  System::Call 'kernel32::MoveFileExW(w "$1", w "$NBotMaintRoot\records\$NBotSnapDirId\registration-snapshot.ini", i 0x9) i .r0'
  IntCmp $0 0 NBot_wrs_fail NBot_wrs_ok NBot_wrs_ok
NBot_wrs_close_fail:
  FileClose $0
NBot_wrs_fail:
  Delete "$1"
  Goto NBot_wrs_done
NBot_wrs_ok:
  StrCpy $NBotSnapWriteOk "1"
NBot_wrs_done:
  Pop $1
  Pop $0
FunctionEnd

; 阶段 B 写入前捕获原系统登记存在性/旧值与现有快捷方式文件；任一失败置 $NBotRegCaptureOk=0。
Function NBotCaptureRegistration
  Push $0
  Push $1
  StrCpy $NBotRegCaptureOk "0"
  StrCpy $NBotSnapDirId "$NBotMaintId"
  CreateDirectory "$NBotMaintRoot\records"
  CreateDirectory "$NBotMaintRoot\records\$NBotMaintId"

  StrCpy $NBotSnapUninstExisted "0"
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  IfErrors NBot_cap_u_missing
  StrCpy $NBotSnapUninstExisted "1"
NBot_cap_u_missing:
  StrCpy $NBotSnapManuExisted "0"
  ClearErrors
  ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" ""
  IfErrors NBot_cap_m_missing
  StrCpy $NBotSnapManuExisted "1"
NBot_cap_m_missing:
  ClearErrors
  ReadRegStr $NBotSnapDisplayName SHCTX "${UNINSTKEY}" "DisplayName"
  ClearErrors
  ReadRegStr $NBotSnapDisplayIcon SHCTX "${UNINSTKEY}" "DisplayIcon"
  ClearErrors
  ReadRegStr $NBotSnapDisplayVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  ClearErrors
  ReadRegStr $NBotSnapPublisher SHCTX "${UNINSTKEY}" "Publisher"
  ClearErrors
  ReadRegStr $NBotSnapInstallLocation SHCTX "${UNINSTKEY}" "InstallLocation"
  ClearErrors
  ReadRegStr $NBotSnapUninstallString SHCTX "${UNINSTKEY}" "UninstallString"
  ClearErrors
  ReadRegStr $NBotSnapMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ClearErrors
  ReadRegStr $NBotSnapUrlInfoAbout SHCTX "${UNINSTKEY}" "URLInfoAbout"
  ClearErrors
  ReadRegStr $NBotSnapUrlUpdateInfo SHCTX "${UNINSTKEY}" "URLUpdateInfo"
  ClearErrors
  ReadRegStr $NBotSnapHelpLink SHCTX "${UNINSTKEY}" "HelpLink"
  ClearErrors
  ReadRegStr $NBotSnapManuDefault SHCTX "${MANUPRODUCTKEY}" ""
  StrCpy $NBotSnapNoModify ""
  ClearErrors
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "NoModify"
  IfErrors NBot_cap_nm_missing
  StrCpy $NBotSnapNoModify "$0"
NBot_cap_nm_missing:
  StrCpy $NBotSnapNoRepair ""
  ClearErrors
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "NoRepair"
  IfErrors NBot_cap_nr_missing
  StrCpy $NBotSnapNoRepair "$0"
NBot_cap_nr_missing:
  StrCpy $NBotSnapEstimatedSize ""
  ClearErrors
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "EstimatedSize"
  IfErrors NBot_cap_es_missing
  StrCpy $NBotSnapEstimatedSize "$0"
NBot_cap_es_missing:
  ; 快捷方式路径与现有文件备份
  !if "${STARTMENUFOLDER}" != ""
    StrCmp $AppStartMenuFolder "" NBot_cap_sm_default NBot_cap_sm_set
NBot_cap_sm_default:
    StrCpy $AppStartMenuFolder "${STARTMENUFOLDER}"
NBot_cap_sm_set:
    StrCpy $NBotSnapStartMenuPath "${NBOT_SMPROGRAMS}\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !else
    StrCpy $NBotSnapStartMenuPath "${NBOT_SMPROGRAMS}\${PRODUCTNAME}.lnk"
  !endif
  StrCpy $NBotSnapDesktopPath "${NBOT_DESKTOP}\${PRODUCTNAME}.lnk"
  StrCpy $NBotSnapStartMenuExisted "0"
  IfFileExists "$NBotSnapStartMenuPath" NBot_cap_sm_copy NBot_cap_sm_done
NBot_cap_sm_copy:
  StrCpy $NBotSnapStartMenuExisted "1"
  System::Call 'kernel32::CopyFileW(w "$NBotSnapStartMenuPath", w "$NBotMaintRoot\records\$NBotMaintId\shortcut-startmenu.lnk", i 0) i .r0'
  IntCmp $0 0 NBot_cap_done NBot_cap_sm_copied NBot_cap_sm_copied
NBot_cap_sm_copied:
  IfFileExists "$NBotMaintRoot\records\$NBotMaintId\shortcut-startmenu.lnk" NBot_cap_sm_done NBot_cap_done
NBot_cap_sm_done:
  StrCpy $NBotSnapDesktopExisted "0"
  IfFileExists "$NBotSnapDesktopPath" NBot_cap_dm_copy NBot_cap_dm_done
NBot_cap_dm_copy:
  StrCpy $NBotSnapDesktopExisted "1"
  System::Call 'kernel32::CopyFileW(w "$NBotSnapDesktopPath", w "$NBotMaintRoot\records\$NBotMaintId\shortcut-desktop.lnk", i 0) i .r0'
  IntCmp $0 0 NBot_cap_done NBot_cap_dm_copied NBot_cap_dm_copied
NBot_cap_dm_copied:
  IfFileExists "$NBotMaintRoot\records\$NBotMaintId\shortcut-desktop.lnk" NBot_cap_dm_done NBot_cap_done
NBot_cap_dm_done:
  Call NBotWriteRegistrationSnapshot
  StrCmp $NBotSnapWriteOk "1" NBot_cap_ok NBot_cap_done
NBot_cap_ok:
  StrCpy $NBotRegCaptureOk "1"
NBot_cap_done:
  Pop $1
  Pop $0
FunctionEnd

; 按快照还原单个字符串登记值；空值表示旧状态无该值（删除并核对不存在）。
Function NBotRestoreRegStrValue
  Push $0
  StrCmp $NBotRsvValue "" NBot_rrsv_del
  WriteRegStr SHCTX "$NBotRsvKey" "$NBotRsvName" "$NBotRsvValue"
  ClearErrors
  ReadRegStr $0 SHCTX "$NBotRsvKey" "$NBotRsvName"
  StrCmp $0 "$NBotRsvValue" NBot_rrsv_done NBot_rrsv_fail
NBot_rrsv_del:
  DeleteRegValue SHCTX "$NBotRsvKey" "$NBotRsvName"
  ClearErrors
  ReadRegStr $0 SHCTX "$NBotRsvKey" "$NBotRsvName"
  IfErrors NBot_rrsv_done NBot_rrsv_fail
NBot_rrsv_fail:
  StrCpy $NBotRestoreOk "0"
NBot_rrsv_done:
  Pop $0
FunctionEnd

; 按快照还原单个 DWORD 登记值；空值表示旧状态无该值（删除并核对不存在）。
Function NBotRestoreRegDwordValue
  Push $0
  StrCmp $NBotRsvValue "" NBot_rrdv_del
  WriteRegDWORD SHCTX "$NBotRsvKey" "$NBotRsvName" $NBotRsvValue
  ClearErrors
  ReadRegDWORD $0 SHCTX "$NBotRsvKey" "$NBotRsvName"
  IfErrors NBot_rrdv_fail
  StrCmp $0 "$NBotRsvValue" NBot_rrdv_done NBot_rrdv_fail
NBot_rrdv_del:
  DeleteRegValue SHCTX "$NBotRsvKey" "$NBotRsvName"
  ClearErrors
  ReadRegDWORD $0 SHCTX "$NBotRsvKey" "$NBotRsvName"
  IfErrors NBot_rrdv_done NBot_rrdv_fail
NBot_rrdv_fail:
  StrCpy $NBotRestoreOk "0"
NBot_rrdv_done:
  Pop $0
FunctionEnd

; 按已加载快照还原系统登记与快捷方式（用于阶段 B 失败补偿与中断恢复）；输出 $NBotRestoreOk=1/0。
Function NBotApplyRegistrationSnapshot
  Push $0
  Push $1
  StrCpy $NBotRestoreOk "1"

  StrCmp $NBotSnapUninstExisted "1" NBot_ars_uninst_restore NBot_ars_uninst_delete
NBot_ars_uninst_delete:
  DeleteRegKey HKCU "${UNINSTKEY}"
  ClearErrors
  ReadRegStr $0 HKCU "${UNINSTKEY}" "DisplayVersion"
  IfErrors NBot_ars_uninst_v_ok NBot_ars_fail
NBot_ars_uninst_v_ok:
  ClearErrors
  ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
  IfErrors NBot_ars_manu NBot_ars_fail
NBot_ars_uninst_restore:
  StrCpy $NBotRsvKey "${UNINSTKEY}"
  StrCpy $NBotRsvName "DisplayName"
  StrCpy $NBotRsvValue "$NBotSnapDisplayName"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "DisplayIcon"
  StrCpy $NBotRsvValue "$NBotSnapDisplayIcon"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "DisplayVersion"
  StrCpy $NBotRsvValue "$NBotSnapDisplayVersion"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "Publisher"
  StrCpy $NBotRsvValue "$NBotSnapPublisher"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "InstallLocation"
  StrCpy $NBotRsvValue "$NBotSnapInstallLocation"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "UninstallString"
  StrCpy $NBotRsvValue "$NBotSnapUninstallString"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "MainBinaryName"
  StrCpy $NBotRsvValue "$NBotSnapMainBinaryName"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "URLInfoAbout"
  StrCpy $NBotRsvValue "$NBotSnapUrlInfoAbout"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "URLUpdateInfo"
  StrCpy $NBotRsvValue "$NBotSnapUrlUpdateInfo"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "HelpLink"
  StrCpy $NBotRsvValue "$NBotSnapHelpLink"
  Call NBotRestoreRegStrValue
  StrCpy $NBotRsvName "NoModify"
  StrCpy $NBotRsvValue "$NBotSnapNoModify"
  Call NBotRestoreRegDwordValue
  StrCpy $NBotRsvName "NoRepair"
  StrCpy $NBotRsvValue "$NBotSnapNoRepair"
  Call NBotRestoreRegDwordValue
  StrCpy $NBotRsvName "EstimatedSize"
  StrCpy $NBotRsvValue "$NBotSnapEstimatedSize"
  Call NBotRestoreRegDwordValue
  Goto NBot_ars_manu

NBot_ars_manu:
  StrCmp $NBotSnapManuExisted "1" NBot_ars_manu_restore NBot_ars_manu_delete
NBot_ars_manu_delete:
  DeleteRegKey HKCU "${MANUPRODUCTKEY}"
  DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ClearErrors
  ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" ""
  IfErrors NBot_ars_shortcuts NBot_ars_fail
NBot_ars_manu_restore:
  StrCpy $NBotRsvKey "${MANUPRODUCTKEY}"
  StrCpy $NBotRsvName ""
  StrCpy $NBotRsvValue "$NBotSnapManuDefault"
  Call NBotRestoreRegStrValue
  Goto NBot_ars_shortcuts

NBot_ars_shortcuts:
  StrCmp $NBotSnapStartMenuExisted "1" NBot_ars_sm_restore NBot_ars_sm_delete
NBot_ars_sm_restore:
  ${GetParent} "$NBotSnapStartMenuPath" $0
  CreateDirectory "$0"
  System::Call 'kernel32::CopyFileW(w "$NBotMaintRoot\records\$NBotSnapDirId\shortcut-startmenu.lnk", w "$NBotSnapStartMenuPath", i 0) i .r0'
  IntCmp $0 0 NBot_ars_fail NBot_ars_sm_copied NBot_ars_sm_copied
NBot_ars_sm_copied:
  IfFileExists "$NBotSnapStartMenuPath" NBot_ars_dm NBot_ars_fail
NBot_ars_sm_delete:
  IfFileExists "$NBotSnapStartMenuPath" NBot_ars_sm_del NBot_ars_dm
NBot_ars_sm_del:
  Delete "$NBotSnapStartMenuPath"
  IfFileExists "$NBotSnapStartMenuPath" NBot_ars_fail NBot_ars_dm
NBot_ars_dm:
  StrCmp $NBotSnapDesktopExisted "1" NBot_ars_dm_restore NBot_ars_dm_delete
NBot_ars_dm_restore:
  ${GetParent} "$NBotSnapDesktopPath" $0
  CreateDirectory "$0"
  System::Call 'kernel32::CopyFileW(w "$NBotMaintRoot\records\$NBotSnapDirId\shortcut-desktop.lnk", w "$NBotSnapDesktopPath", i 0) i .r0'
  IntCmp $0 0 NBot_ars_fail NBot_ars_dm_copied NBot_ars_dm_copied
NBot_ars_dm_copied:
  IfFileExists "$NBotSnapDesktopPath" NBot_ars_done NBot_ars_fail
NBot_ars_dm_delete:
  IfFileExists "$NBotSnapDesktopPath" NBot_ars_dm_del NBot_ars_done
NBot_ars_dm_del:
  Delete "$NBotSnapDesktopPath"
  IfFileExists "$NBotSnapDesktopPath" NBot_ars_fail NBot_ars_done
NBot_ars_fail:
  StrCpy $NBotRestoreOk "0"
NBot_ars_done:
  Pop $1
  Pop $0
FunctionEnd

; 阶段 B 失败补偿：加载当前本次安装的登记快照并还原（不存在或损坏均按失败处理，不得宣称已还原）。
Function NBotCompensateRegistration
  StrCpy $NBotRestoreOk "0"
  StrCpy $NBotSnapDirId "$NBotMaintId"
  Call NBotLoadRegistrationSnapshot
  StrCmp $NBotSnapState "1" NBot_cr_apply NBot_cr_done
NBot_cr_apply:
  Call NBotApplyRegistrationSnapshot
NBot_cr_done:
FunctionEnd

; 中断恢复时还原因上次安装写入而改变的系统登记：无快照（改写前中断）视为无需恢复；
; 有快照则完整还原；快照损坏视为恢复失败并保留现场。
Function NBotRestoreRegistrationFromSnapshot
  StrCpy $NBotRestoreOk "0"
  StrCpy $NBotSnapDirId "$NBotSwitchMaintenanceId"
  Call NBotLoadRegistrationSnapshot
  StrCmp $NBotSnapState "0" NBot_rrs_none
  StrCmp $NBotSnapState "1" NBot_rrs_apply NBot_rrs_done
NBot_rrs_none:
  StrCpy $NBotRestoreOk "1"
  Goto NBot_rrs_done
NBot_rrs_apply:
  Call NBotApplyRegistrationSnapshot
NBot_rrs_done:
FunctionEnd

; 阶段 B 写入后回读核验：卸载器与全部系统登记/快捷方式必须与本次写入一致；
; 任一不一致置 $NBotRegVerifyOk=0，由 POSTINSTALL 执行登记补偿与文件回滚。
Function NBotVerifyRegistration
  Push $0
  Push $1
  StrCpy $NBotRegVerifyOk "0"
  IfFileExists "$INSTDIR\uninstall.exe" NBot_vr_uninst_ok NBot_vr_done
NBot_vr_uninst_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" ""
  StrCmp $0 "$INSTDIR" NBot_vr_manu_ok NBot_vr_done
NBot_vr_manu_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  StrCmp $0 "${VERSION}" NBot_vr_version_ok NBot_vr_done
NBot_vr_version_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "InstallLocation"
  StrCmp $0 "$\"$INSTDIR$\"" NBot_vr_loc_ok NBot_vr_done
NBot_vr_loc_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  StrCmp $0 "$\"$INSTDIR\uninstall.exe$\"" NBot_vr_unstr_ok NBot_vr_done
NBot_vr_unstr_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayName"
  StrCmp $0 "${PRODUCTNAME}" NBot_vr_name_ok NBot_vr_done
NBot_vr_name_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayIcon"
  StrCmp $0 "$\"$INSTDIR\${MAINBINARYNAME}.exe$\"" NBot_vr_icon_ok NBot_vr_done
NBot_vr_icon_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "Publisher"
  StrCmp $0 "${MANUFACTURER}" NBot_vr_pub_ok NBot_vr_done
NBot_vr_pub_ok:
  ClearErrors
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "MainBinaryName"
  StrCmp $0 "${MAINBINARYNAME}.exe" NBot_vr_main_ok NBot_vr_done
NBot_vr_main_ok:
  ClearErrors
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "NoModify"
  IfErrors NBot_vr_done
  StrCmp $0 "1" NBot_vr_nomod_ok NBot_vr_done
NBot_vr_nomod_ok:
  ClearErrors
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "NoRepair"
  IfErrors NBot_vr_done
  StrCmp $0 "1" NBot_vr_norep_ok NBot_vr_done
NBot_vr_norep_ok:
  ClearErrors
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "EstimatedSize"
  IfErrors NBot_vr_done
  StrCmp $0 "" NBot_vr_done NBot_vr_est_ok
NBot_vr_est_ok:
  ; 更新模式沿用上游行为不改快捷方式；正常/静默/被动安装应已创建开始菜单快捷方式
  StrCmp $UpdateMode "1" NBot_vr_ok
  StrCmp $NoShortcutMode "1" NBot_vr_ok
  !if "${STARTMENUFOLDER}" != ""
    StrCmp $AppStartMenuFolder "" NBot_vr_sm_default NBot_vr_sm_set
NBot_vr_sm_default:
    StrCpy $AppStartMenuFolder "${STARTMENUFOLDER}"
NBot_vr_sm_set:
    StrCpy $1 "${NBOT_SMPROGRAMS}\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !else
    StrCpy $1 "${NBOT_SMPROGRAMS}\${PRODUCTNAME}.lnk"
  !endif
  IfFileExists "$1" NBot_vr_silent_check NBot_vr_done
NBot_vr_silent_check:
  ; 仅静默/被动模式在安装 Section 内同时创建桌面快捷方式
  IfSilent NBot_vr_desk
  StrCmp $PassiveMode "1" NBot_vr_desk NBot_vr_ok
NBot_vr_desk:
  IfFileExists "${NBOT_DESKTOP}\${PRODUCTNAME}.lnk" NBot_vr_ok NBot_vr_done
NBot_vr_ok:
  StrCpy $NBotRegVerifyOk "1"
NBot_vr_done:
  Pop $1
  Pop $0
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  StrCpy $NBotProductRoot "${NBOT_LOCAL_APP_DATA}\com.nbot.desktop"
  StrCpy $NBotMaintRoot "$NBotProductRoot\maintenance"
  StrCpy $NBotMaintExe "$INSTDIR\${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintExeName "${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintWorkerExe "$INSTDIR\worker\node.exe"
  StrCpy $NBotNewVersion "${VERSION}"
  StrCpy $NBotStateFile "$NBotMaintRoot\switch-state.ini"
  StrCpy $NBotSwitchFreshDirExisted ""
  StrCpy $NBotAllowPartialOld "0"
  StrCpy $NBotProbeExisting "0"

  ; 从待安装的新版本主程序提取维护工具（对 legacy 旧版同样可用：快照/校验/私有 ACL/状态校验）。
  InitPluginsDir
  File "/oname=$PLUGINSDIR\nbot-maint-tool.exe" "${MAINBINARYSRCPATH}"
  StrCpy $NBotMaintTool "$PLUGINSDIR\nbot-maint-tool.exe"

  ; 1) 创建/校验产品根与维护目录（非重解析点 + 私有 ACL）
  Call NBotPrepareRoot
  StrCmp $NBotRootOk "1" NBot_pre_root_ok NBot_pre_root_fail
NBot_pre_root_fail:
  Abort "无法确认 NBot 产品根与维护目录安全（重解析点、路径或私有 ACL 校验失败），已中止安装。"
NBot_pre_root_ok:
  ; 2) 取同用户维护锁（先拿锁）
  Call NBotAcquireLock
  StrCmp $NBotMaintLockHandle "" NBot_pre_partial NBot_pre_locked
NBot_pre_partial:
  Abort "另一个 NBot 安装或维护操作正在进行，请稍后重试。"
NBot_pre_locked:
  ; 3) 持锁复核产品根/维护目录安全
  Call NBotPrepareRoot
  StrCmp $NBotRootOk "1" NBot_pre_root2_ok NBot_pre_root2_fail
NBot_pre_root2_fail:
  Call NBotReleaseLock
  Abort "无法确认 NBot 产品根与维护目录安全（重解析点、路径或私有 ACL 校验失败），已中止安装并保留现场。"
NBot_pre_root2_ok:
  ; 安装目录本身不得是重解析点
  StrCpy $NBotCheckPath "$INSTDIR"
  Call NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_pre_inst_dir_ok NBot_pre_inst_dir_bad
NBot_pre_inst_dir_bad:
  Call NBotReleaseLock
  Abort "安装目录为链接或重解析点，已中止安装并保留现场。"
NBot_pre_inst_dir_ok:
  ; 3b) 持锁调用与 GUI 页面相同的统一探测，并规范化比较传入 $INSTDIR 与已登记目录。
  ;     已有有效安装时仅允许原地覆盖；/D= 指向其他目录、冲突登记、重解析点别名或无法可靠判等一律中止，
  ;     此时 SetOutPath 尚未执行，目标目录不会被创建、原安装与登记保持零改动。
  Call NBotProbeExistingInstall
  StrCmp $NBotProbeState "2" NBot_pre_probe_fail
  StrCmp $NBotProbeState "1" NBot_pre_probe_existing NBot_pre_probe_fresh
NBot_pre_probe_fail:
  Call NBotReleaseLock
  Abort "$NBotProbeMessage"
NBot_pre_probe_existing:
  StrCpy $NBotProbeRaw "$INSTDIR"
  Call NBotUnquotePath
  StrCmp $NBotProbeOk "1" NBot_pre_ex_clean NBot_pre_probe_mismatch
NBot_pre_ex_clean:
  Call NBotNormalizePath
  StrCmp $NBotProbeOk "1" NBot_pre_ex_norm NBot_pre_probe_mismatch
NBot_pre_ex_norm:
  StrCmp $NBotProbeNorm "$NBotProbeDirNorm" NBot_pre_ex_match NBot_pre_probe_mismatch
NBot_pre_probe_mismatch:
  Call NBotReleaseLock
  Abort "检测到已有 NBot 安装登记在另一目录，不支持更改安装目录（/D= 与登记不一致或路径无法可靠比较），已中止安装且未创建任何目录。"
NBot_pre_ex_match:
  ; 使用已登记目录的规范化绝对路径，忽略大小写/尾斜杠/./.. 差异
  StrCpy $INSTDIR "$NBotProbeDir"
  Goto NBot_pre_probe_done
NBot_pre_probe_fresh:
  ; 全新安装：规范化自选目录并锁定为规范绝对路径（拒绝相对/重解析点前缀/非法路径）
  StrCpy $NBotProbeRaw "$INSTDIR"
  Call NBotUnquotePath
  StrCmp $NBotProbeOk "1" NBot_pre_fr_clean NBot_pre_probe_bad
NBot_pre_fr_clean:
  Call NBotNormalizePath
  StrCmp $NBotProbeOk "1" NBot_pre_fr_norm NBot_pre_probe_bad
NBot_pre_fr_norm:
  StrCpy $INSTDIR "$NBotProbeCanon"
  Goto NBot_pre_probe_done
NBot_pre_probe_bad:
  Call NBotReleaseLock
  Abort "安装目录路径不安全或无法可靠规范化（相对路径/重解析点/非法字符），已中止安装且未创建任何目录。"
NBot_pre_probe_done:
  ; 4) 校验既有切换记录（相对路径/重解析点/快照）— 损坏则中止并保留现场
  Call NBotValidateExistingState
  StrCmp $NBotStateValidOk "1" NBot_pre_state_ok NBot_pre_state_bad
NBot_pre_state_bad:
  Call NBotReleaseLock
  Abort "检测到损坏或未识别的版本切换记录，已停止本次安装并保留现场，请联系维护。"
NBot_pre_state_ok:
  StrCmp $NBotStateActive "1" NBot_pre_has_active NBot_pre_no_active
NBot_pre_has_active:
  StrCmp $NBotSwitchMode "fresh" NBot_pre_active_fresh NBot_pre_active_update
NBot_pre_active_fresh:
  StrCpy $NBotMaintMode "fresh"
  Call NBotRecoverInterrupted
  ; 恢复上次中断的首次安装文件后，再按登记快照还原可能已被改写的系统登记与快捷方式
  Call NBotRestoreRegistrationFromSnapshot
  StrCmp $NBotRestoreOk "1" NBot_pre_active_fresh_ok NBot_pre_active_restore_fail
NBot_pre_active_fresh_ok:
  Goto NBot_pre_fresh_enter
NBot_pre_active_update:
  StrCpy $NBotMaintMode "update"
  Call NBotNewId
  ; 必须先把旧壳停净并确认 Job 归零，才允许恢复上一次中断的替换
  Call NBotPrestopOldTree
  StrCmp $NBotPrestopVerified "1" NBot_pre_au_prestop_ok NBot_pre_au_prestop_fail
NBot_pre_au_prestop_fail:
  Call NBotCleanupPrestopFiles
  Call NBotReleaseLock
  Abort "无法确认旧版 NBot 已彻底退出且托管进程树已归零，已中止安装替换。"
NBot_pre_au_prestop_ok:
  Call NBotRecoverInterrupted
  Call NBotRestoreRegistrationFromSnapshot
  StrCmp $NBotRestoreOk "1" NBot_pre_after_prestop NBot_pre_active_restore_fail
NBot_pre_active_restore_fail:
  Call NBotCleanupPrestopFiles
  Call NBotReleaseLock
  Abort "上一次中断安装的系统登记恢复未通过校验，已停止本次安装并保留现场，请联系维护。"
NBot_pre_no_active:
  ; 已有有效安装（含主程序已部分删除但卸载器/登记仍在的重试状态）一律走备份更新链；否则全新安装
  StrCmp $NBotProbeExisting "1" NBot_pre_update_start NBot_pre_fresh_enter
NBot_pre_update_start:
  StrCpy $NBotMaintMode "update"
  Call NBotNewId
  ; 主程序已缺失（卸载失败后的重试状态）时允许按完整快照备份并恢复该残缺旧状态
  IfFileExists "$NBotMaintExe" NBot_pre_update_has_main NBot_pre_update_partial
NBot_pre_update_partial:
  StrCpy $NBotAllowPartialOld "1"
NBot_pre_update_has_main:
  Call NBotPrestopOldTree
  StrCmp $NBotPrestopVerified "1" NBot_pre_after_prestop NBot_pre_prestop_fail
NBot_pre_prestop_fail:
  Call NBotCleanupPrestopFiles
  Call NBotReleaseLock
  Abort "无法确认旧版 NBot 已彻底退出且托管进程树已归零，已中止安装替换。"
NBot_pre_after_prestop:
  ReadRegStr $NBotOldVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  StrCmp $NBotOldVersion "" NBot_pre_legacy_version NBot_pre_oldv_ok
NBot_pre_legacy_version:
  StrCpy $NBotOldVersion "legacy"
NBot_pre_oldv_ok:
  ; 5) 备份完整旧版本（逐文件 SHA-256 快照 + robocopy + 副本逐文件校验，legacy 同样适用）
  Call NBotBackupOld
  StrCmp $NBotBackupOk "1" NBot_pre_backup_ok NBot_pre_backup_fail
NBot_pre_backup_fail:
  Call NBotCleanupPrestopFiles
  Call NBotReleaseLock
  Abort "无法创建完整旧版本恢复副本或资源快照（含逐文件哈希校验），已中止安装替换。"
NBot_pre_backup_ok:
  StrCpy $NBotSwitchFreshDirExisted ""
  StrCpy $NBotSwitchMaintenanceId "$NBotMaintId"
  StrCpy $NBotSwitchMode "update"
  StrCpy $NBotSwitchState "prepared"
  StrCpy $NBotSwitchOldVersion "$NBotOldVersion"
  StrCpy $NBotSwitchNewVersion "$NBotNewVersion"
  StrCpy $NBotSwitchNewResourcesFile ""
  Call NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_pre_done NBot_pre_update_state_fail
NBot_pre_update_state_fail:
  Call NBotCleanupPrestopFiles
  Call NBotReleaseLock
  Abort "无法原子写入版本切换记录，已中止安装替换并保留现场。"
NBot_pre_fresh_enter:
  StrCpy $NBotMaintMode "fresh"
  ; 全新安装路径也须确认没有旧壳在运行，才允许覆盖/写入
  Call NBotIsShellRunning
  StrCmp $NBotShellRunning "1" NBot_pre_fresh_blocked NBot_pre_fresh_ok
NBot_pre_fresh_blocked:
  Call NBotReleaseLock
  Abort "检测到旧版 NBot 仍在运行，已中止全新安装。"
NBot_pre_fresh_ok:
  Call NBotNewId
  ; 备份安装前已存在目录的全部原有内容（不存在/空目录记录空集），首次安装失败只还原原有并清掉本次新文件
  Call NBotBackupFreshExisting
  StrCmp $NBotBackupOk "1" NBot_pre_fresh_backup_ok NBot_pre_fresh_backup_fail
NBot_pre_fresh_backup_fail:
  Call NBotReleaseLock
  Abort "无法创建首次安装前目录快照与恢复副本，已中止全新安装并保留现场。"
NBot_pre_fresh_backup_ok:
  StrCpy $NBotSwitchMaintenanceId "$NBotMaintId"
  StrCpy $NBotSwitchMode "fresh"
  StrCpy $NBotSwitchState "prepared"
  StrCpy $NBotSwitchOldVersion ""
  StrCpy $NBotSwitchNewVersion "$NBotNewVersion"
  StrCpy $NBotSwitchNewResourcesFile ""
  Call NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_pre_done NBot_pre_fresh_write_fail
NBot_pre_fresh_write_fail:
  Call NBotReleaseLock
  Abort "无法原子写入版本切换记录，已中止全新安装并保留现场。"
NBot_pre_done:
!macroend

; 阶段 A 校验（文件复制完成后、任何系统登记/卸载器/快捷方式写入前）：失败立即回滚并中止；
; 校验通过继续持有维护锁进入阶段 B。
!macro NSIS_HOOK_VERIFYINSTALL
  Call NBotValidateInstall
  StrCmp $NBotValidateOk "1" NBot_verify_ok NBot_verify_fail
NBot_verify_fail:
  StrCmp $NBotRollbackOk "1" NBot_verify_rolled NBot_verify_rbfail
NBot_verify_rolled:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本安装校验失败，已回滚原版本并中止安装（系统登记与快捷方式尚未改写）。"
NBot_verify_rbfail:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本安装校验失败且原版本恢复未通过；已保留恢复副本与切换记录，请保留本机并联系维护。"
NBot_verify_ok:
!macroend

; 阶段 B 写入前：记录原系统登记存在性/旧值并备份旧快捷方式；记录失败则回滚文件并中止。
!macro NSIS_HOOK_PREREGISTER
  Call NBotCaptureRegistration
  StrCmp $NBotRegCaptureOk "1" NBot_prereg_ok NBot_prereg_fail
NBot_prereg_fail:
  Call NBotRollbackInstallFiles
  StrCmp $NBotRollbackOk "1" NBot_prereg_rb_ok NBot_prereg_rb_fail
NBot_prereg_rb_ok:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "无法记录原有系统登记状态，已回滚原版本并中止安装。"
NBot_prereg_rb_fail:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "无法记录原有系统登记状态且原版本回滚未通过；已保留恢复副本与切换记录，请保留本机并联系维护。"
NBot_prereg_ok:
!macroend

; 阶段 B 提交（回读核验 + 持久化 committed）：
; 模板已写入卸载器/系统登记/快捷方式；先回读核验全部一致，再调用提交子命令。
; 任一失败立即按快照补偿系统登记与快捷方式、回滚文件并中止；全部成功才释放维护锁。
!macro NSIS_HOOK_POSTINSTALL
  Call NBotVerifyRegistration
  StrCmp $NBotRegVerifyOk "1" NBot_post_reg_ok NBot_post_reg_fail
NBot_post_reg_fail:
  Call NBotCompensateRegistration
  Call NBotRollbackInstallFiles
  StrCmp $NBotRestoreOk "1" NBot_post_reg_rb1 NBot_post_reg_fail_end
NBot_post_reg_rb1:
  StrCmp $NBotRollbackOk "1" NBot_post_reg_comp_ok NBot_post_reg_fail_end
NBot_post_reg_comp_ok:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本系统登记回读校验失败，已恢复原版本文件与登记并中止安装。"
NBot_post_reg_fail_end:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本系统登记回读校验失败且恢复未通过；已保留恢复副本与切换记录，请保留本机并联系维护。"
NBot_post_reg_ok:
  Call NBotCommitInstall
  StrCmp $NBotCommitOk "1" NBot_post_commit_ok NBot_post_commit_fail
NBot_post_commit_fail:
  Call NBotCompensateRegistration
  Call NBotRollbackInstallFiles
  StrCmp $NBotRestoreOk "1" NBot_post_commit_rb1 NBot_post_commit_fail_end
NBot_post_commit_rb1:
  StrCmp $NBotRollbackOk "1" NBot_post_commit_comp_ok NBot_post_commit_fail_end
NBot_post_commit_comp_ok:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本提交记录失败，已恢复原版本文件与登记并中止安装。"
NBot_post_commit_fail_end:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本提交失败且恢复未通过；已保留恢复副本与切换记录，请保留本机并联系维护。"
NBot_post_commit_ok:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $NBotProductRoot "${NBOT_LOCAL_APP_DATA}\com.nbot.desktop"
  StrCpy $NBotMaintRoot "$NBotProductRoot\maintenance"
  StrCpy $NBotMaintExe "$INSTDIR\${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintExeName "${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintWorkerExe "$INSTDIR\worker\node.exe"
  StrCpy $NBotNewVersion "${VERSION}"
  StrCpy $NBotMaintTool ""
  StrCpy $NBotCleanupOk 0
  Call un.NBotInit
  StrCmp $NBotInitOk "1" NBot_un_init_ok NBot_un_init_fail
NBot_un_init_fail:
  Abort "NBot 维护目录路径不安全（重解析点或无法创建），已中止卸载。"
NBot_un_init_ok:
  Call un.NBotAcquireLock
  StrCmp $NBotMaintLockHandle "" NBot_un_partial NBot_un_locked
NBot_un_partial:
  Abort "另一个 NBot 安装或维护操作正在进行，请稍后重试。"
NBot_un_locked:
  ; 删除前校验产品根/维护目录/安装目录/worker/Roaming 目录均非重解析点
  StrCpy $NBotCheckPath "$NBotProductRoot"
  Call un.NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_un_paths1 NBot_un_paths_bad
NBot_un_paths1:
  StrCpy $NBotCheckPath "$NBotMaintRoot"
  Call un.NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_un_paths2 NBot_un_paths_bad
NBot_un_paths2:
  StrCpy $NBotCheckPath "$INSTDIR"
  Call un.NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_un_paths_inst NBot_un_paths_bad
NBot_un_paths_inst:
  StrCpy $NBotCheckPath "$NBotProductRoot\worker"
  Call un.NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_un_paths3 NBot_un_paths_bad
NBot_un_paths3:
  StrCpy $NBotCheckPath "${NBOT_ROAMING_APP_DATA}\${BUNDLEID}"
  Call un.NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_un_paths_ok NBot_un_paths_bad
NBot_un_paths_bad:
  Call un.NBotReleaseLock
  Abort "检测到 NBot 产品目录或维护目录为链接/重解析点，已停止卸载并保留现场。"
NBot_un_paths_ok:
  ; 区分更新模式与显式卸载；两者都全程持有同一维护锁，直到 FINALIZE 才释放。
  StrCpy $NBotMaintMode "uninstall"
  StrCmp $UpdateMode "1" NBot_un_mode_update NBot_un_mode_ready
NBot_un_mode_update:
  StrCpy $NBotMaintMode "update"
NBot_un_mode_ready:
  Call un.NBotNewId
  ; 显式卸载在停旧壳/删文件前确认资料将丢失；取消时释放锁并中止，不改动任何文件。
  StrCmp $NBotMaintMode "uninstall" NBot_un_confirm NBot_un_prestop_check
NBot_un_confirm:
  IfSilent NBot_un_prestop_check
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "${NBOT_UNINSTALL_PROMPT}" IDOK NBot_un_prestop_check IDCANCEL NBot_un_cancel
NBot_un_cancel:
  Call un.NBotReleaseLock
  Abort "已取消卸载。"
NBot_un_prestop_check:
  IfFileExists "$NBotMaintExe" NBot_un_has_old NBot_un_preuninstall_done
NBot_un_has_old:
  Call un.NBotPrestopOldTree
  StrCmp $NBotPrestopVerified "1" NBot_un_preuninstall_done NBot_un_prestop_fail
NBot_un_prestop_fail:
  Call un.NBotCleanupPrestopFiles
  Call un.NBotReleaseLock
  Abort "无法确认旧版 NBot 已彻底退出且托管进程树已归零，已中止卸载。"
NBot_un_preuninstall_done:
  ; 锁句柄继续持有：PRECOMMIT 验净/清资料，FINALIZE 才清理登记、卸载器与空目录并释放锁。
!macroend

; 卸载 PRECOMMIT（全程持同一维护锁）：主程序/关键资源已删 → 清除能力标记并枚举安装目录确认
; 除卸载器外无残留 → 显式卸载逐项清理产品专属资料并检查返回值与残留（/UPDATE 跳过资料清理）。
; 任一步失败立即 Abort：uninstall.exe 与完整 Windows 卸载登记 100% 原样保留，可从原入口重试。
!macro NSIS_HOOK_PRECOMMITUNINSTALL
  StrCmp $NBotMaintLockHandle "" NBot_precommit_nolock NBot_precommit_lock_ok
NBot_precommit_nolock:
  Abort "卸载校验阶段未持有维护锁，已停止并保留现场。"
NBot_precommit_lock_ok:
  IfFileExists "$NBotMaintExe" NBot_precommit_install_left
  IfFileExists "$NBotMaintWorkerExe" NBot_precommit_install_left
  IfFileExists "$INSTDIR\worker\worker.mjs" NBot_precommit_install_left
  IfFileExists "$INSTDIR\worker\bundle-manifest.json" NBot_precommit_install_left
  Goto NBot_precommit_install_gone
NBot_precommit_install_left:
  Abort "卸载未能删除 NBot 主程序或随包资源（可能被占用），已停止收尾并保留本机资料与卸载入口，请关闭占用程序后重试。"
NBot_precommit_install_gone:
  Call un.NBotPreCommitCheckInstallDir
  StrCmp $NBotCleanupOk "1" NBot_precommit_dir_ok NBot_precommit_dir_fail
NBot_precommit_dir_fail:
  Abort "卸载未能删净 NBot 安装目录或无法确认目录状态（可能被占用），已停止收尾并保留本机资料与卸载入口，请关闭占用程序后重试。"
NBot_precommit_dir_ok:
  StrCmp $NBotMaintMode "uninstall" NBot_precommit_clean NBot_precommit_done
NBot_precommit_clean:
  Call un.NBotCleanProductData
  StrCmp $NBotCleanupOk "1" NBot_precommit_done NBot_precommit_clean_fail
NBot_precommit_clean_fail:
  Abort "清理 NBot 本机专属资料失败（可能被占用），已停止收尾并保留现场与卸载入口；请关闭占用程序后从原入口重试卸载。"
NBot_precommit_done:
!macroend

; 卸载 FINALIZE（仍持同一维护锁）：仅在 PRECOMMIT 全部通过后，按序受检清理快捷方式/关联、
; 删除 UNINSTKEY/MANUPRODUCTKEY、删除卸载器、移除空安装目录，最后删锁文件并释放维护锁；
; /UPDATE 模式只删锁文件并释放维护锁，明确跳过资料、登记与卸载器清理。
!macro NSIS_HOOK_FINALIZEUNINSTALL
  Call un.NBotFinalizeUninstall
!macroend

!endif
