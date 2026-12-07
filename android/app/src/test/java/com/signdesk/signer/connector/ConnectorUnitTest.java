package com.signdesk.signer.connector;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

public class ConnectorUnitTest {

    // Same vectors as the Windows connector's tests, produced by the server's signingString()/hmac().
    private static final String SECRET = "k3Y_examplE-secret-0123456789abcdefABCDEF";

    @Test
    public void signsAPostLikeTheServer() {
        byte[] body = "{\"sessionId\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"reason\":\"timeout\"}".getBytes(StandardCharsets.UTF_8);
        assertEquals("1765000000\nPOST\n/api/biometric/captures/failure\nb7452f767d9b870a69e660a0990c477287584928289bc5732ddfbcbb2879c177",
                RequestSigner.signingString(1765000000L, "post", "/api/biometric/captures/failure", body));
        assertEquals("50b90af354f79e82a00b81113b6cba8b6e88765fb0425741d3c9ffe3296c17b2",
                RequestSigner.sign(SECRET, 1765000000L, "post", "/api/biometric/captures/failure", body));
    }

    @Test
    public void signsAGetLikeTheServer() {
        assertEquals("d861f1273692ca2eb6f8fdd1b62e8e4faa05b05200db33f9d59b2e88a54a7542",
                RequestSigner.sign(SECRET, 1765000000L, "GET", "/api/biometric/connector", new byte[0]));
    }

    @Test
    public void encodesAGreyscalePngThatDecodesToTheSamePixels() throws Exception {
        int w = 37, h = 23;
        byte[] px = new byte[w * h];
        for (int i = 0; i < px.length; i++) px[i] = (byte) (i * 7);
        byte[] png = GrayscalePng.encode(px, w, h);
        assertEquals(0, png[25]);   // IHDR colour type: greyscale
        assertEquals(8, png[24]);   // bit depth 8
        PngTestDecoder img = PngTestDecoder.decode(png);
        assertEquals(0, img.colorType);
        assertEquals(8, img.bitDepth);
        assertEquals(w, img.width);
        assertEquals(h, img.height);
        assertArrayEquals(px, img.pixels);
    }

    @Test
    public void refusesShortImageData() {
        assertThrows(IllegalArgumentException.class, () -> GrayscalePng.encode(new byte[10], 4, 4));
    }

    private static String code(String json) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(json.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void parsesAPairingCode() {
        PairingCode c = PairingCode.parse("  " + code("{\"v\":1,\"server\":\"https://sign.example.com\",\"id\":\"3F2B8F8E-1C1D-4A57-9A43-6F1E2B7C9D10\",\"secret\":\"" + SECRET + "\"}") + "\n");
        assertEquals("3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10", c.connectorId);
        assertEquals(SECRET, c.secret);
        assertEquals("https://sign.example.com", c.server);
    }

    @Test
    public void rejectsBadPairingCodes() {
        assertThrows(IllegalArgumentException.class, () -> PairingCode.parse(""));
        assertThrows(IllegalArgumentException.class, () -> PairingCode.parse("not a code!"));
        assertThrows(IllegalArgumentException.class, () -> PairingCode.parse(code("{\"v\":2,\"server\":\"https://x\",\"id\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"secret\":\"" + SECRET + "\"}")));
        assertThrows(IllegalArgumentException.class, () -> PairingCode.parse(code("{\"v\":1,\"server\":\"https://x\",\"id\":\"nope\",\"secret\":\"" + SECRET + "\"}")));
        assertThrows(IllegalArgumentException.class, () -> PairingCode.parse(code("{\"v\":1,\"server\":\"https://x\",\"id\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"secret\":\"short\"}")));
        assertThrows(IllegalArgumentException.class, () -> PairingCode.parse(code("{\"v\":1,\"server\":\"ftp://x\",\"id\":\"3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10\",\"secret\":\"" + SECRET + "\"}")));
    }
}
