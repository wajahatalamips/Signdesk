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
import android.widget.Toast;

import androidx.core.content.FileProvider;

import com.signdesk.signer.connector.CaptureService;
import com.signdesk.signer.connector.GrayscalePng;
import com.signdesk.signer.connector.PairingCode;
import com.signdesk.signer.connector.PairingStore;
import com.signdesk.signer.connector.ServerClient;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The SignDesk signer app: a full-screen view of the SignDesk server's signer pages (/app).
 * Employees sign in with CNIC + access code, pick a document and sign it on the normal signing page.
 *
 * Native extras for those pages (window.SignDeskNative):
 *   connectorStatus()                          live capture: JSON like the Windows connector's /status
 *   connectorCapture(requestId, sessionId, captureToken, timeoutSec)
 *                                              live capture for a server session: the image goes straight to the
 *                                              server, signed with this device's connector key; the page gets
 *                                              { ok, imageSha256, width, height } or { ok:false, code, error }
 *   connectorCancel(sessionId)                 stop that capture
 *   captureFingerprint(requestId, timeoutSec)  older image-only capture (the page gets the image, like an upload)
 *   scannerStatus()                            text describing the scanner
 *   openSettings()                             server address and fingerprint scanner pairing
 * Async answers come back via window.__signdeskNativeResult(requestId, json).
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
    private PairingStore pairing;
    private CaptureService captures;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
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
        pairing = new PairingStore(this, () -> server);
        captures = new CaptureService(reader, pairing, CaptureService.ClientFactory.forServer(userAgent()), io, BuildConfig.VERSION_NAME);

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
        // http and https of the same host both count, so the app keeps working when the server
        // redirects one to the other (e.g. http://ehr.example.com → https://ehr.example.com).
        return isWeb(base.getScheme()) && isWeb(uri.getScheme())
                && base.getHost() != null && base.getHost().equalsIgnoreCase(uri.getHost())
                && port(base) == port(uri);
    }

    private static boolean isWeb(String scheme) {
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
    }

    /** The port, with each scheme's default port (80 / 443) counted as "no port". */
    private static int port(Uri u) {
        int p = u.getPort();
        if (p == 80 && "http".equalsIgnoreCase(u.getScheme())) return -1;
        if (p == 443 && "https".equalsIgnoreCase(u.getScheme())) return -1;
        return p;
    }

    /**
     * For an address typed without http:// or https://: use https if the server answers there,
     * otherwise http. Runs on the io thread; answers on the main thread.
     */
    private void pickScheme(String hostAndPath, java.util.function.Consumer<String> done) {
        io.execute(() -> {
            String chosen = "http://" + hostAndPath;
            if (answers("https://" + hostAndPath)) chosen = "https://" + hostAndPath;
            String result = chosen;
            handler.post(() -> done.accept(result));
        });
    }

    private static boolean answers(String base) {
        java.net.HttpURLConnection c = null;
        try {
            c = (java.net.HttpURLConnection) new java.net.URL(base + "/api/health").openConnection();
            c.setConnectTimeout(5_000);
            c.setReadTimeout(5_000);
            c.setInstanceFollowRedirects(false);
            return c.getResponseCode() > 0;
        } catch (IOException e) {
            return false;               // no https listener, certificate not trusted, timeout…
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** Ask for the server address (first start, a failed load, or "Server settings"). */
    private void askForServer(boolean cancellable) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("sign.yourcompany.com, https://… or http://…");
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
            String lower = url.toLowerCase(java.util.Locale.ROOT);
            boolean hasScheme = lower.startsWith("http://") || lower.startsWith("https://");
            Uri u = Uri.parse(hasScheme ? url : "https://" + url);
            if (u.getHost() == null || u.getHost().isEmpty()) {
                input.setError("Enter an address like https://sign.yourcompany.com or http://sign.yourcompany.com");
                return;
            }
            if (hasScheme) {
                useServer(url);
                dialog.dismiss();
                return;
            }
            // No http:// or https:// typed: try https, fall back to http.
            input.setEnabled(false);
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
            dialog.setMessage("Checking " + u.getHost() + "…");
            pickScheme(url, chosen -> {
                if (!dialog.isShowing()) return;
                useServer(chosen);
                dialog.dismiss();
            });
        }));
        dialog.show();
    }

    private void useServer(String url) {
        server = url;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER, server).apply();
        openHome();
    }

    private static String userAgent() {
        return "SignDeskSigner/" + BuildConfig.VERSION_NAME + " (Android)";
    }

    /** Settings: the server address, and pairing this device for live fingerprint capture. */
    private void showSettings() {
        CaptureService.Pairing p = pairing.current();
        String scanner = p != null ? "Fingerprint scanner: paired as \"" + p.name + "\"" : "Fingerprint scanner: not paired";
        new AlertDialog.Builder(this)
                .setTitle("Settings")
                .setItems(new CharSequence[]{"Server address", scanner}, (d, which) -> {
                    if (which == 0) askForServer(true);
                    else showPairing();
                })
                .setNegativeButton("Close", null)
                .show();
    }

    /** Pair this device with the server (Admin → Connectors → Register connector gives the code). */
    private void showPairing() {
        CaptureService.Pairing current = pairing.current();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setHint("Pairing code");
        input.setMinLines(3);
        box.addView(input);

        String intro = (current != null ? "This device is paired as \"" + current.name + "\". Enter a new code to pair it again.\n\n" : "")
                + "To capture fingerprints live with the scanner, an administrator registers this device in SignDesk "
                + "(Admin → Connectors → Register connector) and pastes the pairing code here.\n\n"
                + "Tip: open SignDesk in this device's browser as an administrator, copy the code there, then paste it here.";
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("Fingerprint scanner")
                .setMessage(intro)
                .setView(box)
                .setPositiveButton("Pair", null)
                .setNegativeButton("Cancel", null);
        if (current != null) b.setNeutralButton("Unpair", (d, w) -> confirmUnpair());
        AlertDialog dialog = b.create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            PairingCode code;
            try {
                code = PairingCode.parse(input.getText().toString());
            } catch (IllegalArgumentException e) {
                input.setError(e.getMessage());
                return;
            }
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
            String target = server;
            // Captures go to the server this app uses: check that it knows this connector before saving.
            io.execute(() -> {
                ServerClient.Result r = new ServerClient(target, code.connectorId, code.secret, userAgent()).check();
                String name = null;
                String problem = null;
                if (r.ok) {
                    JSONObject c = r.body != null ? r.body.optJSONObject("connector") : null;
                    name = c != null ? c.optString("name", "") : "";
                    try {
                        pairing.save(target, code.connectorId, name, code.secret);
                    } catch (Exception e) {
                        problem = "Could not store the key securely on this device: " + e.getMessage();
                    }
                } else {
                    problem = r.status == 0 ? r.error : "The server did not accept this code: " + r.error;
                }
                String pairedName = name;
                String failure = problem;
                runOnUiThread(() -> {
                    if (isFinishing()) return;
                    if (failure != null) {
                        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(true);
                        input.setError(failure);
                        return;
                    }
                    dialog.dismiss();
                    Toast.makeText(this, "Paired as \"" + pairedName + "\"", Toast.LENGTH_LONG).show();
                    web.reload();
                });
            });
        }));
        dialog.show();
    }

    private void confirmUnpair() {
        new AlertDialog.Builder(this)
                .setTitle("Unpair this device?")
                .setMessage("Live fingerprint capture stops working on this device until it is paired again with a new code. "
                        + "To stop the old code working anywhere, an administrator should also revoke this connector in Admin → Connectors.")
                .setPositiveButton("Unpair", (d, w) -> {
                    captures.cancel(null);
                    pairing.clear();
                    web.reload();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void showLoadError(String what) {
        if (isFinishing()) return;
        new AlertDialog.Builder(this)
                .setTitle("Can't reach SignDesk")
                .setMessage("Could not open " + server + ".\n\n" + what + "\n\nCheck that this device is on the network (for an office server: the same Wi-Fi as the server)"
                        + " and that the server address is right.")
                .setPositiveButton("Try again", (d, w) -> openHome())
                .setNeutralButton("Settings", (d, w) -> showSettings())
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
                public void onSuccess(FingerprintReader.Image image) {
                    JSONObject o = new JSONObject();
                    try {
                        byte[] png = GrayscalePng.encode(image.pixels, image.width, image.height);
                        o.put("ok", true).put("image", Base64.getEncoder().encodeToString(png)).put("device", image.model);
                        if (image.quality >= 0) o.put("quality", image.quality);
                        Arrays.fill(png, (byte) 0);
                    } catch (JSONException | RuntimeException e) {
                        o = new JSONObject();
                        try {
                            o.put("ok", false).put("error", "Could not read the image from the scanner: " + e.getMessage());
                        } catch (JSONException ignored) {
                        }
                    } finally {
                        Arrays.fill(image.pixels, (byte) 0);
                    }
                    reply(requestId, o);
                }

                @Override
                public void onError(String code, String message) {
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
        public String connectorStatus() {
            if (!allowed()) return "{}";
            return captures.status().toString();
        }

        @JavascriptInterface
        public void connectorCapture(String requestId, String sessionId, String captureToken, int timeoutSec) {
            if (!allowed()) return;
            captures.capture(sessionId, captureToken, timeoutSec, o -> reply(requestId, o));
        }

        @JavascriptInterface
        public void connectorCancel(String sessionId) {
            if (!allowed()) return;
            captures.cancel(sessionId);
        }

        @JavascriptInterface
        public void openSettings() {
            runOnUiThread(MainActivity.this::showSettings);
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
        io.shutdownNow();
        web.destroy();
        super.onDestroy();
    }
}
