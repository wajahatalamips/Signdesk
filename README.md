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

Browsers can't access USB fingerprint scanners directly. A small service runs on the signer's PC, and the signing page talks to it at `localhost`. These are built in (`client/src/lib/fingerprint.js`):

| Driver | Device | Local service | Default endpoint |
|---|---|---|---|
| `connector` | ZKTeco ZK9500 | **SignDesk Connector** ([connector/](connector/README.md)) | `http://127.0.0.1:52181` |
| `secugen` | SecuGen Hamster series | SecuGen WebAPI (SgiBioSrv) | `https://localhost:8443/SGIFPCapture` |
| `mantra` | Mantra MFS100 / MFS110 | Mantra MFS100 client service | `http://localhost:8004/mfs100/capture` |
| `upload` | none | — | signer uploads an image of their thumbprint |

- Install the vendor's driver **and** its web/client service on each PC where people will sign with a scanner.
- SecuGen's service uses a self-signed HTTPS certificate. Open `https://localhost:8443` once in the signer's browser and accept it.
- Chrome and Edge may ask the signer for permission to access devices on the local network. They must allow it.
- Endpoints and the list of offered methods are configurable in `client/.env` (see `client/.env.example`). Rebuild the client after changing them.
- Other scanners: add a driver object with a `capture()` that returns `{ image (PNG data URL), quality, device }`.

**ZK9500 through the SignDesk Connector** is the live-capture path. The connector is SignDesk's own Windows tray app; an admin
registers each PC under **Admin → Connectors**. Unlike the vendor drivers, the image goes from the connector straight
to the server, bound to a single-use capture session for that signer, field and document version. The signer gives
explicit consent each time, previews the capture and can recapture. A field can be set to **Live fingerprint scanner only** in the
editor, and the server then refuses uploads for it. Design, API and security: [docs/fingerprint-capture.md](docs/fingerprint-capture.md).
The ZKFinger SDK calls haven't been run against a physical ZK9500 yet. Run the scanner check in the connector README first.

The SecuGen and Mantra integrations were tested against simulated service responses that follow the vendors' documented formats, not against physical devices. Check against your device's SDK version.

The captured thumbprint is stored as an image, stamped into the PDF and shown on the certificate with the device name and quality score. It records *that* a thumbprint was given. It is **not** biometric matching or identity verification.

## Employee detail and fingerprint fields

Besides Signature, Initials, Thumbprint, Full name, Date, Text and Checkbox, the field editor has:

- **Fingerprint:** captured like a thumbprint (USB scanner, the tablet's scanner in the signer app, or a photo/upload)
  and stamped on the PDF as an image. Fingerprints, like thumbprints, are never saved for reuse.
- **Employee details:** Employee ID, Employee code, Employee name, Father name, CNIC and Email. When the signer is an
  employee (the agreement was uploaded for them, or their signer email matches an employee's), these fill in from the
  Employees register and the signer can't change them; the server stamps the register's values whatever the browser
  sends. For a signer who isn't an employee, or a value missing from the register, the signer types it (CNIC must be
  13 digits, email must be valid).

## Contacts

Each user has a private contact book (**Contacts** in the menu): name, email, phone, company, job title.

- One contact per email per user (case-insensitive). Deleting a contact hides it but doesn't affect documents already sent.
- **Import** a CSV with `Name` and `Email` columns (`Phone`, `Company`, `JobTitle` optional; comma, semicolon or tab separated). Invalid rows and existing emails are skipped and listed. **Export** downloads all contacts as CSV.
- When adding signers, type a name or email to pick from contacts. New signers with an email can be saved to contacts (ticked by default). A signer whose email matches a contact is linked to it automatically.

## Sign yourself

**Sign yourself** on the Documents page: upload a PDF, place your own fields (you're added as the signer automatically), then **Sign now**. You get the same sealed PDF and audit trail as any other document.

## Documents (reusable templates) and signing requests

In the menu, **Documents** are reusable templates and **Signing requests** are the individual copies sent out to be signed. The code and API still call them templates (`/api/templates`) and documents (`/api/documents`).

A document is a PDF plus fields assigned to **roles** (e.g. "Tenant", "Landlord") rather than named people.

- **Create**: upload a PDF with **New document**, or open any signing request and choose **Save to Documents** (its signers become roles named "Signer 1", "Signer 2"… which you can rename).
- **Use**: pick the person for each role (search your contacts or type a name and email), then **Create signing links**, or create a draft to adjust fields first.
- **Using a document never changes it.** Each use copies the PDF and fields into a new, independent signing request. Editing or deleting the document later doesn't affect signing requests already created from it. The audit trail records which document it came from.
- **Bulk send**: one row = one separate signing request with its own links (up to 200 rows at a time). Type rows or import a CSV with columns like `Tenant name`, `Tenant email`, `Tenant access code` (download **Sample CSV** for the exact headings). Tick "same person on every row" for a role like the landlord who signs every copy. Afterwards, download all links as CSV.
- **Share** with people, teams or everyone. **Duplicate** makes your own editable copy.

### Document types

Documents and signing requests can have a **type**: Employee Agreement, Offer Letter, Non-Disclosure Agreement, Contract, Policy Acknowledgement, Consent Form and Invoice come built in. Both lists can be filtered by type.

- Pick the type in the editor. If it isn't in the list, choose **+ Add a new type…** and type its name (anyone who can create documents can add types).
- A signing request created from a document gets the document's type. Agreements uploaded from the **Employees** page are typed **Employee Agreement** automatically.
- The type of a signing request can be changed at any time on its **Info** tab (it's only a label; the change is recorded in the audit trail).
- Admins rename and delete types under **Admin → Document types** (permission `document_types.manage`). Deleting a type leaves its documents and signing requests without one.

## Signer app (Android)

Employees sign on an Android phone or tablet with the **SignDesk Signer** app (`android/`, see
[android/README.md](android/README.md)), or in any browser at `/app`. A staff member unlocks it for them:

1. The employee enters **their CNIC**.
2. A staff member enters **their own access code**.
3. The employee sees **their documents waiting for a signature**, and taps one to sign it.

- **Who can unlock:** anyone whose role has the **Unlock the signer app** permission. Super admin, Admin, Manager and
  Auditor have it; custom roles can be given it.
- **Access codes:** an admin sets each staff member's code in **Admin → Users → Access code** (or when creating the
  user), and can generate a random 6-digit one. Codes are at least 6 characters and different for everyone. Users
  can't set their own; **My account** shows whether they have one, and they ask an admin to change it. Codes are stored
  as a keyed hash, so changing `JWT_SECRET` invalidates every access code.
- **Audit trail:** a signature made in the app records the employee and the staff member who unlocked it, in the
  document's audit trail and on the certificate page of the signed PDF. The activity log records every unlock.
- **Wrong codes:** five wrong codes for a CNIC lock it for 15 minutes. Someone with `employees.manage` can lift the
  lock early with **Unlock app** on the Employees page.
- **Sessions** last up to 2 hours, and the app signs out after 5 minutes without a tap. A session also ends when the
  staff member who unlocked it gets a new code, is disabled or deleted, or loses the permission.
- **Which documents appear:** sent documents where the employee is a signer: agreements uploaded from the Employees
  page, documents where the employee was picked as a signer, and any document whose signer email matches the
  employee's email.
- **Employees as signers:** in the document editor (**Add signer**) and when using a template, search by name,
  employee code or CNIC to pick an employee. They need no email. They sign **only in the Signer app**: there is no
  signing link to share, and the link doesn't open outside an app session unlocked for that employee. Agreements
  uploaded from the Employees page work as before. With signing order, a document shows
  "Waiting for … to sign first" until it's their turn. Signed documents are listed under **Signed**.
- **Thumbprints in the app:** a ZKTeco USB scanner on the tablet (once ZKTeco's SDK is added to the build), or a
  photo of the thumb taken with the camera. In a phone's browser, thumbprints default to photo/upload. A tablet paired
  in **Settings → Fingerprint scanner** (code from Admin → Connectors) captures live, like a PC with the SignDesk
  Connector, and can fill **Live fingerprint scanner only** fields.

## Users and roles

A person's **role** is a set of permissions: the most they can ever do. **Access** decides which documents and templates they can do it on: they own it, it was shared with them or one of their teams, it belongs to their team, or their role covers every document. An action needs both. For example, a Viewer given "Can manage" on a document can still only view it.

| Built-in role | Can do |
|---|---|
| **Super admin** | Everything, including managing admins and deleting accounts. Can open and manage any document. |
| **Admin** | Everything a Sender can. Manages users, teams, roles and employees. Opens any document (read-only unless it's theirs or shared with them). Manages documents of teams they are in. |
| **Auditor** | Read-only: every document, audit trail, the activity log and the employee list |
| **Manager** | A Sender who also views and manages their teams' documents, and manages employees and their agreements |
| **Sender** (default for new accounts) | Uploads PDFs, prepares, sends, voids and deletes their own documents. Creates and shares templates. Keeps a contact book. |
| **Template sender** | Sends documents from templates shared with them. Can't upload PDFs or change fields. |
| **Viewer** | Sees documents shared with them or their teams and downloads signed PDFs. Can't change anything. |

- **Custom roles:** go to **Admin → Roles & permissions**. Pick any combination of permissions, or duplicate a built-in role and adjust it. Built-in roles can't be edited. Deleting a custom role moves its users to another role.
- **No escalation:** nobody can give a role, or edit a role or user, with permissions they don't have themselves. Nobody can change their own role, disable themselves or delete themselves.
- **Sharing:** owners (and anyone with "Can manage") share a document with people or teams as *Can view*, *Can edit* or *Can manage*. Templates are shared as *Can use*, *Can edit* or *Can manage*, or with everyone.
- **Teams:** created under **Admin → Teams**. A new document belongs to its creator's team if they are in exactly one; otherwise pick the team under **Share…**. Team members whose role covers team documents see it automatically.
- **Leaving staff:** **Transfer** moves someone's documents, templates and contacts to another person. Deleting an account can transfer them too; otherwise they are deleted.
- Opening or downloading someone else's document through organisation-wide access is recorded in the activity log.
- The Super admin in `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` (`server/.env`) is created on startup if it doesn't exist. The password is only used at creation, so change it afterwards under **My account**.
- Disabling a user, resetting their password, or a user changing their own password signs that user out on all devices.
- Set `ALLOW_SIGNUP=false` to close public sign-up. Admins can still create accounts.

## Employees

The **Employees** page (permissions `employees.view` and `employees.manage`) lists each employee's ID, employee code, full name, father name, CNIC number (stored as `12345-1234567-1`), optional email (used as the signer's email on their agreements) and their **signed documents**. Agreements not signed yet sit under "not signed yet".

**Upload agreement** (needs `employees.manage` and `documents.create`) uploads a PDF as a new document linked to that employee, with the employee already added as the signer. Place the signature fields, create the signing link and send it. Once it is signed, the agreement appears in the employee's signed documents. Employee codes, CNICs and emails are unique (emails ignoring case). Deleting an employee keeps their documents.

## Production

For an on-premises install (service, HTTPS, secrets, backups) see [DEPLOYMENT.md](DEPLOYMENT.md).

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
