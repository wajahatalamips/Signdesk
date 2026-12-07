using Microsoft.Win32;

namespace SignDesk.Connector.App;

/// <summary>"Start with Windows": a per-user Run entry, so no admin rights are needed.</summary>
internal static class Autostart
{
    private const string Key = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string Name = "SignDesk Connector";

    private static string Command => $"\"{Environment.ProcessPath}\" --background";

    public static bool Enabled
    {
        get
        {
            using var k = Registry.CurrentUser.OpenSubKey(Key);
            return k?.GetValue(Name) is string;
        }
        set
        {
            using var k = Registry.CurrentUser.CreateSubKey(Key, writable: true);
            if (value) k.SetValue(Name, Command);
            else k.DeleteValue(Name, throwOnMissingValue: false);
        }
    }

    /// <summary>Keep the entry pointing at this exe if the app was moved or updated.</summary>
    public static void Refresh()
    {
        if (Enabled) Enabled = true;
    }
}
