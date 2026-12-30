import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { pdflibAddPlaceholder } from '@signpdf/placeholder-pdf-lib';
import { P12Signer } from '@signpdf/signer-p12';
import { SignPdf } from '@signpdf/signpdf';
import forge from 'node-forge';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getSigningCert } from './certificate.js';
import { readFile } from './storage.js';
import { IMAGE_FIELD_TYPES, PRINT_FIELD_TYPES, printFieldLabel } from './fieldTypes.js';

/** Validate an uploaded PDF and return its page count. Throws if not a readable PDF. */
export async function inspectPdf(buffer) {
  const doc = await PDFDocument.load(buffer, { updateMetadata: false });
  return { pageCount: doc.getPageCount() };
}

// Standard 14 fonts only cover WinAnsi; replace anything else so drawing never throws.
const winAnsiSafe = (s) => String(s ?? '').replace(/[^\x20-\x7E -ÿ]/g, '?');

/**
 * Map a field rectangle given as fractions of the *displayed* page (origin top-left,
 * after /Rotate is applied, as the browser shows it) to PDF user space.
 * Returns the anchor (bottom-left of the field as seen upright), its size in points,
 * and the rotation needed so content appears upright.
 */
export function placeRect(page, f) {
  const cb = page.getCropBox();
  const W = cb.width;
  const H = cb.height;
  const R = ((page.getRotation().angle % 360) + 360) % 360;
  const dispW = R === 90 || R === 270 ? H : W;
  const dispH = R === 90 || R === 270 ? W : H;
  // display bottom-left corner of the field
  const u = f.x;
  const v = f.y + f.height;
  let X;
  let Y;
  if (R === 90) { X = v * W; Y = u * H; }
  else if (R === 180) { X = W - u * W; Y = v * H; }
  else if (R === 270) { X = W - v * W; Y = H - u * H; }
  else { X = u * W; Y = H - v * H; }
  return { x: cb.x + X, y: cb.y + Y, w: f.width * dispW, h: f.height * dispH, rotate: R };
}

// Offset a point by (dx, dy) in the rotated (upright) frame.
function offset(r, dx, dy) {
  const a = (r.rotate * Math.PI) / 180;
  return { x: r.x + dx * Math.cos(a) - dy * Math.sin(a), y: r.y + dx * Math.sin(a) + dy * Math.cos(a) };
}

async function drawField(pdfDoc, page, font, field) {
  const r = placeRect(page, field);
  if (IMAGE_FIELD_TYPES.includes(field.type)) {
    if (!field.value_file) return;
    const img = await pdfDoc.embedPng(await readFile(field.value_file));
    const scale = Math.min(r.w / img.width, r.h / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    const p = offset(r, (r.w - w) / 2, (r.h - h) / 2);
    page.drawImage(img, { x: p.x, y: p.y, width: w, height: h, rotate: degrees(r.rotate) });
    return;
  }
  if (field.type === 'CHECKBOX') {
    if (field.value_text !== 'true') return;
    const size = Math.min(r.w, r.h) * 0.9;
    const p = offset(r, (r.w - font.widthOfTextAtSize('X', size)) / 2, (r.h - size * 0.7) / 2);
    page.drawText('X', { x: p.x, y: p.y, size, font, color: rgb(0, 0, 0), rotate: degrees(r.rotate) });
    return;
  }
  const text = winAnsiSafe(field.value_text);
  if (!text) return;
  // A chosen font size is kept unless the text would run past the field's right edge.
  // font_min is the legibility floor: text that still does not fit at that size overflows
  // the box rather than shrinking away to nothing.
  const floor = Math.max(4, field.font_min || 4);
  let size = field.font_size || Math.min(14, r.h * 0.7);
  if (size < floor) size = floor;
  const inner = r.w - 2;
  while (size > floor && font.widthOfTextAtSize(text, size) > inner) size -= 0.5;
  // Align within the field. Overflowing text always starts at the left edge, so that the
  // beginning stays readable instead of running off the left of the box.
  const textW = font.widthOfTextAtSize(text, size);
  const slack = Math.max(0, inner - textW);
  const dx = field.align === 'center' ? 1 + slack / 2 : field.align === 'right' ? 1 + slack : 1;
  const p = offset(r, dx, (r.h - size * 0.7) / 2);
  page.drawText(text, { x: p.x, y: p.y, size, font, color: rgb(0, 0, 0.2), rotate: degrees(r.rotate) });
}

/** Append one or more "Certificate of Completion" pages describing signers and the audit trail. */
async function appendCertificate(pdfDoc, { document, recipients, fields, events }) {
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const M = 48;
  const PW = 595.28;
  const PH = 841.89;
  let page;
  let y;
  const newPage = () => {
    page = pdfDoc.addPage([PW, PH]);
    y = PH - M;
  };
  const ensure = (h) => { if (y - h < M) newPage(); };
  const text = (s, { size = 9, f = font, x = M, color = rgb(0.15, 0.15, 0.15), maxW = PW - 2 * M } = {}) => {
    // simple word wrap
    const words = winAnsiSafe(s).split(/\s+/);
    let line = '';
    const lines = [];
    for (const w of words) {
      const t = line ? `${line} ${w}` : w;
      if (f.widthOfTextAtSize(t, size) > maxW && line) { lines.push(line); line = w; } else line = t;
    }
    if (line) lines.push(line);
    for (const l of lines) {
      ensure(size + 4);
      page.drawText(l, { x, y: y - size, size, font: f, color });
      y -= size + 4;
    }
  };
  const rule = () => {
    ensure(10);
    page.drawLine({ start: { x: M, y: y - 4 }, end: { x: PW - M, y: y - 4 }, thickness: 0.5, color: rgb(0.8, 0.8, 0.8) });
    y -= 12;
  };

  newPage();
  text(`${config.appName} - Certificate of Completion`, { size: 16, f: bold, color: rgb(0, 0, 0) });
  y -= 6;
  text(`Document: ${document.title}`);
  text(`Document ID: ${document.id}`);
  text(`Pages: ${document.page_count}`);
  text(`Original file SHA-256: ${document.original_sha256}`);
  text(`Completed: ${new Date(document.completed_at).toUTCString()}`);
  text('This document is sealed with a digital signature. Any change to the file after sealing invalidates the seal.', {
    size: 8, color: rgb(0.4, 0.4, 0.4),
  });
  rule();

  text('Signers', { size: 12, f: bold, color: rgb(0, 0, 0) });
  y -= 2;
  for (const r of recipients) {
    const theirs = fields.filter((f) => f.recipient_id === r.id);
    const sig = theirs.find((f) => f.type === 'SIGNATURE' && f.value_file);
    const thumb = theirs.find((f) => PRINT_FIELD_TYPES.includes(f.type) && f.value_file);
    ensure(90);
    const startY = y;
    text(`${r.name}${r.email ? ` <${r.email}>` : ''}`, { size: 10, f: bold, maxW: 300 });
    text(`Status: ${r.status}`, { maxW: 300 });
    if (r.viewed_at) text(`Viewed: ${new Date(r.viewed_at).toUTCString()}`, { maxW: 300 });
    if (r.signed_at) text(`Signed: ${new Date(r.signed_at).toUTCString()}`, { maxW: 300 });
    if (r.signer_ip) text(`IP address: ${r.signer_ip}`, { maxW: 300 });
    if (r.signer_user_agent) text(`Device: ${r.signer_user_agent}`, { size: 7, maxW: 300 });
    if (thumb?.value_meta) {
      const m = thumb.value_meta;
      const how = m.method === 'scanner' ? 'captured live with scanner'
        : m.method === 'upload' ? 'uploaded image' : null;
      text(`${printFieldLabel(thumb.type)}: ${[how, m.device, m.serial ? `serial ${m.serial}` : null, m.quality != null ? `quality ${m.quality}` : null].filter(Boolean).join(', ')}`, { size: 8, maxW: 300 });
    }
    let imgX = M + 320;
    for (const f of [sig, thumb].filter(Boolean)) {
      const img = await pdfDoc.embedPng(await readFile(f.value_file));
      const s = Math.min(90 / img.width, 60 / img.height);
      page.drawImage(img, { x: imgX, y: startY - 62, width: img.width * s, height: img.height * s });
      page.drawRectangle({ x: imgX - 2, y: startY - 64, width: 94, height: 64, borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 0.5 });
      imgX += 100;
    }
    y = Math.min(y, startY - 70);
    rule();
  }

  text('Audit trail', { size: 12, f: bold, color: rgb(0, 0, 0) });
  y -= 2;
  for (const e of events) {
    const when = new Date(e.created_at).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
    text(`${when}  |  ${e.action}  |  ${e.actor}${e.ip ? `  |  IP ${e.ip}` : ''}`, { size: 8 });
    const app = e.details?.signerApp;
    if (app) text(`      In the signer app, unlocked by ${app.unlockedBy?.name ?? 'unknown'}${app.unlockedBy?.email ? ` <${app.unlockedBy.email}>` : ''}${app.employee ? `; employee ${app.employee.code}, CNIC ${app.employee.cnic}` : ''}`, { size: 7, color: rgb(0.35, 0.35, 0.35) });
  }
  y -= 4;
  text(`Audit chain head: ${events.at(-1)?.hash ?? 'n/a'}`, { size: 7, color: rgb(0.4, 0.4, 0.4) });
}

/**
 * Build the final PDF: stamp all field values, append the certificate,
 * then seal with a PKCS#7 detached signature. Returns a Buffer.
 */
export async function buildFinalPdf({ document, recipients, fields, events }) {
  const pdfDoc = await PDFDocument.load(await readFile(document.original_file));
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pages = pdfDoc.getPages();
  for (const f of fields) {
    const page = pages[f.page];
    if (page) await drawField(pdfDoc, page, font, f);
  }
  await appendCertificate(pdfDoc, { document, recipients, fields, events });
  pdfDoc.setProducer(config.appName);
  pdfDoc.setModificationDate(new Date());

  const { p12, passphrase } = await getSigningCert();
  pdflibAddPlaceholder({
    pdfDoc,
    reason: 'Document sealed after all parties signed',
    contactInfo: config.appUrl,
    name: `${config.appName} Document Seal`,
    location: config.appUrl,
    appName: config.appName,
  });
  const withPlaceholder = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  const signer = new P12Signer(p12, { passphrase });
  return Buffer.from(await new SignPdf().sign(withPlaceholder, signer));
}

/**
 * Check a sealed PDF: the signature's byte ranges must cover the whole file except the signature
 * itself, the embedded message digest must match those bytes, and the signature over the signed
 * attributes must verify with the embedded certificate. Returns { valid, reason?, signer? }.
 */
export function verifySealedPdf(buf) {
  const text = buf.toString('latin1');
  const all = [...text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)];
  if (!all.length) return { valid: false, reason: 'No signature found' };
  const [a, b, c, d] = all.at(-1).slice(1).map(Number);
  if (a !== 0 || c + d !== buf.length || b >= c) return { valid: false, reason: 'The signature does not cover the whole file' };
  // The signature is zero-padded to the reserved size; parse the DER and ignore the padding.
  const hex = text.slice(b + 1, c - 1);
  try {
    const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.hexToBytes(hex), { strict: false, parseAllBytes: false }));
    const attrs = p7.rawCapture.authenticatedAttributes;
    const mdAttr = attrs.find((x) => forge.asn1.derToOid(x.value[0].value) === forge.pki.oids.messageDigest);
    const embedded = Buffer.from(mdAttr.value[1].value[0].value, 'binary').toString('hex');
    const actual = crypto.createHash('sha256').update(buf.subarray(a, a + b)).update(buf.subarray(c, c + d)).digest('hex');
    if (embedded !== actual) return { valid: false, reason: 'The document was changed after it was sealed' };
    const set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, attrs);
    const md = forge.md.sha256.create();
    md.update(forge.asn1.toDer(set).getBytes());
    const cert = p7.certificates[0];
    if (!cert.publicKey.verify(md.digest().getBytes(), p7.rawCapture.signature)) return { valid: false, reason: 'The seal signature does not verify' };
    return { valid: true, signer: cert.subject.getField('CN')?.value ?? null };
  } catch (e) {
    return { valid: false, reason: `Unreadable signature: ${e.message}` };
  }
}
