import { query } from '../db.js';
import { readFile, saveFile, deleteFile } from './storage.js';
import { toDataUrl } from './images.js';

// A signer's saved details live on the sender's contact for them (contact_saved_values).
// They are only ever used for documents owned by that same sender.

/** Normalise a Text field's label so "Address", " address " and "ADDRESS" match. */
export const labelKey = (label) => String(label ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);

/**
 * The saved-value slot a field maps to, or null if it is never saved:
 * thumbprints, dates, checkboxes, unlabelled Text fields, and values the sender locked.
 */
export function slotFor(f) {
  if (f.locked && f.default_value) return null;
  if (f.type === 'SIGNATURE' || f.type === 'INITIALS' || f.type === 'NAME') return { kind: f.type, key: '' };
  if (f.type === 'TEXT') {
    const key = labelKey(f.label);
    return key ? { kind: 'TEXT', key, label: f.label.trim() } : null;
  }
  return null;
}

/**
 * The live contact a signer's details belong to: the one they are linked to, or the owner's
 * contact with their email. With `create`, a contact is added (and linked) when none exists.
 * Returns null for signers without an email who are not linked to a contact.
 */
export async function contactForSigner(c, signer, ownerId, { create = false } = {}) {
  if (signer.contact_id) {
    const { rows } = await c.query('SELECT id FROM contacts WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL', [signer.contact_id, ownerId]);
    if (rows[0]) return rows[0].id;
  }
  if (!signer.email) return null;
  const found = await c.query(
    'SELECT id FROM contacts WHERE owner_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL', [ownerId, signer.email]);
  let id = found.rows[0]?.id;
  if (!id && create) {
    const { rows } = await c.query(
      'INSERT INTO contacts (owner_id, name, email) VALUES ($1,$2,$3) RETURNING id', [ownerId, signer.name, signer.email]);
    id = rows[0].id;
  }
  if (id && create && signer.contact_id !== id) await c.query('UPDATE recipients SET contact_id = $2 WHERE id = $1', [signer.id, id]);
  return id ?? null;
}

/** Saved details for a contact, shaped for the signing page. */
export async function loadSavedValues(contactId) {
  const { rows } = await query('SELECT * FROM contact_saved_values WHERE contact_id = $1', [contactId]);
  const out = { TEXT: {} };
  for (const r of rows) {
    if (r.kind === 'TEXT') { out.TEXT[r.label_key] = { label: r.label, text: r.value_text, updatedAt: r.updated_at }; continue; }
    if (r.value_file) {
      const buf = await readFile(r.value_file).catch(() => null);
      if (buf) out[r.kind] = { image: toDataUrl(buf), method: r.method, updatedAt: r.updated_at };
    } else out[r.kind] = { text: r.value_text, updatedAt: r.updated_at };
  }
  return out;
}

/**
 * Save what the signer entered on a document to their contact.
 * mode 'all': every value replaces the saved one. mode 'new': only slots with nothing saved yet are
 * filled; values that differ from the saved ones stay on this document only.
 * `updates` are { f, text, image (Buffer), meta } as recorded for the document.
 * Runs inside the caller's transaction; returns { count, oldFiles } (files to delete after commit).
 */
export async function saveSignerValues(c, { contactId, documentId, updates, mode }) {
  const seen = new Set();
  const oldFiles = [];
  let count = 0;
  for (const u of updates) {
    const slot = slotFor(u.f);
    if (!slot) continue;
    const id = `${slot.kind}:${slot.key}`;
    if (seen.has(id)) continue;   // a signature placed several times is saved once
    const isImage = slot.kind === 'SIGNATURE' || slot.kind === 'INITIALS';
    if (isImage ? !u.image : !u.text) continue;
    seen.add(id);

    const existing = (await c.query(
      'SELECT value_file, value_text FROM contact_saved_values WHERE contact_id = $1 AND kind = $2 AND label_key = $3 FOR UPDATE',
      [contactId, slot.kind, slot.key])).rows[0];
    if (existing && mode !== 'all') continue;
    if (existing) {
      const same = isImage
        ? !!existing.value_file && (await readFile(existing.value_file).catch(() => null))?.equals(u.image)
        : existing.value_text === u.text;
      if (same) continue;
    }

    const file = isImage ? await saveFile('images', 'png', u.image) : null;
    await c.query(
      `INSERT INTO contact_saved_values (contact_id, kind, label_key, label, value_text, value_file, method, source_document_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (contact_id, kind, label_key) DO UPDATE SET
         label = EXCLUDED.label, value_text = EXCLUDED.value_text, value_file = EXCLUDED.value_file,
         method = EXCLUDED.method, source_document_id = EXCLUDED.source_document_id, updated_at = now()`,
      [contactId, slot.kind, slot.key, slot.label ?? null, isImage ? null : u.text, file,
        isImage ? (u.meta?.method === 'type' ? 'type' : 'draw') : null, documentId],
    );
    if (existing?.value_file) oldFiles.push(existing.value_file);
    count += 1;
  }
  return { count, oldFiles };
}

/** Remove all saved details of a contact. Runs on the given client; returns files to delete after commit. */
export async function clearSavedValues(c, contactId) {
  const { rows } = await c.query('DELETE FROM contact_saved_values WHERE contact_id = $1 RETURNING value_file', [contactId]);
  return rows.map((r) => r.value_file).filter(Boolean);
}

export const deleteFiles = async (files) => { for (const f of files) await deleteFile(f).catch(() => {}); };
