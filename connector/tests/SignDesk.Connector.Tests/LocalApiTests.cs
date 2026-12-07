using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using SignDesk.Connector.Backend;
using SignDesk.Connector.LocalApi;
using SignDesk.Connector.Scanner;
using SignDesk.Connector.Settings;

namespace SignDesk.Connector.Tests;

/// <summary>Stands in for the SignDesk server: checks signatures like the real one and records what arrives.</summary>
internal sealed class FakeServer : HttpMessageHandler
{
    public const string Secret = "fake-connector-secret-0123456789abcdefghijk";
    public readonly List<(string Path, string? Auth, JsonElement Body)> Received = new();
    public HttpStatusCode CaptureStatus { get; set; } = HttpStatusCode.Created;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
    {
        var body = req.Content is null ? Array.Empty<byte>() : await req.Content.ReadAsByteArrayAsync(ct);
        var ts = long.Parse(req.Headers.GetValues("X-Connector-Timestamp").Single());
        var sig = req.Headers.GetValues("X-Connector-Signature").Single();
        if (sig != RequestSigner.Sign(Secret, ts, req.Method.Method, req.RequestUri!.PathAndQuery, body)
            || req.Headers.GetValues("X-Requested-With").Single() != "fetch")
            return Json(HttpStatusCode.Unauthorized, new { error = "Connector signature is not valid" });
        lock (Received) Received.Add((req.RequestUri.AbsolutePath, req.Headers.Authorization?.ToString(),
            body.Length > 0 ? JsonDocument.Parse(body).RootElement.Clone() : default));
        return req.RequestUri.AbsolutePath switch
        {
            "/api/biometric/captures" => CaptureStatus == HttpStatusCode.Created
                ? Json(HttpStatusCode.Created, new { ok = true, imageSha256 = new string('a', 64) })
                : Json(CaptureStatus, new { error = "This capture token was already used" }),
            _ => Json(HttpStatusCode.OK, new { ok = true }),
        };
    }

    private static HttpResponseMessage Json(HttpStatusCode code, object body) =>
        new(code) { Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") };
}

public sealed class LocalApiTests : IAsyncLifetime
{
    private const string Origin = "https://sign.example.test";
    private readonly FakeScanner _scanner = new() { FingerAfter = 1 };
    private readonly FakeServer _server = new();
    private readonly ConnectorSettings _settings = new();
    private CaptureCoordinator _coordinator = null!;
    private LocalApiServer _api = null!;
    private HttpClient _http = null!;

    public async Task InitializeAsync()
    {
        _settings.Pair(new PairingCode(1, Origin, Guid.NewGuid().ToString(), FakeServer.Secret));
        _coordinator = new CaptureCoordinator(_scanner, TimeSpan.FromMilliseconds(10), TimeSpan.FromMilliseconds(50));
        _api = new LocalApiServer(_settings, _coordinator,
            () => new BackendClient(_settings.Server!, _settings.ConnectorId!, _settings.GetSecret()!, new NoDispose(_server)));
        await _api.StartAsync(port: 0);
        _http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{_api.Port}/") };
    }

    public async Task DisposeAsync()
    {
        _http.Dispose();
        await _api.DisposeAsync();
        _coordinator.Dispose();
    }

    private HttpRequestMessage Req(HttpMethod m, string path, object? body = null, string? origin = Origin)
    {
        var r = new HttpRequestMessage(m, path);
        if (origin is not null) r.Headers.Add("Origin", origin);
        if (body is not null) r.Content = JsonContent.Create(body);
        return r;
    }

    private static readonly string Token = new('t', 43);

    [Fact]
    public async Task Status_reports_pairing_and_scanner_to_the_paired_site()
    {
        using var res = await _http.SendAsync(Req(HttpMethod.Get, "status"));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal(Origin, res.Headers.GetValues("Access-Control-Allow-Origin").Single());
        var j = await res.Content.ReadFromJsonAsync<JsonElement>();
        Assert.True(j.GetProperty("paired").GetBoolean());
        Assert.Equal(_settings.ConnectorId, j.GetProperty("connectorId").GetString());
    }

    [Theory]
    [InlineData("https://evil.example.test")]
    [InlineData(null)]
    public async Task Refuses_other_web_pages(string? origin)
    {
        using var res = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = Guid.NewGuid(), captureToken = Token }, origin));
        Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
        Assert.False(res.Headers.Contains("Access-Control-Allow-Origin"));
        Assert.Empty(_server.Received);
        Assert.Equal(0, _scanner.Acquires);
    }

    [Fact]
    public async Task Refuses_a_rebound_host_name()
    {
        var r = Req(HttpMethod.Get, "status");
        r.Headers.Host = "rebind.evil.test";
        using var res = await _http.SendAsync(r);
        Assert.Equal((HttpStatusCode)421, res.StatusCode);
    }

    [Fact]
    public async Task Answers_the_private_network_preflight()
    {
        var r = Req(HttpMethod.Options, "capture");
        r.Headers.Add("Access-Control-Request-Method", "POST");
        r.Headers.Add("Access-Control-Request-Private-Network", "true");
        using var res = await _http.SendAsync(r);
        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        Assert.Equal("true", res.Headers.GetValues("Access-Control-Allow-Private-Network").Single());
        Assert.Equal(Origin, res.Headers.GetValues("Access-Control-Allow-Origin").Single());
    }

    [Fact]
    public async Task Captures_and_delivers_straight_to_the_server_without_returning_the_image()
    {
        var sid = Guid.NewGuid().ToString();
        using var res = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = sid, captureToken = Token, timeoutSec = 10 }));
        var j = await res.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.True(j.GetProperty("ok").GetBoolean());
        Assert.False(j.TryGetProperty("image", out _));   // the page gets the preview from the server, not from here

        var sent = Assert.Single(_server.Received);
        Assert.Equal("/api/biometric/captures", sent.Path);
        Assert.Equal($"Capture {Token}", sent.Auth);
        Assert.Equal(sid, sent.Body.GetProperty("sessionId").GetString());
        Assert.Equal("Test scanner", sent.Body.GetProperty("device").GetProperty("model").GetString());
        Assert.Equal("TEST-0001", sent.Body.GetProperty("device").GetProperty("serial").GetString());
        var png = Convert.FromBase64String(sent.Body.GetProperty("image").GetString()!);
        Assert.Equal(0x89, png[0]);
        Assert.Equal(_scanner.Width, sent.Body.GetProperty("width").GetInt32());
    }

    [Fact]
    public async Task Reports_a_timeout_to_the_server()
    {
        _scanner.FingerAfter = null;
        var sid = Guid.NewGuid().ToString();
        using var res = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = sid, captureToken = Token, timeoutSec = 5 }));
        Assert.Equal(HttpStatusCode.RequestTimeout, res.StatusCode);
        var sent = Assert.Single(_server.Received);
        Assert.Equal("/api/biometric/captures/failure", sent.Path);
        Assert.Equal("timeout", sent.Body.GetProperty("reason").GetString());
    }

    [Fact]
    public async Task Reports_a_missing_scanner()
    {
        _scanner.Plugged = false;
        using var res = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = Guid.NewGuid(), captureToken = Token }));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        Assert.Equal("no_device", (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
        Assert.Equal("no_device", Assert.Single(_server.Received).Body.GetProperty("reason").GetString());
    }

    [Fact]
    public async Task Cancel_stops_a_waiting_capture()
    {
        _scanner.FingerAfter = null;
        var sid = Guid.NewGuid().ToString();
        var capture = _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = sid, captureToken = Token, timeoutSec = 30 }));
        for (var i = 0; i < 100 && !_coordinator.Busy; i++) await Task.Delay(10);
        using var busy = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = Guid.NewGuid(), captureToken = Token }));
        Assert.Equal(HttpStatusCode.Conflict, busy.StatusCode);

        using var cancel = await _http.SendAsync(Req(HttpMethod.Post, "cancel", new { sessionId = sid }));
        Assert.True((await cancel.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("cancelled").GetBoolean());
        using var res = await capture;
        Assert.Equal(499, (int)res.StatusCode);
        Assert.Equal("cancelled", Assert.Single(_server.Received).Body.GetProperty("reason").GetString());
    }

    [Fact]
    public async Task Passes_on_the_server_refusing_a_replayed_token()
    {
        _server.CaptureStatus = HttpStatusCode.Conflict;
        using var res = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = Guid.NewGuid(), captureToken = Token }));
        Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
        Assert.Contains("already used", (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
    }

    [Fact]
    public async Task Rejects_malformed_requests_without_touching_the_scanner()
    {
        using var res = await _http.SendAsync(Req(HttpMethod.Post, "capture", new { sessionId = "nope", captureToken = "x" }));
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.Equal(0, _scanner.Acquires);
    }

    [Fact]
    public async Task Says_when_it_is_not_paired()
    {
        _settings.Unpair();
        await using var api = new LocalApiServer(_settings, _coordinator, () => null);
        await api.StartAsync(port: 0);
        using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{api.Port}/") };
        // Unpaired: no origin is allowed at all, so even the old server's page is refused.
        using var res = await http.SendAsync(Req(HttpMethod.Get, "status"));
        Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
    }

    /// <summary>Lets several BackendClients share one handler.</summary>
    private sealed class NoDispose(HttpMessageHandler inner) : DelegatingHandler(inner)
    {
        protected override void Dispose(bool disposing) { }
    }
}
