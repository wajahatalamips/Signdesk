import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { StatusBadge } from '../components/Layout.jsx';
import { STATUS_LABEL } from '../fields.js';

const ROLE_LABEL = { USER: 'User', ADMIN: 'Admin', SUPER_ADMIN: 'Super admin' };

export default function AdminPage() {
  const { isSuperAdmin } = useAuth();
  const [tab, setTab] = useState('users');
  const [stats, setStats] = useState(null);

  const loadStats = useCallback(() => api('/admin/stats').then(setStats).catch(() => {}), []);
  useEffect(() => { loadStats(); }, [loadStats]);

  const docTotal = stats ? Object.values(stats.documents).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Administration</h1>
          <p className="muted">Manage accounts and see activity across the whole system.</p>
        </div>
      </div>
      {stats && (
        <div className="stats four">
          <Stat label="Users" value={stats.users.total} sub={`${stats.users.admins} admin${stats.users.admins === 1 ? '' : 's'}${stats.users.disabled ? ` · ${stats.users.disabled} disabled` : ''}`} />
          <Stat label="Documents" value={docTotal} />
          <Stat label="Waiting for signatures" value={stats.documents.SENT || 0} />
          <Stat label="Completed" value={stats.documents.COMPLETED || 0} />
        </div>
      )}
      <div className="tabs">
        <button type="button" className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>Users</button>
        <button type="button" className={tab === 'documents' ? 'active' : ''} onClick={() => setTab('documents')}>Documents</button>
        {isSuperAdmin && <button type="button" className={tab === 'activity' ? 'active' : ''} onClick={() => setTab('activity')}>Activity</button>}
      </div>
      {tab === 'users' && <UsersTab onChange={loadStats} />}
      {tab === 'documents' && <DocumentsTab />}
      {tab === 'activity' && isSuperAdmin && <ActivityTab />}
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

function UsersTab({ onChange }) {
  const { user: me, isSuperAdmin } = useAuth();
  const [users, setUsers] = useState(null);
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
      setUsers((list) => list.map((x) => (x.id === u.id ? { ...x, ...d.user } : x)));
      onChange();
    } catch (e) {
      setError(e.message);
    }
  };

  const canManage = (u) => u.id !== me.id && (isSuperAdmin || u.role === 'USER');

  return (
    <div>
      <div className="toolbar">
        <input className="input search" placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" className="btn primary" onClick={() => setModal({ type: 'create' })}>+ New user</button>
      </div>
      {error && <div className="alert error">{error}</div>}
      {users === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>User</th><th>Role</th><th>Status</th><th>Documents</th><th>Last sign-in</th><th /></tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.disabled ? 'row-disabled' : ''}>
                  <td>
                    <div><b>{u.name}</b>{u.id === me.id && <span className="muted small"> (you)</span>}</div>
                    <div className="muted small">{u.email}</div>
                  </td>
                  <td>
                    {isSuperAdmin && u.id !== me.id ? (
                      <select className="input compact" value={u.role} onChange={(e) => setModal({ type: 'role', user: u, role: e.target.value })}>
                        {Object.entries(ROLE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                      </select>
                    ) : (
                      <span className={`badge role-${u.role.toLowerCase()}`}>{ROLE_LABEL[u.role]}</span>
                    )}
                  </td>
                  <td>{u.disabled ? <span className="badge status-declined">Disabled</span> : <span className="badge status-completed">Active</span>}</td>
                  <td>{u.documentCount}</td>
                  <td className="muted small">{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never'}</td>
                  <td className="actions">
                    {canManage(u) && (
                      <>
                        <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'password', user: u })}>Reset password</button>
                        <button type="button" className="btn small ghost" onClick={() => (u.disabled ? patch(u, { disabled: false }) : setModal({ type: 'disable', user: u }))}>
                          {u.disabled ? 'Enable' : 'Disable'}
                        </button>
                        {isSuperAdmin && <button type="button" className="btn small ghost danger" onClick={() => setModal({ type: 'delete', user: u })}>Delete</button>}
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
        <CreateUserModal isSuperAdmin={isSuperAdmin} onClose={() => setModal(null)} onCreated={() => { setModal(null); load(); onChange(); }} />
      )}
      {modal?.type === 'password' && <ResetPasswordModal user={modal.user} onClose={() => setModal(null)} />}
      {modal?.type === 'role' && (
        <Confirm
          title={`Make ${modal.user.name} ${ROLE_LABEL[modal.role]}?`}
          body={modal.role === 'SUPER_ADMIN'
            ? 'Super admins can manage every account, including other admins, and can delete users.'
            : modal.role === 'ADMIN' ? 'Admins can create, disable and reset passwords for regular users.' : 'They will lose admin access.'}
          confirm="Change role"
          onClose={() => setModal(null)}
          onConfirm={async () => { await patch(modal.user, { role: modal.role }); setModal(null); }}
        />
      )}
      {modal?.type === 'disable' && (
        <Confirm
          title={`Disable ${modal.user.name}?`}
          body="They are signed out immediately and can't sign in until enabled again. Their documents and any signing links they created keep working."
          confirm="Disable"
          danger
          onClose={() => setModal(null)}
          onConfirm={async () => { await patch(modal.user, { disabled: true }); setModal(null); }}
        />
      )}
      {modal?.type === 'delete' && (
        <DeleteUserModal user={modal.user} onClose={() => setModal(null)} onDeleted={() => { setModal(null); load(); onChange(); }} />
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

function CreateUserModal({ isSuperAdmin, onClose, onCreated }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api('/admin/users', {
        method: 'POST',
        body: { name: f.get('name'), email: f.get('email'), password: f.get('password'), role: f.get('role') || 'USER' },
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
        {isSuperAdmin && (
          <label className="field-label">Role
            <select className="input" name="role" defaultValue="USER">
              {Object.entries(ROLE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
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

function DeleteUserModal({ user, onClose, onDeleted }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={`Delete ${user.name}?`} onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn danger" disabled={busy || typed.trim().toLowerCase() !== user.email.toLowerCase()} onClick={async () => {
          setBusy(true);
          try { await api(`/admin/users/${user.id}`, { method: 'DELETE' }); onDeleted(); } catch (e) { setError(e.message); setBusy(false); }
        }}>Delete permanently</button>
      </>
    )}>
      <p>This permanently deletes the account and <b>all {user.documentCount} of their documents</b>, including signed PDFs, signatures, thumbprints and audit trails. Signing links they created stop working. This cannot be undone.</p>
      <p className="small">Type <b>{user.email}</b> to confirm:</p>
      <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

function DocumentsTab() {
  const { isSuperAdmin } = useAuth();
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
      <p className="muted small">{isSuperAdmin ? "Click a document to open it read-only. Opening someone else's document is recorded in the activity log." : 'Titles and status only. Document contents stay private to their owners.'}</p>
      {error && <div className="alert error">{error}</div>}
      {docs === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Title</th><th>Owner</th><th>Status</th><th>Signers</th><th>Created</th></tr></thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className={isSuperAdmin ? 'clickable' : ''} onClick={isSuperAdmin ? () => nav(`/documents/${d.id}`) : undefined}>
                  <td>{d.title}</td>
                  <td><div>{d.owner.name}</div><div className="muted small">{d.owner.email}</div></td>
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
        </div>
      )}
      {nextOffset !== null && (
        <div className="center-block small-pad"><button type="button" className="btn" disabled={loadingMore} onClick={more}>{loadingMore ? 'Loading…' : 'Load more'}</button></div>
      )}
    </div>
  );
}
