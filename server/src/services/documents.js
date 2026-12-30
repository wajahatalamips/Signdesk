import { query, tx } from '../db.js';
import { config } from '../config.js';
import { logEvent, getEvents } from './audit.js';
import { buildFinalPdf, verifySealedPdf } from './pdf.js';
import { saveFile, sha256 } from './storage.js';

export const signingLink = (token) => (token ? `${config.appUrl}/s/${token}` : null);

export async function loadDocument(id) {
  const { rows } = await query('SELECT * FROM documents WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function loadRecipients(documentId) {
  const { rows } = await query(
    `SELECT r.*, e.employee_code, e.full_name AS employee_name
       FROM recipients r LEFT JOIN employees e ON e.id = r.employee_id
      WHERE r.document_id = $1 ORDER BY r.sort_order, r.name`, [documentId]);
  return rows;
}

export async function loadFields(documentId) {
  const { rows } = await query('SELECT * FROM fields WHERE document_id = $1 ORDER BY page, y, x', [documentId]);
  return rows;
}

export const publicField = (f) => ({
  id: f.id,
  recipientId: f.recipient_id,
  type: f.type,
  page: f.page,
  x: f.x,
  y: f.y,
  width: f.width,
  height: f.height,
  required: f.required,
  label: f.label,
  fontSize: f.font_size,
  fontMin: f.font_min,
  align: f.align,
  defaultValue: f.default_value,
  locked: f.locked,
  capturePolicy: f.capture_policy,
  value: f.value_text,
  hasImage: !!f.value_file,
  meta: f.value_meta,
  filledAt: f.filled_at,
});

export const publicDocument = (d) => ({
  id: d.id,
  title: d.title,
  status: d.status,
  signingOrder: d.signing_order,
  pageCount: d.page_count,
  originalSha256: d.original_sha256,
  finalSha256: d.final_sha256,
  hasFinal: !!d.final_file,
  createdAt: d.created_at,
  updatedAt: d.updated_at,
  sentAt: d.sent_at,
  completedAt: d.completed_at,
  templateId: d.template_id ?? null,
  templateTitle: d.template_title ?? null,
  templateVersion: d.template_version ?? null,
  typeId: d.type_id ?? null,
});

/**
 * If every recipient has signed, seal the document. Safe to call concurrently:
 * only one caller claims the finalization. Returns true if the document is now completed.
 */
export async function finalizeIfComplete(documentId) {
  const recipients = await loadRecipients(documentId);
  if (!recipients.length || recipients.some((r) => r.status !== 'SIGNED')) return false;

  // Claim: only one request gets a row back.
  const claim = await query(
    `UPDATE documents SET completed_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'SENT' AND completed_at IS NULL RETURNING *`,
    [documentId],
  );
  const document = claim.rows[0];
  if (!document) return false;

  try {
    await logEvent({ documentId, actor: 'System', action: 'All parties signed; document completed' });
    const fields = await loadFields(documentId);
    const events = await getEvents(documentId);
    const pdf = await buildFinalPdf({ document, recipients, fields, events });
    // Never store a seal that doesn't verify (e.g. a signing library fault).
    const check = verifySealedPdf(pdf);
    if (!check.valid) throw new Error(`Sealed PDF failed verification: ${check.reason}`);
    const finalFile = await saveFile('documents', 'pdf', pdf);
    const finalSha = sha256(pdf);
    await tx(async (c) => {
      await c.query(
        `UPDATE documents SET status = 'COMPLETED', final_file = $2, final_sha256 = $3, updated_at = now() WHERE id = $1`,
        [documentId, finalFile, finalSha],
      );
      await logEvent({ documentId, actor: 'System', action: 'Final PDF sealed', details: { sha256: finalSha } }, c);
    });
    return true;
  } catch (err) {
    // Release the claim so finalization can be retried.
    await query('UPDATE documents SET completed_at = NULL WHERE id = $1 AND status = $2', [documentId, 'SENT']);
    console.error('[finalize] failed for document', documentId, err);
    throw err;
  }
}
