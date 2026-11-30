// Replaces the icon of a Windows PE file using the Win32 resource API.
// Electron ships electron.exe with its own icon; renaming it keeps that icon,
// so packaging runs this tool with our icon.ico.
//
// Usage: icon-patcher.exe <target.exe> <icon.ico>
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;

static class IconPatcher
{
    const int RT_ICON = 3;
    const int RT_GROUP_ICON = 14;
    const ushort LANG_NEUTRAL = 0;

    delegate bool EnumResNameProc(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr BeginUpdateResource(string pFileName, bool bDeleteExistingResources);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateResource(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool EndUpdateResource(IntPtr hUpdate, bool fDiscard);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool EnumResourceNames(IntPtr hModule, IntPtr lpType, EnumResNameProc lpEnumFunc, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr LoadLibraryEx(string lpFileName, IntPtr hFile, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FreeLibrary(IntPtr hModule);

    const uint LOAD_LIBRARY_AS_DATAFILE = 0x00000002;

    sealed class Entry
    {
        public byte Width;
        public byte Height;
        public byte Colors;
        public byte Reserved;
        public ushort Planes;
        public ushort BitCount;
        public uint Bytes;
        public uint Offset;
        public byte[] Data;
    }

    static int Main(string[] args)
    {
        if (args.Length < 2)
        {
            Console.Error.WriteLine("usage: icon-patcher.exe <target.exe> <icon.ico>");
            return 2;
        }
        var target = Path.GetFullPath(args[0]);
        var icon = Path.GetFullPath(args[1]);
        if (!File.Exists(target)) { Console.Error.WriteLine("missing exe: " + target); return 2; }
        if (!File.Exists(icon)) { Console.Error.WriteLine("missing ico: " + icon); return 2; }

        var entries = ReadIco(icon);
        if (entries.Count == 0) { Console.Error.WriteLine("ico has no images"); return 2; }

        // Collect the resource names that are currently in the exe so they can be removed.
        var oldIcons = new List<IntPtr>();
        var oldGroups = new List<IntPtr>();
        var module = LoadLibraryEx(target, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
        if (module != IntPtr.Zero)
        {
            EnumResourceNames(module, new IntPtr(RT_ICON), delegate (IntPtr h, IntPtr type, IntPtr name, IntPtr p)
            {
                oldIcons.Add(name);
                return true;
            }, IntPtr.Zero);
            EnumResourceNames(module, new IntPtr(RT_GROUP_ICON), delegate (IntPtr h, IntPtr type, IntPtr name, IntPtr p)
            {
                oldGroups.Add(name);
                return true;
            }, IntPtr.Zero);
            FreeLibrary(module);
        }

        var handle = BeginUpdateResource(target, false);
        if (handle == IntPtr.Zero)
        {
            Console.Error.WriteLine("BeginUpdateResource failed: " + Marshal.GetLastWin32Error());
            return 1;
        }

        try
        {
            foreach (var name in oldIcons)
            {
                UpdateResource(handle, new IntPtr(RT_ICON), name, LANG_NEUTRAL, null, 0);
            }
            foreach (var name in oldGroups)
            {
                UpdateResource(handle, new IntPtr(RT_GROUP_ICON), name, LANG_NEUTRAL, null, 0);
            }

            // RT_ICON entries are numbered 1..N; the group icon references those ids.
            var group = new byte[6 + entries.Count * 14];
            group[0] = 0; group[1] = 0;                  // reserved
            group[2] = 1; group[3] = 0;                  // type = icon
            group[4] = (byte)(entries.Count & 0xFF);
            group[5] = (byte)((entries.Count >> 8) & 0xFF);
            for (var i = 0; i < entries.Count; i++)
            {
                var entry = entries[i];
                var id = (ushort)(i + 1);
                if (!UpdateResource(handle, new IntPtr(RT_ICON), new IntPtr(id), LANG_NEUTRAL, entry.Data, (uint)entry.Data.Length))
                {
                    throw new InvalidOperationException("UpdateResource(RT_ICON) failed: " + Marshal.GetLastWin32Error());
                }
                var at = 6 + i * 14;
                group[at + 0] = entry.Width;
                group[at + 1] = entry.Height;
                group[at + 2] = entry.Colors;
                group[at + 3] = entry.Reserved;
                group[at + 4] = (byte)(entry.Planes & 0xFF);
                group[at + 5] = (byte)((entry.Planes >> 8) & 0xFF);
                group[at + 6] = (byte)(entry.BitCount & 0xFF);
                group[at + 7] = (byte)((entry.BitCount >> 8) & 0xFF);
                BitConverter.GetBytes(entry.Bytes).CopyTo(group, at + 8);
                group[at + 12] = (byte)(id & 0xFF);
                group[at + 13] = (byte)((id >> 8) & 0xFF);
            }

            if (!UpdateResource(handle, new IntPtr(RT_GROUP_ICON), new IntPtr(1), LANG_NEUTRAL, group, (uint)group.Length))
            {
                throw new InvalidOperationException("UpdateResource(RT_GROUP_ICON) failed: " + Marshal.GetLastWin32Error());
            }
            // 32512 (IDI_APPLICATION) is what Explorer falls back to on some shells.
            UpdateResource(handle, new IntPtr(RT_GROUP_ICON), new IntPtr(32512), LANG_NEUTRAL, group, (uint)group.Length);

            if (!EndUpdateResource(handle, false))
            {
                Console.Error.WriteLine("EndUpdateResource failed: " + Marshal.GetLastWin32Error());
                return 1;
            }
        }
        catch (Exception error)
        {
            EndUpdateResource(handle, true);
            Console.Error.WriteLine(error.Message);
            return 1;
        }

        Console.WriteLine(JsonEscape(target) + " icon set (" + entries.Count + " sizes)");
        return 0;
    }

    static string JsonEscape(string value) { return value.Replace("\\", "\\\\"); }

    static List<Entry> ReadIco(string path)
    {
        var bytes = File.ReadAllBytes(path);
        var list = new List<Entry>();
        if (bytes.Length < 6) return list;
        var count = BitConverter.ToUInt16(bytes, 4);
        for (var i = 0; i < count; i++)
        {
            var at = 6 + i * 16;
            if (at + 16 > bytes.Length) break;
            var entry = new Entry
            {
                Width = bytes[at],
                Height = bytes[at + 1],
                Colors = bytes[at + 2],
                Reserved = bytes[at + 3],
                Planes = BitConverter.ToUInt16(bytes, at + 4),
                BitCount = BitConverter.ToUInt16(bytes, at + 6),
                Bytes = BitConverter.ToUInt32(bytes, at + 8),
                Offset = BitConverter.ToUInt32(bytes, at + 12),
            };
            if (entry.Offset + entry.Bytes > bytes.Length) continue;
            entry.Data = new byte[entry.Bytes];
            Array.Copy(bytes, (int)entry.Offset, entry.Data, 0, (int)entry.Bytes);
            list.Add(entry);
        }
        return list;
    }
}
