# SignDesk Signer (Android)

A small Android app for people who sign. It opens the SignDesk server's signer pages:

1. The employee enters **their CNIC** → 2. a staff member enters **their own access code** → 3. **the employee's
documents to sign** → tap one → sign it.

Staff access codes are set by an admin in **Admin → Users → Access code**. After signing, **Back to my documents**
returns to the list. The app signs out after 5 minutes without a tap, so shared tablets are safe.

## Build

Needs JDK 17 and the Android SDK (platform 34, build tools 34.0.0).

```bash
cd android
./gradlew assembleDebug                      # app/build/outputs/apk/debug/app-debug.apk
./gradlew assembleDebug -PsigndeskServer=https://sign.yourcompany.com   # pre-fill the server address
```

`local.properties` must point at the SDK (`sdk.dir=C:/Users/<you>/AppData/Local/Android/Sdk`); Android Studio writes it for you.

## Install on a tablet

1. Copy `app-debug.apk` to the tablet (USB, email, shared drive) and open it. Allow installing from that source when Android asks.
2. Open **SignDesk Signer** and enter the server address, e.g. `https://sign.yourcompany.com`.
   While testing on the office network you can use the PC running SignDesk: `http://<PC IP address>:5173`
   (`npm run dev`) or `http://<PC IP address>:4000` (after `npm run build`). The PC's firewall must allow it.
3. To change the server later: **Settings → Server address** at the bottom of the sign-in screen.

Use **https** for real use: the app allows plain http only so it can be tested on a local network.

## ZKTeco fingerprint scanners

Thumbprint fields offer **Scanner on this device** when the app has scanner support, plus **Take photo / Choose image**.

To add ZKTeco support (ZK9500, SLK20R, Live20R … connected with a USB-OTG cable):

1. Download **ZKFinger SDK for Android** from ZKTeco (or get it from your ZKTeco supplier).
2. Copy its `.jar`/`.aar` files into `app/libs/`, and its native libraries into `app/libs/jniLibs/<abi>/`
   (see `app/libs/README.md`).
3. Rebuild. `app/build.gradle` then compiles in `src/zkteco/java/.../ZkFingerprintReader.java`.

The driver finds any USB device from ZKTeco (vendor id 0x1B55), asks Android for permission to use it and captures one
image. It does not extract, store or match fingerprint templates.

### Live capture (pair the tablet)

Pair the tablet so its captures are recorded as live scanner captures, and so it can fill fields set to **Live
fingerprint scanner only**:

1. An administrator registers the tablet in SignDesk: **Admin → Connectors → Register connector** (e.g. "Reception
   tablet"). Do this in the tablet's browser so the pairing code can be copied on the tablet itself. Don't send the code
   by email or chat.
2. In the app: **Settings → Fingerprint scanner**, paste the code, tap **Pair**. The app checks the code with the
   server before saving it.

The tablet then works like a PC running the SignDesk Connector: the signing page opens a capture session on the
server, the app captures and sends the image straight to the server (signed with the tablet's key), and the page only
shows the server's preview. The key is kept encrypted with the Android Keystore; the web pages never see it.
**Settings → Fingerprint scanner → Unpair** removes it from the tablet; revoke the connector in Admin → Connectors to
stop the old code working anywhere. After changing the server address, pair again.

Without pairing, thumbprint fields keep the older **Scanner on this device** option: the image is passed to the page
and sent like an uploaded image.

**Not yet tested with a real scanner.** The driver builds against the ZKTeco SDK files shipped in
[github.com/Mamasodikov/zk_finger_10](https://github.com/Mamasodikov/zk_finger_10) (`android/libs`: the three `.jar` files,
and the `arm64-v8a` / `armeabi-v7a` libraries). That repository's BSD licence covers its own code; the ZKTeco files carry
no licence from ZKTeco, so check with your ZKTeco supplier before distributing the app outside your organisation.
ZKTeco's class names can differ between SDK versions: if the build fails on that file with another SDK, compare it
with the sample app included in that SDK. The rest of the live capture
(pairing, signing requests, the capture flow) has unit tests: `./gradlew testDebugUnitTest`.

iPhones and iPads can't use these USB scanners; signers there can photograph their thumbprint instead.

## Release builds

`./gradlew assembleRelease` currently signs with the debug key, which is fine for installing directly on your own
tablets. To publish on Google Play, create your own signing key and add a `signingConfigs.release` block to
`app/build.gradle` (keep the key file out of git).
