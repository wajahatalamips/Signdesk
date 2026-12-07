# ZKTeco fingerprint SDK goes here

Copy the files from ZKTeco's **ZKFinger SDK for Android** into this folder, then rebuild:

- the `.jar` / `.aar` files (e.g. `zkandroidcore.jar`, `zkandroidfpreader.jar`, `zkandroidfingerservice.jar`)
- the native libraries into `jniLibs/<abi>/` (e.g. `jniLibs/arm64-v8a/libzkfp.so`, `jniLibs/armeabi-v7a/...`)

When this folder contains a `.jar` or `.aar`, `app/build.gradle` compiles in `src/zkteco/java`
(the ZKTeco scanner driver). Without them the app builds without scanner support.

These files are ZKTeco's and are not committed (see `android/.gitignore`).
