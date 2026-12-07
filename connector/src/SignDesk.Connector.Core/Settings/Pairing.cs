using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SignDesk.Connector.Settings;

/// <summary>The pairing code an admin gets in SignDesk (Admin → Connectors): base64url JSON {v, server, id, secret}.</summary>
public sealed record PairingCode(
    [property: JsonPropertyName("v")] int Version,
    [property: JsonPropertyName("server")] string Server,
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("secret")] string Secret)
{
    public static PairingCode Parse(string code)
    {
        code = (code ?? "").Trim();
        if (code.Length is < 20 or > 2000) throw new FormatException("That isn't a SignDesk pairing code.");
        PairingCode? p;
        try
        {
            var b64 = code.Replace('-', '+').Replace('_', '/');
            b64 = b64.PadRight(b64.Length + (4 - b64.Length % 4) % 4, '=');
            p = JsonSerializer.Deserialize<PairingCode>(Encoding.UTF8.GetString(Convert.FromBase64String(b64)));
        }
        catch (Exception e) when (e is FormatException or JsonException or DecoderFallbackException)
        {
            throw new FormatException("That isn't a SignDesk pairing code.");
        }
        if (p is null || p.Version != 1) throw new FormatException("This pairing code is from a different version of SignDesk.");
        if (!Guid.TryParse(p.Id, out _) || string.IsNullOrWhiteSpace(p.Secret) || p.Secret.Length < 32)
            throw new FormatException("The pairing code is incomplete. Copy it again from SignDesk.");
        if (!Uri.TryCreate(p.Server, UriKind.Absolute, out var u) || (u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeHttp))
            throw new FormatException("The pairing code has no valid server address.");
        return p with { Server = u.GetLeftPart(UriPartial.Authority) };
    }
}
