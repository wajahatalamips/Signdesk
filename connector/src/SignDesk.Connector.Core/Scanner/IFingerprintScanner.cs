namespace SignDesk.Connector.Scanner;

/// <summary>What the connector knows about the scanner right now.</summary>
public sealed record ScannerInfo(bool Connected, string? Model, string? Serial, int Width, int Height, string? Problem)
{
    public static ScannerInfo Disconnected(string? problem = null) => new(false, null, null, 0, 0, problem);
}

public enum AcquireStatus
{
    /// <summary>A finger image was read.</summary>
    Image,
    /// <summary>No finger on the sensor yet; poll again.</summary>
    NoFinger,
    /// <summary>The scanner is gone (unplugged, driver error); reconnect before trying again.</summary>
    Disconnected,
}

public sealed record AcquireResult(AcquireStatus Status, byte[]? Pixels = null, int Width = 0, int Height = 0, int NativeCode = 0)
{
    public static readonly AcquireResult NoFinger = new(AcquireStatus.NoFinger);
    public static AcquireResult Lost(int code) => new(AcquireStatus.Disconnected, NativeCode: code);
}

/// <summary>
/// A fingerprint scanner that returns raw 8-bit greyscale images. Implementations are called from one
/// thread at a time (the <see cref="CaptureCoordinator"/> serialises access).
/// </summary>
public interface IFingerprintScanner : IDisposable
{
    ScannerInfo Info { get; }

    /// <summary>Open the scanner if it isn't open (or re-open it after a disconnect). Returns the new state.</summary>
    ScannerInfo Connect();

    /// <summary>Check that an open scanner still answers; closes it if not.</summary>
    ScannerInfo Probe();

    /// <summary>Try once to read a finger image. Does not wait for a finger.</summary>
    AcquireResult TryAcquire();

    /// <summary>Close the scanner and release the SDK.</summary>
    void Disconnect();
}
