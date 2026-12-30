import { useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';
import { TypeSelect } from './DocumentTypes.jsx';
import { api } from '../api.js';

/*
 * Create a department template. Two ways in, because both are real:
 *   - Write it here. SignDesk renders the page from the text, and the studio opens on it.
 *   - Upload a PDF somebody already made, and place fields on that.
 * The biometric proofs are what the author is asking this agreement to collect. They are recorded
 * on the template and turned into fields in the studio; ticking one here does not by itself prove
 * anything, and nothing is claimed about a signer until a field is actually filled in.
 */
const PROOFS = [
  ['requireSig', 'Electronic Signature', 'A drawn or typed signature on the page.'],
  ['requireThumb', 'Thumbprint Scan', 'A thumbprint, captured by the connected scanner where one is set up.'],
  ['requireLiveness', 'Photo Captured At Signing', 'A photo taken by the camera at the moment of signing, not an upload.'],
];

export default function NewTemplateDialog({ onCreate, onUpload, onClose }) {
  const [mode, setMode] = useState('write');
  const [title, setTitle] = useState('');
  const [department, setDepartment] = useState('');
  const [category, setCategory] = useState('Agreement');
  const [typeId, setTypeId] = useState(null);
  const [proofs, setProofs] = useState({ requireSig: true, requireThumb: true, requireLiveness: false });
  const [departments, setDepartments] = useState([]);
  const [file, setFile] = useState(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef(null);

  useEffect(() => { api('/templates/departments').then((d) => setDepartments(d.departments)).catch(() => {}); }, []);

  const isPdf = (f) => f && (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
  const chooseFile = (f) => {
    if (!f) return;
    if (!isPdf(f)) { setError('Please choose a PDF file'); return; }
    setError('');
    setFile(f);
    if (!title.trim()) setTitle(f.name.replace(/\.pdf$/i, ''));
  };

  const missing = !title.trim() ? 'Give the template a title'
    : !typeId ? 'Choose the agreement type'
      : mode === 'upload' && !file ? 'Choose a PDF file' : '';

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      if (mode === 'upload') await onUpload({ file, typeId, title: title.trim() });
      else {
        await onCreate({
          title: title.trim(),
          department: department.trim() || null,
          category: category.trim() || null,
          typeId,
          ...proofs,
        });
      }
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <Modal title="Create New Department Template" onClose={busy ? undefined : onClose} footer={<>
      {missing && <span className="muted small">{missing}</span>}
      <div className="spacer" />
      <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
      <button type="button" className="btn primary" onClick={submit} disabled={busy || !!missing}>
        {busy ? 'Creating…' : mode === 'upload' ? 'Upload & Open Studio' : 'Create & Open Studio'}
      </button>
    </>}>
      <div className="segmented full">
        <button type="button" className={mode === 'write' ? 'active' : ''} onClick={() => setMode('write')}>Write it here</button>
        <button type="button" className={mode === 'upload' ? 'active' : ''} onClick={() => setMode('upload')}>Upload a PDF</button>
      </div>

      <label className="field-label">Template Title
        <input className="input" autoFocus value={title} maxLength={200} placeholder="e.g., Data Privacy Addendum"
          onChange={(e) => setTitle(e.target.value)} />
      </label>

      <div className="field-row">
        <label className="field-label">Department
          <input className="input" list="tpl-departments" value={department} maxLength={120} placeholder="e.g., Engineering"
            onChange={(e) => setDepartment(e.target.value)} />
          <datalist id="tpl-departments">{departments.map((d) => <option key={d} value={d} />)}</datalist>
        </label>
        <label className="field-label">Category
          <input className="input" value={category} maxLength={80} placeholder="Agreement" onChange={(e) => setCategory(e.target.value)} />
        </label>
      </div>

      <label className="field-label">Agreement Type
        <TypeSelect value={typeId} onChange={setTypeId} emptyLabel="Choose a type…" />
      </label>

      {mode === 'upload' ? (
        <div className="field-label">PDF File
          <div className={`dropzone compact ${over ? 'over' : ''}`} role="button" tabIndex={0}
            onClick={() => fileRef.current?.click()}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); chooseFile(e.dataTransfer.files?.[0]); }}>
            {file ? <><b>📄 {file.name}</b> <span className="link small">Change</span></> : <>Drop a PDF here or <span className="link">browse</span></>}
          </div>
          <input ref={fileRef} type="file" accept="application/pdf" hidden
            onChange={(e) => { chooseFile(e.target.files?.[0]); e.target.value = ''; }} />
        </div>
      ) : (
        <div className="proof-panel">
          <div className="proof-head">Required Biometric Proofs</div>
          {PROOFS.map(([key, label, note]) => (
            <label key={key} className="proof-row">
              <input type="checkbox" checked={proofs[key]} onChange={(e) => setProofs({ ...proofs, [key]: e.target.checked })} />
              <span>
                <b>{label}</b>
                <span className="muted small">{note}</span>
              </span>
            </label>
          ))}
          <p className="muted small proof-foot">
            The studio opens on a draft you can rewrite, and tells you if a proof you asked for has no field collecting it yet.
          </p>
        </div>
      )}

      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}
