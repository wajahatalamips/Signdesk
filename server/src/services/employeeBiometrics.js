import { query } from '../db.js';
import { deleteFile, readFile, saveFile, sha256 } from './storage.js';
import { toDataUrl } from './images.js';
import { PRINT_FIELD_TYPES } from './fieldTypes.js';

/** Field types that map 1:1 to employee_biometric_impressions.kind. */
export const EMPLOYEE_BIOMETRIC_KINDS = [...PRINT_FIELD_TYPES, 'PROFILE_PHOTO'];

export function kindForPrintField(fieldType) {
  return EMPLOYEE_BIOMETRIC_KINDS.includes(fieldType) ? fieldType : null;
}

/** Short codes shown in the employees table (LT / RT / FP). */
export const BIOMETRIC_TABLE_SLOTS = [
  { code: 'LT', kind: 'LEFT_THUMBPRINT', label: 'Left thumbprint' },
  { code: 'RT', kind: 'RIGHT_THUMBPRINT', label: 'Right thumbprint' },
  { code: 'FP', kind: 'FINGERPRINT', label: 'Fingerprint' },
];

/** The employee's photo. Not one of the table's print slots, but stored and served the same way. */
export const PROFILE_PHOTO_SLOT = { code: 'PP', kind: 'PROFILE_PHOTO', label: 'Profile photo' };

const SLOT_ALIASES = Object.fromEntries(
  [...BIOMETRIC_TABLE_SLOTS, PROFILE_PHOTO_SLOT].flatMap(({ code, kind }) => [[code, kind], [kind, kind]]),
);

/** URL segment → DB kind, or null. */
export function parseBiometricSlot(slot) {
  const key = String(slot || '').trim().toUpperCase();
  return SLOT_ALIASES[key] || null;
}

/** Summary for admin UI: which slots are saved (no image bytes). */
export async function summariesForEmployees(employeeIds) {
  if (!employeeIds.length) return new Map();
  const { rows } = await query(
    `SELECT employee_id, kind, captured_at, updated_at, device_model, capture_method
       FROM employee_biometric_impressions
      WHERE employee_id = ANY($1::uuid[])`,
    [employeeIds],
  );
  const by = new Map();
  for (const id of employeeIds) by.set(id, {});
  for (const r of rows) {
    const m = by.get(r.employee_id) || {};
    m[r.kind] = {
      capturedAt: r.captured_at,
      updatedAt: r.updated_at,
      deviceModel: r.device_model,
      method: r.capture_method,
    };
    by.set(r.employee_id, m);
  }
  return by;
}

export function publicBiometricsSummary(map) {
  return map || {};
}

/** PNG data URLs keyed by field type, for the signing page prefill. */
export async function loadsForSigning(employeeId, fieldTypes) {
  const kinds = [...new Set(fieldTypes.map(kindForPrintField).filter(Boolean))];
  if (!employeeId || !kinds.length) return {};
  const { rows } = await query(
    `SELECT kind, value_file, captured_at, capture_method, device_model
       FROM employee_biometric_impressions
      WHERE employee_id = $1 AND kind = ANY($2::text[])`,
    [employeeId, kinds],
  );
  const out = {};
  for (const r of rows) {
    const buf = await readFile(r.value_file).catch(() => null);
    if (!buf) continue;
    out[r.kind] = {
      image: toDataUrl(buf),
      meta: { method: 'saved', capturedAt: r.captured_at, device: r.device_model, storedOn: 'employee' },
    };
  }
  return out;
}

/**
 * After a successful sign: store or update master impressions for this employee.
 * `updates` = { f, text, image (Buffer), meta, file } as on submit. Runs in the caller's transaction.
 * Returns storage paths to delete after commit.
 */
export async function upsertFromSigning(c, employeeId, { documentId, updates }) {
  const oldFiles = [];
  for (const u of updates) {
    const kind = kindForPrintField(u.f.type);
    if (!kind || !u.image) continue;

    const hash = sha256(u.image);
    const existing = (await c.query(
      'SELECT value_file, image_sha256 FROM employee_biometric_impressions WHERE employee_id = $1 AND kind = $2 FOR UPDATE',
      [employeeId, kind],
    )).rows[0];

    if (existing?.image_sha256 === hash) {
      await c.query(
        `UPDATE employee_biometric_impressions
            SET source_document_id = $3, source_field_id = $4, updated_at = now()
          WHERE employee_id = $1 AND kind = $2`,
        [employeeId, kind, documentId, u.f.id],
      );
      continue;
    }

    const file = await saveFile('images/employee-biometrics', 'png', u.image);
    const method = u.meta?.method === 'scanner' ? 'scanner' : 'upload';
    const connectorId = u.meta?.connectorId ?? null;
    const sessionId = u.meta?.biometricSessionId ?? null;
    const capturedAt = u.meta?.capturedAt ? new Date(u.meta.capturedAt) : new Date();
    const w = u.meta?.width ?? null;
    const h = u.meta?.height ?? null;

    if (existing) {
      await c.query(
        `UPDATE employee_biometric_impressions SET
           value_file = $3, image_sha256 = $4, image_width = $5, image_height = $6,
           capture_method = $7, device_model = $8, device_serial = $9,
           connector_id = $10, biometric_session_id = $11,
           source_document_id = $12, source_field_id = $13, captured_at = $14, updated_at = now()
         WHERE employee_id = $1 AND kind = $2`,
        [employeeId, kind, file, hash, w, h, method, u.meta?.device ?? null, u.meta?.serial ?? null,
          connectorId, sessionId, documentId, u.f.id, capturedAt],
      );
      oldFiles.push(existing.value_file);
    } else {
      await c.query(
        `INSERT INTO employee_biometric_impressions (
           employee_id, kind, value_file, image_sha256, image_width, image_height,
           capture_method, device_model, device_serial, connector_id, biometric_session_id,
           source_document_id, source_field_id, captured_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [employeeId, kind, file, hash, w, h, method, u.meta?.device ?? null, u.meta?.serial ?? null,
          connectorId, sessionId, documentId, u.f.id, capturedAt],
      );
    }
  }
  return oldFiles;
}

export async function deleteAllForEmployee(c, employeeId) {
  const { rows } = await c.query(
    'DELETE FROM employee_biometric_impressions WHERE employee_id = $1 RETURNING value_file',
    [employeeId],
  );
  return rows.map((r) => r.value_file).filter(Boolean);
}

export const deleteStoredFiles = async (files) => {
  for (const f of files) await deleteFile(f).catch(() => {});
};