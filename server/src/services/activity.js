import { query } from '../db.js';

export const actorLabel = (u) => (u ? `${u.name} <${u.email}>` : 'Anonymous');

/**
 * Record an account/admin event. Never throws: logging must not break the request it describes.
 * target: { type: 'user' | 'document', id, label }
 */
export async function logActivity({ user = null, actor, action, target = null, req = null, details = {} }) {
  try {
    await query(
      `INSERT INTO activity_log (actor_user_id, actor, action, target_type, target_id, target_label, ip, user_agent, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        user?.id ?? null,
        actor ?? actorLabel(user),
        action,
        target?.type ?? null,
        target?.id ?? null,
        target?.label ?? null,
        req?.ip ?? null,
        req ? String(req.get('user-agent') || '').slice(0, 500) : null,
        details,
      ],
    );
  } catch (err) {
    console.error('[activity] failed to log', action, err.message);
  }
}
