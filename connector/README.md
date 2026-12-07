# SignDesk Connector (Windows)

The SignDesk Connector is a small tray app that runs on each Windows PC with a **ZKTeco ZK9500** fingerprint
scanner. When a signer clicks **Scan fingerprint** on the signing page, the connector:

1. reads the impression from the scanner through ZKTeco's ZKFinger SDK (`libzkfp.dll`),
2. encodes it as an 8-bit greyscale PNG, unchanged,
3. sends it **directly to the SignDesk server**, signed with the connector's key and the single-use capture token
   for that signer, field and document version.

The signing page never receives the image from the connector. It gets a preview from the server. The connector
keeps no copy.

The impression is only placed on the document. Nothing in SignDesk or the connector compares fingerprints, builds
templates or identifies people.

## Status: hardware validation still to do

Everything except the scanner itself was built and tested without a ZK9500, because the build PC had no scanner,
driver or SDK:

| Part | How it was checked |
|---|---|
| Local API, origin and host checks, private-network preflight, one capture at a time, timeout, cancel, unplug and replug, failure reporting | 46 automated tests with a synthetic scanner (`tests/`) |
| Request signing | Test vectors produced by the server's own code |
| PNG encoding | Decoded again and compared pixel by pixel |
| Pairing, signed heartbeat, `no_device` reported to the server, other web origins blocked | The real connector exe against a running SignDesk server, on a PC without a scanner |
| MSI | Built, silently installed, inspected, uninstalled cleanly |
| **ZKFinger SDK calls** (`Scanner/ZkNative.cs`) | **Not run against a device.** The function names, parameter codes (1 = width, 2 = height, 1101–1103 = vendor/product/serial) and error codes follow ZKTeco's published `libzkfp` API. Confirm them against the SDK version you install. |

**Before rollout,** run the scanner check (below) on one PC with a real ZK9500. If anything in it fails, the
fix is in `ZkNative.cs` / `ZkFingerprintScanner.cs` only; nothing else touches the SDK.

## Install on a signing PC

1. Install the **ZK9500 driver and ZKFinger SDK (64-bit)** from ZKTeco (this needs admin rights, once per PC).
   Device Manager should then show the scanner without a warning.
2. Run `SignDeskConnector-1.0.0-x64.msi`. It installs for the current Windows user (no admin rights) into
   `%LOCALAPPDATA%\Programs\SignDesk Connector`, adds a Start menu entry, starts with Windows, and starts now.
3. In SignDesk, an admin opens **Admin → Connectors → Register connector**, names it (e.g. "HR desk 2") and copies the
   pairing code. The code is shown once.
4. In the connector window (double-click the fingerprint icon in the taskbar tray), paste the code and click **Pair**.
   The connector checks the code with the server before saving it.

The connector's window shows the scanner status, the server it is paired with and recent activity.

**Several Windows users on one PC:** each user installs and pairs their own copy. Pairing is stored per user and
encrypted with Windows DPAPI.

## Scanner check (proof of concept, run this first)

`SignDeskScannerCheck.exe` is installed next to the connector. It only talks to the scanner: no server and no network.

```
"%LOCALAPPDATA%\Programs\SignDesk Connector\SignDeskScannerCheck.exe" C:\Temp\check.png --timeout 30
```

It loads `libzkfp.dll`, initialises the SDK, counts devices, opens the scanner, prints its model, serial and image size, waits
for a finger, saves the image as a PNG and then asks you to unplug the scanner to test disconnect detection. Look at
the PNG, then delete it.

| Exit code | Meaning |
|---|---|
| 0 | Everything worked |
| 2 | `libzkfp.dll` not found or not 64-bit: install the 64-bit SDK, or put the DLL next to the exe |
| 3 | SDK initialisation failed |
| 4 | No scanner found |
| 5 | Scanner found but could not be opened (another program using it?) |
| 6 | No finger placed in time |
| 7 | Capture error |

## Troubleshooting

| What the signer sees | Cause and fix |
|---|---|
| "SignDesk Connector not found on this computer" | The connector isn't running (start it from the Start menu), **or** this page's address isn't allowed. The paired server's address is always allowed; if people open SignDesk by a different address (IP vs name, http vs https, another port), add it under **Other web addresses** in the connector window. |
| "libzkfp.dll not found" | Install the ZKFinger SDK (64-bit), or copy `libzkfp.dll` into the connector's folder. |
| "No fingerprint scanner connected" | Check the cable and Device Manager. The connector notices a replugged scanner within about 3 seconds. |
| "The scanner could not be opened" | Close ZKTeco's demo app or any other program using the scanner. |
| "Connector clock is out of sync" | Correct the PC's date, time and time zone (the limit is 5 minutes). |
| "This connector is not registered (or was revoked)" | Register a new connector in Admin → Connectors and pair again. |
| Browser asks to "access devices on your local network" | Allow it for the SignDesk site (Chrome/Edge). The connector is only on `127.0.0.1`. |
| "Port 52181 is in use" (connector window) | Another program uses that port. Change the port in the connector **and** build the web client with `VITE_FP_CONNECTOR_URL=http://127.0.0.1:<port>`. |

The logs are in `%LOCALAPPDATA%\SignDesk Connector\logs` (tray menu → Open log folder), kept 14 days. They record events
and session ids only: never images, tokens or keys.

## Security model

- **Loopback only.** The local API listens on `127.0.0.1:52181` and is not reachable from the network. It answers only
  requests whose Host is `127.0.0.1`/`localhost` (DNS rebinding is refused) and whose `Origin` is exactly the paired
  server or an address the user added.
- **The connector chooses where data goes.** It only ever sends to the server in its pairing, never to an address
  supplied by a web page.
- **Every request to the server is signed:** HMAC-SHA256 with the connector key over the timestamp, method, path and
  body hash. A capture is also bound to its session by a single-use token, which the server accepts once, before its
  deadline, for that connector only.
- **The key is stored** with Windows DPAPI (current user) in `%LOCALAPPDATA%\SignDesk Connector\settings.json`.
  Revoking the connector in SignDesk stops it at once.
- **No retention on the PC.** Raw pixels and the PNG are cleared from memory once sent, and nothing is written to disk.

## Build

Needs the .NET 8 SDK on Windows. For the installer, the WiX SDK is fetched from NuGet automatically.

```powershell
dotnet test tests\SignDesk.Connector.Tests          # 46 tests, no hardware needed
powershell -ExecutionPolicy Bypass -File installer\build.ps1
# -> installer\bin\x64\Release\SignDeskConnector-1.0.0-x64.msi
```

To bundle the SDK DLL into the MSI, put `libzkfp.dll` in `installer\sdk\` before building. It is not in the repository
because ZKTeco licenses the SDK. The ZK9500 USB driver is never bundled; it needs a separate admin install.

| Project | What it is |
|---|---|
| `src/SignDesk.Connector.Core` | Scanner access (`Scanner/`), PNG encoder, capture coordinator, signed server client, local API |
| `src/SignDesk.Connector` | Tray app (`SignDeskConnector.exe`) |
| `src/SignDesk.Connector.Poc` | Scanner check (`SignDeskScannerCheck.exe`) |
| `tests/SignDesk.Connector.Tests` | xUnit tests with a synthetic scanner |
| `installer` | WiX v5 MSI |

### Other ZKTeco devices

The connector targets the ZK9500. Other USB scanners supported by the ZKFinger SDK (e.g. ZK4500, SLK20R) use the same
API and may work, but they are untested. **ZKTeco K40** and similar
attendance terminals are networked time clocks with their own fingerprint database. They don't offer live image
capture to a PC application, and they aren't supported.
