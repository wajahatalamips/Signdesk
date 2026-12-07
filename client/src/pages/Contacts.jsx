import { useCallback, useEffect, useRef, useState } from 'react';
import { api, downloadFile } from '../api.js';
import Modal from '../components/Modal.jsx';
import { parseCsv, rowsToContacts, SAMPLE_CSV } from '../lib/csv.js';

export default function Contacts() {
  const [contacts, setContacts] = useState(null);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [modal, setModal] = useState(null);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    try {
      setContacts((await api(`/contacts?q=${encodeURIComponent(q)}`)).contacts);
    } catch (e) {
      setError(e.message);
    }
  }, [q]);

  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError('');
    if (!/\.(csv|txt)$/i.test(file.name)) {
      setError('Choose a .csv file. In Excel use File → Save As → CSV.');
      return;
    }
    try {
      const rows = rowsToContacts(parseCsv(await file.text()));
      if (!rows.length) throw new Error('No contacts found under the heading row');
      setModal({ type: 'import', rows, fileName: file.name });
    } catch (err) {
      setError(err.message);
    }
  };

  const sample = () => {
    const url = URL.createObjectURL(new Blob([SAMPLE_CSV], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'contacts-sample.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Contacts</h1>
          <p className="muted">People you send documents to. Pick them as signers instead of typing their details each time.</p>
        </div>
        <div className="row gap wrap">
          <button type="button" className="btn" onClick={() => fileRef.current?.click()}>Import CSV</button>
          <button type="button" className="btn" onClick={() => downloadFile('/contacts/export.csv', undefined, 'contacts.csv')} disabled={!contacts?.length}>Export</button>
          <button type="button" className="btn primary" onClick={() => setModal({ type: 'edit', contact: null })}>+ New contact</button>
        </div>
        <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={onFile} />
      </div>

      <div className="toolbar">
        <input className="input search" placeholder="Search name, email, company or phone" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted small">{contacts ? `${contacts.length} contact${contacts.length === 1 ? '' : 's'}` : ''}</span>
      </div>
      {error && <div className="alert error">{error}</div>}

      {contacts === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : contacts.length === 0 ? (
        <div className="empty">
          {q ? 'No contacts match.' : (
            <>
              <p>No contacts yet.</p>
              <p className="small">Add one, or import a CSV with <b>Name</b> and <b>Email</b> columns (Phone, Company and JobTitle are optional). <button type="button" className="btn small ghost" onClick={sample}>Download sample CSV</button></p>
            </>
          )}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Company</th><th>Documents</th><th /></tr></thead>
            <tbody>
              {contacts.map((c) => (
                <tr key={c.id}>
                  <td>
                    <b>{c.name}</b>
                    {c.jobTitle && <div className="muted small">{c.jobTitle}</div>}
                    {c.savedDetailCount > 0 && <div className="muted small" title="Filled in automatically on the next document you send them">✍ {c.savedDetailCount} saved detail{c.savedDetailCount === 1 ? '' : 's'}</div>}
                  </td>
                  <td>{c.email}</td>
                  <td>{c.phone || <span className="muted">—</span>}</td>
                  <td>{c.company || <span className="muted">—</span>}</td>
                  <td>{c.documentCount || 0}</td>
                  <td className="actions">
                    <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'edit', contact: c })}>Edit</button>
                    {c.savedDetailCount > 0 && <button type="button" className="btn small ghost" onClick={() => setModal({ type: 'forget', contact: c })}>Forget details</button>}
                    <button type="button" className="btn small ghost danger" onClick={() => setModal({ type: 'delete', contact: c })}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {modal?.type === 'edit' && (
        <ContactForm contact={modal.contact} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />
      )}
      {modal?.type === 'delete' && (
        <Modal
          title={`Delete ${modal.contact.name}?`}
          onClose={() => setModal(null)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => setModal(null)}>Cancel</button>
              <button type="button" className="btn danger" onClick={async () => {
                try { await api(`/contacts/${modal.contact.id}`, { method: 'DELETE' }); } catch (e) { setError(e.message); }
                setModal(null);
                load();
              }}>Delete</button>
            </>
          )}
        >
          <p>They'll be removed from your contacts, along with any signature and details they saved. Documents already sent to them are not affected.</p>
        </Modal>
      )}
      {modal?.type === 'forget' && (
        <Modal
          title={`Forget ${modal.contact.name}'s saved details?`}
          onClose={() => setModal(null)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => setModal(null)}>Cancel</button>
              <button type="button" className="btn danger" onClick={async () => {
                try { await api(`/contacts/${modal.contact.id}/saved-details`, { method: 'DELETE' }); } catch (e) { setError(e.message); }
                setModal(null);
                load();
              }}>Forget details</button>
            </>
          )}
        >
          <p>Their saved signature, initials and details are deleted. They'll fill them in again on the next document, and can save them again then. Signed documents keep their own copies.</p>
        </Modal>
      )}
      {modal?.type === 'import' && (
        <ImportModal rows={modal.rows} fileName={modal.fileName} onClose={() => setModal(null)} onDone={load} />
      )}
    </div>
  );
}

export function ContactForm({ contact, initial, onClose, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const v = contact || initial || {};
  const submit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      name: f.get('name'), email: f.get('email'), phone: f.get('phone'), company: f.get('company'), jobTitle: f.get('jobTitle'),
    };
    setBusy(true);
    setError('');
    try {
      const d = contact
        ? await api(`/contacts/${contact.id}`, { method: 'PATCH', body })
        : await api('/contacts', { method: 'POST', body });
      onSaved(d.contact);
    } catch (err) {
      setError(err.body?.details?.[0]?.message || err.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={contact ? 'Edit contact' : 'New contact'} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label className="field-label">Full name<input className="input" name="name" defaultValue={v.name} required maxLength={120} autoFocus /></label>
        <label className="field-label">Email<input className="input" name="email" type="email" defaultValue={v.email} required /></label>
        <div className="grid-2">
          <label className="field-label">Phone<input className="input" name="phone" type="tel" defaultValue={v.phone || ''} maxLength={40} /></label>
          <label className="field-label">Job title<input className="input" name="jobTitle" defaultValue={v.jobTitle || ''} maxLength={120} /></label>
        </div>
        <label className="field-label">Company<input className="input" name="company" defaultValue={v.company || ''} maxLength={120} /></label>
        {error && <div className="alert error">{error}</div>}
        <div className="modal-foot flush">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save contact'}</button>
        </div>
      </form>
    </Modal>
  );
}

function ImportModal({ rows, fileName, onClose, onDone }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api('/contacts/import', { method: 'POST', body: { rows } });
      setResult(r);
      onDone();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Import contacts" onClose={onClose} wide footer={result ? (
      <button type="button" className="btn primary" onClick={onClose}>Done</button>
    ) : (
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy} onClick={run}>{busy ? 'Importing…' : `Import ${rows.length} row${rows.length === 1 ? '' : 's'}`}</button>
      </>
    )}>
      {!result ? (
        <>
          <p><b>{fileName}</b>: {rows.length} row{rows.length === 1 ? '' : 's'} found. Preview:</p>
          <div className="table-wrap preview">
            <table className="table">
              <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Company</th><th>Job title</th></tr></thead>
              <tbody>
                {rows.slice(0, 8).map((r, i) => (
                  <tr key={i}><td>{r.name}</td><td>{r.email}</td><td>{r.phone}</td><td>{r.company}</td><td>{r.jobTitle}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > 8 && <p className="muted small">…and {rows.length - 8} more.</p>}
          <p className="muted small">Rows without a valid name and email, and emails already in your contacts, are skipped.</p>
        </>
      ) : (
        <>
          <div className="alert success">Imported {result.created} contact{result.created === 1 ? '' : 's'}.</div>
          {result.skipped.length > 0 && (
            <>
              <p>{result.skipped.length} row{result.skipped.length === 1 ? ' was' : 's were'} skipped:</p>
              <ul className="skipped small">
                {result.skipped.slice(0, 50).map((s) => <li key={s.row}>Row {s.row}{s.email ? ` (${s.email})` : ''}: {s.reason}</li>)}
              </ul>
            </>
          )}
        </>
      )}
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}
