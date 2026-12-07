using System.Runtime.InteropServices;
using SignDesk.Connector.Imaging;
using SignDesk.Connector.Scanner;

// SignDesk scanner check: the proof of concept to run on a PC with a real ZK9500 before rolling out the
// connector. It only talks to the scanner (no server, no network) and saves one capture as a PNG
// that the person running it can look at and then delete.
//
//   SignDeskScannerCheck.exe [output.png] [--timeout 30]

var output = args.FirstOrDefault(a => !a.StartsWith("--")) ?? Path.Combine(Environment.CurrentDirectory, "scanner-check.png");
var timeout = 30;
var t = Array.IndexOf(args, "--timeout");
if (t >= 0 && t + 1 < args.Length && int.TryParse(args[t + 1], out var parsed)) timeout = Math.Clamp(parsed, 5, 120);

Console.WriteLine("SignDesk scanner check");
Console.WriteLine($"  Process: {(Environment.Is64BitProcess ? "64-bit" : "32-bit")}, {RuntimeInformation.OSDescription}");

if (!NativeLibrary.TryLoad("libzkfp.dll", typeof(ZkFingerprintScanner).Assembly, null, out var lib))
{
    Console.WriteLine("FAIL  libzkfp.dll could not be loaded.");
    Console.WriteLine("      Install the ZKFinger SDK (64-bit) / ZK9500 driver from ZKTeco, or copy libzkfp.dll next to this program.");
    return 2;
}
NativeLibrary.Free(lib);
Console.WriteLine("OK    libzkfp.dll loaded");

int count;
try
{
    var rc = ZkNative.ZKFPM_Init();
    Console.WriteLine($"{(rc is ZkNative.Ok or ZkNative.AlreadyInit ? "OK  " : "FAIL")}  ZKFPM_Init -> {rc} ({ZkNative.Describe(rc)})");
    if (rc is not (ZkNative.Ok or ZkNative.AlreadyInit)) return 3;
    count = ZkNative.ZKFPM_GetDeviceCount();
    Console.WriteLine($"{(count > 0 ? "OK  " : "FAIL")}  ZKFPM_GetDeviceCount -> {count}");
}
finally
{
    ZkNative.ZKFPM_Terminate();
}
if (count <= 0)
{
    Console.WriteLine("      No scanner found. Check the USB cable, and that Device Manager shows the scanner without a warning.");
    return 4;
}

using var scanner = new ZkFingerprintScanner();
var info = scanner.Connect();
if (!info.Connected)
{
    Console.WriteLine($"FAIL  Open scanner: {info.Problem}");
    return 5;
}
Console.WriteLine($"OK    Opened: {info.Model}, serial {info.Serial ?? "(not reported)"}, image {info.Width} x {info.Height}");

using var coordinator = new CaptureCoordinator(scanner);
using var cts = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };
Console.WriteLine($"..    Place a finger on the scanner (waiting up to {timeout} s, Ctrl+C to cancel)");
var started = DateTime.UtcNow;
var r = await coordinator.CaptureAsync("poc", TimeSpan.FromSeconds(timeout), cts.Token);
if (!r.Ok)
{
    Console.WriteLine($"FAIL  Capture: {r.Error} - {r.Message}");
    return r.Error == CaptureError.Timeout ? 6 : 7;
}
var pixels = r.Pixels!;
var nonBlank = pixels.Count(p => p < 200);
Console.WriteLine($"OK    Captured {r.Width} x {r.Height} in {(DateTime.UtcNow - started).TotalSeconds:0.0} s; {100.0 * nonBlank / pixels.Length:0.0}% dark pixels");
if (nonBlank == 0) Console.WriteLine("WARN  The image is blank; the SDK may need a different image call on this model.");

var png = GrayscalePng.Encode(pixels, r.Width, r.Height);
Array.Clear(pixels);
File.WriteAllBytes(output, png);
Console.WriteLine($"OK    Saved {output} ({png.Length:N0} bytes). Open it to check the impression, then delete it.");

Console.WriteLine("..    Unplug the scanner within 15 s to test disconnect detection (or press Ctrl+C to skip)");
var gone = false;
for (var i = 0; i < 15 && !cts.IsCancellationRequested; i++)
{
    await Task.Delay(1000);
    if (!coordinator.Info.Connected) { gone = true; break; }   // the coordinator's monitor probes every 3 s
}
Console.WriteLine(gone ? "OK    Disconnect detected" : "SKIP  Disconnect not tested");
return 0;
