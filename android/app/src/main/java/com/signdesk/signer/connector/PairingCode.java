package com.signdesk.signer.connector;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.UUID;

/**
 * The pairing code an administrator gets in SignDesk (Admin → Connectors → Register connector):
 * base64url of {"v":1,"server":"https://…","id":"<uuid>","secret":"<key>"}. Same format as the Windows connector.
 */
public final class PairingCode {

    public final String server;
    public final String connectorId;
    public final String secret;

    private PairingCode(String server, String connectorId, String secret) {
        this.server = server;
        this.connectorId = connectorId;
        this.secret = secret;
    }

    /** @throws IllegalArgumentException with a message for the person pairing. */
    public static PairingCode parse(String code) {
        String text = code == null ? "" : code.replaceAll("\\s+", "");
        if (text.isEmpty()) throw new IllegalArgumentException("Paste the pairing code first.");
        JSONObject o;
        try {
            byte[] json = Base64.getUrlDecoder().decode(text.replace('+', '-').replace('/', '_').replace("=", ""));
            o = new JSONObject(new String(json, StandardCharsets.UTF_8));
        } catch (IllegalArgumentException | JSONException e) {
            throw new IllegalArgumentException("This is not a SignDesk pairing code. Copy the whole code from Admin → Connectors.");
        }
        if (o.optInt("v", 0) != 1) throw new IllegalArgumentException("This pairing code is from a different version of SignDesk.");
        String id = o.optString("id", "");
        String secret = o.optString("secret", "");
        String server = o.optString("server", "");
        try {
            id = UUID.fromString(id).toString();
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("The pairing code is incomplete. Copy the whole code from Admin → Connectors.");
        }
        if (secret.length() < 32) throw new IllegalArgumentException("The pairing code is incomplete. Copy the whole code from Admin → Connectors.");
        if (!server.startsWith("http://") && !server.startsWith("https://")) {
            throw new IllegalArgumentException("The pairing code has no valid server address.");
        }
        return new PairingCode(server, id, secret);
    }
}
