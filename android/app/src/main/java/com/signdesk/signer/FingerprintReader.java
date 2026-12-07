package com.signdesk.signer;

import android.content.Context;

/**
 * A USB fingerprint scanner attached to the phone or tablet.
 *
 * The ZKTeco implementation (src/zkteco/java) is compiled in only when ZKTeco's SDK is in app/libs,
 * so it is loaded by name; without it, {@link #create} returns a reader that explains what's missing.
 */
public interface FingerprintReader {

    interface Callback {
        /** pngBase64: the captured image as base64 PNG (no data: prefix). quality may be -1 if unknown. */
        void onSuccess(String pngBase64, int quality, String device);

        void onError(String message);
    }

    /** Capture one fingerprint image. Calls back exactly once, on any thread. */
    void capture(int timeoutSec, Callback callback);

    /** Short description for the web page, e.g. "ZKTeco scanner connected" or why none is available. */
    String status();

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
        return new Unavailable("This build of the app has no scanner support. Take a photo of your thumbprint instead.");
    }

    final class Unavailable implements FingerprintReader {
        private final String why;

        Unavailable(String why) {
            this.why = why;
        }

        @Override
        public void capture(int timeoutSec, Callback callback) {
            callback.onError(why);
        }

        @Override
        public String status() {
            return why;
        }

        @Override
        public void close() {
        }
    }
}
