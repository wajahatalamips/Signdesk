import { useRef, useState } from 'react';
import Modal from './Modal.jsx';
import { TypeSelect } from './DocumentTypes.jsx';

const isPdf = (f) => f && (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
const titleFrom = (f) => (f ? f.name.replace(/\.pdf$/i, '') : '');

/**
 * Upload a PDF as a document of a chosen type (Employee Agreement, NDA, ...).
 * The type is required, so every uploaded document is filed under an agreement type.
 * onUpload({ file, typeId, title }) does the upload; it may throw, and the message is shown here.
 */
export default function NewDocumentDialog({ heading = 'New document', action = 'Upload', initialFile = null, onUpload, onClose }) {
  const [file, setFile] = useState(isPdf(initialFile) ? initialFile : null);
  const [typeId, setTypeId] = useState(null);
  const [title, setTitle] = useState(titleFrom(isPdf(initialFile) ? initialFile : null));
  const [titleEdited, setTitleEdited] = useState(false);
  const [error, setError] = useState(initialFile && !isPdf(initialFile) ? 'Please choose a PDF file' : '');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const inputRef = useRef(null);

  const choose = (f) => {
    if (!f) return;
    if (!isPdf(f)) { setError('Please choose a PDF file'); return; }
    setError('');
    setFile(f);
    if (!titleEdited) setTitle(titleFrom(f));
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await onUpload({ file, typeId, title: title.trim() || titleFrom(file) });
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const missing = !typeId ? 'Choose the agreement type' : !file ? 'Choose a PDF file' : '';

  return (
    <Modal title={heading} onClose={busy ? undefined : onClose} footer={<>
      {missing && <span className="muted small">{missing}</span>}
      <div className="spacer" />
      <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
      <button type="button" className="btn primary" onClick={submit} disabled={busy || !!missing}>{busy ? 'Uploading…' : action}</button>
    </>}>
      <label className="field-label">Agreement type
        <TypeSelect value={typeId} onChange={setTypeId} emptyLabel="Choose a type…" />
      </label>

      <div className="field-label">PDF file
        <div className={`dropzone compact ${over ? 'over' : ''}`} role="button" tabIndex={0}
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); choose(e.dataTransfer.files?.[0]); }}>
          {file ? <><b>📄 {file.name}</b> <span className="link small">Change</span></> : <>Drop a PDF here or <span className="link">browse</span></>}
        </div>
        <input ref={inputRef} type="file" accept="application/pdf" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} />
      </div>

      <label className="field-label">Title
        <input className="input" value={title} maxLength={200} placeholder="Taken from the file name"
          onChange={(e) => { setTitle(e.target.value); setTitleEdited(true); }} />
      </label>

      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}
