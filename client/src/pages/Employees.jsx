import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { StatusBadge, useNavCount } from '../components/Layout.jsx';
import { STATUS_LABEL, FIELD_TYPES, PRINT_FIELD_TYPES } from '../fields.js';

const BIO_TABLE_SLOTS = [
  { code: 'LT', kind: 'LEFT_THUMBPRINT', label: 'Left thumbprint' },
  { code: 'RT', kind: 'RIGHT_THUMBPRINT', label: 'Right thumbprint' },
  { code: 'FP', kind: 'FINGERPRINT', label: 'Fingerprint' },
];

/** Agreement coverage across the employees on screen: headline counts, then a bar per department. */
function CoveragePanel({ summary, onPick }) {
  const { people, withDocs, fully, signed, open, departments } = summary;
  return (
    <details className="coverage-panel" open>
      <summary>
        Agreement coverage
        <span className="muted small"> · {fully} of {withDocs} employees fully signed, {open} agreement{open === 1 ? '' : 's'} outstanding</span>
      </summary>
      <div className="coverage-body">
        <div className="coverage-stats">
          <button type="button" className="coverage-stat" onClick={() => onPick('all')}>
            <span className="coverage-stat-value">{people.toLocaleString()}</span>
            <span className="coverage-stat-label">Employees listed</span>
          </button>
          <button type="button" className="coverage-stat" onClick={() => onPick('fully')}>
            <span className="coverage-stat-value ok">{fully.toLocaleString()}</span>
            <span className="coverage-stat-label">Fully signed</span>
          </button>
          <button type="button" className="coverage-stat" onClick={() => onPick('partial')}>
            <span className="coverage-stat-value warn">{(withDocs - fully).toLocaleString()}</span>
            <span className="coverage-stat-label">Still owe something</span>
          </button>
          <button type="button" className="coverage-stat" onClick={() => onPick('all')}>
            <span className="coverage-stat-value">{signed.toLocaleString()}<span className="muted"> / {(signed + open).toLocaleString()}</span></span>
            <span className="coverage-stat-label">Agreements signed</span>
          </button>
        </div>
        <div className="coverage-depts">
          {departments.map((d) => (
            <div key={d.dept} className="coverage-dept">
              <div className="coverage-dept-head">
                <span className="coverage-dept-name" title={d.dept}>{d.dept}</span>
                <span className="muted small nowrap">{d.signed}/{d.total} · {d.pct}%</span>
              </div>
              <div className="agreement-progress-track">
                <div className={`agreement-progress-bar${d.pct === 100 ? ' done' : ''}`} style={{ width: `${d.pct}%` }} />
              </div>
            </div>
          ))}
        </div>
        <p className="muted small tight">
          Counts cover the {people.toLocaleString()} employee{people === 1 ? '' : 's'} currently listed, so they follow the search box and the Active/Inactive tab.
          Employees with no agreements at all are left out of the department bars.
        </p>
      </div>
    </details>
  );
}

function biometricsLine(bio) {
  if (!bio) return null;
  const parts = PRINT_FIELD_TYPES.filter((k) => bio[k]).map((k) => FIELD_TYPES[k].label);
  return parts.length ? parts.join(', ') : null;
}

const PAGE_SIZES = [25, 50, 100, 200];

// How much of an employee's assigned paperwork is done.
const COVERAGE_FILTERS = [
  ['all', 'Any progress'],
  ['fully', 'Fully signed'],
  ['partial', 'Partly signed'],
  ['none', 'Nothing signed'],
];

/** { signed, open, total, pct } for one employee's agreements. */
export function agreementProgress(employee) {
  const docs = employee.documents || [];
  const signed = docs.filter((d) => d.status === 'COMPLETED').length;
  return { signed, open: docs.length - signed, total: docs.length, pct: docs.length ? Math.round((signed / docs.length) * 100) : 0 };
}

/**
 * Agreement coverage across a list of employees, and the same split per department.
 * Worked out from the employees already loaded, so it describes the list on screen
 * (the current search and active/inactive tab), not the whole organisation.
 */
export function coverageSummary(employees) {
  let withDocs = 0; let fully = 0; let signed = 0; let open = 0;
  const byDept = new Map();
  for (const e of employees) {
    const p = agreementProgress(e);
    signed += p.signed;
    open += p.open;
    if (p.total === 0) continue;
    withDocs += 1;
    if (p.open === 0) fully += 1;
    const dept = e.departmentName || 'No department';
    const d = byDept.get(dept) || { dept, signed: 0, total: 0, people: 0 };
    d.signed += p.signed; d.total += p.total; d.people += 1;
    byDept.set(dept, d);
  }
  const departments = [...byDept.values()]
    .map((d) => ({ ...d, pct: d.total ? Math.round((d.signed / d.total) * 100) : 0 }))
    .sort((a, b) => a.pct - b.pct || b.total - a.total || a.dept.localeCompare(b.dept));
  return { people: employees.length, withDocs, fully, signed, open, departments };
}

const matchesCoverage = (filter, p) => {
  if (filter === 'all') return true;
  if (filter === 'fully') return p.total > 0 && p.open === 0;
  if (filter === 'partial') return p.signed > 0 && p.open > 0;
  return p.signed === 0 && p.open > 0;   // 'none' — assigned but nothing signed
};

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
  const [coverage, setCoverage] = useState('all');            // agreement progress filter
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(null);     // employee, or {} for new
  const [removing, setRemoving] = useState(null);
  const [uploadingFor, setUploadingFor] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [viewBio, setViewBio] = useState(null); // { employee, code, title }
  const [showing, setShowing] = useState(null);   // the employee record panel
  const [cert, setCert] = useState(null);         // { employee, doc }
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

  useEffect(() => { setPage(1); }, [q, pageSize, statusFilter, coverage]);

  // Coverage is worked out from the documents already in the response, so it filters here.
  const shown = employees ? employees.filter((e) => matchesCoverage(coverage, agreementProgress(e))) : null;
  const summary = employees ? coverageSummary(employees) : null;
  useNavCount('employees', employees ? employees.length : undefined);
  const total = shown?.length ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize) || 1);
  const safePage = Math.min(page, totalPages);
  const start = total === 0 ? 0 : (safePage - 1) * pageSize;
  const end = Math.min(start + pageSize, total);
  const pageRows = shown ? shown.slice(start, end) : [];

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
      <div className="page-head actions-only">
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
      {summary && summary.withDocs > 0 && <CoveragePanel summary={summary} onPick={setCoverage} />}
      <div className="toolbar">
        <div className="segmented" role="tablist" aria-label="Employee status">
          <button type="button" className={statusFilter === 'active' ? 'active' : ''} onClick={() => setStatusFilter('active')}>Active</button>
          <button type="button" className={statusFilter === 'inactive' ? 'active' : ''} onClick={() => setStatusFilter('inactive')}>Inactive</button>
        </div>
        <input className="input search grow" placeholder="Search code, name, department, designation, CNIC or email" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="field-label inline-label">Agreements
          <select className="input" value={coverage} onChange={(e) => setCoverage(e.target.value)} aria-label="Filter by agreement progress">
            {COVERAGE_FILTERS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        {employees && (
          <span className="muted small nowrap">
            {total.toLocaleString()} {statusFilter} employee{total === 1 ? '' : 's'}
            {coverage !== 'all' && employees.length !== total && <> of {employees.length.toLocaleString()}</>}
          </span>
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
                  <th>Employee</th>
                  <th>Department &amp; Role</th>
                  <th className="col-mode">Mode</th>
                  <th>Signed</th>
                  <th>Pending</th>
                  <th className="col-progress">Progress</th>
                  <th className="col-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((e) => {
                  const signed = e.documents.filter((d) => d.status === 'COMPLETED');
                  const open = e.documents.filter((d) => d.status !== 'COMPLETED');
                  const progress = agreementProgress(e);
                  return (
                    <tr key={e.id} className="emp-row" onClick={() => setShowing(e)}>
                      <td className="emp-cell">
                        <div className="emp-identity">
                          <EmployeeAvatar employee={e} onView={setViewBio} />
                          <div className="emp-identity-text">
                            <span className="emp-name" title={e.fullName}>{e.fullName}</span>
                            <div className="emp-sub">
                              <span className="mono emp-code">{e.employeeCode}</span>
                              {e.email && <span className="mono muted emp-email" title={e.email}>• {e.email}</span>}
                              <EmployeeBioSlots employee={e} onView={setViewBio} blankWhenEmpty />
                              {e.status === 'inactive' && <span className="badge status-declined">Inactive</span>}
                              {e.appLockedUntil && <span className="badge status-declined" title="Too many wrong access codes were entered for this CNIC in the signer app">App locked</span>}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        {e.departmentName
                          ? <span className="dept-chip">{e.departmentName}</span>
                          : <span className="muted small">No department</span>}
                        {e.designationName && <p className="emp-role">{e.designationName}</p>}
                      </td>
                      <td className="small col-mode">
                        {e.workMode || <span className="muted">Not recorded</span>}
                      </td>
                      <td>
                        <span className={`pill signed${progress.signed ? '' : ' none'}`}>{progress.signed} Signed</span>
                      </td>
                      <td>
                        <span className={`pill ${progress.open ? 'pending' : 'none'}`}>{progress.open} Pending</span>
                      </td>
                      <td className="col-progress">
                        {progress.total > 0 ? (
                          <div className="agreement-progress" title={`${progress.signed} of ${progress.total} signed`}>
                            <div className="agreement-progress-track">
                              <div className={`agreement-progress-bar${progress.open === 0 ? ' done' : ''}`} style={{ width: `${progress.pct}%` }} />
                            </div>
                            <span className="muted small nowrap">{progress.pct}%</span>
                          </div>
                        ) : <span className="muted small" title="No agreements assigned yet">—</span>}
                      </td>
                      <td className="actions" onClick={(ev) => ev.stopPropagation()}>
                        <button type="button" className="btn small view-details" onClick={() => setShowing(e)}>View Details</button>
                        {canUpload && (
                          <button type="button" className="btn small ghost" disabled={!!uploadingFor} onClick={() => pickFile(e)}>
                            {uploadingFor === e.id ? 'Uploading…' : 'Assign'}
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
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {total === 0 && (
              <div className="empty">
                {coverage !== 'all' && employees.length > 0
                  ? `No ${statusFilter} employees match that agreement progress.`
                  : q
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
      {showing && (
        <EmployeeRecord
          employee={showing}
          canUpload={canUpload}
          busy={uploadingFor === showing.id}
          onAssign={() => pickFile(showing)}
          onCertificate={(doc) => setCert({ employee: showing, doc })}
          onEdit={manage ? () => { setEditing(showing); setShowing(null); } : null}
          onClose={() => setShowing(null)}
        />
      )}
      {cert && <CertificateModal employee={cert.employee} doc={cert.doc} onClose={() => setCert(null)} />}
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

function EmployeeBioSlots({ employee, onView, blankWhenEmpty = false }) {
  const bio = employee.biometrics || {};
  const saved = BIO_TABLE_SLOTS.filter(({ kind }) => bio[kind]);
  if (!saved.length) return blankWhenEmpty ? null : <span className="muted small">—</span>;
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

function AuthedBioImage({ employeeId, slot, alt, thumb = false }) {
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
  if (thumb) return url ? <img src={url} alt={alt} /> : <span className="emp-avatar-loading" aria-hidden="true" />;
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
    monthlySalary: employee.monthlySalary == null ? '' : String(employee.monthlySalary),
    workMode: employee.workMode || '',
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
        <label className="field-label">Monthly salary (optional)
          <input className="input" value={v.monthlySalary} onChange={set('monthlySalary')} inputMode="decimal" placeholder="e.g. 185000" />
        </label>
        <label className="field-label">Work mode (optional)
          <input className="input" list="work-modes" value={v.workMode} onChange={set('workMode')} maxLength={60} placeholder="e.g. On-site" />
          <datalist id="work-modes"><option value="On-site" /><option value="Remote" /><option value="Hybrid" /></datalist>
        </label>
        <label className="field-label">Status
          <select className="input" value={v.status} onChange={set('status')}>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </label>
        <p className="muted small">If given, it's used as the signer's email on this employee's agreements. FlowHCM sync sets status from IsUserActive, and leaves salary and work mode alone.</p>
        <p className="muted small">Salary is only printed where a template asks for {'{{salary_pkr}}'}. Anyone who can edit a template can put it on a page, so leave it empty unless your agreements need it.</p>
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

/*
 * The employee's photo, where one was captured at a signing and saved to their record. Shown in
 * front of their name so a face and a print can be recognised from the list, rather than having
 * to open each record to find out whether anything is on file.
 */
function EmployeeAvatar({ employee, onView }) {
  const has = !!(employee.biometrics || {}).PROFILE_PHOTO;
  const initials = employee.fullName.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  if (!has) return <span className="emp-avatar fallback" aria-hidden="true">{initials}</span>;
  return (
    <button
      type="button"
      className="emp-avatar"
      title={`View ${employee.fullName}'s photo`}
      onClick={() => onView({ employee, code: 'PP', title: 'Profile photo', kind: 'PROFILE_PHOTO' })}
    >
      <AuthedBioImage employeeId={employee.id} slot="PP" alt={`${employee.fullName}'s photo`} thumb />
    </button>
  );
}

/** 35202-4819203-7 → 35202-****-7. Shown where the full number isn't needed to do the job. */
const maskCnic = (cnic) => {
  if (!cnic) return null;
  const parts = String(cnic).split('-');
  return parts.length === 3 ? `${parts[0]}-****-${parts[2]}` : cnic;
};

const PROOF_LABELS = [
  ['photo', 'Photo'],
  ['print', 'Thumbprint'],
  ['signature', 'E-Sign'],
];

/*
 * One employee's record: who they are, and every agreement of theirs — the ones still waiting
 * first, because those are the ones somebody has to do something about.
 */
function EmployeeRecord({ employee: e, canUpload, busy, onAssign, onCertificate, onEdit, onClose }) {
  const signed = e.documents.filter((d) => d.status === 'COMPLETED');
  const open = e.documents.filter((d) => d.status !== 'COMPLETED');
  // Mount closed for one frame so the panel slides in rather than appearing in place.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true));
    // A certificate opened from inside the drawer sits on top: let it take Escape first.
    const onKey = (ev) => {
      if (ev.key !== 'Escape' || document.querySelector('.modal-backdrop')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(id); window.removeEventListener('keydown', onKey); };
  }, [onClose]);

  return (
    <div
      className={`drawer-backdrop${shown ? ' shown' : ''}`}
      onMouseDown={(ev) => ev.target === ev.currentTarget && onClose()}
    >
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={`Employee record: ${e.fullName}`}>
      <header className="record-head">
        <div>
          {e.departmentName
            ? <span className="dept-chip">{e.departmentName}</span>
            : <span className="dept-chip muted-chip">No department</span>}
          <h3>{e.fullName}</h3>
          <p className="muted small mono">
            {e.employeeCode}{e.cnic && <> · {maskCnic(e.cnic)}</>}
          </p>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">×</button>
      </header>

      <div className="drawer-body">

      <dl className="record-grid">
        <div><dt>Email</dt><dd>{e.email ? <a href={`mailto:${e.email}`}>{e.email}</a> : <span className="muted">Not recorded</span>}</dd></div>
        <div><dt>Role</dt><dd>{e.designationName || <span className="muted">Not recorded</span>}</dd></div>
        <div><dt>Work mode</dt><dd>{e.workMode || <span className="muted">Not recorded</span>}</dd></div>
        <div><dt>Joined</dt><dd>{e.joiningDate || <span className="muted">Not recorded</span>}</dd></div>
        <div><dt>Father&apos;s name</dt><dd>{e.fatherName || <span className="muted">Not recorded</span>}</dd></div>
        <div><dt>Monthly salary</dt><dd>{e.monthlySalary == null ? <span className="muted">Not recorded</span> : e.monthlySalary.toLocaleString()}</dd></div>
      </dl>

      {canUpload && (
        <button type="button" className="btn block assign-cta" disabled={busy} onClick={onAssign}>
          {busy ? 'Uploading…' : '+ Assign an agreement to this employee'}
        </button>
      )}

      {open.length > 0 && (
        <section className="record-section">
          <h4 className="pending-head">Not signed / pending agreements</h4>
          <ul className="record-docs">
            {open.map((d) => (
              <li key={d.id} className="record-doc pending">
                <div>
                  <b>{d.title}</b>
                  <p className="muted small">
                    <StatusBadge status={d.status} label={STATUS_LABEL[d.status]} />
                    {d.createdAt && <> · assigned {new Date(d.createdAt).toLocaleDateString()}</>}
                  </p>
                </div>
                <Link className="btn small primary" to={`/documents/${d.id}`} onClick={onClose}>Open</Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {signed.length > 0 && (
        <section className="record-section">
          <h4 className="signed-head">Signed agreements</h4>
          <ul className="record-docs">
            {signed.map((d) => (
              <li key={d.id} className="record-doc signed">
                <div>
                  <b>{d.title}</b>
                  <p className="muted small">{d.completedAt && new Date(d.completedAt).toLocaleString()}</p>
                  <p className="proof-line">
                    {/* Only what was actually captured on this agreement. A proof nobody collected
                        is shown struck through rather than quietly left out. */}
                    {PROOF_LABELS.map(([key, label]) => (
                      <span key={key} className={(d.proofs || {})[key] ? 'proof-yes' : 'proof-no'}>
                        {label} {(d.proofs || {})[key] ? '✓' : '—'}
                      </span>
                    ))}
                  </p>
                </div>
                <button type="button" className="btn small" onClick={() => onCertificate(d)}>View certificate</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {e.documents.length === 0 && <p className="muted small">No agreements have been assigned to this employee yet.</p>}
      </div>

      <footer className="drawer-foot">
        {onEdit && <button type="button" className="btn ghost" onClick={onEdit}>Edit employee</button>}
        <div className="spacer" />
        <button type="button" className="btn primary" onClick={onClose}>Close</button>
      </footer>
      </aside>
    </div>
  );
}

const PROOF_CARDS = [
  { types: ['PROFILE_PHOTO'], label: 'Photo at signing' },
  { types: ['THUMBPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'FINGERPRINT'], label: 'Thumbprint' },
  { types: ['SIGNATURE', 'INITIALS'], label: 'E-Signature' },
];

/*
 * The certificate of completion for one signed agreement.
 *
 * Everything on it is read back from the document: the images that were actually captured, when
 * each was filled in, and the SHA-256 of the sealed PDF. Nothing is scored or rated — a captured
 * thumbprint is evidence that a thumbprint was captured, and this says no more than that.
 */
function CertificateModal({ employee, doc, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api(`/documents/${doc.id}`).then(setData).catch((e) => setError(e.message));
  }, [doc.id]);

  const pdfUrl = `/api/documents/${doc.id}/file?version=final`;
  const d = data?.document;
  const fields = data?.fields || [];
  const found = (types) => fields.find((f) => types.includes(f.type) && (f.hasImage || f.value));

  return (
    <Modal title="Certificate of Completion" onClose={onClose} wide footer={(
      <>
        <a className="btn" href={pdfUrl} target="_blank" rel="noopener noreferrer">Preview document ↗</a>
        <div className="spacer" />
        <button type="button" className="btn primary" onClick={onClose}>Close</button>
      </>
    )}>
      {error && <div className="alert error">{error}</div>}
      {!data && !error ? <div className="center-block"><div className="spinner" /></div> : data && (
        <div className="cert">
          <div className="cert-head">
            <div>
              <span className={`badge ${d.finalSha256 ? 'status-completed' : 'status-sent'}`}>
                {d.finalSha256 ? 'Sealed and verifiable' : 'Not sealed yet'}
              </span>
              <h3>{d.title}</h3>
            </div>
            <dl className="cert-meta">
              <div><dt>Document ID</dt><dd className="mono">{d.id.slice(0, 8)}</dd></div>
              {d.completedAt && <div><dt>Completed</dt><dd>{new Date(d.completedAt).toLocaleString()}</dd></div>}
            </dl>
          </div>

          <dl className="record-grid">
            <div><dt>Employee</dt><dd>{employee.fullName}</dd></div>
            <div><dt>CNIC</dt><dd className="mono">{maskCnic(employee.cnic) || '—'}</dd></div>
            <div><dt>Department</dt><dd>{employee.departmentName || '—'}</dd></div>
          </dl>

          <div className="cert-proofs">
            {PROOF_CARDS.map(({ types, label }) => {
              const f = found(types);
              return (
                <div key={label} className={`cert-proof ${f ? '' : 'missing'}`}>
                  <span className="cert-proof-label">{label}</span>
                  <div className="cert-proof-body">
                    {f?.hasImage
                      ? <img src={`/api/documents/${doc.id}/fields/${f.id}/image`} alt={label} />
                      : f?.value
                        ? <span className="cert-proof-typed">{f.value}</span>
                        : <span className="muted small">Not collected</span>}
                  </div>
                  <p className="muted small">
                    {f?.filledAt ? `Captured ${new Date(f.filledAt).toLocaleString()}` : 'This agreement did not ask for it'}
                  </p>
                </div>
              );
            })}
          </div>

          {d.finalSha256 && (
            <div className="cert-hash">
              <span>SHA-256 of the sealed PDF</span>
              <code>{d.finalSha256}</code>
            </div>
          )}
          <p className="muted small">
            The sealed PDF carries its own certificate page and a digital signature. Any change to the file
            after sealing breaks that signature, and the hash above no longer matches.
          </p>
        </div>
      )}
    </Modal>
  );
}
