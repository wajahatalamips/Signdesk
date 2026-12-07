package com.signdesk.signer.connector;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.signdesk.signer.FingerprintReader;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;

/** The capture flow against a local server that checks signatures like the SignDesk server does. */
public class CaptureServiceTest {

    private static final String SECRET = "k3Y_examplE-secret-0123456789abcdefABCDEF";
    private static final String CONNECTOR = "3f2b8f8e-1c1d-4a57-9a43-6f1e2b7c9d10";
    private static final String SESSION = "9d0b7c1e-2f43-4b6a-8e57-1a2b3c4d5e6f";
    private static final String TOKEN = "capture-token_ABCDEFGHIJ0123456789";

    /** A request the fake server received, after checking its signature. */
    static final class Received {
        String path;
        String auth;
        JSONObject body;
        boolean signatureOk;
    }

    private TinyHttpServer http;
    private String base;
    private final List<Received> received = new ArrayList<>();
    private volatile int answerStatus = 201;
    private volatile String answerBody = "{\"ok\":true,\"imageSha256\":\"abc\"}";

    @Before
    public void start() throws Exception {
        http = new TinyHttpServer(req -> {
            Received r = new Received();
            r.path = req.path;
            r.auth = req.headers.get("Authorization");
            long ts = Long.parseLong(req.headers.get("X-Connector-Timestamp"));
            String expected = RequestSigner.sign(SECRET, ts, req.method, r.path, req.body);
            r.signatureOk = expected.equals(req.headers.get("X-Connector-Signature"))
                    && CONNECTOR.equals(req.headers.get("X-Connector-Id"))
                    && "fetch".equals(req.headers.get("X-Requested-With"))
                    && Math.abs(System.currentTimeMillis() / 1000 - ts) < 300;
            r.body = req.body.length > 0 ? new JSONObject(new String(req.body, StandardCharsets.UTF_8)) : null;
            synchronized (received) {
                received.add(r);
            }
            return r.signatureOk ? new TinyHttpServer.Response(answerStatus, answerBody)
                    : new TinyHttpServer.Response(401, "{\"error\":\"Connector signature is not valid\"}");
        });
        base = http.base();
    }

    @After
    public void stop() throws Exception {
        http.close();
    }

    /** A scanner that answers at once with a synthetic gradient, or with an error. */
    static final class FakeReader implements FingerprintReader {
        String errorCode;
        boolean hang;
        Callback pending;
        byte[] lastPixels;

        @Override
        public void capture(int timeoutSec, Callback callback) {
            if (hang) {
                pending = callback;
                return;
            }
            if (errorCode != null) {
                callback.onError(errorCode, "fake " + errorCode);
                return;
            }
            int w = 64, h = 80;
            byte[] px = new byte[w * h];
            for (int i = 0; i < px.length; i++) px[i] = (byte) ((i % w) * 4);
            lastPixels = px;
            callback.onSuccess(new Image(px, w, h, -1, "ZKTeco ZK9500 (fake)", "SN-TEST"));
        }

        @Override
        public void cancel() {
            Callback c = pending;
            pending = null;
            if (c != null) c.onError(CANCELLED, "cancelled");
        }

        @Override
        public Info info() {
            return new Info(true, "ZKTeco ZK9500 (fake)", "SN-TEST", null);
        }

        @Override
        public void close() {
        }
    }

    private CaptureService service(FakeReader reader, boolean paired) {
        CaptureService.Pairing p = new CaptureService.Pairing(base, CONNECTOR, "Reception tablet", SECRET);
        return new CaptureService(reader, () -> paired ? p : null,
                pp -> new ServerClient(pp.server, pp.connectorId, pp.secret, "test"), Runnable::run, "1.0.0");
    }

    private static JSONObject await(BlockingQueue<JSONObject> q) throws InterruptedException {
        JSONObject o = q.poll(10, TimeUnit.SECONDS);
        if (o == null) throw new AssertionError("no reply");
        return o;
    }

    @Test
    public void deliversASignedGreyscaleCaptureStraightToTheServer() throws Exception {
        FakeReader reader = new FakeReader();
        BlockingQueue<JSONObject> replies = new ArrayBlockingQueue<>(2);
        service(reader, true).capture(SESSION, TOKEN, 30, replies::add);
        JSONObject reply = await(replies);

        assertTrue(reply.toString(), reply.getBoolean("ok"));
        assertEquals("abc", reply.getString("imageSha256"));
        assertFalse("the page must not get the image", reply.has("image"));
        assertEquals(1, received.size());
        Received r = received.get(0);
        assertTrue(r.signatureOk);
        assertEquals("/api/biometric/captures", r.path);
        assertEquals("Capture " + TOKEN, r.auth);
        assertEquals(SESSION, r.body.getString("sessionId"));
        assertEquals(64, r.body.getInt("width"));
        assertEquals(80, r.body.getInt("height"));
        assertEquals("ZKTeco ZK9500 (fake)", r.body.getJSONObject("device").getString("model"));
        assertEquals("SN-TEST", r.body.getJSONObject("device").getString("serial"));
        PngTestDecoder img = PngTestDecoder.decode(Base64.getDecoder().decode(r.body.getString("image")));
        assertEquals(0, img.colorType);
        assertEquals(64, img.width);
        assertEquals(80, img.height);
        for (byte b : reader.lastPixels) assertEquals("pixels are cleared after sending", 0, b);
    }

    @Test
    public void reportsAScannerTimeoutToTheServer() throws Exception {
        FakeReader reader = new FakeReader();
        reader.errorCode = FingerprintReader.TIMEOUT;
        answerStatus = 200;
        answerBody = "{\"ok\":true}";
        BlockingQueue<JSONObject> replies = new ArrayBlockingQueue<>(2);
        service(reader, true).capture(SESSION, TOKEN, 30, replies::add);
        JSONObject reply = await(replies);

        assertFalse(reply.getBoolean("ok"));
        assertEquals("timeout", reply.getString("code"));
        Received r = received.get(0);
        assertTrue(r.signatureOk);
        assertEquals("/api/biometric/captures/failure", r.path);
        assertEquals("timeout", r.body.getString("reason"));
        assertEquals("Capture " + TOKEN, r.auth);
    }

    @Test
    public void passesServerRefusalsOn() throws Exception {
        answerStatus = 409;
        answerBody = "{\"error\":\"This capture token was already used\"}";
        BlockingQueue<JSONObject> replies = new ArrayBlockingQueue<>(2);
        service(new FakeReader(), true).capture(SESSION, TOKEN, 30, replies::add);
        JSONObject reply = await(replies);
        assertEquals("server", reply.getString("code"));
        assertEquals("This capture token was already used", reply.getString("error"));
    }

    @Test
    public void refusesWhenNotPairedOrTheRequestIsBad() throws Exception {
        BlockingQueue<JSONObject> replies = new ArrayBlockingQueue<>(4);
        service(new FakeReader(), false).capture(SESSION, TOKEN, 30, replies::add);
        assertEquals("not_paired", await(replies).getString("code"));
        service(new FakeReader(), true).capture("not-a-uuid", TOKEN, 30, replies::add);
        assertEquals("bad_request", await(replies).getString("code"));
        service(new FakeReader(), true).capture(SESSION, "short", 30, replies::add);
        assertEquals("bad_request", await(replies).getString("code"));
        assertTrue(received.isEmpty());
    }

    @Test
    public void allowsOneCaptureAtATimeAndCancels() throws Exception {
        FakeReader reader = new FakeReader();
        reader.hang = true;
        answerStatus = 200;
        answerBody = "{\"ok\":true}";
        CaptureService s = service(reader, true);
        BlockingQueue<JSONObject> first = new ArrayBlockingQueue<>(2);
        BlockingQueue<JSONObject> second = new ArrayBlockingQueue<>(2);
        s.capture(SESSION, TOKEN, 30, first::add);
        assertTrue(s.status().getBoolean("busy"));
        s.capture("11111111-2222-4333-8444-555555555555", TOKEN, 30, second::add);
        assertEquals("busy", await(second).getString("code"));

        s.cancel("11111111-2222-4333-8444-555555555555");   // not the running one: ignored
        assertNull(first.poll());
        s.cancel(SESSION);
        assertEquals("cancelled", await(first).getString("code"));
        assertEquals("cancelled", received.get(0).body.getString("reason"));
        assertFalse(s.status().getBoolean("busy"));
    }

    @Test
    public void statusLooksLikeTheWindowsConnectors() throws Exception {
        JSONObject st = service(new FakeReader(), true).status();
        assertTrue(st.getBoolean("paired"));
        assertEquals(CONNECTOR, st.getString("connectorId"));
        assertTrue(st.getJSONObject("scanner").getBoolean("connected"));
        assertEquals("SN-TEST", st.getJSONObject("scanner").getString("serial"));
        assertFalse(st.toString().contains(SECRET));
        JSONObject unpaired = service(new FakeReader(), false).status();
        assertFalse(unpaired.getBoolean("paired"));
        assertTrue(unpaired.isNull("connectorId"));
    }
}
