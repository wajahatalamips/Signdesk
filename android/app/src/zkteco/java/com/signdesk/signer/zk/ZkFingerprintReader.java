package com.signdesk.signer.zk;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import com.signdesk.signer.FingerprintReader;
import com.zkteco.android.biometric.core.device.ParameterHelper;
import com.zkteco.android.biometric.core.device.TransportType;
import com.zkteco.android.biometric.module.fingerprintreader.FingerprintCaptureListener;
import com.zkteco.android.biometric.module.fingerprintreader.FingerprintSensor;
import com.zkteco.android.biometric.module.fingerprintreader.FingprintFactory;
import com.zkteco.android.biometric.module.fingerprintreader.exception.FingerprintException;

import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

/**
 * ZKTeco USB fingerprint scanners (ZK9500, SLK20R, Live20R, ZK4500 ...) through ZKTeco's
 * ZKFinger SDK for Android, connected to the phone or tablet with a USB-OTG cable.
 *
 * Written against the SDK's published sample API (FingprintFactory / FingerprintSensor /
 * FingerprintCaptureListener). Compiles against zkandroidcore.jar / zkandroidfpreader.jar as shipped in
 * github.com/Mamasodikov/zk_finger_10 (signatures checked with javap). NOT YET TESTED with a real scanner.
 * Names can differ between SDK versions; if this file doesn't compile with your SDK, compare it with
 * the sample app that comes with the SDK.
 *
 * Only the raw image is used. Template extraction callbacks are ignored: nothing is stored or matched.
 */
public class ZkFingerprintReader implements FingerprintReader {

    private static final int ZK_VENDOR_ID = 0x1B55;
    private static final String ACTION_USB_PERMISSION = "com.signdesk.signer.USB_PERMISSION";

    private final Context context;
    private final UsbManager usb;
    private final Handler main = new Handler(Looper.getMainLooper());
    private FingerprintSensor sensor;
    private UsbDevice openDevice;
    /** The capture in progress, if any: finishing it is done once, by whoever gets there first. */
    private final AtomicReference<Pending> pending = new AtomicReference<>();

    private static final class Pending {
        final Callback callback;
        Runnable timeout;

        Pending(Callback callback) {
            this.callback = callback;
        }
    }

    public ZkFingerprintReader(Context context) {
        this.context = context.getApplicationContext();
        this.usb = (UsbManager) context.getSystemService(Context.USB_SERVICE);
    }

    private UsbDevice findScanner() {
        for (UsbDevice d : usb.getDeviceList().values()) {
            if (d.getVendorId() == ZK_VENDOR_ID) return d;
        }
        return null;
    }

    private static String model(UsbDevice d) {
        String p = d.getProductName();
        return p != null && !p.trim().isEmpty() ? "ZKTeco " + p.trim() : "ZKTeco scanner";
    }

    private String serial(UsbDevice d) {
        if (!usb.hasPermission(d)) return null;
        try {
            return d.getSerialNumber();
        } catch (SecurityException e) {
            return null;
        }
    }

    @Override
    public Info info() {
        UsbDevice d = findScanner();
        if (d == null) return new Info(false, null, null, "No ZKTeco scanner connected. Connect it with the USB-OTG cable.");
        return new Info(true, model(d), serial(d), null);
    }

    @Override
    public void capture(int timeoutSec, Callback callback) {
        UsbDevice device = findScanner();
        if (device == null) {
            callback.onError(NO_DEVICE, "No fingerprint scanner found. Connect the ZKTeco scanner with the USB-OTG cable and try again.");
            return;
        }
        if (usb.hasPermission(device)) {
            startCapture(device, timeoutSec, callback);
        } else {
            requestPermission(device, granted -> {
                if (granted) startCapture(device, timeoutSec, callback);
                else callback.onError(DEVICE_ERROR, "SignDesk was not allowed to use the scanner. Allow it when Android asks, then try again.");
            });
        }
    }

    private interface Granted {
        void result(boolean granted);
    }

    private void requestPermission(UsbDevice device, Granted done) {
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                if (!ACTION_USB_PERMISSION.equals(intent.getAction())) return;
                context.unregisterReceiver(this);
                done.result(intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false));
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_USB_PERMISSION);
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED);
        else context.registerReceiver(receiver, filter);
        Intent intent = new Intent(ACTION_USB_PERMISSION).setPackage(context.getPackageName());
        int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
        usb.requestPermission(device, PendingIntent.getBroadcast(context, 0, intent, flags));
    }

    private synchronized void ensureOpen(UsbDevice device) throws FingerprintException {
        if (sensor != null && openDevice != null && openDevice.getDeviceId() == device.getDeviceId()) return;
        closeSensor();
        Map<String, Object> params = new HashMap<>();
        params.put(ParameterHelper.PARAM_KEY_VID, device.getVendorId());
        params.put(ParameterHelper.PARAM_KEY_PID, device.getProductId());
        sensor = FingprintFactory.createFingerprintSensor(context, TransportType.USB, params);
        sensor.open(0);
        openDevice = device;
    }

    /** Ends the capture in progress (if it is still this one) and returns its callback. */
    private Callback finish(Pending p) {
        if (p == null || !pending.compareAndSet(p, null)) return null;
        if (p.timeout != null) main.removeCallbacks(p.timeout);
        stop();
        return p.callback;
    }

    private void startCapture(UsbDevice device, int timeoutSec, Callback callback) {
        final Pending self = new Pending(callback);
        self.timeout = () -> {
            Callback cb = finish(self);
            if (cb != null) cb.onError(TIMEOUT, "No finger was detected in time.");
        };
        if (!pending.compareAndSet(null, self)) {
            callback.onError(DEVICE_ERROR, "The scanner is busy with another capture.");
            return;
        }
        try {
            ensureOpen(device);
            final FingerprintSensor s = sensor;
            final String model = model(device);
            String sn = null;
            try {
                sn = s.getStrSerialNumber();           // the scanner's own serial number
            } catch (Throwable ignored) {
            }
            final String serial = sn != null && !sn.trim().isEmpty() ? sn.trim() : serial(device);
            s.setFingerprintCaptureListener(0, new FingerprintCaptureListener() {
                @Override
                public void captureOK(byte[] fpImage) {
                    Callback cb = finish(self);
                    if (cb == null) {
                        if (fpImage != null) Arrays.fill(fpImage, (byte) 0);
                        return;
                    }
                    int w = s.getImageWidth();
                    int h = s.getImageHeight();
                    if (fpImage == null || w <= 0 || h <= 0 || fpImage.length < w * h) {
                        cb.onError(DEVICE_ERROR, "The scanner returned an incomplete image.");
                        return;
                    }
                    byte[] pixels = Arrays.copyOf(fpImage, w * h);
                    Arrays.fill(fpImage, (byte) 0);
                    cb.onSuccess(new Image(pixels, w, h, -1, model, serial));
                }

                @Override
                public void captureError(FingerprintException e) {
                    // Raised for poor or partial reads; keep waiting until the timeout.
                }

                @Override
                public void extractOK(byte[] fpTemplate) {
                    if (fpTemplate != null) Arrays.fill(fpTemplate, (byte) 0);   // templates are not used
                }

                @Override
                public void extractError(int errno) {
                }
            });
            s.startCapture(0);
            main.postDelayed(self.timeout, timeoutSec * 1000L);
        } catch (Throwable t) {
            Callback cb = finish(self);
            closeSensor();
            if (cb != null) cb.onError(DEVICE_ERROR, "The scanner could not start: " + t.getMessage());
        }
    }

    @Override
    public void cancel() {
        Callback cb = finish(pending.get());
        if (cb != null) cb.onError(CANCELLED, "The capture was cancelled.");
    }

    private synchronized void stop() {
        try {
            if (sensor != null) sensor.stopCapture(0);
        } catch (Throwable ignored) {
        }
    }

    private synchronized void closeSensor() {
        try {
            if (sensor != null) {
                sensor.stopCapture(0);
                sensor.close(0);
                FingprintFactory.destroy(sensor);
            }
        } catch (Throwable ignored) {
        }
        sensor = null;
        openDevice = null;
    }

    @Override
    public void close() {
        cancel();
        closeSensor();
    }
}
