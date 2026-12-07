using System.Buffers.Binary;
using System.IO.Compression;
using System.Text;
using SignDesk.Connector.Backend;
using SignDesk.Connector.Imaging;
using SignDesk.Connector.LocalApi;
using SignDesk.Connector.Scanner;
using SignDesk.Connector.Settings;

namespace SignDesk.Connector.Tests;

public class GrayscalePngTests
{
    [Fact]
    public void Encodes_an_8bit_greyscale_png_that_decodes_to_the_same_pixels()
    {
        const int w = 37, h = 23;
        var pixels = FakeScanner.Gradient(w, h);
        var png = GrayscalePng.Encode(pixels, w, h);

        Assert.Equal(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }, png[..8]);
        var chunks = ReadChunks(png);
        Assert.Equal(new[] { "IHDR", "IDAT", "IEND" }, chunks.Select(c => c.Type));
        var ihdr = chunks[0].Data;
        Assert.Equal(w, BinaryPrimitives.ReadInt32BigEndian(ihdr));
        Assert.Equal(h, BinaryPrimitives.ReadInt32BigEndian(ihdr.AsSpan(4)));
        Assert.Equal(8, ihdr[8]);   // bit depth
        Assert.Equal(0, ihdr[9]);   // colour type: greyscale

        using var z = new ZLibStream(new MemoryStream(chunks[1].Data), CompressionMode.Decompress);
        using var raw = new MemoryStream();
        z.CopyTo(raw);
        var bytes = raw.ToArray();
        Assert.Equal((w + 1) * h, bytes.Length);
        for (var y = 0; y < h; y++)
        {
            Assert.Equal(0, bytes[y * (w + 1)]);   // filter: none
            Assert.Equal(pixels.AsSpan(y * w, w).ToArray(), bytes.AsSpan(y * (w + 1) + 1, w).ToArray());
        }
    }

    [Fact]
    public void Crc_matches_the_png_specification()
    {
        // CRC of the IEND chunk type is the well-known AE 42 60 82.
        Assert.Equal(0xAE426082u, GrayscalePng.Crc32(0xFFFFFFFFu, "IEND"u8) ^ 0xFFFFFFFFu);
    }

    [Fact]
    public void Rejects_a_buffer_of_the_wrong_size()
    {
        Assert.Throws<ArgumentException>(() => GrayscalePng.Encode(new byte[10], 4, 4));
        Assert.Throws<ArgumentOutOfRangeException>(() => GrayscalePng.Encode(Array.Empty<byte>(), 0, 4));
    }

    private static List<(string Type, byte[] Data)> ReadChunks(byte[] png)
    {
        var list = new List<(string, byte[])>();
        var i = 8;
        while (i < png.Length)
        {
            var len = BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(i));
            var type = Encoding.ASCII.GetString(png, i + 4, 4);
            var data = png.AsSpan(i + 8, len).ToArray();
            var crc = BinaryPrimitives.ReadUInt32BigEndian(png.AsSpan(i + 8 + len));
            Assert.Equal(GrayscalePng.Crc32(GrayscalePng.Crc32(0xFFFFFFFFu, png.AsSpan(i + 4, 4)), data) ^ 0xFFFFFFFFu, crc);
            list.Add((type, data));
            i += 12 + len;
        }
        return list;
    }
}

public class RequestSignerTests
{
    // Vectors produced by the server's own signingString()/hmac() (server/src/services/biometric.js).
    private const string Secret = "k3Y_examplE-secret-0123456789abcdefABCDEF";

    [Fact]
    public void Matches_the_server_for_a_post_with_a_body()
    {
        var body = Encoding.UTF8.GetBytes("{\"sessionId\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"reason\":\"timeout\"}");
        Assert.Equal("1765000000\nPOST\n/api/biometric/captures/failure\nb7452f767d9b870a69e660a0990c477287584928289bc5732ddfbcbb2879c177",
            RequestSigner.SigningString(1765000000, "post", "/api/biometric/captures/failure", body));
        Assert.Equal("50b90af354f79e82a00b81113b6cba8b6e88765fb0425741d3c9ffe3296c17b2",
            RequestSigner.Sign(Secret, 1765000000, "post", "/api/biometric/captures/failure", body));
    }

    [Fact]
    public void Matches_the_server_for_a_get_without_a_body()
    {
        Assert.Equal("d861f1273692ca2eb6f8fdd1b62e8e4faa05b05200db33f9d59b2e88a54a7542",
            RequestSigner.Sign(Secret, 1765000000, "GET", "/api/biometric/connector", ReadOnlySpan<byte>.Empty));
    }
}

public class PairingTests
{
    private static string Encode(string json) => Convert.ToBase64String(Encoding.UTF8.GetBytes(json)).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    [Fact]
    public void Parses_a_code_from_the_admin_page()
    {
        var id = Guid.NewGuid().ToString();
        var p = PairingCode.Parse("  " + Encode($"{{\"v\":1,\"server\":\"https://sign.example.test/\",\"id\":\"{id}\",\"secret\":\"{new string('a', 43)}\"}}") + "\n");
        Assert.Equal("https://sign.example.test", p.Server);
        Assert.Equal(id, p.Id);
    }

    [Theory]
    [InlineData("not a code at all, sorry")]
    [InlineData("{\"v\":2,\"server\":\"https://x.test\",\"id\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"secret\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}")]
    [InlineData("{\"v\":1,\"server\":\"ftp://x.test\",\"id\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"secret\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}")]
    [InlineData("{\"v\":1,\"server\":\"https://x.test\",\"id\":\"nope\",\"secret\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}")]
    [InlineData("{\"v\":1,\"server\":\"https://x.test\",\"id\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"secret\":\"short\"}")]
    public void Rejects_bad_codes(string input)
    {
        var code = input.StartsWith('{') ? Encode(input) : input;
        Assert.Throws<FormatException>(() => PairingCode.Parse(code));
    }

    [Fact]
    public void Settings_keep_the_key_encrypted_and_round_trip()
    {
        var path = Path.Combine(Path.GetTempPath(), $"signdesk-connector-test-{Guid.NewGuid():N}.json");
        try
        {
            var s = new ConnectorSettings();
            var secret = new string('s', 43);
            s.Pair(new PairingCode(1, "https://sign.example.test", Guid.NewGuid().ToString(), secret));
            s.ExtraOrigins.Add("http://10.0.0.5:5173/");
            s.Save(path);
            Assert.DoesNotContain(secret, File.ReadAllText(path));
            var back = ConnectorSettings.Load(path);
            Assert.True(back.Paired);
            Assert.Equal(secret, back.GetSecret());
            Assert.Equal(new[] { "https://sign.example.test", "http://10.0.0.5:5173" }, back.AllowedOrigins());
        }
        finally { File.Delete(path); }
    }
}

public class OriginPolicyTests
{
    private static readonly string[] Allowed = { "https://sign.example.test", "http://10.0.0.5:5173" };

    [Theory]
    [InlineData("https://sign.example.test", true)]
    [InlineData("https://SIGN.example.test", true)]
    [InlineData("http://10.0.0.5:5173", true)]
    [InlineData("http://sign.example.test", false)]          // scheme differs
    [InlineData("https://sign.example.test:8443", false)]    // port differs
    [InlineData("https://sign.example.test.evil.test", false)]
    [InlineData("null", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Allows_only_exact_origins(string? origin, bool ok) => Assert.Equal(ok, OriginPolicy.IsAllowed(origin, Allowed));

    [Theory]
    [InlineData("127.0.0.1:52181", true)]
    [InlineData("localhost:52181", true)]
    [InlineData("[::1]:52181", true)]
    [InlineData("rebind.evil.test:52181", false)]
    [InlineData("10.0.0.5:52181", false)]
    [InlineData("", false)]
    public void Answers_only_loopback_hosts(string host, bool ok) => Assert.Equal(ok, OriginPolicy.IsLoopbackHost(host));
}

public class CaptureCoordinatorTests
{
    private static CaptureCoordinator Make(FakeScanner s) => new(s, TimeSpan.FromMilliseconds(10), TimeSpan.FromMilliseconds(50));

    [Fact]
    public async Task Returns_the_image_once_a_finger_is_read()
    {
        var s = new FakeScanner { FingerAfter = 3 };
        using var c = Make(s);
        var r = await c.CaptureAsync("s1", TimeSpan.FromSeconds(5));
        Assert.True(r.Ok);
        Assert.Equal(s.Width * s.Height, r.Pixels!.Length);
        Assert.Equal("TEST-0001", r.Device!.Serial);
        Assert.False(c.Busy);
    }

    [Fact]
    public async Task Reports_no_device_when_nothing_is_plugged_in()
    {
        using var c = Make(new FakeScanner { Plugged = false });
        var r = await c.CaptureAsync("s1", TimeSpan.FromSeconds(1));
        Assert.Equal(CaptureError.NoDevice, r.Error);
        Assert.Null(r.Pixels);
    }

    [Fact]
    public async Task Times_out_when_no_finger_is_placed()
    {
        using var c = Make(new FakeScanner { FingerAfter = null });
        var r = await c.CaptureAsync("s1", TimeSpan.FromMilliseconds(150));
        Assert.Equal(CaptureError.Timeout, r.Error);
        Assert.Null(r.Pixels);
    }

    [Fact]
    public async Task Allows_one_capture_at_a_time()
    {
        using var c = Make(new FakeScanner { FingerAfter = null });
        var first = c.CaptureAsync("s1", TimeSpan.FromSeconds(5));
        await Task.Delay(50);
        var second = await c.CaptureAsync("s2", TimeSpan.FromSeconds(5));
        Assert.Equal(CaptureError.Busy, second.Error);
        Assert.True(c.Busy);
        Assert.False(c.Cancel("s2"));   // can't cancel someone else's capture
        Assert.True(c.Cancel("s1"));
        Assert.Equal(CaptureError.Cancelled, (await first).Error);
        Assert.False(c.Busy);
        // and the scanner is free again
        var third = c.CaptureAsync("s3", TimeSpan.FromMilliseconds(100));
        Assert.Equal(CaptureError.Timeout, (await third).Error);
    }

    [Fact]
    public async Task Cancels_when_the_caller_goes_away()
    {
        using var c = Make(new FakeScanner { FingerAfter = null });
        using var cts = new CancellationTokenSource(100);
        var r = await c.CaptureAsync("s1", TimeSpan.FromSeconds(5), cts.Token);
        Assert.Equal(CaptureError.Cancelled, r.Error);
    }

    [Fact]
    public async Task Reports_an_unplugged_scanner_and_reconnects_when_it_returns()
    {
        var s = new FakeScanner { FingerAfter = null, UnplugAt = 2 };
        using var c = Make(s);
        var changes = new List<bool>();
        c.StatusChanged += i => { lock (changes) changes.Add(i.Connected); };

        var r = await c.CaptureAsync("s1", TimeSpan.FromSeconds(5));
        Assert.Equal(CaptureError.NoDevice, r.Error);
        Assert.False(c.Info.Connected);

        s.Plugged = true;   // plugged back in: the monitor notices without a capture
        for (var i = 0; i < 100 && !c.Info.Connected; i++) await Task.Delay(20);
        Assert.True(c.Info.Connected);
        lock (changes) Assert.Contains(true, changes);

        s.FingerAfter = s.Acquires + 1;
        Assert.True((await c.CaptureAsync("s2", TimeSpan.FromSeconds(5))).Ok);
    }

    [Fact]
    public void Disposing_releases_the_scanner()
    {
        var s = new FakeScanner();
        new CaptureCoordinator(s).Dispose();
        Assert.True(s.Disposed);
    }
}
