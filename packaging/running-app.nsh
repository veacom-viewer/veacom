; Whether VEAcom is running, for the Windows installer and uninstaller. electron-builder's template inserts
; customCheckAppRunning in place of its own check (templates/nsis/include/allowOnlyOneInstallerInstance.nsh), which
; starts PowerShell, or cmd with tasklist, findstr and taskkill, at every install and uninstall. This check asks
; Windows from inside the setup program and starts no program.
;
; A VEAcom counts when its program file is in the install folder or below it, as in the template: the viewer, its
; engine and their helper processes. A program of the same name in another folder does not count, so another
; user's own install is left alone. Windows gives a process's program file only to a program allowed to query that
; process. A VEAcom the setup program may not query (another user's, or one run as administrator) is found by its
; program file instead, which Windows refuses to open for writing while it runs. Such a VEAcom cannot be ended
; from here, and the user is asked to close it.
;
; The user sees the template's messages: "VEAcom is running" with OK and Cancel, after which VEAcom is ended with
; TerminateProcess (what the template's Stop-Process and taskkill /F call), then "cannot be closed" with Retry and
; Cancel while it is still there. A silent run takes OK and then Cancel: it ends VEAcom, or stops with exit code 2
; when it cannot.
;
; An installer that lies in the folder of an installed VEAcom stops before it changes anything (customHeader, below).
;
; tools/check-windows-package.ps1 records every program the installer and the uninstaller start, and runs both
; over a running VEAcom.

!include LogicLib.nsh

!ifdef BUILD_UNINSTALLER
  !define VEACOM_RUNNING "un.veacomRunning"
!else
  !define VEACOM_RUNNING "veacomRunning"
!endif

; The name Windows keeps for a folder or a file on its volume's device, or "" when it cannot be opened.
;   Push <path>   Call   Pop <name>
Function ${VEACOM_RUNNING}Name
  Exch $R0  ; the path, then its name
  Push $R1  ; the folder or file, opened
  Push $R2  ; the length of its name
  System::Call 'kernel32::CreateFileW(w R0, i 0, i 7, p 0, i 3, i 0x02000000, p 0) p .R1' ; OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS: also a folder
  StrCpy $R0 ""
  ${If} $R1 P<> -1
    System::Call 'kernel32::GetFinalPathNameByHandleW(p R1, w .R0, i ${NSIS_MAX_STRLEN}, i 0xA) i .R2' ; VOLUME_NAME_NT | FILE_NAME_OPENED
    System::Call 'kernel32::CloseHandle(p R1)'
    ${If} $R2 = 0
    ${OrIf} $R2 >= ${NSIS_MAX_STRLEN}
      StrCpy $R0 ""
    ${EndIf}
  ${EndIf}
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; Counts the processes that run a program from $INSTDIR or a folder below it. This process is left out, and so is
; the file of $INSTDIR named first: the uninstaller, which stays in the folder for a moment after it has started
; the copy of itself that does the work. With 1 as the second value, each process found is ended and waited for.
;
; The folder and each program file are compared under the names Windows keeps for them on their volume's device.
; A folder reached through a junction or a SUBST drive has one name there, whichever way the program was started
; and the installer was pointed. The names are compared as the file system compares them, so the result does not
; depend on the language of Windows.
;   Push <file of $INSTDIR never counted>   Push <1 to end them, else 0>   Call   Pop <how many were found>
Function ${VEACOM_RUNNING}Processes
  Exch $R0  ; 1 to end what is found
  Exch
  Exch $R1  ; the file never counted
  Push $R2  ; how many were found
  Push $R3  ; snapshot of the running processes
  Push $R4  ; one entry of it, a PROCESSENTRY32W
  Push $R5  ; a process id
  Push $R6  ; a process, opened to be queried
  Push $R7  ; a program file
  Push $R8  ; the install folder, with its backslash
  Push $R9  ; the length of that text
  Push $0   ; this process's id
  Push $1   ; 0 after the last entry
  Push $2   ; a text length, the start of a program file, then 2 when that is the install folder
  Push $3   ; a call's result, 2 for the file never counted, then the process opened to be ended
  StrCpy $R2 0
  StrCpy $R3 -1
  Push $INSTDIR
  Call ${VEACOM_RUNNING}Name
  Pop $R8
  ; Without that name no process can be matched, and the caller's test of the program file decides.
  ${If} $R8 != ""
    StrCpy $R8 "$R8\"
    StrLen $R9 $R8
    StrCpy $R1 "$R8$R1"
    System::Call 'kernel32::GetCurrentProcessId() i .r0'
    System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .R3' ; TH32CS_SNAPPROCESS
  ${EndIf}
  ${If} $R3 P<> -1
    System::Call '*(&l4, i, i, p, i, i, i, i, i, &w260) p .R4'
    System::Call 'kernel32::Process32FirstW(p R3, p R4) i .r1'
    ${While} $1 <> 0
      System::Call '*$R4(i, i, i .R5)'
      ${If} $R5 <> $0
        System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R5) p .R6' ; PROCESS_QUERY_LIMITED_INFORMATION
        ${If} $R6 P<> 0
          StrCpy $2 ${NSIS_MAX_STRLEN}
          System::Call 'kernel32::QueryFullProcessImageNameW(p R6, i 1, w .R7, *i r2 r2) i .r3' ; PROCESS_NAME_NATIVE
          ${If} $3 <> 0
            ; CompareStringOrdinal gives 2 for the same text, here with the case of its letters ignored.
            StrCpy $2 $R7 $R9
            System::Call 'kernel32::CompareStringOrdinal(w r2, i -1, w R8, i -1, i 1) i .r2'
            System::Call 'kernel32::CompareStringOrdinal(w R7, i -1, w R1, i -1, i 1) i .r3'
            ${If} $2 = 2
            ${AndIf} $3 <> 2
              IntOp $R2 $R2 + 1
              ${If} $R0 = 1
                ; The id still names this process: an id is not given out again while a handle to its process is open.
                System::Call 'kernel32::OpenProcess(i 0x100001, i 0, i R5) p .r3' ; SYNCHRONIZE | PROCESS_TERMINATE
                ${If} $3 P<> 0
                  System::Call 'kernel32::TerminateProcess(p r3, i 1)'
                  System::Call 'kernel32::WaitForSingleObject(p r3, i 5000)'
                  System::Call 'kernel32::CloseHandle(p r3)'
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
          System::Call 'kernel32::CloseHandle(p R6)'
        ${EndIf}
      ${EndIf}
      System::Call 'kernel32::Process32NextW(p R3, p R4) i .r1'
    ${EndWhile}
    System::Free $R4
    System::Call 'kernel32::CloseHandle(p R3)'
  ${EndIf}
  StrCpy $R0 $R2
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; Whether some process runs the given program file. Windows refuses to open a file for writing while it runs
; (ERROR_SHARING_VIOLATION), whoever runs it. The file is opened and closed; nothing is written.
;   Push <file>   Call   Pop <1 when it runs, else 0>
Function ${VEACOM_RUNNING}File
  Exch $R0
  Push $R1
  System::Call 'kernel32::CreateFileW(w R0, i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .R1 ?e' ; GENERIC_WRITE, OPEN_EXISTING
  Pop $R0
  ${If} $R1 P<> -1
    System::Call 'kernel32::CloseHandle(p R1)'
    StrCpy $R0 0
  ${ElseIf} $R0 = 32
    StrCpy $R0 1
  ${Else}
    ; No such file, or no right to write to it: this test cannot tell.
    StrCpy $R0 0
  ${EndIf}
  Pop $R1
  Exch $R0
FunctionEnd

!macro customCheckAppRunning
  Push $R0  ; how many processes of VEAcom were found
  Push $R1  ; 1 once VEAcom may be ended: the user said OK, or this is part of an update
  Push $R2  ; how many rounds left VEAcom running
  Push $R3  ; 1 while VEAcom's program file is running
  Push $R9  ; ${isUpdated} uses it
  StrCpy $R1 0
  StrCpy $R2 0
  ${If} ${isUpdated}
    ; The installer runs the older release's uninstaller with --updated; the app's own updater does not pass it
    ; (electron/updates.cjs). A VEAcom that is still closing gets a moment to do so.
    Sleep 300
  ${EndIf}
  ; Without an installed VEAcom there is nothing to look for: a first install lists no processes at all.
  ${DoWhile} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Push "${UNINSTALL_FILENAME}"
    Push 0
    Call ${VEACOM_RUNNING}Processes
    Pop $R0
    ${If} $R0 = 0
      Push "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      Call ${VEACOM_RUNNING}File
      Pop $R3
      ${If} $R3 = 0
        ${ExitDo}
      ${EndIf}
    ${ElseIf} $R1 = 0
      ${If} ${isUpdated}
        Sleep 1000
      ${Else}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
        Quit
      ${EndIf}
      StrCpy $R1 1
      DetailPrint "$(appClosing)"
    ${EndIf}
    ; VEAcom is still there after five rounds: it cannot be ended from here, or its file is still held. An update
    ; asks here too, as the template's check does, so that the user sees why it stops.
    ${If} $R2 >= 5
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
      Quit
    ${EndIf}
    IntOp $R2 $R2 + 1
    ${If} $R0 > 0
      Push "${UNINSTALL_FILENAME}"
      Push 1
      Call ${VEACOM_RUNNING}Processes
      Pop $R0
      ; Windows may hold a program file for a moment after its last process has ended.
      Sleep 300
    ${Else}
      Sleep 1000
    ${EndIf}
  ${Loop}
  Pop $R9
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!ifndef BUILD_UNINSTALLER
; Whether this installer's own file is in the given folder or below it, compared as in the scan above.
;   Push <folder>   Call   Pop <1 when it is, else 0>
Function veacomInstallerIn
  Exch $R0  ; the folder, its name with its backslash, then the result
  Push $R1  ; the installer's name, then the start of it
  Push $R2  ; the length of the folder's name, then 2 when that start is the folder
  Push $R0
  Call veacomRunningName
  Pop $R0
  Push $EXEPATH
  Call veacomRunningName
  Pop $R1
  StrCpy $R2 0
  ${If} $R0 != ""
    StrCpy $R0 "$R0\"
    StrLen $R2 $R0
    StrCpy $R1 $R1 $R2
    System::Call 'kernel32::CompareStringOrdinal(w R1, i -1, w R0, i -1, i 1) i .R2'
  ${EndIf}
  StrCpy $R0 0
  ${If} $R2 = 2
    StrCpy $R0 1
  ${EndIf}
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd
!endif

; The installer runs the uninstaller of the VEAcom it replaces, and that one ends every program that runs from its
; folder. An installer started from there would be ended too, and VEAcom removed with nothing to put in its place.
; So such an installer stops first.
;
; This is a section of its own because the template skips customCheckAppRunning in the elevated process of an
; all-users install. The template inserts customHeader before its install section, and sections run in that order.
; The registered folders are looked at as well as $INSTDIR: the uninstaller runs where VEAcom was installed, also
; when another folder was chosen for the new one.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Section "-veacomInstallerFolder"
      Push $R0  ; 1 when the installer is in the folder
      Push $R1  ; the folder
      StrCpy $R0 0
      StrCpy $R1 $INSTDIR
      ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Push $R1
        Call veacomInstallerIn
        Pop $R0
      ${EndIf}
      ${If} $R0 = 0
        ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
        Push $R1
        Call veacomInstallerIn
        Pop $R0
      ${EndIf}
      ${If} $R0 = 0
        ReadRegStr $R1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
        Push $R1
        Call veacomInstallerIn
        Pop $R0
      ${EndIf}
      ${If} $R0 = 1
        ; Turkish (1055) when the installer's own messages are in Turkish, or English for every other language.
        ${If} $LANGUAGE = 1055
          MessageBox MB_OK|MB_ICONEXCLAMATION "Bu kurulum dosyası, kurulu ${PRODUCT_NAME} uygulamasının klasöründe:$\r$\n$R1$\r$\n$\r$\nKurulum bu klasördeki dosyaları siler. Kurulum dosyasını başka bir klasöre, örneğin İndirilenler klasörüne taşıyıp yeniden çalıştırın." /SD IDOK
        ${Else}
          MessageBox MB_OK|MB_ICONEXCLAMATION "This installer is in the folder of the installed ${PRODUCT_NAME}:$\r$\n$R1$\r$\n$\r$\nInstalling removes the files in that folder. Move the installer to another folder, such as Downloads, and run it again." /SD IDOK
        ${EndIf}
        SetErrorLevel 2
        Quit
      ${EndIf}
      Pop $R1
      Pop $R0
    SectionEnd
  !endif
!macroend
