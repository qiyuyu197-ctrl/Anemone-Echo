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
    private const uint GA_ROOT = 2;
    private const uint MONITOR_DEFAULTTONEAREST = 2;
    private const uint ABM_GETSTATE = 4;
    private const int ABS_AUTOHIDE = 0x1;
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
    private struct MONITORINFO
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct APPBARDATA
    {
        public uint cbSize;
        public IntPtr hWnd;
        public uint uCallbackMessage;
        public uint uEdge;
        public RECT rc;
        public IntPtr lParam;
    }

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

    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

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
    private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out int state);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

    [DllImport("shell32.dll")]
    private static extern IntPtr SHAppBarMessage(uint dwMessage, ref APPBARDATA pData);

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
    private static volatile bool _forwardMouse;
    private static bool _zguard;
    private static IntPtr _hook = IntPtr.Zero;
    private static LowLevelMouseProc _hookProc;
    private static int _pressedMessage;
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
        ApplyPlacement();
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
    private static int _lastX = -1;
    private static int _lastY = -1;

    /// <summary>
    /// 目标矩形（物理像素，虚拟桌面坐标）。多显示器时必须按显示器摆放：
    /// 桌面层（WorkerW）的客户区横跨**所有**屏幕，无脑铺满就会让界面横跨两台显示器，
    /// 画布变成 4456×940 那种尺寸，人物正好落在两块屏的接缝上。
    /// 主进程把要占的那块屏幕的 workArea 传进来，这里只把窗口摆到那个矩形上。
    /// </summary>
    private static RECT _targetRect;
    private static bool _hasTargetRect;

    private static void SetTargetRect(int x, int y, int width, int height)
    {
        _targetRect = new RECT { Left = x, Top = y, Right = x + Math.Max(1, width), Bottom = y + Math.Max(1, height) };
        _hasTargetRect = true;
        _lastWidth = -1;
        _lastHeight = -1;
        _lastX = -1;
        _lastY = -1;
    }

    private static void ApplyPlacement()
    {
        RECT parentClient;
        if (!GetClientRect(_target, out parentClient)) return;
        var parentOrigin = new POINT { X = 0, Y = 0 };
        ClientToScreen(_target, ref parentOrigin);

        int x = 0;
        int y = 0;
        int width = Math.Max(1, parentClient.Right - parentClient.Left);
        int height = Math.Max(1, parentClient.Bottom - parentClient.Top);

        if (_hasTargetRect)
        {
            width = Math.Max(1, _targetRect.Right - _targetRect.Left);
            height = Math.Max(1, _targetRect.Bottom - _targetRect.Top);
            // 子窗口坐标相对父客户区，所以要先减掉父客户区在屏幕上的原点。
            x = _targetRect.Left - parentOrigin.X;
            y = _targetRect.Top - parentOrigin.Y;
        }

        // 看门狗每 5 秒都会调这里：位置尺寸都没变就别重设窗口 + 强制重绘
        // （InvalidateRect/UpdateWindow 会让整块屏幕重画一遍，还会闪）。
        if (x == _lastX && y == _lastY && width == _lastWidth && height == _lastHeight) return;
        _lastX = x;
        _lastY = y;
        _lastWidth = width;
        _lastHeight = height;

        // 窗口身上还挂着非客户区（Electron / DWM 那圈看不见的边框），
        // 直接按目标尺寸设，客户区就小一圈 —— 屏幕边缘会露一条缝。
        // 先按目标矩形放一次，量出非客户区厚度，再把窗口往外撑、往左上挪，
        // 直到**客户区**正好压在目标矩形上。
        SetWindowPos(_window, IntPtr.Zero, x, y, width, height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
        RECT windowRect;
        RECT clientRect;
        if (GetWindowRect(_window, out windowRect) && GetClientRect(_window, out clientRect))
        {
            var extraX = (windowRect.Right - windowRect.Left) - clientRect.Right;
            var extraY = (windowRect.Bottom - windowRect.Top) - clientRect.Bottom;
            var origin = new POINT { X = 0, Y = 0 };
            ClientToScreen(_window, ref origin);
            var insetLeft = origin.X - windowRect.Left;
            var insetTop = origin.Y - windowRect.Top;
            if (extraX > 0 || extraY > 0 || insetLeft != 0 || insetTop != 0)
            {
                SetWindowPos(_window, IntPtr.Zero, x - insetLeft, y - insetTop,
                    width + Math.Max(0, extraX), height + Math.Max(0, extraY),
                    SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
            }
        }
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
        // 从来没挂过就别动样式：对普通顶层窗口 SetParent(0) + WS_POPUP 会把窗口行为弄坏。
        if ((GetWindowLong(_window, GWL_STYLE) & WS_CHILD) == 0)
        {
            Emit("detached");
            return;
        }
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
        ApplyPlacement();
    }

    private static readonly string[] UiClassDenylist =
    {
        // explorer 的 shell UI：任务栏、副屏任务栏、任务栏悬停缩略图、Alt+Tab、
        // 任务视图、文件资源管理器窗口。这些都属于 explorer.exe，不能用进程号判断。
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "TaskListThumbnailWnd",
        "XamlExplorerHostIslandWindow",
        "MultitaskingViewFrame",
        "ForegroundStaging",
        "Windows.UI.Core.CoreWindow",
        "CabinetWClass",
        "ApplicationFrameWindow",
        "TaskSwitcherWnd",
    };

    private static bool IsDeniedUiClass(string className)
    {
        for (var index = 0; index < UiClassDenylist.Length; index++)
        {
            if (UiClassDenylist[index] == className) return true;
        }
        return false;
    }

    /// <summary>根窗口是不是桌面（Progman / 壁纸 WorkerW / 图标层）。</summary>
    private static bool IsDesktopRoot(IntPtr handle)
    {
        if (handle == IntPtr.Zero) return false;
        var root = GetAncestor(handle, GA_ROOT);
        if (root == IntPtr.Zero) return false;
        var className = ClassOf(root);
        if (IsDeniedUiClass(className)) return false;
        if (className == "Progman") return true;
        // 我们 attach 的宿主容器本身（Progman 或壁纸层 WorkerW）也算桌面表面。
        if (_target != IntPtr.Zero && (root == _target || IsWindowOrChildOf(root, _target))) return true;
        if (className != "WorkerW") return false;
        // 壁纸自己的父 WorkerW，或承载 SHELLDLL_DefView 的桌面 WorkerW。
        if (_window != IntPtr.Zero && root == GetParent(_window)) return true;
        if (FindWindowEx(root, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero) return true;
        // 兜底：沿父链能走到 Progman 的就当桌面表面。
        // 桌面图标层（SysListView32 / DirectUIHWND）挂在 Progman → SHELLDLL_DefView 下；
        // 资源管理器窗口是顶层窗口（父为 0），永远走不到 Progman——所以这里不会误判。
        var progman = FindWindow("Progman", null);
        if (progman == IntPtr.Zero) return false;
        var current = root;
        var guard = 0;
        while (current != IntPtr.Zero && guard < 32)
        {
            if (current == progman) return true;
            current = GetParent(current);
            guard += 1;
        }
        return false;
    }

    /// <summary>
    /// 光标下面是桌面吗？壁纸窗口挂得很低（图标层之下），WindowFromPoint 平时拿到的是 explorer 的
    /// 桌面图标窗口；一旦有别的应用盖在上面，拿到的就是那个应用的窗口——这时候不该转发。
    ///
    /// 判断必须落到根窗口类名：任务栏 / 缩略图 / Alt+Tab / 资源管理器窗口都属于 explorer.exe，
    /// 按进程号判断会把它们全部误当成桌面。宿主自己的其它窗口（面板、设置窗、桌宠）同样不能按进程号放行。
    /// </summary>
    private static bool IsDesktopUnderCursor(POINT point)
    {
        var target = WindowFromPoint(point);
        if (target == IntPtr.Zero) return false;
        // 只认 attach 的那个壁纸窗口本身（及其子窗口）。
        if (_window != IntPtr.Zero && IsWindowOrChildOf(target, _window)) return true;
        // 先按 UI 类名排掉，再落到根窗口判定。
        // 注意：不能按「进程是 explorer」判断（任务栏 / 资源管理器 / Alt+Tab 都是 explorer），
        // 也不能按进程是宿主判断（右上角面板、设置窗、桌宠都是宿主的窗口）。
        if (IsDeniedUiClass(ClassOf(target))) return false;
        var desktop = IsDesktopRoot(target);
        if (!desktop && Environment.GetEnvironmentVariable("ANEMONE_WALLPAPER_TRACE") == "1")
        {
            uint pid;
            GetWindowThreadProcessId(target, out pid);
            Console.Error.WriteLine("drop pt=" + point.X + "," + point.Y + " pid=" + pid + " class=" + ClassOf(target));
        }
        return desktop;
    }

    /// <summary>前台窗口是不是桌面/壁纸（用于过滤 move/wheel；mousedown 只看命中）。</summary>
    private static bool IsDesktopForeground()
    {
        var foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return true;
        if (_window != IntPtr.Zero && IsWindowOrChildOf(foreground, _window)) return true;
        return IsDesktopRoot(foreground);
    }

    private static bool CoversMonitor(RECT rect, RECT monitor)
    {
        const int tolerance = 2;
        return rect.Left <= monitor.Left + tolerance
            && rect.Top <= monitor.Top + tolerance
            && rect.Right >= monitor.Right - tolerance
            && rect.Bottom >= monitor.Bottom - tolerance;
    }

    /// <summary>
    /// Describe the foreground window for the presentation guard: a maximized or
    /// monitor-covering window means the wallpaper is not actually being looked at.
    /// </summary>
    private static string ForegroundInfoJson()
    {
        var foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return "\"found\":false,\"covering\":false";
        var root = GetAncestor(foreground, GA_ROOT);
        if (root == IntPtr.Zero) root = foreground;
        var className = ClassOf(root);
        var title = new StringBuilder(512);
        GetWindowText(root, title, title.Capacity);
        uint pid;
        GetWindowThreadProcessId(root, out pid);
        var processName = "";
        try { processName = Process.GetProcessById((int)pid).ProcessName; } catch { processName = ""; }

        RECT rect;
        GetWindowRect(root, out rect);
        var monitorPoint = new POINT { X = (rect.Left + rect.Right) / 2, Y = (rect.Top + rect.Bottom) / 2 };
        var monitor = MonitorFromPoint(monitorPoint, MONITOR_DEFAULTTONEAREST);
        var monitorInfo = new MONITORINFO();
        monitorInfo.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        var hasMonitor = GetMonitorInfo(monitor, ref monitorInfo);

        var minimized = IsIconic(root);
        var maximized = IsZoomed(root);
        var covers = hasMonitor && !minimized && CoversMonitor(rect, monitorInfo.rcMonitor);
        var style = GetWindowLong(root, GWL_STYLE);
        var borderless = covers && (style & WS_CAPTION) == 0;
        var desktop = IsDesktopRoot(root);
        var ownProcess = (_hostPid != 0 && pid == _hostPid)
            || (_window != IntPtr.Zero && IsWindowOrChildOf(root, _window));

        var notificationState = -1;
        try
        {
            int state;
            if (SHQueryUserNotificationState(out state) == 0) notificationState = state;
        }
        catch { notificationState = -1; }
        var busy = notificationState >= 2 && notificationState <= 4;
        // Do not reuse IsDeniedUiClass here: a maximized Explorer / UWP window is
        // a real app covering the wallpaper, even though the mouse hook ignores it.
        var covering = !desktop && !ownProcess && (maximized || covers || busy);

        return "\"found\":true"
            + ",\"hwnd\":\"" + root.ToInt64() + "\""
            + ",\"class\":\"" + Escape(className) + "\""
            + ",\"title\":\"" + Escape(title.ToString()) + "\""
            + ",\"pid\":" + pid
            + ",\"process\":\"" + Escape(processName) + "\""
            + ",\"rect\":[" + rect.Left + "," + rect.Top + "," + rect.Right + "," + rect.Bottom + "]"
            + ",\"monitor\":[" + monitorInfo.rcMonitor.Left + "," + monitorInfo.rcMonitor.Top
            + "," + monitorInfo.rcMonitor.Right + "," + monitorInfo.rcMonitor.Bottom + "]"
            + ",\"maximized\":" + (maximized ? "true" : "false")
            + ",\"fullscreen\":" + (covers ? "true" : "false")
            + ",\"borderless\":" + (borderless ? "true" : "false")
            + ",\"covering\":" + (covering ? "true" : "false")
            + ",\"notificationState\":" + notificationState;
    }

    /// <summary>
    /// 任务栏自动隐藏时，屏幕边缘那一圈在任务栏弹出前仍会命中桌面。
    /// 光标贴边就短暂抑制转发，避免"想点任务栏却点亮了角色"。
    /// </summary>
    private static DateTime _autoHideCheckedAt = DateTime.MinValue;
    private static bool _autoHideCached;

    private static bool TaskbarAutoHide()
    {
        // 每次 mousemove 都问 explorer 太浪费，2 秒缓存一次足够。
        if ((DateTime.UtcNow - _autoHideCheckedAt).TotalSeconds < 2) return _autoHideCached;
        var data = new APPBARDATA();
        data.cbSize = (uint)Marshal.SizeOf(typeof(APPBARDATA));
        var state = SHAppBarMessage(ABM_GETSTATE, ref data).ToInt64();
        _autoHideCached = (state & ABS_AUTOHIDE) != 0;
        _autoHideCheckedAt = DateTime.UtcNow;
        return _autoHideCached;
    }

    private static bool IsNearAutoHideEdge(POINT point)
    {
        if (!TaskbarAutoHide()) return false;
        var monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
        if (monitor == IntPtr.Zero) return false;
        var info = new MONITORINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        if (!GetMonitorInfo(monitor, ref info)) return false;
        const int edge = 4;
        return point.X - info.rcMonitor.Left <= edge
            || info.rcMonitor.Right - point.X <= edge
            || point.Y - info.rcMonitor.Top <= edge
            || info.rcMonitor.Bottom - point.Y <= edge;
    }

    /// <summary>
    /// 沿父链向上找，判断 h 是不是 ancestor 本身或其子孙窗口。
    /// （旧版这里还有个 IsDesktopSurface，它的父链判据已经并进 IsDesktopRoot 了。）
    /// </summary>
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
                if (IsDesktopRoot(hit)) return true;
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
                var onDesktop = IsDesktopUnderCursor(info.pt);
                // 边缘抑制只影响点击/滚轮；move 不必每次去问任务栏状态。
                if (message != WM_MOUSEMOVE) onDesktop = onDesktop && !IsNearAutoHideEdge(info.pt);
                if (message == WM_MOUSEMOVE)
                {
                    // 没有按下时，只有前台是桌面才转发 hover；拖动过程中允许跨出桌面。
                    if (!onDesktop && _pressedMessage == 0) return CallNextHookEx(_hook, nCode, wParam, lParam);
                    if (_pressedMessage == 0 && !IsDesktopForeground()) return CallNextHookEx(_hook, nCode, wParam, lParam);
                    // 高频事件限流到 ~60fps，够用又不会把管道塞爆。
                    if ((DateTime.UtcNow - _lastMove).TotalMilliseconds < 15) return CallNextHookEx(_hook, nCode, wParam, lParam);
                    _lastMove = DateTime.UtcNow;
                    Emit("{\"event\":\"mousemove\",\"x\":" + info.pt.X + ",\"y\":" + info.pt.Y + "}");
                }
                else if (message == WM_LBUTTONDOWN || message == WM_RBUTTONDOWN)
                {
                    // mousedown 只认命中：raw input 早于窗口激活，不能靠前台窗口判断。
                    if (!onDesktop) return CallNextHookEx(_hook, nCode, wParam, lParam);
                    _pressedMessage = message;
                    var button = message == WM_RBUTTONDOWN ? "right" : "left";
                    Emit("{\"event\":\"mousedown\",\"button\":\"" + button + "\",\"x\":" + info.pt.X + ",\"y\":" + info.pt.Y + "}");
                }
                else if (message == WM_LBUTTONUP || message == WM_RBUTTONUP)
                {
                    // 按下时没转发过，就不要补一个裸 mouseup。
                    if (_pressedMessage == 0) return CallNextHookEx(_hook, nCode, wParam, lParam);
                    _pressedMessage = 0;
                    var button = message == WM_RBUTTONUP ? "right" : "left";
                    Emit("{\"event\":\"mouseup\",\"button\":\"" + button + "\",\"x\":" + info.pt.X + ",\"y\":" + info.pt.Y + "}");
                }
                else if (message == WM_MOUSEWHEEL)
                {
                    if (!onDesktop || !IsDesktopForeground()) return CallNextHookEx(_hook, nCode, wParam, lParam);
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
        if (args.Length > 0 && args[0] == "foreground")
        {
            Emit("foreground", ForegroundInfoJson());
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
        if (args.Length > 0 && args[0] == "detach")
        {
            // 兜底恢复：helper 崩溃或没确认 detach 时，用一次性进程把窗口还原成顶层窗口。
            long detachHwnd = 0;
            for (var index = 1; index < args.Length; index++)
            {
                if (args[index] == "--hwnd" && index + 1 < args.Length) detachHwnd = ParseHwnd(args[++index]);
            }
            if (detachHwnd == 0)
            {
                Fail("缺少 --hwnd");
                return 2;
            }
            _window = new IntPtr(detachHwnd);
            if (!IsWindow(_window))
            {
                Fail("窗口句柄无效");
                return 2;
            }
            Detach();
            return 0;
        }
        if (args.Length == 0 || args[0] != "attach")
        {
            Console.Error.WriteLine("usage: AnemoneWallpaperHelper.exe attach --hwnd <handle> [--rect x y w h] [--forward-mouse] [--zguard]");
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
                case "--rect":
                    // --rect X Y W H（物理像素、虚拟桌面坐标）：只占某一块显示器。
                    if (index + 4 < args.Length)
                    {
                        int rx, ry, rw, rh;
                        if (int.TryParse(args[index + 1], out rx) && int.TryParse(args[index + 2], out ry)
                            && int.TryParse(args[index + 3], out rw) && int.TryParse(args[index + 4], out rh)
                            && rw > 0 && rh > 0)
                        {
                            SetTargetRect(rx, ry, rw, rh);
                        }
                        index += 4;
                    }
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
                    if (command == "forward 1" || command == "forward on")
                    {
                        _forwardMouse = true;
                        continue;
                    }
                    if (command == "forward 0" || command == "forward off")
                    {
                        _forwardMouse = false;
                        continue;
                    }
                    if (command == "cover")
                    {
                        Emit("cover", "\"visible\":" + (IsWindowVisibleAtSamples() ? "true" : "false"));
                        continue;
                    }
                    if (command.StartsWith("rect "))
                    {
                        // 换屏幕 / 改分辨率后主进程会发新的目标矩形，这里就地重摆一次。
                        var parts = command.Split(' ');
                        int rx, ry, rw, rh;
                        if (parts.Length >= 5
                            && int.TryParse(parts[1], out rx) && int.TryParse(parts[2], out ry)
                            && int.TryParse(parts[3], out rw) && int.TryParse(parts[4], out rh)
                            && rw > 0 && rh > 0)
                        {
                            SetTargetRect(rx, ry, rw, rh);
                            ApplyPlacement();
                            Emit("rect", "\"x\":" + rx + ",\"y\":" + ry + ",\"width\":" + rw + ",\"height\":" + rh);
                        }
                        continue;
                    }
                    if (command == "foreground")
                    {
                        Emit("foreground", ForegroundInfoJson());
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

        // 钩子常驻，`forward on/off` 只切 _forwardMouse 标志位，
        // 这样设置里开关"保留交互"不需要重挂窗口。
        _hookProc = MouseHook;
        _hook = SetWindowsHookEx(WH_MOUSE_LL, _hookProc, GetModuleHandle(null), 0);
        Console.Error.WriteLine("hook-installed=" + (_hook != IntPtr.Zero) + " err=" + Marshal.GetLastWin32Error());
        if (_hook == IntPtr.Zero) Fail("鼠标钩子安装失败，交互将不可用");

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
