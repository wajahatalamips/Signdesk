import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { StatusBadge } from '../components/Layout.jsx';
import { STATUS_LABEL } from '../fields.js';

const FILTERS = [
  ['ALL', 'All'],
  ['DRAFT', 'Drafts'],
  ['SENT', 'Waiting'],
  ['COMPLETED', 'Completed'],
  ['CLOSED', 'Declined / voided'],
];

export default function Dashboard() {
  const [docs, setDocs] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);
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

  const shown = (docs || []).filter((d) => {
    if (filter === 'CLOSED' ? !['DECLINED', 'VOIDED'].includes(d.status) : filter !== 'ALL' && d.status !== filter) return false;
    return !search || d.title.toLowerCase().includes(search.toLowerCase());
  });

  const counts = (docs || []).reduce((a, d) => ({ ...a, [d.status]: (a[d.status] || 0) + 1 }), {});

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Documents</h1>
          <p className="muted">Upload a PDF, place the fields, then share the signing links.</p>
        </div>
        <div className="row gap wrap">
          <button type="button" className="btn" onClick={() => selfRef.current?.click()} disabled={uploading} title="Upload a PDF and sign it yourself">✍ Sign yourself</button>
          <button type="button" className="btn primary" onClick={() => inputRef.current?.click()} disabled={uploading}>
            {uploading ? 'Uploading…' : '+ Request signatures'}
          </button>
        </div>
        <input ref={selfRef} type="file" accept="application/pdf" hidden onChange={(e) => upload(e.target.files?.[0], { self: true })} />
        <input ref={inputRef} type="file" accept="application/pdf" hidden onChange={(e) => upload(e.target.files?.[0])} />
      </div>

      <div className="stats">
        <Stat label="Waiting for signatures" value={counts.SENT || 0} />
        <Stat label="Completed" value={counts.COMPLETED || 0} />
        <Stat label="Drafts" value={counts.DRAFT || 0} />
      </div>

      <div
        className={`dropzone ${dragging ? 'over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); upload(e.dataTransfer.files?.[0]); }}
        onClick={() => inputRef.current?.click()}
        role="button"
        tabIndex={0}
      >
        {uploading ? 'Uploading…' : <>Drop a PDF here or <span className="link">browse</span></>}
      </div>

      {error && <div className="alert error">{error}</div>}

      <div className="toolbar">
        <div className="segmented">
          {FILTERS.map(([k, l]) => (
            <button key={k} type="button" className={filter === k ? 'active' : ''} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        <input className="input search" placeholder="Search by title" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {docs === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : shown.length === 0 ? (
        <div className="empty">{docs.length ? 'No documents match.' : 'No documents yet. Upload a PDF to get started.'}</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Title</th><th>Status</th><th>Signers</th><th>Updated</th></tr>
            </thead>
            <tbody>
              {shown.map((d) => (
                <tr key={d.id} onClick={() => nav(d.status === 'DRAFT' ? `/documents/${d.id}/edit` : `/documents/${d.id}`)} className="clickable">
                  <td><Link to={d.status === 'DRAFT' ? `/documents/${d.id}/edit` : `/documents/${d.id}`} onClick={(e) => e.stopPropagation()}>{d.title}</Link></td>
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
