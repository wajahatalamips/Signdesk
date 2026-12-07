import { query } from '../db.js';

/*
 * Access control.
 *
 * A user's ROLE is a set of permissions: the most they can ever do.
 * Their ACCESS LEVEL on a document or template says which items they can do it on:
 *   owner -> manage; shares to them or their teams -> view/edit/manage;
 *   team documents -> view/manage with team permissions; every document with org-wide permissions.
 * An action needs both: e.g. voiding needs level "manage" AND the documents.void permission.
 */

export const PERMISSIONS = [
  // Documents
  { key: 'documents.create', group: 'Documents', label: 'Upload PDFs and create documents' },
  { key: 'documents.create_from_template', group: 'Documents', label: 'Create documents from templates' },
  { key: 'documents.edit', group: 'Documents', label: 'Edit drafts (signers and fields)' },
  { key: 'documents.send', group: 'Documents', label: 'Send documents and manage signing links' },
  { key: 'documents.void', group: 'Documents', label: 'Void documents' },
  { key: 'documents.delete', group: 'Documents', label: 'Delete documents' },
  { key: 'documents.share', group: 'Documents', label: 'Share documents with people and teams' },
  { key: 'documents.download', group: 'Documents', label: 'Download PDFs' },
  { key: 'team_documents.view', group: 'Documents', label: "View their teams' documents" },
  { key: 'team_documents.manage', group: 'Documents', label: "Manage their teams' documents" },
  { key: 'documents.view_all', group: 'Documents', label: 'View every document in the organisation' },
  { key: 'documents.manage_all', group: 'Documents', label: 'Manage every document in the organisation' },
  { key: 'document_types.manage', group: 'Documents', label: 'Rename and delete document types' },
  // Templates
  { key: 'templates.create', group: 'Templates', label: 'Create and edit templates' },
  { key: 'templates.share', group: 'Templates', label: 'Share templates with people, teams or everyone' },
  // Contacts
  { key: 'contacts.manage', group: 'Contacts', label: 'Keep a contact book' },
  // Employees
  { key: 'employees.view', group: 'Employees', label: 'See employees and their agreements' },
  { key: 'employees.manage', group: 'Employees', label: 'Add and edit employees, upload their agreements' },
  { key: 'signer_app.unlock', group: 'Employees', label: 'Unlock the signer app for an employee with their own access code' },
  // Administration
  { key: 'users.manage', group: 'Administration', label: 'Create, disable and reset passwords of users' },
  { key: 'users.delete', group: 'Administration', label: 'Delete user accounts' },
  { key: 'teams.manage', group: 'Administration', label: 'Manage teams and their members' },
  { key: 'roles.manage', group: 'Administration', label: 'Create and edit custom roles' },
  { key: 'activity.view_all', group: 'Administration', label: 'See all activity' },
  { key: 'connectors.manage', group: 'Administration', label: 'Register and revoke fingerprint scanner connectors' },
];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);
const KNOWN = new Set(PERMISSION_KEYS);

const SENDER = [
  'documents.create', 'documents.create_from_template', 'documents.edit', 'documents.send', 'documents.void',
  'documents.delete', 'documents.share', 'documents.download', 'templates.create', 'templates.share', 'contacts.manage',
];

/** Built-in roles. Kept in sync with the database on every start; they can't be edited in the app. */
export const SYSTEM_ROLES = {
  SUPER_ADMIN: { name: 'Super admin', description: 'Everything, including managing admins and deleting accounts.', permissions: PERMISSION_KEYS },
  ADMIN: {
    name: 'Admin',
    description: 'Manages users, teams, roles and employees, and can open every document. Sends documents like a Sender and manages documents of teams they are in.',
    permissions: [...SENDER, 'documents.view_all', 'team_documents.view', 'team_documents.manage', 'employees.view', 'employees.manage', 'signer_app.unlock', 'document_types.manage', 'users.manage', 'teams.manage', 'roles.manage', 'connectors.manage'],
  },
  AUDITOR: {
    name: 'Auditor',
    description: 'Read-only access to every document, audit trail, the activity log and the employee list.',
    permissions: ['documents.view_all', 'documents.download', 'activity.view_all', 'employees.view', 'signer_app.unlock'],
  },
  MANAGER: {
    name: 'Manager',
    description: "A Sender who can also view and manage all of their teams' documents, and manages employees and their agreements.",
    permissions: [...SENDER, 'team_documents.view', 'team_documents.manage', 'employees.view', 'employees.manage', 'signer_app.unlock'],
  },
  SENDER: { name: 'Sender', description: 'Uploads PDFs, prepares and sends documents, creates templates.', permissions: SENDER },
  TEMPLATE_SENDER: {
    name: 'Template sender',
    description: "Sends documents from templates shared with them; can't upload PDFs or change fields.",
    permissions: ['documents.create_from_template', 'documents.send', 'documents.void', 'documents.delete', 'documents.download', 'contacts.manage'],
  },
  VIEWER: {
    name: 'Viewer',
    description: "Sees documents shared with them or their teams and downloads signed PDFs. Can't create or change anything.",
    permissions: ['documents.download', 'team_documents.view'],
  },
};
export const DEFAULT_ROLE_KEY = 'SENDER';

/** Write the built-in roles' names and permissions to the database (on startup, after migrations). */
export async function syncSystemRoles(c = { query }) {
  for (const [key, r] of Object.entries(SYSTEM_ROLES)) {
    await c.query(
      `INSERT INTO roles (key, name, description, permissions, is_system) VALUES ($1,$2,$3,$4,true)
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
         permissions = EXCLUDED.permissions, is_system = true, updated_at = now()`,
      [key, r.name, r.description, r.permissions],
    );
  }
}

/** Only permissions the app knows about (custom roles may hold keys removed in a later version). */
export const cleanPermissions = (list) => [...new Set(list)].filter((p) => KNOWN.has(p));

export const isSuperAdmin = (u) => u?.role_key === 'SUPER_ADMIN';
export const can = (u, perm) => !!u?.permissions?.has(perm);
export const canAny = (u, perms) => perms.some((p) => can(u, p));
/** A permission set is within the user's own (Super admins hold everything). */
export const withinOwn = (u, perms) => isSuperAdmin(u) || perms.every((p) => can(u, p));

// Permissions that open the Admin page.
export const ADMIN_PAGE_PERMISSIONS = ['users.manage', 'teams.manage', 'roles.manage', 'activity.view_all', 'documents.view_all', 'document_types.manage', 'connectors.manage'];

/* ------------------------------------------------------------------ access levels */

export const LEVEL = { none: 0, view: 1, use: 1, edit: 2, manage: 3 };
export const DOC_LEVEL_NAME = ['none', 'view', 'edit', 'manage'];
export const TPL_LEVEL_NAME = ['none', 'use', 'edit', 'manage'];

/** SQL for the highest share level (0-3) on an item given to a user or any of their teams. */
const shareLevelSql = (table, idCol, { item, user, teams }) => `COALESCE((
  SELECT max(CASE a.level WHEN 'manage' THEN 3 WHEN 'edit' THEN 2 ELSE 1 END)
    FROM ${table} a
   WHERE a.${idCol} = ${item} AND (a.user_id = ${user} OR a.team_id = ANY(${teams}::uuid[]))), 0)`;

/**
 * Access of a user to a document: { level (0-3), via: 'owner' | 'share' | 'team' | 'org' | null }.
 * 'org' means only an organisation-wide permission gives access (worth recording when used).
 */
export async function documentAccess(user, doc) {
  if (doc.owner_id === user.id) return { level: 3, via: 'owner' };
  const { rows } = await query(
    `SELECT ${shareLevelSql('document_access', 'document_id', { item: '$1', user: '$2', teams: '$3' })} AS l`,
    [doc.id, user.id, user.team_ids],
  );
  let level = rows[0].l;
  let via = level ? 'share' : null;
  if (doc.team_id && user.team_ids.includes(doc.team_id)) {
    const t = can(user, 'team_documents.manage') ? 3 : can(user, 'team_documents.view') ? 1 : 0;
    if (t > level) { level = t; via = 'team'; }
  }
  const o = can(user, 'documents.manage_all') ? 3 : can(user, 'documents.view_all') ? 1 : 0;
  if (o > level) { level = o; via = 'org'; }
  return { level, via };
}

/**
 * SQL expression for a user's level on documents aliased `d`, for lists.
 * Parameters: $1 user id, $2 team ids, $3 team level (0/1/3), $4 org level (0/1/3).
 */
export const DOCUMENT_LEVEL_SQL = `GREATEST(
  CASE WHEN d.owner_id = $1 THEN 3 ELSE 0 END,
  ${shareLevelSql('document_access', 'document_id', { item: 'd.id', user: '$1', teams: '$2' })},
  CASE WHEN d.team_id = ANY($2::uuid[]) THEN $3::int ELSE 0 END,
  $4::int)`;

export const documentLevelParams = (user) => [
  user.id,
  user.team_ids,
  can(user, 'team_documents.manage') ? 3 : can(user, 'team_documents.view') ? 1 : 0,
  can(user, 'documents.manage_all') ? 3 : can(user, 'documents.view_all') ? 1 : 0,
];

/** What the user may do with a document, for the API response and the UI. */
export function documentCapabilities(user, doc, level) {
  return {
    view: level >= 1,
    download: level >= 1 && can(user, 'documents.download'),
    edit: level >= 2 && can(user, 'documents.edit') && doc.status === 'DRAFT',
    send: level >= 2 && can(user, 'documents.send'),
    void: level >= 3 && can(user, 'documents.void') && doc.status === 'SENT',
    delete: level >= 3 && can(user, 'documents.delete'),
    share: level >= 3 && can(user, 'documents.share'),
    saveAsTemplate: level >= 2 && can(user, 'templates.create'),
  };
}

/** Access of a user to a template: owner manage; shares; "shared with everyone" = use. */
export async function templateLevel(user, t) {
  if (t.owner_id === user.id) return 3;
  const { rows } = await query(
    `SELECT ${shareLevelSql('template_access', 'template_id', { item: '$1', user: '$2', teams: '$3' })} AS l`,
    [t.id, user.id, user.team_ids],
  );
  return Math.max(rows[0].l, t.shared ? 1 : 0);
}

/** SQL for a user's level on templates aliased `t`. Parameters: $1 user id, $2 team ids. */
export const TEMPLATE_LEVEL_SQL = `GREATEST(
  CASE WHEN t.owner_id = $1 THEN 3 ELSE 0 END,
  ${shareLevelSql('template_access', 'template_id', { item: 't.id', user: '$1', teams: '$2' })},
  CASE WHEN t.shared THEN 1 ELSE 0 END)`;

export function templateCapabilities(user, level) {
  return {
    use: level >= 1 && can(user, 'documents.create_from_template'),
    edit: level >= 2 && can(user, 'templates.create'),
    duplicate: level >= 1 && can(user, 'templates.create'),
    delete: level >= 3 && can(user, 'templates.create'),
    share: level >= 3 && can(user, 'templates.share'),
  };
}
