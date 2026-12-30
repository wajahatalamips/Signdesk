import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, downloadFile, fetchArrayBuffer } from '../api.js';
import PdfViewer from '../components/PdfViewer.jsx';
import Modal from '../components/Modal.jsx';
import ShareModal from '../components/ShareModal.jsx';
import { StatusBadge } from '../components/Layout.jsx';
import { STATUS_LABEL, FIELD_TYPES, isPrintField } from '../fields.js';
import { useAuth } from '../auth.jsx';
import { TypeSelect, TypeBadge } from '../components/DocumentTypes.jsx';

export default function DocumentDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const { canAny } = useAuth();
  const [data, setData] = useState(null);
  const [audit, setAudit] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('signers');
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');

  const refresh = useCallback(async () => {
    try {
      const d = await api(`/documents/${id}`);
      if (d.document.status === 'DRAFT' && d.access.can.edit) return nav(`/documents/${id}/edit`, { replace: true });
      setData(d);
      setAudit(await api(`/documents/${id}/audit`));
    } catch (e) {
      setError(e.message);
    }
  }, [id, nav]);

  useEffect(() => { refresh(); }, [refresh]);

  // Poll while waiting for signatures so the page updates on its own.
  useEffect(() => {
    if (data?.document.status !== 'SENT') return;
    const t = setInterval(refresh, 15000);
    return () => clearInterval(t);
  }, [data?.document.status, refresh]);

  const hasFinal = data?.document.hasFinal;
  const load = useCallback(
    () => fetchArrayBuffer(`/documents/${id}/file${hasFinal ? '?version=final' : ''}`),
    [id, hasFinal],
  );

  const copy = async (text, key) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(''), 1800);
  };

  const run = async (fn) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      setConfirm(null);
      await refresh();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className="page">{error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>}</div>;
  const { document: doc, recipients, fields, owner, team, employee, access } = data;
  const may = access.can;
  const canSetType = ['edit', 'manage'].includes(access.level) && canAny('documents.edit', 'documents.send');
  const setType = async (typeId) => {
    try { setData(await api(`/documents/${doc.id}/type`, { method: 'PUT', body: { typeId } })); } catch (e) { setError(e.message); }
  };
  const VIA = {
    share: 'shared with you',
    team: `a document of your team${team ? ` ${team.name}` : ''}`,
    org: 'organisation-wide access; opening it is recorded in the activity log',
  };
  const signed = recipients.filter((r) => r.status === 'SIGNED').length;
  const allSignedButNotSealed = doc.status === 'SENT' && signed === recipients.length;

  return (
    <div className="detail">
      <div className="detail-main">
        <PdfViewer load={load} />
      </div>
      <aside className="detail-side">
        <Link to="/" className="small">← Signing Requests</Link>
        {!access.isOwner && (
          <div className="alert info small">
            <b>{may.send || may.void || may.delete || may.share ? `You can ${access.level}` : 'View only'}</b>
            {' '}({VIA[access.via]}). Owned by {owner?.name} &lt;{owner?.email}&gt;.
          </div>
        )}
        <h2 className="detail-title">{doc.title}</h2>
        {doc.templateTitle && (
          <div className="muted small">From document{' '}
            {doc.templateId ? <Link to={`/templates/${doc.templateId}/use`}>{doc.templateTitle}</Link> : <>{doc.templateTitle} (deleted)</>}
            {doc.templateVersion != null && <span className="tpl-version" title="The revision of that document this request was created from">v{doc.templateVersion}</span>}
          </div>
        )}
        <div className="row gap wrap">
          <StatusBadge status={doc.status} label={STATUS_LABEL[doc.status]} />
          <span className="muted small">{signed} of {recipients.length} signed</span>
        </div>
        <div className="progress"><div style={{ width: `${(signed / Math.max(1, recipients.length)) * 100}%` }} /></div>

        {error && <div className="alert error">{error}</div>}

        <div className="row gap wrap">
          {doc.status === 'DRAFT' && may.send && (
            <button type="button" className="btn primary" disabled={busy} onClick={() => run(() => api(`/documents/${id}/send`, { method: 'POST' }))}>Create signing links</button>
          )}
          {doc.hasFinal && may.download && (
            <button type="button" className="btn primary" onClick={() => downloadFile(`/documents/${id}/file?version=final&download=1`).then(refresh)}>
              Download signed PDF
            </button>
          )}
          {may.download && <button type="button" className="btn" onClick={() => downloadFile(`/documents/${id}/file?download=1`)}>Original</button>}
          {may.share && <button type="button" className="btn" onClick={() => setConfirm('share')}>Share</button>}
          {may.send && allSignedButNotSealed && (
            <button type="button" className="btn" disabled={busy} onClick={() => run(() => api(`/documents/${id}/finalize`, { method: 'POST' }))}>Retry sealing</button>
          )}
          {may.void && <button type="button" className="btn danger ghost" onClick={() => setConfirm('void')}>Void</button>}
          {may.saveAsTemplate && (
            <button type="button" className="btn ghost" disabled={busy} title="Reuse this PDF and field layout for other people"
              onClick={async () => {
                setBusy(true);
                try { const t = await api(`/templates/from-document/${id}`, { method: 'POST' }); nav(`/templates/${t.template.id}/edit`); }
                catch (e) { setError(e.message); setBusy(false); }
              }}>Save to Documents</button>
          )}
          {may.delete && <button type="button" className="btn danger ghost" onClick={() => setConfirm('delete')}>Delete</button>}
        </div>

        <div className="tabs">
          <button type="button" className={tab === 'signers' ? 'active' : ''} onClick={() => setTab('signers')}>Signers</button>
          <button type="button" className={tab === 'audit' ? 'active' : ''} onClick={() => setTab('audit')}>Audit trail</button>
          <button type="button" className={tab === 'info' ? 'active' : ''} onClick={() => setTab('info')}>Details</button>
        </div>

        {tab === 'signers' && (
          <div className="signer-cards">
            {may.send && doc.status === 'SENT' && <p className="muted small">Share each link only with that person. Anyone with a link can sign as that signer{recipients.some((r) => r.hasAccessCode) ? ' (unless they also need an access code)' : ''}.</p>}
            {recipients.map((r, i) => {
              const theirs = fields.filter((f) => f.recipientId === r.id);
              const images = theirs.filter((f) => f.hasImage);
              return (
                <div key={r.id} className="signer-card" style={{ '--rc': r.color }}>
                  <div className="row gap">
                    <span className="dot" />
                    <div className="grow">
                      <div><b>{doc.signingOrder ? `${i + 1}. ` : ''}{r.name}</b>{r.roleName && <span className='muted small'> · {r.roleName}</span>}</div>
                      {r.email && <div className="muted small">{r.email}</div>}
                    </div>
                    <StatusBadge status={r.status} label={STATUS_LABEL[r.status]} />
                  </div>
                  {r.signedAt && <div className="muted small">Signed {new Date(r.signedAt).toLocaleString()}</div>}
                  {r.declineReason && <div className="alert warn small">Declined: {r.declineReason}</div>}
                  {r.hasAccessCode && <div className="muted small">🔒 Access code required</div>}
                  {r.employee && <div className="muted small">🪪 Employee{r.employee.code ? ` ${r.employee.code}` : ''}</div>}
                  {r.signerAppOnly && doc.status === 'SENT' && ['PENDING', 'VIEWED'].includes(r.status) && (
                    <div className="muted small">Employee signer — they can use the link below in a browser (e.g. with the ZK9500 on a PC) or sign in the SignDesk Signer app after staff unlock.</div>
                  )}
                  {r.link && doc.status === 'SENT' && ['PENDING', 'VIEWED'].includes(r.status) && (
                    <div className="link-box">
                      <input className="input" readOnly value={r.link} onFocus={(e) => e.target.select()} />
                      <button type="button" className="btn small" onClick={() => copy(r.link, r.id)}>{copied === r.id ? 'Copied' : 'Copy'}</button>
                      {may.send && <button type="button" className="btn small ghost" title="Make a new link; the old one stops working" onClick={() => setConfirm({ regen: r })}>New link</button>}
                    </div>
                  )}
                  {images.length > 0 && (
                    <div className="captures">
                      {images.map((f) => (
                        <figure key={f.id}>
                          <AuthedImage src={`/documents/${id}/fields/${f.id}/image`} alt={f.type} />
                          <figcaption className="small muted">
                            {FIELD_TYPES[f.type]?.label ?? f.type}
                            {isPrintField(f.type) && f.meta?.device ? ` · ${f.meta.device}` : ''}
                            {isPrintField(f.type) && f.meta?.quality != null ? ` · Q${f.meta.quality}` : ''}
                          </figcaption>
                        </figure>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tab === 'audit' && audit && (
          <div>
            <div className={`alert ${audit.integrity.valid ? 'success' : 'error'} small`}>
              {audit.integrity.valid ? '✓ Audit trail intact: every entry is chained to the one before it.' : `⚠ The audit trail was altered (entry ${audit.integrity.brokenAt}).`}
            </div>
            {audit.seal && (
              <div className={`alert ${audit.seal.valid && audit.seal.sha256Matches ? 'success' : 'error'} small`}>
                {audit.seal.valid && audit.seal.sha256Matches
                  ? `✓ Signed PDF verified: the digital seal${audit.seal.signer ? ` (${audit.seal.signer})` : ''} covers the whole file, and the file hasn't changed since it was sealed.`
                  : `⚠ The signed PDF failed verification: ${!audit.seal.sha256Matches ? 'the stored file differs from the one that was sealed' : audit.seal.reason || 'the seal is not valid'}.`}
              </div>
            )}
            <ol className="timeline">
              {audit.events.map((e) => (
                <li key={e.id}>
                  <div><b>{e.action}</b></div>
                  <div className="small">{e.actor}</div>
                  {e.details?.imageSha256 && (
                    <div className="small">
                      Scanner {e.details.device}{e.details.serial ? ` (serial ${e.details.serial})` : ''} · {e.details.width} × {e.details.height} px
                      {' '}· image SHA-256 <span className="mono" title={e.details.imageSha256}>{e.details.imageSha256.slice(0, 16)}…</span>
                    </div>
                  )}
                  {e.details?.thumbprints?.filter((t) => t.method === 'scanner').map((t) => (
                    <div key={t.biometricSessionId} className="small">
                      {(FIELD_TYPES[t.type]?.label || 'Thumbprint')} captured live on {t.device}{t.serial ? ` (serial ${t.serial})` : ''}
                    </div>
                  ))}
                  {e.details?.signerApp && (
                    <div className="small">In the signer app, unlocked by <b>{e.details.signerApp.unlockedBy?.name}</b>{e.details.signerApp.employee ? ` · employee ${e.details.signerApp.employee.code}` : ''}</div>
                  )}
                  <div className="muted small">{new Date(e.createdAt).toLocaleString()}{e.ip ? ` · ${e.ip}` : ''}</div>
                </li>
              ))}
            </ol>
          </div>
        )}

        {tab === 'info' && (
          <dl className="info">
            <dt>Owner</dt><dd>{owner?.name} <span className="muted small">{owner?.email}</span></dd>
            <dt>Type</dt><dd>{canSetType ? <TypeSelect className="input compact" value={doc.typeId} onChange={setType} /> : doc.typeId ? <TypeBadge typeId={doc.typeId} /> : <span className="muted">None</span>}</dd>
            <dt>Team</dt><dd>{team?.name || <span className="muted">None</span>}</dd>
            {employee && <><dt>Employee</dt><dd><Link to="/employees">{employee.fullName} ({employee.employeeCode})</Link></dd></>}
            <dt>Your access</dt><dd>{access.isOwner ? 'Owner' : access.level}</dd>
            <dt>Document ID</dt><dd className="mono">{doc.id}</dd>
            <dt>Pages</dt><dd>{doc.pageCount}</dd>
            <dt>Created</dt><dd>{new Date(doc.createdAt).toLocaleString()}</dd>
            {doc.sentAt && <><dt>Links created</dt><dd>{new Date(doc.sentAt).toLocaleString()}</dd></>}
            {doc.completedAt && doc.status === 'COMPLETED' && <><dt>Completed</dt><dd>{new Date(doc.completedAt).toLocaleString()}</dd></>}
            <dt>Original SHA-256</dt><dd className="mono">{doc.originalSha256}</dd>
            {doc.finalSha256 && <><dt>Signed PDF SHA-256</dt><dd className="mono">{doc.finalSha256}</dd></>}
          </dl>
        )}
      </aside>

      {confirm === 'share' && (
        <ShareModal kind="document" id={id} title={doc.title} owner={owner} onClose={() => setConfirm(null)} onSaved={refresh} />
      )}
      {confirm === 'void' && (
        <Modal title="Void this document?" onClose={() => setConfirm(null)} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className="btn danger" disabled={busy} onClick={() => run(() => api(`/documents/${id}/void`, { method: 'POST', body: {} }))}>Void document</button>
          </>
        )}>
          <p>All signing links stop working. Signatures already collected stay in the audit trail. This cannot be undone.</p>
        </Modal>
      )}
      {confirm === 'delete' && (
        <Modal title="Delete this document?" onClose={() => setConfirm(null)} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className="btn danger" disabled={busy} onClick={async () => {
              setBusy(true);
              try { await api(`/documents/${id}`, { method: 'DELETE' }); nav('/'); } catch (e) { setError(e.message); setBusy(false); setConfirm(null); }
            }}>Delete permanently</button>
          </>
        )}>
          <p>This permanently removes the document, all signatures, thumbprints and the audit trail.</p>
        </Modal>
      )}
      {confirm?.regen && (
        <Modal title={`New link for ${confirm.regen.name}?`} onClose={() => setConfirm(null)} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className="btn primary" disabled={busy} onClick={() => run(() => api(`/documents/${id}/recipients/${confirm.regen.id}/regenerate-link`, { method: 'POST' }))}>Create new link</button>
          </>
        )}>
          <p>The current link stops working immediately. Use this if the link was sent to the wrong person.</p>
        </Modal>
      )}
    </div>
  );
}

function AuthedImage({ src, alt }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let u;
    api(src, { raw: true }).then((r) => r.blob()).then((b) => { u = URL.createObjectURL(b); setUrl(u); }).catch(() => {});
    return () => u && URL.revokeObjectURL(u);
  }, [src]);
  return url ? <img src={url} alt={alt} /> : <div className="img-ph" />;
}
