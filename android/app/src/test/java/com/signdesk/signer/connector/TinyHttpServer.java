package com.signdesk.signer.connector;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

/** A one-request-per-connection HTTP/1.1 server for tests (Android unit tests can't use com.sun.net.httpserver). */
final class TinyHttpServer implements AutoCloseable {

    static final class Request {
        String method;
        String path;
        final Map<String, String> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        byte[] body;
    }

    static final class Response {
        final int status;
        final String body;

        Response(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    interface Handler {
        Response handle(Request r) throws Exception;
    }

    private final ServerSocket socket;
    private final Thread thread;

    TinyHttpServer(Handler handler) throws IOException {
        socket = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
        thread = new Thread(() -> {
            while (!socket.isClosed()) {
                try (Socket s = socket.accept()) {
                    serve(s, handler);
                } catch (IOException ignored) {
                }
            }
        }, "tiny-http");
        thread.setDaemon(true);
        thread.start();
    }

    String base() {
        return "http://127.0.0.1:" + socket.getLocalPort();
    }

    private static String line(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1 && c != '\n') if (c != '\r') b.write(c);
        return b.toString("ISO-8859-1");
    }

    private static void serve(Socket s, Handler handler) throws IOException {
        InputStream in = s.getInputStream();
        Request r = new Request();
        String[] first = line(in).split(" ");
        r.method = first[0];
        r.path = first[1];
        for (String h; !(h = line(in)).isEmpty(); ) {
            int i = h.indexOf(':');
            r.headers.put(h.substring(0, i).trim(), h.substring(i + 1).trim());
        }
        int len = Integer.parseInt(r.headers.getOrDefault("Content-Length", "0"));
        r.body = new byte[len];
        for (int n = 0; n < len; ) n += in.read(r.body, n, len - n);
        Response res;
        try {
            res = handler.handle(r);
        } catch (Exception e) {
            res = new Response(500, "{\"error\":\"" + e + "\"}");
        }
        byte[] out = res.body.getBytes(StandardCharsets.UTF_8);
        OutputStream os = s.getOutputStream();
        os.write(String.format(Locale.ROOT, "HTTP/1.1 %d X\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n",
                res.status, out.length).getBytes(StandardCharsets.ISO_8859_1));
        os.write(out);
        os.flush();
    }

    @Override
    public void close() throws IOException {
        socket.close();
    }
}
