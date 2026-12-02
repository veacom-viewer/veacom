using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Veacom
{
    public static class WinBench
    {
        private const int CELLS = 24;
        private const int QUIET = 2;
        private const int INDEX_BITS = 12;
        private const int MIN_CONTRAST = 80;
        private const double MAIN_MIN_SHARE = 0.0035;
        private static readonly int[] START_BITS = new int[] { 1, 1, 0, 1 };
        private static readonly int[] STOP_BITS = new int[] { 1, 0, 0, 1 };

        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const int JobObjectBasicAccountingInformation = 1;
        private const int JobObjectBasicProcessIdList = 3;
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint PROCESS_VM_READ = 0x0010;
        private const int SM_CXSCREEN = 0;
        private const int SM_CYSCREEN = 1;
        private const int SW_RESTORE = 9;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const int SRCCOPY = 0x00CC0020;
        private const uint DIB_RGB_COLORS = 0;
        private const uint INPUT_MOUSE = 0;
        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint ASFW_ANY = 0xFFFFFFFF;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public uint cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXSize;
            public uint dwYSize;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public ushort wShowWindow;
            public ushort cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        {
            public long TotalUserTime;
            public long TotalKernelTime;
            public long ThisPeriodTotalUserTime;
            public long ThisPeriodTotalKernelTime;
            public uint TotalPageFaultCount;
            public uint TotalProcesses;
            public uint ActiveProcesses;
            public uint TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_MEMORY_COUNTERS_EX
        {
            public uint cb;
            public uint PageFaultCount;
            public UIntPtr PeakWorkingSetSize;
            public UIntPtr WorkingSetSize;
            public UIntPtr QuotaPeakPagedPoolUsage;
            public UIntPtr QuotaPagedPoolUsage;
            public UIntPtr QuotaPeakNonPagedPoolUsage;
            public UIntPtr QuotaNonPagedPoolUsage;
            public UIntPtr PagefileUsage;
            public UIntPtr PeakPagefileUsage;
            public UIntPtr PrivateUsage;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public uint biSize;
            public int biWidth;
            public int biHeight;
            public ushort biPlanes;
            public ushort biBitCount;
            public uint biCompression;
            public uint biSizeImage;
            public int biXPelsPerMeter;
            public int biYPelsPerMeter;
            public uint biClrUsed;
            public uint biClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFO
        {
            public BITMAPINFOHEADER bmiHeader;
            public uint bmiColors;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion u;
        }

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(uint dwProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll")]
        private static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr ho);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, int rop);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool K32GetProcessMemoryInfo(IntPtr hProcess, out PROCESS_MEMORY_COUNTERS_EX ppsmemCounters, uint cb);

        [DllImport("winmm.dll")]
        private static extern uint timeBeginPeriod(uint uPeriod);

        [DllImport("winmm.dll")]
        private static extern uint timeEndPeriod(uint uPeriod);

        private sealed class MarkerHit
        {
            public int Index;
            public double Unit;
            public double X;
            public int Y;
            public int Bottom;
            public int Rows;
            public double BandWidth;
            public bool Mirrored;
            public double Grey;
            public bool HasGrey;
        }

        private sealed class FrameRecord
        {
            public double Ts;
            public int Width;
            public int Height;
            public int Index;
            public bool HasIndex;
            public double Unit;
            public double X;
            public int Y;
            public double BandWidth;
            public double Grey;
            public bool HasGrey;
        }

        private sealed class JobStats
        {
            public double CpuMs;
            public long PrivateBytes;
            public long WorkingSetBytes;
            public int ActiveProcesses;
        }

        private static int Crc4(int index)
        {
            int crc = 0;
            for (int bit = INDEX_BITS - 1; bit >= 0; bit--)
            {
                int top = ((crc >> 3) & 1) ^ ((index >> bit) & 1);
                crc = (crc << 1) & 0xf;
                if (top != 0) crc ^= 0x3;
            }
            return crc;
        }

        private static byte SampleRow(byte[] row, int rowLen, double x)
        {
            int ix = (int)Math.Round(x);
            if (ix < 0) ix = 0;
            if (ix >= rowLen) ix = rowLen - 1;
            return row[ix];
        }

        private static MarkerHit ReadBetween(byte[] row, int rowLen, int from, int to, int y)
        {
            double unit = (double)(to - from) / CELLS;
            if (unit < 2.0) return null;

            int totalCells = CELLS + 2 * QUIET;
            byte[] samples = new byte[totalCells * 3];
            int minVal = 255;
            int maxVal = 0;
            int pos = 0;
            for (int c = -QUIET; c < CELLS + QUIET; c++)
            {
                byte s0 = SampleRow(row, rowLen, from + (c + 0.3) * unit);
                byte s1 = SampleRow(row, rowLen, from + (c + 0.5) * unit);
                byte s2 = SampleRow(row, rowLen, from + (c + 0.7) * unit);
                samples[pos++] = s0;
                samples[pos++] = s1;
                samples[pos++] = s2;
                if (s0 < minVal) minVal = s0; if (s0 > maxVal) maxVal = s0;
                if (s1 < minVal) minVal = s1; if (s1 > maxVal) maxVal = s1;
                if (s2 < minVal) minVal = s2; if (s2 > maxVal) maxVal = s2;
            }
            if (maxVal - minVal < MIN_CONTRAST) return null;
            double middle = (minVal + maxVal) / 2.0;

            int[] read = new int[totalCells];
            for (int i = 0; i < totalCells; i++)
            {
                int votes = 0;
                if (samples[i * 3] >= middle) votes++;
                if (samples[i * 3 + 1] >= middle) votes++;
                if (samples[i * 3 + 2] >= middle) votes++;
                read[i] = votes >= 2 ? 1 : 0;
            }
            if (read[0] != 0 || read[1] != 0 || read[CELLS + QUIET] != 0 || read[CELLS + QUIET + 1] != 0)
            {
                return null;
            }

            for (int dir = 0; dir < 2; dir++)
            {
                bool mirrored = dir == 1;
                bool guardOk = true;
                for (int i = 0; i < 4; i++)
                {
                    int startBit = mirrored ? read[QUIET + CELLS - 1 - i] : read[QUIET + i];
                    int stopBit = mirrored ? read[QUIET + 3 - i] : read[QUIET + CELLS - 4 + i];
                    if (startBit != START_BITS[i] || stopBit != STOP_BITS[i])
                    {
                        guardOk = false;
                        break;
                    }
                }
                if (!guardOk) continue;

                int index = 0;
                for (int i = 0; i < INDEX_BITS; i++)
                {
                    int bit = mirrored ? read[QUIET + CELLS - 1 - (4 + i)] : read[QUIET + 4 + i];
                    index = (index << 1) | bit;
                }
                int check = 0;
                for (int i = 0; i < 4; i++)
                {
                    int bit = mirrored ? read[QUIET + CELLS - 1 - (4 + INDEX_BITS + i)] : read[QUIET + 4 + INDEX_BITS + i];
                    check = (check << 1) | bit;
                }
                if (Crc4(index) == check)
                {
                    MarkerHit hit = new MarkerHit();
                    hit.Index = index;
                    hit.Unit = unit;
                    hit.X = from;
                    hit.Y = y;
                    hit.Bottom = y;
                    hit.Rows = 1;
                    hit.BandWidth = to - from;
                    hit.Mirrored = mirrored;
                    return hit;
                }
            }
            return null;
        }

        private static MarkerHit FindMainMarker(byte[] pixels, int width, int height, int step, int yMin, int yMax, int maxSlices, byte[] rowBuf, List<int> rises, List<int> falls)
        {
            int y0 = yMin < 0 ? 0 : (yMin / step) * step;
            int y1 = yMax > height ? height : yMax;
            List<MarkerHit> bands = new List<MarkerHit>();

            for (int y = y0; y < y1; y += step)
            {
                int rowOffset = y * width * 4;
                for (int x = 0; x < width; x++)
                {
                    rowBuf[x] = pixels[rowOffset + x * 4 + 1];
                }
                rises.Clear();
                falls.Clear();
                int before = rowBuf[0] >= 128 ? 1 : 0;
                for (int x = 1; x < width; x++)
                {
                    int here = rowBuf[x] >= 128 ? 1 : 0;
                    if (here != 0 && before == 0) rises.Add(x);
                    else if (here == 0 && before != 0) falls.Add(x);
                    before = here;
                }

                for (int ri = 0; ri < rises.Count; ri++)
                {
                    int rise = rises[ri];
                    for (int fi = 0; fi < falls.Count; fi++)
                    {
                        int fall = falls[fi];
                        if (fall <= rise + 2 * CELLS) continue;
                        MarkerHit hit = ReadBetween(rowBuf, width, rise, fall, y);
                        if (hit == null) continue;
                        if (hit.Index < 0 || (maxSlices > 0 && hit.Index >= maxSlices)) continue;

                        // Require vertical contiguity (tolerating a thin horizontal crosshair line)
                        // so an unrelated single-row toolbar hit cannot merge with the DICOM marker.
                        int maxGap = Math.Max(step * 2, (int)Math.Ceiling(hit.Unit * 0.5));
                        MarkerHit existing = null;
                        for (int bi = 0; bi < bands.Count; bi++)
                        {
                            MarkerHit b = bands[bi];
                            if (b.Index == hit.Index
                                && hit.Y - b.Bottom <= maxGap
                                && Math.Abs(b.X - hit.X) < hit.Unit
                                && Math.Abs(b.Unit - hit.Unit) < Math.Max(1.0, hit.Unit * 0.1))
                            {
                                existing = b;
                                break;
                            }
                        }
                        if (existing != null)
                        {
                            if (hit.Y > existing.Bottom) existing.Bottom = hit.Y;
                            existing.Rows++;
                        }
                        else
                        {
                            bands.Add(hit);
                        }
                    }
                }
            }

            MarkerHit best = null;
            for (int i = 0; i < bands.Count; i++)
            {
                MarkerHit b = bands[i];
                if (b.Bottom - b.Y + step < 1.5 * b.Unit || b.Rows * step < b.Unit) continue;
                if (best == null || b.Unit > best.Unit || (b.Unit == best.Unit && b.Y < best.Y))
                {
                    best = b;
                }
            }
            if (best == null) return null;

            // Sample tissue patch 3 to 6 cells above the marker band (matches tools/browser-bench/lib/trace.mjs).
            int gx0 = Math.Max(0, (int)Math.Round(best.X));
            int gx1 = Math.Min(width, (int)Math.Round(best.X + best.BandWidth));
            int gy0 = Math.Max(0, (int)Math.Round(best.Y - 6.0 * best.Unit));
            int gy1 = Math.Max(0, (int)Math.Round(best.Y - 3.0 * best.Unit));
            if (gy1 > height) gy1 = height;
            long sum = 0;
            long count = 0;
            for (int y = gy0; y < gy1; y++)
            {
                int rowOffset = y * width * 4;
                for (int x = gx0; x < gx1; x++)
                {
                    sum += pixels[rowOffset + x * 4 + 1];
                    count++;
                }
            }
            if (count > 0)
            {
                best.Grey = (double)sum / count;
                best.HasGrey = true;
            }
            return best;
        }

        private static void CaptureStrip(IntPtr memDc, IntPtr screenDc, IntPtr dibBits, byte[] pixels, int targetW, int y0, int height)
        {
            if (!BitBlt(memDc, 0, y0, targetW, height, screenDc, 0, y0, SRCCOPY))
            {
                throw new InvalidOperationException("BitBlt failed: " + Marshal.GetLastWin32Error());
            }
            int byteOffset = y0 * targetW * 4;
            int byteCount = height * targetW * 4;
            Marshal.Copy(IntPtr.Add(dibBits, byteOffset), pixels, byteOffset, byteCount);
        }

        private static HashSet<uint> GetJobPids(IntPtr hJob)
        {
            HashSet<uint> pids = new HashSet<uint>();
            int bufSize = 4096;
            IntPtr buf = Marshal.AllocHGlobal(bufSize);
            try
            {
                uint retLen;
                if (QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, buf, (uint)bufSize, out retLen))
                {
                    int count = Marshal.ReadInt32(buf, 4);
                    int ptrSize = IntPtr.Size;
                    for (int i = 0; i < count; i++)
                    {
                        long pidVal = ptrSize == 8
                            ? Marshal.ReadInt64(buf, 8 + i * 8)
                            : Marshal.ReadInt32(buf, 8 + i * 4);
                        if (pidVal > 0) pids.Add((uint)pidVal);
                    }
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
            return pids;
        }

        private static JobStats QueryJobStats(IntPtr hJob)
        {
            JobStats stats = new JobStats();
            int accSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
            IntPtr accPtr = Marshal.AllocHGlobal(accSize);
            try
            {
                uint retLen;
                if (QueryInformationJobObject(hJob, JobObjectBasicAccountingInformation, accPtr, (uint)accSize, out retLen))
                {
                    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION acc = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)
                        Marshal.PtrToStructure(accPtr, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                    stats.CpuMs = (acc.TotalUserTime + acc.TotalKernelTime) / 10000.0;
                    stats.ActiveProcesses = (int)acc.ActiveProcesses;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(accPtr);
            }

            HashSet<uint> pids = GetJobPids(hJob);
            foreach (uint pid in pids)
            {
                IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid);
                if (hProc == IntPtr.Zero) continue;
                try
                {
                    PROCESS_MEMORY_COUNTERS_EX mem = new PROCESS_MEMORY_COUNTERS_EX();
                    mem.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX));
                    if (K32GetProcessMemoryInfo(hProc, out mem, mem.cb))
                    {
                        stats.PrivateBytes += (long)mem.PrivateUsage.ToUInt64();
                        stats.WorkingSetBytes += (long)mem.WorkingSetSize.ToUInt64();
                    }
                }
                finally
                {
                    CloseHandle(hProc);
                }
            }
            return stats;
        }

        private static IntPtr FindMainWindow(IntPtr hJob, out string title)
        {
            HashSet<uint> pids = GetJobPids(hJob);
            IntPtr bestHwnd = IntPtr.Zero;
            long bestArea = 0;
            string bestTitle = "";
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (!pids.Contains(pid)) return true;
                RECT rect;
                if (!GetWindowRect(hWnd, out rect)) return true;
                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;
                if (w < 500 || h < 350) return true;
                long area = (long)w * h;
                if (area > bestArea)
                {
                    bestArea = area;
                    bestHwnd = hWnd;
                    StringBuilder sb = new StringBuilder(256);
                    GetWindowText(hWnd, sb, sb.Capacity);
                    bestTitle = sb.ToString();
                }
                return true;
            }, IntPtr.Zero);
            title = bestTitle;
            return bestHwnd;
        }

        private static void SendMouseMove(int x, int y, int screenW, int screenH)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dx = (int)Math.Round(x * 65535.0 / Math.Max(1, screenW - 1));
            inputs[0].u.mi.dy = (int)Math.Round(y * 65535.0 / Math.Max(1, screenH - 1));
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseButton(bool down)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseWheel(int direction)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_WHEEL;
            inputs[0].u.mi.mouseData = unchecked((uint)(-120 * direction));
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static IntPtr BuildEnvironmentBlock(Dictionary<string, string> overrides)
        {
            SortedDictionary<string, string> env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                string k = entry.Key as string;
                string v = entry.Value as string;
                if (!string.IsNullOrEmpty(k) && v != null) env[k] = v;
            }
            if (overrides != null)
            {
                foreach (KeyValuePair<string, string> kv in overrides)
                {
                    env[kv.Key] = kv.Value;
                }
            }
            StringBuilder sb = new StringBuilder();
            foreach (KeyValuePair<string, string> kv in env)
            {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            sb.Append('\0');
            return Marshal.StringToHGlobalUni(sb.ToString());
        }

        private static uint Crc32(byte[] data, int offset, int count)
        {
            uint crc = 0xFFFFFFFF;
            for (int i = offset; i < offset + count; i++)
            {
                crc ^= data[i];
                for (int b = 0; b < 8; b++)
                {
                    crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xEDB88320u : (crc >> 1);
                }
            }
            return crc ^ 0xFFFFFFFF;
        }

        private static void WriteBigEndianUint(Stream stream, uint value)
        {
            stream.WriteByte((byte)((value >> 24) & 0xFF));
            stream.WriteByte((byte)((value >> 16) & 0xFF));
            stream.WriteByte((byte)((value >> 8) & 0xFF));
            stream.WriteByte((byte)(value & 0xFF));
        }

        private static void WritePngChunk(Stream stream, string type, byte[] payload)
        {
            byte[] buf = new byte[4 + payload.Length];
            buf[0] = (byte)type[0];
            buf[1] = (byte)type[1];
            buf[2] = (byte)type[2];
            buf[3] = (byte)type[3];
            Buffer.BlockCopy(payload, 0, buf, 4, payload.Length);
            WriteBigEndianUint(stream, (uint)payload.Length);
            stream.Write(buf, 0, buf.Length);
            WriteBigEndianUint(stream, Crc32(buf, 0, buf.Length));
        }

        private static void SavePng(string path, byte[] bgra, int width, int height)
        {
            if (string.IsNullOrEmpty(path)) return;
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            int stride = 1 + width * 3;
            byte[] raw = new byte[stride * height];
            uint s1 = 1;
            uint s2 = 0;
            for (int y = 0; y < height; y++)
            {
                int dst = y * stride;
                raw[dst++] = 0;
                s1 = (s1 + 0) % 65521;
                s2 = (s2 + s1) % 65521;
                int src = y * width * 4;
                for (int x = 0; x < width; x++)
                {
                    byte b = bgra[src++];
                    byte g = bgra[src++];
                    byte r = bgra[src++];
                    src++;
                    raw[dst++] = r;
                    s1 = (s1 + r) % 65521; s2 = (s2 + s1) % 65521;
                    raw[dst++] = g;
                    s1 = (s1 + g) % 65521; s2 = (s2 + s1) % 65521;
                    raw[dst++] = b;
                    s1 = (s1 + b) % 65521; s2 = (s2 + s1) % 65521;
                }
            }
            uint adler = (s2 << 16) | s1;

            byte[] zlib;
            using (MemoryStream ms = new MemoryStream())
            {
                ms.WriteByte(0x78);
                ms.WriteByte(0x01);
                using (DeflateStream deflate = new DeflateStream(ms, CompressionMode.Compress, true))
                {
                    deflate.Write(raw, 0, raw.Length);
                }
                WriteBigEndianUint(ms, adler);
                zlib = ms.ToArray();
            }

            using (FileStream fs = File.Create(path))
            {
                byte[] sig = new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 };
                fs.Write(sig, 0, sig.Length);
                byte[] ihdr = new byte[13];
                ihdr[0] = (byte)((width >> 24) & 0xFF);
                ihdr[1] = (byte)((width >> 16) & 0xFF);
                ihdr[2] = (byte)((width >> 8) & 0xFF);
                ihdr[3] = (byte)(width & 0xFF);
                ihdr[4] = (byte)((height >> 24) & 0xFF);
                ihdr[5] = (byte)((height >> 16) & 0xFF);
                ihdr[6] = (byte)((height >> 8) & 0xFF);
                ihdr[7] = (byte)(height & 0xFF);
                ihdr[8] = 8;
                ihdr[9] = 2;
                WritePngChunk(fs, "IHDR", ihdr);
                WritePngChunk(fs, "IDAT", zlib);
                WritePngChunk(fs, "IEND", new byte[0]);
            }
        }

        private static string JsonEscape(string value)
        {
            if (value == null) return "null";
            StringBuilder sb = new StringBuilder(value.Length + 2);
            sb.Append('"');
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\t') sb.Append("\\t");
                else if (c < 32) sb.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c);
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static string Fmt(double value)
        {
            return value.ToString("0.###", CultureInfo.InvariantCulture);
        }

        public static string RunTrial(
            string executable,
            string arguments,
            string workingDir,
            string envKeysCsv,
            string envValsCsv,
            int totalSlices,
            string ratesCsv,
            bool runPaging,
            bool runWl,
            string openShotPath,
            string wlShotPath,
            string errorShotPath,
            int openLimitMs)
        {
            SetProcessDPIAware();
            timeBeginPeriod(1);

            int screenW = GetSystemMetrics(SM_CXSCREEN);
            int screenH = GetSystemMetrics(SM_CYSCREEN);
            int targetW = Math.Min(1280, screenW);
            int targetH = Math.Min(800, screenH);
            if (targetW < 640) targetW = screenW;
            if (targetH < 480) targetH = screenH;

            IntPtr hJob = CreateJobObject(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero) throw new InvalidOperationException("CreateJobObject failed: " + Marshal.GetLastWin32Error());

            IntPtr screenDc = IntPtr.Zero;
            IntPtr memDc = IntPtr.Zero;
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldObj = IntPtr.Zero;
            IntPtr dibBits = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            PROCESS_INFORMATION procInfo = new PROCESS_INFORMATION();

            try
            {
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr extPtr = Marshal.AllocHGlobal(extSize);
                try
                {
                    Marshal.StructureToPtr(ext, extPtr, false);
                    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, extPtr, (uint)extSize))
                    {
                        throw new InvalidOperationException("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(extPtr);
                }

                Dictionary<string, string> envOverrides = new Dictionary<string, string>();
                if (!string.IsNullOrEmpty(envKeysCsv))
                {
                    string[] keys = envKeysCsv.Split('|');
                    string[] vals = (envValsCsv ?? "").Split('|');
                    for (int i = 0; i < keys.Length && i < vals.Length; i++)
                    {
                        if (!string.IsNullOrEmpty(keys[i])) envOverrides[keys[i]] = vals[i];
                    }
                }
                envBlock = BuildEnvironmentBlock(envOverrides);

                screenDc = GetDC(IntPtr.Zero);
                if (screenDc == IntPtr.Zero) throw new InvalidOperationException("GetDC failed: " + Marshal.GetLastWin32Error());
                memDc = CreateCompatibleDC(screenDc);
                if (memDc == IntPtr.Zero) throw new InvalidOperationException("CreateCompatibleDC failed: " + Marshal.GetLastWin32Error());
                BITMAPINFO bmi = new BITMAPINFO();
                bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = targetW;
                bmi.bmiHeader.biHeight = -targetH;
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = 0;
                hBitmap = CreateDIBSection(screenDc, ref bmi, DIB_RGB_COLORS, out dibBits, IntPtr.Zero, 0);
                if (hBitmap == IntPtr.Zero) throw new InvalidOperationException("CreateDIBSection failed: " + Marshal.GetLastWin32Error());
                oldObj = SelectObject(memDc, hBitmap);
                if (oldObj == IntPtr.Zero) throw new InvalidOperationException("SelectObject failed.");

                byte[] pixels = new byte[targetW * targetH * 4];
                byte[] rowBuf = new byte[targetW];
                List<int> rises = new List<int>(64);
                List<int> falls = new List<int>(64);

                string cmdLineText = "\"" + executable + "\"" + (string.IsNullOrEmpty(arguments) ? "" : " " + arguments);
                // CreateProcessW may modify lpCommandLine in place; pass a mutable StringBuilder.
                StringBuilder cmdLine = new StringBuilder(cmdLineText);
                STARTUPINFO si = new STARTUPINFO();
                si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));

                AllowSetForegroundWindow(ASFW_ANY);
                Stopwatch clock = Stopwatch.StartNew();
                Dictionary<string, double> marks = new Dictionary<string, double>();
                List<FrameRecord> frames = new List<FrameRecord>(2048);

                marks["bench:drop"] = 0.0;
                bool created = CreateProcessW(
                    executable,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    false,
                    CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                    envBlock,
                    string.IsNullOrEmpty(workingDir) ? null : workingDir,
                    ref si,
                    out procInfo);
                if (!created)
                {
                    throw new InvalidOperationException("CreateProcessW failed (" + Marshal.GetLastWin32Error() + ") for: " + cmdLineText);
                }

                if (!AssignProcessToJobObject(hJob, procInfo.hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(procInfo.hProcess, 1);
                    throw new InvalidOperationException("AssignProcessToJobObject failed: " + err);
                }
                if (ResumeThread(procInfo.hThread) == unchecked((uint)-1))
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(procInfo.hProcess, 1);
                    throw new InvalidOperationException("ResumeThread failed: " + err);
                }
                CloseHandle(procInfo.hThread);
                procInfo.hThread = IntPtr.Zero;

                IntPtr positionedHwnd = IntPtr.Zero;
                string windowTitle = "";
                bool foundFirst = false;
                double firstImageMs = -1;
                MarkerHit lastMarker = null;
                double quietStartMs = -1;
                double quietStartCpuMs = 0;
                double doneMs = -1;
                double cpuSeconds = 0;
                long peakPrivateBytes = 0;
                long loadedPrivateBytes = 0;
                long peakWorkingSetBytes = 0;
                long loadedWorkingSetBytes = 0;
                double lastStatAt = 0;
                double lastStatCpuMs = 0;
                double lastSampleTs = -100;
                int activeCaptures = 0;
                double activeCaptureMs = 0.0;
                string errorMessage = null;

                // 1. Open and wait for first slice + CPU quiet (2000 ms below 20% of one core).
                while (clock.Elapsed.TotalMilliseconds < openLimitMs)
                {
                    double nowMs = clock.Elapsed.TotalMilliseconds;

                    string curTitle;
                    IntPtr hwnd = FindMainWindow(hJob, out curTitle);
                    if (hwnd != IntPtr.Zero)
                    {
                        RECT curRect;
                        bool needPos = hwnd != positionedHwnd
                            || (!foundFirst && GetWindowRect(hwnd, out curRect)
                                && (curRect.Left != 0 || curRect.Top != 0 || (curRect.Right - curRect.Left) != targetW || (curRect.Bottom - curRect.Top) != targetH));
                        if (needPos)
                        {
                            ShowWindow(hwnd, SW_RESTORE);
                            SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, targetW, targetH, SWP_SHOWWINDOW);
                            SetForegroundWindow(hwnd);
                            positionedHwnd = hwnd;
                            windowTitle = curTitle;
                        }
                    }

                    if (positionedHwnd != IntPtr.Zero)
                    {
                        CaptureStrip(memDc, screenDc, dibBits, pixels, targetW, 0, targetH);
                        double captureTs = clock.Elapsed.TotalMilliseconds;

                        MarkerHit hit = FindMainMarker(pixels, targetW, targetH, 2, 0, targetH, totalSlices, rowBuf, rises, falls);
                        if (hit != null && hit.Unit >= MAIN_MIN_SHARE * targetW)
                        {
                            bool changed = lastMarker == null || hit.Index != lastMarker.Index || Math.Abs(hit.X - lastMarker.X) > 2 || Math.Abs(hit.Y - lastMarker.Y) > 2;
                            if (!foundFirst)
                            {
                                foundFirst = true;
                                firstImageMs = captureTs;
                            }
                            if (changed || captureTs - lastSampleTs >= 100)
                            {
                                FrameRecord rec = new FrameRecord();
                                rec.Ts = captureTs;
                                rec.Width = targetW;
                                rec.Height = targetH;
                                rec.Index = hit.Index;
                                rec.HasIndex = true;
                                rec.Unit = hit.Unit;
                                rec.X = hit.X;
                                rec.Y = hit.Y;
                                rec.BandWidth = hit.BandWidth;
                                rec.Grey = hit.Grey;
                                rec.HasGrey = hit.HasGrey;
                                frames.Add(rec);
                                lastSampleTs = captureTs;
                            }
                            lastMarker = hit;
                        }
                    }

                    if (nowMs - lastStatAt >= 150)
                    {
                        JobStats st = QueryJobStats(hJob);
                        if (st.PrivateBytes > peakPrivateBytes) peakPrivateBytes = st.PrivateBytes;
                        if (st.WorkingSetBytes > peakWorkingSetBytes) peakWorkingSetBytes = st.WorkingSetBytes;

                        double dt = nowMs - lastStatAt;
                        double dCpu = st.CpuMs - lastStatCpuMs;
                        double share = dt > 0 ? dCpu / dt : 1.0;
                        lastStatAt = nowMs;
                        lastStatCpuMs = st.CpuMs;

                        if (foundFirst && st.ActiveProcesses > 0)
                        {
                            if (share < 0.20)
                            {
                                if (quietStartMs < 0)
                                {
                                    quietStartMs = nowMs;
                                    quietStartCpuMs = st.CpuMs;
                                }
                                else if (nowMs - quietStartMs >= 2000.0)
                                {
                                    doneMs = quietStartMs;
                                    cpuSeconds = quietStartCpuMs / 1000.0;
                                    loadedPrivateBytes = st.PrivateBytes;
                                    loadedWorkingSetBytes = st.WorkingSetBytes;
                                    break;
                                }
                            }
                            else
                            {
                                quietStartMs = -1;
                            }
                        }
                        else if (nowMs > 5000 && st.ActiveProcesses == 0)
                        {
                            errorMessage = "Viewer exited before showing a slice.";
                            break;
                        }
                    }

                    Thread.Sleep(12);
                }

                if (!foundFirst)
                {
                    CaptureStrip(memDc, screenDc, dibBits, pixels, targetW, 0, targetH);
                    SavePng(errorShotPath, pixels, targetW, targetH);
                    if (errorMessage == null) errorMessage = "No slice marker appeared on screen within " + openLimitMs + " ms.";
                }
                else
                {
                    if (doneMs < 0)
                    {
                        JobStats st = QueryJobStats(hJob);
                        doneMs = clock.Elapsed.TotalMilliseconds;
                        cpuSeconds = st.CpuMs / 1000.0;
                        loadedPrivateBytes = st.PrivateBytes;
                        loadedWorkingSetBytes = st.WorkingSetBytes;
                        if (st.PrivateBytes > peakPrivateBytes) peakPrivateBytes = st.PrivateBytes;
                        if (st.WorkingSetBytes > peakWorkingSetBytes) peakWorkingSetBytes = st.WorkingSetBytes;
                    }
                    CaptureStrip(memDc, screenDc, dibBits, pixels, targetW, 0, targetH);
                    SavePng(openShotPath, pixels, targetW, targetH);
                    MarkerHit fresh = FindMainMarker(pixels, targetW, targetH, 2, 0, targetH, totalSlices, rowBuf, rises, falls);
                    if (fresh != null && fresh.Unit >= MAIN_MIN_SHARE * targetW) lastMarker = fresh;
                }

                int calibratedPerNotch = 1;
                if (foundFirst && errorMessage == null && lastMarker != null && (runPaging || runWl))
                {
                    int mx = (int)Math.Round(lastMarker.X + lastMarker.BandWidth / 2.0);
                    int my = (int)Math.Round(lastMarker.Y + 2.0 * lastMarker.Unit);
                    if (mx < 20) mx = 20; if (mx > targetW - 20) mx = targetW - 20;
                    if (my < 20) my = 20; if (my > targetH - 20) my = targetH - 20;

                    string focusTitle;
                    IntPtr focusHwnd = FindMainWindow(hJob, out focusTitle);
                    if (focusHwnd != IntPtr.Zero)
                    {
                        positionedHwnd = focusHwnd;
                        windowTitle = focusTitle;
                    }
                    if (positionedHwnd != IntPtr.Zero)
                    {
                        ShowWindow(positionedHwnd, SW_RESTORE);
                        SetWindowPos(positionedHwnd, HWND_TOPMOST, 0, 0, targetW, targetH, SWP_SHOWWINDOW);
                        SetForegroundWindow(positionedHwnd);
                    }
                    SendMouseMove(mx, my, screenW, screenH);
                    Thread.Sleep(40);
                    SendMouseButton(true);
                    try
                    {
                        Thread.Sleep(25);
                    }
                    finally
                    {
                        SendMouseButton(false);
                    }
                    Thread.Sleep(200);

                    // Helper closure for sampling only the marker and tissue strip, falling back to full screen if needed.
                    int bandY0 = Math.Max(0, (int)Math.Floor(lastMarker.Y - 8.0 * lastMarker.Unit));
                    int bandY1 = Math.Min(targetH, (int)Math.Ceiling(lastMarker.Bottom + 4.0 * lastMarker.Unit));

                    Func<FrameRecord> captureNow = delegate()
                    {
                        int stripY0 = (Math.Max(0, bandY0) / 2) * 2;
                        int stripY1 = Math.Min(targetH, Math.Max(stripY0 + 2, bandY1));
                        CaptureStrip(memDc, screenDc, dibBits, pixels, targetW, stripY0, stripY1 - stripY0);
                        double ts = clock.Elapsed.TotalMilliseconds;
                        MarkerHit h = FindMainMarker(pixels, targetW, targetH, 2, stripY0, stripY1, totalSlices, rowBuf, rises, falls);
                        bool needFull = h == null
                            || h.Unit < MAIN_MIN_SHARE * targetW
                            || Math.Max(0, (int)Math.Round(h.Y - 6.0 * h.Unit)) < stripY0;
                        if (needFull)
                        {
                            CaptureStrip(memDc, screenDc, dibBits, pixels, targetW, 0, targetH);
                            ts = clock.Elapsed.TotalMilliseconds;
                            h = FindMainMarker(pixels, targetW, targetH, 2, 0, targetH, totalSlices, rowBuf, rises, falls);
                        }
                        FrameRecord r = new FrameRecord();
                        r.Ts = ts;
                        r.Width = targetW;
                        r.Height = targetH;
                        if (h != null && h.Unit >= MAIN_MIN_SHARE * targetW)
                        {
                            r.Index = h.Index;
                            r.HasIndex = true;
                            r.Unit = h.Unit;
                            r.X = h.X;
                            r.Y = h.Y;
                            r.BandWidth = h.BandWidth;
                            r.Grey = h.Grey;
                            r.HasGrey = h.HasGrey;
                            lastMarker = h;
                            bandY0 = Math.Max(0, (int)Math.Floor(h.Y - 8.0 * h.Unit));
                            bandY1 = Math.Min(targetH, (int)Math.Ceiling(h.Bottom + 4.0 * h.Unit));
                        }
                        frames.Add(r);
                        return r;
                    };

                    if (runPaging)
                    {
                        // Determine which wheel direction increases slice index.
                        FrameRecord beforeProbe = captureNow();
                        int startIdx = beforeProbe.HasIndex ? beforeProbe.Index : lastMarker.Index;
                        int probeDir = 1;
                        SendMouseWheel(probeDir);
                        Thread.Sleep(300);
                        FrameRecord afterProbe = captureNow();
                        int delta = (afterProbe.HasIndex ? afterProbe.Index : startIdx) - startIdx;
                        if (delta == 0)
                        {
                            probeDir = -1;
                            SendMouseWheel(probeDir);
                            Thread.Sleep(300);
                            afterProbe = captureNow();
                            delta = (afterProbe.HasIndex ? afterProbe.Index : startIdx) - startIdx;
                        }
                        int dirForIncrease = delta == 0 ? 1 : (delta > 0 ? probeDir : -probeDir);

                        // Calibrate slices per notch with 5 slow notches.
                        int calDir = (lastMarker.Index < totalSlices / 2) ? dirForIncrease : -dirForIncrease;
                        for (int ci = 0; ci < 5; ci++)
                        {
                            captureNow();
                            marks["bench:calibrate:" + ci] = clock.Elapsed.TotalMilliseconds;
                            SendMouseWheel(calDir);
                            double until = clock.Elapsed.TotalMilliseconds + 260;
                            while (clock.Elapsed.TotalMilliseconds < until)
                            {
                                captureNow();
                                Thread.Sleep(15);
                            }
                        }
                        marks["bench:calibrate:end"] = clock.Elapsed.TotalMilliseconds;
                        captureNow();

                        // Estimate local perNotch to ensure headroom before each burst.
                        int endCalIdx = lastMarker.Index;
                        int calMoved = Math.Abs(endCalIdx - (afterProbe.HasIndex ? afterProbe.Index : startIdx));
                        calibratedPerNotch = Math.Max(1, (int)Math.Round(calMoved / 5.0));

                        string[] rateTokens = (ratesCsv ?? "30,60,120").Split(',');
                        for (int rIdx = 0; rIdx < rateTokens.Length; rIdx++)
                        {
                            int rate;
                            if (!int.TryParse(rateTokens[rIdx].Trim(), out rate) || rate <= 0) continue;
                            int count = rate <= 30 ? 45 : (rate <= 60 ? 90 : 120);
                            int curIdx = lastMarker.Index;
                            int need = count * calibratedPerNotch + 10;
                            int burstDir;
                            if (totalSlices - 1 - curIdx >= need) burstDir = dirForIncrease;
                            else if (curIdx >= need) burstDir = -dirForIncrease;
                            else
                            {
                                // Reposition toward the far end so the burst has room without hitting a stack edge.
                                int targetEdge = curIdx < totalSlices / 2 ? 2 : totalSlices - 3;
                                int moveDir = targetEdge > curIdx ? dirForIncrease : -dirForIncrease;
                                int stepsToEdge = Math.Abs(targetEdge - curIdx) / Math.Max(1, calibratedPerNotch);
                                for (int k = 0; k < stepsToEdge; k++)
                                {
                                    SendMouseWheel(moveDir);
                                    Thread.Sleep(8);
                                }
                                Thread.Sleep(450);
                                captureNow();
                                burstDir = lastMarker.Index < totalSlices / 2 ? dirForIncrease : -dirForIncrease;
                            }

                            captureNow();
                            Thread.Sleep(50);
                            captureNow();
                            string tag = "page" + rate;
                            double burstStart = clock.Elapsed.TotalMilliseconds;
                            marks["bench:" + tag + ":start"] = burstStart;

                            double burstEnd = burstStart;
                            using (ManualResetEvent doneSending = new ManualResetEvent(false))
                            {
                                Thread sender = new Thread(delegate()
                                {
                                    try
                                    {
                                        for (int i = 0; i < count; i++)
                                        {
                                            double due = burstStart + (i * 1000.0) / rate;
                                            while (clock.Elapsed.TotalMilliseconds < due)
                                            {
                                                double rem = due - clock.Elapsed.TotalMilliseconds;
                                                if (rem > 2.0) Thread.Sleep(1);
                                                else Thread.SpinWait(50);
                                            }
                                            SendMouseWheel(burstDir);
                                        }
                                    }
                                    finally
                                    {
                                        burstEnd = clock.Elapsed.TotalMilliseconds;
                                        doneSending.Set();
                                    }
                                });
                                sender.Priority = ThreadPriority.AboveNormal;
                                sender.Start();
                                try
                                {
                                    double capStart = clock.Elapsed.TotalMilliseconds;
                                    while (!doneSending.WaitOne(0))
                                    {
                                        captureNow();
                                        activeCaptures++;
                                        Thread.Sleep(1);
                                    }
                                    activeCaptureMs += clock.Elapsed.TotalMilliseconds - capStart;
                                }
                                finally
                                {
                                    sender.Join();
                                }
                            }
                            marks["bench:" + tag + ":end"] = burstEnd;

                            double settleUntil = burstEnd + 1500.0;
                            while (clock.Elapsed.TotalMilliseconds < settleUntil)
                            {
                                captureNow();
                                Thread.Sleep(4);
                            }
                            marks["bench:" + tag + ":settled"] = clock.Elapsed.TotalMilliseconds;
                        }
                    }

                    if (runWl)
                    {
                        int x0 = Math.Max(20, Math.Min(targetW - 150, mx - 60));
                        int y0 = Math.Max(20, Math.Min(targetH - 90, lastMarker.Bottom + Math.Max(12, (int)Math.Round(2.0 * lastMarker.Unit))));
                        SendMouseMove(x0, y0, screenW, screenH);
                        Thread.Sleep(100);
                        captureNow();
                        double wlStart = clock.Elapsed.TotalMilliseconds;
                        marks["bench:wl:start"] = wlStart;

                        int steps = 60;
                        double wlEnd = wlStart;
                        int buttonReleased = 0;
                        SendMouseButton(true);
                        try
                        {
                            using (ManualResetEvent doneDrag = new ManualResetEvent(false))
                            {
                                Thread dragger = new Thread(delegate()
                                {
                                    try
                                    {
                                        for (int i = 1; i <= steps; i++)
                                        {
                                            double due = wlStart + (i * 1000.0) / 60.0;
                                            while (clock.Elapsed.TotalMilliseconds < due)
                                            {
                                                double rem = due - clock.Elapsed.TotalMilliseconds;
                                                if (rem > 2.0) Thread.Sleep(1);
                                                else Thread.SpinWait(50);
                                            }
                                            SendMouseMove(x0 + i * 2, y0 + i, screenW, screenH);
                                        }
                                    }
                                    finally
                                    {
                                        if (Interlocked.Exchange(ref buttonReleased, 1) == 0)
                                        {
                                            SendMouseButton(false);
                                        }
                                        wlEnd = clock.Elapsed.TotalMilliseconds;
                                        doneDrag.Set();
                                    }
                                });
                                dragger.Priority = ThreadPriority.AboveNormal;
                                dragger.Start();
                                try
                                {
                                    double capStart = clock.Elapsed.TotalMilliseconds;
                                    while (!doneDrag.WaitOne(0))
                                    {
                                        captureNow();
                                        activeCaptures++;
                                        Thread.Sleep(1);
                                    }
                                    activeCaptureMs += clock.Elapsed.TotalMilliseconds - capStart;
                                }
                                finally
                                {
                                    dragger.Join();
                                }
                            }
                        }
                        finally
                        {
                            if (Interlocked.Exchange(ref buttonReleased, 1) == 0)
                            {
                                SendMouseButton(false);
                            }
                        }
                        marks["bench:wl:end"] = wlEnd;

                        double wlSettleUntil = wlEnd + 1000.0;
                        while (clock.Elapsed.TotalMilliseconds < wlSettleUntil)
                        {
                            captureNow();
                            Thread.Sleep(4);
                        }
                        marks["bench:wl:settled"] = clock.Elapsed.TotalMilliseconds;

                        CaptureStrip(memDc, screenDc, dibBits, pixels, targetW, 0, targetH);
                        SavePng(wlShotPath, pixels, targetW, targetH);
                    }
                }

                StringBuilder json = new StringBuilder(65536);
                json.Append('{');
                json.Append("\"error\":").Append(JsonEscape(errorMessage)).Append(',');
                json.Append("\"screen\":[").Append(screenW).Append(',').Append(screenH).Append("],");
                json.Append("\"window\":{\"width\":").Append(targetW).Append(",\"height\":").Append(targetH).Append(",\"title\":").Append(JsonEscape(windowTitle)).Append("},");
                json.Append("\"firstImageMs\":").Append(foundFirst ? Fmt(firstImageMs) : "null").Append(',');
                json.Append("\"doneMs\":").Append(doneMs >= 0 ? Fmt(doneMs) : "null").Append(',');
                json.Append("\"cpuSeconds\":").Append(Fmt(cpuSeconds)).Append(',');
                json.Append("\"peakMB\":").Append((long)Math.Round(peakPrivateBytes / (1024.0 * 1024.0))).Append(',');
                json.Append("\"loadedMB\":").Append((long)Math.Round(loadedPrivateBytes / (1024.0 * 1024.0))).Append(',');
                json.Append("\"peakWorkingSetMB\":").Append((long)Math.Round(peakWorkingSetBytes / (1024.0 * 1024.0))).Append(',');
                json.Append("\"loadedWorkingSetMB\":").Append((long)Math.Round(loadedWorkingSetBytes / (1024.0 * 1024.0))).Append(',');
                json.Append("\"captureHz\":").Append(activeCaptureMs > 0 ? Fmt(activeCaptures * 1000.0 / activeCaptureMs) : "null").Append(',');
                json.Append("\"marks\":{");
                bool firstMark = true;
                foreach (KeyValuePair<string, double> kv in marks)
                {
                    if (!firstMark) json.Append(',');
                    firstMark = false;
                    json.Append(JsonEscape(kv.Key)).Append(':').Append(Fmt(kv.Value));
                }
                json.Append("},\"frames\":[");
                for (int i = 0; i < frames.Count; i++)
                {
                    if (i > 0) json.Append(',');
                    FrameRecord f = frames[i];
                    json.Append("{\"ts\":").Append(Fmt(f.Ts))
                        .Append(",\"width\":").Append(f.Width)
                        .Append(",\"height\":").Append(f.Height)
                        .Append(",\"index\":").Append(f.HasIndex ? f.Index.ToString(CultureInfo.InvariantCulture) : "null")
                        .Append(",\"unit\":").Append(Fmt(f.Unit))
                        .Append(",\"x\":").Append(Fmt(f.X))
                        .Append(",\"y\":").Append(f.Y)
                        .Append(",\"bandWidth\":").Append(Fmt(f.BandWidth))
                        .Append(",\"grey\":").Append(f.HasGrey ? Fmt(f.Grey) : "null")
                        .Append('}');
                }
                json.Append("]}");
                return json.ToString();
            }
            finally
            {
                TerminateJobObject(hJob, 0);
                for (int w = 0; w < 40; w++)
                {
                    if (GetJobPids(hJob).Count == 0) break;
                    Thread.Sleep(50);
                }
                if (procInfo.hThread != IntPtr.Zero) CloseHandle(procInfo.hThread);
                if (procInfo.hProcess != IntPtr.Zero) CloseHandle(procInfo.hProcess);
                CloseHandle(hJob);
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
                if (memDc != IntPtr.Zero && oldObj != IntPtr.Zero) SelectObject(memDc, oldObj);
                if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
                timeEndPeriod(1);
            }
        }
    }
}
