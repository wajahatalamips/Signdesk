import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { IDLE_MINUTES, getSession, nativeBridge, saveSession, signOut, signerApi } from '../lib/signerApp.js';

/*
 * The signer app: employee's CNIC -> a staff member's access code -> the employee's documents to sign.
 * Designed for phones and tablets (it is what the Android app shows), but works in any browser at /app.
 */
export default function SignerApp() {
  const [session, setSession] = useState(getSession);
  return session
    ? <DocumentList session={session} onSignedOut={() => setSession(null)} />
    : <SignIn onSignedIn={() => setSession(getSession())} />;
}

const formatCnic = (v) => {
  const d = v.replace(/\D/g, '').slice(0, 13);
  return [d.slice(0, 5), d.slice(5, 12), d.slice(12)].filter(Boolean).join('-');
};

function AppShell({ children, right }) {
  const { appName } = useAuth();
  return (
    <div className="sa">
      <header className="sa-head">
        <div className="brand"><span className="brand-mark" />{appName}</div>
        <div className="spacer" />
        {right}
      </header>
      <main className="sa-main">{children}</main>
    </div>
  );
}

function SignIn({ onSignedIn }) {
  const [step, setStep] = useState('cnic');
  const [cnic, setCnic] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codeRef = useRef(null);
  const digits = cnic.replace(/\D/g, '').length;

  const next = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await signerApi('/check', { method: 'POST', body: { cnic } });
      setStep('code');
      setTimeout(() => codeRef.current?.focus(), 50);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const signIn = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const r = await signerApi('/login', { method: 'POST', body: { cnic, accessCode: code } });
      saveSession(r);
      onSignedIn();
    } catch (err) {
      setError(err.message);
      setCode('');
      setBusy(false);
    }
  };

  return (
    <AppShell>
      <div className="sa-card">
        {step === 'cnic' ? (
          <form onSubmit={next}>
            <div className="sa-step">Step 1 of 2</div>
            <h1>Enter your CNIC</h1>
            <p className="muted">The 13-digit number on your national identity card.</p>
            <input className="input sa-big" inputMode="numeric" autoComplete="off" placeholder="12345-1234567-1" autoFocus
              value={cnic} onChange={(e) => setCnic(formatCnic(e.target.value))} />
            {error && <div className="alert error">{error}</div>}
            <button className="btn primary block sa-btn" disabled={busy || digits !== 13}>{busy ? 'Checking…' : 'Next'}</button>
          </form>
        ) : (
          <form onSubmit={signIn}>
            <div className="sa-step">Step 2 of 2</div>
            <h1>Staff access code</h1>
            <p className="muted">CNIC <b>{cnic}</b>. Hand the device to a staff member (admin, manager or auditor) to enter <b>their own</b> access code.</p>
            <input ref={codeRef} className="input sa-big" type="password" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} aria-label="Staff access code" />
            {error && <div className="alert error">{error}</div>}
            <button className="btn primary block sa-btn" disabled={busy || !code}>{busy ? 'Checking…' : 'Unlock'}</button>
            <button type="button" className="btn ghost block" onClick={() => { setStep('cnic'); setCode(''); setError(''); }}>Change CNIC</button>
          </form>
        )}
      </div>
      {nativeBridge()?.openSettings && (
        <p className="sa-foot"><button type="button" className="btn small ghost" onClick={() => nativeBridge().openSettings()}>Server settings</button></p>
      )}
    </AppShell>
  );
}

function DocumentList({ session, onSignedOut }) {
  const nav = useNavigate();
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('pending');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const end = useCallback(async () => { await signOut(); onSignedOut(); }, [onSignedOut]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await signerApi('/documents'));
      setError('');
    } catch (e) {
      if (e.status === 401) { await end(); return; }
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [end]);

  useEffect(() => { load(); }, [load]);

  // Refresh when the app comes back to the front; sign out after a few idle minutes (shared tablets).
  useEffect(() => {
    let idle;
    const reset = () => { clearTimeout(idle); idle = setTimeout(end, IDLE_MINUTES * 60 * 1000); };
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    const events = ['pointerdown', 'keydown', 'scroll'];
    events.forEach((ev) => window.addEventListener(ev, reset, { passive: true }));
    document.addEventListener('visibilitychange', onVisible);
    reset();
    return () => {
      clearTimeout(idle);
      events.forEach((ev) => window.removeEventListener(ev, reset));
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [end, load]);

  const pending = data?.pending || [];
  const signed = data?.signed || [];
  const list = tab === 'pending' ? pending : signed;

  return (
    <AppShell right={<button type="button" className="btn small" onClick={end}>Sign out</button>}>
      <div className="sa-hello">
        <h1>Hello, {session.employee.fullName.split(' ')[0]}</h1>
        <p className="muted">{session.employee.employeeCode} · CNIC {session.employee.cnic}</p>
        {session.unlockedBy && <p className="muted small">Unlocked by {session.unlockedBy.name}</p>}
      </div>
      <div className="segmented sa-tabs">
        <button type="button" className={tab === 'pending' ? 'active' : ''} onClick={() => setTab('pending')}>To sign ({pending.length})</button>
        <button type="button" className={tab === 'signed' ? 'active' : ''} onClick={() => setTab('signed')}>Signed ({signed.length})</button>
        <button type="button" className="sa-refresh" onClick={load} disabled={loading} aria-label="Refresh">{loading ? '…' : '↻'}</button>
      </div>
      {error && <div className="alert error">{error}</div>}
      {data === null ? (
        <div className="center-block"><div className="spinner" /></div>
      ) : list.length === 0 ? (
        <div className="empty">{tab === 'pending' ? 'Nothing to sign right now.' : 'You haven’t signed anything yet.'}</div>
      ) : (
        <ul className="sa-list">
          {list.map((d) => (
            <li key={d.id}>
              {tab === 'pending' ? (
                <button type="button" className="sa-doc" disabled={!d.signPath} onClick={() => nav(`${d.signPath}?app=1`)}>
                  <div className="sa-doc-main">
                    <b>{d.title}</b>
                    <span className="muted small">
                      {[d.type, `from ${d.sender}`, d.sentAt && new Date(d.sentAt).toLocaleDateString()].filter(Boolean).join(' · ')}
                    </span>
                    {d.waitingFor && <span className="warn-text small">Waiting for {d.waitingFor} to sign first</span>}
                  </div>
                  {d.signPath && <span className="sa-go">{d.opened ? 'Continue' : 'Sign'} ›</span>}
                </button>
              ) : (
                <div className="sa-doc done">
                  <div className="sa-doc-main">
                    <b>{d.title}</b>
                    <span className="muted small">{[d.type, `signed ${new Date(d.signedAt).toLocaleDateString()}`].filter(Boolean).join(' · ')}</span>
                  </div>
                  <span className={`badge ${d.completed ? 'status-completed' : 'status-sent'}`}>{d.completed ? 'Completed' : 'Others signing'}</span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="muted small sa-foot">For your privacy you are signed out after {IDLE_MINUTES} minutes without activity.</p>
    </AppShell>
  );
}
