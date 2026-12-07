import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import { parse, badRequest, notFound, conflict } from '../http.js';
import { clearSavedValues, deleteFiles } from '../services/savedValues.js';

// The signed-in user's private contact book.
export const contactsRouter = Router();
contactsRouter.use(requireAuth, requirePermission('contacts.manage'));

const opt = (max) => z.string().trim().max(max).optional().nullable().transform((v) => v || null);
const contactSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email: z.string().trim().toLowerCase().email('Enter a valid email').max(254),
  phone: opt(40),
  company: opt(120),
  jobTitle: opt(120),
});

export const publicContact = (c) => ({
  id: c.id,
  name: c.name,
  email: c.email,
  phone: c.phone,
  company: c.company,
  jobTitle: c.job_title,
  imported: c.imported,
  createdAt: c.created_at,
  updatedAt: c.updated_at,
  documentCount: c.document_count ?? undefined,
  savedDetailCount: c.saved_detail_count ?? undefined,   // signature, initials, name, text values the signer saved
});

async function ownContact(req) {
  const id = parse(z.string().uuid(), req.params.id);
  const { rows } = await query('SELECT * FROM contacts WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL', [id, req.user.id]);
  if (!rows[0]) throw notFound('Contact not found');
  return rows[0];
}

const duplicate = (e) => e.code === '23505';

contactsRouter.get('/', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const limit = Math.min(Number(req.query.limit) || 500, 1000);
  const { rows } = await query(
    `SELECT c.*,
            (SELECT count(DISTINCT r.document_id)::int FROM recipients r WHERE r.contact_id = c.id) AS document_count,
            (SELECT count(*)::int FROM contact_saved_values v WHERE v.contact_id = c.id) AS saved_detail_count
       FROM contacts c
      WHERE c.owner_id = $1 AND c.deleted_at IS NULL
        AND ($2 = '' OR c.name ILIKE '%' || $2 || '%' OR c.email ILIKE '%' || $2 || '%'
             OR c.company ILIKE '%' || $2 || '%' OR c.phone ILIKE '%' || $2 || '%')
      ORDER BY lower(c.name), lower(c.email)
      LIMIT $3`,
    [req.user.id, q, limit],
  );
  res.json({ contacts: rows.map(publicContact) });
});

contactsRouter.post('/', async (req, res) => {
  const b = parse(contactSchema, req.body);
  try {
    const { rows } = await query(
      `INSERT INTO contacts (owner_id, name, email, phone, company, job_title) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.user.id, b.name, b.email, b.phone, b.company, b.jobTitle],
    );
    res.status(201).json({ contact: publicContact(rows[0]) });
  } catch (e) {
    if (duplicate(e)) throw conflict(`You already have a contact with the email ${b.email}`);
    throw e;
  }
});

contactsRouter.patch('/:id', async (req, res) => {
  const c = await ownContact(req);
  const b = parse(contactSchema, req.body);
  try {
    const { rows } = await query(
      `UPDATE contacts SET name = $2, email = $3, phone = $4, company = $5, job_title = $6, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [c.id, b.name, b.email, b.phone, b.company, b.jobTitle],
    );
    res.json({ contact: publicContact(rows[0]) });
  } catch (e) {
    if (duplicate(e)) throw conflict(`You already have a contact with the email ${b.email}`);
    throw e;
  }
});

// Soft delete: documents already sent to this person are unaffected. Their saved details are removed.
contactsRouter.delete('/:id', async (req, res) => {
  const c = await ownContact(req);
  const files = await tx(async (cl) => {
    await cl.query('UPDATE contacts SET deleted_at = now() WHERE id = $1', [c.id]);
    return clearSavedValues(cl, c.id);
  });
  await deleteFiles(files);
  res.status(204).end();
});

// Forget the signature, initials and details this person saved while signing (signed documents keep their copies).
contactsRouter.delete('/:id/saved-details', async (req, res) => {
  const c = await ownContact(req);
  const files = await tx((cl) => clearSavedValues(cl, c.id));
  await deleteFiles(files);
  res.status(204).end();
});

/**
 * Bulk import (rows parsed from CSV in the browser). Invalid rows and emails that already
 * exist (in the book or earlier in the file) are skipped and reported back.
 */
contactsRouter.post('/import', async (req, res) => {
  const { rows: input } = parse(z.object({ rows: z.array(z.record(z.string(), z.any())).max(5000) }), req.body);
  if (!input.length) throw badRequest('The file has no rows');
  const created = [];
  const skipped = [];
  await tx(async (c) => {
    const existing = new Set((await c.query(
      'SELECT lower(email) AS e FROM contacts WHERE owner_id = $1 AND deleted_at IS NULL', [req.user.id],
    )).rows.map((r) => r.e));
    for (const [i, raw] of input.entries()) {
      const r = contactSchema.safeParse(raw);
      if (!r.success) {
        skipped.push({ row: i + 2, email: String(raw.email ?? ''), reason: r.error.issues[0].message });
        continue;
      }
      if (existing.has(r.data.email)) {
        skipped.push({ row: i + 2, email: r.data.email, reason: 'Already in your contacts' });
        continue;
      }
      existing.add(r.data.email);
      const { rows } = await c.query(
        `INSERT INTO contacts (owner_id, name, email, phone, company, job_title, imported)
         VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING *`,
        [req.user.id, r.data.name, r.data.email, r.data.phone, r.data.company, r.data.jobTitle],
      );
      created.push(publicContact(rows[0]));
    }
  });
  res.json({ created: created.length, skipped });
});

const csvCell = (v) => {
  const s = String(v ?? '');
  // Quote, and neutralise values a spreadsheet would run as a formula.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

contactsRouter.get('/export.csv', async (req, res) => {
  const { rows } = await query(
    'SELECT * FROM contacts WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY lower(name)', [req.user.id],
  );
  const lines = [['Name', 'Email', 'Phone', 'Company', 'JobTitle'].join(',')];
  for (const c of rows) lines.push([c.name, c.email, c.phone, c.company, c.job_title].map(csvCell).join(','));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="contacts.csv"');
  res.send('﻿' + lines.join('\r\n'));
});
