import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, fetchArrayBuffer } from '../api.js';
import PdfViewer from '../components/PdfViewer.jsx';
import SignerInput, { emptySigner, signerPayload } from '../components/SignerInput.jsx';
import { FIELD_TYPES, hexToRgba } from '../fields.js';
import { useAuth } from '../auth.jsx';

/** Fill in the people for each role; creates a new, independent document from the template. */
export default function TemplateUse() {
  const { can } = useAuth();
  const { id } = useParams();
  const nav = useNavigate();
  const [tpl, setTpl] = useState(null);
  const [title, setTitle] = useState('');
  const [signers, setSigners] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api(`/templates/${id}`).then((d) => {
      setTpl(d);
      setTitle(d.template.title);
      setSigners(Object.fromEntries(d.roles.map((r) => [r.id, emptySigner()])));
    }).catch((e) => setError(e.message));
  }, [id]);

  const load = useCallback(() => fetchArrayBuffer(`/templates/${id}/file`), [id]);

  if (!tpl) return <div className="page">{error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>}</div>;

  const roleById = Object.fromEntries(tpl.roles.map((r) => [r.id, r]));
  const emptyRoles = tpl.roles.filter((r) => !tpl.fields.some((f) => f.roleId === r.id));
  const missing = tpl.roles.filter((r) => !signers[r.id]?.name.trim());

  const create = async (send) => {
    setBusy(true);
    setError('');
    try {
      const d = await api(`/templates/${id}/use`, { method: 'POST', body: {
        title: title.trim() || tpl.template.title,
        send,
        signers: tpl.roles.map((r) => signerPayload(r.id, signers[r.id])),
      } });
      nav(send ? `/documents/${d.document.id}` : `/documents/${d.document.id}/edit`);
    } catch (e) {
      setError(e.body?.details?.[0] ? `${e.message}: ${e.body.details[0].path} ${e.body.details[0].message}` : e.message);
      setBusy(false);
    }
  };

  return (
    <div className="editor wide-side">
      <aside className="editor-side">
        <Link to="/templates" className="small">← Documents</Link>
        <h2 className="detail-title">Use “{tpl.template.title}”</h2>
        <p className="muted small">
          This creates a new signing request with its own copy of the PDF and fields. The document itself is not changed.
          {!tpl.template.isOwner && tpl.template.ownerName && <> Shared by {tpl.template.ownerName}.</>}
        </p>
        {tpl.template.description && <p className="small">{tpl.template.description}</p>}

        <label className="field-label">Document title
          <input className="input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </label>

        {tpl.roles.map((r, i) => (
          <section key={r.id} className="role-card" style={{ '--rc': r.color }}>
            <h4><span className="dot" />{tpl.template.signingOrder && `${i + 1}. `}{r.name}
              <span className="muted small"> · {tpl.fields.filter((f) => f.roleId === r.id).length} field(s)</span></h4>
            <SignerInput value={signers[r.id]} onChange={(v) => setSigners((s) => ({ ...s, [r.id]: v }))} />
          </section>
        ))}
        {tpl.template.signingOrder && <p className="muted small">People sign in the order shown.</p>}

        <div className="side-actions">
          {error && <div className="alert error">{error}</div>}
          {emptyRoles.length > 0 && (
            <div className="alert">{emptyRoles.map((r) => r.name).join(', ')} has no fields in this document, so links can't be created yet.
              {tpl.template.access.can.edit ? <> <Link to={`/templates/${id}/edit`}>Edit the template</Link>.</> : ' Ask the owner to fix it.'}
            </div>
          )}
          {can('documents.send') && (
            <button type="button" className="btn primary block" onClick={() => create(true)} disabled={busy || missing.length > 0 || emptyRoles.length > 0}>
              {busy ? 'Creating…' : 'Create signing links →'}
            </button>
          )}
          <button type="button" className="btn block" onClick={() => create(false)} disabled={busy || missing.length > 0}>
            {can('documents.edit') ? 'Create as draft (adjust fields first)' : 'Create as draft'}
          </button>
          {missing.length > 0 && <ul className="problems small"><li>Enter a name for {missing.map((r) => r.name).join(', ')}.</li></ul>}
        </div>
      </aside>

      <section className="editor-canvas">
        <PdfViewer
          load={load}
          renderOverlay={(page) => tpl.fields.filter((f) => f.page === page).map((f) => {
            const role = roleById[f.roleId];
            const color = role?.color || '#64748b';
            const who = signers[f.roleId]?.name.trim() || role?.name;
            return (
              <div key={f.id} className="placed-field preview" title={`${FIELD_TYPES[f.type].label} — ${role?.name}`}
                style={{
                  left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.width * 100}%`, height: `${f.height * 100}%`,
                  borderColor: color, background: hexToRgba(color, 0.12), color,
                }}>
                <span className="placed-label">{f.type === 'CHECKBOX' ? '☐' : `${FIELD_TYPES[f.type].label} · ${who}`}</span>
              </div>
            );
          })}
        />
      </section>
    </div>
  );
}
