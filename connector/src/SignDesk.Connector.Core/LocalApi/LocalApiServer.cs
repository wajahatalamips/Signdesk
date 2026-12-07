using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using SignDesk.Connector.Backend;
using SignDesk.Connector.Imaging;
using SignDesk.Connector.Scanner;
using SignDesk.Connector.Settings;

namespace SignDesk.Connector.LocalApi;

/// <summary>
/// The API the signing page calls on http://127.0.0.1:{port}. It never returns the fingerprint image to
/// the browser: the connector sends the capture straight to its paired server with the session's
/// single-use token, and the page fetches the preview from the server.
/// </summary>
public sealed partial class LocalApiServer : IAsyncDisposable
{
    public const string Version = "1.0.0";

    private readonly ConnectorSettings _settings;
    private readonly CaptureCoordinator _coordinator;
    private readonly Func<BackendClient?> _backend;
    private readonly ILogger _log;
    private WebApplication? _app;

    public LocalApiServer(ConnectorSettings settings, CaptureCoordinator coordinator, Func<BackendClient?> backend, ILogger? log = null)
    {
        _settings = settings;
        _coordinator = coordinator;
        _backend = backend;
        _log = log ?? Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
    }

    /// <summary>The port it listens on (useful when started with port 0).</summary>
    public int Port { get; private set; }

    public async Task StartAsync(int? port = null)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k =>
        {
            k.Listen(IPAddress.Loopback, port ?? _settings.Port);   // loopback only: never reachable from the network
            k.Limits.MaxRequestBodySize = 16 * 1024;
            k.AddServerHeader = false;
        });
        var app = builder.Build();
        app.Use(Guard);
        app.MapGet("/status", (Delegate)Status);
        app.MapPost("/capture", (Delegate)Capture);
        app.MapPost("/cancel", (Delegate)Cancel);
        await app.StartAsync().ConfigureAwait(false);
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        Port = new Uri(address).Port;
        _app = app;
    }

    /// <summary>Host check, origin allowlist, CORS and Private Network Access preflight.</summary>
    private async Task Guard(HttpContext ctx, Func<Task> next)
    {
        var req = ctx.Request;
        var res = ctx.Response;
        if (!OriginPolicy.IsLoopbackHost(req.Host.Value))
        {
            res.StatusCode = 421;
            return;
        }
        var origin = req.Headers.Origin.ToString();
        if (!OriginPolicy.IsAllowed(origin, _settings.AllowedOrigins()))
        {
            _log.LogWarning("Refused a request from origin {Origin}", string.IsNullOrEmpty(origin) ? "(none)" : origin);
            res.StatusCode = 403;
            await res.WriteAsJsonAsync(new { error = "This web page is not allowed to use the fingerprint scanner", code = "origin" }).ConfigureAwait(false);
            return;
        }
        res.Headers.AccessControlAllowOrigin = origin;
        res.Headers.Vary = "Origin";
        res.Headers.CacheControl = "no-store";
        if (HttpMethods.IsOptions(req.Method))
        {
            res.Headers.AccessControlAllowMethods = "GET, POST";
            res.Headers.AccessControlAllowHeaders = "Content-Type";
            res.Headers.AccessControlMaxAge = "600";
            if (req.Headers["Access-Control-Request-Private-Network"] == "true") res.Headers["Access-Control-Allow-Private-Network"] = "true";
            res.StatusCode = 204;
            return;
        }
        await next().ConfigureAwait(false);
    }

    private IResult Status()
    {
        var i = _coordinator.Info;
        return Results.Json(new
        {
            version = Version,
            paired = _settings.Paired,
            connectorId = _settings.ConnectorId,
            server = _settings.Server,
            busy = _coordinator.Busy,
            scanner = new { connected = i.Connected, model = i.Model, serial = i.Serial, width = i.Width, height = i.Height, problem = i.Problem },
        });
    }

    public sealed record CaptureRequest(string? SessionId, string? CaptureToken, int? TimeoutSec);
    public sealed record CancelRequest(string? SessionId);

    [GeneratedRegex("^[A-Za-z0-9_-]{20,100}$")]
    private static partial Regex TokenPattern();

    private static IResult Error(int status, string code, string message) => Results.Json(new { error = message, code }, statusCode: status);

    private async Task<IResult> Capture(HttpContext ctx)
    {
        CaptureRequest? body;
        try { body = await ctx.Request.ReadFromJsonAsync<CaptureRequest>(new JsonSerializerOptions(JsonSerializerDefaults.Web)).ConfigureAwait(false); }
        catch (Exception e) when (e is JsonException or InvalidOperationException or BadHttpRequestException) { body = null; }
        if (body is null || !Guid.TryParse(body.SessionId, out _) || body.CaptureToken is null || !TokenPattern().IsMatch(body.CaptureToken))
            return Error(400, "bad_request", "The capture request is incomplete");

        using var backend = _backend();
        if (backend is null) return Error(409, "not_paired", "This connector isn't paired with a SignDesk server yet. Open the connector from the tray and pair it.");

        var seconds = Math.Clamp(body.TimeoutSec ?? 30, 5, Math.Max(5, _settings.MaxCaptureSeconds));
        _log.LogInformation("Capture started for session {Session}", body.SessionId);
        var outcome = await _coordinator.CaptureAsync(body.SessionId!, TimeSpan.FromSeconds(seconds), ctx.RequestAborted).ConfigureAwait(false);

        if (outcome.Error == CaptureError.Busy) return Error(409, "busy", "The scanner is busy with another capture");
        if (!outcome.Ok)
        {
            var (reason, status) = outcome.Error switch
            {
                CaptureError.Timeout => ("timeout", 408),
                CaptureError.Cancelled => ("cancelled", 499),
                CaptureError.NoDevice => ("no_device", 503),
                _ => ("device_error", 500),
            };
            _log.LogInformation("Capture for session {Session} ended: {Reason}", body.SessionId, reason);
            // Tell the server so the page stops waiting; a failure to report doesn't change the answer.
            await backend.ReportFailureAsync(body.SessionId!, body.CaptureToken, reason, outcome.Message, CancellationToken.None).ConfigureAwait(false);
            return Error(status, reason, outcome.Message ?? "The capture did not finish");
        }

        byte[] png;
        try { png = GrayscalePng.Encode(outcome.Pixels!, outcome.Width, outcome.Height); }
        finally { Array.Clear(outcome.Pixels!); }   // drop the raw pixels as soon as they are encoded

        try
        {
            var device = outcome.Device!;
            var sent = await backend.SubmitCaptureAsync(body.SessionId!, body.CaptureToken, png, outcome.Width, outcome.Height,
                device.Model ?? "Fingerprint scanner", device.Serial, CancellationToken.None).ConfigureAwait(false);
            if (!sent.Ok)
            {
                _log.LogWarning("The server refused the capture for session {Session}: {Status} {Error}", body.SessionId, sent.Status, sent.Error);
                return Error(sent.Status == 0 ? 502 : sent.Status, "server", sent.Error ?? "The SignDesk server refused the capture");
            }
            var sha = sent.Body is { } b && b.TryGetProperty("imageSha256", out var s) ? s.GetString() : null;
            _log.LogInformation("Capture for session {Session} delivered ({Width}x{Height})", body.SessionId, outcome.Width, outcome.Height);
            return Results.Json(new { ok = true, imageSha256 = sha, width = outcome.Width, height = outcome.Height });
        }
        finally
        {
            Array.Clear(png);   // the connector keeps no copy
        }
    }

    private async Task<IResult> Cancel(HttpContext ctx)
    {
        CancelRequest? body;
        try { body = await ctx.Request.ReadFromJsonAsync<CancelRequest>(new JsonSerializerOptions(JsonSerializerDefaults.Web)).ConfigureAwait(false); }
        catch (Exception e) when (e is JsonException or InvalidOperationException or BadHttpRequestException) { body = null; }
        if (body is null || !Guid.TryParse(body.SessionId, out _)) return Error(400, "bad_request", "Which capture should be cancelled?");
        return Results.Json(new { cancelled = _coordinator.Cancel(body.SessionId) });
    }

    public async ValueTask DisposeAsync()
    {
        if (_app is not null)
        {
            await _app.StopAsync().ConfigureAwait(false);
            await _app.DisposeAsync().ConfigureAwait(false);
        }
    }
}
