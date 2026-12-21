; M-Weft Pure-Rust Windows Per-User NSIS Installer (compatible with 1.3.1 watchdog & 2.x self-updates)
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "2.0.0"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif
!ifndef ICON_FILE
  !error "ICON_FILE must be defined"
!endif

!define APP_NAME "M-Weft"
!define LEGACY_APP_NAME "Mweft"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\980363fd-f599-56ed-b1d4-3f66a7ef1d8e"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\WeftMate"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32

!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Var IsUpdatedFlag
Var IsLaunchFlag

Function .onInit
  StrCpy $IsUpdatedFlag "0"
  StrCpy $IsLaunchFlag "0"
  ${GetParameters} $R0
  ${GetOptions} $R0 "--updated" $R1
  IfErrors +2 0
    StrCpy $IsUpdatedFlag "1"
  ${GetOptions} $R0 "/launch" $R1
  IfErrors +2 0
    StrCpy $IsLaunchFlag "1"
FunctionEnd

Section "Install"
  SetShellVarContext current
  SetOutPath "$INSTDIR"

  ; Stop all running WeftMate/mweft processes when not driven by legacy 1.3.1 watchdog,
  ; and retry deleting WeftMate.exe until WebView2/OS file locks are fully released so
  ; silent /S upgrades can never silently skip overwriting a locked binary.
  StrCmp $IsUpdatedFlag "1" wait_unlock_init 0
    nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM WeftMate.exe'
    Pop $0
    Pop $1
    nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM mweft.exe'
    Pop $0
    Pop $1
    Sleep 450
  wait_unlock_init:
    StrCpy $R3 0
  wait_unlock_loop:
    IfFileExists "$INSTDIR\WeftMate.exe" 0 unlock_done
    ClearErrors
    Delete "$INSTDIR\WeftMate.exe"
    IfErrors 0 unlock_done
    IntOp $R3 $R3 + 1
    IntCmp $R3 15 unlock_done 0 unlock_done
    StrCmp $IsUpdatedFlag "1" skip_retry_kill 0
      nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM WeftMate.exe'
      Pop $0
      Pop $1
      nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM mweft.exe'
      Pop $0
      Pop $1
    skip_retry_kill:
    Sleep 350
    Goto wait_unlock_loop
  unlock_done:

  ; Clean obsolete Electron 1.x binaries/libraries without ever touching user data directories
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\LICENSE*.txt"
  Delete "$INSTDIR\LICENSES*.html"
  Delete "$INSTDIR\Uninstall WeftMate.exe"
  Delete "$INSTDIR\Uninstall Mweft.exe"
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources\app.asar.unpacked"
  RMDir /r "$INSTDIR\resources\desktop-pilot"
  RMDir /r "$INSTDIR\resources\relay"
  Delete "$INSTDIR\resources\app.asar"
  RMDir /r "$INSTDIR\resources\personal-access-ui"
  RMDir /r "$INSTDIR\resources\ui-core"

  ; Copy Pure-Rust Mweft payload (WeftMate.exe + resources/*)
  File /r "${STAGE_DIR}\*.*"

  ; Create uninstaller and replace uninstall entry in-place
  WriteUninstaller "$INSTDIR\Uninstall M-Weft.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Memoweft"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\WeftMate.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall M-Weft.exe" /currentuser'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall M-Weft.exe" /currentuser /S'
  WriteRegStr HKCU "${UNINST_KEY}" "Comments" "M-Weft -- Pure-Rust personal AI workspace & memory host."
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" 42000
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ; Refresh Start Menu & Desktop shortcuts: remove stray Mweft.lnk, keep M-Weft.lnk only
  Delete "$SMPROGRAMS\${LEGACY_APP_NAME}.lnk"
  Delete "$DESKTOP\${LEGACY_APP_NAME}.lnk"
  Delete "$DESKTOP\WeftMate.lnk"
  Delete "$SMPROGRAMS\WeftMate.lnk"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\WeftMate.exe" "" "$INSTDIR\WeftMate.exe" 0
  CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\WeftMate.exe" "" "$INSTDIR\WeftMate.exe" 0

  ; If autostart entry exists, point it cleanly to the Pure-Rust executable in silent tray mode
  ReadRegStr $R2 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WeftMate"
  StrCmp $R2 "" skip_run 0
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WeftMate" '"$INSTDIR\WeftMate.exe" --start-in-tray'
  skip_run:

  ; Launch behavior:
  ; - 1.3.1 watchdog passes --updated and launches WeftMate.exe itself after exit code 0.
  ; - Interactive install or 2.x self-update (/launch) launches WeftMate.exe directly.
  StrCmp $IsUpdatedFlag "1" done_launch 0
  IfSilent check_launch_flag do_launch
  check_launch_flag:
    StrCmp $IsLaunchFlag "1" do_launch done_launch
  do_launch:
    Exec '"$INSTDIR\WeftMate.exe" --updated'
  done_launch:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM WeftMate.exe'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM mweft.exe'
  Pop $0
  Pop $1
  Sleep 450

  Delete "$SMPROGRAMS\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${LEGACY_APP_NAME}.lnk"
  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$DESKTOP\${LEGACY_APP_NAME}.lnk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WeftMate"
  DeleteRegKey HKCU "${UNINST_KEY}"

  ; Remove installed program files only -- preserve all user data & memories in %APPDATA% / %LOCALAPPDATA%\Mweft
  RMDir /r "$INSTDIR\resources"
  Delete "$INSTDIR\WeftMate.exe"
  Delete "$INSTDIR\Uninstall M-Weft.exe"
  Delete "$INSTDIR\Uninstall Mweft.exe"
  RMDir "$INSTDIR"
SectionEnd
