; server-setup.nsi - BYTERA-RMM-Server-Setup.exe (Windows, the SERVER / backend)
; ----------------------------------------------------------------------------
; A small window around install.ps1: folder, Docker or native, port, address and
; admin password. The program itself is downloaded from GitHub during the
; installation, so this setup stays small and always installs the newest version.
;
; Build (Linux: apt install nsis, Windows: nsis.sourceforge.io) in the project folder:
;
;     makensis src/installer/server-setup.nsi      ->  BYTERA-RMM-Server-Setup.exe
;
; Silent:  BYTERA-RMM-Server-Setup.exe /S /MODE=native /PORT=4000 /ADDR=rmm.example.com
;          (password: environment variable BYTERA_SETUP_PASSWORD, else a random one)
; ----------------------------------------------------------------------------
Unicode true
SetCompressor /SOLID lzma
!include MUI2.nsh
!include nsDialogs.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include x64.nsh

!define NAME "BYTERA RMM Server"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\BYTERA-RMM-Server"
Name "${NAME}"
OutFile "../../BYTERA-RMM-Server-Setup.exe"
RequestExecutionLevel admin
InstallDir "$PROGRAMFILES64\BYTERA RMM Server"
ShowInstDetails show
ShowUninstDetails show
!define MUI_ICON "../frontend/image/favicon.ico"
!define MUI_UNICON "../frontend/image/favicon.ico"
!define MUI_ABORTWARNING

Var Mode
Var Port
Var Addr
Var Pw
Var Upd
Var Url
Var FirstPw
Var hNative
Var hDocker
Var hPort
Var hAddr
Var hPw
Var hPw2

!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirLeave
!insertmacro MUI_PAGE_DIRECTORY
Page custom SettingsPage SettingsLeave
!insertmacro MUI_PAGE_INSTFILES
Page custom ResultPage
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "German"

LangString T_SET 1033 "Settings"
LangString T_SET 1031 "Einstellungen"
LangString S_SET 1033 "How should BYTERA RMM run?"
LangString S_SET 1031 "Wie soll BYTERA RMM laufen?"
LangString L_NATIVE 1033 "Directly on this computer (recommended) - installs Python if it is missing"
LangString L_NATIVE 1031 "Direkt auf diesem Computer (empfohlen) - installiert Python, falls es fehlt"
LangString L_DOCKER 1033 "In Docker - Docker Desktop must already be installed and running"
LangString L_DOCKER 1031 "In Docker - Docker Desktop muss bereits installiert sein und laufen"
LangString L_PORT 1033 "Port of the dashboard:"
LangString L_PORT 1031 "Port des Dashboards:"
LangString L_ADDR 1033 "Address under which the devices reach this server (IP or domain):"
LangString L_ADDR 1031 "Adresse, unter der die Geräte diesen Server erreichen (IP oder Domain):"
LangString L_PW 1033 "Admin password (empty = a random one is created):"
LangString L_PW 1031 "Admin-Passwort (leer = es wird ein zufälliges erstellt):"
LangString L_PW2 1033 "Repeat password:"
LangString L_PW2 1031 "Passwort wiederholen:"
LangString E_PORT 1033 "Please enter a port between 1 and 65535."
LangString E_PORT 1031 "Bitte einen Port zwischen 1 und 65535 eingeben."
LangString E_ADDR 1033 "Please enter an IP address or a domain without spaces, http:// or quotes."
LangString E_ADDR 1031 "Bitte eine IP-Adresse oder Domain ohne Leerzeichen, http:// oder Anführungszeichen eingeben."
LangString E_PW 1033 "The two passwords are different."
LangString E_PW 1031 "Die beiden Passwörter stimmen nicht überein."
LangString Q_UPD 1033 "BYTERA RMM is already installed in this folder. Update it to the newest version? All data stays.$\r$\n$\r$\nNo = set up again (port, service)."
LangString Q_UPD 1031 "In diesem Ordner ist BYTERA RMM schon installiert. Auf die neueste Version aktualisieren? Alle Daten bleiben erhalten.$\r$\n$\r$\nNein = neu einrichten (Port, Dienst)."
LangString E_RUN 1033 "The installation failed. The reason is in the list (right-click: copy details)."
LangString E_RUN 1031 "Die Installation ist fehlgeschlagen. Der Grund steht in der Liste (Rechtsklick: Details kopieren)."
LangString T_DONE 1033 "BYTERA RMM is ready"
LangString T_DONE 1031 "BYTERA RMM ist bereit"
LangString S_DONE 1033 "Sign in with these details."
LangString S_DONE 1031 "Mit diesen Daten anmelden."
LangString L_URL 1033 "Dashboard:"
LangString L_URL 1031 "Dashboard:"
LangString L_USER 1033 "User name:"
LangString L_USER 1031 "Benutzername:"
LangString L_FPW 1033 "Password (must be changed at the first login):"
LangString L_FPW 1031 "Passwort (muss bei der ersten Anmeldung geändert werden):"
LangString L_OPEN 1033 "Open dashboard"
LangString L_OPEN 1031 "Dashboard öffnen"
LangString L_UN 1033 "The database, settings and recordings stay in the folder. Delete it yourself if you no longer need them:"
LangString L_UN 1031 "Datenbank, Einstellungen und Aufzeichnungen bleiben im Ordner. Lösche ihn selbst, wenn du sie nicht mehr brauchst:"

Function .onInit
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}
  StrCpy $Mode "native"
  StrCpy $Port "4000"
  StrCpy $Upd 0
  ReadRegStr $0 HKLM "${UNKEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\src\backend\main.py"
    StrCpy $INSTDIR $0
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/MODE=" $1
  ${IfNot} ${Errors}
    ${If} $1 != "native"
    ${AndIf} $1 != "docker"
      SetErrorLevel 2
      Quit
    ${EndIf}
    StrCpy $Mode $1
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/PORT=" $1
  ${IfNot} ${Errors}
    IntOp $Port $1 + 0
    ${If} $Port < 1
    ${OrIf} $Port > 65535
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/ADDR=" $1
  ${IfNot} ${Errors}
    Push $1
    Call AddrOk
    Pop $2
    ${If} $2 != 1
      SetErrorLevel 2
      Quit
    ${EndIf}
    StrCpy $Addr $1
  ${EndIf}
FunctionEnd

; Only letters, digits and . - _ : [ ] - the value ends up on a command line.
Function AddrOk
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrLen $1 $0
  StrCpy $5 1
  ${If} $1 = 0
    StrCpy $5 0
  ${EndIf}
  ${For} $2 1 $1
    IntOp $3 $2 - 1
    StrCpy $4 $0 1 $3
    Push "abcdefghijklmnopqrstuvwxyz0123456789.-_:[]"
    Push $4
    Call HasChar
    Pop $4
    ${If} $4 = 0
      StrCpy $5 0
    ${EndIf}
  ${Next}
  StrCpy $0 $5
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function HasChar                      ; (set, char) -> 1/0, upper/lower case does not matter
  Exch $R0
  Exch
  Exch $R1
  Push $R2
  Push $R3
  StrCpy $R2 0
  loop:
    StrCpy $R3 $R1 1 $R2
    StrCmp $R3 "" no
    StrCmp $R3 $R0 yes
    IntOp $R2 $R2 + 1
    Goto loop
  no:
    StrCpy $R0 0
    Goto end
  yes:
    StrCpy $R0 1
  end:
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

Function DirLeave
  StrCpy $Upd 0
  ${If} ${FileExists} "$INSTDIR\src\backend\main.py"
    MessageBox MB_YESNOCANCEL|MB_ICONQUESTION "$(Q_UPD)" IDYES yes IDNO no
    Abort
    yes:
      StrCpy $Upd 1
    no:
  ${EndIf}
FunctionEnd

Function SettingsPage
  ${If} $Upd = 1
    Abort                              ; nothing to ask
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "$(T_SET)" "$(S_SET)"
  ${If} $Addr == ""
    System::Call 'kernel32::GetComputerNameExW(i 3, w .r0, *i ${NSIS_MAX_STRLEN})'
    nsExec::ExecToStack `powershell -NoProfile -Command "[Console]::Write((Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $$_.IPAddress -notlike '127.*' -and $$_.IPAddress -notlike '169.254*' } | Select-Object -First 1).IPAddress)"`
    Pop $1
    Pop $2
    ${If} $1 == 0
      StrCpy $Addr $2
    ${EndIf}
    ${If} $Addr == ""
      StrCpy $Addr $0
    ${EndIf}
  ${EndIf}
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateRadioButton} 0 0 100% 11u "$(L_NATIVE)"
  Pop $hNative
  ${NSD_CreateRadioButton} 0 13u 100% 11u "$(L_DOCKER)"
  Pop $hDocker
  ${If} $Mode == "docker"
    ${NSD_Check} $hDocker
  ${Else}
    ${NSD_Check} $hNative
  ${EndIf}
  ${NSD_CreateLabel} 0 32u 40% 10u "$(L_PORT)"
  Pop $0
  ${NSD_CreateNumber} 42% 30u 20% 12u "$Port"
  Pop $hPort
  ${NSD_CreateLabel} 0 49u 100% 10u "$(L_ADDR)"
  Pop $0
  ${NSD_CreateText} 0 60u 62% 12u "$Addr"
  Pop $hAddr
  ${NSD_CreateLabel} 0 79u 100% 10u "$(L_PW)"
  Pop $0
  ${NSD_CreatePassword} 0 90u 62% 12u ""
  Pop $hPw
  ${NSD_CreateLabel} 0 107u 100% 10u "$(L_PW2)"
  Pop $0
  ${NSD_CreatePassword} 0 118u 62% 12u ""
  Pop $hPw2
  nsDialogs::Show
FunctionEnd

Function SettingsLeave
  ${NSD_GetState} $hDocker $0
  ${If} $0 = ${BST_CHECKED}
    StrCpy $Mode "docker"
  ${Else}
    StrCpy $Mode "native"
  ${EndIf}
  ${NSD_GetText} $hPort $0
  IntOp $0 $0 + 0
  ${If} $0 < 1
  ${OrIf} $0 > 65535
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(E_PORT)"
    Abort
  ${EndIf}
  StrCpy $Port $0
  ${NSD_GetText} $hAddr $Addr
  Push $Addr
  Call AddrOk
  Pop $1
  ${If} $1 != 1
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(E_ADDR)"
    Abort
  ${EndIf}
  ${NSD_GetText} $hPw $Pw
  ${NSD_GetText} $hPw2 $1
  ${If} $Pw S!= $1
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(E_PW)"
    Abort
  ${EndIf}
FunctionEnd

Section "Server"
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File "../../install.ps1"
  SetOutPath $TEMP                     ; not inside the plugin folder, else it cannot be removed
  ${If} $Pw != ""                      ; over the environment - a command line is visible to others
    System::Call 'kernel32::SetEnvironmentVariableW(w "BYTERA_SETUP_PASSWORD", w "$Pw")'
  ${EndIf}
  StrCpy $0 '-Yes -Dir "$INSTDIR" -ResultFile "$PLUGINSDIR\result.ini"'
  ${If} $Upd = 1
    StrCpy $0 '-Update $0'
  ${Else}
    StrCpy $0 '-Mode $Mode -Port $Port $0'
    ${If} $Addr != ""
      StrCpy $0 '$0 -HostAddr "$Addr"'
    ${EndIf}
  ${EndIf}
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}         ; the 64-bit PowerShell (scheduled tasks, firewall)
  ${EndIf}
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\install.ps1" $0'
  Pop $1
  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariableW(w "BYTERA_SETUP_PASSWORD", p 0)'
  StrCpy $Pw ""
  ${If} $1 != 0
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "$(E_RUN)" /SD IDOK
    Abort "$(E_RUN)"
  ${EndIf}
  ReadINIStr $Url "$PLUGINSDIR\result.ini" "r" "url"
  ReadINIStr $FirstPw "$PLUGINSDIR\result.ini" "r" "password"
  SetOutPath $INSTDIR
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${UNKEY}" "DisplayName" "${NAME}"
  WriteRegStr HKLM "${UNKEY}" "Publisher" "BYTERA"
  WriteRegStr HKLM "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNKEY}" "DisplayIcon" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNKEY}" "NoRepair" 1
SectionEnd

Function OpenDashboard
  ExecShell "open" "$Url"
FunctionEnd

Function ResultPage
  ${If} $Url == ""                     ; update: nothing new to tell
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "$(T_DONE)" "$(S_DONE)"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 10u "$(L_URL)"
  Pop $0
  ${NSD_CreateText} 0 11u 70% 12u "$Url"
  Pop $0
  SendMessage $0 ${EM_SETREADONLY} 1 0
  ${NSD_CreateButton} 72% 10u 28% 14u "$(L_OPEN)"
  Pop $0
  ${NSD_OnClick} $0 OpenDashboard
  ${NSD_CreateLabel} 0 32u 100% 10u "$(L_USER)"
  Pop $0
  ${NSD_CreateText} 0 43u 70% 12u "admin"
  Pop $0
  SendMessage $0 ${EM_SETREADONLY} 1 0
  ${NSD_CreateLabel} 0 64u 100% 10u "$(L_FPW)"
  Pop $0
  ${NSD_CreateText} 0 75u 70% 12u "$FirstPw"
  Pop $0
  SendMessage $0 ${EM_SETREADONLY} 1 0
  GetDlgItem $0 $HWNDPARENT 3          ; no way "back" into the installation
  EnableWindow $0 0
  nsDialogs::Show
FunctionEnd

Function un.onInit
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}
FunctionEnd

Section "Uninstall"
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
  ${EndIf}
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\install.ps1" -Uninstall -Yes'
  Pop $0
  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}
  ${If} $0 != 0
    SetErrorLevel 1
    Abort
  ${EndIf}
  Delete "$INSTDIR\Uninstall.exe"
  DeleteRegKey HKLM "${UNKEY}"
  MessageBox MB_OK|MB_ICONINFORMATION "$(L_UN)$\r$\n$\r$\n$INSTDIR" /SD IDOK
SectionEnd
