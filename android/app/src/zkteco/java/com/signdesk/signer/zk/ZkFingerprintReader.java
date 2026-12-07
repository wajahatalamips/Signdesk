package com.signdesk.signer.zk;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import com.signdesk.signer.FingerprintReader;
import com.zkteco.android.biometric.core.device.ParameterHelper;
import com.zkteco.android.biometric.core.device.TransportType;
import com.zkteco.android.biometric.core.utils.ToolUtils;
import com.zkteco.android.biometric.module.fingerprintreader.FingerprintCaptureListener;
import com.zkteco.android.biometric.module.fingerprintreader.FingerprintSensor;
import com.zkteco.android.biometric.module.fingerprintreader.FingprintFactory;
import com.zkteco.android.biometric.module.fingerprintreader.exception.FingerprintException;

import java.io.ByteArrayOutputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * ZKTeco USB fingerprint scanners (ZK9500, SLK20R, Live20R, ZK4500 ...) through ZKTeco's
 * ZKFinger SDK for Android, connected to the phone or tablet with a USB-OTG cable.
 *
 * Written against the SDK's published sample API (FingprintFactory / FingerprintSensor /
 * FingerprintCaptureListener). Class or method names can differ between SDK versions: if this file
 * doesn't compile with your SDK, compare it with the sample app that comes with the SDK.
 *
 * Only the image is used (stamped into the document); no templates are stored or matched.
 */
public class ZkFingerprintReader implements FingerprintReader {

    private static final int ZK_VENDOR_ID = 0x1B55;
    private static final String ACTION_USB_PERMISSION = "com.signdesk.signer.USB_PERMISSION";

    private final Context context;
    private final UsbManager usb;
    private final Handler main = new Handler(Looper.getMainLooper());
    private FingerprintSensor sensor;
    private UsbDevice openDevice;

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

    @Override
    public String status() {
        UsbDevice d = findScanner();
        return d == null ? "No ZKTeco scanner connected" : "ZKTeco scanner connected (" + d.getProductName() + ")";
    }

    @Override
    public void capture(int timeoutSec, Callback callback) {
        UsbDevice device = findScanner();
        if (device == null) {
            callback.onError("No fingerprint scanner found. Connect the ZKTeco scanner with the USB-OTG cable and try again.");
            return;
        }
        if (usb.hasPermission(device)) {
            startCapture(device, timeoutSec, callback);
        } else {
            requestPermission(device, granted -> {
                if (granted) startCapture(device, timeoutSec, callback);
                else callback.onError("Allow SignDesk to use the scanner when Android asks, then try again.");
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

    private void startCapture(UsbDevice device, int timeoutSec, Callback callback) {
        AtomicBoolean finished = new AtomicBoolean(false);
        Runnable timeout = () -> {
            if (finished.compareAndSet(false, true)) {
                stop();
                callback.onError("No finger detected. Place your thumb flat on the scanner and try again.");
            }
        };
        try {
            ensureOpen(device);
            final FingerprintSensor s = sensor;
            s.setFingerprintCaptureListener(0, new FingerprintCaptureListener() {
                @Override
                public void captureOK(byte[] fpImage) {
                    if (!finished.compareAndSet(false, true)) return;
                    main.removeCallbacks(timeout);
                    stop();
                    try {
                        Bitmap bmp = ToolUtils.renderCroppedGreyScaleBitmap(fpImage, s.getImageWidth(), s.getImageHeight());
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        bmp.compress(Bitmap.CompressFormat.PNG, 100, out);
                        String name = device.getProductName() != null ? "ZKTeco " + device.getProductName() : "ZKTeco scanner";
                        callback.onSuccess(Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP), -1, name);
                    } catch (Throwable t) {
                        callback.onError("Could not read the image from the scanner: " + t.getMessage());
                    }
                }

                @Override
                public void captureError(FingerprintException e) {
                    // Raised for poor or partial reads; keep waiting until the timeout.
                }

                @Override
                public void extractOK(byte[] fpTemplate) {
                }

                @Override
                public void extractError(int errno) {
                }
            });
            s.startCapture(0);
            main.postDelayed(timeout, timeoutSec * 1000L);
        } catch (Throwable t) {
            if (finished.compareAndSet(false, true)) {
                closeSensor();
                callback.onError("The scanner could not start: " + t.getMessage());
            }
        }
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
        closeSensor();
    }
}
