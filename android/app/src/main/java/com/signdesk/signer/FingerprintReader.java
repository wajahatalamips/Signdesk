package com.signdesk.signer;

import android.content.Context;

/**
 * A USB fingerprint scanner attached to the phone or tablet.
 *
 * The ZKTeco implementation (src/zkteco/java) is compiled in only when ZKTeco's SDK is in app/libs,
 * so it is loaded by name; without it, {@link #create} returns a reader that explains what's missing.
 * Readers only capture images: nothing is stored, and no templates are extracted or matched.
 */
public interface FingerprintReader {

    /** Error codes, the same as the Windows connector's. */
    String NO_DEVICE = "no_device";
    String TIMEOUT = "timeout";
    String CANCELLED = "cancelled";
    String DEVICE_ERROR = "device_error";

    /** One captured image: 8-bit greyscale, one byte per pixel, row by row. The receiver clears pixels when done. */
    final class Image {
        public final byte[] pixels;
        public final int width;
        public final int height;
        public final int quality;     // -1 if the scanner doesn't report one
        public final String model;
        public final String serial;   // may be null

        public Image(byte[] pixels, int width, int height, int quality, String model, String serial) {
            this.pixels = pixels;
            this.width = width;
            this.height = height;
            this.quality = quality;
            this.model = model;
            this.serial = serial;
        }
    }

    /** Scanner state for the signing page. */
    final class Info {
        public final boolean connected;
        public final String model;
        public final String serial;
        public final String problem;  // why it can't be used, when not connected

        public Info(boolean connected, String model, String serial, String problem) {
            this.connected = connected;
            this.model = model;
            this.serial = serial;
            this.problem = problem;
        }
    }

    interface Callback {
        void onSuccess(Image image);

        /** code: one of NO_DEVICE, TIMEOUT, CANCELLED, DEVICE_ERROR. */
        void onError(String code, String message);
    }

    /** Capture one fingerprint image. Calls back exactly once, on any thread. */
    void capture(int timeoutSec, Callback callback);

    /** Stop a capture in progress; its callback gets CANCELLED. */
    void cancel();

    Info info();

    /** Short description for the web page, e.g. "ZKTeco scanner connected" or why none is available. */
    default String status() {
        Info i = info();
        return i.connected ? "Scanner connected: " + i.model : i.problem;
    }

    void close();

    static FingerprintReader create(Context context) {
        if (BuildConfig.HAS_ZK_SDK) {
            try {
                Class<?> c = Class.forName("com.signdesk.signer.zk.ZkFingerprintReader");
                return (FingerprintReader) c.getConstructor(Context.class).newInstance(context);
            } catch (Throwable t) {
                return new Unavailable("The ZKTeco scanner driver could not start: " + t.getMessage());
            }
        }
        return new Unavailable("This build of the SignDesk app has no fingerprint scanner support (the ZKTeco SDK was not included).");
    }

    final class Unavailable implements FingerprintReader {
        private final String why;

        public Unavailable(String why) {
            this.why = why;
        }

        @Override
        public void capture(int timeoutSec, Callback callback) {
            callback.onError(NO_DEVICE, why);
        }

        @Override
        public void cancel() {
        }

        @Override
        public Info info() {
            return new Info(false, null, null, why);
        }

        @Override
        public void close() {
        }
    }
}
