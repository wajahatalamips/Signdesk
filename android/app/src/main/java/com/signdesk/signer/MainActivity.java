package com.signdesk.signer;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.text.InputType;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.core.content.FileProvider;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;

/**
 * The SignDesk signer app: a full-screen view of the SignDesk server's signer pages (/app).
 * Employees sign in with CNIC + access code, pick a document and sign it on the normal signing page.
 *
 * Native extras for those pages (window.SignDeskNative):
 *   captureFingerprint(requestId, timeoutSec)  scans with a USB scanner; answers via window.__signdeskNativeResult
 *   scannerStatus()                            text describing the scanner
 *   openSettings()                             change the server address
 * The bridge only answers pages from the configured server; other sites open in the browser.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "signdesk";
    private static final String KEY_SERVER = "server";
    private static final int REQ_FILE = 1;
    private static final long SLOW_MS = 6_000;      // "still connecting" hint
    private static final long TIMEOUT_MS = 30_000;  // give up and show the error (a firewall can make loads hang)

    private WebView web;
    private String server;                      // e.g. https://sign.example.com (no trailing slash)
    private FingerprintReader reader;
    private ValueCallback<Uri[]> pendingFiles;
    private Uri cameraPhoto;
    private volatile String currentUrl;          // page now shown; the bridge only serves our server's pages

    private View splash;
    private View splashProgress;
    private TextView splashStatus;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean loadFailed;
    private final Runnable slowHint = () -> setSplash(true, "Still connecting…\nThis can take a moment on a slow network.");
    private final Runnable giveUp = () -> {
        if (web == null) return;
        web.stopLoading();
        failLoad("The server did not respond.");
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        web = findViewById(R.id.web);
        splash = findViewById(R.id.splash);
        splashProgress = findViewById(R.id.splash_progress);
        splashStatus = findViewById(R.id.splash_status);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);           // the sign-in token is kept in localStorage
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setUserAgentString(s.getUserAgentString() + " SignDeskSigner/" + BuildConfig.VERSION_NAME);

        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.addJavascriptInterface(new Bridge(), "SignDeskNative");

        reader = FingerprintReader.create(this);

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        server = prefs.getString(KEY_SERVER, BuildConfig.DEFAULT_SERVER);
        if (savedInstanceState != null) {
            splash.setVisibility(View.GONE);
            web.restoreState(savedInstanceState);
        } else if (server == null || server.isEmpty()) {
            setSplash(false, "");
            askForServer(false);
        } else {
            openHome();
        }
    }

    private void openHome() {
        loadFailed = false;
        stopTimers();
        splash.animate().cancel();
        splash.setAlpha(1f);
        splash.setVisibility(View.VISIBLE);
        setSplash(true, "Connecting to " + Uri.parse(server).getHost() + "…");
        handler.postDelayed(slowHint, SLOW_MS);
        handler.postDelayed(giveUp, TIMEOUT_MS);
        web.loadUrl(server + "/app");
    }

    /** Loading-screen text, with or without the spinner. */
    private void setSplash(boolean busy, String status) {
        splashProgress.setVisibility(busy ? View.VISIBLE : View.INVISIBLE);
        splashStatus.setText(status);
    }

    private void stopTimers() {
        handler.removeCallbacks(slowHint);
        handler.removeCallbacks(giveUp);
    }

    /** The page is up: fade the loading screen away. */
    private void hideSplash() {
        stopTimers();
        if (splash.getVisibility() != View.VISIBLE) return;
        splash.animate().alpha(0f).setDuration(250).withEndAction(() -> splash.setVisibility(View.GONE)).start();
    }

    /** The first load failed: keep the loading screen (not the browser's error page) behind the error. */
    private void failLoad(String why) {
        if (loadFailed) return;
        loadFailed = true;
        stopTimers();
        splash.animate().cancel();
        splash.setAlpha(1f);
        splash.setVisibility(View.VISIBLE);
        setSplash(false, "Couldn't connect");
        showLoadError(why);
    }

    private boolean isOurs(Uri uri) {
        if (server == null || server.isEmpty() || uri == null) return false;
        Uri base = Uri.parse(server);
        return base.getScheme() != null && base.getScheme().equalsIgnoreCase(uri.getScheme())
                && base.getHost() != null && base.getHost().equalsIgnoreCase(uri.getHost())
                && base.getPort() == uri.getPort();
    }

    /** Ask for the server address (first start, a failed load, or "Server settings"). */
    private void askForServer(boolean cancellable) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("https://sign.yourcompany.com");
        input.setText(server == null ? "" : server);
        input.setSingleLine(true);
        box.addView(input);

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("SignDesk server")
                .setMessage("Enter the address of your SignDesk server. Your administrator can give it to you.")
                .setView(box)
                .setCancelable(cancellable)
                .setPositiveButton("Connect", null)
                .setNegativeButton(cancellable ? "Cancel" : "Close app", (d, w) -> { if (!cancellable) finish(); })
                .create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String url = input.getText().toString().trim();
            while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
            if (!url.startsWith("http://") && !url.startsWith("https://")) url = "https://" + url;
            Uri u = Uri.parse(url);
            if (u.getHost() == null || u.getHost().isEmpty()) {
                input.setError("Enter an address like https://sign.yourcompany.com");
                return;
            }
            server = url;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER, server).apply();
            dialog.dismiss();
            openHome();
        }));
        dialog.show();
    }

    private void showLoadError(String what) {
        if (isFinishing()) return;
        new AlertDialog.Builder(this)
                .setTitle("Can't reach SignDesk")
                .setMessage("Could not open " + server + ".\n\n" + what + "\n\nCheck that this device is on the network (for an office server: the same Wi-Fi as the server)"
                        + " and that the server address is right.")
                .setPositiveButton("Try again", (d, w) -> openHome())
                .setNeutralButton("Server settings", (d, w) -> askForServer(true))
                .setCancelable(false)
                .show();
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isOurs(uri)) return false;
            // Anything else (help links, mail links) opens outside the app.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (ActivityNotFoundException ignored) {
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) failLoad(String.valueOf(error.getDescription()));
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            if (!loadFailed) hideSplash();
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            currentUrl = url;
            super.onPageStarted(view, url, favicon);
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            currentUrl = url;                         // in-page navigation (the web app is a single page)
            super.doUpdateVisitedHistory(view, url, isReload);
        }
    }

    /** File inputs: a thumbprint photo from the camera, or an image from the gallery. */
    private class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (pendingFiles != null) pendingFiles.onReceiveValue(null);
            pendingFiles = callback;
            cameraPhoto = null;

            Intent camera = null;
            try {
                File dir = new File(getCacheDir(), "photos");
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("no cache dir");
                File photo = File.createTempFile("thumb", ".jpg", dir);
                cameraPhoto = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", photo);
                camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                camera.putExtra(MediaStore.EXTRA_OUTPUT, cameraPhoto);
                camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (IOException | IllegalArgumentException e) {
                cameraPhoto = null;
            }

            Intent pick = params.createIntent();
            Intent chosen;
            if (params.isCaptureEnabled() && camera != null) {
                chosen = camera;                       // <input capture>: straight to the camera
            } else {
                chosen = Intent.createChooser(pick, "Choose an image");
                if (camera != null) chosen.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{camera});
            }
            try {
                startActivityForResult(chosen, REQ_FILE);
            } catch (ActivityNotFoundException e) {
                pendingFiles.onReceiveValue(null);
                pendingFiles = null;
                return false;
            }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILE || pendingFiles == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK) {
            if (data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            } else if (cameraPhoto != null) {
                result = new Uri[]{cameraPhoto};      // the camera wrote to our file
            }
        }
        pendingFiles.onReceiveValue(result);
        pendingFiles = null;
    }

    /** window.SignDeskNative. Methods run on a background thread; replies go back on the UI thread. */
    private class Bridge {
        private boolean allowed() {
            String url = currentUrl;
            return url != null && isOurs(Uri.parse(url));
        }

        @JavascriptInterface
        public void captureFingerprint(String requestId, int timeoutSec) {
            if (!allowed()) return;
            int t = Math.max(5, Math.min(60, timeoutSec));
            reader.capture(t, new FingerprintReader.Callback() {
                @Override
                public void onSuccess(String pngBase64, int quality, String device) {
                    JSONObject o = new JSONObject();
                    try {
                        o.put("ok", true).put("image", pngBase64).put("device", device);
                        if (quality >= 0) o.put("quality", quality);
                    } catch (JSONException ignored) {
                    }
                    reply(requestId, o);
                }

                @Override
                public void onError(String message) {
                    JSONObject o = new JSONObject();
                    try {
                        o.put("ok", false).put("error", message);
                    } catch (JSONException ignored) {
                    }
                    reply(requestId, o);
                }
            });
        }

        @JavascriptInterface
        public String scannerStatus() {
            return reader.status();
        }

        @JavascriptInterface
        public void openSettings() {
            runOnUiThread(() -> askForServer(true));
        }

        private void reply(String requestId, JSONObject o) {
            String js = "window.__signdeskNativeResult && window.__signdeskNativeResult("
                    + JSONObject.quote(requestId) + "," + JSONObject.quote(o.toString()) + ")";
            runOnUiThread(() -> web.evaluateJavascript(js, null));
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onDestroy() {
        stopTimers();
        if (reader != null) reader.close();
        web.destroy();
        super.onDestroy();
    }
}
