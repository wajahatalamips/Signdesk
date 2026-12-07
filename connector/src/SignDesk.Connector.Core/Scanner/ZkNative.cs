using System.Runtime.InteropServices;

namespace SignDesk.Connector.Scanner;

/// <summary>
/// P/Invoke bindings for libzkfp.dll, the native library of the ZKTeco ZKFinger SDK for Windows
/// (installed by the ZKFinger SDK / ZK9500 driver setup into System32, or copied next to the exe).
///
/// VERIFY AGAINST YOUR SDK: these signatures follow libzkfp.h of ZKFinger SDK 5.x and the SDK's C#
/// sample (libzkfpcsharp). Names, parameter codes and error codes must be checked against the header
/// shipped with your SDK version, and confirmed with the POC (SignDesk.Connector.Poc) on a real ZK9500
/// before production use. Nothing in this project has been run against physical hardware yet.
/// </summary>
internal static class ZkNative
{
    private const string Dll = "libzkfp.dll";

    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)] public static extern int ZKFPM_Init();
    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)] public static extern int ZKFPM_Terminate();
    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)] public static extern int ZKFPM_GetDeviceCount();
    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)] public static extern IntPtr ZKFPM_OpenDevice(int index);
    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)] public static extern int ZKFPM_CloseDevice(IntPtr handle);

    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)]
    public static extern int ZKFPM_GetParameters(IntPtr handle, int paramCode, byte[] value, ref uint size);

    /// <summary>Reads one raw greyscale image (width × height bytes). 0 = image read; otherwise no finger yet or an error.</summary>
    [DllImport(Dll, CallingConvention = CallingConvention.StdCall)]
    public static extern int ZKFPM_AcquireFingerprintImage(IntPtr handle, byte[] image, uint size);

    // Parameter codes (ZKFinger SDK documentation, "GetParameters").
    public const int ParamWidth = 1;
    public const int ParamHeight = 2;
    public const int ParamVendor = 1101;
    public const int ParamProductName = 1102;
    public const int ParamSerialNumber = 1103;

    // Return codes (libzkfperrdef.h).
    public const int Ok = 0;
    public const int AlreadyInit = 1;
    public const int ErrInitLib = -1;
    public const int ErrInit = -2;
    public const int ErrNoDevice = -3;
    public const int ErrNotSupport = -4;
    public const int ErrInvalidParam = -5;
    public const int ErrOpen = -6;
    public const int ErrInvalidHandle = -7;
    public const int ErrCapture = -8;      // no finger image this time
    public const int ErrBusy = -12;
    public const int ErrNotOpened = -23;
    public const int ErrNotInit = -24;

    /// <summary>Codes after which the device handle is unusable and must be reopened.</summary>
    public static bool MeansDeviceLost(int code) =>
        code is ErrNoDevice or ErrOpen or ErrInvalidHandle or ErrNotOpened or ErrNotInit or ErrInitLib or ErrInit;

    public static string Describe(int code) => code switch
    {
        Ok => "OK",
        AlreadyInit => "already initialised",
        ErrInitLib => "the SDK library could not be loaded",
        ErrInit => "the SDK failed to initialise",
        ErrNoDevice => "no scanner connected",
        ErrNotSupport => "not supported",
        ErrInvalidParam => "invalid parameter",
        ErrOpen => "the scanner could not be opened",
        ErrInvalidHandle => "invalid scanner handle",
        ErrCapture => "no finger image",
        ErrBusy => "the scanner is busy",
        ErrNotOpened => "the scanner is not open",
        ErrNotInit => "the SDK is not initialised",
        _ => $"error {code}",
    };
}
