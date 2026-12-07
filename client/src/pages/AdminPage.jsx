import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { StatusBadge } from '../components/Layout.jsx';
import { STATUS_LABEL } from '../fields.js';
import { useDocumentTypes, refreshDocumentTypes } from '../components/DocumentTypes.jsx';

const roleClass = (r) => `badge role-${(r?.key || 'custom').toLowerCase()}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Roles (each marked with whether the current user may assign it) and the permission catalogue. */
function useRoles(enabled = true) {
  const [data, setData] = useState(null);
  const load = useCallback(() => {
    if (!enabled) return;
    api('/admin/roles').then(setData).catch(() => setData({ roles: [], permissions: [] }));
  }, [enabled]);
  useEffect(() => { load(); }, [load]);
  return [data, load];
}

function useTeams(enabled = true) {
  const [teams, setTeams] = useState(enabled ? null : []);
  const load = useCallback(() => {
    if (!enabled) return;
    api('/admin/teams').then((d) => setTeams(d.teams)).catch(() => setTeams([]));
  }, [enabled]);
  useEffect(() => { load(); }, [load]);
  return [teams, load];
}

export default function AdminPage() {
  const { can, canAny } = useAuth();
  const tabs = [
    ['users', 'Users', can('users.manage')],
    ['teams', 'Teams', can('teams.manage')],
    ['roles', 'Roles & permissions', canAny('roles.manage', 'users.manage')],
    ['types', 'Document types', can('document_types.manage')],
    ['documents', 'Signing requests', can('documents.view_all')],
    ['activity', 'Activity', can('activity.view_all')],
    ['connectors', 'Connectors', can('connectors.manage')],
  ].filter(([, , ok]) => ok);
  const [tab, setTab] = useState(tabs[0]?.[0]);
  const [stats, setStats] = useState(null);

  const loadStats = useCallback(() => api('/admin/stats').then(setStats).catch(() => {}), []);
  useEffect(() => { loadStats(); }, [loadStats]);

  const docTotal = stats ? Object.values(stats.documents).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Administration</h1>
          <p className="muted">Accounts, teams, roles and activity across the whole system.</p>
        </div>
      </div>
      {stats && (
        <div className="stats four">
          <Stat label="Users" value={stats.users.total} sub={`${plural(stats.teams, 'team')}${stats.users.disabled ? ` · ${stats.users.disabled} disabled` : ''}`} />
          <Stat label="Signing requests" value={docTotal} />
          <Stat label="Waiting for signatures" value={stats.documents.SENT || 0} />
          <Stat label="Completed" value={stats.documents.COMPLETED || 0} />
        </div>
      )}
      <div className="tabs">
        {tabs.map(([k, l]) => <button key={k} type="button" className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'users' && <UsersTab onChange={loadStats} />}
      {tab === 'teams' && <TeamsTab onChange={loadStats} />}
      {tab === 'roles' && <RolesTab />}
      {tab === 'types' && <TypesTab />}
      {tab === 'documents' && <DocumentsTab />}
      {tab === 'activity' && <ActivityTab />}
      {tab === 'connectors' && <ConnectorsTab />}
    </div>
  );
}

function Stat({ label, value, sub }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ users */

function UsersTab({ onChange }) {
  const { user: me, can, isSuperAdmin } = useAuth();
  const [users, setUsers] = useState(null);
  const [roles] = useRoles();
  const [teams] = useTeams(can('teams.manage') || can('users.manage'));
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [modal, setModal] = useState(null);

  const load = useCallback(async () => {
    try {
      const d = await api(`/admin/users?q=${encodeURIComponent(q)}`);
      setUsers(d.users);
    } catch (e) {
      setError(e.message);
    }
  }, [q]);

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  const patch = async (u, body) => {
    setError('');
    try {
      const d = await api(`/admin/users/${u.id}`, { method: 'PATCH', body });
      setUsers((list) => list.map((x) => (x.id === u.id ? { ...x, ...d.user, documentCount: x.documentCount, templateCount: x.templateCount } : x)));
      onChange();
    } catch (e) {
      setError(e.message);
    }
  };

  const myPerms = new Set(me.permissions);
  // Same rule as the server: not yourself, and only people whose permissions you also have.
  const canManage = (u) => u.id !== me.id && (isSuperAdmin || u.permissions.every((p) => myPerms.has(p)));
  const assignable = (roles?.roles || []).filter((r) => r.assignable);
  const teamName = Object.fromEntries((teams || []).map((t) => [t.id, t.name]));

  return (
    <div>
      <div className="toolbar">
        <input className="input search" placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" className="btn primary" onClick={() => setModal({ type: 'create' })} disabled={!roles}>+ New user</button>
      </div>
      {error && <div className="alert error">{error}</div>}
      {users === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>User</th><th>Role</th><th>Teams</th><th>Status</th><th>App code</th><th>Documents</th><th>Last sign-in</th><th /></tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.disabled ? 'row-disabled' : ''}>
                  <td>
                    <div><b>{u.name}</b>{u.id === me.id && <span className="muted small"> (you)</span>}</div>
                    <div className="muted small">{u.email}</div>
                  </td>
                  <td>
                    {canManage(u) && roles ? (
                      <select className="input compact" value={u.role.id} onChange={(e) => setModal({ type: 'role', user: u, role: roles.roles.find((r) => r.id === e.target.value) })}>
                        {!assignable.some((r) => r.id === u.role.id) && <option value={u.role.id}>{u.role.name}</option>}
                        {assignable.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                      </select>
                    ) : (
                      <span className={roleClass(u.role)}>{u.role.name}</span>
                    )}
                  </td>
                  <td className="small">
                    {u.teamIds.length ? u.teamIds.map((t) => teamName[t]).filter(Boolean).join(', ') : <span className="muted">None</span>}
                    {can('teams.manage') && teams && <> <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'teams', user: u })}>Change</button></>}
                  </td>
                  <td>{u.disabled ? <span className="badge status-declined">Disabled</span> : <span className="badge status-completed">Active</span>}</td>
                  <td className="small">
                    {u.accessCode.set
                      ? <span className="badge status-completed" title={u.accessCode.setAt ? `Set ${new Date(u.accessCode.setAt).toLocaleDateString()}` : undefined}>Set</span>
                      : u.permissions.includes(UNLOCK) ? <span className="muted">Not set</span>
                      : <span className="muted" title="Their role can't unlock the signer app">—</span>}
                  </td>
                  <td>{u.documentCount}{u.templateCount ? <span className="muted small"> · {plural(u.templateCount, 'template')}</span> : null}</td>
                  <td className="muted small">{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never'}</td>
                  <td className="actions">
                    {can('users.manage') && (canManage(u) || u.id === me.id) && (u.permissions.includes(UNLOCK) || u.accessCode.set) && (
                      <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'code', user: u })}>Access code</button>
                    )}
                    {canManage(u) && (
                      <>
                        <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'password', user: u })}>Reset password</button>
                        <button type="button" className="btn small ghost" onClick={() => (u.disabled ? patch(u, { disabled: false }) : setModal({ type: 'disable', user: u }))}>
                          {u.disabled ? 'Enable' : 'Disable'}
                        </button>
                        {(u.documentCount > 0 || u.templateCount > 0) && <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'transfer', user: u })}>Transfer</button>}
                        {can('users.delete') && <button type="button" className="btn small ghost danger" onClick={() => setModal({ type: 'delete', user: u })}>Delete</button>}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {users.length === 0 && <div className="empty">No users found.</div>}
        </div>
      )}

      {modal?.type === 'create' && (
        <CreateUserModal roles={assignable} teams={can('teams.manage') ? teams || [] : []} onClose={() => setModal(null)} onCreated={() => { setModal(null); load(); onChange(); }} />
      )}
      {modal?.type === 'password' && <ResetPasswordModal user={modal.user} onClose={() => setModal(null)} />}
      {modal?.type === 'code' && (
        <AccessCodeModal user={modal.user} onClose={() => setModal(null)}
          onSaved={(user) => { setModal(null); setUsers((list) => list.map((x) => (x.id === user.id ? { ...x, ...user, documentCount: x.documentCount, templateCount: x.templateCount } : x))); }} />
      )}
      {modal?.type === 'role' && (
        <Confirm
          title={`Make ${modal.user.name} ${modal.role.name}?`}
          body={<>{modal.role.description || 'A custom role.'} <span className="muted">({plural(modal.role.permissions.length, 'permission')})</span></>}
          confirm="Change role"
          onClose={() => setModal(null)}
          onConfirm={async () => { await patch(modal.user, { roleId: modal.role.id }); setModal(null); }}
        />
      )}
      {modal?.type === 'teams' && (
        <UserTeamsModal user={modal.user} teams={teams} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); onChange(); }} />
      )}
      {modal?.type === 'disable' && (
        <Confirm
          title={`Disable ${modal.user.name}?`}
          body="They are signed out immediately and can't sign in until enabled again. Their documents and any signing links they created keep working. If they're leaving, transfer their documents to someone first."
          confirm="Disable"
          danger
          onClose={() => setModal(null)}
          onConfirm={async () => { await patch(modal.user, { disabled: true }); setModal(null); }}
        />
      )}
      {modal?.type === 'transfer' && (
        <TransferModal user={modal.user} users={users} onClose={() => setModal(null)} onDone={() => { setModal(null); load(); }} />
      )}
      {modal?.type === 'delete' && (
        <DeleteUserModal user={modal.user} users={users} onClose={() => setModal(null)} onDeleted={() => { setModal(null); load(); onChange(); }} />
      )}
    </div>
  );
}

function Confirm({ title, body, confirm, danger, onClose, onConfirm }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy} onClick={async () => { setBusy(true); await onConfirm(); setBusy(false); }}>{confirm}</button>
      </>
    )}>
      <p>{body}</p>
    </Modal>
  );
}

function TeamChecks({ teams, value, onChange }) {
  if (!teams.length) return <p className="muted small">No teams yet. Create them on the Teams tab.</p>;
  return (
    <div className="check-grid">
      {teams.map((t) => (
        <label key={t.id} className="check">
          <input type="checkbox" checked={value.includes(t.id)} onChange={(e) => onChange(e.target.checked ? [...value, t.id] : value.filter((x) => x !== t.id))} />
          {t.name}
        </label>
      ))}
    </div>
  );
}

function CreateUserModal({ roles, teams, onClose, onCreated }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [teamIds, setTeamIds] = useState([]);
  const [code, setCode] = useState('');
  const [roleId, setRoleId] = useState(null);
  const defaultRole = roles.find((r) => r.key === 'SENDER')?.id || roles[0]?.id;
  const submit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api('/admin/users', {
        method: 'POST',
        body: { name: f.get('name'), email: f.get('email'), password: f.get('password'), roleId: f.get('roleId'), teamIds, accessCode: code },
      });
      onCreated();
    } catch (err) {
      setError(err.body?.details?.[0]?.message || err.message);
      setBusy(false);
    }
  };
  return (
    <Modal title="New user" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label className="field-label">Full name<input className="input" name="name" required maxLength={120} autoFocus /></label>
        <label className="field-label">Email<input className="input" name="email" type="email" required /></label>
        <label className="field-label">Temporary password<input className="input" name="password" type="text" minLength={8} required autoComplete="off" /></label>
        <p className="muted small">Share it with them securely and ask them to change it under My account.</p>
        <label className="field-label">Role
          <select className="input" name="roleId" defaultValue={defaultRole} onChange={(e) => setRoleId(e.target.value)}>
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
        {teams.length > 0 && <div className="field-label">Teams<TeamChecks teams={teams} value={teamIds} onChange={setTeamIds} /></div>}
        {roles.find((r) => r.id === (roleId || defaultRole))?.permissions.includes(UNLOCK) && (
          <CodeInput label="Signer app access code (optional)" value={code} onChange={setCode} />
        )}
        {error && <div className="alert error">{error}</div>}
        <div className="modal-foot flush">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Creating…' : 'Create user'}</button>
        </div>
      </form>
    </Modal>
  );
}

const UNLOCK = 'signer_app.unlock';
const MIN_CODE = 6;
/** A random 6-digit code (crypto-random). */
const randomCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');

function CodeInput({ label, value, onChange, autoFocus, required }) {
  return (
    <label className="field-label">{label}
      <div className="row-inline">
        <input className="input code-input" value={value} onChange={(e) => onChange(e.target.value)} minLength={MIN_CODE} maxLength={32}
          required={required} autoFocus={autoFocus} autoComplete="off" placeholder={`At least ${MIN_CODE} characters`} />
        <button type="button" className="btn ghost" onClick={() => onChange(randomCode())}>Generate</button>
      </div>
      <span className="muted small field-hint">They type it in the signer app to unlock it for an employee. Each person's code is different.</span>
    </label>
  );
}

/**
 * A staff member's signer-app access code. With it they unlock the app for an employee
 * (the employee enters their CNIC, they enter this code). Users ask an admin to change it.
 */
function AccessCodeModal({ user, onClose, onSaved }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canUnlock = user.permissions.includes(UNLOCK);
  const save = async (accessCode) => {
    setBusy(true);
    setError('');
    try {
      const d = await api(`/admin/users/${user.id}/access-code`, { method: 'PUT', body: { accessCode } });
      onSaved(d.user);
    } catch (err) {
      setError(err.body?.details?.[0]?.message || err.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={`Signer app access code for ${user.name}`} onClose={onClose}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); save(code); }}>
        <p className="muted small">
          {user.accessCode.set
            ? <>A code was set{user.accessCode.setAt ? ` on ${new Date(user.accessCode.setAt).toLocaleDateString()}` : ''}. Codes can't be shown again; set a new one if it's forgotten.</>
            : 'No code yet.'}
          {!canUnlock && <> <b>Their role can't unlock the signer app</b>, so the code does nothing until their role gets the "Unlock the signer app" permission.</>}
        </p>
        <CodeInput label={user.accessCode.set ? 'New access code' : 'Access code'} value={code} onChange={setCode} autoFocus required />
        <p className="muted small">Tell them the code in person. A new code ends the app sessions they unlocked.</p>
        {error && <div className="alert error">{error}</div>}
        <div className="modal-foot flush">
          {user.accessCode.set && <button type="button" className="btn ghost danger" disabled={busy} onClick={() => save('')}>Remove code</button>}
          <div className="spacer" />
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy || code.trim().length < MIN_CODE}>Save code</button>
        </div>
      </form>
    </Modal>
  );
}

function UserTeamsModal({ user, teams, onClose, onSaved }) {
  const [value, setValue] = useState(user.teamIds);
  const [error, setError] = useState('');
  return (
    <Modal title={`Teams for ${user.name}`} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" onClick={async () => {
          try { await api(`/admin/users/${user.id}/teams`, { method: 'PUT', body: { teamIds: value } }); onSaved(); } catch (e) { setError(e.message); }
        }}>Save</button>
      </>
    )}>
      <TeamChecks teams={teams} value={value} onChange={setValue} />
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

function ResetPasswordModal({ user, onClose }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    const password = new FormData(e.currentTarget).get('password');
    setBusy(true);
    setError('');
    try {
      await api(`/admin/users/${user.id}/reset-password`, { method: 'POST', body: { password } });
      setDone(true);
    } catch (err) {
      setError(err.body?.details?.[0]?.message || err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Reset password for ${user.name}`} onClose={onClose}>
      {done ? (
        <>
          <div className="alert success">Password changed. {user.name} has been signed out of all devices.</div>
          <div className="modal-foot flush"><button type="button" className="btn primary" onClick={onClose}>Done</button></div>
        </>
      ) : (
        <form className="form" onSubmit={submit}>
          <label className="field-label">New password<input className="input" name="password" type="text" minLength={8} required autoFocus autoComplete="off" /></label>
          <p className="muted small">They'll be signed out everywhere. Share the new password securely.</p>
          {error && <div className="alert error">{error}</div>}
          <div className="modal-foot flush">
            <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
            <button className="btn primary" disabled={busy}>Set password</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Pick an active user (other than `exclude`) to receive someone's documents. */
function RecipientSelect({ users, exclude, value, onChange, allowNone }) {
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{allowNone ? 'Nobody: delete their documents and templates' : 'Choose a person…'}</option>
      {users.filter((u) => u.id !== exclude && !u.disabled).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.email})</option>)}
    </select>
  );
}

function TransferModal({ user, users, onClose, onDone }) {
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  return (
    <Modal title={`Transfer ${user.name}'s documents`} onClose={result ? onDone : onClose} footer={result ? (
      <button type="button" className="btn primary" onClick={onDone}>Done</button>
    ) : (
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={!to || busy} onClick={async () => {
          setBusy(true);
          try { setResult((await api(`/admin/users/${user.id}/transfer`, { method: 'POST', body: { toUserId: to } })).moved); } catch (e) { setError(e.message); setBusy(false); }
        }}>Transfer</button>
      </>
    )}>
      {result ? (
        <div className="alert success">Moved {plural(result.documents, 'document')}, {plural(result.templates, 'template')} and {plural(result.contacts, 'contact')}.</div>
      ) : (
        <>
          <p>Their documents, templates and contacts become owned by the person you choose. Use this before disabling someone who is leaving. Contacts the new owner already has stay behind.</p>
          <RecipientSelect users={users} exclude={user.id} value={to} onChange={setTo} />
        </>
      )}
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

function DeleteUserModal({ user, users, onClose, onDeleted }) {
  const [typed, setTyped] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={`Delete ${user.name}?`} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn danger" disabled={busy || typed.trim().toLowerCase() !== user.email.toLowerCase()} onClick={async () => {
          setBusy(true);
          try { await api(`/admin/users/${user.id}${to ? `?transferTo=${to}` : ''}`, { method: 'DELETE' }); onDeleted(); } catch (e) { setError(e.message); setBusy(false); }
        }}>Delete permanently</button>
      </>
    )}>
      <label className="field-label">Their {plural(user.documentCount || 0, 'document')} and {plural(user.templateCount || 0, 'template')} go to
        <RecipientSelect users={users} exclude={user.id} value={to} onChange={setTo} allowNone />
      </label>
      {!to && <p className="warn-text small">Without someone to receive them, all their documents are deleted, including signed PDFs, signatures, thumbprints and audit trails. Signing links they created stop working.</p>}
      <p className="small">This cannot be undone. Type <b>{user.email}</b> to confirm:</p>
      <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

/* ------------------------------------------------------------------ roles */

function RolesTab() {
  const { can, user: me, isSuperAdmin } = useAuth();
  const [data, load] = useRoles();
  const [editing, setEditing] = useState(null);   // a role, or { new: true, from?, name?, permissions }
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  const manage = can('roles.manage');
  if (!data) return <div className="center-block"><div className="spinner" /></div>;
  const label = Object.fromEntries(data.permissions.map((p) => [p.key, p.label]));
  const mine = new Set(me.permissions);
  const withinMine = (r) => isSuperAdmin || r.permissions.every((p) => mine.has(p));

  return (
    <div>
      <div className="toolbar">
        <p className="muted small grow">A role is a set of permissions: the most a person can do. Sharing decides which documents they can do it on. Built-in roles can't be changed; duplicate one to make your own.</p>
        {manage && <button type="button" className="btn primary" onClick={() => setEditing({ new: true, permissions: [] })}>+ New role</button>}
      </div>
      {error && <div className="alert error">{error}</div>}
      <div className="role-cards">
        {data.roles.map((r) => (
          <div key={r.id} className="role-card-admin">
            <div className="row gap">
              <span className={roleClass(r.system ? r : null)}>{r.name}</span>
              <span className="muted small">{r.system ? 'Built-in' : 'Custom'} · {plural(r.userCount, 'user')}</span>
              <div className="spacer" />
              {manage && (
                <button type="button" className="btn small ghost" onClick={() => setEditing({
                  new: true, from: r, name: `${r.name} (copy)`, description: r.description,
                  permissions: r.permissions.filter((p) => isSuperAdmin || mine.has(p)),
                })}>Duplicate</button>
              )}
              {manage && !r.system && withinMine(r) && <button type="button" className="btn small ghost" onClick={() => setEditing(r)}>Edit</button>}
              {manage && !r.system && withinMine(r) && <button type="button" className="btn small ghost danger" onClick={() => setRemoving(r)}>Delete</button>}
            </div>
            {r.description && <p className="small">{r.description}</p>}
            <ul className="perm-list small">
              {r.permissions.map((p) => <li key={p}>{label[p] || p}</li>)}
              {!r.permissions.length && <li className="muted">No permissions</li>}
            </ul>
          </div>
        ))}
      </div>
      {editing && <RoleEditor role={editing} permissions={data.permissions} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {removing && (
        <DeleteRoleModal role={removing} roles={data.roles.filter((r) => r.id !== removing.id && r.assignable)} onClose={() => setRemoving(null)}
          onDone={() => { setRemoving(null); load(); }} onError={setError} />
      )}
    </div>
  );
}

function RoleEditor({ role, permissions, onClose, onSaved }) {
  const { user: me, isSuperAdmin } = useAuth();
  const [name, setName] = useState(role.name || '');
  const [description, setDescription] = useState(role.description || '');
  const [perms, setPerms] = useState(() => new Set(role.permissions));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mine = new Set(me.permissions);
  const groups = useMemo(() => permissions.reduce((g, p) => ({ ...g, [p.group]: [...(g[p.group] || []), p] }), {}), [permissions]);
  const toggle = (k, on) => setPerms((cur) => { const n = new Set(cur); if (on) n.add(k); else n.delete(k); return n; });
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const body = { name: name.trim(), description: description.trim() || null, permissions: [...perms] };
      if (role.new) await api('/admin/roles', { method: 'POST', body });
      else await api(`/admin/roles/${role.id}`, { method: 'PATCH', body });
      onSaved();
    } catch (e) {
      setError(e.body?.details?.[0]?.message || e.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={role.new ? (role.from ? `New role based on ${role.from.name}` : 'New role') : `Edit ${role.name}`} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" onClick={save} disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save role'}</button>
      </>
    )}>
      <label className="field-label">Name<input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} autoFocus /></label>
      <label className="field-label">Description (optional)<input className="input" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} /></label>
      {!role.new && role.userCount > 0 && <div className="alert warn small">{plural(role.userCount, 'user has', 'users have')} this role. Changes apply to them straight away.</div>}
      {Object.entries(groups).map(([group, list]) => (
        <fieldset key={group} className="perm-group">
          <legend>{group}</legend>
          {list.map((p) => {
            const allowed = isSuperAdmin || mine.has(p.key);
            return (
              <label key={p.key} className={`check ${allowed ? '' : 'disabled'}`} title={allowed ? p.key : "You can't give a permission you don't have"}>
                <input type="checkbox" disabled={!allowed} checked={perms.has(p.key)} onChange={(e) => toggle(p.key, e.target.checked)} />
                {p.label}
              </label>
            );
          })}
        </fieldset>
      ))}
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

function DeleteRoleModal({ role, roles, onClose, onDone, onError }) {
  const [moveTo, setMoveTo] = useState(roles.find((r) => r.key === 'SENDER')?.id || roles[0]?.id || '');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Delete the ${role.name} role?`} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn danger" disabled={busy || (role.userCount > 0 && !moveTo)} onClick={async () => {
          setBusy(true);
          try { await api(`/admin/roles/${role.id}${role.userCount ? `?moveTo=${moveTo}` : ''}`, { method: 'DELETE' }); onDone(); }
          catch (e) { onError(e.message); onClose(); }
        }}>Delete role</button>
      </>
    )}>
      {role.userCount > 0 ? (
        <label className="field-label">{plural(role.userCount, 'user has', 'users have')} this role. Move them to
          <select className="input" value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
      ) : <p>Nobody has this role.</p>}
    </Modal>
  );
}

/* ------------------------------------------------------------------ teams */

function TeamsTab({ onChange }) {
  const [teams, load] = useTeams();
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  return (
    <div>
      <div className="toolbar">
        <p className="muted small grow">Documents can belong to a team. Members whose role covers team documents (Managers, Viewers) see them without being shared with one by one. You can also share a document or template with a whole team.</p>
        <button type="button" className="btn primary" onClick={() => setCreating(true)}>+ New team</button>
      </div>
      {error && <div className="alert error">{error}</div>}
      {teams === null ? <div className="center-block"><div className="spinner" /></div> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Team</th><th>Members</th><th>Documents</th><th /></tr></thead>
            <tbody>
              {teams.map((t) => (
                <tr key={t.id}>
                  <td><b>{t.name}</b>{t.description && <div className="muted small">{t.description}</div>}</td>
                  <td>{t.memberCount}</td>
                  <td>{t.documentCount}</td>
                  <td className="actions">
                    <button type="button" className="btn small ghost" onClick={() => setOpen(t.id)}>Members & details</button>
                    <button type="button" className="btn small ghost danger" onClick={() => setRemoving(t)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {teams.length === 0 && <div className="empty">No teams yet.</div>}
        </div>
      )}
      {creating && <TeamForm onClose={() => setCreating(false)} onSaved={(t) => { setCreating(false); load(); onChange(); setOpen(t.id); }} />}
      {open && <TeamModal id={open} onClose={() => { setOpen(null); load(); }} />}
      {removing && (
        <Confirm title={`Delete team ${removing.name}?`} danger confirm="Delete team"
          body="Its members stay, and its documents stay with their owners. Shares to this team are removed, so members lose access they had only through the team."
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try { await api(`/admin/teams/${removing.id}`, { method: 'DELETE' }); } catch (e) { setError(e.message); }
            setRemoving(null); load(); onChange();
          }} />
      )}
    </div>
  );
}

function TeamForm({ team, onClose, onSaved }) {
  const [name, setName] = useState(team?.name || '');
  const [description, setDescription] = useState(team?.description || '');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    try {
      const body = { name: name.trim(), description: description.trim() || null };
      const d = team
        ? await api(`/admin/teams/${team.id}`, { method: 'PATCH', body })
        : await api('/admin/teams', { method: 'POST', body });
      onSaved(d.team);
    } catch (err) { setError(err.body?.details?.[0]?.message || err.message); }
  };
  return (
    <Modal title={team ? 'Rename team' : 'New team'} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label className="field-label">Name<input className="input" value={name} maxLength={80} required autoFocus onChange={(e) => setName(e.target.value)} /></label>
        <label className="field-label">Description (optional)<input className="input" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} /></label>
        {error && <div className="alert error">{error}</div>}
        <div className="modal-foot flush">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!name.trim()}>Save</button>
        </div>
      </form>
    </Modal>
  );
}

function TeamModal({ id, onClose }) {
  const [team, setTeam] = useState(null);
  const [people, setPeople] = useState(null);
  const [members, setMembers] = useState(new Set());
  const [q, setQ] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([api(`/admin/teams/${id}`), api('/directory')]).then(([t, dir]) => {
      setTeam(t.team);
      setMembers(new Set(t.team.members.map((m) => m.id)));
      // The directory lists active people; keep disabled members visible too so saving doesn't drop them silently.
      const byId = new Map(dir.users.map((u) => [u.id, u]));
      for (const m of t.team.members) byId.set(m.id, { ...byId.get(m.id), ...m });
      setPeople([...byId.values()].sort((a, b) => a.name.localeCompare(b.name)));
    }).catch((e) => setError(e.message));
  }, [id]);

  const shown = (people || []).filter((u) => !q || `${u.name} ${u.email}`.toLowerCase().includes(q.toLowerCase()));
  const save = async () => {
    setBusy(true);
    try { await api(`/admin/teams/${id}/members`, { method: 'PUT', body: { userIds: [...members] } }); onClose(); }
    catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <Modal title={team ? team.name : 'Team'} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" onClick={save} disabled={busy || !team}>Save members</button>
      </>
    )}>
      {!team || !people ? (error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>) : (
        <>
          <div className="row gap">
            <span className="muted small grow">{team.description || ''}</span>
            <button type="button" className="btn small ghost" onClick={() => setRenaming(true)}>Rename</button>
          </div>
          <input className="input" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
          <p className="muted small">{plural(members.size, 'member')}</p>
          <div className="member-list">
            {shown.map((u) => (
              <label key={u.id} className="check">
                <input type="checkbox" checked={members.has(u.id)} onChange={(e) => setMembers((cur) => { const n = new Set(cur); if (e.target.checked) n.add(u.id); else n.delete(u.id); return n; })} />
                <span className="grow">{u.name} <span className="muted small">{u.email}</span></span>
                {u.disabled && <span className="badge status-declined">Disabled</span>}
                {u.roleName && <span className="muted small">{u.roleName}</span>}
              </label>
            ))}
            {shown.length === 0 && <p className="muted small">Nobody matches.</p>}
          </div>
          {error && <div className="alert error">{error}</div>}
          {renaming && <TeamForm team={team} onClose={() => setRenaming(false)} onSaved={(t) => { setRenaming(false); setTeam((cur) => ({ ...cur, name: t.name, description: t.description })); }} />}
        </>
      )}
    </Modal>
  );
}

/* ------------------------------------------------------------------ document types */

function TypesTab() {
  const types = useDocumentTypes();
  const [editing, setEditing] = useState(null);   // { id?, name }
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { refreshDocumentTypes(); }, []);   // fresh counts

  const save = async () => {
    setError('');
    try {
      if (editing.id) await api(`/document-types/${editing.id}`, { method: 'PATCH', body: { name: editing.name } });
      else await api('/document-types', { method: 'POST', body: { name: editing.name } });
      setEditing(null);
      refreshDocumentTypes();
    } catch (e) { setError(e.body?.details?.[0]?.message || e.message); }
  };

  return (
    <div>
      <div className="toolbar">
        <p className="muted small grow">Types label documents and signing requests, e.g. Employee Agreement or NDA. Anyone who creates documents can add a missing type while choosing one; here you can also rename and delete them.</p>
        <button type="button" className="btn primary" onClick={() => setEditing({ name: '' })}>+ New type</button>
      </div>
      {error && !editing && <div className="alert error">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Type</th><th>Documents</th><th>Signing requests</th><th /></tr></thead>
          <tbody>
            {types.map((t) => (
              <tr key={t.id}>
                <td><b>{t.name}</b>{t.key && <span className="muted small"> · used for employee agreements</span>}</td>
                <td>{t.templateCount}</td>
                <td>{t.documentCount}</td>
                <td className="actions">
                  <button type="button" className="btn small ghost" onClick={() => setEditing({ id: t.id, name: t.name })}>Rename</button>
                  <button type="button" className="btn small ghost danger" onClick={() => setRemoving(t)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {types.length === 0 && <div className="empty">No types yet.</div>}
      </div>
      {editing && (
        <Modal title={editing.id ? 'Rename type' : 'New type'} onClose={() => { setEditing(null); setError(''); }} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => { setEditing(null); setError(''); }}>Cancel</button>
            <button type="button" className="btn primary" disabled={!editing.name.trim()} onClick={save}>Save</button>
          </>
        )}>
          <label className="field-label">Name<input className="input" value={editing.name} maxLength={80} autoFocus
            onChange={(e) => setEditing({ ...editing, name: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} /></label>
          {error && <div className="alert error">{error}</div>}
        </Modal>
      )}
      {removing && (
        <Confirm title={`Delete the type ${removing.name}?`} danger confirm="Delete type"
          body={`${plural(removing.templateCount || 0, 'document')} and ${plural(removing.documentCount || 0, 'signing request')} of this type keep existing, without a type.${removing.key ? ' New employee agreements will no longer get a type automatically.' : ''}`}
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try { await api(`/document-types/${removing.id}`, { method: 'DELETE' }); } catch (e) { setError(e.message); }
            setRemoving(null); refreshDocumentTypes();
          }} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ fingerprint connectors */

/**
 * SignDesk Connectors: the Windows app next to each ZK9500 scanner, or the SignDesk Signer Android app on a
 * tablet with the scanner on USB-OTG. Registering one gives a pairing
 * code (shown once) that is pasted into the connector; revoking it stops it at once.
 */
function ConnectorsTab() {
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(null);        // { name } while registering
  const [pairing, setPairing] = useState(null);      // { connector, pairingCode } just after registering
  const [revoking, setRevoking] = useState(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try { setList((await api('/admin/connectors')).connectors); } catch (e) { setError(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const register = async () => {
    setError('');
    try {
      const d = await api('/admin/connectors', { method: 'POST', body: { name: adding.name } });
      setAdding(null);
      setPairing(d);
      setCopied(false);
      load();
    } catch (e) { setError(e.body?.details?.[0]?.message || e.message); }
  };

  const copy = async () => {
    try { await navigator.clipboard.writeText(pairing.pairingCode); setCopied(true); } catch { setCopied(false); }
  };

  const online = (c) => c.lastSeenAt && Date.now() - new Date(c.lastSeenAt) < 10 * 60000;

  return (
    <div>
      <div className="toolbar">
        <p className="muted small grow">
          A connector is a Windows PC running the SignDesk Connector, or an Android tablet running the SignDesk Signer app, with a ZKTeco ZK9500
          scanner attached. It sends live fingerprint captures to SignDesk. Register each one here, then paste its pairing code into it. Captured impressions are only placed on the document:
          SignDesk does not compare fingerprints or identify people with them.
        </p>
        <button type="button" className="btn primary" onClick={() => { setError(''); setAdding({ name: '' }); }}>+ Register connector</button>
      </div>
      {error && !adding && <div className="alert error">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Connector</th><th>Status</th><th>Scanner</th><th>Captures</th><th>Registered</th><th /></tr></thead>
          <tbody>
            {(list || []).map((c) => (
              <tr key={c.id} className={c.revokedAt ? 'muted' : ''}>
                <td><b>{c.name}</b><div className="muted small mono">{c.id}</div></td>
                <td>
                  {c.revokedAt ? <span className="badge">Revoked {new Date(c.revokedAt).toLocaleDateString()}</span>
                    : online(c) ? <span className="badge type-badge">Online</span>
                    : <span className="badge">{c.lastSeenAt ? `Last seen ${new Date(c.lastSeenAt).toLocaleString()}` : 'Never connected'}</span>}
                  {c.lastIp && !c.revokedAt && <div className="muted small">from {c.lastIp}</div>}
                </td>
                <td className="small">{c.device ? <>{c.device.model}{c.device.serial && <div className="muted">Serial {c.device.serial}</div>}</> : <span className="muted">Not used yet</span>}</td>
                <td>{c.captures}</td>
                <td className="muted small">{new Date(c.createdAt).toLocaleDateString()}{c.createdBy ? ` by ${c.createdBy}` : ''}</td>
                <td className="actions">
                  {!c.revokedAt && <button type="button" className="btn small ghost danger" onClick={() => setRevoking(c)}>Revoke</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list && list.length === 0 && <div className="empty">No connectors yet. Register one for each PC or tablet with a fingerprint scanner.</div>}
      </div>

      {adding && (
        <Modal title="Register a connector" onClose={() => setAdding(null)} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => setAdding(null)}>Cancel</button>
            <button type="button" className="btn primary" disabled={!adding.name.trim()} onClick={register}>Register</button>
          </>
        )}>
          <label className="field-label">Name (where the scanner is)
            <input className="input" value={adding.name} maxLength={80} autoFocus placeholder="e.g. HR desk 2, Reception tablet"
              onChange={(e) => setAdding({ name: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && adding.name.trim()) register(); }} />
          </label>
          {error && <div className="alert error">{error}</div>}
        </Modal>
      )}

      {pairing && (
        <Modal title={`Pair "${pairing.connector.name}"`} onClose={() => setPairing(null)} footer={(
          <button type="button" className="btn primary" onClick={() => setPairing(null)}>Done</button>
        )}>
          <p className="small"><b>Windows PC:</b> install and open <b>SignDesk Connector</b> (the fingerprint icon in the taskbar tray), paste this code and click <b>Pair</b>.</p>
          <p className="small"><b>Android tablet:</b> open this page in the tablet's browser and copy the code there, then in the <b>SignDesk Signer</b> app
            tap <b>Settings → Fingerprint scanner</b>, paste it and tap <b>Pair</b>.</p>
          <textarea className="input mono" readOnly rows={4} value={pairing.pairingCode} onFocus={(e) => e.target.select()} />
          <div className="row gap" style={{ marginTop: '.5rem' }}>
            <button type="button" className="btn" onClick={copy}>{copied ? 'Copied' : 'Copy code'}</button>
          </div>
          <div className="alert warn">
            This code contains the connector's key and is shown only once. Don't send it by email or chat. If it is lost or leaked, revoke this connector and register a new one.
          </div>
        </Modal>
      )}

      {revoking && (
        <Confirm title={`Revoke "${revoking.name}"?`} danger confirm="Revoke"
          body="The connector stops working at once and any capture in progress on it is cancelled. To use that PC or tablet again, register a new connector and pair it."
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            try { await api(`/admin/connectors/${revoking.id}/revoke`, { method: 'POST' }); } catch (e) { setError(e.message); }
            setRevoking(null); load();
          }} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ signing requests and activity */

function DocumentsTab() {
  const nav = useNavigate();
  const [docs, setDocs] = useState(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const t = setTimeout(() => {
      api(`/admin/documents?q=${encodeURIComponent(q)}&status=${status}`).then((d) => setDocs(d.documents)).catch((e) => setError(e.message));
    }, 250);
    return () => clearTimeout(t);
  }, [q, status]);

  return (
    <div>
      <div className="toolbar">
        <input className="input search" placeholder="Search title or owner email" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input compact" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['DRAFT', 'SENT', 'COMPLETED', 'DECLINED', 'VOIDED'].map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
      </div>
      <p className="muted small">Click a document to open it. Opening someone else's document this way is recorded in the activity log.</p>
      {error && <div className="alert error">{error}</div>}
      {docs === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Title</th><th>Owner</th><th>Team</th><th>Status</th><th>Signers</th><th>Created</th></tr></thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className="clickable" onClick={() => nav(`/documents/${d.id}`)}>
                  <td>{d.title}</td>
                  <td><div>{d.owner.name}</div><div className="muted small">{d.owner.email}</div></td>
                  <td className="small">{d.team || <span className="muted">None</span>}</td>
                  <td><StatusBadge status={d.status} label={STATUS_LABEL[d.status]} /></td>
                  <td>{d.recipientCount ? `${d.signedCount} of ${d.recipientCount}` : '—'}</td>
                  <td className="muted small">{new Date(d.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {docs.length === 0 && <div className="empty">No documents found.</div>}
        </div>
      )}
    </div>
  );
}

const SOURCES = [['all', 'All activity'], ['document', 'Documents'], ['account', 'Accounts & admin']];

function ActivityTab() {
  const [source, setSource] = useState('all');
  const [q, setQ] = useState('');
  const [events, setEvents] = useState(null);
  const [nextOffset, setNextOffset] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const fetchPage = useCallback(async (offset) => {
    const d = await api(`/admin/activity?source=${source}&q=${encodeURIComponent(q)}&offset=${offset}&limit=50`);
    return d;
  }, [source, q]);

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => {
      fetchPage(0).then((d) => {
        if (cancelled) return;
        setEvents(d.events);
        setNextOffset(d.nextOffset);
      }).catch((e) => setError(e.message));
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [fetchPage]);

  const more = async () => {
    setLoadingMore(true);
    try {
      const d = await fetchPage(nextOffset);
      setEvents((cur) => [...cur, ...d.events]);
      setNextOffset(d.nextOffset);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <div>
      <div className="toolbar">
        <div className="segmented">
          {SOURCES.map(([k, l]) => <button key={k} type="button" className={source === k ? 'active' : ''} onClick={() => setSource(k)}>{l}</button>)}
        </div>
        <input className="input search" placeholder="Search person, action, document or IP" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {error && <div className="alert error">{error}</div>}
      {events === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="table-wrap">
          <table className="table activity">
            <thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>IP</th></tr></thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.key}>
                  <td className="muted small nowrap">{new Date(e.createdAt).toLocaleString()}</td>
                  <td className="small">{e.actor}</td>
                  <td>
                    <span className={`badge src-${e.source}`}>{e.source === 'document' ? 'Document' : 'Account'}</span>{' '}
                    {e.action}
                  </td>
                  <td className="small">
                    {e.target?.type === 'document' ? (
                      <Link to={`/documents/${e.target.id}`}>{e.target.label}</Link>
                    ) : e.target?.label || ''}
                    {e.ownerEmail && <div className="muted small">owner: {e.ownerEmail}</div>}
                  </td>
                  <td className="muted small">{e.ip || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {events.length === 0 && <div className="empty">No activity found.</div>}
          {nextOffset !== null && (
            <div className="center-block small-pad"><button type="button" className="btn" disabled={loadingMore} onClick={more}>{loadingMore ? 'Loading…' : 'Load more'}</button></div>
          )}
        </div>
      )}
    </div>
  );
}
