import { useEffect, useState } from 'react';
import { useAuth } from '../auth.jsx';
import SignaturePad from '../components/SignaturePad.jsx';
import Modal from '../components/Modal.jsx';
import { getAccountSignatures, saveAccountSignature, deleteAccountSignature } from '../lib/savedSignatures.js';
import { api } from '../api.js';

const KINDS = [
  { kind: 'SIGNATURE', label: 'Signature', pad: 'signature' },
  { kind: 'INITIALS', label: 'Initials', pad: 'initials' },
];

export default function MySignature() {
  const { user, can } = useAuth();
  const [sigs, setSigs] = useState(null);
  const [editing, setEditing] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    getAccountSignatures().then(setSigs).catch((e) => setError(e.message));
  }, []);

  const save = async (kind, image, method) => {
    setError('');
    try {
      const r = await saveAccountSignature(kind, image, method);
      setSigs((cur) => ({ ...cur, [kind]: { image, method, updatedAt: r.updatedAt, source: 'account' } }));
      setEditing(null);
    } catch (e) {
      setError(e.message);
    }
  };

  const remove = async (kind) => {
    setError('');
    try {
      await deleteAccountSignature(kind);
      setSigs((cur) => ({ ...cur, [kind]: null }));
    } catch (e) {
      setError(e.message);
    }
    setConfirmDelete(null);
  };

  const initials = (user?.name || '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').toUpperCase();
  const editingKind = KINDS.find((k) => k.kind === editing);

  return (
    <div className="page narrow">
      <h1>My account</h1>
      <p className="muted">{user?.name} · {user?.email}</p>
      <h2 className="section-title">Signature and initials</h2>
      <p className="muted">
        Save your signature and initials once. They're offered automatically when you open a signing link sent to <b>{user?.email}</b> while
        signed in, and you can still draw a different one for any document.
      </p>
      {error && <div className="alert error">{error}</div>}
      {sigs === null && !error ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="sig-cards">
          {KINDS.map(({ kind, label }) => {
            const s = sigs?.[kind];
            return (
              <div key={kind} className="sig-card">
                <div className="row gap">
                  <h3 className="grow">{label}</h3>
                  {s && <span className="muted small">Updated {new Date(s.updatedAt).toLocaleDateString()}</span>}
                </div>
                <div className="sig-card-preview">
                  {s ? <img src={s.image} alt={`Saved ${label.toLowerCase()}`} /> : <span className="muted">No {label.toLowerCase()} saved yet</span>}
                </div>
                <div className="row gap">
                  <button type="button" className="btn primary small" onClick={() => setEditing(kind)}>{s ? 'Edit' : `Add ${label.toLowerCase()}`}</button>
                  {s && <button type="button" className="btn small ghost danger" onClick={() => setConfirmDelete(kind)}>Delete</button>}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="muted small">
        Documents you've already signed keep their own copy, so editing or deleting your saved signature never changes a signed document.
        Thumbprints are never saved: they're captured fresh each time.
      </p>

      <h2 className="section-title">Password</h2>
      <ChangePassword />
      {(can('signer_app.unlock') || user?.accessCodeSetAt) && (
        <>
          <h2 className="section-title">Signer app access code</h2>
          <p className="muted">
            {user?.accessCodeSetAt
              ? <>You have an access code (set {new Date(user.accessCodeSetAt).toLocaleDateString()}). </>
              : <>You don't have an access code yet. </>}
            With it you unlock the signer app for an employee: they enter their CNIC, you enter your code.
            To get a code or change it, ask an administrator.
          </p>
        </>
      )}

      {editingKind && (
        <SignaturePad
          kind={editingKind.pad}
          title={sigs?.[editing] ? `Edit your ${editingKind.label.toLowerCase()}` : `Add your ${editingKind.label.toLowerCase()}`}
          confirmLabel="Save"
          defaultText={editing === 'INITIALS' ? initials : user?.name || ''}
          onClose={() => setEditing(null)}
          onDone={({ image, method }) => save(editing, image, method)}
        />
      )}
      {confirmDelete && (
        <Modal
          title="Delete saved signature?"
          onClose={() => setConfirmDelete(null)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => setConfirmDelete(null)}>Cancel</button>
              <button type="button" className="btn danger" onClick={() => remove(confirmDelete)}>Delete</button>
            </>
          )}
        >
          <p>You'll need to draw or type it again next time you sign. Documents you've already signed are not affected.</p>
        </Modal>
      )}
    </div>
  );
}

function ChangePassword() {
  const { setUser } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const onSubmit = async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    if (f.get('newPassword') !== f.get('confirm')) return setMsg({ error: 'New passwords do not match' });
    setBusy(true);
    setMsg(null);
    try {
      const d = await api('/auth/change-password', {
        method: 'POST', body: { currentPassword: f.get('currentPassword'), newPassword: f.get('newPassword') },
      });
      setUser(d.user);
      form.reset();
      setMsg({ ok: 'Password changed. Other devices have been signed out.' });
    } catch (err) {
      setMsg({ error: err.body?.details?.[0]?.message || err.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card form password-form" onSubmit={onSubmit}>
      <label className="field-label">Current password<input className="input" name="currentPassword" type="password" autoComplete="current-password" required /></label>
      <label className="field-label">New password<input className="input" name="newPassword" type="password" autoComplete="new-password" minLength={8} required /></label>
      <label className="field-label">Confirm new password<input className="input" name="confirm" type="password" autoComplete="new-password" minLength={8} required /></label>
      {msg?.error && <div className="alert error">{msg.error}</div>}
      {msg?.ok && <div className="alert success">{msg.ok}</div>}
      <div><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Change password'}</button></div>
    </form>
  );
}
