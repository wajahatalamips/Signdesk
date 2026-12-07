using SignDesk.Connector.Settings;

namespace SignDesk.Connector.LocalApi;

/// <summary>Which web pages may use the connector, and which Host headers it answers to.</summary>
public static class OriginPolicy
{
    /// <summary>True when the Origin header is exactly one of the allowed origins (scheme, host and port).</summary>
    public static bool IsAllowed(string? origin, IReadOnlyList<string> allowed)
    {
        var n = ConnectorSettings.NormaliseOrigin(origin);
        return n is not null && allowed.Contains(n, StringComparer.Ordinal);
    }

    /// <summary>
    /// Only answer requests addressed to the loopback name. A page on another site that rebinds its own
    /// DNS name to 127.0.0.1 sends its own name as Host, and is refused.
    /// </summary>
    public static bool IsLoopbackHost(string? host)
    {
        if (string.IsNullOrEmpty(host)) return false;
        var h = host;
        if (h.StartsWith('['))
        {
            var end = h.IndexOf(']');
            h = end > 0 ? h[1..end] : h;
        }
        else if (h.Contains(':')) h = h[..h.LastIndexOf(':')];
        return h.Equals("127.0.0.1", StringComparison.Ordinal) || h.Equals("localhost", StringComparison.OrdinalIgnoreCase) || h == "::1";
    }
}
