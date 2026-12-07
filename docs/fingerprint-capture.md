# Live fingerprint capture: design and API

How SignDesk captures a fingerprint or thumbprint live with a ZKTeco ZK9500 and places it on a document. Covers the
flow, the HTTP APIs, the data kept, the security controls and the tests. For installing the connector on signing PCs, see
[connector/README.md](../connector/README.md). Android tablets do the same job inside the SignDesk Signer app; see
[Android tablets](#android-tablets-signdesk-signer-app). For server settings, see [DEPLOYMENT.md](../DEPLOYMENT.md#live-fingerprint-capture-zk9500).

## What it is and isn't

- It **is** a live capture of a fingerprint impression, bound to one signer, one field and one version of one document,
  then stamped into the PDF before it is sealed. It comes with an audit record of the device, time, consent and image hash.
- It **is not** identity verification. No templates are extracted, nothing is compared or matched, and SignDesk doesn't
  claim that the finger belongs to the signer. The certificate page says "captured live with scanner", not "verified".

## Flow

```
Signer's browser                 SignDesk server                       SignDesk Connector (127.0.0.1)    ZK9500
     |  GET 127.0.0.1:52181/status  ------------------------------------------------>  |
     |  <---------------------------------- paired, connectorId, scanner connected ----  |
     |  [signer ticks consent]                                                           |
     |  POST /api/sign/:token/biometric-sessions {fieldId, connectorId, consent:true} -> |
     |  <- 201 {session, captureToken}   (only the token's SHA-256 is stored)            |
     |  POST 127.0.0.1:52181/capture {sessionId, captureToken, timeoutSec} -------------> |
     |                                                                  poll for finger ---> |
     |                                                                  <---- raw pixels --- |
     |                                 <-- POST /api/biometric/captures (HMAC-signed,        |
     |                                     Authorization: Capture <token>, PNG)              |
     |                                 --> 201 {imageSha256}                                 |
     |  <------------------------------------------------------------ 200 {ok, imageSha256} |
     |  GET /api/sign/:token/biometric-sessions/:id -> {session, preview}                    |
     |  [Use this fingerprint]  ...  POST /api/sign/:token/submit {values: {fieldId: {biometricSessionId}}}
     |                                 consumes the session in the signing transaction,
     |                                 stamps the PNG, seals the PDF, verifies the seal
```

If the capture fails (timeout, cancelled, no scanner, device error), the connector reports it with
`POST /api/biometric/captures/failure`. The session becomes `FAILED` and the page shows the reason with a way to retry.

### Session states

```
PENDING --capture delivered--> CAPTURED --used in submit--> CONSUMED
   |                              |
   |--connector failure--> FAILED |--recapture / cancel / revoke--> CANCELLED
   |--recapture / cancel / revoke--> CANCELLED
   '--session time passes--> EXPIRED  <--session time passes--' (image deleted)
```

- **Capture deadline** (`BIOMETRIC_CAPTURE_SECONDS`, default 90 s): the connector must deliver before this. A
  delivery after it is refused (409), and the session stays unusable until the purge marks it `EXPIRED`.
- **Session expiry** (`BIOMETRIC_SESSION_MINUTES`, default 20 min): the signer must submit before this.
- Opening a new session for a field cancels any open one for the same field and signer (recapture).
- Revoking a connector cancels its open sessions.

## Field option

Thumbprint and Fingerprint fields have a **Live fingerprint scanner only** option (`capturePolicy: "scanner"`) in the
editor. With it the signing page offers only the connector, and the server refuses an uploaded image for that field.
Without it, behaviour is unchanged: the signer can use any enabled driver or upload an image. Existing documents and
templates have no policy, so they keep working as before.

## API: signing page → server

All under `/api/sign/:token` (the signer's link token). Mutating requests need `X-Requested-With: fetch`. In the signer
app, `X-Signer-App` is sent as for every signing call. Rate limit: 40 requests per 15 minutes per IP on session creation.

### `POST /api/sign/:token/biometric-sessions`

Open a capture session for one field.

```json
{ "fieldId": "uuid", "connectorId": "uuid", "consent": true }
```

| Status | When |
|---|---|
| 201 | `{ session, captureToken, consentText }`. `captureToken` is single-use, and only its SHA-256 is stored. |
| 400 | `consent` is not `true`; the connector is unknown or revoked; the field isn't a thumbprint/fingerprint field |
| 403 | The field belongs to another signer |
| 404 | No such field on this document |
| 409 | The document is no longer open, the signer has already responded, or it's not their turn |

`session`: `{ id, fieldId, status, error, device, imageSha256, capturedAt, captureExpiresAt, expiresAt }`.

### `GET /api/sign/:token/biometric-sessions/:id`

`{ session, preview }`. `preview` is a PNG data URL while the session is `CAPTURED`, otherwise `null`. Only the signer
the session belongs to can read it (404 for anyone else). `Cache-Control: no-store`.

### `DELETE /api/sign/:token/biometric-sessions/:id`

Cancels the session and deletes the image (used for recapture and when the dialog is closed without using the capture).

### `POST /api/sign/:token/submit` (existing endpoint, extended)

For a thumbprint/fingerprint field, send `{ "biometricSessionId": "uuid" }` instead of `{ "image": ... }`. In the signing
transaction the server checks that the session:

- belongs to this signer and this field (400 otherwise);
- was captured for the current document SHA-256 (409 "The document changed after the fingerprint was captured");
- is `CAPTURED` and unexpired (409 "already used or has expired").

It then marks the session `CONSUMED` and deletes the image from the session. A replayed or concurrent submit can't use
it twice. The stamped field records `{ method: "scanner", device, serial, connectorId, imageSha256, width, height,
capturedAt, consentAt, biometricSessionId }`.

`GET /api/sign/:token` also returns `biometric.consentText`, the consent wording shown to the signer and stored with the session.

## API: connector → server

All under `/api/biometric`. Rate limit: 60 requests per minute per IP. Every request carries:

| Header | Value |
|---|---|
| `X-Connector-Id` | Connector UUID |
| `X-Connector-Timestamp` | Unix seconds. Must be within ±300 s of the server clock. |
| `X-Connector-Signature` | Lowercase hex HMAC-SHA256, key = the connector secret (UTF-8), message below |
| `X-Requested-With` | `fetch` |

Signed message (`\n`-separated):

```
{timestamp}
{METHOD}
{path and query, e.g. /api/biometric/captures}
{lowercase hex SHA-256 of the exact request body bytes; of the empty string for GET}
```

The server verifies over the raw bytes received, so the body must not be re-serialised after signing.
Implementations: `server/src/services/biometric.js` and `connector/src/SignDesk.Connector.Core/Backend/RequestSigner.cs`,
which are tested against the same vectors.

| Endpoint | Body | Responses |
|---|---|---|
| `GET /connector` | none | 200 `{ ok, connector: {id, name} }`. Pairing check and heartbeat (updates last seen). |
| `POST /captures` | `{ sessionId, image (base64 PNG), width, height, device: {model, serial}, capturedAt }` plus `Authorization: Capture <token>` | 201 `{ ok, imageSha256 }`. 400 if not an 8-bit greyscale PNG of the stated size. 401 for a wrong token or another connector. 409 if already used or past the capture deadline. |
| `POST /captures/failure` | `{ sessionId, reason: timeout\|cancelled\|no_device\|device_error, message? }` plus the capture token | 200, or 409 if the session isn't pending |

401 with "Connector clock is out of sync", "not registered (or was revoked)" or "signature is not valid" covers
authentication failures.

## API: admin

Permission `connectors.manage` (Admin and Super admin by default).

| Endpoint | |
|---|---|
| `GET /api/admin/connectors` | `{ connectors: [{ id, name, createdAt, createdBy, revokedAt, lastSeenAt, lastIp, device: {model, serial}, captures }] }` |
| `POST /api/admin/connectors {name}` | 201 `{ connector, pairingCode }`. The code (base64url JSON `{v:1, server, id, secret}`) is shown only this once. |
| `POST /api/admin/connectors/:id/revoke` | Refuses the connector from now on and cancels its open sessions |

`GET /api/documents/:id/audit` also returns `seal: { valid, reason?, signer?, sha256Matches }` for completed documents.

## Android tablets (SignDesk Signer app)

On a tablet with the ZK9500 on a USB-OTG cable, the **SignDesk Signer** app is the connector. It is registered and
revoked in Admin → Connectors like a PC, and runs the same protocol:

- **Pairing:** in the app, **Settings → Fingerprint scanner**, paste the pairing code. The app checks it with
  `GET /api/biometric/connector` against the server the app is set to before saving it. The key is encrypted with an AES
  key held in the Android Keystore and kept in the app's private storage, apart from the web pages, which never see it.
  A pairing is valid only for the server address it was made with: after changing the server in the app, pair again.
- **Page ↔ app:** instead of `http://127.0.0.1:52181`, the page calls the app's `window.SignDeskNative` bridge
  (answered only for pages from the app's server):

  | Method | Same as | Result |
  |---|---|---|
  | `connectorStatus()` | `GET /status` | JSON string, returned at once: `{ version, app: "android", paired, connectorId, name, busy, scanner }` |
  | `connectorCapture(requestId, sessionId, captureToken, timeoutSec)` | `POST /capture` | answered later through `window.__signdeskNativeResult(requestId, json)` with `{ ok, imageSha256, width, height }` or `{ ok: false, code, error }` (same codes) |
  | `connectorCancel(sessionId)` | `POST /cancel` | none |

- **App → server:** the same signed `POST /api/biometric/captures` and `/captures/failure` as the Windows connector
  (same signing vectors in its unit tests), with an 8-bit greyscale PNG made from the scanner's raw pixels. Pixel and
  PNG buffers are cleared after sending; nothing is written to storage.
- **Which option the page offers in the app:** paired → the live scanner (recorded as a scanner capture). Not paired →
  the older image-only scanner option (the image passes through the page like an upload) and photo/upload, as before;
  a **Live fingerprint scanner only** field then tells the signer the device must be paired. An older app version
  without these bridge methods is told to update.

The ZKTeco driver in the app (`android/app/src/zkteco/java/.../ZkFingerprintReader.java`) is compiled in only when
ZKTeco's Android SDK files are added to `android/app/libs`. Like the Windows SDK layer, it hasn't been run against the
SDK or a scanner yet.

## API: browser → connector (local)

`http://127.0.0.1:52181` (set `VITE_FP_CONNECTOR_URL` when building the client to change it). Only these requests are answered:

- `Origin` exactly equal to the paired server's origin, or one the PC's user added (403 otherwise, without CORS headers);
- `Host` of `127.0.0.1`, `localhost` or `[::1]` (421 otherwise; this blocks DNS rebinding).

CORS preflights are answered, including `Access-Control-Allow-Private-Network: true`.

| Endpoint | Body | Responses |
|---|---|---|
| `GET /status` | none | `{ version, paired, connectorId, server, busy, scanner: {connected, model, serial, width, height, problem} }` |
| `POST /capture` | `{ sessionId, captureToken, timeoutSec (5–60) }` | 200 `{ ok, imageSha256, width, height }` once the server has the image. Errors carry `{ error, code }`: 400 `bad_request`, 408 `timeout`, 409 `busy` or `not_paired`, 499 `cancelled`, 503 `no_device`, 500 `device_error`, or the server's own status with `server`. |
| `POST /cancel` | `{ sessionId }` | `{ cancelled }`. Only the capture for that session is cancelled. |

The image is never returned to the browser.

## Data kept

| Where | What | How long |
|---|---|---|
| `biometric_sessions.image_enc` | The PNG, AES-256-GCM encrypted with `BIOMETRIC_KEY` | Until submit consumes it, recapture or cancel discards it, or session expiry deletes it (the purge runs every 5 minutes) |
| `fields.value_file` | The PNG stamped on the document, as for any signature image | With the document |
| Signed PDF | The impression, stamped in place | With the document |
| `biometric_sessions` row | Signer, field, document hash, connector, device model and serial, image SHA-256, size, consent text and time, IP, user agent, status, error | `BIOMETRIC_RETENTION_DAYS` (default 365; 0 = keep) |
| Audit trail | "Fingerprint captured with scanner" (device, serial, image hash, size) and the signing event (method, device, serial) | With the document |

No separate, reusable fingerprint store exists: thumbprints and fingerprints are never saved to a signer's saved details.
Logs, the audit trail and the activity log never contain the image.

## Database

Migration `018_biometric_capture.sql` adds `biometric_connectors`, `biometric_sessions`, `capture_policy` on `fields` and
`template_fields`, and `fields.biometric_session_id`. It is plain SQL, applied on start like the others. To reverse it:

```bash
cd server && npm run db:rollback -- 018_biometric_capture
```

This runs `018_biometric_capture.down.sql`, which drops the tables and columns and removes the migration record. Fields
stamped with live captures keep their images and metadata. Back up first.

## PDF

- The impression is drawn with pdf-lib into the field's rectangle, keeping its aspect ratio (centred, never stretched),
  on the field's page. This holds for several pages, several fields and several signers.
- Rotated pages (90/180/270) are handled by the same placement code as signatures, so the image appears upright as viewed.
- Sealing is unchanged (`@signpdf`, PKCS#7). Before the sealed PDF is stored, the server verifies it: the ByteRange
  covers the whole file except the signature, the message digest matches, and the RSA signature is valid. A failed check
  stops completion.
- Completed documents can't be changed: new capture sessions and submits are refused once the document isn't `SENT`.

## Security controls (summary)

| Control | Where |
|---|---|
| HTTPS for the site; the connector is loopback-only (browsers treat `127.0.0.1` as secure, so an https page may call it) | Deployment, connector |
| Connector registration by an admin; pairing code shown once; key encrypted at rest (server: AES-GCM; PC: DPAPI) | Admin page, server, connector |
| Signed connector requests with timestamp window; per-connector revocation | `/api/biometric` |
| Single-use capture token, hashed at rest; capture deadline; session expiry | Sessions |
| Binding to signer, field, document SHA-256 and connector; consumed once inside the signing transaction | Submit |
| Origin allowlist and Host check on the local API; connector sends only to its paired server | Connector |
| Provenance check: 8-bit greyscale PNG of the reported size, from an authenticated connector with a valid token | `/api/biometric/captures` |
| Explicit consent per capture, with the text stored | Signing page, sessions |
| Rate limits on session creation and connector endpoints | Server |
| RBAC: `connectors.manage` | Server, admin page |
| Encrypted temporary storage; images deleted on use, cancel or expiry; configurable retention of metadata | Server |
| Audit without images (hashes only) | Audit trail |

A connector's provenance check confirms that an authenticated connector delivered a greyscale image from what it reports
as the scanner. It can't prove that a physical finger was on a ZK9500. A tampered PC or a stolen connector key could submit a
fabricated image. This is why connectors are registered per PC, and why keys are DPAPI-protected and can be revoked.

## Tests

- Server (`server/test/biometric.test.js`, run with `npm test`):
  - connector registration and signatures (bad, missing, stale, revoked);
  - session rules (consent, wrong signer, non-print field, unknown connector, completed document);
  - capture delivery (wrong token, other connector, duplicate, expired, non-greyscale or wrong size);
  - `no_device`, `timeout` and `cancelled` failures, cancellation and recapture;
  - signing with captures: scanner-only rejects uploads, cross-field use rejected, version mismatch, replay, two
    fields, two signers including a legacy upload;
  - sealed PDF verified, rotation, impressions on both pages;
  - retention purge; regression suite for existing flows.
- Connector (`connector/tests`, `dotnet test`): PNG encoding, request-signing vectors from the server, pairing codes and
  DPAPI storage, origin and host policy, one capture at a time, timeout, cancel, caller abort, unplug and replug,
  local API end to end with a fake server that checks signatures.
- Android app (`android/app/src/test`, `./gradlew testDebugUnitTest`): request-signing vectors from the server, greyscale PNG,
  pairing codes, and the capture flow against a local server that checks signatures (delivery, timeout reported,
  server refusal passed on, not paired, bad request, one capture at a time, cancel, status contains no key).
- Signing page in app mode (a browser with a stand-in for the app bridge, against the real server): old app told to
  update, unpaired app asks for pairing, paired app captures both fields, document completes, sessions consumed and
  images deleted, audit has the captures, seal valid.
- Synthetic images only. Tests never use real fingerprints.

## Not yet validated on hardware

The ZKFinger SDK calls (`connector/src/SignDesk.Connector.Core/Scanner/ZkNative.cs`) haven't been run against a ZK9500
because the development PC had no device, driver or SDK. Run `SignDeskScannerCheck.exe` on a PC with the scanner before rollout
(see the connector README). Everything above the SDK layer was tested with a synthetic scanner and with the real connector
against a real server.

The same applies to the Android app's ZKTeco driver (`ZkFingerprintReader.java`): it was compiled against stand-in
classes named after ZKTeco's sample API, not the real SDK, and has not run on a tablet with a scanner. Check one tablet
with the scanner before rollout: pair it, then sign a test document with a **Live fingerprint scanner only** field.
