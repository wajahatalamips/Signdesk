package com.signdesk.signer.connector;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.zip.CRC32;
import java.util.zip.Inflater;

/** Minimal PNG reader for tests (Android unit tests can't use javax.imageio): checks the structure and CRCs. */
final class PngTestDecoder {

    int width;
    int height;
    int bitDepth;
    int colorType;
    byte[] pixels;

    static PngTestDecoder decode(byte[] png) throws Exception {
        byte[] sig = {(byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};
        for (int i = 0; i < 8; i++) if (png[i] != sig[i]) throw new AssertionError("not a PNG");
        PngTestDecoder d = new PngTestDecoder();
        ByteBuffer b = ByteBuffer.wrap(png, 8, png.length - 8);
        ByteArrayOutputStream idat = new ByteArrayOutputStream();
        boolean end = false;
        while (!end) {
            int len = b.getInt();
            byte[] type = new byte[4];
            b.get(type);
            byte[] data = new byte[len];
            b.get(data);
            int crc = b.getInt();
            CRC32 c = new CRC32();
            c.update(type);
            c.update(data);
            if ((int) c.getValue() != crc) throw new AssertionError("bad CRC in " + new String(type, StandardCharsets.US_ASCII));
            switch (new String(type, StandardCharsets.US_ASCII)) {
                case "IHDR":
                    ByteBuffer h = ByteBuffer.wrap(data);
                    d.width = h.getInt();
                    d.height = h.getInt();
                    d.bitDepth = data[8];
                    d.colorType = data[9];
                    break;
                case "IDAT":
                    idat.write(data);
                    break;
                case "IEND":
                    end = true;
                    break;
                default:
                    break;
            }
        }
        Inflater inf = new Inflater();
        inf.setInput(idat.toByteArray());
        byte[] raw = new byte[(d.width + 1) * d.height];
        int n = 0;
        while (n < raw.length && !inf.finished()) n += inf.inflate(raw, n, raw.length - n);
        inf.end();
        if (n != raw.length) throw new AssertionError("short image data");
        d.pixels = new byte[d.width * d.height];
        for (int y = 0; y < d.height; y++) {
            if (raw[y * (d.width + 1)] != 0) throw new AssertionError("unexpected filter type");
            System.arraycopy(raw, y * (d.width + 1) + 1, d.pixels, y * d.width, d.width);
        }
        return d;
    }
}
