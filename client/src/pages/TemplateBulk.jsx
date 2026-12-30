import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import SignerInput, { emptySigner, signerPayload } from '../components/SignerInput.jsx';
import Modal from '../components/Modal.jsx';
import { useAuth } from '../auth.jsx';
import { parseCsv } from '../lib/csv.js';
import { searchEmployees, employeeLabel, employeeNote, EMPLOYEE_LOOKUP_PERMISSIONS } from '../lib/employees.js';

const MAX_ROWS = 200;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const blankCell = () => ({ name: '', email: '', accessCode: '', employeeId: null, employeeCode: null });
// A cell for an employee: no email or access code; they sign only in the SignDesk Signer app.
const employeeCell = (e) => ({ name: e.fullName, email: '', accessCode: '', employeeId: e.id, employeeCode: e.employeeCode });

// Cells starting with = + - @ are run as formulas by Excel; prefix them so they stay text.
const csvCell = (v) => {
  const s = String(v ?? '');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const toCsv = (rows) => `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
const download = (name, text) => {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

/** One template, many rows of people: creates one separate document (with its own links) per row. */
export default function TemplateBulk() {
  const { id } = useParams();
  const { can } = useAuth();
  const canPickEmployees = EMPLOYEE_LOOKUP_PERMISSIONS.some((k) => can(k));
  const [picking, setPicking] = useState(false);   // the "Add employees" dialog
  const [tpl, setTpl] = useState(null);
  const [fixed, setFixed] = useState({});       // roleId -> SignerInput value, for "same person on every row"
  const [rows, setRows] = useState([]);         // [{ [roleId]: {name,email,accessCode} }]
  const [codes, setCodes] = useState(false);
  const [saveContacts, setSaveContacts] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const fileRef = useRef(null);

  useEffect(() => {
    api(`/templates/${id}`).then((d) => {
      setTpl(d);
      setRows([Object.fromEntries(d.roles.map((r) => [r.id, blankCell()]))]);
    }).catch((e) => setError(e.message));
  }, [id]);

  if (!tpl) return <div className="page">{error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>}</div>;

  const { roles } = tpl;
  const varying = roles.filter((r) => !fixed[r.id]);
  const newRow = () => Object.fromEntries(roles.map((r) => [r.id, blankCell()]));
  const setCell = (i, roleId, patch) => setRows((rs) => rs.map((row, j) => (j === i ? { ...row, [roleId]: { ...row[roleId], ...patch } } : row)));
  const toggleFixed = (roleId, on) => setFixed((f) => {
    const next = { ...f };
    if (on) next[roleId] = emptySigner(); else delete next[roleId];
    return next;
  });

  // Validation per row (only roles that vary per row)
  const filledRows = rows.filter((row) => varying.some((r) => row[r.id].name.trim() || row[r.id].email.trim()));
  const rowProblems = rows.map((row) => {
    const empty = varying.every((r) => !row[r.id].name.trim() && !row[r.id].email.trim());
    if (empty) return null;
    for (const r of varying) {
      if (!row[r.id].name.trim()) return `${r.name}: name missing`;
      if (row[r.id].email.trim() && !EMAIL_RE.test(row[r.id].email.trim())) return `${r.name}: email looks wrong`;
    }
    return null;
  });
  const fixedMissing = roles.filter((r) => fixed[r.id] && !fixed[r.id].name.trim());
  const emptyRoles = roles.filter((r) => !tpl.fields.some((f) => f.roleId === r.id));
  const canSend = filledRows.length > 0 && filledRows.length <= MAX_ROWS && !rowProblems.some(Boolean) && !fixedMissing.length && !emptyRoles.length;

  // Rows already filled in stay; the empty ones are replaced by one row per picked employee.
  const addEmployees = (roleId, list) => {
    setRows((rs) => {
      const keep = rs.filter((row) => varying.some((r) => row[r.id].name.trim() || row[r.id].email.trim()));
      const added = list.map((e) => ({ ...newRow(), [roleId]: employeeCell(e) }));
      return [...keep, ...added].slice(0, MAX_ROWS);
    });
    setNotice(`Added ${list.length} employee${list.length === 1 ? '' : 's'}: one document each, signed in the SignDesk Signer app.`);
    setPicking(false);
  };

  const header = () => varying.flatMap((r) => [`${r.name} name`, `${r.name} email`, ...(codes ? [`${r.name} access code`] : [])]);

  const importCsv = async (file) => {
    if (!file) return;
    setError(''); setNotice('');
    try {
      const data = parseCsv(await file.text());
      if (data.length < 2) throw new Error('The file has no rows under the heading row');
      const head = data[0].map((h) => h.trim().toLowerCase());
      const col = (role, what) => head.findIndex((h) => h === `${role.name.toLowerCase()} ${what}`);
      const cols = varying.map((r) => ({ r, name: col(r, 'name'), email: col(r, 'email'), code: col(r, 'access code') }));
      const missingCols = cols.filter((c) => c.name < 0).map((c) => `"${c.r.name} name"`);
      if (missingCols.length) throw new Error(`Missing column ${missingCols.join(', ')}. Download the sample CSV to see the expected headings.`);
      const imported = data.slice(1).map((line) => {
        const row = newRow();
        for (const c of cols) {
          row[c.r.id] = {
            name: (line[c.name] ?? '').trim(),
            email: c.email >= 0 ? (line[c.email] ?? '').trim() : '',
            accessCode: c.code >= 0 ? (line[c.code] ?? '').trim() : '',
          };
        }
        return row;
      });
      if (cols.some((c) => c.code >= 0)) setCodes(true);
      const keep = rows.filter((row) => varying.some((r) => row[r.id].name.trim() || row[r.id].email.trim()));
      const all = [...keep, ...imported].slice(0, MAX_ROWS);
      setRows(all.length ? all : [newRow()]);
      setNotice(`Added ${Math.min(imported.length, MAX_ROWS - keep.length)} row(s) from ${file.name}.${keep.length + imported.length > MAX_ROWS ? ` Only the first ${MAX_ROWS} rows are kept.` : ''}`);
    } catch (e) {
      setError(e.message);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const send = async () => {
    setBusy(true); setError('');
    try {
      const payloadRows = filledRows.map((row) => ({
        signers: roles.map((r) => {
          if (fixed[r.id]) return signerPayload(r.id, fixed[r.id]);
          const c = row[r.id];
          return signerPayload(r.id, { ...c, contactId: null, saveToContacts: saveContacts });
        }),
      }));
      setResult(await api(`/templates/${id}/bulk`, { method: 'POST', body: { rows: payloadRows } }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    const exportResults = () => download(`${tpl.template.title.replace(/[^\w.-]+/g, '_')}-links.csv`, toCsv([
      ['Row', 'Document', 'Role', 'Name', 'Email', 'Signing link', 'Error'],
      ...result.results.flatMap((r) => (r.ok
        ? r.document.signers.map((s) => [r.row, r.document.title, s.role, s.name, s.email || '', s.link || 'Signs in the SignDesk Signer app', ''])
        : [[r.row, '', '', '', '', '', r.error]])),
    ]));
    return (
      <div className="page">
        <Link to="/templates" className="small">← Department Templates</Link>
        <div className="page-head">
          <div>
            <h1>Bulk send: {result.created} signing request{result.created === 1 ? '' : 's'} created</h1>
            <p className="muted">Each signing request has its own links. You can also find them later under <Link to="/">Signing Requests</Link>.</p>
          </div>
          <div className="row gap">
            <button type="button" className="btn" onClick={exportResults}>Download links (CSV)</button>
            <button type="button" className="btn primary" onClick={() => { setResult(null); setRows([newRow()]); }}>Send another batch</button>
          </div>
        </div>
        {result.failed > 0 && <div className="alert error">{result.failed} row(s) could not be created. See below.</div>}
        <p className="warn-text small">Anyone with a link can sign as that person. Share each link only with the person it's for.</p>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>#</th><th>Document</th><th>Signers and links</th></tr></thead>
            <tbody>
              {result.results.map((r) => (
                <tr key={r.row}>
                  <td>{r.row}</td>
                  <td>{r.ok ? <Link to={`/documents/${r.document.id}`}>{r.document.title}</Link> : <span className="warn-text">{r.error}</span>}</td>
                  <td>
                    {r.ok && r.document.signers.map((s) => (
                      <div key={s.role} className="bulk-link">
                        <span className="nowrap"><b>{s.role}:</b> {s.name}</span>
                        {s.link ? <>
                          <input className="input mono" readOnly value={s.link} onFocus={(e) => e.target.select()} />
                          <CopyButton text={s.link} />
                        </> : <span className="muted small">Signs in the SignDesk Signer app</span>}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <Link to="/templates" className="small">← Department Templates</Link>
      <div className="page-head">
        <div>
          <h1>Bulk send: {tpl.template.title}</h1>
          <p className="muted">One row = one separate document with its own signing links. Up to {MAX_ROWS} rows at a time.</p>
        </div>
        <div className="row gap wrap">
          {canPickEmployees && <button type="button" className="btn primary" onClick={() => setPicking(true)}>🪪 Add employees</button>}
          <button type="button" className="btn" onClick={() => download('bulk-send-sample.csv', toCsv([header(), header().map(() => '')]))}>Sample CSV</button>
          <button type="button" className="btn" onClick={() => fileRef.current?.click()}>Import CSV</button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(e) => importCsv(e.target.files?.[0])} />
        </div>
      </div>

      {error && <div className="alert error">{error}</div>}
      {notice && <div className="alert">{notice}</div>}
      {emptyRoles.length > 0 && <div className="alert error">{emptyRoles.map((r) => r.name).join(', ')} has no fields in this document. Edit the document first.</div>}

      {roles.length > 1 && (
        <div className="card bulk-fixed">
          <h4>Same person on every row?</h4>
          <p className="muted small">For example, the landlord or the company signatory who signs every copy.</p>
          {roles.map((r) => (
            <div key={r.id} className="bulk-fixed-role">
              <label className="check">
                <input type="checkbox" checked={!!fixed[r.id]} onChange={(e) => toggleFixed(r.id, e.target.checked)}
                  disabled={!fixed[r.id] && varying.length <= 1} />
                <b>{r.name}</b> is the same on every row
              </label>
              {fixed[r.id] && <SignerInput value={fixed[r.id]} onChange={(v) => setFixed((f) => ({ ...f, [r.id]: v }))} />}
            </div>
          ))}
        </div>
      )}

      <div className="toolbar">
        <label className="check"><input type="checkbox" checked={codes} onChange={(e) => setCodes(e.target.checked)} /> Access codes</label>
        <label className="check"><input type="checkbox" checked={saveContacts} onChange={(e) => setSaveContacts(e.target.checked)} /> Save new people with an email to my contacts</label>
      </div>

      <div className="table-wrap">
        <table className="table bulk-table">
          <thead>
            <tr>
              <th>#</th>
              {varying.map((r) => (
                <th key={r.id} colSpan={codes ? 3 : 2} style={{ borderBottomColor: r.color }}>{r.name}</th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className={rowProblems[i] ? 'row-problem' : ''}>
                <td className="muted">{i + 1}</td>
                {varying.map((r) => (
                  <RoleCells key={r.id} cell={row[r.id]} codes={codes} onChange={(p) => setCell(i, r.id, p)} onClear={varying.length > 1 ? () => setCell(i, r.id, blankCell()) : null} />
                ))}
                <td className="nowrap">
                  {rowProblems[i] && <span className="warn-text small">{rowProblems[i]} </span>}
                  <button type="button" className="icon-btn" aria-label={`Remove row ${i + 1}`} onClick={() => setRows((rs) => (rs.length > 1 ? rs.filter((_, j) => j !== i) : [newRow()]))}>×</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {picking && (
        <EmployeePicker roles={varying} rows={rows} room={MAX_ROWS - filledRows.length}
          onAdd={addEmployees} onClose={() => setPicking(false)} />
      )}

      <div className="row gap bulk-actions">
        <button type="button" className="btn" onClick={() => setRows((rs) => [...rs, newRow()])} disabled={rows.length >= MAX_ROWS}>+ Add row</button>
        <div className="spacer" />
        {fixedMissing.length > 0 && <span className="warn-text small">Enter a name for {fixedMissing.map((r) => r.name).join(', ')}.</span>}
        <button type="button" className="btn primary" onClick={send} disabled={busy || !canSend}>
          {busy ? 'Creating…' : `Create ${filledRows.length} document${filledRows.length === 1 ? '' : 's'} →`}
        </button>
      </div>
    </div>
  );
}

function RoleCells({ cell, codes, onChange, onClear }) {
  if (cell.employeeId) {
    return (
      <td colSpan={codes ? 3 : 2}>
        <div className="bulk-employee">
          <span><b>{cell.name}</b> <span className="muted small">🪪 Employee{cell.employeeCode ? ` · ${cell.employeeCode}` : ''} · signs in the Signer app</span></span>
          {onClear && <button type="button" className="icon-btn" aria-label={`Clear ${cell.name}`} onClick={onClear}>×</button>}
        </div>
      </td>
    );
  }
  return (
    <>
      <td><input className="input" placeholder="Name" value={cell.name} maxLength={120} onChange={(e) => onChange({ name: e.target.value })} /></td>
      <td><input className="input" placeholder="Email (optional)" type="email" value={cell.email} onChange={(e) => onChange({ email: e.target.value })} /></td>
      {codes && <td><input className="input" placeholder="Code" value={cell.accessCode} maxLength={64} onChange={(e) => onChange({ accessCode: e.target.value })} /></td>}
    </>
  );
}

function CopyButton({ text }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn small" onClick={async () => {
      await navigator.clipboard.writeText(text).catch(() => {});
      setDone(true); setTimeout(() => setDone(false), 1500);
    }}>{done ? 'Copied' : 'Copy'}</button>
  );
}

/**
 * Pick many employees at once: each one becomes a row (one document each).
 * Search by name, employee code or CNIC; ticks are kept while the search changes.
 */
function EmployeePicker({ roles, rows, room, onAdd, onClose }) {
  const [roleId, setRoleId] = useState(roles[0]?.id);
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);           // { employees, total } for the current search
  const [error, setError] = useState('');
  const [chosen, setChosen] = useState(() => new Map()); // id -> employee, in the order ticked

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => {
      searchEmployees(q, 50)
        .then((d) => { if (!cancelled) { setFound(d); setError(''); } })
        .catch((e) => { if (!cancelled) setError(e.message); });
    }, q ? 200 : 0);
    return () => { cancelled = true; clearTimeout(t); };
  }, [q]);

  // Employees already on a row for this role can't be added twice.
  const already = new Set(rows.map((row) => row[roleId]?.employeeId).filter(Boolean));
  const shown = found?.employees || [];
  const selectable = shown.filter((e) => !already.has(e.id));
  const allShownChosen = selectable.length > 0 && selectable.every((e) => chosen.has(e.id));
  const toggle = (e, on) => setChosen((m) => { const n = new Map(m); if (on) n.set(e.id, e); else n.delete(e.id); return n; });
  const toggleShown = (on) => setChosen((m) => { const n = new Map(m); for (const e of selectable) { if (on) n.set(e.id, e); else n.delete(e.id); } return n; });
  const tooMany = chosen.size > room;
  const note = found && employeeNote({ term: q.trim(), total: found.total, shown: shown.length });

  return (
    <Modal title="Add employees" onClose={onClose} wide footer={<>
      <span className={tooMany ? 'warn-text small' : 'muted small'}>
        {tooMany ? `You can add ${room} more row${room === 1 ? '' : 's'} in this batch (${MAX_ROWS} at most). Untick ${chosen.size - room}.` : `${chosen.size} selected`}
      </span>
      <div className="spacer" />
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={!chosen.size || tooMany} onClick={() => onAdd(roleId, [...chosen.values()])}>
        Add {chosen.size || ''} employee{chosen.size === 1 ? '' : 's'}
      </button>
    </>}>
      <p className="muted small">Each employee gets their own copy of the document and signs it in the SignDesk Signer app, after a staff member unlocks the app with their CNIC. Only active employees are listed.</p>
      {roles.length > 1 && (
        <label className="field-label">Add them as
          <select className="input" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
      )}
      <input className="input" autoFocus placeholder="Search by name, employee code or CNIC" value={q} onChange={(e) => setQ(e.target.value)} />
      {error && <div className="alert error">{error}</div>}
      {!found && !error && <div className="center-block"><div className="spinner" /></div>}
      {note && <p className={found.total === 0 ? 'alert' : 'muted small'}>{note}</p>}
      {shown.length > 0 && (
        <div className="employee-pick">
          <label className="check employee-pick-all">
            <input type="checkbox" checked={allShownChosen} disabled={!selectable.length} onChange={(e) => toggleShown(e.target.checked)} />
            Select all {selectable.length} shown
          </label>
          <ul>
            {shown.map((e) => (
              <li key={e.id}>
                <label className="check">
                  <input type="checkbox" checked={already.has(e.id) || chosen.has(e.id)} disabled={already.has(e.id)} onChange={(ev) => toggle(e, ev.target.checked)} />
                  <span><b>{e.fullName}</b> <span className="muted small">{employeeLabel(e)}{already.has(e.id) ? ' · already added' : ''}</span></span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
