namespace SignDesk.Connector.Scanner;

public enum CaptureError { None, Busy, NoDevice, Timeout, Cancelled, DeviceError }

public sealed record CaptureOutcome(CaptureError Error, byte[]? Pixels = null, int Width = 0, int Height = 0, ScannerInfo? Device = null, string? Message = null)
{
    public bool Ok => Error == CaptureError.None;
}

/// <summary>
/// Owns the scanner: one capture at a time, timeouts, cancellation, and a background monitor that
/// notices when the scanner is unplugged or plugged back in. All scanner calls go through one lock.
/// </summary>
public sealed class CaptureCoordinator : IDisposable
{
    private readonly IFingerprintScanner _scanner;
    private readonly SemaphoreSlim _device = new(1, 1);
    private readonly TimeSpan _pollInterval;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _monitor;
    private int _busy;
    private CancellationTokenSource? _current;
    private string? _currentSession;

    public event Action<ScannerInfo>? StatusChanged;

    public CaptureCoordinator(IFingerprintScanner scanner, TimeSpan? pollInterval = null, TimeSpan? monitorInterval = null)
    {
        _scanner = scanner;
        _pollInterval = pollInterval ?? TimeSpan.FromMilliseconds(150);
        _monitor = Task.Run(() => MonitorAsync(monitorInterval ?? TimeSpan.FromSeconds(3), _stop.Token));
    }

    public ScannerInfo Info => _scanner.Info;
    public bool Busy => Volatile.Read(ref _busy) == 1;

    /// <summary>
    /// Wait for a finger and return the image. Fails fast with Busy if a capture is already running.
    /// </summary>
    public async Task<CaptureOutcome> CaptureAsync(string sessionId, TimeSpan timeout, CancellationToken cancel = default)
    {
        if (Interlocked.CompareExchange(ref _busy, 1, 0) != 0) return new CaptureOutcome(CaptureError.Busy, Message: "Another capture is in progress");
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancel, _stop.Token);
        _current = cts;
        _currentSession = sessionId;
        var deadline = DateTime.UtcNow + timeout;
        try
        {
            await _device.WaitAsync(cts.Token).ConfigureAwait(false);
            try
            {
                var before = _scanner.Info;
                var info = _scanner.Connect();
                if (info.Connected != before.Connected) StatusChanged?.Invoke(info);
                if (!info.Connected) return new CaptureOutcome(CaptureError.NoDevice, Message: info.Problem ?? "No fingerprint scanner connected");

                while (true)
                {
                    cts.Token.ThrowIfCancellationRequested();
                    if (DateTime.UtcNow >= deadline) return new CaptureOutcome(CaptureError.Timeout, Device: info, Message: "No finger was placed on the scanner in time");
                    var r = _scanner.TryAcquire();
                    switch (r.Status)
                    {
                        case AcquireStatus.Image:
                            return new CaptureOutcome(CaptureError.None, r.Pixels, r.Width, r.Height, info);
                        case AcquireStatus.Disconnected:
                            StatusChanged?.Invoke(_scanner.Info);
                            return new CaptureOutcome(CaptureError.NoDevice, Message: _scanner.Info.Problem ?? "The scanner was disconnected");
                    }
                    await Task.Delay(_pollInterval, cts.Token).ConfigureAwait(false);
                }
            }
            finally
            {
                _device.Release();
            }
        }
        catch (OperationCanceledException)
        {
            return new CaptureOutcome(CaptureError.Cancelled, Message: "The capture was cancelled");
        }
        catch (Exception e)
        {
            return new CaptureOutcome(CaptureError.DeviceError, Message: e.Message);
        }
        finally
        {
            _current = null;
            _currentSession = null;
            Volatile.Write(ref _busy, 0);
        }
    }

    /// <summary>Cancel the running capture (only if it belongs to this session, when one is given).</summary>
    public bool Cancel(string? sessionId = null)
    {
        var cts = _current;
        if (cts is null || (sessionId is not null && sessionId != _currentSession)) return false;
        try { cts.Cancel(); } catch (ObjectDisposedException) { return false; }
        return true;
    }

    private async Task MonitorAsync(TimeSpan every, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                // Skip while a capture holds the scanner.
                if (await _device.WaitAsync(0, stop).ConfigureAwait(false))
                {
                    try
                    {
                        var before = _scanner.Info;
                        var now = _scanner.Probe();   // reconnects when disconnected, detects unplugging when connected
                        if (now.Connected != before.Connected || now.Serial != before.Serial) StatusChanged?.Invoke(now);
                    }
                    finally { _device.Release(); }
                }
                await Task.Delay(every, stop).ConfigureAwait(false);
            }
            catch (OperationCanceledException) { break; }
            catch { /* keep monitoring; the next probe reports the problem */ }
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        try { _monitor.Wait(TimeSpan.FromSeconds(2)); } catch { /* stopping */ }
        _device.Wait(TimeSpan.FromSeconds(2));
        _scanner.Dispose();
        _stop.Dispose();
    }
}
