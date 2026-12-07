# Deploying SignDesk on-premises

For the team installing and running SignDesk on a company server. Templates for every file mentioned here are in [`deploy/`](deploy/).

## What runs where

```
Browsers / SignDesk Signer app
        │  HTTPS 443
        ▼
Reverse proxy (nginx, or IIS on Windows): TLS certificate, HTTP→HTTPS redirect
        │  HTTP 127.0.0.1:4000 (never exposed)
        ▼
SignDesk: one Node.js process (API + web pages)
        │                         │
        ▼                         ▼
PostgreSQL 13+             STORAGE_DIR on disk
(users, documents,         (PDFs, signature/thumbprint images,
 audit trail)               seal certificate key)
```

There is no separate front-end server: `npm run build` produces the web pages and the Node process serves them. Database tables are created and upgraded automatically when the service starts.

**Requirements**
- Node.js 24 LTS or newer (built and tested on Node 26).
- PostgreSQL 13 or newer, on the same machine or another one.
- 2 vCPU and 2 GB RAM is plenty for one office. Size the disk by how many PDFs you keep; signed copies are stored in addition to the originals.
- A DNS name (e.g. `sign.company.local`) and a TLS certificate for it.

## HTTPS is required

In production the sign-in cookie is marked *Secure*, so **browsers will not stay signed in over plain `http://`**. Put the reverse proxy with a certificate in front, even on an internal network. A certificate from your company CA is fine for domain-joined PCs, which already trust it. Phones and tablets need extra steps; see [Signer app](#signer-app-android).

## Secrets: what they are and where they live

All settings are environment variables, read from one file. The filled-in file is the only place that holds the credentials. Never commit it to git, and keep a copy in your password vault.

| Secret | Setting | Notes |
|---|---|---|
| Database password | `DATABASE_URL` | `postgres://signdesk:PASSWORD@host:5432/signdesk`. URL-encode special characters (`@` → `%40`, `:` → `%3A`, `/` → `%2F`, `#` → `%23`). |
| Session signing key | `JWT_SECRET` | 64+ random characters (`openssl rand -hex 48`). Changing it signs everyone out and invalidates every signer-app access code. |
| Fingerprint capture key | `BIOMETRIC_KEY` | 64 hex characters (`openssl rand -hex 32`). Encrypts connector keys and in-progress fingerprint images. If empty, it is derived from `JWT_SECRET`. Changing it (or `JWT_SECRET` while it is empty) means every fingerprint connector must be paired again. |
| First admin password | `SUPER_ADMIN_PASSWORD` | Used only to create the admin on first start. Remove it after the first sign-in. |
| PDF seal certificate | `SIGNING_CERT_P12` + `SIGNING_CERT_PASSPHRASE` | Optional. Without it, a self-signed key is generated in `STORAGE_DIR/keys/`. |
| Mail password | `SMTP_PASS` | Optional, for password-reset emails. |
| TLS private key | reverse proxy config | Lives with the proxy, not with SignDesk. |

**Linux:** `/etc/signdesk/signdesk.env`, owner `root`, group `signdesk`, mode `640`. systemd loads it through `EnvironmentFile=`. Keep the seal certificate at `/etc/signdesk/seal.p12` with the same ownership.

**Windows:** `<install dir>\server\.env`. The app reads `.env` from its working folder, which is the `server` folder. Restrict it to the service account and Administrators (commands below).

Settings already present in the process environment take precedence over the file. That lets you inject them from a vault or orchestration tool instead, if you have one.

Also sensitive, and not in the env file:
- **`STORAGE_DIR`** contains every signed document and, unless you supply your own certificate, the seal private key (`keys/`). Only the service account should be able to read it.
- **Backups** contain the same data. Store them encrypted, or on access-controlled storage.

## Install on Linux (Ubuntu/Debian/RHEL)

```bash
# 1. Service account and folders
sudo useradd --system --home /opt/signdesk --shell /usr/sbin/nologin signdesk
sudo mkdir -p /opt/signdesk /var/lib/signdesk/storage /etc/signdesk
sudo chown -R signdesk:signdesk /var/lib/signdesk && sudo chmod 750 /var/lib/signdesk

# 2. Database: edit the password in the file first
sudo -u postgres psql -f deploy/create-database.sql

# 3. Code and build
sudo git clone <repo-url> /opt/signdesk     # or copy a release archive
cd /opt/signdesk
sudo npm --prefix client ci && sudo npm --prefix client run build
sudo npm --prefix server ci --omit=dev
sudo chown -R root:signdesk /opt/signdesk   # the app can read its code but not change it

# 4. Settings
sudo cp deploy/signdesk.env.example /etc/signdesk/signdesk.env
sudo nano /etc/signdesk/signdesk.env        # fill in DATABASE_URL, JWT_SECRET, APP_URL, admin, STORAGE_DIR
sudo chown root:signdesk /etc/signdesk/signdesk.env && sudo chmod 640 /etc/signdesk/signdesk.env

# 5. Service
sudo cp deploy/signdesk.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now signdesk
journalctl -u signdesk -f                   # expect "[db] applied migration ..." then "API listening"

# 6. Reverse proxy
sudo cp deploy/nginx-signdesk.conf /etc/nginx/sites-available/signdesk.conf   # edit server_name and cert paths
sudo ln -s /etc/nginx/sites-available/signdesk.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Firewall: open 443 (and 80, for the redirect) to users. Keep **4000 closed**: only nginx on the same machine should reach it. If PostgreSQL is on another server, allow 5432 from the SignDesk server only.

## Install on Windows Server

1. Install Node.js (LTS) and PostgreSQL. In pgAdmin or `psql`, run [`deploy/create-database.sql`](deploy/create-database.sql) after setting the password.
2. Copy the project to e.g. `D:\SignDesk\app` and create `D:\SignDesk\storage`. Then build:
   ```powershell
   cd D:\SignDesk\app
   npm --prefix client ci; npm --prefix client run build
   npm --prefix server ci --omit=dev
   ```
3. Copy `deploy\signdesk.env.example` to `D:\SignDesk\app\server\.env` and fill it in. Use `STORAGE_DIR=D:\SignDesk\storage`.
4. Run it as a service with [NSSM](https://nssm.cc) under a dedicated low-privilege account (e.g. `svc-signdesk`):
   ```powershell
   nssm install SignDesk "C:\Program Files\nodejs\node.exe" "src\index.js"
   nssm set SignDesk AppDirectory D:\SignDesk\app\server
   nssm set SignDesk ObjectName .\svc-signdesk "<password>"
   nssm set SignDesk AppStdout D:\SignDesk\logs\signdesk.log
   nssm set SignDesk AppStderr D:\SignDesk\logs\signdesk.log
   nssm start SignDesk
   ```
5. Lock down the secrets and the storage folder:
   ```powershell
   icacls D:\SignDesk\app\server\.env /inheritance:r /grant:r "Administrators:F" "svc-signdesk:R"
   icacls D:\SignDesk\storage /inheritance:r /grant:r "Administrators:F" "svc-signdesk:(OI)(CI)M"
   ```
6. Set up HTTPS in front: **IIS** with the *URL Rewrite* and *Application Request Routing* modules, reverse-proxying to `http://127.0.0.1:4000`. Bind the certificate on 443, and raise the upload limit (`maxAllowedContentLength` 31457280). Keep port 4000 blocked in Windows Firewall.

## Check it works

- `https://sign.company.local/api/health` returns `{"ok":true,...}`; it also confirms the database connection.
- Sign in as `SUPER_ADMIN_EMAIL`, change the password under **My account**, then delete `SUPER_ADMIN_PASSWORD` from the env file and restart.
- Migrations and the admin account are applied automatically on every start. To apply them without starting the server (e.g. before an upgrade), run `npm run db:migrate` in `server` with the same environment (Linux: `sudo -u signdesk bash -c 'set -a; . /etc/signdesk/signdesk.env; cd /opt/signdesk/server && npm run db:migrate'`).
- Open a PDF and sign it end to end.

## Signer app (Android)

The app is a thin shell around the web pages, so it needs the same https address.

1. Build it with the production address filled in (on a machine with JDK 17 and the Android SDK; see [android/README.md](android/README.md)):
   ```bash
   cd android && ./gradlew assembleRelease -PsigndeskServer=https://sign.company.local
   ```
2. Distribute `android/app/build/outputs/apk/release/app-release.apk` through your MDM, or install it by hand.

**Certificate warning:** Android apps do not trust certificates issued by a company CA that was installed on the phone by hand. With such a certificate the app shows "can't reach the server". Either:
- Use a certificate from a public CA for the SignDesk address (e.g. a company wildcard certificate), which works on every device with no setup; or
- Have the developer build the company CA certificate into the app before you distribute it.

## Live fingerprint capture (ZK9500)

Optional. Signers can capture a fingerprint or thumbprint live on a ZKTeco ZK9500 attached to a Windows PC, through
the **SignDesk Connector**, or to an Android tablet running the **SignDesk Signer** app. Design and API: [docs/fingerprint-capture.md](docs/fingerprint-capture.md). Installation
on signing PCs: [connector/README.md](connector/README.md).

**On the server**
1. Set `BIOMETRIC_KEY` in the env file (see the table above), and optionally `BIOMETRIC_CAPTURE_SECONDS`,
   `BIOMETRIC_SESSION_MINUTES` and `BIOMETRIC_RETENTION_DAYS` (defaults: 90 s, 20 min, 365 days). Restart. The
   database changes (migration 018) apply on start.
2. `APP_URL` must be the address people use in the browser (e.g. `https://sign.company.local`). It goes into each
   pairing code: the connector sends captures there, and accepts requests only from pages at that address.
3. The signing PCs must reach the server's https address. No inbound ports are needed on the PCs: the connector only
   listens on `127.0.0.1`.

**On each signing PC**
1. Install the ZK9500 driver and the 64-bit ZKFinger SDK from ZKTeco (admin rights, once).
2. Install `SignDeskConnector-<version>-x64.msi` (per user, no admin rights). Build it with
   `connector\installer\build.ps1` on a machine with the .NET 8 SDK.
3. **Admin → Connectors → Register connector**, then paste the pairing code into the connector.
4. Run `SignDeskScannerCheck.exe` once on the first PC (see the connector README). It is the real-device check;
   the SDK integration hasn't been validated on hardware yet.

**On each Android tablet** (SignDesk Signer app, ZK9500 on a USB-OTG cable)
1. Build the app with ZKTeco's Android SDK files in `android/app/libs` (see [android/README.md](android/README.md)).
2. **Admin → Connectors → Register connector** (open SignDesk in the tablet's browser to copy the code on the tablet),
   then in the app **Settings → Fingerprint scanner**, paste the code and tap **Pair**.
3. Plug in the scanner and allow SignDesk to use it when Android asks.

**Browsers:** Chrome and Edge may ask the signer to allow the site to "access devices on your local network". It must
be allowed. Firefox works too. The connector is http on `127.0.0.1`, which browsers allow from an https page.

**Retention:** captured images are encrypted while a signing is in progress and deleted when used, cancelled or expired.
Only the copy stamped on the document is kept, with the document. Capture records (no images) are deleted after
`BIOMETRIC_RETENTION_DAYS`.

**Rolling back** the database part: `cd server && npm run db:rollback -- 018_biometric_capture` (back up first). Live
captures already stamped on documents remain.

## Backups

Both parts are needed. A database without the files, or files without the database, cannot be restored on its own.

- **Linux:** [`deploy/backup.sh`](deploy/backup.sh) writes a `pg_dump` and an archive of `STORAGE_DIR` to `/var/backups/signdesk` and keeps 14 days. Run it from root's cron (the line is in the script), then copy that folder off the server.
- **Windows:** schedule the same two steps: `pg_dump --format=custom --file=... <DATABASE_URL>`, and a copy or zip of `D:\SignDesk\storage`.

**Restore:**
1. Stop the service.
2. Restore the database: `pg_restore --clean --if-exists -d <DATABASE_URL> db-XXXX.dump`.
3. Put back the matching `STORAGE_DIR` archive.
4. Start the service.

Test a restore on a spare machine at least once.

## Upgrading

```bash
cd /opt/signdesk && sudo git pull           # or unpack the new release
sudo npm --prefix client ci && sudo npm --prefix client run build
sudo npm --prefix server ci --omit=dev
sudo systemctl restart signdesk             # database changes apply automatically on start
```

Take a backup first. Database changes are not undone by going back to older code; to roll back, restore the backup taken before the upgrade.

## Logs and monitoring

- Logs go to stdout/stderr: `journalctl -u signdesk` on Linux, the NSSM log file on Windows.
- Monitor `GET /api/health`: HTTP 200 means the app and database are up.
- Watch free disk space on `STORAGE_DIR`.

## Settings reference

All settings, with comments, are in [`deploy/signdesk.env.example`](deploy/signdesk.env.example). Required in production: `NODE_ENV=production`, `DATABASE_URL`, `JWT_SECRET` and `APP_URL`. The service refuses to start without the first two.
