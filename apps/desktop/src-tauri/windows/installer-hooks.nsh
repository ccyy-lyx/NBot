; NBot Windows NSIS 安装/更新/卸载维护钩子（事项 74 · M3/S14 / DR-07）
; 顺序：取同用户维护锁 → 恢复上次中断 → 预停旧壳并核对托管 Job 归零与旧壳退出 →
;       备份旧版完整资源与快照 → 写切换记录 → 安装器复制 → 新资源校验并提交或恢复完整旧版 → 解锁。
; 红线：绝不按进程名结束所有 node.exe；仅核对/停止本产品当前用户安装；不触碰独立 CLI 目录与数据。

!ifndef NBOT_MAINTENANCE_HOOKS
!define NBOT_MAINTENANCE_HOOKS

!define NBOT_UNINSTALL_PROMPT "卸载将清除本机 NBot 桌面凭证、设备身份与尚未补交的停工记录（这些记录会丢失）。$\r$\n$\r$\n离线也可以卸载；独立命令行 CLI 的配置和目录不受影响。$\r$\n卸载后中枢上的旧设备登记可由主人在其他设备上单独停用。$\r$\n$\r$\n是否继续卸载？"

Var /GLOBAL NBotMaintRoot
Var /GLOBAL NBotMaintLockHandle
Var /GLOBAL NBotMaintExe
Var /GLOBAL NBotMaintExeName
Var /GLOBAL NBotMaintWorkerExe
Var /GLOBAL NBotMaintId
Var /GLOBAL NBotMaintMode
Var /GLOBAL NBotOldVersion
Var /GLOBAL NBotNewVersion
Var /GLOBAL NBotPrestopVerified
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

; 同一套维护操作同时生成安装器函数与卸载器（un.）函数；两处运行时互不共享栈。
!macro NBot_DefineOps P S

Function ${P}NBotInit
  StrCpy $NBotMaintRoot "$LOCALAPPDATA\com.nbot.desktop\maintenance"
  CreateDirectory "$LOCALAPPDATA\com.nbot.desktop"
  CreateDirectory "$NBotMaintRoot"
FunctionEnd

; CreateFileW share=0 作为当前用户排他维护锁；进程异常退出由内核释放句柄。
Function ${P}NBotAcquireLock
  Push $0
  StrCpy $NBotMaintLockHandle ""
  System::Call 'kernel32::CreateFileW(w "$NBotMaintRoot\maintenance.lock", i 0xC0000000, i 0, p 0, i 4, i 128, p 0) p .r0'
  StrCmp $0 "-1" NBot_${S}_lock_busy
  StrCmp $0 "0" NBot_${S}_lock_busy
  StrCpy $NBotMaintLockHandle $0
  Goto NBot_${S}_lock_done
NBot_${S}_lock_busy:
  StrCpy $NBotMaintLockHandle ""
NBot_${S}_lock_done:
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

Function ${P}NBotWritePrestopReq
  Push $0
  FileOpen $0 "$NBotMaintRoot\prestop-request.ini" w
  FileWrite $0 "maintenanceId=$NBotMaintId$\r$\n"
  FileWrite $0 "mode=$NBotMaintMode$\r$\n"
  FileWrite $0 "requestedAtMs=0$\r$\n"
  FileClose $0
  Pop $0
FunctionEnd

; 写停机回执：shellPid=0000000000 表示安装器已确认旧壳未运行或旧版人工确认已清空。
Function ${P}NBotWriteReceipt
  Push $0
  Push $1
  FileOpen $0 "$NBotMaintRoot\prestop-receipt.ini" w
  FileWrite $0 "maintenanceId=$NBotMaintId$\r$\n"
  FileWrite $0 "mode=$NBotMaintMode$\r$\n"
  FileWrite $0 "shellPid=0000000000$\r$\n"
  FileWrite $0 "hostedProcesses=0$\r$\n"
  FileWrite $0 "jobReaped=1$\r$\n"
  FileWrite $0 "exitDispatched=1$\r$\n"
  FileWrite $0 "manualConfirmation=$NBotReceiptManual$\r$\n"
  FileWrite $0 "completedAtMs=0$\r$\n"
  FileClose $0
  Pop $1
  Pop $0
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

; 等待旧壳进程退出（最多 5 秒），退出或不存在均计为已退出。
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

; 预停旧壳：新版必须有同用户维护回执且旧壳已退出；旧版缺回执时提示主人彻底退出并核对已清空。
Function ${P}NBotPrestopOldTree
  StrCpy $NBotPrestopVerified 0
  IfFileExists "$INSTDIR\maintenance-capability" NBot_${S}_presto_capable NBot_${S}_presto_legacy
NBot_${S}_presto_capable:
  Call ${P}NBotIsShellRunning
  StrCmp $NBotShellRunning "1" NBot_${S}_presto_waiting NBot_${S}_presto_not_running
NBot_${S}_presto_not_running:
  StrCpy $NBotReceiptManual 0
  Call ${P}NBotWriteReceipt
  StrCpy $NBotPrestopVerified 1
  Goto NBot_${S}_presto_done
NBot_${S}_presto_waiting:
  Delete "$NBotMaintRoot\prestop-request.ini"
  Delete "$NBotMaintRoot\prestop-receipt.ini"
  Call ${P}NBotWritePrestopReq
  StrCpy $NBotWaitCount 0
NBot_${S}_presto_loop:
  IfFileExists "$NBotMaintRoot\prestop-receipt.ini" NBot_${S}_presto_read NBot_${S}_presto_sleep
NBot_${S}_presto_read:
  Call ${P}NBotParseReceipt
  StrCmp $NBotReceiptOk "1" NBot_${S}_presto_exit NBot_${S}_presto_sleep
NBot_${S}_presto_exit:
  StrCpy $NBotWaitPid $NBotReceiptPid
  Call ${P}NBotWaitPidExit
  StrCmp $NBotPidExited "1" NBot_${S}_presto_ok NBot_${S}_presto_sleep
NBot_${S}_presto_ok:
  StrCpy $NBotPrestopVerified 1
  Delete "$NBotMaintRoot\prestop-request.ini"
  Goto NBot_${S}_presto_done
NBot_${S}_presto_sleep:
  IntOp $NBotWaitCount $NBotWaitCount + 1
  IntCmp $NBotWaitCount 120 NBot_${S}_presto_done NBot_${S}_presto_done NBot_${S}_presto_delay
NBot_${S}_presto_delay:
  Sleep 250
  Goto NBot_${S}_presto_loop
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
  StrCpy $NBotPrestopVerified 1
NBot_${S}_presto_done:
FunctionEnd

; 写持久版本切换记录（prepared/replacing/committed/rolledBack 共用同一字段集）。
Function ${P}NBotWriteState
  Push $0
  FileOpen $0 "$NBotMaintRoot\switch-state.ini" w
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
  FileClose $0
  Pop $0
FunctionEnd

; 读取切换记录；逐行去行尾再按前缀取值。
Function ${P}NBotLoadState
  Push $0
  Push $1
  Push $2
  StrCpy $NBotSwitchMaintenanceId ""
  StrCpy $NBotSwitchMode ""
  StrCpy $NBotSwitchState ""
  StrCpy $NBotSwitchOldVersion ""
  StrCpy $NBotSwitchNewVersion ""
  StrCpy $NBotSwitchBackupDir ""
  StrCpy $NBotSwitchOldResourcesFile ""
  StrCpy $NBotSwitchNewResourcesFile ""
  StrCpy $NBotSwitchSnapshotMode "legacy"
  ClearErrors
  FileOpen $0 "$NBotMaintRoot\switch-state.ini" r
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

; 上次安装中断（prepared/replacing）时，先恢复同一完整旧版本并校验，再允许继续。
Function ${P}NBotRecoverInterrupted
  Push $0
  Push $1
  IfFileExists "$NBotMaintRoot\switch-state.ini" NBot_${S}_rec_read NBot_${S}_rec_done
NBot_${S}_rec_read:
  Call ${P}NBotLoadState
  StrCmp $NBotSwitchState "prepared" NBot_${S}_rec_active
  StrCmp $NBotSwitchState "replacing" NBot_${S}_rec_active
  Goto NBot_${S}_rec_done
NBot_${S}_rec_active:
  StrCmp $NBotSwitchMode "fresh" NBot_${S}_rec_fresh NBot_${S}_rec_update
NBot_${S}_rec_fresh:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  Goto NBot_${S}_rec_done
NBot_${S}_rec_update:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rec_abort
  IfFileExists "$NBotMaintRoot\$NBotSwitchBackupDir\*.*" NBot_${S}_rec_copy NBot_${S}_rec_abort
NBot_${S}_rec_copy:
  nsExec::ExecToStack 'robocopy "$NBotMaintRoot\$NBotSwitchBackupDir" "$INSTDIR" /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  IntCmp $0 8 NBot_${S}_rec_verify NBot_${S}_rec_abort NBot_${S}_rec_abort
NBot_${S}_rec_verify:
  StrCmp $NBotSwitchSnapshotMode "sha256" 0 NBot_${S}_rec_ok
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rec_abort
  IfFileExists "$NBotMaintRoot\$NBotSwitchOldResourcesFile" NBot_${S}_rec_restore_check NBot_${S}_rec_abort
NBot_${S}_rec_restore_check:
  nsExec::ExecToStack '"$NBotMaintExe" --nbot-maintenance verify-restore --install-dir "$INSTDIR" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rec_ok NBot_${S}_rec_abort
NBot_${S}_rec_ok:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  Goto NBot_${S}_rec_done
NBot_${S}_rec_abort:
  Call ${P}NBotReleaseLock
  Abort "上次安装中断后的旧版本恢复未通过完整校验，已停止本次安装；请保留本机恢复副本并联系维护。"
NBot_${S}_rec_done:
  Pop $1
  Pop $0
FunctionEnd

; 更新前备份完整旧版本并（新版能力存在时）生成逐文件摘要旧资源集。
Function ${P}NBotBackupOld
  Push $0
  Push $1
  Push $2
  StrCpy $NBotBackupOk 0
  StrCpy $NBotSwitchBackupDir "rollback\$NBotMaintId"
  StrCpy $NBotSwitchOldResourcesFile ""
  StrCpy $NBotSwitchNewResourcesFile ""
  StrCpy $NBotSwitchSnapshotMode "legacy"
  CreateDirectory "$NBotMaintRoot\rollback"
  CreateDirectory "$NBotMaintRoot\rollback\$NBotMaintId"
  CreateDirectory "$NBotMaintRoot\records"
  CreateDirectory "$NBotMaintRoot\records\$NBotMaintId"
  IfFileExists "$INSTDIR\maintenance-capability" NBot_${S}_backup_snapshot NBot_${S}_backup_copy
NBot_${S}_backup_snapshot:
  StrCpy $NBotSwitchSnapshotMode "sha256"
  StrCpy $NBotSwitchOldResourcesFile "records\$NBotMaintId\old-resources.json"
  nsExec::ExecToStack '"$NBotMaintExe" --nbot-maintenance snapshot --install-dir "$INSTDIR" --out "$NBotMaintRoot\records\$NBotMaintId\old-resources.json" --version "$NBotOldVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_backup_copy NBot_${S}_backup_done
NBot_${S}_backup_copy:
  nsExec::ExecToStack 'robocopy "$INSTDIR" "$NBotMaintRoot\rollback\$NBotMaintId" /E /COPY:DAT /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  IntCmp $0 8 NBot_${S}_backup_ok NBot_${S}_backup_done NBot_${S}_backup_done
NBot_${S}_backup_ok:
  IfFileExists "$NBotMaintRoot\rollback\$NBotMaintId\$NBotMaintExeName" NBot_${S}_backup_verify NBot_${S}_backup_done
NBot_${S}_backup_verify:
  StrCmp $NBotSwitchSnapshotMode "sha256" 0 NBot_${S}_backup_verified
  IfFileExists "$NBotMaintRoot\records\$NBotMaintId\old-resources.json" NBot_${S}_backup_verified NBot_${S}_backup_done
NBot_${S}_backup_verified:
  StrCpy $NBotBackupOk 1
NBot_${S}_backup_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 清理旧版/失败新版的切换结果并核对完整旧版已恢复。
Function ${P}NBotRollbackToBackup
  Push $0
  Push $1
  StrCpy $NBotRollbackOk 0
  StrCmp $NBotSwitchMode "fresh" NBot_${S}_rollback_fresh NBot_${S}_rollback_update
NBot_${S}_rollback_fresh:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  StrCpy $NBotRollbackOk 1
  Goto NBot_${S}_rollback_done
NBot_${S}_rollback_update:
  StrCmp $NBotSwitchBackupDir "" NBot_${S}_rollback_done
  IfFileExists "$NBotMaintRoot\$NBotSwitchBackupDir\*.*" NBot_${S}_rollback_copy NBot_${S}_rollback_done
NBot_${S}_rollback_copy:
  nsExec::ExecToStack 'robocopy "$NBotMaintRoot\$NBotSwitchBackupDir" "$INSTDIR" /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
  Pop $0
  Pop $1
  IntCmp $0 8 NBot_${S}_rollback_verify NBot_${S}_rollback_done NBot_${S}_rollback_done
NBot_${S}_rollback_verify:
  StrCmp $NBotSwitchSnapshotMode "sha256" 0 NBot_${S}_rollback_ok
  StrCmp $NBotSwitchOldResourcesFile "" NBot_${S}_rollback_done
  IfFileExists "$NBotMaintRoot\$NBotSwitchOldResourcesFile" NBot_${S}_rollback_restore_check NBot_${S}_rollback_done
NBot_${S}_rollback_restore_check:
  nsExec::ExecToStack '"$NBotMaintExe" --nbot-maintenance verify-restore --install-dir "$INSTDIR" --snapshot "$NBotMaintRoot\$NBotSwitchOldResourcesFile"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_rollback_ok NBot_${S}_rollback_done
NBot_${S}_rollback_ok:
  StrCpy $NBotSwitchState "rolledBack"
  Call ${P}NBotAppendHistory
  Delete "$NBotMaintRoot\switch-state.ini"
  StrCpy $NBotRollbackOk 1
NBot_${S}_rollback_done:
  Pop $1
  Pop $0
FunctionEnd

; 安装后校验新资源并提交版本切换记录；失败由调用方回滚。
Function ${P}NBotVerifyAndRecord
  Push $0
  Push $1
  StrCpy $NBotVerifyOk 0
  nsExec::ExecToStack '"$NBotMaintExe" --nbot-maintenance verify-and-record --maintenance-root "$NBotMaintRoot" --install-dir "$INSTDIR" --maintenance-id "$NBotMaintId" --new-version "$NBotNewVersion"'
  Pop $0
  Pop $1
  StrCmp $0 "0" NBot_${S}_verify_ok NBot_${S}_verify_done
NBot_${S}_verify_ok:
  StrCpy $NBotVerifyOk 1
NBot_${S}_verify_done:
  Pop $1
  Pop $0
FunctionEnd

!macroend

!insertmacro NBot_DefineOps "" Inst
!insertmacro NBot_DefineOps "un." Un

!macro NSIS_HOOK_PREINSTALL
  StrCpy $NBotMaintRoot "$LOCALAPPDATA\com.nbot.desktop\maintenance"
  StrCpy $NBotMaintExe "$INSTDIR\${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintExeName "${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintWorkerExe "$INSTDIR\worker\node.exe"
  StrCpy $NBotNewVersion "${VERSION}"
  Call NBotInit
  Call NBotAcquireLock
  StrCmp $NBotMaintLockHandle "" NBot_pre_partial NBot_pre_locked
NBot_pre_partial:
  Abort "另一个 NBot 安装或维护操作正在进行，请稍后重试。"
NBot_pre_locked:
  Call NBotRecoverInterrupted
  IfFileExists "$NBotMaintExe" NBot_pre_update NBot_pre_fresh
NBot_pre_update:
  StrCpy $NBotMaintMode "update"
  ReadRegStr $NBotOldVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  StrCmp $NBotOldVersion "" NBot_pre_legacy_version NBot_pre_oldv_ok
NBot_pre_legacy_version:
  StrCpy $NBotOldVersion "legacy"
NBot_pre_oldv_ok:
  Call NBotNewId
  Call NBotPrestopOldTree
  StrCmp $NBotPrestopVerified "1" NBot_pre_prestop_ok NBot_pre_prestop_fail
NBot_pre_prestop_fail:
  Call NBotReleaseLock
  Abort "无法确认旧版 NBot 已彻底退出且托管进程树已归零，已中止安装替换。"
NBot_pre_prestop_ok:
  Call NBotBackupOld
  StrCmp $NBotBackupOk "1" NBot_pre_backup_ok NBot_pre_backup_fail
NBot_pre_backup_fail:
  Call NBotReleaseLock
  Abort "无法创建完整旧版本恢复副本或资源快照，已中止安装替换。"
NBot_pre_backup_ok:
  StrCpy $NBotSwitchMaintenanceId "$NBotMaintId"
  StrCpy $NBotSwitchMode "update"
  StrCpy $NBotSwitchState "prepared"
  StrCpy $NBotSwitchOldVersion "$NBotOldVersion"
  StrCpy $NBotSwitchNewVersion "$NBotNewVersion"
  Call NBotWriteState
  Goto NBot_pre_done
NBot_pre_fresh:
  StrCpy $NBotMaintMode "fresh"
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
  Delete "$NBotMaintRoot\prestop-request.ini"
  Delete "$NBotMaintRoot\prestop-receipt.ini"
  Abort "新版本资源校验失败，已恢复原版本并中止安装替换。"
NBot_post_verified:
  Call NBotReleaseLock
  Delete "$NBotMaintRoot\prestop-request.ini"
  Delete "$NBotMaintRoot\prestop-receipt.ini"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $NBotMaintRoot "$LOCALAPPDATA\com.nbot.desktop\maintenance"
  StrCpy $NBotMaintExe "$INSTDIR\${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintExeName "${MAINBINARYNAME}.exe"
  StrCpy $NBotMaintWorkerExe "$INSTDIR\worker\node.exe"
  StrCpy $NBotNewVersion "${VERSION}"
  Call un.NBotInit
  Call un.NBotAcquireLock
  StrCmp $NBotMaintLockHandle "" NBot_un_partial NBot_un_locked
NBot_un_partial:
  Abort "另一个 NBot 安装或维护操作正在进行，请稍后重试。"
NBot_un_locked:
  IfFileExists "$NBotMaintExe" NBot_un_has_old NBot_un_no_old
NBot_un_has_old:
  StrCpy $NBotMaintMode "uninstall"
  StrCmp $UpdateMode 1 NBot_un_is_update NBot_un_mode_ok
NBot_un_is_update:
  StrCpy $NBotMaintMode "update"
NBot_un_mode_ok:
  Call un.NBotNewId
  Call un.NBotPrestopOldTree
  StrCmp $NBotPrestopVerified "1" NBot_un_prestop_ok NBot_un_prestop_fail
NBot_un_prestop_fail:
  Call un.NBotReleaseLock
  Abort "无法确认旧版 NBot 已彻底退出且托管进程树已归零，已中止卸载。"
NBot_un_prestop_ok:
  StrCmp $NBotMaintMode "uninstall" NBot_un_clean_data NBot_un_release_only
NBot_un_clean_data:
  IfSilent NBot_un_clean_now
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "${NBOT_UNINSTALL_PROMPT}" IDOK NBot_un_clean_now IDCANCEL NBot_un_cancel
NBot_un_cancel:
  Call un.NBotReleaseLock
  Abort "已取消卸载。"
NBot_un_clean_now:
  ; 仅清本产品专属当前用户资料；独立 CLI 目录与数据不在此路径下，绝不触碰。
  RMDir /r "$LOCALAPPDATA\${BUNDLEID}\worker"
  RMDir /r "$APPDATA\${BUNDLEID}"
  Call un.NBotReleaseLock
  RMDir /r "$LOCALAPPDATA\${BUNDLEID}\maintenance"
  Delete "$LOCALAPPDATA\com.nbot.desktop\maintenance\prestop-request.ini"
  Delete "$LOCALAPPDATA\com.nbot.desktop\maintenance\prestop-receipt.ini"
  Goto NBot_un_done
NBot_un_release_only:
  Call un.NBotReleaseLock
  Goto NBot_un_done
NBot_un_no_old:
  Call un.NBotReleaseLock
NBot_un_done:
!macroend

!endif
