using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace SignDesk.Connector.Settings;

/// <summary>
/// Settings in %LOCALAPPDATA%\SignDesk Connector\settings.json. The connector key is stored encrypted
/// with Windows DPAPI for the current user, so the file is useless on another account or PC.
/// </summary>
public sealed class ConnectorSettings
{
    public const int DefaultPort = 52181;

    public string? Server { get; set; }
    public string? ConnectorId { get; set; }
    /// <summary>DPAPI-protected connector key, base64.</summary>
    public string? ProtectedSecret { get; set; }
    public int Port { get; set; } = DefaultPort;
    /// <summary>Extra web origins allowed to call the connector (the paired server is always allowed).</summary>
    public List<string> ExtraOrigins { get; set; } = new();
    public int MaxCaptureSeconds { get; set; } = 60;

    public bool Paired => Server is not null && ConnectorId is not null && ProtectedSecret is not null;

    public static string Folder => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SignDesk Connector");
    public static string DefaultPath => Path.Combine(Folder, "settings.json");

    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("SignDesk.Connector/v1");
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public string? GetSecret()
    {
        if (ProtectedSecret is null) return null;
        try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(ProtectedSecret), Entropy, DataProtectionScope.CurrentUser)); }
        catch (CryptographicException) { return null; }
    }

    public void Pair(PairingCode code)
    {
        Server = code.Server;
        ConnectorId = code.Id;
        ProtectedSecret = Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(code.Secret), Entropy, DataProtectionScope.CurrentUser));
    }

    public void Unpair() { Server = null; ConnectorId = null; ProtectedSecret = null; }

    /// <summary>Origins the local API accepts requests from.</summary>
    public IReadOnlyList<string> AllowedOrigins()
    {
        var list = new List<string>();
        if (Server is not null) list.Add(NormaliseOrigin(Server)!);
        foreach (var o in ExtraOrigins) if (NormaliseOrigin(o) is { } n && !list.Contains(n)) list.Add(n);
        return list;
    }

    public static string? NormaliseOrigin(string? value)
    {
        if (!Uri.TryCreate(value?.Trim(), UriKind.Absolute, out var u)) return null;
        if (u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeHttp) return null;
        return u.GetLeftPart(UriPartial.Authority).ToLowerInvariant();
    }

    public static ConnectorSettings Load(string? path = null)
    {
        path ??= DefaultPath;
        try
        {
            if (File.Exists(path)) return JsonSerializer.Deserialize<ConnectorSettings>(File.ReadAllText(path)) ?? new();
        }
        catch (JsonException) { /* corrupt file: start again, unpaired */ }
        return new();
    }

    public void Save(string? path = null)
    {
        path ??= DefaultPath;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var tmp = path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(this, Json));
        File.Move(tmp, path, overwrite: true);
    }
}
