// Anemone Echo setup bootstrapper.
// The install payload (a ZIP64 of the portable app) is appended to this EXE.
// Layout at the end of the file: [magic 8]["AECHSFX1"][offset 8][length 8] = 24 bytes.
//
// Build: csc /target:winexe /out:setup.exe /r:System.IO.Compression.FileSystem.dll ... setup.cs
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Setup
{
    const string Magic = "AECHSFX1";
    const int TrailerSize = 24;
    const string AppName = "Anemone Echo";
    const string AppVersion = "2.7.7";
    const string ExeName = "Anemone Echo.exe";

    [STAThread]
    static void Main(string[] args)
    {
        string silentTarget = null;
        bool silent = false;
        foreach (var arg in args)
        {
            if (arg.Equals("/S", StringComparison.OrdinalIgnoreCase)) silent = true;
            if (arg.StartsWith("/D=", StringComparison.OrdinalIgnoreCase)) silentTarget = arg.Substring(3).Trim('"');
        }
        if (silent)
        {
            string target = silentTarget ?? DefaultDir();
            try
            {
                Install(target, null, false, false);
                Environment.Exit(0);
            }
            catch (Exception ex)
            {
                File.WriteAllText(Path.Combine(Path.GetTempPath(), "anemone-setup-error.log"), ex.ToString());
                Environment.Exit(1);
            }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm());
    }

    internal static string DefaultDir()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", AppName);
    }

    internal static string SelfPath()
    {
        return Assembly.GetExecutingAssembly().Location;
    }

    internal static string BaseDir()
    {
        var dir = Path.GetDirectoryName(SelfPath());
        return string.IsNullOrEmpty(dir) ? Environment.CurrentDirectory : dir;
    }

    /// <summary>
    /// 安装数据是分卷的：payload.001、payload.002…
    /// Windows 无法加载大于 4 GB 的 EXE，所以不能把 5.7 GB 的数据塞进 Setup.exe。
    /// </summary>
    internal static string[] PayloadParts()
    {
        var all = Directory.GetFiles(BaseDir(), "payload.*");
        Array.Sort(all, StringComparer.OrdinalIgnoreCase);
        return all;
    }

    internal static long PartsSize(string[] parts)
    {
        long total = 0;
        foreach (var part in parts) total += new FileInfo(part).Length;
        return total;
    }

    /// <summary>
    /// ZIP 里如果所有条目都压在一个顶层目录下（例如 "Anemone Echo 2.7.2/resources/…"），
    /// 直接解到 targetDir 会多出一层，快捷方式和卸载登记就都指向空路径。
    /// 这里算出这个公共前缀并剥掉，装出来永远是 targetDir\Anemone Echo.exe。
    /// </summary>
    static string SharedTopLevel(ZipArchive zip)
    {
        string prefix = null;
        foreach (var entry in zip.Entries)
        {
            var name = entry.FullName;
            if (string.IsNullOrEmpty(name)) continue;
            // zip 里可能是 "/" 也可能是 "\"（Windows 打包工具常见），取最先出现的那个。
            var fwd = name.IndexOf('/');
            var bwd = name.IndexOf('\\');
            var slash = fwd < 0 ? bwd : (bwd < 0 ? fwd : Math.Min(fwd, bwd));
            if (slash <= 0) return string.Empty;            // 有文件直接躺在根上，说明没有多余层
            var head = name.Substring(0, slash + 1);
            if (prefix == null) prefix = head;
            else if (prefix != head) return string.Empty;    // 顶层不一致，别乱剥
        }
        if (string.IsNullOrEmpty(prefix)) return string.Empty;
        // 只有一个文件、且它就是根目录名时也保留
        return zip.Entries.Count > 1 ? prefix : string.Empty;
    }

    internal static void Install(string targetDir, Action<int, string> progress, bool desktopShortcut, bool launch)
    {
        var parts = PayloadParts();
        if (parts.Length == 0)
        {
            throw new InvalidDataException("找不到安装数据。请把 Setup.exe 和 payload.001、payload.002… 放在同一个文件夹里再运行。");
        }
        Directory.CreateDirectory(targetDir);

        using (var stream = new MultiPartStream(parts))
        using (var zip = new ZipArchive(stream, ZipArchiveMode.Read, false))
        {
            long total = 0;
            foreach (var entry in zip.Entries) total += entry.Length;
            long done = 0;
            int lastPercent = -1;
            var strip = SharedTopLevel(zip);
            foreach (var entry in zip.Entries)
            {
                var name = entry.FullName;
                if (strip.Length > 0 && name.StartsWith(strip, StringComparison.Ordinal)) name = name.Substring(strip.Length);
                if (name.Length == 0) continue;
                var relative = name.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
                var destination = Path.Combine(targetDir, relative);
                // 目录条目可能以 "/" 结尾，也可能以 "\" 结尾（zip 来自 Windows 打包工具时）。
                var isDirEntry = name.EndsWith("/") || name.EndsWith("\\");
                if (isDirEntry)
                {
                    try { Directory.CreateDirectory(destination); } catch { /* 空目录失败不该中断安装 */ }
                    continue;
                }
                var parent = Path.GetDirectoryName(destination);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                using (var input = entry.Open())
                using (var output = new FileStream(destination, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))
                {
                    var buffer = new byte[1 << 20];
                    int read;
                    while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        output.Write(buffer, 0, read);
                        done += read;
                        if (progress != null && total > 0)
                        {
                            int percent = (int)(done * 100 / total);
                            if (percent != lastPercent)
                            {
                                lastPercent = percent;
                                progress(percent, entry.FullName);
                            }
                        }
                    }
                }
                try { File.SetLastWriteTimeUtc(destination, entry.LastWriteTime.UtcDateTime); } catch { }
            }
        }

        var exe = Path.Combine(targetDir, ExeName);
        if (!File.Exists(exe)) throw new FileNotFoundException("安装后找不到主程序。", exe);
        // 只有在"真正安装"时才写系统痕迹（桌面/开始菜单/卸载器/注册表）。
        // 静默验证（/S 且 desktopShortcut=false）必须完全不碰用户系统——
        // 之前这里是无条件创建，结果每次做安装测试都会把用户桌面的快捷方式
        // 改写成指向临时目录，测试目录一删快捷方式就失效了。
        if (desktopShortcut)
        {
            CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk"), exe, targetDir);
            CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName + ".lnk"), exe, targetDir);
            WriteUninstaller(targetDir);
            RegisterUninstall(targetDir, exe);
        }
        if (launch) Process.Start(new ProcessStartInfo(exe) { WorkingDirectory = targetDir, UseShellExecute = true });
    }

    internal static void CreateShortcut(string linkPath, string exe, string workdir)
    {
        try
        {
            var shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            dynamic shell = Activator.CreateInstance(shellType);
            dynamic link = shell.CreateShortcut(linkPath);
            link.TargetPath = exe;
            link.WorkingDirectory = workdir;
            link.IconLocation = exe + ",0";
            link.Description = AppName;
            link.Save();
        }
        catch { }
    }

    static void WriteUninstaller(string targetDir)
    {
        var exe = Path.Combine(targetDir, ExeName);
        var script = string.Join("\r\n", new[]
        {
            "@echo off",
            "chcp 65001 >nul",
            "echo 正在卸载 " + AppName + " ...",
            "taskkill /IM \"" + ExeName + "\" /F >nul 2>nul",
            "timeout /t 1 /nobreak >nul",
            "del /f /q \"%USERPROFILE%\\Desktop\\" + AppName + ".lnk\" >nul 2>nul",
            "del /f /q \"%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\" + AppName + ".lnk\" >nul 2>nul",
            "reg delete \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AnemoneEcho\" /f >nul 2>nul",
            "cd /d \"%TEMP%\"",
            "rd /s /q \"" + targetDir + "\"",
            "echo 完成。你的聊天记录与设定保留在 %APPDATA%\\" + AppName + "\\ ，需要彻底清除请手动删除。",
            "pause",
        });
        File.WriteAllText(Path.Combine(targetDir, "卸载 " + AppName + ".cmd"), script, new UTF8Encoding(false));
    }

    static void RegisterUninstall(string targetDir, string exe)
    {
        try
        {
            using (var key = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Uninstall\AnemoneEcho"))
            {
                if (key == null) return;
                key.SetValue("DisplayName", AppName + " " + AppVersion);
                key.SetValue("DisplayVersion", AppVersion);
                key.SetValue("Publisher", "Anemone Echo");
                key.SetValue("InstallLocation", targetDir);
                key.SetValue("DisplayIcon", exe + ",0");
                key.SetValue("NoModify", 1, Microsoft.Win32.RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, Microsoft.Win32.RegistryValueKind.DWord);
                key.SetValue("UninstallString", "\"" + Path.Combine(targetDir, "卸载 " + AppName + ".cmd") + "\"");
            }
        }
        catch { }
    }
}

/// <summary>把多个分卷拼成一个只读流，ZipArchive 就能像读单个文件一样读它。</summary>
sealed class MultiPartStream : Stream
{
    readonly string[] paths;
    readonly long[] starts;
    readonly long[] sizes;
    readonly long total;
    FileStream current;
    int currentIndex = -1;
    long position;

    public MultiPartStream(string[] paths)
    {
        if (paths == null || paths.Length == 0) throw new ArgumentException("没有分卷", "paths");
        this.paths = paths;
        sizes = new long[paths.Length];
        starts = new long[paths.Length];
        long offset = 0;
        for (int i = 0; i < paths.Length; i++)
        {
            starts[i] = offset;
            sizes[i] = new FileInfo(paths[i]).Length;
            offset += sizes[i];
        }
        total = offset;
    }

    FileStream StreamAt(int index)
    {
        if (currentIndex == index && current != null) return current;
        if (current != null) current.Dispose();
        current = new FileStream(paths[index], FileMode.Open, FileAccess.Read, FileShare.Read);
        currentIndex = index;
        return current;
    }

    int IndexOf(long absolute)
    {
        for (int i = 0; i < sizes.Length; i++)
        {
            if (absolute < starts[i] + sizes[i]) return i;
        }
        return sizes.Length - 1;
    }

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return total; } }
    public override long Position
    {
        get { return position; }
        set { position = Math.Max(0, Math.Min(total, value)); }
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        if (position >= total) return 0;
        int written = 0;
        while (written < count && position < total)
        {
            int index = IndexOf(position);
            var stream = StreamAt(index);
            stream.Position = position - starts[index];
            long available = starts[index] + sizes[index] - position;
            int want = (int)Math.Min(count - written, Math.Min(available, int.MaxValue));
            int read = stream.Read(buffer, offset + written, want);
            if (read <= 0) break;
            written += read;
            position += read;
        }
        return written;
    }

    public override long Seek(long offset, SeekOrigin origin)
    {
        long target = origin == SeekOrigin.Begin ? offset
            : origin == SeekOrigin.Current ? position + offset
            : total + offset;
        position = Math.Max(0, Math.Min(total, target));
        return position;
    }

    public override void Flush() { }
    public override void SetLength(long value) { throw new NotSupportedException(); }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }

    protected override void Dispose(bool disposing)
    {
        if (disposing && current != null)
        {
            current.Dispose();
            current = null;
            currentIndex = -1;
        }
        base.Dispose(disposing);
    }
}

sealed class SetupForm : Form
{
    readonly TextBox pathBox = new TextBox();
    readonly CheckBox launchBox = new CheckBox();
    readonly ProgressBar bar = new ProgressBar();
    readonly Label status = new Label();
    readonly Button installButton = new Button();
    readonly Button cancelButton = new Button();

    public SetupForm()
    {
        Text = "安装 " + "Anemone Echo";
        ClientSize = new Size(560, 286);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 9f);

        var title = new Label
        {
            Text = "Anemone Echo  ·  记忆回声",
            Font = new Font("Microsoft YaHei UI", 14f, FontStyle.Bold),
            AutoSize = true,
            Location = new Point(20, 16),
        };
        var sub = new Label
        {
            Text = "和她的角色、歌声与回忆装进这台电脑。装好后不会动你的聊天记录与设定。",
            AutoSize = true,
            ForeColor = Color.FromArgb(110, 92, 80),
            Location = new Point(22, 50),
        };
        var pathLabel = new Label { Text = "安装位置", AutoSize = true, Location = new Point(22, 84) };
        pathBox.Location = new Point(22, 106);
        pathBox.Width = 440;
        pathBox.Text = Setup.DefaultDir();
        var browse = new Button { Text = "浏览…", Location = new Point(470, 104), Size = new Size(70, 26) };
        browse.Click += delegate
        {
            using (var dialog = new FolderBrowserDialog())
            {
                dialog.SelectedPath = pathBox.Text;
                if (dialog.ShowDialog(this) == DialogResult.OK) pathBox.Text = dialog.SelectedPath;
            }
        };
        var shortcutNote = new Label
        {
            Text = "安装完成后会自动在桌面和开始菜单创建快捷方式。",
            AutoSize = true,
            ForeColor = Color.FromArgb(110, 92, 80),
            Location = new Point(22, 142),
        };
        launchBox.Text = "安装完成后启动";
        launchBox.Checked = true;
        launchBox.AutoSize = true;
        launchBox.Location = new Point(22, 166);
        bar.Location = new Point(22, 196);
        bar.Size = new Size(518, 16);
        status.Text = "";
        status.AutoSize = false;
        status.Size = new Size(518, 20);
        status.Location = new Point(22, 216);
        status.ForeColor = Color.FromArgb(110, 92, 80);
        installButton.Text = "安装";
        installButton.Location = new Point(372, 242);
        installButton.Size = new Size(80, 28);
        installButton.Click += delegate { StartInstall(); };
        cancelButton.Text = "取消";
        cancelButton.Location = new Point(460, 242);
        cancelButton.Size = new Size(80, 28);
        cancelButton.Click += delegate { Close(); };

        Controls.AddRange(new Control[] { title, sub, pathLabel, pathBox, browse, shortcutNote, launchBox, bar, status, installButton, cancelButton });
        AcceptButton = installButton;
        CancelButton = cancelButton;
    }

    void StartInstall()
    {
        string target = pathBox.Text.Trim();
        if (target.Length == 0)
        {
            MessageBox.Show(this, "请选择安装位置。", "提示");
            return;
        }
        installButton.Enabled = false;
        cancelButton.Enabled = false;
        browseEnabled(false);
        var thread = new Thread(delegate ()
        {
            try
            {
                Setup.Install(target, delegate (int percent, string entry)
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        bar.Value = Math.Max(0, Math.Min(100, percent));
                        status.Text = percent + "%  ·  " + entry;
                    });
                }, true, false);
                BeginInvoke((MethodInvoker)delegate
                {
                    bar.Value = 100;
                    status.Text = "安装完成。";
                    if (launchBox.Checked)
                    {
                        try
                        {
                            Process.Start(new ProcessStartInfo(Path.Combine(target, "Anemone Echo.exe"))
                            { WorkingDirectory = target, UseShellExecute = true });
                        }
                        catch { }
                    }
                    MessageBox.Show(this, "安装完成。桌面与开始菜单已经放好快捷方式。", "Anemone Echo");
                    Close();
                });
            }
            catch (Exception ex)
            {
                BeginInvoke((MethodInvoker)delegate
                {
                    status.Text = "安装失败。";
                    MessageBox.Show(this, ex.Message, "安装失败");
                    installButton.Enabled = true;
                    cancelButton.Enabled = true;
                    browseEnabled(true);
                });
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    void browseEnabled(bool enabled) { foreach (Control control in Controls) if (control is Button && control.Text == "浏览…") control.Enabled = enabled; }
}
