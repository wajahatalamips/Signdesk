import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { useNavCount } from '../components/Layout.jsx';
import NewDocumentDialog from '../components/NewDocumentDialog.jsx';

/*
 * The HR dashboard: how many agreements are out, how far each department has got, and who signed
 * what most recently.
 *
 * Every figure is counted by the server through the same visibility rules as the lists it
 * summarises, so nothing is totalled here that the person couldn't open for themselves. Where
 * their role can't see the employee register, the employee figures are missing rather than zero.
 */

const when = (iso) => new Date(iso).toLocaleString(undefined, {
  day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
});

const VIA = { app: 'Signer app', link: 'Signing link' };

export default function HrDashboard() {
  const { user, can, canAny } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [newDoc, setNewDoc] = useState(null);
  const nav = useNavigate();

  useEffect(() => {
    api('/dashboard').then(setData).catch((e) => setError(e.message));
  }, []);

  useNavCount('pending', data ? data.documents.pending : undefined);

  const uploadTyped = async ({ file, typeId, title }) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('typeId', typeId);
    fd.append('title', title);
    const d = await api('/documents', { method: 'POST', body: fd });
    nav(`/documents/${d.document.id}/edit`);
  };

  const firstName = (user?.name || '').trim().split(/\s+/)[0] || 'there';

  if (error) return <div className="page"><div className="alert error">{error}</div></div>;
  if (!data) return <div className="page"><div className="center-block"><div className="spinner" /></div></div>;

  const { documents: d, templates: t, employees: e, departments, recent } = data;

  return (
    <div className="page">
      <section className="welcome-card">
        <div>
          <h2>Welcome back, {firstName}</h2>
          <p className="muted">Manage department templates, assign agreements, and track who has signed.</p>
        </div>
        <div className="welcome-actions">
          {can('templates.create') && <Link className="btn" to="/templates?new=1">+ New Template</Link>}
          {can('documents.create_from_template') && <Link className="btn" to="/templates">Assign Agreement</Link>}
          {can('documents.create') && (
            <button type="button" className="btn primary" onClick={() => setNewDoc({ file: null })}>+ Request Signatures</button>
          )}
        </div>
      </section>
      {newDoc && <NewDocumentDialog heading="Request signatures" action="Upload and continue" initialFile={newDoc.file}
        onUpload={uploadTyped} onClose={() => setNewDoc(null)} />}

      <div className="kpi-grid">
        {e && (
          <Kpi label="Total Employees" value={e.total} icon="👥"
            note={e.departments > 0
              ? `Across ${e.departments} department${e.departments === 1 ? '' : 's'}`
              : 'No departments recorded yet'} />
        )}
        <Kpi label="Total Templates" value={t.total} icon="📄"
          note={t.departments.length ? t.departments.join(', ') : 'No departments set on any template'} />
        <Kpi label="Agreements Signed" value={d.signed} icon="🛡" tone="good"
          badge={d.percentSigned == null ? null : `${d.percentSigned}%`}
          note="Sealed, with a certificate of completion" />
        <Kpi label="Pending / Unsigned" value={d.pending} icon="⏳" tone="warn"
          note="Sent, waiting to be signed" />
      </div>

      <div className="panel-grid">
        <section className="panel">
          <header className="panel-head">
            <div>
              <h3>Department Completion</h3>
              <p className="muted small">How many of each department&apos;s agreements have been signed.</p>
            </div>
          </header>
          {departments.length === 0 ? (
            <p className="empty soft">
              Nothing to break down yet. A department appears here once an agreement has been assigned to an
              employee whose record has one.
            </p>
          ) : (
            <div className="dept-bars">
              {departments.map((x) => {
                const pct = x.total ? Math.round((x.signed / x.total) * 100) : 0;
                return (
                  <div key={x.name} className="dept-bar">
                    <div className="dept-bar-head">
                      <b>{x.name}</b>
                      <span className="muted small">{x.signed}/{x.total} signed ({pct}%)</span>
                    </div>
                    <div className="meter" role="img" aria-label={`${pct} per cent signed`}>
                      <span style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="panel">
          <header className="panel-head">
            <div>
              <h3>Recent Signing Activity</h3>
              <p className="muted small">The latest agreements signed and still waiting.</p>
            </div>
            <Link className="small" to="/requests">View all →</Link>
          </header>
          {recent.length === 0 ? (
            <p className="empty soft">
              No agreements have been sent yet.
              {canAny('documents.create', 'documents.create_from_template') && ' Assign one from a template to get started.'}
            </p>
          ) : (
            <ul className="activity">
              {recent.map((r, i) => (
                <li key={`${r.id}-${i}`}>
                  <div className="activity-main">
                    <p className="activity-line">
                      <b>{r.signer}</b> — <Link to={`/documents/${r.id}`}>{r.title}</Link>
                    </p>
                    <p className="muted small">
                      {r.signed ? 'Signed' : 'Assigned'} {when(r.at)} · {VIA[r.via]}
                    </p>
                  </div>
                  <span className={`pill ${r.signed ? 'signed' : 'pending'}`}>
                    {r.sealed ? 'Sealed' : r.signed ? 'Signed' : r.status === 'DECLINED' ? 'Declined' : r.status === 'VOIDED' ? 'Voided' : 'Pending'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function Kpi({ label, value, note, icon, badge, tone }) {
  return (
    <div className="kpi">
      <div className="kpi-head">
        <span className="kpi-label">{label}</span>
        <span className={`kpi-icon ${tone || ''}`} aria-hidden="true">{icon}</span>
      </div>
      <div className="kpi-value-row">
        <span className={`kpi-value ${tone || ''}`}>{value}</span>
        {badge && <span className="kpi-badge">{badge}</span>}
      </div>
      <p className="muted small">{note}</p>
    </div>
  );
}
