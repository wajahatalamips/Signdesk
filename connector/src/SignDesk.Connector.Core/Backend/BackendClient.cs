using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace SignDesk.Connector.Backend;

public sealed record BackendResult(bool Ok, int Status, string? Error, JsonElement? Body = null)
{
    public static BackendResult Unreachable(string message) => new(false, 0, message);
}

/// <summary>
/// Talks to the SignDesk server the connector is paired with, and only to that server. Every request
/// is signed with the connector key; capture delivery also carries the session's single-use token.
/// </summary>
public sealed class BackendClient : IDisposable
{
    private readonly HttpClient _http;
    private readonly string _connectorId;
    private readonly string _secret;
    private readonly Func<DateTimeOffset> _clock;

    public BackendClient(string server, string connectorId, string secret, HttpMessageHandler? handler = null, Func<DateTimeOffset>? clock = null)
    {
        _http = handler is null ? new HttpClient() : new HttpClient(handler);
        _http.BaseAddress = new Uri(server.TrimEnd('/') + "/");
        _http.Timeout = TimeSpan.FromSeconds(30);
        _http.DefaultRequestHeaders.UserAgent.ParseAdd($"SignDeskConnector/{typeof(BackendClient).Assembly.GetName().Version?.ToString(3)}");
        _connectorId = connectorId;
        _secret = secret;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    /// <summary>Checks the pairing (and tells the server the connector is alive).</summary>
    public Task<BackendResult> CheckAsync(CancellationToken ct = default) => SendAsync(HttpMethod.Get, "api/biometric/connector", null, null, ct);

    public Task<BackendResult> SubmitCaptureAsync(string sessionId, string captureToken, byte[] png, int width, int height, string model, string? serial, CancellationToken ct = default)
        => SendAsync(HttpMethod.Post, "api/biometric/captures", new
        {
            sessionId,
            image = Convert.ToBase64String(png),
            width,
            height,
            device = new { model, serial },
            capturedAt = _clock().ToString("O"),
        }, captureToken, ct);

    public Task<BackendResult> ReportFailureAsync(string sessionId, string captureToken, string reason, string? message, CancellationToken ct = default)
        => SendAsync(HttpMethod.Post, "api/biometric/captures/failure", new { sessionId, reason, message = message is null ? null : Truncate(message, 300) }, captureToken, ct);

    private async Task<BackendResult> SendAsync(HttpMethod method, string relative, object? body, string? captureToken, CancellationToken ct)
    {
        var bytes = body is null ? Array.Empty<byte>() : JsonSerializer.SerializeToUtf8Bytes(body);
        using var req = new HttpRequestMessage(method, relative);
        var path = new Uri(_http.BaseAddress!, relative).PathAndQuery;
        var ts = _clock().ToUnixTimeSeconds();
        req.Headers.Add("X-Connector-Id", _connectorId);
        req.Headers.Add("X-Connector-Timestamp", ts.ToString());
        req.Headers.Add("X-Connector-Signature", RequestSigner.Sign(_secret, ts, method.Method, path, bytes));
        req.Headers.Add("X-Requested-With", "fetch");
        if (captureToken is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Capture", captureToken);
        if (body is not null) req.Content = new ByteArrayContent(bytes) { Headers = { ContentType = new MediaTypeHeaderValue("application/json") } };
        try
        {
            using var res = await _http.SendAsync(req, ct).ConfigureAwait(false);
            var text = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            JsonElement? json = null;
            try { if (text.Length > 0) json = JsonDocument.Parse(text).RootElement.Clone(); } catch (JsonException) { }
            if (res.IsSuccessStatusCode) return new BackendResult(true, (int)res.StatusCode, null, json);
            var error = json is { ValueKind: JsonValueKind.Object } j && j.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String
                ? e.GetString() : $"The server answered {(int)res.StatusCode} {res.ReasonPhrase}";
            return new BackendResult(false, (int)res.StatusCode, error, json);
        }
        catch (HttpRequestException e)
        {
            return BackendResult.Unreachable($"Can't reach the SignDesk server ({e.Message})");
        }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            return BackendResult.Unreachable("The SignDesk server took too long to answer");
        }
    }

    private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max];

    public void Dispose() => _http.Dispose();
}
