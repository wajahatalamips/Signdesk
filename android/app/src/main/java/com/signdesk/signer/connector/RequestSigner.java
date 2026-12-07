package com.signdesk.signer.connector;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.InvalidKeyException;
import java.util.Locale;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Signs requests to the SignDesk server exactly like the Windows connector and the server's own
 * signingString()/hmac() (server/src/services/biometric.js):
 * hex HMAC-SHA256(UTF-8 bytes of the secret, "ts\nMETHOD\npath?query\nsha256hex(body)").
 */
public final class RequestSigner {

    private RequestSigner() {
    }

    public static String signingString(long timestamp, String method, String pathAndQuery, byte[] body) {
        return timestamp + "\n" + method.toUpperCase(Locale.ROOT) + "\n" + pathAndQuery + "\n" + hex(sha256(body == null ? new byte[0] : body));
    }

    public static String sign(String secret, long timestamp, String method, String pathAndQuery, byte[] body) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return hex(mac.doFinal(signingString(timestamp, method, pathAndQuery, body).getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException | InvalidKeyException e) {
            throw new IllegalStateException(e);
        }
    }

    public static byte[] sha256(byte[] data) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(data);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    public static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return sb.toString();
    }
}
