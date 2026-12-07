package com.signdesk.signer.connector;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.function.LongSupplier;

/**
 * Signed calls to the SignDesk server's connector endpoints (/api/biometric/…), the same requests the
 * Windows connector makes. Blocking: call from a background thread.
 */
public final class ServerClient {

    public static final class Result {
        public final boolean ok;
        public final int status;          // 0: the server could not be reached
        public final String error;
        public final JSONObject body;

        Result(boolean ok, int status, String error, JSONObject body) {
            this.ok = ok;
            this.status = status;
            this.error = error;
            this.body = body;
        }
    }

    private final String server;
    private final String connectorId;
    private final String secret;
    private final LongSupplier clockSeconds;
    private final String userAgent;

    public ServerClient(String server, String connectorId, String secret, String userAgent) {
        this(server, connectorId, secret, userAgent, () -> System.currentTimeMillis() / 1000);
    }

    ServerClient(String server, String connectorId, String secret, String userAgent, LongSupplier clockSeconds) {
        String s = server;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        this.server = s;
        this.connectorId = connectorId;
        this.secret = secret;
        this.userAgent = userAgent;
        this.clockSeconds = clockSeconds;
    }

    /** Pairing check and heartbeat. */
    public Result check() {
        return send("GET", "/api/biometric/connector", null, null);
    }

    public Result submitCapture(String sessionId, String captureToken, byte[] png, int width, int height, String model, String serial) {
        try {
            JSONObject device = new JSONObject().put("model", model).put("serial", serial == null ? JSONObject.NULL : serial);
            JSONObject body = new JSONObject()
                    .put("sessionId", sessionId)
                    .put("image", Base64.getEncoder().encodeToString(png))
                    .put("width", width)
                    .put("height", height)
                    .put("device", device)
                    .put("capturedAt", Instant.now().toString());
            return send("POST", "/api/biometric/captures", body, captureToken);
        } catch (JSONException e) {
            return new Result(false, 0, e.getMessage(), null);
        }
    }

    /** reason: timeout, cancelled, no_device or device_error. */
    public Result reportFailure(String sessionId, String captureToken, String reason, String message) {
        try {
            JSONObject body = new JSONObject().put("sessionId", sessionId).put("reason", reason);
            if (message != null) body.put("message", message.length() > 300 ? message.substring(0, 300) : message);
            return send("POST", "/api/biometric/captures/failure", body, captureToken);
        } catch (JSONException e) {
            return new Result(false, 0, e.getMessage(), null);
        }
    }

    private Result send(String method, String relative, JSONObject body, String captureToken) {
        HttpURLConnection c = null;
        byte[] bytes = body == null ? new byte[0] : body.toString().getBytes(StandardCharsets.UTF_8);
        try {
            URL url = new URL(server + relative);
            String path = url.getPath() + (url.getQuery() != null ? "?" + url.getQuery() : "");
            long ts = clockSeconds.getAsLong();
            c = (HttpURLConnection) url.openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(15_000);
            c.setReadTimeout(30_000);
            c.setUseCaches(false);
            c.setInstanceFollowRedirects(false);        // a redirect would change the signed path
            c.setRequestProperty("User-Agent", userAgent);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("X-Connector-Id", connectorId);
            c.setRequestProperty("X-Connector-Timestamp", Long.toString(ts));
            c.setRequestProperty("X-Connector-Signature", RequestSigner.sign(secret, ts, method, path, bytes));
            c.setRequestProperty("X-Requested-With", "fetch");
            if (captureToken != null) c.setRequestProperty("Authorization", "Capture " + captureToken);
            if (body != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream os = c.getOutputStream()) {
                    os.write(bytes);
                }
            }
            int status = c.getResponseCode();
            InputStream is = status >= 400 ? c.getErrorStream() : c.getInputStream();
            String text = is == null ? "" : readAll(is);
            JSONObject json = null;
            try {
                if (!text.isEmpty()) json = new JSONObject(text);
            } catch (JSONException ignored) {
            }
            if (status >= 200 && status < 300) return new Result(true, status, null, json);
            String error = json != null && json.optString("error", "").length() > 0
                    ? json.optString("error") : "The server answered " + status;
            return new Result(false, status, error, json);
        } catch (IOException e) {
            return new Result(false, 0, "Can't reach the SignDesk server (" + e.getMessage() + ")", null);
        } finally {
            java.util.Arrays.fill(bytes, (byte) 0);
            if (c != null) c.disconnect();
        }
    }

    private static String readAll(InputStream is) throws IOException {
        try (InputStream in = is) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 64 * 1024) break;
            }
            return out.toString("UTF-8");
        }
    }
}
