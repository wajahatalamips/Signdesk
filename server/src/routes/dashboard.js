import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth } from '../auth.js';
import { can, DOCUMENT_LEVEL_SQL, documentLevelParams, TEMPLATE_LEVEL_SQL } from '../services/permissions.js';

/*
 * The figures behind the HR Dashboard, counted on the server so the browser doesn't have to pull
 * every document to add them up.
 *
 * Everything here is counted through the same visibility rules as the lists it summarises: a
 * document that wouldn't appear on the Signing Requests page isn't in these totals either, and
 * the employee figures are simply absent for someone whose role can't see the register. A
 * dashboard that quietly counts records you aren't allowed to open is a leak, however small the
 * number looks.
 */
export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

/** Documents this user can see, as a CTE the rest of the query can join against. */
const VISIBLE_DOCS = `
  WITH visible AS (
    SELECT d.* FROM (
      SELECT d.*, ${DOCUMENT_LEVEL_SQL} AS access_level FROM documents d
    ) d WHERE d.access_level > 0
  )`;

dashboardRouter.get('/', async (req, res) => {
  const docParams = documentLevelParams(req.user);
  const seesEmployees = can(req.user, 'employees.view') || can(req.user, 'employees.manage');

  const [byStatus, departments, recent, templates, employees] = await Promise.all([
    query(`${VISIBLE_DOCS} SELECT status, count(*)::int AS n FROM visible GROUP BY status`, docParams),

    /*
     * Completion per department. A document counts for the department of the employee who was
     * asked to sign it, so an agreement sent to three people in two departments counts once in
     * each. Drafts are left out: nobody has been asked for anything yet.
     */
    query(
      `${VISIBLE_DOCS}
       SELECT e.department_name AS name,
              count(DISTINCT v.id)::int AS total,
              count(DISTINCT v.id) FILTER (WHERE v.status = 'COMPLETED')::int AS signed
         FROM visible v
         JOIN recipients r ON r.document_id = v.id
         JOIN employees e ON e.id = r.employee_id
        WHERE v.status <> 'DRAFT' AND e.department_name IS NOT NULL AND e.department_name <> ''
        GROUP BY e.department_name
        ORDER BY count(DISTINCT v.id) DESC, e.department_name
        LIMIT 12`, docParams),

    /*
     * Recent signing activity, one row per signer per document. "signed_at" is when that person
     * signed; a row with none is still waiting for them. signer_app_only tells us how they were
     * asked to sign: in the Signer app on a machine in the office, or through a link sent to them.
     */
    query(
      `${VISIBLE_DOCS}
       SELECT v.id, v.title, v.status AS doc_status, r.name AS signer, r.status AS signer_status,
              r.signed_at, r.signer_app_only, v.updated_at
         FROM visible v JOIN recipients r ON r.document_id = v.id
        WHERE v.status <> 'DRAFT'
        ORDER BY COALESCE(r.signed_at, v.updated_at) DESC
        LIMIT 8`, docParams),

    query(
      `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE department IS NOT NULL AND department <> '')::int AS with_dept
         FROM (SELECT t.*, ${TEMPLATE_LEVEL_SQL} AS level FROM templates t) x
        WHERE x.level > 0`, [req.user.id, req.user.team_ids]),

    seesEmployees
      ? query(`SELECT count(*)::int AS n,
                      count(DISTINCT department_name) FILTER (WHERE department_name IS NOT NULL AND department_name <> '')::int AS depts
                 FROM employees WHERE status <> 'inactive'`)
      : Promise.resolve({ rows: [{ n: null, depts: null }] }),
  ]);

  const tplDepartments = await query(
    `SELECT DISTINCT department FROM (SELECT t.*, ${TEMPLATE_LEVEL_SQL} AS level FROM templates t) x
      WHERE x.level > 0 AND department IS NOT NULL AND department <> '' ORDER BY department LIMIT 8`,
    [req.user.id, req.user.team_ids]);

  const n = (s) => byStatus.rows.find((r) => r.status === s)?.n ?? 0;
  const signed = n('COMPLETED');
  const pending = n('SENT');

  res.json({
    documents: {
      signed,
      pending,
      drafts: n('DRAFT'),
      closed: n('DECLINED') + n('VOIDED'),
      // Of everything that has actually been sent out. Drafts are not "unsigned", they are unsent.
      percentSigned: signed + pending > 0 ? Math.round((signed / (signed + pending)) * 100) : null,
    },
    templates: {
      total: templates.rows[0].n,
      departments: tplDepartments.rows.map((r) => r.department),
    },
    // null, not 0, when this user's role can't see the employee register: the dashboard says
    // nothing rather than says zero.
    employees: employees.rows[0].n == null ? null : { total: employees.rows[0].n, departments: employees.rows[0].depts },
    departments: departments.rows.map((d) => ({ name: d.name, signed: d.signed, total: d.total })),
    recent: recent.rows.map((r) => ({
      id: r.id,
      title: r.title,
      signer: r.signer,
      // The signer's own state, not the document's: one person can be done while another is not.
      signed: r.signer_status === 'SIGNED',
      status: r.signer_status === 'SIGNED' ? 'SIGNED' : r.doc_status === 'DECLINED' ? 'DECLINED' : r.doc_status === 'VOIDED' ? 'VOIDED' : 'PENDING',
      at: r.signed_at ?? r.updated_at,
      sealed: r.signer_status === 'SIGNED' && r.doc_status === 'COMPLETED',
      via: r.signer_app_only ? 'app' : 'link',
    })),
  });
});
