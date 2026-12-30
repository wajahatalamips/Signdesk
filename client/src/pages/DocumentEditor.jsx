import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { searchEmployees, employeeLabel, employeeNote, EMPLOYEE_LOOKUP_PERMISSIONS } from '../lib/employees.js';
import { api, fetchArrayBuffer } from '../api.js';
import PdfViewer from '../components/PdfViewer.jsx';
import Modal from '../components/Modal.jsx';
import ShareModal from '../components/ShareModal.jsx';
import { TypeSelect } from '../components/DocumentTypes.jsx';
import { FIELD_TYPES, RECIPIENT_COLORS, hexToRgba, isTextField, isPrintField, isEmployeeField, canPrefill, autoFontSize, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_MIN_DEFAULT, ALIGNMENTS } from '../fields.js';
import PreviewAs from '../components/PreviewAs.jsx';
import VariablePalette from '../components/VariablePalette.jsx';
import { previewVariables, hasVariables, VARIABLES } from '../variables.js';
import { fitTextSize } from '../lib/fitText.js';

const FIELD_DRAG_TYPE = 'application/x-signdesk-field';
// Dragging a variable is not the same gesture as dragging a field type: it carries the name of the
// value as well, and lands as a text field the signer cannot edit.
const VAR_DRAG_TYPE = 'application/x-signdesk-variable';

let tempId = 0;
const newKey = (p) => `${p}-${Date.now().toString(36)}-${(tempId++).toString(36)}`;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Field editor for a draft document, or (mode="template") for a template, where fields are
 * assigned to roles ("Tenant", "Landlord") instead of named people.
 */
export default function DocumentEditor({ mode = 'document' }) {
  const isTpl = mode === 'template';
  const base = isTpl ? '/templates' : '/documents';
  const { id } = useParams();
  const nav = useNavigate();
  const { user, can } = useAuth();
  const canPickEmployees = EMPLOYEE_LOOKUP_PERMISSIONS.some((k) => can(k));
  const [params] = useSearchParams();
  const selfSign = params.get('self') === '1';
  const [doc, setDoc] = useState(null);
  const [title, setTitle] = useState('');
  const [signingOrder, setSigningOrder] = useState(false);
  const [typeId, setTypeId] = useState(null);
  const [recipients, setRecipients] = useState([]);
  const [fields, setFields] = useState([]);
  const [activeRecipient, setActiveRecipient] = useState(null);
  const [tool, setTool] = useState(null);
  const [toolVar, setToolVar] = useState(null);     // a variable waiting for a click on the page
  const [livePreview, setLivePreview] = useState(true);
  const [selected, setSelected] = useState(null);
  const [sheetOpen, setSheetOpen] = useState(false);   // phones/tablets: settings slide up over the page
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmSend, setConfirmSend] = useState(false);
  const [pageInfos, setPageInfos] = useState([]);
  const [description, setDescription] = useState('');
  const [shared, setShared] = useState(false);
  const [department, setDepartment] = useState('');
  const [category, setCategory] = useState('');
  // Named bodyText, not body: the document branch of save() declares its own `const body`, and a
  // shared name would put this one in that function's temporal dead zone.
  const [bodyText, setBodyText] = useState('');
  const [kind, setKind] = useState('upload');
  const [rules, setRules] = useState({ requireLiveness: false, requireThumb: false, requireSig: true });
  const [studioText, setStudioText] = useState(false);   // composed templates: write the words instead of placing fields
  const [zoom, setZoom] = useState(1);
  const [rev, setRev] = useState(0);                     // bumped after a save re-renders the PDF
  const [version, setVersion] = useState(null);
  const [access, setAccess] = useState(null);   // what this user may do here (from the server)
  const [owner, setOwner] = useState(null);
  const [employee, setEmployee] = useState(null);
  const [sharing, setSharing] = useState(false);
  const [previewAs, setPreviewAs] = useState(null);   // employee details shown in the fields, preview only

  const applyServer = useCallback((d) => {
    if (d.template) {
      setDoc(d.template);
      setTitle(d.template.title);
      setSigningOrder(d.template.signingOrder);
      setTypeId(d.template.typeId);
      setDescription(d.template.description || '');
      setShared(d.template.shared);
      setDepartment(d.template.department || '');
      setCategory(d.template.category || '');
      setKind(d.template.kind || 'upload');
      setBodyText(d.template.body || '');
      setRules({
        requireLiveness: !!d.template.requireLiveness,
        requireThumb: !!d.template.requireThumb,
        requireSig: !!d.template.requireSig,
      });
      setVersion(d.template.version ?? null);
      setAccess(d.template.access);
      setRecipients(d.roles.map((r) => ({ key: r.id, name: r.name, email: '', color: r.color })));
      setFields(d.fields.map((f) => ({ ...f, key: f.id, recipientKey: f.roleId })));
      setActiveRecipient((cur) => cur && d.roles.some((r) => r.id === cur) ? cur : d.roles[0]?.id ?? null);
      setDirty(false);
      return;
    }
    setDoc(d.document);
    setAccess(d.access);
    setOwner(d.owner);
    setEmployee(d.employee);
    setTitle(d.document.title);
    setSigningOrder(d.document.signingOrder);
    setTypeId(d.document.typeId);
    setRecipients(d.recipients.map((r) => ({
      key: r.id, name: r.name, email: r.email || '', color: r.color, hasAccessCode: r.hasAccessCode, contactId: r.contactId,
      employeeId: r.employee?.id ?? null, employeeCode: r.employee?.code ?? null, signerAppOnly: !!r.signerAppOnly,
    })));
    setFields(d.fields.map((f) => ({ ...f, key: f.id, recipientKey: f.recipientId })));
    setActiveRecipient((cur) => cur && d.recipients.some((r) => r.id === cur) ? cur : d.recipients[0]?.id ?? null);
    setDirty(false);
  }, []);

  useEffect(() => {
    api(`${base}/${id}`).then((d) => {
      if (isTpl) {
        if (!d.template.access.can.edit) nav(`/templates/${id}/use`, { replace: true });
        else {
          applyServer(d);
          // A composed template with nothing on it yet opens on its words: there is no point
          // placing fields over a page that hasn't been written.
          if (d.template.kind === 'composed' && d.fields.length === 0) setStudioText(true);
        }
      } else if (d.document.status !== 'DRAFT' || !d.access.can.edit) nav(`/documents/${id}`, { replace: true });
      else {
        applyServer(d);
        if (selfSign && !d.recipients.length && user) {
          const key = newKey('r');
          setRecipients([{ key, name: user.name, email: user.email, color: RECIPIENT_COLORS[0], hasAccessCode: false }]);
          setActiveRecipient(key);
          setDirty(true);
        }
      }
    }).catch((e) => setError(e.message));
  }, [id, nav, applyServer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const warn = (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  /*
   * The page under the fields. Normally the saved PDF; with Live Preview on, a composed template
   * is rendered again from the text as it stands in the editor, with the chosen person's details
   * filled in, so the words on the page follow Live Preview just as the fields over them do.
   */
  const previewState = useRef(null);
  previewState.current = { title, bodyText, department, category, previewAs, livePreview, kind };
  const [previewNonce, setPreviewNonce] = useState(0);

  // Typing shouldn't re-render a PDF on every keystroke: settle first, then ask once.
  useEffect(() => {
    if (!isTpl || kind !== 'composed' || !livePreview || !previewAs) return undefined;
    const t = setTimeout(() => setPreviewNonce((n) => n + 1), 400);
    return () => clearTimeout(t);
  }, [isTpl, kind, livePreview, previewAs, title, bodyText, department, category]);

  const load = useCallback(async () => {
    const saved = () => fetchArrayBuffer(`${base}/${id}/file`);
    const cur = previewState.current;
    if (!isTpl || cur.kind !== 'composed' || !cur.livePreview || !cur.previewAs) return saved();
    try {
      const res = await api(`/templates/${id}/preview`, { method: 'POST', raw: true, body: {
        title: cur.title,
        body: cur.bodyText,
        department: cur.department.trim() || null,
        category: cur.category.trim() || null,
        values: cur.previewAs.values,
      } });
      return res.arrayBuffer();
    } catch {
      // A preview is a convenience; if it can't be built, show the page that is actually saved.
      return saved();
    }
  }, [base, id, rev, isTpl, livePreview, previewNonce]);
  const byKey = useMemo(() => Object.fromEntries(recipients.map((r) => [r.key, r])), [recipients]);

  const change = (fn) => { fn(); setDirty(true); };

  const addRecipient = (name, email, extra = {}) => {
    const key = newKey('r');
    const color = RECIPIENT_COLORS[recipients.length % RECIPIENT_COLORS.length];
    change(() => setRecipients((rs) => [...rs, { key, name, email, color, hasAccessCode: false, ...extra }]));
    setActiveRecipient(key);
  };
  const updateRecipient = (key, patch) => change(() => setRecipients((rs) => rs.map((r) => {
    if (r.key !== key) return r;
    const unlink = ('name' in patch || 'email' in patch) ? { contactId: null } : {};
    return { ...r, ...patch, ...unlink };
  })));
  const removeRecipient = (key) => {
    change(() => {
      setRecipients((rs) => rs.filter((r) => r.key !== key));
      setFields((fs) => fs.filter((f) => f.recipientKey !== key));
    });
    if (activeRecipient === key) setActiveRecipient(recipients.find((r) => r.key !== key)?.key ?? null);
  };
  const moveRecipient = (key, dir) => change(() => setRecipients((rs) => {
    const i = rs.findIndex((r) => r.key === key);
    const j = i + dir;
    if (j < 0 || j >= rs.length) return rs;
    const copy = [...rs];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    return copy;
  }));

  // Page the user last clicked, dropped on or selected a field on: where Ctrl+V pastes.
  const lastPage = useRef(null);
  const clipboard = useRef(null);
  const pasteCount = useRef(0);

  // Add a field of `type` centred on (fx, fy), given as fractions of the page.
  const addField = (type, page, fx, fy, info, variable = null) => {
    if (!activeRecipient) { setError(`Add a ${isTpl ? 'role' : 'signer'} first, then place fields for them.`); return; }
    const t = FIELD_TYPES[type];
    if (!t) return;
    const varLabel = variable ? VARIABLES.find(([n]) => n === variable)?.[1] ?? variable : null;
    const width = Math.min(0.9, t.w / info.widthPt);
    const height = Math.min(0.9, t.h / info.heightPt);
    const f = {
      key: newKey('f'),
      recipientKey: activeRecipient,
      type,
      page,
      x: clamp(fx - width / 2, 0, 1 - width),
      y: clamp(fy - height / 2, 0, 1 - height),
      width,
      height,
      required: type !== 'CHECKBOX',
      label: variable ? varLabel : type === 'TEXT' ? '' : null,
      fontSize: null,
      fontMin: null,
      align: 'left',
      // A variable is the sender's text, not the signer's: it is locked, so what the employee
      // record says at signing time is what gets stamped.
      ...(variable ? { defaultValue: `{{${variable}}}`, locked: true } : {}),
    };
    lastPage.current = page;
    change(() => setFields((fs) => [...fs, f]));
    setSelected(f.key);
  };

  const placeField = (page, fx, fy, info) => {
    lastPage.current = page;
    if (!tool) { setSelected(null); return; }
    addField(tool, page, fx, fy, info, toolVar);
    // A field type stays armed so a row of them can be placed; a variable is placed once.
    if (toolVar) { setTool(null); setToolVar(null); }
  };

  const dropField = (page, fx, fy, info, dt) => {
    const variable = dt.types.includes(VAR_DRAG_TYPE) ? dt.getData(VAR_DRAG_TYPE) : null;
    addField(variable ? 'TEXT' : dt.getData(FIELD_DRAG_TYPE), page, fx, fy, info, variable);
    setTool(null);
    setToolVar(null);
  };

  /** Click on a variable: into the words in Edit Vars, or armed for the page in Place Fields. */
  // Set by the text editor while it is open, so the rail can drop a variable at the caret.
  const insertIntoBody = useRef(null);
  const useVariable = (name) => {
    if (kind === 'composed' && studioText) {
      insertIntoBody.current?.(name);
      return;
    }
    setTool('TEXT');
    setToolVar(name);
    setSheetOpen(false);
  };

  // Paste a copy of `src`: onto the page last clicked, slightly offset when that is the source page.
  const pasteField = (src) => {
    const page = lastPage.current ?? src.page;
    if (page >= pageInfos.length) return;
    const off = page === src.page ? 0.015 * ++pasteCount.current : 0;
    const recipientKey = byKey[src.recipientKey] ? src.recipientKey : activeRecipient;
    if (!recipientKey) return;
    const f = {
      ...src, key: newKey('f'), page, recipientKey,
      x: clamp(src.x + off, 0, 1 - src.width), y: clamp(src.y + off, 0, 1 - src.height),
    };
    change(() => setFields((fs) => [...fs, f]));
    setSelected(f.key);
  };

  const updateField = (key, patch) => change(() => setFields((fs) => fs.map((f) => (f.key === key ? { ...f, ...patch } : f))));
  const removeField = (key) => { change(() => setFields((fs) => fs.filter((f) => f.key !== key))); setSelected(null); };
  const duplicateToAllPages = (key) => {
    const f = fields.find((x) => x.key === key);
    if (!f) return;
    const copies = pageInfos.map((_, p) => p).filter((p) => p !== f.page).map((p) => ({ ...f, key: newKey('f'), page: p }));
    change(() => setFields((fs) => [...fs, ...copies]));
  };

  useEffect(() => {
    const onKey = (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 'v' && clipboard.current) { e.preventDefault(); pasteField(clipboard.current); return; }
      if (e.key === 'Escape') { setSelected(null); setTool(null); setToolVar(null); return; }
      const f = fields.find((x) => x.key === selected);
      if (!f) return;
      if (mod && (k === 'c' || k === 'x')) {
        e.preventDefault();
        clipboard.current = { ...f };
        pasteCount.current = 0;
        lastPage.current = f.page;
        if (k === 'x') removeField(f.key);
        return;
      }
      if (mod && k === 'd') { e.preventDefault(); lastPage.current = f.page; pasteField(f); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeField(f.key); return; }
      const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const info = pageInfos[f.page];
      if (arrows[e.key] && info) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;  // points
        const [ax, ay] = arrows[e.key];
        updateField(f.key, {
          x: clamp(f.x + (ax * step) / info.widthPt, 0, 1 - f.width),
          y: clamp(f.y + (ay * step) / info.heightPt, 0, 1 - f.height),
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      if (isTpl) {
        const d = await api(`/templates/${id}/setup`, { method: 'PUT', body: {
          title: title.trim() || 'Untitled',
          description: description.trim() || null,
          signingOrder,
          shared,
          typeId,
          department: department.trim() || null,
          category: category.trim() || null,
          ...(kind === 'composed' ? { body: bodyText } : {}),
          ...rules,
          roles: recipients.map((r) => ({ key: r.key, name: r.name.trim(), color: r.color })),
          fields: fields.map((f) => ({
            roleKey: f.recipientKey, type: f.type, page: f.page,
            x: f.x, y: f.y, width: f.width, height: f.height, required: f.required, label: f.label || null,
            fontSize: isTextField(f.type) ? f.fontSize ?? null : null,
            fontMin: isTextField(f.type) ? f.fontMin ?? null : null,
            align: isTextField(f.type) ? f.align || 'left' : 'left',
            defaultValue: canPrefill(f.type) ? f.defaultValue || null : null,
            locked: canPrefill(f.type) && !!f.locked && !!f.defaultValue?.trim(),
            capturePolicy: isPrintField(f.type) ? f.capturePolicy ?? null : null,
          })),
        } });
        applyServer(d);
        setSelected(null);
        // The page under the fields was just re-rendered from the new text, so reload it.
        if (kind === 'composed') setRev((n) => n + 1);
        return d;
      }
      const body = {
        title: title.trim() || 'Untitled',
        signingOrder,
        typeId,
        recipients: recipients.map((r) => ({
          key: r.key, name: r.name.trim(), email: r.email.trim() || null, color: r.color,
          contactId: r.contactId || null, saveToContacts: !!r.saveToContacts,
          employeeId: r.employeeId || null,
          ...(r.accessCode !== undefined && !r.signerAppOnly ? { accessCode: r.accessCode } : {}),
        })),
        fields: fields.map((f) => ({
          recipientKey: f.recipientKey, type: f.type, page: f.page,
          x: f.x, y: f.y, width: f.width, height: f.height, required: f.required, label: f.label || null,
            fontSize: isTextField(f.type) ? f.fontSize ?? null : null,
            fontMin: isTextField(f.type) ? f.fontMin ?? null : null,
            align: isTextField(f.type) ? f.align || 'left' : 'left',
            defaultValue: canPrefill(f.type) ? f.defaultValue || null : null,
            locked: canPrefill(f.type) && !!f.locked && !!f.defaultValue?.trim(),
            capturePolicy: isPrintField(f.type) ? f.capturePolicy ?? null : null,
        })),
      };
      const d = await api(`/documents/${id}/setup`, { method: 'PUT', body });
      applyServer(d);
      setSelected(null);
      return d;
    } catch (e) {
      setError(e.body?.details?.[0] ? `${e.message}: ${e.body.details[0].path} ${e.body.details[0].message}` : e.message);
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const who = isTpl ? 'role' : 'signer';
  const problems = [];
  if (!recipients.length) problems.push(`Add at least one ${who}.`);
  if (isTpl && new Set(recipients.map((r) => r.name.trim().toLowerCase())).size !== recipients.length) problems.push('Each role needs a different name.');
  for (const r of recipients) {
    if (!r.name.trim()) problems.push(`Every ${who} needs a name.`);
    else if (!fields.some((f) => f.recipientKey === r.key)) problems.push(`Place at least one field for ${r.name}.`);
  }

  const onlyMe = !isTpl && recipients.length === 1 && user && recipients[0].email.toLowerCase() === user.email.toLowerCase();

  // Sign yourself: create the link and go straight to signing.
  const signNow = async () => {
    try {
      await save();
      setBusy(true);
      const d = await api(`/documents/${id}/send`, { method: 'POST' });
      const link = d.recipients[0]?.link;
      nav(link ? new URL(link).pathname : `/documents/${id}`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  // Save the document's layout as a reusable template (the document itself is unchanged).
  const saveAsTemplate = async () => {
    try {
      if (dirty) await save();
      setBusy(true);
      const t = await api(`/templates/from-document/${id}`, { method: 'POST' });
      nav(`/templates/${t.template.id}/edit`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const useTemplate = async () => {
    try {
      if (dirty) await save();
      nav(`/templates/${id}/use`);
    } catch { /* error shown by save */ }
  };

  const send = async () => {
    try {
      await save();
      setBusy(true);
      await api(`/documents/${id}/send`, { method: 'POST' });
      nav(`/documents/${id}`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
      setConfirmSend(false);
    }
  };

  if (!doc) return <div className="page">{error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>}</div>;

  const sel = fields.find((f) => f.key === selected);
  // Live Preview off means the page shows what is written, braces and all, even while a person is
  // chosen under Preview As — so the author can read their own text without losing their place.
  const shownAs = livePreview ? previewAs : null;

  return (
    <div className={`editor has-sheet ${sheetOpen ? 'sheet-open' : ''}`}>
      <div className="sheet-backdrop" onClick={() => setSheetOpen(false)} />
      <aside className="editor-side">
        <div className="sheet-head">
          <b>{selected ? 'Field settings' : 'Signers & fields'}</b>
          <button type="button" className="btn small primary" onClick={() => setSheetOpen(false)}>Done</button>
        </div>
        {isTpl ? <Link to="/templates" className="small">← Department Templates</Link> : <Link to={employee ? '/employees' : '/'} className="small">← {employee ? 'Employees & Tracker' : 'Signing Requests'}</Link>}
        {employee && <div className="alert info small">Agreement for <b>{employee.fullName}</b> ({employee.employeeCode}). They're already added as the signer: place their signature fields, then create the signing link.</div>}
        <label className="field-label">{isTpl ? 'Document name' : 'Document title'}
          <input className="input" value={title} maxLength={200} onChange={(e) => change(() => setTitle(e.target.value))} />
        </label>
        {!isTpl && (
          <div className="field-label">Type
            <TypeSelect value={typeId} onChange={(v) => change(() => setTypeId(v))} />
          </div>
        )}

        <section>
          <h4>{isTpl ? 'Roles' : 'Signers'}</h4>
          {isTpl && <p className="muted small">Roles stand for the people who will sign, e.g. "Tenant" and "Landlord". You pick the actual people each time you use this document.</p>}
          <div className="recipient-list">
            {recipients.map((r, i) => (
              <RecipientRow
                key={r.key}
                r={r}
                index={i}
                count={recipients.length}
                showOrder={signingOrder}
                roleMode={isTpl}
                active={activeRecipient === r.key}
                fieldCount={fields.filter((f) => f.recipientKey === r.key).length}
                onSelect={() => setActiveRecipient(r.key)}
                onChange={(p) => updateRecipient(r.key, p)}
                onRemove={() => removeRecipient(r.key)}
                onMove={(d) => moveRecipient(r.key, d)}
              />
            ))}
          </div>
          {isTpl ? (
            <AddRole onAdd={(name) => addRecipient(name, '')} disabled={recipients.length >= 20} taken={recipients.map((r) => r.name.trim().toLowerCase())} />
          ) : (
            <AddRecipient
              onAdd={addRecipient}
              disabled={recipients.length >= 20}
              exclude={recipients.map((r) => r.email.toLowerCase()).filter(Boolean)}
              employees={canPickEmployees}
              excludeEmployees={recipients.map((r) => r.employeeId).filter(Boolean)}
            />
          )}
          {!isTpl && user && !recipients.some((r) => r.email.toLowerCase() === user.email.toLowerCase()) && (
            <button type="button" className="btn small ghost" onClick={() => addRecipient(user.name, user.email)}>+ Add me ({user.name})</button>
          )}
          {recipients.length > 1 && (
            <label className="check">
              <input type="checkbox" checked={signingOrder} onChange={(e) => change(() => setSigningOrder(e.target.checked))} />
              {isTpl ? 'Roles must sign in this order' : 'Signers must sign in this order'}
            </label>
          )}
        </section>

        <section>
          <h4>Dynamic Variables</h4>
          <p className="muted small tight">
            {kind === 'composed' && studioText
              ? 'Click one to drop it into the words at the cursor.'
              : 'Drag one onto the page, or click it and then click where it goes. It lands as a locked text field.'}
          </p>
          <div className="var-rail">
            {VARIABLES.map(([name, label]) => (
              <button
                key={name}
                type="button"
                className={`var-row ${toolVar === name ? 'active' : ''}`}
                title={`{{${name}}} — ${label}`}
                draggable={!(kind === 'composed' && studioText) && !!activeRecipient}
                onDragStart={(e) => { e.dataTransfer.setData(VAR_DRAG_TYPE, name); e.dataTransfer.effectAllowed = 'copy'; }}
                onClick={() => useVariable(name)}
              >
                <code>{`{{${name}}}`}</code>
                <span className="var-tag">{label.split(/[\s/]+/)[0]}</span>
              </button>
            ))}
          </div>
        </section>

        <section>
          <h4>Fields {activeRecipient && byKey[activeRecipient] && <span className="muted small">for {byKey[activeRecipient].name}</span>}</h4>
          {[
            ['Employee & text fields', [
              ...Object.entries(FIELD_TYPES).filter(([, t]) => t.group === 'employee'),
              ...Object.entries(FIELD_TYPES).filter(([type, t]) => !t.group && !isPrintField(type) && !['SIGNATURE', 'INITIALS', 'PROFILE_PHOTO'].includes(type)),
            ], "Employee fields come from the signer's employee record; the rest are typed by the signer or pre-filled by you."],
            ['Signature & biometric', [
              ...Object.entries(FIELD_TYPES).filter(([type, t]) => !t.group && (isPrintField(type) || ['SIGNATURE', 'INITIALS'].includes(type))),
              ...Object.entries(FIELD_TYPES).filter(([, t]) => t.group === 'profile'),
            ], 'What the signer provides at the moment of signing: a signature, a print from the scanner, or a photo from the camera.'],
          ].map(([heading, entries, hint]) => (
            <div key={heading || 'fields'}>
              <div className="tool-group" title={hint || undefined}>{heading}</div>
              <div className="tool-list">
                {entries.map(([type, t]) => (
                  <button
                    key={type}
                    type="button"
                    className={`tool ${tool === type ? 'active' : ''}`}
                    onClick={() => { setTool(tool === type ? null : type); setSheetOpen(false); }}
                    draggable={!!activeRecipient}
                    onDragStart={(e) => {
                      e.dataTransfer.setData(FIELD_DRAG_TYPE, type);
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    title={`Drag onto the page to add a ${t.label.toLowerCase()} field`}
                    disabled={!activeRecipient}
                    style={activeRecipient ? { '--rc': byKey[activeRecipient]?.color } : undefined}
                  >
                    <span className="tool-icon">{t.icon}</span>{t.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <p className="muted small">
            {tool
              ? `Click on the page to place a ${FIELD_TYPES[tool].label.toLowerCase()} field. Press Esc to stop.`
              : 'Drag a field onto the page, or click one and then click the page.'}
          </p>
          <p className="muted small tight">Ctrl+C / Ctrl+V copy and paste a field (click a page first to paste there), Ctrl+D duplicates, arrow keys nudge (Shift for bigger steps).</p>
        </section>

        {!isTpl && fields.some((f) => isEmployeeField(f.type) || hasVariables(f.defaultValue)) && (
          <section className="props">
            <h4>Check the fit</h4>
            <PreviewAs value={previewAs} onChange={setPreviewAs} />
            {previewAs ? (
              <p className="muted small tight">
                Employee fields and {'{{variables}}'} show {previewAs.label}&apos;s details at roughly the size they
                will be stamped. A red <b>!</b> marks a value too long for its field. Nothing is saved.
              </p>
            ) : (
              <p className="muted small tight">Fill the employee fields and variables with a real employee&apos;s details to see whether long names and titles fit.</p>
            )}
          </section>
        )}

        {sel && pageInfos[sel.page] && (
          <FieldProps
            key={sel.key}
            f={sel}
            info={pageInfos[sel.page]}
            recipients={recipients}
            isTpl={isTpl}
            pageCount={pageInfos.length}
            onChange={(p) => updateField(sel.key, p)}
            onDuplicate={() => { lastPage.current = sel.page; pasteField(sel); }}
            onCopyAll={() => duplicateToAllPages(sel.key)}
            onDelete={() => removeField(sel.key)}
          />
        )}

        {isTpl && (
          <section className="tpl-settings">
            <h4>Template Settings</h4>
            <div className="field-label">Type
              <TypeSelect value={typeId} onChange={(v) => change(() => setTypeId(v))} />
            </div>
            <label className="field-label">Description (optional)
              <textarea className="input" rows={2} value={description} maxLength={1000} onChange={(e) => change(() => setDescription(e.target.value))} />
            </label>
            <div className="field-row">
              <label className="field-label">Department (optional)
                <input className="input" value={department} maxLength={120} placeholder="e.g. Human Resources"
                  onChange={(e) => change(() => setDepartment(e.target.value))} />
              </label>
              <label className="field-label">Category (optional)
                <input className="input" value={category} maxLength={80} placeholder="e.g. Agreement"
                  onChange={(e) => change(() => setCategory(e.target.value))} />
              </label>
            </div>
            <BiometricRules rules={rules} fields={fields} onChange={(r) => change(() => setRules(r))} />
            {version != null && (
              <p className="muted small tight">
                Version <b>v{version}</b>. Saving a change to the words, roles or fields makes it v{version + 1}; every
                signing request records the version it was created from.
              </p>
            )}
            {access?.can.share && (
              <>
                <label className="check">
                  <input type="checkbox" checked={shared} onChange={(e) => change(() => setShared(e.target.checked))} />
                  Everyone can use this template
                </label>
                <p className="muted small tight">To share with specific people or teams, or let others edit it, use Share on the Department Templates page.</p>
              </>
            )}
          </section>
        )}

        <div className="side-actions">
          {error && <div className="alert error">{error}</div>}
          <button type="button" className="btn block" onClick={() => save().catch(() => {})} disabled={busy || !dirty}>{dirty ? (isTpl ? 'Save document' : 'Save draft') : 'Saved'}</button>
          {isTpl ? (
            <button type="button" className="btn primary block" onClick={useTemplate} disabled={busy || problems.length > 0}>
              Use this document →
            </button>
          ) : !access?.can.send ? (
            <p className="muted small">Your role can prepare this draft but not send it. Someone who can send will create the signing links.</p>
          ) : onlyMe ? (
            <button type="button" className="btn primary block" onClick={signNow} disabled={busy || problems.length > 0}>
              {busy ? 'Preparing…' : 'Sign now →'}
            </button>
          ) : (
            <button type="button" className="btn primary block" onClick={() => setConfirmSend(true)} disabled={busy || problems.length > 0}>
              Create signing links →
            </button>
          )}
          {problems.length > 0 && <ul className="problems small">{[...new Set(problems)].map((p) => <li key={p}>{p}</li>)}</ul>}
          {!isTpl && access?.can.share && (
            <button type="button" className="btn small ghost block" onClick={() => setSharing(true)}>Share…</button>
          )}
          {!isTpl && access?.can.saveAsTemplate && (
            <button type="button" className="btn small ghost block" onClick={saveAsTemplate} disabled={busy} title="Reuse this PDF and field layout for other people">
              Save to Documents
            </button>
          )}
        </div>
      </aside>

      <section className={`editor-canvas ${tool ? 'placing' : ''} ${isTpl ? 'studio' : ''}`}>
        {isTpl && (
          <div className="studio-bar">
            {kind === 'composed' && (
              <div className="segmented">
                <button type="button" className={studioText ? 'active' : ''} onClick={() => setStudioText(true)}>Edit Text</button>
                <button type="button" className={!studioText ? 'active' : ''} onClick={() => setStudioText(false)}>Place Fields</button>
              </div>
            )}
            <div className="spacer" />
            <PreviewAs value={previewAs} onChange={(v) => { setPreviewAs(v); if (v) setLivePreview(true); }} inline />
            <div className="segmented">
              <button type="button" className={!livePreview ? 'active' : ''} onClick={() => setLivePreview(false)}
                title="Show the variable names as they are written">Edit Vars</button>
              <button type="button" className={livePreview ? 'active' : ''} onClick={() => setLivePreview(true)}
                disabled={!previewAs} title={previewAs ? 'Show the values this person would see' : 'Choose someone under Preview As first'}>Live Preview</button>
            </div>
            {!studioText && (
              <div className="zoom">
                <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.1) * 10) / 10))} aria-label="Zoom out">−</button>
                <button type="button" className="zoom-level" onClick={() => setZoom(1)} title="Back to 100%">{Math.round(zoom * 100)}%</button>
                <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.min(2, Math.round((z + 0.1) * 10) / 10))} aria-label="Zoom in">+</button>
              </div>
            )}
            <button type="button" className="btn small primary" onClick={() => save().catch(() => {})} disabled={busy || !dirty}>
              {dirty ? 'Save Template' : 'Saved'}
            </button>
          </div>
        )}
        {tool && (
          <div className="place-hint">
            <span>Tap the page where the <b>{FIELD_TYPES[tool]?.label.toLowerCase()}</b> field goes</span>
            <button type="button" className="btn small ghost" onClick={() => setTool(null)}>Cancel</button>
          </div>
        )}
        <button type="button" className="sheet-toggle btn primary" onClick={() => setSheetOpen(true)}>
          {selected ? '⚙ Field settings' : '☰ Signers & fields'}
        </button>
        {isTpl && kind === 'composed' && studioText ? (
          <StudioText
            value={bodyText}
            onChange={(v) => change(() => setBodyText(v))}
            title={title}
            department={department}
            category={category}
            preview={shownAs}
            registerInsert={insertIntoBody}
            onDone={() => (dirty ? save() : Promise.resolve()).then(() => setStudioText(false)).catch(() => {})}
            busy={busy}
            dirty={dirty}
          />
        ) : (
        <PdfViewer
          load={load}
          maxWidth={Math.round(900 * zoom)}
          onPagesLoaded={setPageInfos}
          onPageClick={placeField}
          onPageDrop={dropField}
          dropType={FIELD_DRAG_TYPE}
          renderOverlay={(page, info) => fields.filter((f) => f.page === page).map((f) => (
            <EditableField
              key={f.key}
              f={f}
              info={info}
              color={byKey[f.recipientKey]?.color || '#64748b'}
              owner={byKey[f.recipientKey]?.name || ''}
              selected={selected === f.key}
              preview={shownAs}
              onSelect={() => { setSelected(f.key); setTool(null); lastPage.current = f.page; }}
              onChange={(p) => updateField(f.key, p)}
            />
          ))}
        />
        )}
      </section>

      {sharing && <ShareModal kind="document" id={id} title={title} owner={owner} onClose={() => setSharing(false)} />}
      {confirmSend && (
        <Modal
          title="Create signing links?"
          onClose={() => setConfirmSend(false)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => setConfirmSend(false)}>Keep editing</button>
              <button type="button" className="btn primary" onClick={send} disabled={busy}>{busy ? 'Creating…' : 'Create links'}</button>
            </>
          )}
        >
          <p>Each signer gets a private link you can copy and share however you like. After this, fields can no longer be changed.</p>
          <ul>
            {recipients.map((r, i) => (
              <li key={r.key}>{signingOrder ? `${i + 1}. ` : ''}{r.name} — {fields.filter((f) => f.recipientKey === r.key).length} field(s){r.signerAppOnly ? ', signs in the Signer app' : r.hasAccessCode || r.accessCode ? ', access code set' : ''}</li>
            ))}
          </ul>
        </Modal>
      )}
    </div>
  );
}

function RecipientRow({ r, index, count, showOrder, roleMode, active, fieldCount, onSelect, onChange, onRemove, onMove }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`recipient ${active ? 'active' : ''}`} style={{ '--rc': r.color }}>
      <button type="button" className="recipient-main" onClick={onSelect}>
        <span className="dot" />
        <span className="recipient-name">{showOrder && <b>{index + 1}. </b>}{r.name || '(unnamed)'}</span>
        {r.contactId && <span className="contact-tag" title="From your contacts">👤</span>}
        {r.employeeId && <span className="contact-tag" title={r.signerAppOnly ? 'Employee: signs in the SignDesk Signer app' : 'Employee'}>🪪</span>}
        <span className="muted small">{fieldCount} field{fieldCount === 1 ? '' : 's'}</span>
      </button>
      <button type="button" className="icon-btn" onClick={() => setOpen(!open)} aria-label={roleMode ? 'Edit role' : 'Edit signer'}>{open ? '▴' : '▾'}</button>
      {open && (
        <div className="recipient-edit">
          {r.employeeId ? (
            <p className="small employee-signer">
              <b>{r.name}</b>{r.employeeCode ? ` · ${r.employeeCode}` : ''}<br />
              <span className="muted">{r.signerAppOnly
                ? 'Employee. Signs only in the SignDesk Signer app, after a staff member unlocks it with their CNIC. There is no signing link.'
                : 'Employee this agreement is for.'}</span>
            </p>
          ) : (
            <input className="input" value={r.name} placeholder={roleMode ? 'Role name' : 'Name'} maxLength={roleMode ? 80 : 120} onChange={(e) => onChange({ name: e.target.value })} />
          )}
          {!roleMode && !r.signerAppOnly && <>
          <input className="input" value={r.email} placeholder="Email (optional)" type="email" onChange={(e) => onChange({ email: e.target.value })} />
          <input
            className="input"
            value={r.accessCode ?? ''}
            placeholder={r.hasAccessCode ? 'Access code set (type to change)' : 'Access code (optional)'}
            maxLength={64}
            onChange={(e) => onChange({ accessCode: e.target.value })}
          />
          <p className="muted small">An access code is a second check: share it separately from the link.</p>
          </>}
          <div className="row gap">
            {showOrder && <button type="button" className="btn small" disabled={index === 0} onClick={() => onMove(-1)}>↑</button>}
            {showOrder && <button type="button" className="btn small" disabled={index === count - 1} onClick={() => onMove(1)}>↓</button>}
            {!roleMode && !r.signerAppOnly && r.hasAccessCode && r.accessCode === undefined && <button type="button" className="btn small" onClick={() => onChange({ accessCode: '' })}>Remove code</button>}
            <div className="spacer" />
            <button type="button" className="btn small danger" onClick={onRemove}>Remove</button>
          </div>
        </div>
      )}
    </div>
  );
}

function AddRole({ onAdd, disabled, taken }) {
  const [name, setName] = useState('');
  const dup = taken.includes(name.trim().toLowerCase());
  const submit = (e) => {
    e.preventDefault();
    if (!name.trim() || dup) return;
    onAdd(name.trim());
    setName('');
  };
  return (
    <form className="add-recipient" onSubmit={submit}>
      <input className="input" placeholder="Role, e.g. Tenant" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      {dup && <span className="small warn-text">There is already a role with this name.</span>}
      <button className="btn small" disabled={disabled || !name.trim() || dup}>Add role</button>
    </form>
  );
}

function AddRecipient({ onAdd, disabled, exclude, employees = false, excludeEmployees = [] }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [save, setSave] = useState(true);
  const [matches, setMatches] = useState([]);           // [{ contact }] and [{ employee }]
  const [note, setNote] = useState(null);               // what the employee search found, e.g. "No employee matches …"
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const term = (name || email).trim();
  // Employees are listed as soon as the box is focused, before anything is typed.
  const searchEmps = employees && !email.trim();

  useEffect(() => {
    if (!open || (!searchEmps && !term)) { setMatches([]); setNote(null); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      const [contacts, emps] = await Promise.all([
        term ? api(`/contacts?q=${encodeURIComponent(term)}&limit=8`).then((d) => d.contacts).catch(() => []) : [],
        searchEmps ? searchEmployees(term).catch(() => null) : null,
      ]);
      if (cancelled) return;
      setMatches([
        ...(emps?.employees || []).filter((e) => !excludeEmployees.includes(e.id)).map((employee) => ({ employee })),
        ...contacts.filter((c) => !exclude.includes(c.email.toLowerCase())).map((contact) => ({ contact })),
      ]);
      setNote(emps ? employeeNote({ term, total: emps.total, shown: emps.employees.length }) : null);
      setHi(0);
    }, term ? 150 : 0);
    return () => { cancelled = true; clearTimeout(t); };
  }, [term, open, searchEmps]); // eslint-disable-line react-hooks/exhaustive-deps

  const reset = () => { setName(''); setEmail(''); setMatches([]); setOpen(false); };
  const pick = (m) => {
    if (m.employee) onAdd(m.employee.fullName, '', { employeeId: m.employee.id, employeeCode: m.employee.employeeCode, signerAppOnly: true });
    else onAdd(m.contact.name, m.contact.email, { contactId: m.contact.id });
    reset();
  };
  const submit = (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    const em = email.trim();
    onAdd(name.trim(), em, em ? { saveToContacts: save } : {});
    reset();
  };
  const onKey = (e) => {
    if (!open || !matches.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => (h + 1) % matches.length); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => (h - 1 + matches.length) % matches.length); }
    if (e.key === 'Enter') { e.preventDefault(); pick(matches[hi]); }
    if (e.key === 'Escape') setOpen(false);
  };

  return (
    <form className="add-recipient" onSubmit={submit} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <div className="combo">
        <input className="input" placeholder={employees ? 'Signer name, or search contacts and employees' : 'Signer name, or search contacts'} value={name} maxLength={120}
          onChange={(e) => { setName(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={onKey} />
        {open && (matches.length > 0 || note) && (
          <ul className="combo-list" role="listbox">
            {note && <li className="combo-note" role="presentation">{note}</li>}
            {matches.map((m, i) => (
              <li key={m.employee ? `e${m.employee.id}` : m.contact.id} role="option" aria-selected={i === hi}>
                <button type="button" className={i === hi ? 'hi' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(m)}>
                  {m.employee
                    ? <><b>{m.employee.fullName}</b> <span className="muted small">🪪 Employee · {employeeLabel(m.employee)}</span></>
                    : <><b>{m.contact.name}</b> <span className="muted small">{m.contact.email}{m.contact.company ? ` · ${m.contact.company}` : ''}</span></>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <input className="input" placeholder="Email (optional)" type="email" value={email}
        onChange={(e) => { setEmail(e.target.value); setOpen(true); }} onKeyDown={onKey} />
      {email.trim() && (
        <label className="check small"><input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} /> Save to my contacts</label>
      )}
      <button className="btn small" disabled={disabled || !name.trim()}>Add signer</button>
    </form>
  );
}

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

// Fields smaller than this (points) are hard to grab and to fill in.
const MIN_W_PT = 10;
const MIN_H_PT = 8;

/**
 * A field on the page in the editor: drag to move, drag a handle to resize, double-click a
 * Name/Text field to type its value straight onto the page.
 */
function EditableField({ f, info, color, owner, selected, preview, onSelect, onChange }) {
  const ref = useRef(null);
  const [editing, setEditing] = useState(false);
  const minW = MIN_W_PT / info.widthPt;
  const minH = MIN_H_PT / info.heightPt;

  const startDrag = (e, mode) => {
    if (e.button !== 0 || editing) return;
    e.stopPropagation();
    e.preventDefault();
    onSelect();
    const rect = ref.current.parentElement.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY, f: { ...f } };
    let moved = false;
    const move = (ev) => {
      const dx = (ev.clientX - start.x) / rect.width;
      const dy = (ev.clientY - start.y) / rect.height;
      if (!moved && Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) < 3) return;
      moved = true;
      const o = start.f;
      if (mode === 'move') {
        onChange({ x: clamp(o.x + dx, 0, 1 - o.width), y: clamp(o.y + dy, 0, 1 - o.height) });
        return;
      }
      let { x, y, width, height } = o;
      if (mode.includes('e')) width = clamp(o.width + dx, minW, 1 - o.x);
      if (mode.includes('s')) height = clamp(o.height + dy, minH, 1 - o.y);
      if (mode.includes('w')) { x = clamp(o.x + dx, 0, o.x + o.width - minW); width = o.x + o.width - x; }
      if (mode.includes('n')) { y = clamp(o.y + dy, 0, o.y + o.height - minH); height = o.y + o.height - y; }
      onChange({ x, y, width, height });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!moved) return;
      // Releasing outside the field fires a click on the page, which would deselect it.
      const swallow = (ev) => ev.stopPropagation();
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const t = FIELD_TYPES[f.type];
  const heightPt = f.height * info.heightPt;
  const textLike = isTextField(f.type);
  // "Preview as": show what this employee's details will look like in the box, at the size the
  // server would stamp them. Preview only — nothing is saved and no value is sent to a signer.
  // With "Preview as" on, an employee field shows that employee's value, and a prefilled text
  // field shows its {{variables}} filled in from the same profile.
  const previewValue = !preview ? null
    : isEmployeeField(f.type) ? preview.values[f.type] || null
      : hasVariables(f.defaultValue) ? previewVariables(f.defaultValue, preview.values, { date: new Date().toISOString().slice(0, 10) }) || null
        : null;
  const fit = previewValue
    ? fitTextSize(previewValue, {
      widthPt: f.width * info.widthPt, heightPt, fontSize: f.fontSize ?? null, fontMin: f.fontMin ?? null,
    })
    : null;
  const fontPx = textLike ? ((fit ? fit.size : f.fontSize || autoFontSize(heightPt)) * info.scale) : undefined;
  // Mirror the stamped alignment on the page preview.
  const justify = textLike ? ({ center: 'center', right: 'flex-end' }[f.align] || 'flex-start') : undefined;
  const value = canPrefill(f.type) ? f.defaultValue || '' : '';

  let content;
  if (editing) {
    content = (
      <input
        className="placed-input"
        autoFocus
        value={value}
        maxLength={500}
        placeholder={f.label || t.label}
        style={{ fontSize: fontPx }}
        onPointerDown={(e) => e.stopPropagation()}
        onChange={(e) => onChange({ defaultValue: e.target.value })}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); setEditing(false); } }}
      />
    );
  } else if (previewValue) {
    content = <span className="placed-value preview-value" style={{ fontSize: fontPx }}>{previewValue}</span>;
  } else if (value) {
    content = <span className="placed-value" style={{ fontSize: fontPx }}>{value}</span>;
  } else {
    const text = f.type === 'CHECKBOX' ? '☐' : `${f.type === 'TEXT' && f.label ? f.label : t.label}${f.required ? '' : ' (optional)'}`;
    content = <span className="placed-label" style={textLike ? { fontSize: fontPx } : undefined}>{text}</span>;
  }

  return (
    <div
      ref={ref}
      className={`placed-field ${selected ? 'selected' : ''} ${textLike ? 'text-like' : ''} ${f.locked ? 'locked' : ''} type-${f.type.toLowerCase()}`}
      style={{
        left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.width * 100}%`, height: `${f.height * 100}%`,
        borderColor: color, background: hexToRgba(color, 0.12), color,
        ...(justify ? { justifyContent: justify } : {}),
      }}
      onPointerDown={(e) => startDrag(e, 'move')}
      onDoubleClick={(e) => { if (canPrefill(f.type)) { e.stopPropagation(); setEditing(true); } }}
      title={previewValue
        ? `${t.label} — ${owner}\n${preview.label}: ${previewValue}\nStamped at about ${fit.size}pt${fit.overflows ? ' — too long for this field' : ''}`
        : `${t.label} — ${owner}${canPrefill(f.type) ? ' (double-click to type a value)' : ''}`}
    >
      {content}
      {fit?.overflows && <span className="overflow-badge" title="This value is too long for the field and will run past its edge. Widen the field or lower its minimum size.">!</span>}
      {f.locked && value && !editing && <span className="lock-badge" title="Signer can't change this">🔒</span>}
      {selected && !editing && HANDLES.map((h) => (
        <span key={h} className={`fh fh-${h}`} onPointerDown={(e) => startDrag(e, h)} />
      ))}
    </div>
  );
}

/** Number input that lets the user clear and retype; commits only valid numbers. */
function NumInput({ value, onCommit, min, max, step = 1, placeholder, ...rest }) {
  const [text, setText] = useState(value ?? '');
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setText(value ?? ''); }, [value, focused]);
  return (
    <input
      {...rest}
      className="input"
      type="number"
      inputMode="decimal"
      min={min}
      max={max}
      step={step}
      placeholder={placeholder}
      value={text}
      onFocus={() => setFocused(true)}
      onBlur={() => { setFocused(false); setText(value ?? ''); }}
      onChange={(e) => {
        setText(e.target.value);
        if (e.target.value === '') { if (placeholder) onCommit(null); return; }
        const n = Number(e.target.value);
        if (Number.isFinite(n)) onCommit(n);
      }}
    />
  );
}

const roundPt = (v) => Math.round(v * 10) / 10;

/** Properties of the selected field: type, owner, value, font size, position and size. */
function FieldProps({ f, info, recipients, isTpl, pageCount, onChange, onDuplicate, onCopyAll, onDelete }) {
  const valueRef = useRef(null);
  const W = info.widthPt;
  const H = info.heightPt;
  const minW = MIN_W_PT / W;
  const minH = MIN_H_PT / H;
  const auto = autoFontSize(f.height * H);
  const size = f.fontSize ?? null;
  const setSize = (v) => onChange({ fontSize: v == null ? null : clamp(Math.round(v * 2) / 2, FONT_SIZE_MIN, FONT_SIZE_MAX) });

  const changeType = (type) => onChange({
    type,
    required: type === 'CHECKBOX' ? false : f.type === 'CHECKBOX' ? true : f.required,
    label: type === 'TEXT' ? f.label || '' : null,
    fontSize: isTextField(type) ? f.fontSize ?? null : null,
    fontMin: isTextField(type) ? f.fontMin ?? null : null,
    align: isTextField(type) ? f.align || 'left' : 'left',
    defaultValue: canPrefill(type) ? f.defaultValue ?? null : null,
    locked: canPrefill(type) ? !!f.locked : false,
    capturePolicy: isPrintField(type) ? f.capturePolicy ?? null : null,
  });

  return (
    <section className="props">
      <h4>Selected field <span className="muted small">page {f.page + 1}</span></h4>
      <div className="props-grid2">
        <label className="field-label">Type
          <select className="input" value={f.type} onChange={(e) => changeType(e.target.value)}>
            {Object.entries(FIELD_TYPES).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
          </select>
        </label>
        <label className="field-label">{isTpl ? 'Role' : 'Signer'}
          <select className="input" value={f.recipientKey} onChange={(e) => onChange({ recipientKey: e.target.value })}>
            {recipients.map((r) => <option key={r.key} value={r.key}>{r.name || '(unnamed)'}</option>)}
          </select>
        </label>
      </div>

      {canPrefill(f.type) && (
        <>
          <label className="field-label">Value
            <input
              ref={valueRef}
              className="input"
              value={f.defaultValue || ''}
              maxLength={500}
              placeholder="Leave empty for the signer to fill in"
              onChange={(e) => onChange({ defaultValue: e.target.value })}
            />
          </label>
          <VariablePalette value={f.defaultValue || ''} inputRef={valueRef} onChange={(v) => onChange({ defaultValue: v })} />
          <label className={`check ${f.defaultValue?.trim() ? '' : 'disabled'}`}>
            <input type="checkbox" disabled={!f.defaultValue?.trim()} checked={!!f.locked && !!f.defaultValue?.trim()} onChange={(e) => onChange({ locked: e.target.checked })} />
            Signer can't change this value
          </label>
          <p className="muted small tight">You can also double-click the field on the page to type in it.</p>
        </>
      )}
      {isPrintField(f.type) && (
        <>
          <label className="check">
            <input type="checkbox" checked={f.capturePolicy === 'scanner'} onChange={(e) => onChange({ capturePolicy: e.target.checked ? 'scanner' : null })} />
            Live fingerprint scanner only
          </label>
          <p className="muted small tight">
            {f.capturePolicy === 'scanner'
              ? 'The signer must capture this on a ZK9500 scanner through the SignDesk Connector; uploaded images are refused.'
              : 'The signer can use a scanner or upload an image.'}
          </p>
        </>
      )}
      {f.type === 'TEXT' && (
        <label className="field-label">Placeholder / label
          <input className="input" value={f.label || ''} maxLength={120} onChange={(e) => onChange({ label: e.target.value })} />
        </label>
      )}

      {isTextField(f.type) && (
        <div className="field-label">Font size (pt)
          <div className="font-size-row">
            <button type="button" className="btn small" aria-label="Smaller font" onClick={() => setSize((size ?? auto) - 1)} disabled={(size ?? auto) <= FONT_SIZE_MIN}>A−</button>
            <NumInput value={size} placeholder={`Auto (${auto})`} min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} step={0.5}
              onCommit={(v) => setSize(v)} aria-label="Font size in points" />
            <button type="button" className="btn small" aria-label="Larger font" onClick={() => setSize((size ?? auto) + 1)} disabled={(size ?? auto) >= FONT_SIZE_MAX}>A+</button>
            {size != null && <button type="button" className="btn small ghost" onClick={() => setSize(null)}>Auto</button>}
          </div>
          <span className="muted small">Auto fits the field height. Text longer than the field is shrunk to fit.</span>
        </div>
      )}

      {isTextField(f.type) && (
        <div className="props-grid2">
          <label className="field-label">Alignment
            <select className="input" value={f.align || 'left'} onChange={(e) => onChange({ align: e.target.value })}>
              {ALIGNMENTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          <div className="field-label">Shrink no smaller than (pt)
            <NumInput value={f.fontMin ?? null} placeholder={`${FONT_MIN_DEFAULT}`} min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} step={0.5}
              onCommit={(v) => onChange({ fontMin: v == null ? null : clamp(Math.round(v * 2) / 2, FONT_SIZE_MIN, FONT_SIZE_MAX) })}
              aria-label="Smallest font size in points" />
          </div>
        </div>
      )}
      {isTextField(f.type) && (
        <p className="muted small tight">
          Long text shrinks to fit, but never below this size &mdash; past that it overflows the field rather than becoming unreadable.
        </p>
      )}

      <div className="field-label">Position and size (pt)
        <div className="props-grid4">
          <label>X<NumInput value={roundPt(f.x * W)} min={0} step={1} onCommit={(v) => onChange({ x: clamp(v / W, 0, 1 - f.width) })} /></label>
          <label>Y<NumInput value={roundPt(f.y * H)} min={0} step={1} onCommit={(v) => onChange({ y: clamp(v / H, 0, 1 - f.height) })} /></label>
          <label>W<NumInput value={roundPt(f.width * W)} min={MIN_W_PT} step={1} onCommit={(v) => onChange({ width: clamp(v / W, minW, 1 - f.x) })} /></label>
          <label>H<NumInput value={roundPt(f.height * H)} min={MIN_H_PT} step={1} onCommit={(v) => onChange({ height: clamp(v / H, minH, 1 - f.y) })} /></label>
        </div>
      </div>

      {f.type !== 'CHECKBOX' && f.type !== 'DATE' && !(f.locked && f.defaultValue?.trim()) && (
        <label className="check"><input type="checkbox" checked={f.required} onChange={(e) => onChange({ required: e.target.checked })} /> Required</label>
      )}
      <div className="row gap wrap">
        <button type="button" className="btn small" onClick={onDuplicate} title="Ctrl+D">Duplicate</button>
        {pageCount > 1 && <button type="button" className="btn small" onClick={onCopyAll}>Copy to all pages</button>}
        <button type="button" className="btn small danger" onClick={onDelete} title="Delete key">Delete</button>
      </div>
    </section>
  );
}

/*
 * The proofs this agreement is meant to collect, as the author asked for them when they created
 * the template. Ticking one here records the intention; it does not prove anything on its own, so
 * the panel says plainly when a proof has been asked for and no field collects it yet.
 */
function BiometricRules({ rules, fields, onChange }) {
  const has = (types) => fields.some((f) => types.includes(f.type));
  const ROWS = [
    ['requireSig', 'E-Signature', ['SIGNATURE', 'INITIALS'], 'Place an E-Signature field'],
    ['requireThumb', 'Thumbprint Scan', ['THUMBPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'FINGERPRINT'], 'Place a Thumbprint Scan field'],
    ['requireLiveness', 'Photo Captured At Signing', ['PROFILE_PHOTO'], 'Place a Profile Photo field'],
  ];
  return (
    <section className="props rules-panel">
      <h4>Document Biometric Rules</h4>
      {ROWS.map(([key, label, types, todo]) => (
        <div key={key}>
          <label className="check">
            <input type="checkbox" checked={!!rules[key]} onChange={(e) => onChange({ ...rules, [key]: e.target.checked })} />
            {label}
          </label>
          {rules[key] && !has(types) && <p className="muted small tight warn-text">Asked for, but nothing collects it yet. {todo}.</p>}
        </div>
      ))}
      <p className="muted small tight">
        These are shown on the template card so people picking an agreement know what it asks for.
        Only a field that is actually filled in proves anything.
      </p>
    </section>
  );
}

/*
 * Writing the agreement itself, for a composed template. The sheet is A4-shaped so the line breaks
 * you see are roughly the ones the rendered PDF will have; the rendering is still done on the
 * server, and the Place Fields view shows that real PDF, never this approximation.
 */
function StudioText({ value, onChange, title, department, category, preview, onDone, busy, dirty, registerInsert }) {
  const areaRef = useRef(null);

  // The Dynamic Variables rail drops a name in here at the cursor, so one list of variables
  // serves both the words and the fields.
  useEffect(() => {
    registerInsert.current = (name) => {
      const el = areaRef.current;
      const token = `{{${name}}}`;
      const at = el && document.activeElement === el ? el.selectionStart : value.length;
      const end = el && document.activeElement === el ? el.selectionEnd : value.length;
      onChange((value.slice(0, at) + token + value.slice(end)).slice(0, 20000));
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(at + token.length, at + token.length);
      });
    };
    return () => { registerInsert.current = null; };
  }, [value, onChange, registerInsert]);
  const chip = [department, category].filter(Boolean).join(' · ');
  const shown = preview ? previewVariables(value, preview.values, { document_title: title }) : value;
  return (
    <div className="studio-text">
      <div className="studio-sheet">
        <div className="sheet-masthead">
          {chip && <span className="sheet-chip">{chip.toUpperCase()}</span>}
          <h3>{title || 'Untitled'}</h3>
        </div>
        {preview ? (
          <div className="sheet-body preview" aria-label={`The text as ${preview.label} will read it`}>{shown}</div>
        ) : (
          <textarea
            ref={areaRef}
            className="sheet-body"
            value={value}
            maxLength={20000}
            spellCheck
            placeholder="Write the agreement. Use {{employee_name}} and the other variables to name the person who signs it."
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
      <div className="studio-text-side">
        <h4>Writing This Agreement</h4>
        <p className="muted small tight">
          Click a variable in the Dynamic Variables list on the left to drop it in at the cursor. It is filled in from
          the signer&apos;s employee record when the agreement is assigned, so one text reads correctly for everyone.
          A variable with nothing behind it is removed rather than printed.
        </p>
        <p className="muted small tight">
          A blank line starts a new paragraph. A short line that does not end in a full stop is set as a heading.
        </p>
        {preview && <p className="muted small tight">Showing {preview.label}&apos;s details. Switch to Edit Vars to keep writing.</p>}
        <button type="button" className="btn primary block" onClick={onDone} disabled={busy}>
          {dirty ? 'Save & Place Fields →' : 'Place Fields →'}
        </button>
        <p className="muted small tight">Saving re-renders the page. Fields you have already placed stay where they are.</p>
      </div>
    </div>
  );
}
