// Anemone Echo · 桌面壁纸 helper
// ------------------------------
// 把宿主窗口挂进 Windows 的桌面壁纸层（WorkerW），并可选地把鼠标事件原样报回宿主。
//
// 用法：AnemoneWallpaperHelper.exe attach --hwnd <十进制句柄> [--forward-mouse] [--zguard]
// 事件（stdout，每行一条 JSON）：
//   {"event":"attached","mode":"classic|raised","parent":"WorkerW"}
//   {"event":"heartbeat"}
//   {"event":"mousemove","x":..,"y":..}  / mousedown / mouseup / mousewheel（物理像素）
//   {"event":"explorer-restarted"} / {"event":"reasserted"} / {"event":"detached"}
//   {"event":"error","message":".."}
// 命令（stdin）：detach / quit
//
// 参考桌面壁纸的通行做法：先让 Progman 生成 WorkerW，再把窗口挂到不含 SHELLDLL_DefView
// 的那个 WorkerW（Win10 / 早期 Win11），或直接挂到 Progman（Win11 24H2+ 没有 WorkerW 兄弟）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class AnemoneWallpaperHelper
{
    private const int GWL_STYLE = -16;
    private const int GWL_EXSTYLE = -20;
    private const int WS_CHILD = 0x40000000;
    private const int WS_POPUP = unchecked((int)0x80000000);
    private const int WS_CAPTION = 0x00C00000;
    private const int WS_THICKFRAME = 0x00040000;
    private const int WS_SYSMENU = 0x00080000;
    private const int WS_MINIMIZEBOX = 0x00020000;
    private const int WS_MAXIMIZEBOX = 0x00010000;
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_FRAMECHANGED = 0x0020;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOSIZE = 0x0001;
    private const int WM_MOUSEACTIVATE = 0x0021;
    private const int MA_NOACTIVATE = 3;
    private const int WH_MOUSE_LL = 14;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const int WM_RBUTTONUP = 0x0205;
    private const int WM_MOUSEWHEEL = 0x020A;
    private const int WM_MOUSEMOVE = 0x0200;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    private const uint GW_HWNDPREV = 3;

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern IntPtr GetShellWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool InvalidateRect(IntPtr hWnd, IntPtr lpRect, bool bErase);

    [DllImport("user32.dll")]
    private static extern bool UpdateWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetCurrentThreadId();

    // 屏幕是 125%/150% 缩放时，非 DPI 感知的进程拿到的坐标会被系统虚拟化（1920 → 1536），
    // 主进程按物理像素换算就会整体缩水，鼠标落点/点击位置全错。开局就声明 per-monitor v2。
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetModuleHandle(string lpModuleName);

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

    private static IntPtr _window;
    private static IntPtr _target;
    private static uint _hostPid;
    private static string _mode = "classic";
    private static bool _forwardMouse;
    private static bool _zguard;
    private static IntPtr _hook = IntPtr.Zero;
    private static LowLevelMouseProc _hookProc;
    private static readonly object _writeLock = new object();
    private static DateTime _lastMove = DateTime.MinValue;

    private static void Emit(string json)
    {
        lock (_writeLock)
        {
            Console.Out.Write(json + "\n");
            Console.Out.Flush();
        }
    }

    private static void Emit(string name, string extraJson)
    {
        Emit("{\"event\":\"" + name + "\"" + (string.IsNullOrEmpty(extraJson) ? "" : "," + extraJson) + "}");
    }

    private static void Fail(string message)
    {
        Emit("error", "\"message\":\"" + Escape(message) + "\"");
    }

    private static string Escape(string value)
    {
        if (value == null) return "";
        return value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ");
    }

    private static string ClassOf(IntPtr handle)
    {
        var buffer = new StringBuilder(256);
        GetClassName(handle, buffer, buffer.Capacity);
        return buffer.ToString();
    }

    /// <summary>把窗口挂到桌面壁纸层，返回所用父窗口的类名。</summary>
    private static bool TryAttach(out string parentClass)
    {
        parentClass = "";
        var progman = FindWindow("Progman", null);
        if (progman == IntPtr.Zero)
        {
            Fail("找不到 Progman");
            return false;
        }
        // 0x052C 让 explorer 在 Progman 之下建一个 WorkerW 专门放壁纸。
        IntPtr unused;
        SendMessageTimeout(progman, 0x052C, new IntPtr(0), new IntPtr(0x1), 0, 1000, out unused);

        var candidates = new List<IntPtr>();
        EnumWindows((handle, _) =>
        {
            if (ClassOf(handle) == "WorkerW") candidates.Add(handle);
            return true;
        }, IntPtr.Zero);

        IntPtr iconWorker = IntPtr.Zero;
        foreach (var candidate in candidates)
        {
            if (FindWindowEx(candidate, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero)
            {
                iconWorker = candidate;
                break;
            }
        }

        IntPtr target = IntPtr.Zero;
        if (iconWorker != IntPtr.Zero)
        {
            // 壁纸层是图标 WorkerW 的下一个兄弟（经典架构）。
            target = FindWindowEx(IntPtr.Zero, iconWorker, "WorkerW", null);
            _mode = "classic";
        }
        if (target == IntPtr.Zero)
        {
            // Win11 24H2+：SHELLDLL_DefView 直接挂在 Progman 下，没有 WorkerW 兄弟。
            var defView = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            target = defView != IntPtr.Zero ? progman : IntPtr.Zero;
            _mode = "raised";
        }
        if (target == IntPtr.Zero)
        {
            // 兜底：把第一个没有 DefView 的 WorkerW 当作壁纸层。
            foreach (var candidate in candidates)
            {
                if (candidate != iconWorker)
                {
                    target = candidate;
                    _mode = "classic";
                    break;
                }
            }
        }
        if (target == IntPtr.Zero)
        {
            Fail("找不到壁纸层（WorkerW / Progman 都没有）");
            return false;
        }

        _target = target;
        parentClass = ClassOf(target);

        var style = GetWindowLong(_window, GWL_STYLE);
        style &= ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX);
        style |= WS_CHILD;
        SetWindowLong(_window, GWL_STYLE, style);
        SetWindowLong(_window, GWL_EXSTYLE, GetWindowLong(_window, GWL_EXSTYLE) | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW);

        SetParent(_window, target);
        if (GetParent(_window) != target)
        {
            Fail("SetParent 失败，错误 " + Marshal.GetLastWin32Error());
            return false;
        }
        // 挂成 Progman 的子窗口时会排在最上面（盖住桌面图标），要显式插到图标视图下面。
        if (_mode == "raised")
        {
            var defView = FindWindowEx(target, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (defView != IntPtr.Zero)
            {
                SetWindowPos(_window, defView, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }
        ResizeToParent();
        Emit("attached", "\"mode\":\"" + _mode + "\",\"parent\":\"" + Escape(parentClass) + "\"");
        return true;
    }

    /// <summary>--probe：把壁纸层的实际情况打一遍，供主进程/排查用。</summary>
    private static void Probe(IntPtr window)
    {
        var progman = FindWindow("Progman", null);
        Emit("probe", "\"progman\":" + (progman == IntPtr.Zero ? "null" : "\"" + progman.ToInt64() + "\""));
        var defView = progman == IntPtr.Zero ? IntPtr.Zero : FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (defView != IntPtr.Zero)
        {
            Emit("probe", "\"defView\":\"" + defView.ToInt64() + "\"");
        }
        if (window != IntPtr.Zero)
        {
            var parent = GetParent(window);
            RECT rect;
            GetWindowRect(window, out rect);
            Emit("probe", "\"window\":\"" + window.ToInt64() + "\",\"parent\":\""
                + (parent == IntPtr.Zero ? "" : ClassOf(parent)) + "\",\"rect\":["
                + rect.Left + "," + rect.Top + "," + rect.Right + "," + rect.Bottom + "]");
        }

        // 直接列出 Progman 的子窗口 z 序（最上面在前），排查时一眼就能看出谁盖住谁。
        if (progman != IntPtr.Zero)
        {
            var child = GetWindow(progman, 5); // GW_CHILD
            var index = 0;
            while (child != IntPtr.Zero && index < 32)
            {
                RECT rect;
                GetWindowRect(child, out rect);
                Emit("probe", "\"child\":" + index
                    + ",\"class\":\"" + Escape(ClassOf(child)) + "\""
                    + ",\"hwnd\":\"" + child.ToInt64() + "\""
                    + ",\"rect\":[" + rect.Left + "," + rect.Top + "," + rect.Right + "," + rect.Bottom + "]"
                    + ",\"isDefView\":" + (child == defView ? "true" : "false")
                    + ",\"isWindow\":" + (child == window ? "true" : "false"));
                child = GetWindow(child, 2); // GW_HWNDNEXT
                index++;
            }
        }
    }

    private static int _lastWidth = -1;
    private static int _lastHeight = -1;

    private static void ResizeToParent()
    {
        RECT rect;
        if (!GetClientRect(_target, out rect)) return;
        var width = Math.Max(1, rect.Right - rect.Left);
        var height = Math.Max(1, rect.Bottom - rect.Top);
        // 看门狗每 5 秒都会调这里：尺寸没变就别重设窗口 + 强制重绘
        // （InvalidateRect/UpdateWindow 会让整个 1920x1080 重画一遍，还会闪）。
        if (width == _lastWidth && height == _lastHeight) return;
        _lastWidth = width;
        _lastHeight = height;
        SetWindowPos(_window, IntPtr.Zero, 0, 0, width, height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
        InvalidateRect(_window, IntPtr.Zero, true);
        UpdateWindow(_window);
    }

    /// <summary>
    /// 我们的窗口现在还在桌面图标视图下面吗？
    /// z 序里从自己往上找，遇到 DefView 就说明在它下面（正确）。
    /// explorer 重排 z 序后，壁纸窗口可能浮到图标层上面，把桌面图标整片盖住。
    /// </summary>
    private static bool IsBelowDefView(IntPtr defView)
    {
        var current = GetWindow(_window, GW_HWNDPREV);
        var guard = 0;
        while (current != IntPtr.Zero && guard < 64)
        {
            if (current == defView) return true;
            current = GetWindow(current, GW_HWNDPREV);
            guard += 1;
        }
        return false;
    }

    /// <summary>把窗口重新插回图标视图下面（幂等，已经在下面就不动）。</summary>
    private static void KeepBelowDefView()
    {
        if (_mode != "raised" || _target == IntPtr.Zero || _window == IntPtr.Zero) return;
        var defView = FindWindowEx(_target, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (defView == IntPtr.Zero) return;
        if (IsBelowDefView(defView)) return;
        SetWindowPos(_window, defView, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        Emit("z-order-restored");
    }

    private static void Detach()
    {
        if (_window == IntPtr.Zero) return;
        var style = GetWindowLong(_window, GWL_STYLE);
        style &= ~WS_CHILD;
        style |= WS_POPUP;
        SetWindowLong(_window, GWL_STYLE, style);
        SetParent(_window, IntPtr.Zero);
        SetWindowPos(_window, IntPtr.Zero, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED);
        Emit("detached");
    }

    /// <summary>expolorer 重启 / z-order 被抢之后重新贴回壁纸层。</summary>
    private static void EnsureAttached()
    {
        if (_target == IntPtr.Zero || _window == IntPtr.Zero) return;
        if (!IsWindow(_window))
        {
            Fail("window-destroyed");
            Environment.Exit(3);
            return;
        }
        if (!IsWindow(_target) || GetParent(_window) != _target)
        {
            var progman = FindWindow("Progman", null);
            if (progman == IntPtr.Zero || !IsWindow(progman))
            {
                Emit("explorer-restarted");
                Thread.Sleep(1500);
                return;
            }
            string parentClass;
            if (TryAttach(out parentClass))
            {
                Emit("reasserted");
            }
            return;
        }
        // 父窗口没变，但 z 序可能被 explorer 重排过：壁纸浮到图标层上面就会盖住桌面图标。
        KeepBelowDefView();
        ResizeToParent();
    }

    /// <summary>
    /// 光标下面是桌面吗？壁纸窗口挂得很低（图标层之下），WindowFromPoint 平时拿到的是 explorer 的
    /// 桌面图标窗口；一旦有别的应用盖在上面，拿到的就是那个应用的窗口——这时候不该转发。
    ///
    /// 注意：不能简单按"进程号是不是宿主"来判断。右上角的置顶面板也是宿主的窗口，
    /// 但它盖在桌面之上、属于用户正在操作的 UI——点它的时候绝不能再把点击转发给壁纸窗口，
    /// 否则那一下会落在舞台上，变成"点她的台词"。
    /// </summary>
    private static bool IsDesktopUnderCursor(POINT point)
    {
        var target = WindowFromPoint(point);
        if (target == IntPtr.Zero) return false;
        uint pid;
        GetWindowThreadProcessId(target, out pid);
        if (pid == (uint)Process.GetCurrentProcess().Id) return true;
        // 只认 attach 的那个壁纸窗口本身（及其子窗口），其它宿主窗口一律不转发。
        if (_window != IntPtr.Zero && IsWindowOrChildOf(target, _window)) return true;
        // 关键：必须是桌面表面本身，而不是"explorer 的任意窗口"。
        // 资源管理器文件夹窗口、任务栏都属于 explorer，但它们盖在桌面上，
        // 点它们属于那个窗口，不该点亮桌面上的人物。
        if (IsDesktopSurface(target)) return true;
        if (Environment.GetEnvironmentVariable("ANEMONE_WALLPAPER_TRACE") == "1")
        {
            Console.Error.WriteLine("drop pt=" + point.X + "," + point.Y + " pid=" + pid + " class=" + ClassOf(target));
        }
        return false;
    }

    /// <summary>
    /// 这个窗口是不是"桌面表面"？
    ///
    /// 不能用「进程是 explorer」判断：资源管理器文件夹窗口、任务栏、开始菜单都属于 explorer。
    /// 也不能按类名匹配 SHELLDLL_DefView —— 实测资源管理器窗口内部的父链里也有这个类：
    ///   DirectUIHWND → SHELLDLL_DefView → CtrlNotifySink → … → CabinetWClass
    /// 按类名匹配会把"点文件夹窗口"误判成"点桌面"。
    ///
    /// 唯一可靠的判据：沿父链向上，能不能走到 Progman。
    /// 桌面图标层（SysListView32 / DirectUIHWND）挂在 Progman → SHELLDLL_DefView 下；
    /// 资源管理器窗口是顶层窗口（父为 0），永远走不到 Progman。
    /// </summary>
    private static bool IsDesktopSurface(IntPtr h)
    {
        if (h == IntPtr.Zero) return false;
        // 我们 attach 的宿主容器本身（Progman 或壁纸层 WorkerW）也算桌面表面。
        if (_target != IntPtr.Zero && h == _target) return true;
        var progman = FindWindow("Progman", null);
        if (progman == IntPtr.Zero) return false;
        var current = h;
        var guard = 0;
        while (current != IntPtr.Zero && guard < 32)
        {
            if (current == progman) return true;
            current = GetParent(current);
            guard += 1;
        }
        return false;
    }

    /// <summary>沿父链向上找，判断 h 是不是 ancestor 本身或其子孙窗口。</summary>
    /** 这个进程是不是 Windows 外壳（explorer）——桌面图标层就属于它。 */
    private static bool IsShellProcess(uint pid)
    {
        var shell = GetShellWindow();
        if (shell == IntPtr.Zero) return false;
        uint shellPid;
        GetWindowThreadProcessId(shell, out shellPid);
        return pid == shellPid;
    }

    private static bool IsWindowOrChildOf(IntPtr h, IntPtr ancestor)
    {
        var current = h;
        var guard = 0;
        while (current != IntPtr.Zero && guard < 64)
        {
            if (current == ancestor) return true;
            current = GetParent(current);
            guard += 1;
        }
        return false;
    }

    /// <summary>
    /// 壁纸窗口现在还能不能被看见：在窗口范围内取几个采样点，看 WindowFromPoint
    /// 命中的是不是自己（或自己的子窗口）。被别的窗口整片盖住时返回 false，
    /// 宿主可以据此把渲染降到最低，用户反正看不到。
    /// </summary>
    private static bool IsWindowVisibleAtSamples()
    {
        if (_window == IntPtr.Zero || !IsWindow(_window)) return false;
        RECT rect;
        if (!GetWindowRect(_window, out rect)) return false;
        var width = rect.Right - rect.Left;
        var height = rect.Bottom - rect.Top;
        if (width <= 0 || height <= 0) return false;
        // 只在中间那块取样：边缘常被任务栏/面板压着，不代表整窗不可见。
        var fractions = new[] { 0.35, 0.5, 0.65 };
        foreach (var fy in fractions)
        {
            foreach (var fx in fractions)
            {
                var point = new POINT
                {
                    X = rect.Left + (int)(width * fx),
                    Y = rect.Top + (int)(height * fy),
                };
                var hit = WindowFromPoint(point);
                if (hit == IntPtr.Zero) continue;
                if (hit == _window || IsWindowOrChildOf(hit, _window)) return true;
                // 壁纸窗口本来就挂在桌面图标层下面：平时 WindowFromPoint 拿到的是
                // explorer 的 SysListView32（图标层），它是透明的，壁纸照样看得见。
                // 只认"命中自己"会把这种情况误判成被遮挡，导致一直低帧。
                uint hitPid;
                GetWindowThreadProcessId(hit, out hitPid);
                if (hitPid != 0 && IsShellProcess(hitPid)) return true;
            }
        }
        return false;
    }

    private static IntPtr MouseHook(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && _forwardMouse)
        {
            try
            {
                var message = wParam.ToInt32();
                var info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                // 只有「光标真的在桌面上」才转发：别的窗口（浏览器、播放器、全屏应用）盖住桌面时，
                // 点击属于那个窗口，绝不能顺手点亮桌面上的人物。
                if (!IsDesktopUnderCursor(info.pt))
                {
                    return CallNextHookEx(_hook, nCode, wParam, lParam);
                }
                if (message == WM_MOUSEMOVE)
                {
                    // 高频事件限流到 ~60fps，够用又不会把管道塞爆。
                    if ((DateTime.UtcNow - _lastMove).TotalMilliseconds < 15) return CallNextHookEx(_hook, nCode, wParam, lParam);
                    _lastMove = DateTime.UtcNow;
                    Emit("{\"event\":\"mousemove\",\"x\":" + info.pt.X + ",\"y\":" + info.pt.Y + "}");
                }
                else if (message == WM_LBUTTONDOWN || message == WM_LBUTTONUP || message == WM_RBUTTONDOWN || message == WM_RBUTTONUP)
                {
                    var name = message == WM_LBUTTONDOWN ? "mousedown"
                        : message == WM_LBUTTONUP ? "mouseup"
                        : message == WM_RBUTTONDOWN ? "mousedown" : "mouseup";
                    var button = (message == WM_RBUTTONDOWN || message == WM_RBUTTONUP) ? "right" : "left";
                    Emit("{\"event\":\"" + name + "\",\"button\":\"" + button + "\",\"x\":" + info.pt.X + ",\"y\":" + info.pt.Y + "}");
                }
                else if (message == WM_MOUSEWHEEL)
                {
                    var delta = (short)((info.mouseData >> 16) & 0xffff);
                    Emit("{\"event\":\"mousewheel\",\"delta\":" + delta + ",\"x\":" + info.pt.X + ",\"y\":" + info.pt.Y + "}");
                }
            }
            catch
            {
                // 钩子回调里不能抛异常。
            }
        }
        return CallNextHookEx(_hook, nCode, wParam, lParam);
    }

    private static long ParseHwnd(string value)
    {
        long parsed;
        if (long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed)) return parsed;
        // 也接受 0x 前缀
        if (value.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
            && long.TryParse(value.Substring(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out parsed)) return parsed;
        return 0;
    }

    private static int Main(string[] args)
    {
        // 必须在任何窗口/坐标调用之前：让 helper 与主进程用同一套物理像素。
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } // PER_MONITOR_AWARE_V2
        catch { try { SetProcessDPIAware(); } catch { /* 老系统就这样 */ } }
        Console.OutputEncoding = Encoding.UTF8;
        if (args.Length > 0 && args[0] == "probe")
        {
            long probeHwnd = 0;
            for (var index = 1; index < args.Length; index++)
            {
                if (args[index] == "--hwnd" && index + 1 < args.Length) probeHwnd = ParseHwnd(args[++index]);
            }
            Probe(probeHwnd == 0 ? IntPtr.Zero : new IntPtr(probeHwnd));
            return 0;
        }
        if (args.Length > 0 && args[0] == "hit")
        {
            var point = new POINT();
            if (args.Length > 2 && args[1] == "--x") point.X = int.Parse(args[2]);
            else if (!GetCursorPos(out point)) { Emit("hit", "\"error\":\"no cursor\""); return 1; }
            if (args.Length > 3 && args[3] == "--y") point.Y = int.Parse(args[4]);
            var target = WindowFromPoint(point);
            uint pid;
            GetWindowThreadProcessId(target, out pid);
            var name = "";
            try { name = Process.GetProcessById((int)pid).ProcessName; } catch { name = "?"; }
            Emit("hit", "\"x\":" + point.X + ",\"y\":" + point.Y
                + ",\"hwnd\":\"" + target.ToInt64() + "\""
                + ",\"pid\":" + pid
                + ",\"process\":\"" + Escape(name) + "\""
                + ",\"class\":\"" + Escape(ClassOf(target)) + "\""
                + ",\"forward\":" + (IsDesktopUnderCursor(point) ? "true" : "false"));
            return 0;
        }
        if (args.Length > 0 && args[0] == "find")
        {
            var wanted = args.Length > 2 && args[1] == "--title" ? args[2] : "";
            var found = 0;
            EnumWindows((handle, _) =>
            {
                var title = new StringBuilder(512);
                GetWindowText(handle, title, title.Capacity);
                var text = title.ToString();
                if (text.Length == 0) return true;
                if (wanted.Length > 0 && text.IndexOf(wanted, StringComparison.OrdinalIgnoreCase) < 0) return true;
                RECT rect;
                GetWindowRect(handle, out rect);
                Emit("found", "\"hwnd\":\"" + handle.ToInt64() + "\",\"class\":\"" + Escape(ClassOf(handle))
                    + "\",\"title\":\"" + Escape(text) + "\",\"rect\":[" + rect.Left + "," + rect.Top + "," + rect.Right + "," + rect.Bottom + "]");
                found++;
                return true;
            }, IntPtr.Zero);
            Emit("find-done", "\"count\":" + found);
            return 0;
        }
        if (args.Length == 0 || args[0] != "attach")
        {
            Console.Error.WriteLine("usage: AnemoneWallpaperHelper.exe attach --hwnd <handle> [--forward-mouse] [--zguard]");
            return 2;
        }
        long hwnd = 0;
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--hwnd":
                    if (index + 1 < args.Length) hwnd = ParseHwnd(args[++index]);
                    break;
                case "--forward-mouse":
                    _forwardMouse = true;
                    break;
                case "--zguard":
                    _zguard = true;
                    break;
            }
        }
        if (hwnd == 0)
        {
            Fail("缺少 --hwnd");
            return 2;
        }
        _window = new IntPtr(hwnd);
        if (!IsWindow(_window))
        {
            Fail("窗口句柄无效");
            return 2;
        }
        GetWindowThreadProcessId(_window, out _hostPid);

        string parentClass;
        if (!TryAttach(out parentClass)) return 1;

        // stdin 命令线程
        var reader = new Thread(() =>
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    var command = line.Trim().ToLowerInvariant();
                    if (command == "detach" || command == "quit")
                    {
                        Detach();
                        Environment.Exit(0);
                    }
                    if (command == "cover")
                    {
                        Emit("cover", "\"visible\":" + (IsWindowVisibleAtSamples() ? "true" : "false"));
                        continue;
                    }
                    if (command == "hit")
                    {
                        // 宿主问「光标现在是不是在桌面上」：右上角面板只在桌面可见时才浮出来。
                        POINT point;
                        if (!GetCursorPos(out point)) continue;
                        var target = WindowFromPoint(point);
                        uint pid;
                        GetWindowThreadProcessId(target, out pid);
                        var name = "";
                        try { name = Process.GetProcessById((int)pid).ProcessName; } catch { name = "?"; }
                        Emit("hit", "\"x\":" + point.X + ",\"y\":" + point.Y
                            + ",\"pid\":" + pid
                            + ",\"process\":\"" + Escape(name) + "\""
                            + ",\"class\":\"" + Escape(ClassOf(target)) + "\""
                            + ",\"desktop\":" + (IsDesktopUnderCursor(point) ? "true" : "false"));
                    }
                }
            }
            catch
            {
                // 管道断了就停读，壁纸本身继续挂着（宿主可能只是重启了 IPC）。
            }
            Emit("stdin-closed");
        }) { IsBackground = true };
        reader.Start();

        // 心跳 + zguard 看门狗
        var watchdog = new Thread(() =>
        {
            while (true)
            {
                Thread.Sleep(5000);
                Emit("heartbeat");
                if (_zguard)
                {
                    try { EnsureAttached(); }
                    catch (Exception error) { Fail(error.Message); }
                }
            }
        }) { IsBackground = true };
        watchdog.Start();

        if (_forwardMouse)
        {
            _hookProc = MouseHook;
            _hook = SetWindowsHookEx(WH_MOUSE_LL, _hookProc, GetModuleHandle(null), 0);
            Console.Error.WriteLine("hook-installed=" + (_hook != IntPtr.Zero) + " err=" + Marshal.GetLastWin32Error());
            if (_hook == IntPtr.Zero) Fail("鼠标钩子安装失败，交互将不可用");
        }

        // 低级鼠标钩子靠消息循环驱动。
        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0))
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        return 0;
    }
}