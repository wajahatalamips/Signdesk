package com.signdesk.signer.connector;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Base64;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * This device's connector registration. The key is encrypted with an AES key kept in the Android
 * Keystore (it never leaves the keystore) and stored in the app's private preferences, separate from
 * the web pages' storage. The web pages never see it.
 */
public final class PairingStore implements CaptureService.PairingSource {

    private static final String PREFS = "signdesk-connector";
    private static final String KEY_ALIAS = "signdesk-connector-v1";
    private static final String P_SERVER = "server";
    private static final String P_ID = "id";
    private static final String P_NAME = "name";
    private static final String P_SECRET = "secret";

    private final SharedPreferences prefs;
    private final ServerSource appServer;

    /** The server the app is set to now: a pairing is valid only for the server it was made with. */
    public interface ServerSource {
        String server();
    }

    public PairingStore(Context context, ServerSource appServer) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        this.appServer = appServer;
    }

    /** Paired with any server (even one the app no longer uses)? */
    public CaptureService.Pairing stored() {
        String server = prefs.getString(P_SERVER, null);
        String id = prefs.getString(P_ID, null);
        String enc = prefs.getString(P_SECRET, null);
        if (server == null || id == null || enc == null) return null;
        try {
            return new CaptureService.Pairing(server, id, prefs.getString(P_NAME, ""), decrypt(enc));
        } catch (Exception e) {
            return null;     // keystore key lost (e.g. restored backup): pair again
        }
    }

    @Override
    public CaptureService.Pairing current() {
        CaptureService.Pairing p = stored();
        String s = appServer.server();
        return p != null && s != null && s.equalsIgnoreCase(p.server) ? p : null;
    }

    public void save(String server, String connectorId, String name, String secret) throws Exception {
        prefs.edit()
                .putString(P_SERVER, server)
                .putString(P_ID, connectorId)
                .putString(P_NAME, name == null ? "" : name)
                .putString(P_SECRET, encrypt(secret))
                .commit();
    }

    public void clear() {
        prefs.edit().clear().commit();
    }

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry e = ks.getEntry(KEY_ALIAS, null);
        if (e instanceof KeyStore.SecretKeyEntry) return ((KeyStore.SecretKeyEntry) e).getSecretKey();
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return g.generateKey();
    }

    private static String encrypt(String plain) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, key());
        byte[] iv = c.getIV();
        byte[] ct = c.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        return Base64.getEncoder().encodeToString(ByteBuffer.allocate(1 + iv.length + ct.length).put((byte) iv.length).put(iv).put(ct).array());
    }

    private static String decrypt(String stored) throws Exception {
        ByteBuffer b = ByteBuffer.wrap(Base64.getDecoder().decode(stored));
        byte[] iv = new byte[b.get()];
        b.get(iv);
        byte[] ct = new byte[b.remaining()];
        b.get(ct);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
        return new String(c.doFinal(ct), StandardCharsets.UTF_8);
    }
}
