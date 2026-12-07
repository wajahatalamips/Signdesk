import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import Modal from './Modal.jsx';

const LEVELS = {
  document: [
    ['view', 'Can view', 'See the PDF, status and audit trail; download the signed copy'],
    ['edit', 'Can edit', 'Also change the draft, send it and manage signing links'],
    ['manage', 'Can manage', 'Also void, delete and share it'],
  ],
  template: [
    ['use', 'Can use', 'Create documents from it'],
    ['edit', 'Can edit', 'Also change its fields and roles'],
    ['manage', 'Can manage', 'Also share and delete it'],
  ],
};

/**
 * Who can access a document or template: its team (documents), people and teams with a level,
 * and "everyone can use" (templates). What each person can actually do is still limited by their role.
 */
export default function ShareModal({ kind, id, title, owner, onClose, onSaved }) {
  const levels = LEVELS[kind];
  const [dir, setDir] = useState(null);
  const [teamId, setTeamId] = useState(null);
  const [everyone, setEveryone] = useState(false);
  const [shares, setShares] = useState([]);
  const [term, setTerm] = useState('');
  const [newLevel, setNewLevel] = useState(levels[0][0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([api('/directory'), api(`/${kind}s/${id}/access`)]).then(([d, a]) => {
      setDir(d);
      setTeamId(a.team?.id ?? null);
      setEveryone(!!a.everyone);
      setShares(a.shares.map((s) => ({
        key: s.user ? `u:${s.user.id}` : `t:${s.team.id}`, userId: s.user?.id, teamId: s.team?.id,
        label: s.user ? s.user.name : s.team.name, sub: s.user ? s.user.email : 'Team', level: s.level,
      })));
    }).catch((e) => setError(e.message));
  }, [kind, id]);

  const taken = new Set(shares.map((s) => s.key));
  const matches = useMemo(() => {
    if (!dir || !term.trim()) return [];
    const t = term.trim().toLowerCase();
    const teams = dir.teams.filter((x) => x.name.toLowerCase().includes(t))
      .map((x) => ({ key: `t:${x.id}`, teamId: x.id, label: x.name, sub: `Team · ${x.memberCount} member${x.memberCount === 1 ? '' : 's'}` }));
    const users = dir.users.filter((u) => u.id !== owner?.id && `${u.name} ${u.email}`.toLowerCase().includes(t))
      .map((u) => ({ key: `u:${u.id}`, userId: u.id, label: u.name, sub: u.email }));
    return [...teams, ...users].filter((m) => !taken.has(m.key)).slice(0, 8);
  }, [dir, term, owner?.id, shares]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (m) => { setShares((s) => [...s, { ...m, level: newLevel }]); setTerm(''); };

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const body = { shares: shares.map((s) => ({ ...(s.userId ? { userId: s.userId } : { teamId: s.teamId }), level: s.level })) };
      if (kind === 'document') body.teamId = teamId;
      else body.everyone = everyone;
      await api(`/${kind}s/${id}/access`, { method: 'PUT', body });
      onSaved?.();
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Share “${title}”`}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" onClick={save} disabled={busy || !dir}>{busy ? 'Saving…' : 'Save'}</button>
        </>
      )}
    >
      {!dir ? (error ? <div className="alert error">{error}</div> : <div className="center-block"><div className="spinner" /></div>) : (
        <div className="share">
          {kind === 'document' && (
            <label className="field-label">Team
              <select className="input" value={teamId ?? ''} onChange={(e) => setTeamId(e.target.value || null)}>
                <option value="">No team</option>
                {dir.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <span className="muted small">Team members whose role covers team documents (e.g. Managers and Viewers) see it without being added below.</span>
            </label>
          )}
          {kind === 'template' && (
            <label className="check">
              <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
              Everyone can use this document
            </label>
          )}

          <div className="field-label">People and teams
            <div className="share-add">
              <div className="combo grow">
                <input className="input" placeholder="Add a person or team" value={term} onChange={(e) => setTerm(e.target.value)} />
                {matches.length > 0 && (
                  <ul className="combo-list" role="listbox">
                    {matches.map((m) => (
                      <li key={m.key}><button type="button" onClick={() => add(m)}><b>{m.label}</b> <span className="muted small">{m.sub}</span></button></li>
                    ))}
                  </ul>
                )}
              </div>
              <select className="input compact" value={newLevel} onChange={(e) => setNewLevel(e.target.value)} aria-label="Access for new people">
                {levels.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </div>
          </div>

          <ul className="share-list">
            {owner && (
              <li><div className="grow"><b>{owner.name}</b> <span className="muted small">{owner.email}</span></div><span className="muted small">Owner</span></li>
            )}
            {shares.map((s) => (
              <li key={s.key}>
                <div className="grow">
                  {s.teamId ? <span className="badge">Team</span> : null} <b>{s.label}</b>{s.userId && <span className="muted small"> {s.sub}</span>}
                </div>
                <select className="input compact" value={s.level} title={levels.find(([k]) => k === s.level)?.[2]}
                  onChange={(e) => setShares((all) => all.map((x) => (x.key === s.key ? { ...x, level: e.target.value } : x)))}>
                  {levels.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
                <button type="button" className="icon-btn" aria-label={`Remove ${s.label}`} onClick={() => setShares((all) => all.filter((x) => x.key !== s.key))}>×</button>
              </li>
            ))}
            {!shares.length && <li className="muted small">Not shared with anyone yet.</li>}
          </ul>
          <p className="muted small">What someone can do is also limited by their role: a Viewer given “Can manage” can still only view.</p>
          {error && <div className="alert error">{error}</div>}
        </div>
      )}
    </Modal>
  );
}
