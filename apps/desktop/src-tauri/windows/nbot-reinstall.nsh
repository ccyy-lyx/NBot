; NBot 定制重装/升级页（基于 Tauri CLI 2.13.1 includes/pages/reinstall.nsh 精简并扩展统一安装探测）。
; 业务口径（02 §6.3 / DR-07、03 S14）：
; - 升级、同版本重装与降级一律不先运行旧版卸载器，直接进入安装 Section 的维护链；
; - 统一探测同时读取 SHCTX UNINSTKEY\InstallLocation（安全去引号）与 MANUPRODUCTKEY 默认路径：
;   两者一致且指向已存在、可读、非重解析点的非空目录 → 有效已有安装（锁定原目录，强制备份链原地覆盖）；
;   两者均不存在（或登记指向已不存在/空目录的失效旧登记）→ 全新安装，可自选目录；
;   两者冲突、仅一侧登记、引号/路径非法、重解析点或不可读 → fail closed，绝不当作全新安装。
; - 目录页 PRE 在已有有效安装时锁定 $INSTDIR 并跳过选页；PREINSTALL 持锁后再次调用同一探测并做
;   规范化绝对路径比较（忽略大小写、尾斜杠、./..），静默 /D= 指向不同目录时直接报错中止、零目录创建。
;
; 页面声明：installer-template.nsi 中的 `Page custom PageReinstall PageLeaveReinstall` 与目录页 PRE。

; 页面显示文本与控件句柄
Var ReinstallMessage
Var ReinstallDialog
Var ReinstallLabel

; 未完成安装切换记录（只读页面探测与 PREINSTALL 前置核对共用；只读不写）
Var NBotActiveCheck        ; none=无未完成记录 | active | corrupt
Var NBotActiveMode
Var NBotActiveOldVersion
Var NBotActiveId
Var NBotActiveStateName
Var NBotActiveTargetRaw
Var NBotActiveTargetCanon
Var NBotActiveTargetNorm
Var NBotActiveStateFile
Var NBotActiveMsg
Var NBotActiveLine
Var NBotActiveChar

!ifndef NBOT_LOCAL_APP_DATA
  !define NBOT_LOCAL_APP_DATA "$LOCALAPPDATA"
!endif

; 与旧版比较使用的版本变量（模板 .onInit / 降级检查共用）
Var ExistingVersion
Var VersionCompareResult
Var ExistingVersionKind

; 旧式 WiX 安装探测（只为沿用模板兼容与安全提示，绝不自动执行卸载）
Var WixSearchIndex
Var WixSearchKey
Var WixDisplayName
Var WixPublisher
Var WixUninstallString
Var WixMsiexecOffset
Var WixSearchResult

; 统一探测输出与临时状态
Var NBotProbeState        ; 0=无有效安装（允许全新自选目录） 1=有效已有安装 2=登记冲突/路径不安全（fail closed）
Var NBotProbeMessage
Var NBotProbeDir          ; 已登记安装目录的规范绝对路径（保留原大小写）
Var NBotProbeDirNorm      ; 规范绝对路径的小写形式（路径判等用）
Var NBotProbeExisting
Var NBotProbeRaw
Var NBotProbeClean
Var NBotProbeNorm
Var NBotProbeCanon
Var NBotProbeOk
Var NBotProbeLocRaw
Var NBotProbeManuRaw
Var NBotProbeLocClean
Var NBotProbeManuClean
Var NBotProbeLocNorm
Var NBotProbeLocCanon
Var NBotProbeManuNorm
Var NBotProbeManuCanon
Var NBotProbeHasLoc
Var NBotProbeHasManu
Var NBotProbeChar
Var NBotProbeIndex
Var NBotProbePrefix
Var NBotProbeAttrOk
Var NBotProbeHandle
Var NBotProbeName
Var NBotProbeCount

; 查找旧式 WiX 安装的卸载注册表键；找到时写入 $WixSearchResult，否则为空。
; 仅作探测：本安装器不会自动卸载 WiX 安装，避免在新版安装前提前删除旧版与身份资料。
Function FindWixInstall
  StrCpy $WixSearchResult ""
  StrCpy $WixSearchIndex 0
  wix_loop:
    EnumRegKey $WixSearchKey HKLM "${WINDOWSUNINSTKEY}" $WixSearchIndex
    StrCmp $WixSearchKey "" wix_loop_done
    IntOp $WixSearchIndex $WixSearchIndex + 1
    ReadRegStr $WixDisplayName HKLM "${WINDOWSUNINSTKEY}\$WixSearchKey" "DisplayName"
    ReadRegStr $WixPublisher HKLM "${WINDOWSUNINSTKEY}\$WixSearchKey" "Publisher"
    StrCmp "$WixDisplayName$WixPublisher" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $WixUninstallString HKLM "${WINDOWSUNINSTKEY}\$WixSearchKey" "UninstallString"
    ${StrCase} $WixUninstallString $WixUninstallString "L"
    ${StrLoc} $WixMsiexecOffset $WixUninstallString "msiexec" ">"
    StrCmp $WixMsiexecOffset 0 0 wix_loop_done
    StrCpy $WixSearchResult "${WINDOWSUNINSTKEY}\$WixSearchKey"
  wix_loop_done:
FunctionEnd

; 安全去除路径首尾空白与成对双引号；单边引号、空内容外含引号或引号不配对均置 $NBotProbeOk=0。
; 输入：$NBotProbeRaw；输出：$NBotProbeClean、$NBotProbeOk（1 有效路径字符串，0 格式非法）。
Function NBotUnquotePath
  Push $0
  Push $1
  Push $2
  StrCpy $NBotProbeOk "0"
  StrCpy $NBotProbeClean ""
  StrCpy $0 "$NBotProbeRaw"
  ; 去首尾空白
NBot_uq_ltrim:
  StrCpy $1 $0 1
  StrCmp $1 " " 0 NBot_uq_rtrim
  StrCpy $0 $0 "" 1
  Goto NBot_uq_ltrim
NBot_uq_rtrim:
  StrLen $1 $0
  IntCmp $1 0 NBot_uq_done NBot_uq_done NBot_uq_rtrim_go
NBot_uq_rtrim_go:
  StrCpy $1 $0 1 -1
  StrCmp $1 " " 0 NBot_uq_quotes
  StrCpy $0 $0 -1
  Goto NBot_uq_rtrim
NBot_uq_quotes:
  StrLen $2 $0
  StrCpy $1 $0 1 0
  StrCmp $1 "$\"" NBot_uq_first_quote NBot_uq_check_last
NBot_uq_first_quote:
  ; 首字符为引号：末字符也必须是引号且长度至少 3（引号内至少一个字符），否则视为格式无效
  StrCpy $1 $0 1 -1
  StrCmp $1 "$\"" 0 NBot_uq_done
  IntCmp $2 2 NBot_uq_done NBot_uq_done NBot_uq_strip
NBot_uq_strip:
  StrCpy $0 $0 "" 1
  StrCpy $0 $0 -1
  Goto NBot_uq_trim_inner
NBot_uq_check_last:
  ; 首字符不是引号时末字符也不能是引号
  StrCpy $1 $0 1 -1
  StrCmp $1 "$\"" NBot_uq_done NBot_uq_trim_inner
NBot_uq_trim_inner:
  ; 去引号后的首尾空白
  StrCpy $1 $0 1
  StrCmp $1 " " 0 NBot_uq_inner_rtrim
  StrCpy $0 $0 "" 1
  Goto NBot_uq_trim_inner
NBot_uq_inner_rtrim:
  StrLen $2 $0
  IntCmp $2 0 NBot_uq_done NBot_uq_done NBot_uq_inner_rgo
NBot_uq_inner_rgo:
  StrCpy $1 $0 1 -1
  StrCmp $1 " " 0 NBot_uq_reject
  StrCpy $0 $0 -1
  Goto NBot_uq_inner_rtrim
NBot_uq_reject:
  ; 内容内不得再含双引号
  ${StrLoc} $1 $0 "$\"" ">"
  StrCmp $1 "" NBot_uq_ok NBot_uq_done
NBot_uq_ok:
  StrCpy $NBotProbeClean "$0"
  StrCpy $NBotProbeOk "1"
NBot_uq_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 检查 $NBotProbePrefix 指向的已存在前缀：不得是重解析点，且不得是文件。
; 不存在（未创建）视为通过；输出 $NBotProbeAttrOk=1/0。
Function NBotCheckReparseOrDir
  Push $0
  StrCpy $NBotProbeAttrOk "1"
  System::Call 'kernel32::GetFileAttributesW(w "$NBotProbePrefix") i .r0'
  StrCmp $0 "-1" NBot_crd_done
  StrCmp $0 "4294967295" NBot_crd_done
  IntOp $0 $0 & 0x400
  IntCmp $0 0 NBot_crd_dir NBot_crd_bad NBot_crd_bad
NBot_crd_dir:
  System::Call 'kernel32::GetFileAttributesW(w "$NBotProbePrefix") i .r0'
  IntOp $0 $0 & 0x10
  IntCmp $0 0 NBot_crd_bad NBot_crd_done NBot_crd_done
NBot_crd_bad:
  StrCpy $NBotProbeAttrOk "0"
NBot_crd_done:
  Pop $0
FunctionEnd

; 规范化绝对安装目录路径：仅接受盘符绝对路径（拒绝 UNC/设备/相对路径/通配符/非法字符）；
; 用 GetFullPathNameW 解析 . 与 .. 及重复分隔符，去除尾反斜杠；逐级检查已存在前缀不是重解析点且为目录。
; 输入：$NBotProbeClean；输出：$NBotProbeCanon（规范路径原始大小写）、$NBotProbeNorm（小写比较键）、$NBotProbeOk。
Function NBotNormalizePath
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $NBotProbeOk "0"
  StrCpy $NBotProbeNorm ""
  StrCpy $NBotProbeCanon ""
  StrCpy $0 "$NBotProbeClean"
  ; 统一分隔符为反斜杠
  ${StrRep} $1 $0 "/" "\"
  StrCpy $0 "$1"
  StrLen $2 $0
  IntCmpU $2 4 NBot_np_len_ok NBot_np_bad NBot_np_len_ok
NBot_np_len_ok:
  ; 盘符绝对路径：第 2 字符必须为 ':'，第 3 字符必须为 '\'
  StrCpy $1 $0 1 1
  StrCmp $1 ":" NBot_np_abs NBot_np_bad
NBot_np_abs:
  StrCpy $1 $0 1 2
  StrCmp $1 "\" NBot_np_chars NBot_np_bad
NBot_np_chars:
  StrCpy $2 0
NBot_np_char_loop:
  StrCpy $3 $0 1 $2
  StrCmp $3 "" NBot_np_char_done
  StrCmp $3 "*" NBot_np_bad
  StrCmp $3 "?" NBot_np_bad
  StrCmp $3 "<" NBot_np_bad
  StrCmp $3 ">" NBot_np_bad
  StrCmp $3 "|" NBot_np_bad
  StrCmp $3 "$\"" NBot_np_bad
  StrCmp $3 ":" NBot_np_colon
  Goto NBot_np_char_next
NBot_np_colon:
  IntCmp $2 1 NBot_np_char_next NBot_np_bad NBot_np_bad
NBot_np_char_next:
  IntOp $2 $2 + 1
  Goto NBot_np_char_loop
NBot_np_char_done:
  ; 盘符字母校验
  StrCpy $2 $0 1 0
  StrCpy $1 "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
  ${StrLoc} $3 $1 $2 ">"
  StrCmp $3 "" NBot_np_bad
  ; 用 Win32 GetFullPathNameW 规范 . / .. / 重复分隔符与尾斜杠
  System::Call 'kernel32::GetFullPathNameW(w "$0", i ${NSIS_MAX_STRLEN}, w .r1, p 0) i .r2'
  IntCmp $2 0 NBot_np_bad NBot_np_bad NBot_np_got
NBot_np_got:
  IntCmpU $2 ${NSIS_MAX_STRLEN} NBot_np_bad NBot_np_got_ok NBot_np_bad
NBot_np_got_ok:
  StrCpy $NBotProbeCanon "$1"
  ; 去掉尾部多余反斜杠；盘符根目录（C:\）不允许用于安装
NBot_np_rtrim:
  StrLen $2 $NBotProbeCanon
  IntCmpU $2 3 NBot_np_bad NBot_np_bad NBot_np_rtrim_check
NBot_np_rtrim_check:
  StrCpy $3 $NBotProbeCanon 1 -1
  StrCmp $3 "\" NBot_np_rtrim_cut NBot_np_chain_root
NBot_np_rtrim_cut:
  StrCpy $NBotProbeCanon $NBotProbeCanon -1
  Goto NBot_np_rtrim
NBot_np_chain_root:
  ; 检查根与每一级已存在前缀：不得是重解析点，已存在组件必须是目录
  StrCpy $NBotProbePrefix "$NBotProbeCanon" 3
  Call NBotCheckReparseOrDir
  StrCmp $NBotProbeAttrOk "1" NBot_np_chain_start NBot_np_bad
NBot_np_chain_start:
  StrLen $2 $NBotProbeCanon
  StrCpy $NBotProbeIndex 3
NBot_np_prefix_loop:
  StrCpy $1 $NBotProbeIndex
NBot_np_find_sep:
  StrCmp $1 $2 NBot_np_prefix_full
  StrCpy $3 $NBotProbeCanon 1 $1
  StrCmp $3 "\" NBot_np_prefix_cut
  IntOp $1 $1 + 1
  Goto NBot_np_find_sep
NBot_np_prefix_cut:
  StrCpy $NBotProbePrefix "$NBotProbeCanon" $1
  Goto NBot_np_check_prefix
NBot_np_prefix_full:
  StrCpy $NBotProbePrefix "$NBotProbeCanon"
NBot_np_check_prefix:
  Call NBotCheckReparseOrDir
  StrCmp $NBotProbeAttrOk "1" NBot_np_prefix_next NBot_np_bad
NBot_np_prefix_next:
  StrCmp $1 $2 NBot_np_norm
  IntOp $NBotProbeIndex $1 + 1
  StrCmp $NBotProbeIndex $2 NBot_np_norm
  Goto NBot_np_prefix_loop
NBot_np_norm:
  StrCpy $NBotProbeNorm "$NBotProbeCanon"
  ${StrCase} $NBotProbeNorm $NBotProbeNorm "L"
  StrCpy $NBotProbeOk "1"
  Goto NBot_np_done
NBot_np_bad:
  StrCpy $NBotProbeOk "0"
  StrCpy $NBotProbeNorm ""
  StrCpy $NBotProbeCanon ""
NBot_np_done:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 统一安装状态探测（GUI 页面与 PREINSTALL 持锁复核共用）：
; 读取 SHCTX UNINSTKEY\InstallLocation 与 MANUPRODUCTKEY 默认路径，安全去引号并规范化后判等；
; 冲突/不完整/不安全路径一律 fail closed（state=2）；仅两者一致且目录有效时为 state=1；
; 两者均缺失或登记指向不存在/空目录（失效旧登记）时为 state=0（全新安装）。
Function NBotProbeExistingInstall
  Push $0
  Push $1
  StrCpy $NBotProbeState "2"
  StrCpy $NBotProbeMessage "无法确认本机 NBot 安装状态，已安全停止并保留现场。"
  StrCpy $NBotProbeDir ""
  StrCpy $NBotProbeDirNorm ""
  StrCpy $NBotProbeExisting "0"
  StrCpy $NBotProbeHasLoc "0"
  StrCpy $NBotProbeHasManu "0"

  ClearErrors
  ReadRegStr $NBotProbeLocRaw SHCTX "${UNINSTKEY}" "InstallLocation"
  ClearErrors
  ReadRegStr $NBotProbeManuRaw SHCTX "${MANUPRODUCTKEY}" ""

  ; InstallLocation 安全去引号
  StrCpy $NBotProbeRaw "$NBotProbeLocRaw"
  Call NBotUnquotePath
  StrCpy $NBotProbeLocClean "$NBotProbeClean"
  StrCpy $0 "$NBotProbeOk"
  ; MANUPRODUCTKEY 默认路径安全去引号
  StrCpy $NBotProbeRaw "$NBotProbeManuRaw"
  Call NBotUnquotePath
  StrCpy $NBotProbeManuClean "$NBotProbeClean"
  StrCpy $1 "$NBotProbeOk"

  StrCmp $0 "1" NBot_pi_loc_quotes NBot_pi_loc_bad
NBot_pi_loc_bad:
  ; 非空但引号不配对/含内嵌引号：视为登记损坏，fail closed
  StrCmp $NBotProbeLocRaw "" NBot_pi_loc_absent 0
  StrCpy $NBotProbeMessage "安装登记中的 InstallLocation 引号格式无效，已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_loc_quotes:
  StrCmp $NBotProbeLocClean "" NBot_pi_loc_absent 0
  StrCpy $NBotProbeHasLoc "1"
  Goto NBot_pi_manu_check
NBot_pi_loc_absent:
  Goto NBot_pi_manu_check
NBot_pi_manu_check:
  StrCmp $1 "1" NBot_pi_manu_quotes NBot_pi_manu_bad
NBot_pi_manu_bad:
  StrCmp $NBotProbeManuRaw "" NBot_pi_manu_done 0
  StrCpy $NBotProbeMessage "安装登记中的安装位置路径引号格式无效，已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_manu_quotes:
  StrCmp $NBotProbeManuClean "" NBot_pi_manu_done 0
  StrCpy $NBotProbeHasManu "1"
NBot_pi_manu_done:
  StrCmp $NBotProbeHasLoc$NBotProbeHasManu "00" NBot_pi_fresh
  StrCmp $NBotProbeHasLoc$NBotProbeHasManu "11" NBot_pi_both
  StrCpy $NBotProbeMessage "检测到不完整的 NBot 安装登记（卸载登记与安装位置登记缺失其一），无法确认安装状态，已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_fresh:
  StrCpy $NBotProbeState "0"
  StrCpy $NBotProbeMessage ""
  Goto NBot_pi_done
NBot_pi_both:
  StrCpy $NBotProbeClean "$NBotProbeLocClean"
  Call NBotNormalizePath
  StrCmp $NBotProbeOk "1" NBot_pi_loc_norm NBot_pi_path_bad
NBot_pi_loc_norm:
  StrCpy $NBotProbeLocNorm "$NBotProbeNorm"
  StrCpy $NBotProbeLocCanon "$NBotProbeCanon"
  StrCpy $NBotProbeClean "$NBotProbeManuClean"
  Call NBotNormalizePath
  StrCmp $NBotProbeOk "1" NBot_pi_manu_norm NBot_pi_path_bad
NBot_pi_manu_norm:
  StrCpy $NBotProbeManuNorm "$NBotProbeNorm"
  StrCpy $NBotProbeManuCanon "$NBotProbeCanon"
  StrCmp $NBotProbeLocNorm $NBotProbeManuNorm NBot_pi_agree NBot_pi_conflict
NBot_pi_conflict:
  StrCpy $NBotProbeMessage "检测到冲突的 NBot 安装登记（卸载登记与安装位置指向不同目录），已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_path_bad:
  StrCpy $NBotProbeMessage "NBot 安装登记路径不安全或无法可靠规范化（链接/重解析点或非法路径），已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_agree:
  StrCpy $NBotProbeDir "$NBotProbeLocCanon"
  StrCpy $NBotProbeDirNorm "$NBotProbeLocNorm"
  System::Call 'kernel32::GetFileAttributesW(w "$NBotProbeDir") i .r0'
  StrCmp $0 "-1" NBot_pi_stale
  StrCmp $0 "4294967295" NBot_pi_stale
  IntOp $1 $0 & 0x400
  IntCmp $1 0 NBot_pi_not_reparse NBot_pi_unsafe NBot_pi_unsafe
NBot_pi_not_reparse:
  IntOp $1 $0 & 0x10
  IntCmp $1 0 NBot_pi_not_dir NBot_pi_dir_ok NBot_pi_dir_ok
NBot_pi_not_dir:
  StrCpy $NBotProbeMessage "NBot 安装登记路径不是目录，已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_unsafe:
  StrCpy $NBotProbeMessage "NBot 安装登记路径为链接或重解析点，已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_stale:
  ; 登记指向不存在或空目录：失效旧登记，允许全新安装自选目录（随后覆盖旧登记）
  StrCpy $NBotProbeState "0"
  StrCpy $NBotProbeDir ""
  StrCpy $NBotProbeDirNorm ""
  StrCpy $NBotProbeMessage ""
  Goto NBot_pi_done
NBot_pi_dir_ok:
  ; 枚举可读性并统计非 . / .. 条目数；严格区分空目录与枚举失败
  ClearErrors
  FindFirst $NBotProbeHandle $NBotProbeName "$NBotProbeDir\*"
  IfErrors NBot_pi_enum_fail
  StrCmp $NBotProbeHandle "" NBot_pi_enum_fail
  StrCpy $NBotProbeCount "0"
NBot_pi_enum_loop:
  StrCmp $NBotProbeName "" NBot_pi_enum_end
  StrCmp $NBotProbeName "." NBot_pi_enum_next
  StrCmp $NBotProbeName ".." NBot_pi_enum_next
  IntOp $NBotProbeCount $NBotProbeCount + 1
NBot_pi_enum_next:
  ClearErrors
  FindNext $NBotProbeHandle $NBotProbeName
  IfErrors NBot_pi_enum_next_err
  Goto NBot_pi_enum_loop
NBot_pi_enum_next_err:
  StrCmp $NBotProbeName "" NBot_pi_enum_end NBot_pi_enum_fail_close
NBot_pi_enum_end:
  FindClose $NBotProbeHandle
  IntCmp $NBotProbeCount 0 NBot_pi_stale NBot_pi_valid NBot_pi_valid
NBot_pi_enum_fail_close:
  FindClose $NBotProbeHandle
NBot_pi_enum_fail:
  StrCpy $NBotProbeMessage "NBot 安装登记目录无法读取，已安全停止并保留现场。"
  Goto NBot_pi_done
NBot_pi_valid:
  StrCpy $NBotProbeState "1"
  StrCpy $NBotProbeExisting "1"
  StrCpy $NBotProbeMessage ""
NBot_pi_done:
  Pop $1
  Pop $0
FunctionEnd

; 只读检查未完成的版本切换记录（prepared/replacing）及其绑定的规范安装目录 targetDir。
; 输出：$NBotActiveCheck = none | active | corrupt
;   active：$NBotActiveMode（fresh/update）、$NBotActiveId、$NBotActiveOldVersion、
;           $NBotActiveTargetRaw、$NBotActiveTargetCanon（规范绝对路径）、$NBotActiveTargetNorm（小写比较键）；
;   corrupt：$NBotActiveMsg 说明原因，调用方必须 fail closed 中止且不写任何目录或登记。
; 本函数只读状态文件，不依赖安装器钩子函数，GUI 页面与 PREINSTALL 共用同一解析口径。
Function NBotPageInspectActiveRecord
  Push $0
  Push $1
  Push $2
  StrCpy $NBotActiveCheck "none"
  StrCpy $NBotActiveMode ""
  StrCpy $NBotActiveOldVersion ""
  StrCpy $NBotActiveId ""
  StrCpy $NBotActiveStateName ""
  StrCpy $NBotActiveTargetRaw ""
  StrCpy $NBotActiveTargetCanon ""
  StrCpy $NBotActiveTargetNorm ""
  StrCpy $NBotActiveMsg ""
  StrCpy $NBotActiveStateFile "${NBOT_LOCAL_APP_DATA}\com.nbot.desktop\maintenance\switch-state.ini"
  IfFileExists "$NBotActiveStateFile" NBot_pia_open NBot_pia_done
NBot_pia_open:
  ClearErrors
  FileOpen $0 "$NBotActiveStateFile" r
  IfErrors NBot_pia_corrupt
NBot_pia_loop:
  ClearErrors
  FileRead $0 $1
  IfErrors NBot_pia_close
  StrCpy $2 $1 1 -1
  StrCmp $2 "$\n" 0 NBot_pia_cr
  StrCpy $1 $1 -1
NBot_pia_cr:
  StrCpy $2 $1 1 -1
  StrCmp $2 "$\r" 0 NBot_pia_fields
  StrCpy $1 $1 -1
NBot_pia_fields:
  StrCpy $2 $1 14
  StrCmp $2 "maintenanceId=" 0 NBot_pia_state
  StrCpy $NBotActiveId $1 "" 14
  Goto NBot_pia_loop
NBot_pia_state:
  StrCpy $2 $1 6
  StrCmp $2 "state=" 0 NBot_pia_mode
  StrCpy $NBotActiveStateName $1 "" 6
  Goto NBot_pia_loop
NBot_pia_mode:
  StrCpy $2 $1 5
  StrCmp $2 "mode=" 0 NBot_pia_old
  StrCpy $NBotActiveMode $1 "" 5
  Goto NBot_pia_loop
NBot_pia_old:
  StrCpy $2 $1 11
  StrCmp $2 "oldVersion=" 0 NBot_pia_target
  StrCpy $NBotActiveOldVersion $1 "" 11
  Goto NBot_pia_loop
NBot_pia_target:
  StrCpy $2 $1 10
  StrCmp $2 "targetDir=" 0 NBot_pia_loop
  StrCpy $NBotActiveTargetRaw $1 "" 10
  Goto NBot_pia_loop
NBot_pia_close:
  FileClose $0
  ; 仅 prepared/replacing 属于未完成事务；终态或无状态记录交由后续探测/校验处理
  StrCmp $NBotActiveStateName "prepared" NBot_pia_is_active
  StrCmp $NBotActiveStateName "replacing" NBot_pia_is_active NBot_pia_done
NBot_pia_is_active:
  StrCmp $NBotActiveId "" NBot_pia_corrupt 0
  StrCmp $NBotActiveMode "fresh" NBot_pia_mode_ok
  StrCmp $NBotActiveMode "update" NBot_pia_mode_ok NBot_pia_corrupt
NBot_pia_mode_ok:
  StrCmp $NBotActiveTargetRaw "" NBot_pia_corrupt 0
  ; 与统一探测同口径：去成对引号/首尾空白后规范化，并校验各级已存在前缀不是重解析点
  StrCpy $NBotProbeRaw "$NBotActiveTargetRaw"
  Call NBotUnquotePath
  StrCmp $NBotProbeOk "1" NBot_pia_tgt_clean NBot_pia_corrupt
NBot_pia_tgt_clean:
  Call NBotNormalizePath
  StrCmp $NBotProbeOk "1" NBot_pia_tgt_norm NBot_pia_corrupt
NBot_pia_tgt_norm:
  StrCpy $NBotActiveTargetCanon "$NBotProbeCanon"
  StrCpy $NBotActiveTargetNorm "$NBotProbeNorm"
  StrCpy $NBotActiveCheck "active"
  Goto NBot_pia_done
NBot_pia_corrupt:
  StrCpy $NBotActiveCheck "corrupt"
  StrCpy $NBotActiveMsg "检测到损坏或未绑定原安装目录的 NBot 安装维护记录，已安全停止并保留现场；请保留本机并联系维护。"
NBot_pia_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 检测到既有安装时展示非破坏性更新说明；没有旧安装则跳过本页。
; 本页不创建“先卸载再安装”选项，任何继续路径都进入安装 Section 的统一更新链。
Function PageReinstall
  Call FindWixInstall
  ${If} $WixSearchResult != ""
    MessageBox MB_ICONSTOP "检测到旧式 WiX 安装的 NBot。本安装器不会自动卸载旧版；请先手动卸载旧版后再运行本安装器。"
    Abort
  ${EndIf}

  ; 未完成的安装切换记录优先：恢复只允许作用于记录绑定的原目录 targetDir。
  ; 首装中断（fresh）跳过本页，目录页亦锁定原目录；更新中断（update）沿用既有升级页文案。
  Call NBotPageInspectActiveRecord
  StrCmp $NBotActiveCheck "corrupt" NBot_pr_active_corrupt
  StrCmp $NBotActiveCheck "active" NBot_pr_active NBot_pr_probe
NBot_pr_active_corrupt:
  MessageBox MB_ICONSTOP "$NBotActiveMsg"
  Abort
NBot_pr_active:
  StrCpy $INSTDIR "$NBotActiveTargetCanon"
  StrCmp $NBotActiveMode "fresh" NBot_pr_no_install
  ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  StrCmp $ExistingVersion "" 0 NBot_pr_have_version
  StrCpy $ExistingVersion "$NBotActiveOldVersion"
  Goto NBot_pr_have_version
NBot_pr_probe:
  Call NBotProbeExistingInstall
  StrCmp $NBotProbeState "2" NBot_pr_probe_fail
  StrCmp $NBotProbeState "0" NBot_pr_no_install

  ; 已有有效安装：锁定到已登记目录，后续目录页 PRE 亦会跳过，强制原地备份覆盖。
  StrCpy $INSTDIR "$NBotProbeDir"
  ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
NBot_pr_have_version:
  ${If} $ExistingVersion == ""
    StrCpy $ExistingVersionKind "未知版本"
    StrCpy $ReinstallMessage "本机已安装旧版 NBot。点击“安装”将保留本机身份、授权与待补交记录并原地覆盖升级；若升级中断，再次运行安装程序可恢复原版本。"
  ${Else}
    nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
    Pop $VersionCompareResult
    StrCpy $ExistingVersionKind "$ExistingVersion"
    ${If} $VersionCompareResult = 0
      StrCpy $ReinstallMessage "本机已安装 NBot ${VERSION}。点击“安装”将重新安装当前版本，保留本机身份、授权与待补交记录。"
    ${ElseIf} $VersionCompareResult = 1
      StrCpy $ReinstallMessage "本机已安装 NBot $ExistingVersionKind。点击“安装”将保留本机身份、授权与待补交记录并原地覆盖升级；若升级中断，再次运行安装程序可恢复原版本。"
    ${ElseIf} $VersionCompareResult = -1
      StrCpy $ReinstallMessage "本机已安装较新的 NBot $ExistingVersionKind。点击“安装”将保留本机身份与资料并替换为当前版本；若中断，再次运行安装程序可恢复原版本。"
    ${Else}
      Abort
    ${EndIf}
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "NBot 安装" "已有 NBot 安装"

  ; 被动模式沿用上游行为：不显示交互页，直接进入安装。
  ${If} $PassiveMode = 1
    Call PageLeaveReinstall
    Return
  ${EndIf}

  nsDialogs::Create 1018
  Pop $ReinstallDialog
  ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}
  ${NSD_CreateLabel} 0 0 100% 60u "$ReinstallMessage"
  Pop $ReinstallLabel
  nsDialogs::Show
  Return
NBot_pr_no_install:
  Abort
NBot_pr_probe_fail:
  MessageBox MB_ICONSTOP "$NBotProbeMessage"
  Abort
FunctionEnd

; 点击“安装”后只做继续确认；升级/重装/降级的备份、预停、替换、失败回滚与目录锁定全部交给安装钩子。
Function PageLeaveReinstall
  Return
FunctionEnd

; 目录页 PRE 回调：未完成切换记录绑定原目录时锁定原目录并跳过选页；已有有效安装时锁定已登记目录并跳过选页；
; 登记冲突/危险路径时提示并中止；全新安装按原行为（被动模式跳过，交互模式显示目录选择页）。
Function NBotDirectoryPagePre
  Call NBotPageInspectActiveRecord
  StrCmp $NBotActiveCheck "corrupt" NBot_dpp_active_corrupt
  StrCmp $NBotActiveCheck "active" NBot_dpp_active
  Call NBotProbeExistingInstall
  StrCmp $NBotProbeState "2" NBot_dpp_fail
  StrCmp $NBotProbeState "1" NBot_dpp_existing
  StrCmp $PassiveMode "1" NBot_dpp_passive
  Return
NBot_dpp_active:
  ; 未完成事务只允许在原 targetDir 恢复：锁定原目录并跳过选页，绝不把恢复套到其它目录
  StrCpy $INSTDIR "$NBotActiveTargetCanon"
  Abort
NBot_dpp_active_corrupt:
  MessageBox MB_ICONSTOP "$NBotActiveMsg"
  Abort
NBot_dpp_passive:
  Abort
NBot_dpp_existing:
  StrCpy $INSTDIR "$NBotProbeDir"
  Abort
NBot_dpp_fail:
  MessageBox MB_ICONSTOP "$NBotProbeMessage"
  Abort
FunctionEnd
