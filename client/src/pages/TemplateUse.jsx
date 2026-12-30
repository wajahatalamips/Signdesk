import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, fetchArrayBuffer } from '../api.js';
import PdfViewer from '../components/PdfViewer.jsx';
import SignerInput, { emptySigner, signerPayload } from '../components/SignerInput.jsx';
import { FIELD_TYPES, hexToRgba, isEmployeeField } from '../fields.js';
import { useAuth } from '../auth.jsx';

const GREEN = '#16a34a';
const RED = '#dc2626';

/** Fill in the people for each role; creates a new, independent document from the template. */
export default function TemplateUse() {
  const { can } = useAuth();
  const { id } = useParams();
  const nav = useNavigate();
  const [tpl, setTpl] = useState(null);
  const [title, setTitle] = useState('');
  const [signers, setSigners] = useState({});
  const [empValuesByRole, setEmpValuesByRole] = useState({});   // { [roleId]: { EMPLOYEE_CODE: ..., ... } }
  const [manualValues, setManualValues] = useState({});          // { [fieldId]: string }
  const [editingFieldId, setEditingFieldId] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRefs = useRef({});

  useEffect(() => {
    api(`/templates/${id}`).then((d) => {
      setTpl(d);
      setTitle(d.template.title);
      setSigners(Object.fromEntries(d.roles.map((r) => [r.id, emptySigner()])));
    }).catch((e) => setError(e.message));
  }, [id]);

  // Fetch employee detail values whenever an employee is selected for a role.
  const handleSignerChange = (roleId, v) => {
    const prevEmpId = signers[roleId]?.employeeId || null;
    const nextEmpId = v?.employeeId || null;
    setSigners((s) => ({ ...s, [roleId]: v }));
    if (prevEmpId !== nextEmpId) {
      // Clear manual overrides for fields belonging to this role when switching employee.
      if (tpl) {
        const roleFieldIds = new Set(tpl.fields.filter((f) => f.roleId === roleId).map((f) => f.id));
        setManualValues((cur) => Object.fromEntries(Object.entries(cur).filter(([fid]) => !roleFieldIds.has(fid))));
      }
      if (!nextEmpId) {
        setEmpValuesByRole((cur) => { const n = { ...cur }; delete n[roleId]; return n; });
      } else {
        api(`/employee-lookup/${nextEmpId}/values`)
          .then((d) => setEmpValuesByRole((cur) => ({ ...cur, [roleId]: d.values || {} })))
          .catch(() => setEmpValuesByRole((cur) => ({ ...cur, [roleId]: {} })));
      }
    }
  };

  const load = useCallback(() => fetchArrayBuffer(`/templates/${id}/file`), [id]);

  if (!tpl) return <div className="page">{error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>}</div>;

  const roleById = Object.fromEntries(tpl.roles.map((r) => [r.id, r]));
  const emptyRoles = tpl.roles.filter((r) => !tpl.fields.some((f) => f.roleId === r.id));
  const missing = tpl.roles.filter((r) => !signers[r.id]?.name.trim());

  // Employee detail fields belonging to a role with a selected employee that have no data yet.
  const missingEmpFields = tpl.fields
    .filter((f) => {
      if (!isEmployeeField(f.type)) return false;
      if (!signers[f.roleId]?.employeeId) return false;
      if (!(f.roleId in empValuesByRole)) return false;
      const autoVal = empValuesByRole[f.roleId]?.[f.type];
      const manualVal = (manualValues[f.id] ?? '').trim();
      return !autoVal && !manualVal;
    })
    .sort((a, b) => (a.page - b.page) || (a.y - b.y) || (a.x - b.x));

  const focusField = (fieldId) => {
    setEditingFieldId(fieldId);
    const el = document.getElementById(`tpl-field-${fieldId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => inputRefs.current[fieldId]?.focus(), 150);
  };

  const create = async (send) => {
    setError('');
    if (send && missingEmpFields.length > 0) {
      const first = missingEmpFields[0];
      setError(`Missing employee detail: ${FIELD_TYPES[first.type].label} (page ${first.page}). Fill in the red field(s) on the document first.`);
      focusField(first.id);
      return;
    }
    setBusy(true);
    try {
      const cleanManual = Object.fromEntries(
        Object.entries(manualValues).map(([k, v]) => [k, String(v ?? '').trim()]).filter(([, v]) => v),
      );
      const d = await api(`/templates/${id}/use`, { method: 'POST', body: {
        title: title.trim() || tpl.template.title,
        send,
        signers: tpl.roles.map((r) => signerPayload(r.id, signers[r.id])),
        ...(Object.keys(cleanManual).length ? { fieldValues: cleanManual } : {}),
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
        <Link to="/templates" className="small">← Department Templates</Link>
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
            <SignerInput value={signers[r.id]} onChange={(v) => handleSignerChange(r.id, v)} />
          </section>
        ))}
        {tpl.template.signingOrder && <p className="muted small">People sign in the order shown.</p>}

        {missingEmpFields.length > 0 && (
          <div className="alert error small">
            <b>{missingEmpFields.length} employee detail{missingEmpFields.length === 1 ? '' : 's'} missing:</b>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {missingEmpFields.map((f) => (
                <li key={f.id}>
                  <button type="button" className="link-btn" style={{ color: 'inherit', textDecoration: 'underline', background: 'none', border: 0, padding: 0, cursor: 'pointer', font: 'inherit' }} onClick={() => focusField(f.id)}>
                    {FIELD_TYPES[f.type].label} (page {f.page})
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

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
            const isEmp = isEmployeeField(f.type);
            const hasSelectedEmp = !!signers[f.roleId]?.employeeId && (f.roleId in empValuesByRole);
            const autoVal = hasSelectedEmp ? (empValuesByRole[f.roleId]?.[f.type] || '') : '';
            const manualVal = (manualValues[f.id] ?? '').trim();
            const effectiveVal = autoVal || manualVal;
            const isEmpMissing = isEmp && hasSelectedEmp && !effectiveVal;
            const isEmpFilled = isEmp && hasSelectedEmp && !!effectiveVal;
            const canManualEdit = isEmp && hasSelectedEmp && !autoVal;
            const isEditing = editingFieldId === f.id && canManualEdit;

            const color = isEmpMissing ? RED : isEmpFilled ? GREEN : (role?.color || '#64748b');
            const who = signers[f.roleId]?.name.trim() || role?.name;

            return (
              <div
                key={f.id}
                id={`tpl-field-${f.id}`}
                className={`placed-field preview${canManualEdit ? ' interactive' : ''}`}
                title={isEmpMissing ? `Missing ${FIELD_TYPES[f.type].label} — click to enter manually` : isEmpFilled ? `${FIELD_TYPES[f.type].label}: ${effectiveVal}` : `${FIELD_TYPES[f.type].label} — ${role?.name}`}
                onClick={canManualEdit ? () => focusField(f.id) : undefined}
                style={{
                  left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.width * 100}%`, height: `${f.height * 100}%`,
                  borderColor: color,
                  borderWidth: isEmpMissing ? 2 : undefined,
                  background: hexToRgba(color, isEmpMissing ? 0.18 : 0.12),
                  color,
                  cursor: canManualEdit ? 'text' : undefined,
                  pointerEvents: canManualEdit ? 'auto' : undefined,
                  zIndex: isEditing ? 10 : undefined,
                }}>
                {isEditing ? (
                  <input
                    ref={(el) => { inputRefs.current[f.id] = el; }}
                    type={f.type === 'JOINING_DATE' ? 'date' : 'text'}
                    value={manualValues[f.id] ?? ''}
                    placeholder={`Enter ${FIELD_TYPES[f.type].label}`}
                    onChange={(e) => {
                      const val = e.target.value;
                      setManualValues((cur) => ({ ...cur, [f.id]: val }));
                      if (val.trim()) setError('');
                    }}
                    onBlur={() => setEditingFieldId(null)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === 'Escape') setEditingFieldId(null);
                    }}
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      width: '100%', height: '100%', border: 'none', outline: 'none',
                      background: 'rgba(255,255,255,0.95)', color: '#111827',
                      fontSize: 12, padding: '0 4px', boxSizing: 'border-box',
                    }}
                  />
                ) : (
                  <span className="placed-label">
                    {f.type === 'CHECKBOX'
                      ? '☐'
                      : isEmpFilled
                        ? effectiveVal
                        : isEmpMissing
                          ? `${FIELD_TYPES[f.type].label} (missing — click to enter)`
                          : `${FIELD_TYPES[f.type].label} · ${who}`}
                  </span>
                )}
              </div>
            );
          })}
        />
      </section>
    </div>
  );
}
