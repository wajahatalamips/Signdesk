import crypto from 'node:crypto';
import { query, tx } from '../db.js';

/**
 * Append an audit event. Each event's hash covers its content plus the previous
 * event's hash for the same document, so any later edit or deletion breaks the chain.
 * Pass `db` (a transaction client) to write inside an existing transaction.
 */
export async function logEvent(event, db) {
  if (!db) return tx((c) => logEvent(event, c));
  const { documentId, recipientId = null, actor, action, req = null, details = {} } = event;
  // Serialize writers per document (held until the transaction ends) so the chain stays linear.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [documentId]);
  const prev = await db.query(
    'SELECT hash FROM audit_events WHERE document_id = $1 ORDER BY id DESC LIMIT 1',
    [documentId],
  );
  const prevHash = prev.rows[0]?.hash ?? null;
  const createdAt = new Date().toISOString();
  const ip = req ? req.ip : null;
  const userAgent = req ? String(req.get('user-agent') || '').slice(0, 500) : null;
  const hash = computeHash({ documentId, recipientId, actor, action, ip, userAgent, details, createdAt, prevHash });
  await db.query(
    `INSERT INTO audit_events (document_id, recipient_id, actor, action, ip, user_agent, details, created_at, prev_hash, hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [documentId, recipientId, actor, action, ip, userAgent, details, createdAt, prevHash, hash],
  );
}

// Key-sorted JSON so the hash is stable after a round trip through jsonb.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function computeHash(e) {
  const payload = canonical([
    e.documentId, e.recipientId, e.actor, e.action, e.ip, e.userAgent, e.details, e.createdAt, e.prevHash,
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export async function getEvents(documentId) {
  const { rows } = await query(
    `SELECT id, recipient_id, actor, action, ip, user_agent, details, created_at, prev_hash, hash
       FROM audit_events WHERE document_id = $1 ORDER BY id`,
    [documentId],
  );
  return rows;
}

/** Recompute the chain and report whether it is intact. */
export function verifyChain(documentId, events) {
  let prevHash = null;
  for (const e of events) {
    const expected = computeHash({
      documentId,
      recipientId: e.recipient_id,
      actor: e.actor,
      action: e.action,
      ip: e.ip,
      userAgent: e.user_agent,
      details: e.details,
      createdAt: new Date(e.created_at).toISOString(),
      prevHash,
    });
    if (e.prev_hash !== prevHash || e.hash !== expected) return { valid: false, brokenAt: e.id };
    prevHash = e.hash;
  }
  return { valid: true };
}
