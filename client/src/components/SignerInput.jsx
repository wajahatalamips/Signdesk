import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { searchEmployees, employeeLabel, employeeNote, EMPLOYEE_LOOKUP_PERMISSIONS } from '../lib/employees.js';

/**
 * Name + email for one signer, with search in the user's contacts and the employee list.
 * value: { name, email, contactId, saveToContacts, accessCode, employeeId, employeeCode }
 * An employee picked here signs only in the SignDesk Signer app (no email, link or access code).
 */
export default function SignerInput({ value, onChange, showAccessCode = true }) {
  const { can } = useAuth();
  const contacts = can('contacts.manage');
  const employees = EMPLOYEE_LOOKUP_PERMISSIONS.some((k) => can(k));
  const [matches, setMatches] = useState([]);           // [{ contact }] and [{ employee }]
  const [note, setNote] = useState(null);               // what the employee search found, e.g. "No employee matches …"
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const picked = !!(value.contactId || value.employeeId);
  const term = picked ? '' : (value.name || value.email || '').trim();
  // Employees are listed as soon as the box is focused, before anything is typed.
  const searchEmps = employees && !picked && !value.email?.trim();

  useEffect(() => {
    if (!open || (!searchEmps && !(contacts && term))) { setMatches([]); setNote(null); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      const [cs, es] = await Promise.all([
        contacts && term ? api(`/contacts?q=${encodeURIComponent(term)}&limit=8`).then((d) => d.contacts).catch(() => []) : [],
        searchEmps ? searchEmployees(term).catch(() => null) : null,
      ]);
      if (cancelled) return;
      setMatches([...(es?.employees || []).map((employee) => ({ employee })), ...cs.map((contact) => ({ contact }))]);
      setNote(es ? employeeNote({ term, total: es.total, shown: es.employees.length }) : null);
      setHi(0);
    }, term ? 150 : 0);
    return () => { cancelled = true; clearTimeout(t); };
  }, [term, open, searchEmps]); // eslint-disable-line react-hooks/exhaustive-deps

  // Typing in name/email unlinks a picked contact.
  const edit = (patch) => onChange({ ...value, ...patch, contactId: null });
  const pick = (m) => {
    if (m.employee) onChange({ ...value, name: m.employee.fullName, email: '', contactId: null, accessCode: '', employeeId: m.employee.id, employeeCode: m.employee.employeeCode });
    else onChange({ ...value, name: m.contact.name, email: m.contact.email, contactId: m.contact.id, employeeId: null, employeeCode: null });
    setOpen(false);
  };

  if (value.employeeId) {
    return (
      <div className="signer-input">
        <p className="small employee-signer">
          <b>{value.name}</b>{value.employeeCode ? ` · ${value.employeeCode}` : ''} <span className="muted">🪪 Employee</span><br />
          <span className="muted">Signs only in the SignDesk Signer app, after a staff member unlocks it with their CNIC. There is no signing link.</span>
        </p>
        <button type="button" className="btn small ghost" onClick={() => onChange({ ...value, name: '', email: '', employeeId: null, employeeCode: null })}>Choose someone else</button>
      </div>
    );
  }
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
        <input className="input" placeholder={contacts && employees ? 'Name, or search contacts and employees' : contacts ? 'Name, or search contacts' : employees ? 'Name, or search employees' : 'Name'} value={value.name} maxLength={120}
          onChange={(e) => { edit({ name: e.target.value }); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={onKey} />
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

export const emptySigner = () => ({ name: '', email: '', contactId: null, saveToContacts: true, accessCode: '', employeeId: null, employeeCode: null });

/** Shape a SignerInput value for the API. */
export const signerPayload = (roleId, v) => (v.employeeId ? { roleId, name: v.name.trim(), employeeId: v.employeeId } : {
  roleId,
  name: v.name.trim(),
  email: v.email.trim() || null,
  ...(v.contactId ? { contactId: v.contactId } : {}),
  saveToContacts: v.saveToContacts !== false,
  ...(v.accessCode?.trim() ? { accessCode: v.accessCode.trim() } : {}),
});
