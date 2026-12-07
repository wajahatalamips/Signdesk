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
3. To change the server later: **Server settings** at the bottom of the sign-in screen.

Use **https** for real use: the app allows plain http only so it can be tested on a local network.

## ZKTeco fingerprint scanners

Thumbprint fields offer **Scanner on this device** when the app has scanner support, plus **Take photo / Choose image**.

To add ZKTeco support (ZK9500, SLK20R, Live20R … connected with a USB-OTG cable):

1. Download **ZKFinger SDK for Android** from ZKTeco (or get it from your ZKTeco supplier).
2. Copy its `.jar`/`.aar` files into `app/libs/`, and its native libraries into `app/libs/jniLibs/<abi>/`
   (see `app/libs/README.md`).
3. Rebuild. `app/build.gradle` then compiles in `src/zkteco/java/.../ZkFingerprintReader.java`.

The driver finds any USB device from ZKTeco (vendor id 0x1B55), asks Android for permission to use it, captures one
image and stamps it into the document. It does not store or match fingerprint templates.

**Not yet tested with a real scanner or with the SDK files**: ZKTeco's class names can differ between SDK versions.
If the build fails on that file, compare it with the sample app included in the SDK.

iPhones and iPads can't use these USB scanners; signers there can photograph their thumbprint instead.

## Release builds

`./gradlew assembleRelease` currently signs with the debug key, which is fine for installing directly on your own
tablets. To publish on Google Play, create your own signing key and add a `signingConfigs.release` block to
`app/build.gradle` (keep the key file out of git).
