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
  StrCmp $2 "snapshotMode=" 0 NBot_${S}_load_loop
  StrCpy $NBotSwitchSnapshotMode $1 "" 13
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

; 上次安装中断（prepared/replacing）时，先恢复同一完整旧版本并校验，再允许继续。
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
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_${S}_rec_fresh_hist NBot_${S}_rec_abort_preserve
NBot_${S}_rec_fresh_hist:
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  Goto NBot_${S}_rec_done
NBot_${S}_rec_update:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rec_abort_preserve
  StrCmp $NBotSwitchSnapshotMode "sha256" NBot_${S}_rec_snap_mode NBot_${S}_rec_abort_preserve
NBot_${S}_rec_snap_mode:
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rec_abort_preserve
  StrCpy $NBotCheckPath "$NBotMaintRoot\$NBotSwitchBackupDir"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_rec_backup_safe NBot_${S}_rec_abort_preserve
NBot_${S}_rec_backup_safe:
  StrCpy $NBotCheckPath "$NBotMaintRoot\$NBotSwitchOldResourcesFile"
  Call ${P}NBotCheckPathNoReparse
  StrCmp $NBotPathOk "1" NBot_${S}_rec_snap_safe NBot_${S}_rec_abort_preserve
NBot_${S}_rec_snap_safe:
  IfFileExists "$NBotMaintRoot\$NBotSwitchBackupDir\*.*" NBot_${S}_rec_precheck NBot_${S}_rec_abort_preserve
NBot_${S}_rec_precheck:
  ; 先核对恢复副本与快照逐文件哈希一致，再覆盖安装目录
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$NBotMaintRoot\$NBotSwitchBackupDir" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rec_copy NBot_${S}_rec_abort_preserve
NBot_${S}_rec_copy:
  nsExec::ExecToStack 'robocopy "$NBotMaintRoot\$NBotSwitchBackupDir" "$INSTDIR" /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  StrCpy $NBotCopyCode $0
  Call ${P}NBotCheckRobocopyResult
  StrCmp $NBotCopyOk "1" NBot_${S}_rec_verify NBot_${S}_rec_abort_preserve
NBot_${S}_rec_verify:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$INSTDIR" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rec_ok NBot_${S}_rec_abort_preserve
NBot_${S}_rec_ok:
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
  ; 必需文件清单校验（不能仅凭单个 exe 存在放行）
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\$NBotMaintExeName" 0 NBot_${S}_backup_fail
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\worker\node.exe" 0 NBot_${S}_backup_fail
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\worker\worker.mjs" 0 NBot_${S}_backup_fail
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\worker\bundle-manifest.json" 0 NBot_${S}_backup_fail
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
NBot_${S}_rb_fresh:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_${S}_rb_fresh_hist NBot_${S}_rb_done
NBot_${S}_rb_fresh_hist:
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  StrCpy $NBotRollbackOk 1
  Goto NBot_${S}_rb_done
NBot_${S}_rb_update:
  StrCmp $NBotMaintTool "" NBot_${S}_rb_done
  IfFileExists "$NBotMaintTool" NBot_${S}_rb_tool_ok NBot_${S}_rb_done
NBot_${S}_rb_tool_ok:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rb_done
  StrCmp $NBotSwitchSnapshotMode "sha256" NBot_${S}_rb_snap_ok NBot_${S}_rb_done
NBot_${S}_rb_snap_ok:
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rb_done
  StrCpy $NBotCheckPath "$NBotMaintRoot\$NBotSwitchBackupDir"
  Call ${P}NBotCheckDirSafe
  StrCmp $NBotPathOk "1" NBot_${S}_rb_backup_safe NBot_${S}_rb_done
NBot_${S}_rb_backup_safe:
  StrCpy $NBotCheckPath "$NBotMaintRoot\$NBotSwitchOldResourcesFile"
  Call ${P}NBotCheckPathNoReparse
  StrCmp $NBotPathOk "1" NBot_${S}_rb_snap_safe NBot_${S}_rb_done
NBot_${S}_rb_snap_safe:
  IfFileExists "$NBotMaintRoot\$NBotSwitchBackupDir\*.*" NBot_${S}_rb_check_backup NBot_${S}_rb_done
NBot_${S}_rb_check_backup:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$NBotMaintRoot\$NBotSwitchBackupDir" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rb_copy NBot_${S}_rb_done
NBot_${S}_rb_copy:
  nsExec::ExecToStack 'robocopy "$NBotMaintRoot\$NBotSwitchBackupDir" "$INSTDIR" /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  StrCpy $NBotCopyCode $0
  Call ${P}NBotCheckRobocopyResult
  StrCmp $NBotCopyOk "1" NBot_${S}_rb_verify NBot_${S}_rb_done
NBot_${S}_rb_verify:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-restore --install-dir "$INSTDIR" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rb_restored NBot_${S}_rb_done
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

; 安装后校验新资源并提交版本切换记录；失败由调用方回滚。
Function ${P}NBotVerifyAndRecord
  Push $0
  Push $1
  StrCpy $NBotVerifyOk 0
  StrCmp $NBotMaintTool "" NBot_${S}_verify_done
  IfFileExists "$NBotMaintTool" NBot_${S}_verify_run NBot_${S}_verify_done
NBot_${S}_verify_run:
  nsExec::ExecToStack '"$NBotMaintTool" --nbot-maintenance verify-and-record --maintenance-root "$NBotMaintRoot" --install-dir "$INSTDIR" --maintenance-id "$NBotMaintId" --new-version "$NBotNewVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_verify_ok NBot_${S}_verify_done
NBot_${S}_verify_ok:
  StrCpy $NBotVerifyOk 1
NBot_${S}_verify_done:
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

; 显式卸载：核对安装目录已删净（主程序与随包资源由模板 Section Uninstall 删除）。
; 卸载后安装目录只应剩运行时写入的维护能力标记（不在随包清单中）；删除该标记并移除空目录，
; 仍残留任何文件/子目录则置 $NBotCleanupOk=0，由调用方在清理本机资料之前中止并保留现场。
Function ${P}NBotCleanInstallDir
  StrCpy $NBotCleanupOk 1
  StrCpy $NBotCheckPath "$INSTDIR\maintenance-capability"
  Call ${P}NBotDeleteFileChecked
  StrCmp $NBotCleanupOk "1" NBot_${S}_cid_dir NBot_${S}_cid_done
NBot_${S}_cid_dir:
  IfFileExists "$INSTDIR" NBot_${S}_cid_rm NBot_${S}_cid_done
NBot_${S}_cid_rm:
  ClearErrors
  RMDir "$INSTDIR"
  IfErrors NBot_${S}_cid_fail
  IfFileExists "$INSTDIR" NBot_${S}_cid_fail NBot_${S}_cid_done
NBot_${S}_cid_fail:
  StrCpy $NBotCleanupOk 0
NBot_${S}_cid_done:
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

!macroend

!insertmacro NBot_DefineOps "" Inst
!insertmacro NBot_DefineOps "un." Un

!macro NSIS_HOOK_PREINSTALL
  StrCpy $NBotProductRoot "${NBOT_LOCAL_APP_DATA}\com.nbot.desktop"
  StrCpy $NBotMaintRoot "$NBotProductRoot\maintenance"
  StrCpy $NBotMaintExe "$INSTDIR\${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintExeName "${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintWorkerExe "$INSTDIR\worker\node.exe"
  StrCpy $NBotNewVersion "${VERSION}"
  StrCpy $NBotStateFile "$NBotMaintRoot\switch-state.ini"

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
  Goto NBot_pre_after_prestop
NBot_pre_no_active:
  IfFileExists "$NBotMaintExe" NBot_pre_update_start NBot_pre_fresh_enter
NBot_pre_update_start:
  StrCpy $NBotMaintMode "update"
  Call NBotNewId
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
  StrCpy $NBotSwitchMaintenanceId "$NBotMaintId"
  StrCpy $NBotSwitchMode "fresh"
  StrCpy $NBotSwitchState "prepared"
  StrCpy $NBotSwitchOldVersion ""
  StrCpy $NBotSwitchNewVersion "$NBotNewVersion"
  StrCpy $NBotSwitchBackupDir ""
  StrCpy $NBotSwitchOldResourcesFile ""
  StrCpy $NBotSwitchNewResourcesFile ""
  StrCpy $NBotSwitchSnapshotMode "legacy"
  Call NBotWriteState
  StrCmp $NBotStateWriteOk "1" NBot_pre_done NBot_pre_fresh_write_fail
NBot_pre_fresh_write_fail:
  Call NBotReleaseLock
  Abort "无法原子写入版本切换记录，已中止全新安装并保留现场。"
NBot_pre_done:
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Call NBotVerifyAndRecord
  StrCmp $NBotVerifyOk "1" NBot_post_verified NBot_post_commit_fail
NBot_post_commit_fail:
  Call NBotRollbackToBackup
  StrCmp $NBotRollbackOk "1" NBot_post_rolled_back NBot_post_rollback_failed
NBot_post_rollback_failed:
  Abort "新版本资源校验失败，且旧版本恢复校验未通过；已保留恢复副本与切换记录，请保留本机并联系维护。"
NBot_post_rolled_back:
  Call NBotReleaseLock
  Call NBotCleanupPrestopFiles
  Abort "新版本资源校验失败，已恢复原版本并中止安装替换。"
NBot_post_verified:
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
  ; 区分更新模式与显式卸载；两者都全程持有同一维护锁，直到 POSTUNINSTALL 才释放。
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
  ; 锁句柄继续持有：正式卸载 Section 删除主程序/资源后由 NSIS_HOOK_POSTUNINSTALL 清理资料并释放。
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 此时模板已删除主程序、随包资源、卸载器、快捷方式与注册表项；
  ; 同一维护锁句柄自 PREUNINSTALL 起未换名、未释放，下面核对删除结果并在清理完成后才释放。
  StrCmp $NBotMaintLockHandle "" NBot_post_nolock NBot_post_lock_ok
NBot_post_nolock:
  Abort "卸载收尾时未持有维护锁，已停止并保留现场。"
NBot_post_lock_ok:
  ; 主程序与随包关键资源必须确已删除；失败即停止，不清理本机资料。
  IfFileExists "$NBotMaintExe" NBot_post_install_left
  IfFileExists "$NBotMaintWorkerExe" NBot_post_install_left
  IfFileExists "$INSTDIR\worker\worker.mjs" NBot_post_install_left
  IfFileExists "$INSTDIR\worker\bundle-manifest.json" NBot_post_install_left
  Goto NBot_post_install_gone
NBot_post_install_left:
  Abort "卸载未能删除 NBot 主程序或随包资源（可能被占用），已停止收尾并保留本机资料，请关闭占用程序后重试。"
NBot_post_install_gone:
  StrCmp $NBotMaintMode "uninstall" NBot_post_inst_check NBot_post_release
NBot_post_inst_check:
  ; 显式卸载：先确认安装目录除运行时能力标记外无任何残留，再删除能力标记与空目录；
  ; 仍有残留（例如其他随包文件被占用）则先中止，保留本机身份与资料。
  Call un.NBotCleanInstallDir
  StrCmp $NBotCleanupOk "1" NBot_post_clean NBot_post_inst_left
NBot_post_inst_left:
  Abort "卸载未能删净 NBot 安装目录（可能被占用），已停止收尾并保留本机资料，请关闭占用程序后重试。"
NBot_post_clean:
  ; 显式卸载：主程序与资源删除后，仍在同一维护锁内清理产品专属资料并逐项核对结果。
  Call un.NBotCleanProductData
  StrCmp $NBotCleanupOk "1" NBot_post_clean_ok NBot_post_clean_fail
NBot_post_clean_fail:
  Abort "清理 NBot 本机资料失败（可能被占用），已停止并保留现场；请关闭占用程序后重试卸载。"
NBot_post_clean_ok:
  ; 产品专属资料已全部清完。锁文件在持锁时标记删除（句柄以 DELETE 访问 + FILE_SHARE_DELETE 打开），
  ; 并核对删除结果；之后才释放同一维护锁句柄。
  System::Call 'kernel32::DeleteFileW(w "$NBotMaintRoot\maintenance.lock") i .r0'
  IntCmp $0 0 NBot_post_lock_fail NBot_post_lock_deleted NBot_post_lock_deleted
NBot_post_lock_fail:
  ; 仅当锁文件或路径确已不存在（ERROR_FILE_NOT_FOUND=2 / ERROR_PATH_NOT_FOUND=3）时视为成功。
  System::Call 'kernel32::GetLastError() i .r1'
  StrCmp $1 "2" NBot_post_lock_deleted
  StrCmp $1 "3" NBot_post_lock_deleted
  Call un.NBotReleaseLock
  Goto NBot_post_final_fail
NBot_post_lock_deleted:
  IfFileExists "$NBotMaintRoot\maintenance.lock" NBot_post_lock_left NBot_post_lock_release
NBot_post_lock_left:
  Call un.NBotReleaseLock
  Goto NBot_post_final_fail
NBot_post_lock_release:
  ; 锁文件已标记删除、产品资料已清完，此时才释放同一维护锁句柄；释放后仅移除空目录。
  Call un.NBotReleaseLock
  ClearErrors
  RMDir "$NBotMaintRoot"
  IfErrors NBot_post_final_fail
  ClearErrors
  RMDir "$NBotProductRoot"
  IfErrors NBot_post_final_fail
  Goto NBot_post_done
NBot_post_final_fail:
  Abort "卸载已清理本机资料并释放维护锁，但删除锁文件或空目录失败，请手动检查残留目录。"
NBot_post_release:
  ; 更新模式（/UPDATE）：只释放维护锁；绝不清理 DPAPI 密文、安装号、停工补证或维护记录。
  Call un.NBotReleaseLock
NBot_post_done:
!macroend

!endif
