; NBot 定制重装/升级页（基于 Tauri CLI 2.13.1 includes/pages/reinstall.nsh 精简）。
; 业务口径（02 §6.3 / DR-07、03 S14）：升级、同版本重装与降级一律不先运行旧版卸载器，
; 直接进入安装 Section，由 installer-hooks.nsh 的 PREINSTALL 在维护锁内预停、备份完整旧版并覆盖，
; POSTINSTALL 校验失败时恢复完整旧版；显式卸载仍由独立 uninstall.exe 入口清理本产品专属资料。
;
; 页面声明：installer-template.nsi 中的 `Page custom PageReinstall PageLeaveReinstall`。

; 页面显示文本与控件句柄
Var ReinstallMessage
Var ReinstallDialog
Var ReinstallLabel

; 检测到旧安装时读取的卸载注册表信息
Var ExistingUninstallKeyValue
Var ExistingUninstallString
Var ExistingVersionKind

; 旧式 WiX 安装探测（只为沿用模板兼容与安全提示，绝不自动执行卸载）
Var WixSearchIndex
Var WixSearchKey
Var WixDisplayName
Var WixPublisher
Var WixUninstallString
Var WixMsiexecOffset
Var WixSearchResult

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

; 检测到既有安装时展示非破坏性更新说明；没有旧安装则跳过本页。
; 本页不创建“先卸载再安装”选项，任何继续路径都进入安装 Section 的统一更新链。
Function PageReinstall
  Call FindWixInstall
  ${If} $WixSearchResult != ""
    MessageBox MB_ICONSTOP "检测到旧式 WiX 安装的 NBot。本安装器不会自动卸载旧版；请先手动卸载旧版后再运行本安装器。"
    Abort
  ${EndIf}

  ReadRegStr $ExistingUninstallKeyValue SHCTX "${UNINSTKEY}" ""
  ReadRegStr $ExistingUninstallString SHCTX "${UNINSTKEY}" "UninstallString"
  ${IfThen} "$ExistingUninstallKeyValue$ExistingUninstallString" == "" ${|} Abort ${|}

  ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
  Pop $VersionCompareResult
  StrCpy $ExistingVersionKind "$ExistingVersion"
  ${IfThen} $ExistingVersionKind == "" ${|} StrCpy $ExistingVersionKind "未知版本" ${|}

  ${If} $VersionCompareResult = 0
    StrCpy $ReinstallMessage "本机已安装 NBot ${VERSION}。点击“安装”将重新安装当前版本，保留本机身份、授权与待补交记录。"
  ${ElseIf} $VersionCompareResult = 1
    StrCpy $ReinstallMessage "本机已安装 NBot $ExistingVersionKind。点击“安装”将保留本机身份、授权与待补交记录并覆盖升级；若升级中断，再次运行安装程序可恢复原版本。"
  ${ElseIf} $VersionCompareResult = -1
    StrCpy $ReinstallMessage "本机已安装较新的 NBot $ExistingVersionKind。点击“安装”将保留本机身份与资料并替换为当前版本；若中断，再次运行安装程序可恢复原版本。"
  ${Else}
    Abort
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
FunctionEnd

; 点击“安装”后只做继续确认；升级/重装/降级的备份、预停、替换与失败回滚全部交给安装钩子。
Function PageLeaveReinstall
  Return
FunctionEnd
