Unicode True
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

Var WaitPid
Var WaitHandle

!ifndef UNINSTALL_KEY
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PersonalPasswordManagerV2"
!endif
!ifndef INSTALL_ROOT
!define INSTALL_ROOT "$LOCALAPPDATA\Programs\PersonalPasswordManagerV2"
!endif
!ifndef SHORTCUT_FILE
!define SHORTCUT_FILE "$SMPROGRAMS\Менеджер паролей.lnk"
!endif
Name "Менеджер паролей"
OutFile "${INSTALLER}"
InstallDir "${INSTALL_ROOT}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1049 "ProductName" "Менеджер паролей"
VIAddVersionKey /LANG=1049 "FileDescription" "Установщик менеджера паролей"
VIAddVersionKey /LANG=1049 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1049 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1049 "LegalCopyright" "Password Manager"

!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

Function .onInit
    ${IfNot} ${RunningX64}
        MessageBox MB_OK|MB_ICONSTOP "Для приложения требуется 64-разрядная Windows." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    SetShellVarContext current
    StrCpy $INSTDIR "${INSTALL_ROOT}"
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "--wait-pid " $WaitPid
    ${IfNot} ${Errors}
        StrLen $R1 $WaitPid
        ${If} $R1 == 0
        ${OrIf} $R1 > 10
            SetErrorLevel 1
            Quit
        ${EndIf}
        System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i $WaitPid) p .r0'
        StrCpy $WaitHandle $0
        ${If} $WaitHandle != 0
            System::Call 'kernel32::WaitForSingleObject(p $WaitHandle, i 30000) i .r1'
            System::Call 'kernel32::CloseHandle(p $WaitHandle)'
            ${If} $1 != 0
                MessageBox MB_OK|MB_ICONSTOP "Закройте менеджер паролей и повторите установку." /SD IDOK
                SetErrorLevel 1
                Quit
            ${EndIf}
        ${EndIf}
    ${EndIf}
FunctionEnd

Section "Менеджер паролей"
    SetOutPath "$INSTDIR"
    SetOverwrite on
    ClearErrors
    File /oname=PasswordManager.exe "${PAYLOAD}"
    IfErrors failed
    SetOutPath "$INSTDIR\licenses"
    File /r "${LEGAL_DIR}\*"
    SetOutPath "$INSTDIR"
    File /oname=LICENSE.txt "${APP_LICENSE}"
    File /oname=THIRD_PARTY_NOTICES.md "${THIRD_PARTY_NOTICES}"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    IfErrors failed
    CreateShortCut "${SHORTCUT_FILE}" "$INSTDIR\PasswordManager.exe"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Менеджер паролей"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\PasswordManager.exe"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
    IfErrors failed
    Goto done
    failed:
        SetErrorLevel 1
        Abort
    done:
SectionEnd

Section "Uninstall"
    SetShellVarContext current
    ClearErrors
    Delete "$INSTDIR\PasswordManager.exe"
    IfErrors app_in_use
    Delete "${SHORTCUT_FILE}"
    Delete "$INSTDIR\LICENSE.txt"
    Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
    RMDir /r "$INSTDIR\licenses"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
    Delete "$INSTDIR\Uninstall.exe"
    RMDir "$INSTDIR"
    Goto done
    app_in_use:
        MessageBox MB_OK|MB_ICONSTOP "Закройте менеджер паролей и повторите удаление." /SD IDOK
        SetErrorLevel 1
        Abort
    done:
SectionEnd

Function un.onInit
    ; Only remove the exact directory selected when this installer was compiled.
    StrCmp $INSTDIR "${INSTALL_ROOT}" valid_uninstall
    SetErrorLevel 1
    Abort
    valid_uninstall:
FunctionEnd
