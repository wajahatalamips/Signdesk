using System.Security.Cryptography;
using System.Text;

namespace SignDesk.Connector.Backend;

/// <summary>
/// Signs requests the way the SignDesk server checks them (server/src/services/biometric.js):
/// HMAC-SHA256(key = UTF-8 bytes of the connector secret, text = "{ts}\n{METHOD}\n{path}\n{sha256hex(body)}"), hex.
/// </summary>
public static class RequestSigner
{
    public static string SigningString(long timestamp, string method, string pathAndQuery, ReadOnlySpan<byte> body)
        => $"{timestamp}\n{method.ToUpperInvariant()}\n{pathAndQuery}\n{Convert.ToHexString(SHA256.HashData(body)).ToLowerInvariant()}";

    public static string Sign(string secret, long timestamp, string method, string pathAndQuery, ReadOnlySpan<byte> body)
    {
        var mac = HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(SigningString(timestamp, method, pathAndQuery, body)));
        return Convert.ToHexString(mac).ToLowerInvariant();
    }
}
