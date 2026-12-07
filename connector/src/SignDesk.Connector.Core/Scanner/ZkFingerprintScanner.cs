using System.Text;

namespace SignDesk.Connector.Scanner;

/// <summary>
/// ZKTeco ZK9500 (and other ZKFinger SDK scanners) through libzkfp.dll. Uses the first scanner found.
/// The ZKFinger C API has no hot-plug callback, so disconnection is detected when a call reports a
/// lost device (or a probe fails) and reconnection is done by re-initialising the SDK.
/// Not thread-safe: the CaptureCoordinator serialises all calls.
/// </summary>
public sealed class ZkFingerprintScanner : IFingerprintScanner
{
    private IntPtr _handle = IntPtr.Zero;
    private bool _initialised;
    private byte[] _buffer = Array.Empty<byte>();

    public ScannerInfo Info { get; private set; } = ScannerInfo.Disconnected();

    public ScannerInfo Connect()
    {
        if (_handle != IntPtr.Zero) return Info;
        try
        {
            if (!_initialised)
            {
                var rc = ZkNative.ZKFPM_Init();
                if (rc != ZkNative.Ok && rc != ZkNative.AlreadyInit) return Info = ScannerInfo.Disconnected($"Scanner SDK: {ZkNative.Describe(rc)}");
                _initialised = true;
            }
            var count = ZkNative.ZKFPM_GetDeviceCount();
            if (count <= 0)
            {
                // The device list is read at Init; re-initialise next time so a newly plugged scanner is seen.
                Release();
                return Info = ScannerInfo.Disconnected("No fingerprint scanner connected");
            }
            _handle = ZkNative.ZKFPM_OpenDevice(0);
            if (_handle == IntPtr.Zero)
            {
                Release();
                return Info = ScannerInfo.Disconnected("The scanner could not be opened (is another program using it?)");
            }
            var width = ReadInt(ZkNative.ParamWidth);
            var height = ReadInt(ZkNative.ParamHeight);
            if (width <= 0 || height <= 0)
            {
                Release();
                return Info = ScannerInfo.Disconnected("The scanner did not report its image size");
            }
            _buffer = new byte[width * height];
            var product = ReadText(ZkNative.ParamProductName);
            var vendor = ReadText(ZkNative.ParamVendor);
            var model = string.Join(' ', new[] { vendor, product }.Where(s => !string.IsNullOrWhiteSpace(s)));
            return Info = new ScannerInfo(true, string.IsNullOrWhiteSpace(model) ? "ZKTeco scanner" : model, ReadText(ZkNative.ParamSerialNumber), width, height, null);
        }
        catch (DllNotFoundException)
        {
            Release();
            return Info = ScannerInfo.Disconnected("libzkfp.dll not found: install the ZKFinger SDK / ZK9500 driver");
        }
        catch (BadImageFormatException)
        {
            Release();
            return Info = ScannerInfo.Disconnected("libzkfp.dll is 32-bit; install the 64-bit ZKFinger SDK");
        }
    }

    public ScannerInfo Probe()
    {
        if (_handle == IntPtr.Zero) return Connect();
        // A cheap call that fails once the device is unplugged.
        uint size = 4;
        var buf = new byte[4];
        var rc = ZkNative.ZKFPM_GetParameters(_handle, ZkNative.ParamWidth, buf, ref size);
        if (rc != ZkNative.Ok)
        {
            Release();
            Info = ScannerInfo.Disconnected($"Scanner disconnected ({ZkNative.Describe(rc)})");
        }
        return Info;
    }

    public AcquireResult TryAcquire()
    {
        if (_handle == IntPtr.Zero) return AcquireResult.Lost(ZkNative.ErrNotOpened);
        var rc = ZkNative.ZKFPM_AcquireFingerprintImage(_handle, _buffer, (uint)_buffer.Length);
        if (rc == ZkNative.Ok)
        {
            var copy = (byte[])_buffer.Clone();
            Array.Clear(_buffer);   // don't leave the impression in the driver buffer
            return new AcquireResult(AcquireStatus.Image, copy, Info.Width, Info.Height);
        }
        if (ZkNative.MeansDeviceLost(rc))
        {
            Release();
            Info = ScannerInfo.Disconnected($"Scanner disconnected ({ZkNative.Describe(rc)})");
            return AcquireResult.Lost(rc);
        }
        return AcquireResult.NoFinger;
    }

    public void Disconnect()
    {
        Release();
        Info = ScannerInfo.Disconnected();
    }

    public void Dispose() => Release();

    private void Release()
    {
        if (_handle != IntPtr.Zero)
        {
            try { ZkNative.ZKFPM_CloseDevice(_handle); } catch { /* already gone */ }
            _handle = IntPtr.Zero;
        }
        if (_initialised)
        {
            try { ZkNative.ZKFPM_Terminate(); } catch { /* already gone */ }
            _initialised = false;
        }
        if (_buffer.Length > 0) Array.Clear(_buffer);
    }

    private int ReadInt(int code)
    {
        var buf = new byte[4];
        uint size = 4;
        return ZkNative.ZKFPM_GetParameters(_handle, code, buf, ref size) == ZkNative.Ok ? BitConverter.ToInt32(buf, 0) : 0;
    }

    private string? ReadText(int code)
    {
        var buf = new byte[64];
        uint size = (uint)buf.Length;
        if (ZkNative.ZKFPM_GetParameters(_handle, code, buf, ref size) != ZkNative.Ok) return null;
        var text = Encoding.ASCII.GetString(buf, 0, (int)Math.Min(size, (uint)buf.Length)).TrimEnd('\0', ' ');
        return text.Length == 0 ? null : text;
    }
}
