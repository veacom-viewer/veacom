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
; tools/check-windows-package.ps1 records every program the installer and the uninstaller start, and runs both
; over a running VEAcom.

!include LogicLib.nsh

!ifdef BUILD_UNINSTALLER
  !define VEACOM_RUNNING "un.veacomRunning"
!else
  !define VEACOM_RUNNING "veacomRunning"
!endif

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
  Push $R6  ; the install folder, then a process, opened to be queried
  Push $R7  ; a program file
  Push $R8  ; the install folder, with its backslash
  Push $R9  ; the length of that text
  Push $0   ; this process's id
  Push $1   ; 0 after the last entry
  Push $2   ; a text length, the start of a program file, then 2 when that is the install folder
  Push $3   ; a call's result, 2 for the file never counted, then the process opened to be ended
  StrCpy $R2 0
  StrCpy $R3 -1
  StrCpy $R8 ""
  StrCpy $R7 $INSTDIR
  System::Call 'kernel32::CreateFileW(w R7, i 0, i 7, p 0, i 3, i 0x02000000, p 0) p .R6' ; OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS: a folder
  ${If} $R6 P<> -1
    System::Call 'kernel32::GetFinalPathNameByHandleW(p R6, w .R8, i ${NSIS_MAX_STRLEN}, i 0xA) i .r3' ; VOLUME_NAME_NT | FILE_NAME_OPENED
    System::Call 'kernel32::CloseHandle(p R6)'
    ${If} $3 = 0
    ${OrIf} $3 >= ${NSIS_MAX_STRLEN}
      StrCpy $R8 ""
    ${EndIf}
  ${EndIf}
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
  Push $R1  ; 1 once VEAcom may be ended: the user said OK, or VEAcom started this update
  Push $R2  ; how many rounds left VEAcom running
  Push $R3  ; 1 while VEAcom's program file is running
  Push $R9  ; ${isUpdated} uses it
  StrCpy $R1 0
  StrCpy $R2 0
  ${If} ${isUpdated}
    ; The VEAcom that started this update is closing by itself.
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
