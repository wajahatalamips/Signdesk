import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';

/*
 * Document types (Employee Agreement, NDA, ...) shared by templates ("Documents") and signing requests.
 * One cached list for the whole app; adding or renaming a type refreshes every component using it.
 */
let cache = null;
let pending = null;
const listeners = new Set();

export function refreshDocumentTypes() {
  pending = api('/document-types')
    .then((d) => { cache = d.types; listeners.forEach((fn) => fn(cache)); return cache; })
    .catch(() => cache || [])
    .finally(() => { pending = null; });
  return pending;
}

export function useDocumentTypes() {
  const [types, setTypes] = useState(cache);
  useEffect(() => {
    listeners.add(setTypes);
    if (!cache && !pending) refreshDocumentTypes();
    return () => { listeners.delete(setTypes); };
  }, []);
  return types || [];
}

export const typeName = (types, id) => types.find((t) => t.id === id)?.name ?? null;

const ADD = '__add__';

/** Pick a type, or add a missing one on the spot (people who create documents or templates may add types). */
export function TypeSelect({ value, onChange, disabled, className = 'input', emptyLabel = 'No type' }) {
  const { canAny } = useAuth();
  const types = useDocumentTypes();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mayAdd = canAny('documents.create', 'documents.create_from_template', 'templates.create', 'employees.manage', 'document_types.manage');

  const add = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const d = await api('/document-types', { method: 'POST', body: { name: name.trim() } });
      await refreshDocumentTypes();
      onChange(d.type.id);
      setAdding(false);
      setName('');
    } catch (e) {
      setError(e.body?.details?.[0]?.message || e.message);
    } finally {
      setBusy(false);
    }
  };

  if (adding) {
    return (
      <div className="type-add">
        <div className="row gap">
          <input className="input" placeholder="New type, e.g. Lease Agreement" value={name} maxLength={80} autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); add(); }
              if (e.key === 'Escape') { e.preventDefault(); setAdding(false); }
            }} />
          <button type="button" className="btn small primary" onClick={add} disabled={busy || !name.trim()}>Add</button>
          <button type="button" className="btn small ghost" onClick={() => { setAdding(false); setError(''); }}>Cancel</button>
        </div>
        {error && <div className="warn-text small">{error}</div>}
      </div>
    );
  }

  return (
    <select className={className} value={value || ''} disabled={disabled}
      onChange={(e) => (e.target.value === ADD ? setAdding(true) : onChange(e.target.value || null))}>
      <option value="">{emptyLabel}</option>
      {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      {mayAdd && <option value={ADD}>+ Add a new type…</option>}
    </select>
  );
}

/** Filter a list by type: '' = all, 'none' = without a type, or a type id. */
export function TypeFilter({ value, onChange }) {
  const types = useDocumentTypes();
  return (
    <select className="input compact" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Filter by type">
      <option value="">All types</option>
      {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      <option value="none">No type</option>
    </select>
  );
}

export const matchesType = (filter, typeId) => !filter || (filter === 'none' ? !typeId : typeId === filter);

export function TypeBadge({ typeId }) {
  const types = useDocumentTypes();
  const name = typeName(types, typeId);
  return name ? <span className="badge type-badge">{name}</span> : null;
}
