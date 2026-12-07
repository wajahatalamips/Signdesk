import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import Modal from '../components/Modal.jsx';

export default function Templates() {
  const [templates, setTemplates] = useState(null);
  const [tab, setTab] = useState('mine');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const inputRef = useRef(null);
  const nav = useNavigate();

  const reload = () => api('/templates').then((d) => setTemplates(d.templates)).catch((e) => setError(e.message));
  useEffect(() => { reload(); }, []);

  const upload = async (file) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) { setError('Please choose a PDF file'); return; }
    setBusy(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const d = await api('/templates', { method: 'POST', body: fd });
      nav(`/templates/${d.template.id}/edit`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const duplicate = async (t) => {
    setError('');
    try {
      const d = await api(`/templates/${t.id}/duplicate`, { method: 'POST' });
      nav(`/templates/${d.template.id}/edit`);
    } catch (e) { setError(e.message); }
  };

  const remove = async () => {
    try {
      await api(`/templates/${confirmDelete.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      reload();
    } catch (e) { setError(e.message); setConfirmDelete(null); }
  };

  const mine = (templates || []).filter((t) => t.isOwner);
  const sharedWithMe = (templates || []).filter((t) => !t.isOwner);
  const list = (tab === 'mine' ? mine : sharedWithMe)
    .filter((t) => !search || `${t.title} ${t.description || ''}`.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Templates</h1>
          <p className="muted">Prepare a PDF once, then reuse it. Each use creates a separate document; the template itself never changes.</p>
        </div>
        <button type="button" className="btn primary" onClick={() => inputRef.current?.click()} disabled={busy}>
          {busy ? 'Uploading…' : '+ New template'}
        </button>
        <input ref={inputRef} type="file" accept="application/pdf" hidden onChange={(e) => upload(e.target.files?.[0])} />
      </div>

      {error && <div className="alert error">{error}</div>}

      <div className="toolbar">
        <div className="segmented">
          <button type="button" className={tab === 'mine' ? 'active' : ''} onClick={() => setTab('mine')}>My templates ({mine.length})</button>
          <button type="button" className={tab === 'shared' ? 'active' : ''} onClick={() => setTab('shared')}>Shared with me ({sharedWithMe.length})</button>
        </div>
        <input className="input search" placeholder="Search templates" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {templates === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : list.length === 0 ? (
        <div className="empty">
          {search ? 'No templates match.' : tab === 'mine'
            ? <>No templates yet. Upload a PDF with <b>New template</b>, or open a document and choose <b>Save as template</b>.</>
            : 'Nobody has shared a template yet.'}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Template</th><th>Roles</th><th>Used</th>{tab === 'shared' && <th>Shared by</th>}<th>Updated</th><th /></tr>
            </thead>
            <tbody>
              {list.map((t) => (
                <tr key={t.id}>
                  <td>
                    {t.isOwner ? <Link to={`/templates/${t.id}/edit`}>{t.title}</Link> : <b>{t.title}</b>}
                    {t.shared && t.isOwner && <span className="badge status-sent tpl-shared">Shared</span>}
                    {t.description && <div className="muted small">{t.description}</div>}
                  </td>
                  <td>{t.roleCount} <span className="muted small">· {t.fieldCount} field{t.fieldCount === 1 ? '' : 's'}</span></td>
                  <td>{t.useCount}×</td>
                  {tab === 'shared' && <td>{t.ownerName}</td>}
                  <td className="muted nowrap">{new Date(t.updatedAt).toLocaleDateString()}</td>
                  <td className="nowrap row-actions">
                    <Link className="btn small primary" to={`/templates/${t.id}/use`}>Use</Link>
                    <Link className="btn small" to={`/templates/${t.id}/bulk`}>Bulk send</Link>
                    {t.isOwner && <Link className="btn small ghost" to={`/templates/${t.id}/edit`}>Edit</Link>}
                    <button type="button" className="btn small ghost" onClick={() => duplicate(t)} title="Make your own editable copy">Duplicate</button>
                    {t.isOwner && <button type="button" className="btn small ghost danger" onClick={() => setConfirmDelete(t)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {confirmDelete && (
        <Modal
          title="Delete template?"
          onClose={() => setConfirmDelete(null)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => setConfirmDelete(null)}>Cancel</button>
              <button type="button" className="btn danger" onClick={remove}>Delete template</button>
            </>
          )}
        >
          <p>Delete <b>{confirmDelete.title}</b>? Documents already created from it are not affected.</p>
          {confirmDelete.shared && <p className="warn-text">This template is shared, so other users will no longer be able to use it.</p>}
        </Modal>
      )}
    </div>
  );
}
