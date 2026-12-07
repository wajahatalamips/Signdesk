# SignDesk

Self-hosted document signing. Upload a PDF, place signature, initials, **thumbprint**, name, date, text and checkbox fields for each signer, then share a private signing link with each person. When everyone has signed, the app produces a PDF with every value stamped in, a certificate-of-completion page, and a digital seal (PKCS#7) that shows if the file is changed later.

"SignDesk" is a placeholder name: set `APP_NAME` in `server/.env` and replace `client/public/favicon.svg` to rebrand.

## Stack

- **server/**: Node.js (Express 5), PostgreSQL (`pg`, plain SQL migrations), pdf-lib + @signpdf for stamping and sealing
- **client/**: React 19 + Vite, pdf.js for rendering

## Run it locally

Requires Node.js 20 or later. PostgreSQL does not need to be installed: a local copy runs from npm for development.

```bash
npm run install:all
cp server/.env.example server/.env      # optional for dev; defaults work
npm run dev                             # starts database, API (:4000) and web app (:5173)
```

Open http://localhost:5173 and create an account.

Run the API tests (with the database running):

```bash
npm test
```

## How it works

1. **Upload**: the PDF is stored with its SHA-256 recorded.
2. **Prepare**: add signers (name, optional email, optional **access code**), choose whether they must sign in order, and place fields on the pages.
3. **Create links**: each signer gets a random, unguessable link (`/s/<token>`). Share it however you like (chat, email, etc.). If you set an access code, share it separately. You can replace a link at any time, and the old one stops working.
4. **Sign**: the signer opens the link, draws or types their signature, captures a thumbprint, fills in the other fields and confirms consent. The signing date is set by the server, not the browser.
5. **Complete**: after the last signer, the server stamps all values into the PDF, appends a certificate page (signers, IP addresses, devices, signature and thumbprint images, full audit trail), and seals the file with a digital signature.

### Placing and editing fields

- **Add**: drag a field from the panel onto the page (or click it, then click the page).
- **Move / resize**: drag the field; drag any corner or edge handle to resize. Arrow keys nudge by 1 pt (Shift: 10 pt).
- **Copy / paste**: Ctrl+C, then Ctrl+V pastes onto the page you last clicked. Ctrl+X cuts, Ctrl+D duplicates, Delete removes.
- **Values**: double-click a Full name or Text field to type its value on the page. The signer sees it filled in and can change it, unless you tick "Signer can't change this value"; then the server stamps your value whatever the signer sends.
- **Properties panel**: change type and signer, value, font size (Full name, Date, Text; "Auto" fits the field height), and exact position and size in points.

### Saved signatures

Signers don't have to redraw their signature or initials every time:

- **Account holders** save them under **My signature** (draw or type, edit, delete). When they're logged in and open a signing link sent to their own email, clicking an empty signature field fills in the saved one straight away. They can also tick "Save to my account" while signing.
- **Signers without an account** can tick "Remember on this device" (off by default). It's stored only in that browser, kept separately for each signer, and can be removed with "Forget on this device".

Clicking a filled field opens the editor, with the saved version first and "Draw new" / "Type" alongside. Signed documents keep their own copy of the image, so editing or deleting a saved signature never changes a signed document. Thumbprints are never saved; they're captured fresh every time. The audit trail records when a saved signature was used (`method: saved`).

Account signatures are never looked up by email alone: only a signed-in user gets their own.

### Saved signer details

Signers don't have to fill in the same details on every document from the same sender:

- When someone signs, their **signature, initials, full name and labelled Text fields** are saved on the sender's contact for them. A contact is created if needed; signers without an email aren't saved. **Thumbprints are never saved**: they're captured fresh for every document. Dates and values the sender locked aren't saved either.
- On the next document that sender sends them, those fields are **filled in automatically**. The signer checks them and changes anything that's different. Text fields match by label, ignoring case and spacing ("Address" fills "address").
- If they changed a saved detail, they're asked on **Finish**: **Update saved details** (use the new values from now on) or **Only for this document** (keep the old saved values). The document is always signed with what's on it.
- The sender sees "N saved details" on the contact in **Contacts** and can **Forget details**. Deleting a contact also deletes them. Each sender's contacts are separate, so another user's documents never see these details.

**Trade-off:** these details fill in for whoever opens a signing link sent to that contact. That includes the sender, who has every link. Nothing confirms that the person signing is the person whose signature was saved. The audit trail records `method: saved` when a saved signature is used, and the signing event records the signer's choice (`savedDetails`). If you need stronger proof of who signed, rely on the access code and the fresh thumbprint.

Every action is written to an **append-only audit trail**. Each entry includes the hash of the previous one, so editing or deleting a row is detected and shown in the app.

## Thumbprint scanners

Browsers can't access USB fingerprint scanners directly. Scanner vendors provide a small service that runs on the signer's PC, and the signing page talks to it at `localhost`. Two are built in (`client/src/lib/fingerprint.js`):

| Driver | Device | Local service | Default endpoint |
|---|---|---|---|
| `secugen` | SecuGen Hamster series | SecuGen WebAPI (SgiBioSrv) | `https://localhost:8443/SGIFPCapture` |
| `mantra` | Mantra MFS100 / MFS110 | Mantra MFS100 client service | `http://localhost:8004/mfs100/capture` |
| `upload` | none | — | signer uploads an image of their thumbprint |

- Install the vendor's driver **and** its web/client service on each PC where people will sign with a scanner.
- SecuGen's service uses a self-signed HTTPS certificate. Open `https://localhost:8443` once in the signer's browser and accept it.
- Chrome and Edge may ask the signer for permission to access devices on the local network. They must allow it.
- Endpoints and the list of offered methods are configurable in `client/.env` (see `client/.env.example`). Rebuild the client after changing them.
- Other scanners: add a driver object with a `capture()` that returns `{ image (PNG data URL), quality, device }`.

The scanner integrations were tested against simulated service responses that follow the vendors' documented formats, not against physical devices. Check against your device's SDK version.

The captured thumbprint is stored as an image, stamped into the PDF and shown on the certificate with the device name and quality score. It records *that* a thumbprint was given. It is **not** biometric matching or identity verification.

## Contacts

Each user has a private contact book (**Contacts** in the menu): name, email, phone, company, job title.

- One contact per email per user (case-insensitive). Deleting a contact hides it but doesn't affect documents already sent.
- **Import** a CSV with `Name` and `Email` columns (`Phone`, `Company`, `JobTitle` optional; comma, semicolon or tab separated). Invalid rows and existing emails are skipped and listed. **Export** downloads all contacts as CSV.
- When adding signers, type a name or email to pick from contacts. New signers with an email can be saved to contacts (ticked by default). A signer whose email matches a contact is linked to it automatically.

## Sign yourself

**Sign yourself** on the Documents page: upload a PDF, place your own fields (you're added as the signer automatically), then **Sign now**. You get the same sealed PDF and audit trail as any other document.

## Templates

A template is a PDF plus fields assigned to **roles** (e.g. "Tenant", "Landlord") rather than named people. Open **Templates** in the menu.

- **Create**: upload a PDF with **New template**, or open any document and choose **Save as template** (its signers become roles named "Signer 1", "Signer 2"… which you can rename).
- **Use**: pick the person for each role (search your contacts or type a name and email), then **Create signing links**, or create a draft to adjust fields first.
- **Using a template never changes it.** Each use copies the PDF and fields into a new, independent document. Editing or deleting the template later doesn't affect documents already created from it. The document's audit trail records which template it came from.
- **Bulk send**: one row = one separate document with its own signing links (up to 200 rows at a time). Type rows or import a CSV with columns like `Tenant name`, `Tenant email`, `Tenant access code` (download **Sample CSV** for the exact headings). Tick "same person on every row" for a role like the landlord who signs every copy. Afterwards, download all links as CSV.
- **Share with all users**: others can use and duplicate it, but only you can edit or delete it. **Duplicate** makes your own editable copy.

## Users and roles

| Role | Can do |
|---|---|
| **User** | Own documents, saved signatures, change own password |
| **Admin** | Everything a User can, plus the **Admin** page: see all users and documents (titles and status only), create regular users, disable/enable them, reset their passwords |
| **Super admin** | Everything an Admin can, plus manage admins, change roles, and delete accounts (with all their documents) |

- The Super admin in `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` (`server/.env`) is created on startup if it doesn't exist. The password is only used at creation, so change it afterwards under **My account**.
- Nobody can disable, demote or delete their own account, so there is always at least one Super admin.
- Disabling a user, resetting their password, or a user changing their own password signs that user out on all devices.
- Set `ALLOW_SIGNUP=false` to close public sign-up. Admins can still create accounts.
- Admins see document titles and status, not document contents.

## Production

```bash
npm run install:all
npm run build                 # builds client/dist, which the API server then serves
NODE_ENV=production npm start # one process on PORT (default 4000)
```

Required in production (`server/.env`):

- `DATABASE_URL`: your PostgreSQL 13+ server. The database must use UTF8 encoding (the server refuses to start otherwise), e.g. `CREATE DATABASE signdesk ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`
- `JWT_SECRET`: a long random string
- `APP_URL`: the public https URL (used in signing links)

Recommended:

- Run behind HTTPS (e.g. Caddy or nginx). Set `TRUST_PROXY` so signer IP addresses are recorded correctly.
- `SIGNING_CERT_P12` / `SIGNING_CERT_PASSPHRASE`: a certificate from a trusted CA (e.g. an Adobe AATL document-signing certificate). Without it, a self-signed certificate is generated in `storage/keys/`. The seal still shows tampering, but PDF readers report the signer identity as "unknown".
- `SMTP_*`: needed for password-reset emails. Without it, reset links are printed to the server log.
- Back up both the database and the `STORAGE_DIR` folder. PDFs and signature images live on disk.

## Known limitations

- Text stamped into the PDF uses a standard font that covers Western European characters only. Other scripts (e.g. Urdu, Arabic) appear as `?` in the final PDF. Fix by embedding a Unicode TTF font with `@pdf-lib/fontkit`.
- Password-protected PDFs are rejected.
- No email delivery of signing links (by design): links are copied and shared manually.
