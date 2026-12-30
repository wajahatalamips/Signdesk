import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import Modal from '../components/Modal.jsx';
import ShareModal from '../components/ShareModal.jsx';
import { useAuth } from '../auth.jsx';
import { useNavCount } from '../components/Layout.jsx';
import { TypeFilter, TypeBadge, matchesType } from '../components/DocumentTypes.jsx';
import NewTemplateDialog from '../components/NewTemplateDialog.jsx';

/** The first couple of lines of a template, for the card: its description, or the words themselves. */
function excerpt(t) {
  const text = (t.description || t.body || '').replace(/\s+/g, ' ').trim();
  if (text) return text;
  return t.kind === 'composed' ? 'No text yet — open the studio to write it.' : 'An uploaded PDF with no description.';
}

/** What this agreement is meant to collect, as the author ticked it when they created the template. */
function proofChips(t) {
  return [
    t.requireLiveness && ['liveness', 'Photo At Signing'],
    t.requireThumb && ['thumb', 'Thumbprint'],
    t.requireSig && ['sig', 'E-Sign'],
  ].filter(Boolean);
}

export default function Templates() {
  const { can } = useAuth();
  const [sharing, setSharing] = useState(null);
  const [templates, setTemplates] = useState(null);
  const [tab, setTab] = useState('mine');
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const nav = useNavigate();
  // The dashboard's "New Template" button links straight here with the dialog already open.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (params.get('new') !== '1') return;
    setCreating(true);
    setParams({}, { replace: true });
  }, [params, setParams]);

  const reload = () => api('/templates').then((d) => setTemplates(d.templates)).catch((e) => setError(e.message));
  useEffect(() => { reload(); }, []);

  // Errors are shown in the dialog, which stays open so they can be fixed.
  const upload = async ({ file, typeId, title }) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('typeId', typeId);
    fd.append('title', title);
    const d = await api('/templates', { method: 'POST', body: fd });
    nav(`/templates/${d.template.id}/edit`);
  };
  const create = async (body) => {
    const d = await api('/templates', { method: 'POST', body: { kind: 'composed', ...body } });
    nav(`/templates/${d.template.id}/edit`);
  };

  const duplicate = async (t) => {
    setError('');
    try {
      const d = await api(`/templates/${t.id}/duplicate`, { method: 'POST' });
      nav(`/templates/${d.template.id}/edit`);
    } catch (e) { setError(e.message); }
  };

  const remove = async () => {
    try {
      await api(`/templates/${confirmDelete.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      reload();
    } catch (e) { setError(e.message); setConfirmDelete(null); }
  };

  const mine = (templates || []).filter((t) => t.isOwner);
  const sharedWithMe = (templates || []).filter((t) => !t.isOwner);
  useNavCount('templates', templates ? templates.length : undefined);
  const inTab = tab === 'mine' ? mine : sharedWithMe;
  // The department filter is built from the templates on screen, so it never offers an empty choice.
  const departments = [...new Set(inTab.map((t) => t.department).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const list = inTab
    .filter((t) => matchesType(typeFilter, t.typeId))
    .filter((t) => !dept || t.department === dept)
    .filter((t) => !search || `${t.title} ${t.description || ''} ${t.body || ''} ${t.department || ''} ${t.category || ''}`
      .toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="page">
      <div className="page-intro">
        <div>
          <h2>Department Document Templates</h2>
          <p className="muted">Write a reusable agreement per department, place the fields once, and assign it to employees.</p>
        </div>
        {can('templates.create') && (
          <button type="button" className="btn primary" onClick={() => setCreating(true)}>+ Create New Template</button>
        )}
      </div>
      {creating && <NewTemplateDialog onCreate={create} onUpload={upload} onClose={() => setCreating(false)} />}

      {error && <div className="alert error">{error}</div>}

      <div className="filter-card">
        <div className="segmented">
          <button type="button" className={tab === 'mine' ? 'active' : ''} onClick={() => setTab('mine')}>My Templates ({mine.length})</button>
          <button type="button" className={tab === 'shared' ? 'active' : ''} onClick={() => setTab('shared')}>Shared With Me ({sharedWithMe.length})</button>
        </div>
        <div className="filter-row">
          <div className="pill-filters" role="group" aria-label="Filter by department">
            <button type="button" className={`pill-filter ${dept === '' ? 'active' : ''}`} onClick={() => setDept('')}>All</button>
            {departments.map((d) => (
              <button key={d} type="button" className={`pill-filter ${dept === d ? 'active' : ''}`} onClick={() => setDept(d)}>{d}</button>
            ))}
          </div>
          <div className="filter-end">
            <TypeFilter value={typeFilter} onChange={setTypeFilter} />
            <input className="input search" placeholder="Search templates..." value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
      </div>

      {templates === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : list.length === 0 ? (
        <div className="empty">
          {search || typeFilter || dept ? 'No templates match.' : tab === 'mine'
            ? (can('templates.create')
              ? <>No templates yet. Use <b>Create New Template</b> to write one here, or upload a PDF you already have.</>
              : "Your role can't create templates. Templates others share with you appear under Shared With Me.")
            : 'Nobody has shared a template with you yet.'}
        </div>
      ) : (
        <div className="tpl-grid">
          {list.map((t) => (
            <article key={t.id} className="tpl-card">
              <header className="tpl-card-head">
                <div className="tpl-chips">
                  {t.department
                    ? <span className="dept-chip">{t.department}</span>
                    : <span className="dept-chip muted-chip">No department</span>}
                  {t.category && <span className="cat-chip">{t.category}</span>}
                </div>
                <span className="tpl-version" title={`Revision ${t.version} of this template's words, roles and fields`}>v{t.version}</span>
              </header>

              <h3 className="tpl-title">
                {t.access.can.edit ? <Link to={`/templates/${t.id}/edit`}>{t.title}</Link> : t.title}
              </h3>
              <p className="tpl-excerpt">{excerpt(t)}</p>

              <div className="tpl-proofs">
                {proofChips(t).map(([key, label]) => <span key={key} className={`proof-chip ${key}`}>{label}</span>)}
                {proofChips(t).length === 0 && <span className="muted small">No proofs required</span>}
              </div>

              <div className="tpl-meta">
                <TypeBadge typeId={t.typeId} />
                <span className="muted small">{t.roleCount} role{t.roleCount === 1 ? '' : 's'} · {t.fieldCount} field{t.fieldCount === 1 ? '' : 's'}</span>
                <span className="muted small">Used {t.useCount}×</span>
                {t.shared && t.isOwner && <span className="badge status-sent">Everyone</span>}
                {!t.isOwner && <span className="muted small">by {t.ownerName}</span>}
              </div>

              <div className="tpl-actions">
                {t.access.can.edit
                  ? <Link className="btn primary grow" to={`/templates/${t.id}/edit`}>Edit in Studio</Link>
                  : <span className="muted small grow">You can use this template but not change it.</span>}
                {t.access.can.use && <Link className="btn" to={`/templates/${t.id}/use`}>Assign</Link>}
              </div>

              <div className="tpl-more">
                {t.access.can.use && can('documents.send') && <Link to={`/templates/${t.id}/bulk`}>Bulk assign</Link>}
                {t.access.can.share && <button type="button" className="linkish" onClick={() => setSharing(t)}>Share</button>}
                {t.access.can.duplicate && <button type="button" className="linkish" onClick={() => duplicate(t)} title="Make your own editable copy">Duplicate</button>}
                {t.access.can.delete && <button type="button" className="linkish danger" onClick={() => setConfirmDelete(t)}>Delete</button>}
              </div>
            </article>
          ))}
        </div>
      )}

      {sharing && <ShareModal kind="template" id={sharing.id} title={sharing.title} onClose={() => setSharing(null)} onSaved={reload} />}
      {confirmDelete && (
        <Modal
          title="Delete template?"
          onClose={() => setConfirmDelete(null)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => setConfirmDelete(null)}>Cancel</button>
              <button type="button" className="btn danger" onClick={remove}>Delete template</button>
            </>
          )}
        >
          <p>Delete <b>{confirmDelete.title}</b>? Signing requests already created from it are not affected.</p>
          {confirmDelete.shared && <p className="warn-text">This template is shared, so other users will no longer be able to use it.</p>}
        </Modal>
      )}
    </div>
  );
}
