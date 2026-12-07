import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { requireAuth } from '../auth.js';
import { parse, notFound } from '../http.js';
import { decodePng, toDataUrl } from '../services/images.js';
import { saveFile, readFile, deleteFile } from '../services/storage.js';

// The signed-in user's saved signature and initials.
export const meRouter = Router();
meRouter.use(requireAuth);

const kindSchema = z.enum(['SIGNATURE', 'INITIALS']);

meRouter.get('/signatures', async (req, res) => {
  const { rows } = await query('SELECT kind, file, method, updated_at FROM user_signatures WHERE user_id = $1', [req.user.id]);
  const out = {};
  for (const r of rows) {
    const buf = await readFile(r.file).catch(() => null);
    if (buf) out[r.kind] = { image: toDataUrl(buf), method: r.method, updatedAt: r.updated_at };
  }
  res.set('Cache-Control', 'private, no-store');
  res.json({ signatures: out });
});

meRouter.put('/signatures/:kind', async (req, res) => {
  const kind = parse(kindSchema, req.params.kind);
  const body = parse(z.object({ image: z.string().max(3_000_000), method: z.enum(['draw', 'type']).default('draw') }), req.body);
  const file = await saveFile('images', 'png', decodePng(body.image));
  const { rows } = await query(
    `INSERT INTO user_signatures (user_id, kind, file, method) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, kind) DO UPDATE SET file = EXCLUDED.file, method = EXCLUDED.method, updated_at = now()
     RETURNING (SELECT file FROM user_signatures WHERE user_id = $1 AND kind = $2) AS old_file, updated_at`,
    [req.user.id, kind, file, body.method],
  );
  // Remove the replaced image (signed documents keep their own copies).
  if (rows[0].old_file && rows[0].old_file !== file) await deleteFile(rows[0].old_file).catch(() => {});
  res.json({ kind, image: body.image, method: body.method, updatedAt: rows[0].updated_at });
});

meRouter.delete('/signatures/:kind', async (req, res) => {
  const kind = parse(kindSchema, req.params.kind);
  const { rows } = await query('DELETE FROM user_signatures WHERE user_id = $1 AND kind = $2 RETURNING file', [req.user.id, kind]);
  if (!rows[0]) throw notFound();
  await deleteFile(rows[0].file).catch(() => {});
  res.status(204).end();
});
