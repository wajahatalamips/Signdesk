package com.signdesk.signer.connector;

import com.signdesk.signer.FingerprintReader;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Live fingerprint capture on the tablet, the same protocol as the Windows SignDesk Connector:
 * the signing page opens a capture session on the server and passes its id and single-use capture
 * token here; this captures one image and sends it straight to the server, signed with this device's
 * connector key. The page only gets the result (hash and size), never the image or the key.
 */
public final class CaptureService {

    /** This device's registration (Admin → Connectors), valid for the server the app is set to. */
    public static final class Pairing {
        public final String server;
        public final String connectorId;
        public final String name;
        final String secret;

        public Pairing(String server, String connectorId, String name, String secret) {
            this.server = server;
            this.connectorId = connectorId;
            this.name = name;
            this.secret = secret;
        }
    }

    public interface PairingSource {
        /** null when this device isn't paired with the server the app now uses. */
        Pairing current();
    }

    public interface ClientFactory {
        ServerClient create(Pairing pairing);

        /** Clients for the real server, signed with the pairing's key. */
        static ClientFactory forServer(String userAgent) {
            return p -> new ServerClient(p.server, p.connectorId, p.secret, userAgent);
        }
    }

    public interface Reply {
        void send(JSONObject result);
    }

    public static final int MAX_CAPTURE_SECONDS = 60;
    private static final Pattern TOKEN = Pattern.compile("^[A-Za-z0-9_-]{20,100}$");

    private final FingerprintReader reader;
    private final PairingSource pairing;
    private final ClientFactory clients;
    private final Executor io;
    private final String version;
    private final AtomicReference<String> current = new AtomicReference<>();   // session being captured

    public CaptureService(FingerprintReader reader, PairingSource pairing, ClientFactory clients, Executor io, String version) {
        this.reader = reader;
        this.pairing = pairing;
        this.clients = clients;
        this.io = io;
        this.version = version;
    }

    /** Same shape as the Windows connector's GET /status. */
    public JSONObject status() {
        Pairing p = pairing.current();
        FingerprintReader.Info i = reader.info();
        try {
            JSONObject scanner = new JSONObject()
                    .put("connected", i.connected)
                    .put("model", i.model == null ? JSONObject.NULL : i.model)
                    .put("serial", i.serial == null ? JSONObject.NULL : i.serial)
                    .put("problem", i.problem == null ? JSONObject.NULL : i.problem);
            return new JSONObject()
                    .put("version", version)
                    .put("app", "android")
                    .put("paired", p != null)
                    .put("connectorId", p == null ? JSONObject.NULL : p.connectorId)
                    .put("name", p == null ? JSONObject.NULL : p.name)
                    .put("busy", current.get() != null)
                    .put("scanner", scanner);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    public void capture(String sessionId, String captureToken, int timeoutSec, Reply reply) {
        if (!isUuid(sessionId) || captureToken == null || !TOKEN.matcher(captureToken).matches()) {
            reply.send(error("bad_request", "The capture request is incomplete"));
            return;
        }
        Pairing p = pairing.current();
        if (p == null) {
            reply.send(error("not_paired", "This device is not paired with this SignDesk server"));
            return;
        }
        if (!current.compareAndSet(null, sessionId)) {
            reply.send(error("busy", "The scanner is busy with another capture"));
            return;
        }
        int t = Math.max(5, Math.min(MAX_CAPTURE_SECONDS, timeoutSec));
        try {
            reader.capture(t, new FingerprintReader.Callback() {
                @Override
                public void onSuccess(FingerprintReader.Image image) {
                    io.execute(() -> deliver(p, sessionId, captureToken, image, reply));
                }

                @Override
                public void onError(String code, String message) {
                    io.execute(() -> fail(p, sessionId, captureToken, code, message, reply));
                }
            });
        } catch (RuntimeException e) {
            io.execute(() -> fail(p, sessionId, captureToken, FingerprintReader.DEVICE_ERROR, String.valueOf(e.getMessage()), reply));
        }
    }

    /** Stops the capture for this session (or any capture when sessionId is null). */
    public void cancel(String sessionId) {
        String c = current.get();
        if (c != null && (sessionId == null || sessionId.equals(c))) reader.cancel();
    }

    private void deliver(Pairing p, String sessionId, String token, FingerprintReader.Image image, Reply reply) {
        byte[] png = null;
        try {
            png = GrayscalePng.encode(image.pixels, image.width, image.height);
            Arrays.fill(image.pixels, (byte) 0);
            ServerClient.Result r = clients.create(p).submitCapture(sessionId, token, png, image.width, image.height, image.model, image.serial);
            if (!r.ok) {
                reply.send(error("server", r.error));
                return;
            }
            String sha = r.body != null ? r.body.optString("imageSha256", RequestSigner.hex(RequestSigner.sha256(png))) : RequestSigner.hex(RequestSigner.sha256(png));
            reply.send(new JSONObject().put("ok", true).put("imageSha256", sha).put("width", image.width).put("height", image.height));
        } catch (RuntimeException | JSONException e) {
            reply.send(error("device_error", "Could not send the capture: " + e.getMessage()));
        } finally {
            Arrays.fill(image.pixels, (byte) 0);
            if (png != null) Arrays.fill(png, (byte) 0);
            current.compareAndSet(sessionId, null);
        }
    }

    private void fail(Pairing p, String sessionId, String token, String code, String message, Reply reply) {
        try {
            String reason = code;
            if (!FingerprintReader.TIMEOUT.equals(reason) && !FingerprintReader.CANCELLED.equals(reason) && !FingerprintReader.NO_DEVICE.equals(reason)) {
                reason = FingerprintReader.DEVICE_ERROR;
            }
            clients.create(p).reportFailure(sessionId, token, reason, message);   // best effort: the session expires anyway
            reply.send(error(reason, message));
        } finally {
            current.compareAndSet(sessionId, null);
        }
    }

    private static JSONObject error(String code, String message) {
        try {
            return new JSONObject().put("ok", false).put("code", code).put("error", message == null ? "" : message);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private static boolean isUuid(String s) {
        if (s == null || s.length() != 36) return false;
        try {
            UUID.fromString(s);
            return true;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }
}
