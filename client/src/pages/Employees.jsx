import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { StatusBadge } from '../components/Layout.jsx';
import { STATUS_LABEL, FIELD_TYPES, PRINT_FIELD_TYPES } from '../fields.js';

const BIO_TABLE_SLOTS = [
  { code: 'LT', kind: 'LEFT_THUMBPRINT', label: 'Left thumbprint' },
  { code: 'RT', kind: 'RIGHT_THUMBPRINT', label: 'Right thumbprint' },
  { code: 'FP', kind: 'FINGERPRINT', label: 'Fingerprint' },
];

function biometricsLine(bio) {
  if (!bio) return null;
  const parts = PRINT_FIELD_TYPES.filter((k) => bio[k]).map((k) => FIELD_TYPES[k].label);
  return parts.length ? parts.join(', ') : null;
}

const PAGE_SIZES = [25, 50, 100, 200];

/** Format as 12345-1234567-1 while typing. */
const formatCnic = (v) => {
  const d = v.replace(/\D/g, '').slice(0, 13);
  return [d.slice(0, 5), d.slice(5, 12), d.slice(12)].filter(Boolean).join('-');
};

export default function Employees() {
  const { can, flowhcmConfigured } = useAuth();
  const nav = useNavigate();
  const [employees, setEmployees] = useState(null);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('active'); // active | inactive
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(null);     // employee, or {} for new
  const [removing, setRemoving] = useState(null);
  const [uploadingFor, setUploadingFor] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [viewBio, setViewBio] = useState(null); // { employee, code, title }
  const fileRef = useRef(null);
  const target = useRef(null);
  const manage = can('employees.manage');
  const canUpload = manage && can('documents.create');

  const load = useCallback(() => {
    api(`/employees?q=${encodeURIComponent(q)}&status=${encodeURIComponent(statusFilter)}`)
      .then((d) => setEmployees(d.employees))
      .catch((e) => setError(e.message));
  }, [q, statusFilter]);
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  useEffect(() => { setPage(1); }, [q, pageSize, statusFilter]);

  const total = employees?.length ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize) || 1);
  const safePage = Math.min(page, totalPages);
  const start = total === 0 ? 0 : (safePage - 1) * pageSize;
  const end = Math.min(start + pageSize, total);
  const pageRows = employees ? employees.slice(start, end) : [];

  const pickFile = (emp) => {
    target.current = emp;
    fileRef.current.value = '';
    fileRef.current.click();
  };

  const upload = async (file) => {
    const emp = target.current;
    if (!file || !emp) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setError('Please choose a PDF file');
      return;
    }
    setUploadingFor(emp.id);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('employeeId', emp.id);
      fd.append('title', `${file.name.replace(/\.pdf$/i, '')} – ${emp.fullName} (${emp.employeeCode})`);
      const d = await api('/documents', { method: 'POST', body: fd });
      // Next: place the signature fields, then create the signing link.
      nav(`/documents/${d.document.id}/edit`);
    } catch (e) {
      setError(e.message);
      setUploadingFor(null);
    }
  };

  const syncFlowhcm = async () => {
    setSyncing(true);
    setError('');
    setNotice('');
    try {
      const d = await api('/employees/sync-flowhcm', { method: 'POST' });
      setNotice(`FlowHCM sync: ${d.created} added, ${d.updated} updated, ${d.skipped} skipped (${d.fetched} fetched).`);
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="page page-full employees-page">
      <div className="page-head">
        <div>
          <h1>Employees</h1>
          <p className="muted">Employee records and the agreements they have signed.</p>
        </div>
        {manage && (
          <div className="page-head-actions">
            {flowhcmConfigured && (
              <button type="button" className="btn ghost" disabled={syncing} onClick={syncFlowhcm}>
                {syncing ? 'Syncing…' : 'Sync from FlowHCM'}
              </button>
            )}
            <button type="button" className="btn primary" onClick={() => setEditing({})}>+ Add employee</button>
          </div>
        )}
      </div>
      <input ref={fileRef} type="file" accept="application/pdf" hidden onChange={(e) => upload(e.target.files?.[0])} />
      <div className="toolbar">
        <div className="segmented" role="tablist" aria-label="Employee status">
          <button type="button" className={statusFilter === 'active' ? 'active' : ''} onClick={() => setStatusFilter('active')}>Active</button>
          <button type="button" className={statusFilter === 'inactive' ? 'active' : ''} onClick={() => setStatusFilter('inactive')}>Inactive</button>
        </div>
        <input className="input search grow" placeholder="Search code, name, department, designation, CNIC or email" value={q} onChange={(e) => setQ(e.target.value)} />
        {employees && (
          <span className="muted small nowrap">{total.toLocaleString()} {statusFilter} employee{total === 1 ? '' : 's'}</span>
        )}
      </div>
      {error && <div className="alert error">{error}</div>}
      {notice && <div className="alert success">{notice}</div>}
      {employees === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : (
        <div className="employees-table-panel">
          <div className="table-wrap employees-table-wrap">
            <table className="table employees">
              <thead>
                <tr>
                  <th>ID</th><th>Employee code</th><th>Full name</th><th>Department</th><th>Designation</th>
                  {/* <th>Joining date</th> */}
                  <th>Father name</th><th>CNIC no.</th><th>Email</th><th>Status</th><th>Fingerprints</th><th>Signed documents</th>
                  {(manage || canUpload) && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((e) => {
                  const signed = e.documents.filter((d) => d.status === 'COMPLETED');
                  const open = e.documents.filter((d) => d.status !== 'COMPLETED');
                  return (
                    <tr key={e.id}>
                      <td className="muted">{e.number}</td>
                      <td><b>{e.employeeCode}</b></td>
                      <td>
                        {e.fullName}
                        {e.appLockedUntil && <div><span className="badge status-declined" title="Too many wrong access codes were entered for this CNIC in the signer app">App locked</span></div>}
                      </td>
                      <td className="small">{e.departmentName || <span className="muted">—</span>}</td>
                      <td className="small">{e.designationName || <span className="muted">—</span>}</td>
                      {/* <td className="small nowrap">{e.joiningDate || <span className="muted">—</span>}</td> */}
                      <td>{e.fatherName || <span className="muted">—</span>}</td>
                      <td className="nowrap">{e.cnic}</td>
                      <td className="small">{e.email ? <a href={`mailto:${e.email}`}>{e.email}</a> : <span className="muted">—</span>}</td>
                      <td className="small">
                        {e.status === 'inactive'
                          ? <span className="badge status-declined">Inactive</span>
                          : <span className="badge status-completed">Active</span>}
                      </td>
                      <td className="bio-slots-cell">
                        <EmployeeBioSlots employee={e} onView={setViewBio} />
                      </td>
                      <td>
                        {signed.length ? (
                          <ul className="doc-links">
                            {signed.map((d) => (
                              <li key={d.id}>
                                <Link to={`/documents/${d.id}`}>{d.title}</Link>
                                <span className="muted small"> · {new Date(d.completedAt).toLocaleDateString()}</span>
                              </li>
                            ))}
                          </ul>
                        ) : <span className="muted small">None yet</span>}
                        {open.length > 0 && (
                          <details className="small">
                            <summary className="muted">{open.length} not signed yet</summary>
                            <ul className="doc-links">
                              {open.map((d) => (
                                <li key={d.id}><Link to={`/documents/${d.id}`}>{d.title}</Link> <StatusBadge status={d.status} label={STATUS_LABEL[d.status]} /></li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                      {(manage || canUpload) && (
                        <td className="actions">
                          {canUpload && (
                            <button type="button" className="btn small primary" disabled={!!uploadingFor} onClick={() => pickFile(e)}>
                              {uploadingFor === e.id ? 'Uploading…' : 'Upload agreement'}
                            </button>
                          )}
                          {manage && e.appLockedUntil && (
                            <button type="button" className="btn small ghost" onClick={async () => {
                              try { await api(`/employees/${e.id}/app-lock`, { method: 'DELETE' }); load(); } catch (err) { setError(err.message); }
                            }}>Unlock app</button>
                          )}
                          {manage && <button type="button" className="btn small ghost" onClick={() => setEditing(e)}>Edit</button>}
                          {manage && <button type="button" className="btn small ghost danger" onClick={() => setRemoving(e)}>Delete</button>}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {employees.length === 0 && (
              <div className="empty">
                {q
                  ? `No ${statusFilter} employees match.`
                  : statusFilter === 'inactive'
                    ? 'No inactive employees.'
                    : 'No active employees yet.'}
              </div>
            )}
          </div>
          {total > 0 && (
            <div className="pagination">
              <label className="pagination-size">
                Rows
                <select className="input" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                  {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
              <span className="muted small">
                {start + 1}–{end} of {total.toLocaleString()}
              </span>
              <div className="pagination-nav">
                <button type="button" className="btn small ghost" disabled={safePage <= 1} onClick={() => setPage(1)}>First</button>
                <button type="button" className="btn small ghost" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Prev</button>
                <span className="pagination-page">Page {safePage} / {totalPages}</span>
                <button type="button" className="btn small ghost" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Next</button>
                <button type="button" className="btn small ghost" disabled={safePage >= totalPages} onClick={() => setPage(totalPages)}>Last</button>
              </div>
            </div>
          )}
        </div>
      )}
      {editing && <EmployeeForm employee={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {viewBio && (
        <Modal title={`${viewBio.title} — ${viewBio.employee.fullName}`} onClose={() => setViewBio(null)} footer={(
          <button type="button" className="btn primary" onClick={() => setViewBio(null)}>Close</button>
        )}>
          <p className="muted small">{viewBio.employee.employeeCode} · {viewBio.title}</p>
          <div className="bio-preview">
            <AuthedBioImage employeeId={viewBio.employee.id} slot={viewBio.code} alt={viewBio.title} />
          </div>
        </Modal>
      )}
      {removing && (
        <Modal title={`Delete ${removing.fullName}?`} onClose={() => setRemoving(null)} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={async () => {
              try { await api(`/employees/${removing.id}`, { method: 'DELETE' }); } catch (err) { setError(err.message); }
              setRemoving(null); load();
            }}>Delete employee</button>
          </>
        )}>
          <p>The employee record is removed. Their {removing.documents.length ? `${removing.documents.length} agreement(s) stay` : 'agreements, if any, stay'} under Documents, with their signatures and audit trails.</p>
        </Modal>
      )}
    </div>
  );
}

function EmployeeBioSlots({ employee, onView }) {
  const bio = employee.biometrics || {};
  const saved = BIO_TABLE_SLOTS.filter(({ kind }) => bio[kind]);
  if (!saved.length) return <span className="muted small">—</span>;
  return (
    <div className="bio-slots" role="group" aria-label="Saved fingerprints">
      {saved.map(({ code, kind, label }) => (
        <button
          key={code}
          type="button"
          className="bio-slot saved"
          title={`View ${label}`}
          onClick={() => onView({ employee, code, title: label, kind })}
        >
          {code}
        </button>
      ))}
    </div>
  );
}

function AuthedBioImage({ employeeId, slot, alt }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let blobUrl;
    setFailed(false);
    setUrl('');
    api(`/employees/${employeeId}/biometrics/${slot}/image`, { raw: true })
      .then((r) => r.blob())
      .then((b) => { blobUrl = URL.createObjectURL(b); setUrl(blobUrl); })
      .catch(() => setFailed(true));
    return () => { if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [employeeId, slot]);
  if (failed) return <div className="alert error small">Could not load this image.</div>;
  if (!url) return <div className="center-block"><div className="spinner" /></div>;
  return <img src={url} alt={alt} className="bio-preview-img" />;
}

function EmployeeForm({ employee, onClose, onSaved }) {
  const isNew = !employee.id;
  const [v, setV] = useState({
    employeeCode: employee.employeeCode || '',
    fullName: employee.fullName || '',
    fatherName: employee.fatherName || '',
    cnic: employee.cnic || '',
    email: employee.email || '',
    departmentName: employee.departmentName || '',
    designationName: employee.designationName || '',
    joiningDate: employee.joiningDate || '',
    status: employee.status === 'inactive' ? 'inactive' : 'active',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setV((cur) => ({ ...cur, [k]: k === 'cnic' ? formatCnic(e.target.value) : e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (isNew) await api('/employees', { method: 'POST', body: v });
      else await api(`/employees/${employee.id}`, { method: 'PATCH', body: v });
      onSaved();
    } catch (err) {
      setError(err.body?.details?.[0]?.message || err.message);
      setBusy(false);
    }
  };

  return (
    <Modal title={isNew ? 'Add employee' : `Edit ${employee.fullName}`} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label className="field-label">Employee code<input className="input" value={v.employeeCode} onChange={set('employeeCode')} required maxLength={40} autoFocus /></label>
        <label className="field-label">Full name<input className="input" value={v.fullName} onChange={set('fullName')} required maxLength={120} /></label>
        <label className="field-label">Father name<input className="input" value={v.fatherName} onChange={set('fatherName')} maxLength={120} /></label>
        <label className="field-label">CNIC no.<input className="input" value={v.cnic} onChange={set('cnic')} required placeholder="12345-1234567-1" inputMode="numeric" pattern="\d{5}-\d{7}-\d" title="13 digits: 12345-1234567-1" /></label>
        <label className="field-label">Email (optional)<input className="input" type="email" value={v.email} onChange={set('email')} maxLength={254} /></label>
        <label className="field-label">Department<input className="input" value={v.departmentName} onChange={set('departmentName')} maxLength={200} /></label>
        <label className="field-label">Designation<input className="input" value={v.designationName} onChange={set('designationName')} maxLength={200} /></label>
        <label className="field-label">Joining date<input className="input" type="date" value={v.joiningDate || ''} onChange={set('joiningDate')} /></label>
        <label className="field-label">Status
          <select className="input" value={v.status} onChange={set('status')}>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </label>
        <p className="muted small">If given, it's used as the signer's email on this employee's agreements. FlowHCM sync sets status from IsUserActive.</p>
        {!isNew && (
          <p className="muted small">
            Saved fingerprints: {biometricsLine(employee.biometrics) || 'None yet — captured on first agreement signing.'}
          </p>
        )}
        {error && <div className="alert error">{error}</div>}
        <div className="modal-foot flush">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : isNew ? 'Add employee' : 'Save'}</button>
        </div>
      </form>
    </Modal>
  );
}
