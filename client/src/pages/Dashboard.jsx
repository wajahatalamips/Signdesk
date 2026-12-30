import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { StatusBadge, PageMeta, useNavCount } from '../components/Layout.jsx';
import { STATUS_LABEL } from '../fields.js';
import { TypeFilter, TypeBadge, matchesType } from '../components/DocumentTypes.jsx';
import NewDocumentDialog from '../components/NewDocumentDialog.jsx';

const FILTERS = [
  ['ALL', 'All'],
  ['DRAFT', 'Drafts'],
  ['SENT', 'Waiting'],
  ['COMPLETED', 'Completed'],
  ['CLOSED', 'Declined / voided'],
];

// Which documents to list. "All" only appears with organisation-wide access.
const SCOPES = [
  ['mine', 'My documents', (d) => d.isOwner],
  ['shared', 'Shared with me', (d) => d.sharedWithMe],
  ['team', 'Team', (d) => d.inMyTeam],
  ['all', 'All', () => true],
];

export default function Dashboard() {
  const { can, canAny, user } = useAuth();
  const [docs, setDocs] = useState(null);
  const [scope, setScope] = useState('mine');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [newDoc, setNewDoc] = useState(null);       // the "Request signatures" dialog: { file } (a dropped file, or null)
  const selfRef = useRef(null);
  const nav = useNavigate();

  useEffect(() => {
    api('/documents').then((d) => setDocs(d.documents)).catch((e) => setError(e.message));
  }, []);

  const upload = async (file, { self = false } = {}) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setError('Please choose a PDF file');
      return;
    }
    setUploading(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const d = await api('/documents', { method: 'POST', body: fd });
      nav(`/documents/${d.document.id}/edit${self ? '?self=1' : ''}`);
    } catch (e) {
      setError(e.message);
      setUploading(false);
    }
  };

  // Request signatures: the PDF is filed under an agreement type chosen in the dialog (errors show there).
  const uploadTyped = async ({ file, typeId, title }) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('typeId', typeId);
    fd.append('title', title);
    const d = await api('/documents', { method: 'POST', body: fd });
    nav(`/documents/${d.document.id}/edit`);
  };

  const scoped = (docs || []).filter(SCOPES.find(([k]) => k === scope)[2]);
  const scopeCount = (k) => (docs || []).filter(SCOPES.find(([x]) => x === k)[2]).length;
  const showScope = (k) => k === 'mine' || (k === 'all' ? canAny('documents.view_all', 'documents.manage_all') : scopeCount(k) > 0 || (k === 'team' && user.teamIds.length > 0));
  // People who can't create documents mostly see others' documents: start there.
  useEffect(() => {
    if (!docs || scopeCount('mine') > 0 || can('documents.create')) return;
    const first = SCOPES.find(([k]) => k !== 'mine' && showScope(k) && scopeCount(k) > 0);
    if (first) setScope(first[0]);
  }, [docs]); // eslint-disable-line react-hooks/exhaustive-deps
  const canCreate = can('documents.create');
  const editable = (d) => d.status === 'DRAFT' && ['edit', 'manage'].includes(d.access) && can('documents.edit');
  const href = (d) => (editable(d) ? `/documents/${d.id}/edit` : `/documents/${d.id}`);

  const shown = scoped.filter((d) => {
    if (filter === 'CLOSED' ? !['DECLINED', 'VOIDED'].includes(d.status) : filter !== 'ALL' && d.status !== filter) return false;
    if (!matchesType(typeFilter, d.typeId)) return false;
    return !search || d.title.toLowerCase().includes(search.toLowerCase());
  });

  const counts = scoped.reduce((a, d) => ({ ...a, [d.status]: (a[d.status] || 0) + 1 }), {});
  useNavCount('pending', docs ? docs.filter((d) => d.status === 'SENT').length : undefined);

  return (
    <div className="page">
      <PageMeta title="Signing Requests" subtitle={canCreate
        ? 'Upload a PDF, place the fields, then share the signing links.'
        : can('documents.create_from_template') ? 'Start a signing request from one of your documents.'
          : 'Signing requests shared with you and your teams.'} />
      <div className="page-head actions-only">
        <div className="row gap wrap">
          {!canCreate && can('documents.create_from_template') && <Link className="btn primary" to="/templates">+ From a template</Link>}
          {canCreate && (
            <>
              <button type="button" className="btn" onClick={() => selfRef.current?.click()} disabled={uploading} title="Upload a PDF and sign it yourself">✍ Sign yourself</button>
              <button type="button" className="btn primary" onClick={() => setNewDoc({ file: null })} disabled={uploading}>+ Request signatures</button>
            </>
          )}
        </div>
        <input ref={selfRef} type="file" accept="application/pdf" hidden onChange={(e) => upload(e.target.files?.[0], { self: true })} />
        {newDoc && <NewDocumentDialog heading="Request signatures" action="Upload and continue" initialFile={newDoc.file}
          onUpload={uploadTyped} onClose={() => setNewDoc(null)} />}
      </div>

      <div className="stats">
        <Stat label="Waiting for signatures" value={counts.SENT || 0} />
        <Stat label="Completed" value={counts.COMPLETED || 0} />
        <Stat label="Drafts" value={counts.DRAFT || 0} />
      </div>

      {SCOPES.filter(([k]) => showScope(k)).length > 1 && (
        <div className="tabs">
          {SCOPES.filter(([k]) => showScope(k)).map(([k, l]) => (
            <button key={k} type="button" className={scope === k ? 'active' : ''} onClick={() => setScope(k)}>{l} <span className="muted small">{scopeCount(k)}</span></button>
          ))}
        </div>
      )}

      {canCreate && scope === 'mine' && (<div
        className={`dropzone ${dragging ? 'over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files?.[0]) setNewDoc({ file: e.dataTransfer.files[0] }); }}
        onClick={() => setNewDoc({ file: null })}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setNewDoc({ file: null }); } }}
        role="button"
        tabIndex={0}
      >
        {uploading ? 'Uploading…' : <>Drop a PDF here or <span className="link">browse</span></>}
      </div>)}

      {error && <div className="alert error">{error}</div>}

      <div className="toolbar">
        <div className="segmented">
          {FILTERS.map(([k, l]) => (
            <button key={k} type="button" className={filter === k ? 'active' : ''} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        <input className="input search" placeholder="Search by title" value={search} onChange={(e) => setSearch(e.target.value)} />
        <TypeFilter value={typeFilter} onChange={setTypeFilter} />
      </div>

      {docs === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : shown.length === 0 ? (
        <div className="empty">{scoped.length ? 'No signing requests match.' : scope === 'mine' ? (canCreate ? 'No signing requests yet. Upload a PDF to get started.' : 'You have no signing requests of your own.') : 'Nothing here yet.'}</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Title</th><th>Type</th>{scope !== 'mine' && <th>Owner</th>}<th>Status</th><th>Signers</th><th>Updated</th></tr>
            </thead>
            <tbody>
              {shown.map((d) => (
                <tr key={d.id} onClick={() => nav(href(d))} className="clickable">
                  <td>
                    <Link to={href(d)} onClick={(e) => e.stopPropagation()}>{d.title}</Link>
                    {d.team && <span className="badge team-badge">{d.team.name}</span>}
                    {!d.isOwner && d.access === 'view' && <span className="muted small"> · view only</span>}
                  </td>
                  <td><TypeBadge typeId={d.typeId} /></td>
                  {scope !== 'mine' && <td className="small">{d.isOwner ? 'You' : d.owner.name}</td>}
                  <td><StatusBadge status={d.status} label={STATUS_LABEL[d.status]} /></td>
                  <td>{d.recipientCount ? `${d.signedCount} of ${d.recipientCount} signed` : '—'}</td>
                  <td className="muted">{new Date(d.updatedAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}
