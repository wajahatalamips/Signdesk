using SignDesk.Connector.Scanner;

namespace SignDesk.Connector.Tests;

/// <summary>
/// A synthetic scanner for tests: no hardware, no SDK. The image it "reads" is a generated gradient,
/// clearly not a fingerprint, and the tests never present it as one.
/// </summary>
internal sealed class FakeScanner : IFingerprintScanner
{
    public bool Plugged { get; set; } = true;
    /// <summary>Number of TryAcquire calls before a finger "arrives" (null = never).</summary>
    public int? FingerAfter { get; set; } = 2;
    /// <summary>Unplug the scanner on this TryAcquire call.</summary>
    public int? UnplugAt { get; set; }
    public int Width { get; set; } = 40;
    public int Height { get; set; } = 30;
    public int Acquires { get; private set; }
    public int Connects { get; private set; }
    public bool Disposed { get; private set; }

    public ScannerInfo Info { get; private set; } = ScannerInfo.Disconnected();

    public ScannerInfo Connect()
    {
        Connects++;
        Info = Plugged ? new ScannerInfo(true, "Test scanner", "TEST-0001", Width, Height, null) : ScannerInfo.Disconnected("No fingerprint scanner found");
        return Info;
    }

    public ScannerInfo Probe()
    {
        if (Info.Connected && !Plugged) Info = ScannerInfo.Disconnected("The scanner was disconnected");
        else if (!Info.Connected && Plugged) Connect();
        return Info;
    }

    public AcquireResult TryAcquire()
    {
        Acquires++;
        if (UnplugAt == Acquires) { Plugged = false; Info = ScannerInfo.Disconnected("The scanner was disconnected"); return AcquireResult.Lost(-7); }
        if (FingerAfter is null || Acquires <= FingerAfter) return AcquireResult.NoFinger;
        return new AcquireResult(AcquireStatus.Image, Gradient(Width, Height), Width, Height);
    }

    public static byte[] Gradient(int w, int h)
    {
        var p = new byte[w * h];
        for (var y = 0; y < h; y++)
            for (var x = 0; x < w; x++) p[y * w + x] = (byte)((x * 255 / Math.Max(1, w - 1) + y * 3) & 0xFF);
        return p;
    }

    public void Disconnect() => Info = ScannerInfo.Disconnected();
    public void Dispose() { Disposed = true; Disconnect(); }
}
