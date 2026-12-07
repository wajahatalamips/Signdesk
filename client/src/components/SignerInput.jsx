import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';

/**
 * Name + email for one signer, with search in the user's contacts.
 * value: { name, email, contactId, saveToContacts, accessCode }
 */
export default function SignerInput({ value, onChange, showAccessCode = true }) {
  const { can } = useAuth();
  const contacts = can('contacts.manage');
  const [matches, setMatches] = useState([]);
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const term = value.contactId || !contacts ? '' : (value.name || value.email || '').trim();

  useEffect(() => {
    if (!term) { setMatches([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      api(`/contacts?q=${encodeURIComponent(term)}&limit=8`)
        .then((d) => { if (!cancelled) { setMatches(d.contacts); setHi(0); } })
        .catch(() => {});
    }, 150);
    return () => { cancelled = true; clearTimeout(t); };
  }, [term]);

  // Typing in name/email unlinks a picked contact.
  const edit = (patch) => onChange({ ...value, ...patch, contactId: null });
  const pick = (c) => { onChange({ ...value, name: c.name, email: c.email, contactId: c.id }); setOpen(false); };
  const onKey = (e) => {
    if (!open || !matches.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => (h + 1) % matches.length); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => (h - 1 + matches.length) % matches.length); }
    if (e.key === 'Enter') { e.preventDefault(); pick(matches[hi]); }
    if (e.key === 'Escape') setOpen(false);
  };

  return (
    <div className="signer-input" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <div className="combo">
        <input className="input" placeholder={contacts ? 'Name, or search contacts' : 'Name'} value={value.name} maxLength={120}
          onChange={(e) => { edit({ name: e.target.value }); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={onKey} />
        {open && matches.length > 0 && (
          <ul className="combo-list" role="listbox">
            {matches.map((c, i) => (
              <li key={c.id} role="option" aria-selected={i === hi}>
                <button type="button" className={i === hi ? 'hi' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(c)}>
                  <b>{c.name}</b> <span className="muted small">{c.email}{c.company ? ` · ${c.company}` : ''}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <input className="input" placeholder="Email (optional)" type="email" value={value.email}
        onChange={(e) => { edit({ email: e.target.value }); setOpen(true); }} onKeyDown={onKey} />
      {showAccessCode && (
        <input className="input" placeholder="Access code (optional)" value={value.accessCode || ''} maxLength={64}
          onChange={(e) => onChange({ ...value, accessCode: e.target.value })} />
      )}
      <div className="row gap small">
        {value.contactId ? <span className="muted">👤 From your contacts</span> : contacts && value.email.trim() && (
          <label className="check"><input type="checkbox" checked={value.saveToContacts !== false}
            onChange={(e) => onChange({ ...value, saveToContacts: e.target.checked })} /> Save to my contacts</label>
        )}
      </div>
    </div>
  );
}

export const emptySigner = () => ({ name: '', email: '', contactId: null, saveToContacts: true, accessCode: '' });

/** Shape a SignerInput value for the API. */
export const signerPayload = (roleId, v) => ({
  roleId,
  name: v.name.trim(),
  email: v.email.trim() || null,
  ...(v.contactId ? { contactId: v.contactId } : {}),
  saveToContacts: v.saveToContacts !== false,
  ...(v.accessCode?.trim() ? { accessCode: v.accessCode.trim() } : {}),
});
