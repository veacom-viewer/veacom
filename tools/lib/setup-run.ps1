# Runs a Windows setup program and reports every process it starts, for tools/check-windows-package.ps1.
# Dot-source it, then call Invoke-Setup.
#
# The program runs in a job object. Windows puts each process a program starts into that program's job, so the
# job holds the setup program, what it starts and what those start, and nothing else. The job reports each new
# process as it is added, and counts them: a run whose count differs from what was reported, or with a process
# that ended before its program file could be read, is incomplete, and Test-SetupRun says so.
#
# The run's windows are answered. Each message box the program shows is recorded and gets the next button of
# -Answers (1 OK, 2 Cancel, 4 Retry); a box beyond the list, or one without that button, gets Cancel, else Abort,
# No or OK, so that a question nobody expected ends the run at once. -Wizard steps through an NSIS wizard
# by pressing its Next button on each page once the wizard has built the page, after unticking the page's check
# boxes so the last page does not start the installed program. Without -Wizard a wizard waits until the time limit
# ends it.
if (-not ('SetupRun' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public sealed class SetupProcess
{
    public int Id;
    public int Parent;
    public string Path;
}

public sealed class SetupMessage
{
    public string Text;
    public int[] Buttons;
    public int Answer;
}

public sealed class SetupRun
{
    public int ExitCode;
    public bool TimedOut;
    public int Counted;
    public List<SetupProcess> Processes = new List<SetupProcess>();
    public List<SetupMessage> Messages = new List<SetupMessage>();
    public List<string> Pages = new List<string>();

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT
    {
        public IntPtr CompletionKey, CompletionPort;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_BASIC_INFORMATION
    {
        public IntPtr ExitStatus, PebBaseAddress, AffinityMask, BasePriority, UniqueProcessId, InheritedFromUniqueProcessId;
    }

    delegate bool WindowCallback(IntPtr window, IntPtr parameter);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string folder, ref STARTUPINFO startup, out PROCESS_INFORMATION information);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref JOBOBJECT_ASSOCIATE_COMPLETION_PORT information, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out UIntPtr key, out IntPtr value, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inheritHandle, int id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int kind, ref PROCESS_BASIC_INFORMATION information, int size, out int returned);
    [DllImport("user32.dll")]
    static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll")]
    static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassNameW(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string className, string title);
    [DllImport("user32.dll")]
    static extern IntPtr GetDlgItem(IntPtr dialog, int id);
    [DllImport("user32.dll")]
    static extern int GetWindowLongW(IntPtr window, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
    static extern IntPtr SendForText(IntPtr window, uint message, IntPtr size, StringBuilder text, uint flags, uint milliseconds, out IntPtr result);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr w, IntPtr l, uint flags, uint milliseconds, out IntPtr result);
    [DllImport("user32.dll")]
    static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);

    const uint CREATE_SUSPENDED = 0x4, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, WAIT_TIMEOUT = 258;
    const uint WM_NULL = 0x0000, WM_GETTEXT = 0x000D, WM_COMMAND = 0x0111, BM_SETCHECK = 0x00F1, SMTO_ABORTIFHUNG = 0x2;
    const uint NEW_PROCESS = 6, EXIT_PROCESS = 7, ABNORMAL_EXIT_PROCESS = 8, ACTIVE_PROCESS_ZERO = 4;
    const int DIALOG_TEXT = 0xFFFF, PAGE_PLACE = 1018, GWL_STYLE = -16, BS_TYPEMASK = 0xF, BS_AUTOCHECKBOX = 3;
    const string DIALOG = "#32770";

    static string ClassName(IntPtr window)
    {
        StringBuilder name = new StringBuilder(64);
        GetClassNameW(window, name, name.Capacity);
        return name.ToString();
    }

    static string Text(IntPtr window, uint milliseconds)
    {
        StringBuilder text = new StringBuilder(2048);
        IntPtr result;
        // Said in the record, so that a window that was too slow does not look like one without a text.
        if (SendForText(window, WM_GETTEXT, (IntPtr)text.Capacity, text, SMTO_ABORTIFHUNG, milliseconds, out result) == IntPtr.Zero) return "(the window did not give its text)";
        return text.ToString();
    }

    // How long a message to one of the run's windows may wait for its answer: two seconds, and not past the run's
    // time limit.
    static uint Wait(DateTime until)
    {
        return (uint)Math.Max(1, Math.Min(2000, (until - DateTime.UtcNow).TotalMilliseconds));
    }

    static SetupProcess Describe(int id)
    {
        SetupProcess found = new SetupProcess();
        found.Id = id;
        found.Path = "";
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id);
        if (process == IntPtr.Zero) return found;
        StringBuilder name = new StringBuilder(32768);
        int size = name.Capacity;
        if (QueryFullProcessImageNameW(process, 0, name, ref size)) found.Path = name.ToString();
        PROCESS_BASIC_INFORMATION basic = new PROCESS_BASIC_INFORMATION();
        int returned;
        if (NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out returned) == 0)
            found.Parent = (int)basic.InheritedFromUniqueProcessId.ToInt64();
        CloseHandle(process);
        return found;
    }

    // Answers the message boxes of the processes in `alive`, and presses Next on each new page of their wizard,
    // until the run's time limit.
    void Answer(HashSet<int> alive, Queue<int> answers, bool wizard, HashSet<IntPtr> handled, DateTime until)
    {
        List<IntPtr> dialogs = new List<IntPtr>();
        EnumWindows(delegate(IntPtr window, IntPtr unused)
        {
            int process;
            GetWindowThreadProcessId(window, out process);
            if (alive.Contains(process) && IsWindowVisible(window) && ClassName(window) == DIALOG) dialogs.Add(window);
            return true;
        }, IntPtr.Zero);
        HashSet<IntPtr> present = new HashSet<IntPtr>();
        foreach (IntPtr dialog in dialogs)
        {
            // Past the time limit the run is stopped, and nothing more is answered. Each wait below can reach it.
            if (DateTime.UtcNow >= until) return;
            // An NSIS wizard keeps a place for its pages (IDC_CHILDRECT); a message box has none.
            if (GetDlgItem(dialog, PAGE_PLACE) == IntPtr.Zero)
            {
                IntPtr words = GetDlgItem(dialog, DIALOG_TEXT);
                if (words == IntPtr.Zero) continue;
                present.Add(dialog);
                if (handled.Contains(dialog)) continue;
                SetupMessage shown = new SetupMessage();
                shown.Text = Text(words, Wait(until));
                if (DateTime.UtcNow >= until) return;
                List<int> buttons = new List<int>();
                for (int id = 1; id <= 7; id++) if (GetDlgItem(dialog, id) != IntPtr.Zero) buttons.Add(id);
                shown.Buttons = buttons.ToArray();
                // An answer the box does not offer would leave it open: it gets the button that stops the run
                // (Cancel, else Abort, else No, else OK).
                shown.Answer = answers.Count > 0 ? answers.Dequeue() : 0;
                if (!buttons.Contains(shown.Answer))
                    foreach (int id in new int[] { 1, 7, 3, 2 }) if (buttons.Contains(id)) shown.Answer = id;
                Messages.Add(shown);
                PostMessageW(dialog, WM_COMMAND, (IntPtr)shown.Answer, IntPtr.Zero);
                handled.Add(dialog);
            }
            else if (wizard)
            {
                // The wizard holds its current page as a dialog of its own.
                IntPtr page = FindWindowExW(dialog, IntPtr.Zero, DIALOG, null);
                if (page == IntPtr.Zero) continue;
                present.Add(page);
                if (handled.Contains(page) || !Leavable(dialog, page)) continue;
                // While the wizard moves to its next page, the old page can still be on screen and the button
                // already belongs to the new one: Modern UI's finish page names the button before it adds its
                // "run" check box, ticked. A press then would leave that page with the box ticked. The wizard
                // answers no message while it builds a page, so one that comes back means the page is built; the
                // press is made only if the same page is still there then.
                IntPtr done;
                if (SendMessageTimeoutW(dialog, WM_NULL, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, Wait(until), out done) == IntPtr.Zero || DateTime.UtcNow >= until) continue;
                if (FindWindowExW(dialog, IntPtr.Zero, DIALOG, null) != page || !Leavable(dialog, page)) continue;
                IntPtr next = GetDlgItem(dialog, 1);
                string label = Text(next, Wait(until));
                // A box that was not unticked in time leaves the page to the next pass.
                bool unticked = true;
                EnumChildWindows(page, delegate(IntPtr child, IntPtr unused)
                {
                    if (ClassName(child) == "Button" && (GetWindowLongW(child, GWL_STYLE) & BS_TYPEMASK) == BS_AUTOCHECKBOX)
                    {
                        IntPtr result;
                        unticked = DateTime.UtcNow < until && SendMessageTimeoutW(child, BM_SETCHECK, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, Wait(until), out result) != IntPtr.Zero;
                    }
                    return unticked;
                }, IntPtr.Zero);
                if (!unticked || DateTime.UtcNow >= until) continue;
                Pages.Add(label);
                PostMessageW(dialog, WM_COMMAND, (IntPtr)1, next);
                handled.Add(page);
            }
        }
        // Windows gives a closed window's handle out again: only what is still on screen stays handled.
        handled.IntersectWith(present);
    }

    // Whether a wizard page is on screen with its Next button ready to be pressed.
    static bool Leavable(IntPtr dialog, IntPtr page)
    {
        IntPtr next = GetDlgItem(dialog, 1);
        return IsWindowVisible(page) && IsWindowEnabled(dialog) && next != IntPtr.Zero && IsWindowVisible(next) && IsWindowEnabled(next);
    }

    public static SetupRun Start(string commandLine, int seconds, int[] answers, bool wizard)
    {
        SetupRun run = new SetupRun();
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        IntPtr port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
        if (port == IntPtr.Zero) throw new Win32Exception();
        JOBOBJECT_ASSOCIATE_COMPLETION_PORT association = new JOBOBJECT_ASSOCIATE_COMPLETION_PORT();
        association.CompletionKey = job;
        association.CompletionPort = port;
        if (!SetInformationJobObject(job, 7, ref association, Marshal.SizeOf(typeof(JOBOBJECT_ASSOCIATE_COMPLETION_PORT)))) throw new Win32Exception();

        // Suspended until it is in the job, so nothing it starts can be missed.
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION started;
        if (!CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED, IntPtr.Zero, null, ref startup, out started)) throw new Win32Exception();
        if (!AssignProcessToJobObject(job, started.hProcess))
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(started.hProcess, 1);
            throw new Win32Exception(error);
        }
        ResumeThread(started.hThread);
        CloseHandle(started.hThread);

        HashSet<int> alive = new HashSet<int>();
        HashSet<IntPtr> handled = new HashSet<IntPtr>();
        Queue<int> queue = new Queue<int>(answers ?? new int[0]);
        DateTime until = DateTime.UtcNow.AddSeconds(seconds);
        DateTime ended = DateTime.MaxValue;
        while (true)
        {
            uint message;
            UIntPtr key;
            IntPtr value;
            if (GetQueuedCompletionStatus(port, out message, out key, out value, 100))
            {
                int id = (int)value.ToInt64();
                if (message == NEW_PROCESS) { run.Processes.Add(Describe(id)); alive.Add(id); }
                else if (message == EXIT_PROCESS || message == ABNORMAL_EXIT_PROCESS) alive.Remove(id);
                else if (message == ACTIVE_PROCESS_ZERO) break;
            }
            else if (Marshal.GetLastWin32Error() != WAIT_TIMEOUT) throw new Win32Exception();
            // Also after a notification: a program that keeps starting processes still ends at its time limit.
            if (DateTime.UtcNow >= ended) break;
            if (!run.TimedOut && DateTime.UtcNow >= until)
            {
                run.TimedOut = true;
                TerminateJobObject(job, 1);
                ended = DateTime.UtcNow.AddSeconds(10);
                continue;
            }
            if (!run.TimedOut) run.Answer(alive, queue, wizard, handled, until);
        }

        uint exitCode;
        if (!GetExitCodeProcess(started.hProcess, out exitCode)) throw new Win32Exception();
        run.ExitCode = unchecked((int)exitCode);
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        if (!QueryInformationJobObject(job, 1, out accounting, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) throw new Win32Exception();
        run.Counted = (int)accounting.TotalProcesses;
        CloseHandle(started.hProcess);
        CloseHandle(port);
        CloseHandle(job);
        return run;
    }
}
'@
}

# Runs a setup program to the end of everything it starts. Returns a SetupRun: ExitCode, TimedOut, Processes (Id,
# Parent, Path, the program itself first), Counted, Messages (Text, Buttons and Answer of each message box, the
# buttons by their Windows ids) and Pages (the label of the button pressed on each wizard page).
function Invoke-Setup([Parameter(Mandatory=$true)][string]$Program, [string]$Arguments = '', [int]$Seconds = 600, [int[]]$Answers = $null, [switch]$Wizard) {
    $Line = '"' + $Program + '"'
    if ($Arguments) { $Line += ' ' + $Arguments }
    return [SetupRun]::Start($Line, $Seconds, $Answers, [bool]$Wizard)
}

# What keeps a run from being a full record of its processes; empty when it is one.
function Test-SetupRun($Run) {
    $Problems = @()
    if ($Run.TimedOut) { $Problems += 'it did not end in time and was stopped' }
    if ($Run.Counted -ne $Run.Processes.Count) { $Problems += "Windows counted $($Run.Counted) processes and reported $($Run.Processes.Count)" }
    $Unnamed = @($Run.Processes | Where-Object { !$_.Path })
    if ($Unnamed.Count) { $Problems += "$($Unnamed.Count) processes ended before their program file could be read" }
    return $Problems
}

# The processes of a run that run one of the named programs, those started under one of -Below left out (with
# everything started under them).
function Get-SetupProgram($Run, [string[]]$Name, [int[]]$Below = @()) {
    $Parents = @{}
    foreach ($Process in $Run.Processes) { $Parents[$Process.Id] = $Process.Parent }
    return @($Run.Processes | Where-Object {
        if (!$_.Path -or $Name -notcontains (Split-Path -Leaf $_.Path)) { return $false }
        $Above = $_.Parent
        for ($Depth = 0; $Depth -lt 64 -and $Parents.ContainsKey($Above); $Depth++) {
            if ($Below -contains $Above) { return $false }
            $Above = $Parents[$Above]
        }
        return ($Below -notcontains $Above)
    })
}
