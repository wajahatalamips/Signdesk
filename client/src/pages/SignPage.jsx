import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { getSession as getAppSession, openedFromApp } from '../lib/signerApp.js';
import { api, downloadFile, fetchArrayBuffer } from '../api.js';
import PdfViewer from '../components/PdfViewer.jsx';
import Modal from '../components/Modal.jsx';
import SignaturePad from '../components/SignaturePad.jsx';
import FingerprintCapture from '../components/FingerprintCapture.jsx';
import PhotoCapture from '../components/PhotoCapture.jsx';
import { useAuth } from '../auth.jsx';
import { FIELD_TYPES, isImageField, isEmployeeField, isPrintField } from '../fields.js';
import {
  signerKey, getDeviceSignature, setDeviceSignature, forgetDeviceSignature,
  getAccountSignatures, saveAccountSignature, deleteAccountSignature,
} from '../lib/savedSignatures.js';

const today = () => new Date().toISOString().slice(0, 10);

// Same normalisation as the server: "Address", " address " and "ADDRESS" share a saved value.
const labelKey = (label) => String(label ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);

/** The saved-details slot a field uses ({ id, value }), or null for fields that are never saved. */
function savedSlot(f, saved) {
  if (f.locked && f.defaultValue) return null;
  if (f.type === 'SIGNATURE' || f.type === 'INITIALS' || f.type === 'NAME') return { id: f.type, value: saved?.[f.type] ?? null };
  if (f.type === 'TEXT' && labelKey(f.label)) return { id: `TEXT:${labelKey(f.label)}`, value: saved?.TEXT?.[labelKey(f.label)] ?? null };
  return null;
}

export default function SignPage() {
  const { token } = useParams();
  const { appName, user } = useAuth();
  const [code, setCode] = useState(() => sessionStorage.getItem(`ac:${token}`) || '');
  const [state, setState] = useState({ phase: 'loading' });
  const [values, setValues] = useState({});
  const [modal, setModal] = useState(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [accountSigs, setAccountSigs] = useState({});
  const [deviceSigs, setDeviceSigs] = useState({});
  const [notice, setNotice] = useState('');
  const [filledFromSaved, setFilledFromSaved] = useState(0);

  // Opened from the signer app: send its session so the audit trail records who unlocked the app.
  const headers = useMemo(() => {
    const h = code ? { 'X-Access-Code': code } : {};
    const app = openedFromApp() ? getAppSession() : null;
    return app ? { ...h, 'X-Signer-App': app.token } : h;
  }, [code]);

  const loadInfo = useCallback(async (accessCode = code) => {
    try {
      const app = openedFromApp() ? getAppSession() : null;
      const d = await api(`/sign/${token}`, { headers: { ...(accessCode ? { 'X-Access-Code': accessCode } : {}), ...(app ? { 'X-Signer-App': app.token } : {}) } });
      if (accessCode) sessionStorage.setItem(`ac:${token}`, accessCode);
      setState({ phase: 'ready', info: d });
      // Fill in what the sender set, then what this signer saved on an earlier document.
      const initial = {};
      let fromSaved = 0;
      for (const f of d.fields) {
        const saved = savedSlot(f, d.saved)?.value;
        if (isEmployeeField(f.type)) { const ev = d.employeeValues?.[f.type] || f.defaultValue; if (ev) initial[f.id] = { text: ev }; }
        else if (f.defaultValue) initial[f.id] = { text: f.defaultValue };
        else if (saved?.image) { initial[f.id] = { image: saved.image, meta: { method: 'saved' } }; fromSaved += 1; }
        else if (saved?.text) { initial[f.id] = { text: saved.text }; fromSaved += 1; }
        else if (isPrintField(f.type) && f.capturePolicy !== 'scanner' && d.employeePrints?.[f.type]?.image) {
          initial[f.id] = { image: d.employeePrints[f.type].image, meta: d.employeePrints[f.type].meta };
          fromSaved += 1;
        }
        else if (f.type === 'PROFILE_PHOTO' && d.employeePrints?.[f.type]?.image) {
          initial[f.id] = { image: d.employeePrints[f.type].image, meta: d.employeePrints[f.type].meta };
          fromSaved += 1;
        }
        else if (f.type === 'NAME') initial[f.id] = { text: d.recipient.name };
        if (f.type === 'DATE') initial[f.id] = { text: today() };
      }
      // Anything the signer already entered (e.g. before an access-code reload) wins.
      setValues((v) => ({ ...initial, ...v }));
      setFilledFromSaved(fromSaved);
    } catch (e) {
      if (e.status === 401 && e.body?.details?.needsAccessCode) {
        sessionStorage.removeItem(`ac:${token}`);
        setState({ phase: 'code', error: accessCode ? e.message : '' });
      } else setState({ phase: 'error', error: e.message, appOnly: !!e.body?.details?.signerAppOnly });
    }
  }, [token, code]);

  useEffect(() => { loadInfo(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(
    () => fetchArrayBuffer(`/sign/${token}/file${state.info?.document.hasFinal ? '?version=final' : ''}`, headers),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [token, state.info?.document.hasFinal],
  );

  const recipient = state.info?.recipient;
  // A signed-in user signing a link addressed to their own email can use their account signatures.
  const accountMatch = !!(user && recipient?.email && user.email.toLowerCase() === recipient.email.toLowerCase());

  useEffect(() => {
    if (!recipient) return;
    const who = signerKey(recipient);
    setDeviceSigs({ SIGNATURE: getDeviceSignature('SIGNATURE', who), INITIALS: getDeviceSignature('INITIALS', who) });
    if (accountMatch) getAccountSignatures().then(setAccountSigs).catch(() => {});
  }, [recipient?.id, accountMatch]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  if (state.phase === 'loading') return <div className="center-page"><div className="spinner" /></div>;
  if (state.phase === 'error') {
    return <SimpleCard appName={appName} title={state.appOnly ? 'Sign in the SignDesk Signer app' : 'Link not available'} body={state.error} />;
  }
  if (state.phase === 'code') {
    return (
      <div className="auth-page">
        <form className="auth-card form" onSubmit={(e) => { e.preventDefault(); loadInfo(code); }}>
          <div className="brand big"><span className="brand-mark" />{appName}</div>
          <h1>Enter access code</h1>
          <p className="muted">The sender protected this document with an access code. They should have given it to you separately from the link.</p>
          <input className="input" value={code} onChange={(e) => setCode(e.target.value)} autoFocus autoComplete="one-time-code" />
          {state.error && <div className="alert error">{state.error}</div>}
          <button className="btn primary block" disabled={!code}>Continue</button>
        </form>
      </div>
    );
  }
  if (state.phase === 'done') {
    return (
      <SimpleCard appName={appName} title="Thank you, you've signed" body={state.completed
        ? 'Everyone has now signed. You can download the completed, sealed PDF.'
        : 'Your signature is recorded. The sender will be able to download the document once everyone has signed. You can come back to this link later to download it.'}
      >
        {state.completed && <button type="button" className="btn primary" onClick={() => downloadFile(`/sign/${token}/file?version=final&download=1`, headers)}>Download signed PDF</button>}
      </SimpleCard>
    );
  }
  if (state.phase === 'declined') {
    return <SimpleCard appName={appName} title="You declined to sign" body="The sender has been notified through their dashboard." />;
  }

  const { info } = state;
  const fields = info.fields;
  const isDone = (f) => {
    const v = values[f.id];
    if (isImageField(f.type)) return !!(v?.image || v?.biometricSessionId);
    if (f.type === 'CHECKBOX' || f.type === 'DATE') return true;
    return !!v?.text?.trim();
  };
  const required = fields.filter((f) => f.required && f.type !== 'CHECKBOX' && f.type !== 'DATE');
  const remaining = required.filter((f) => !isDone(f));

  if (!info.canSign) {
    const r = info.recipient;
    let title = 'Not ready for you yet';
    let body = '';
    if (r.status === 'SIGNED') {
      title = 'You have already signed';
      body = info.document.hasFinal ? 'Everyone has signed. Download the sealed copy below.' : 'Waiting for the other signers.';
    } else if (r.status === 'DECLINED') {
      title = 'You declined this document';
    } else if (info.document.status === 'VOIDED' || info.document.status === 'DECLINED') {
      title = 'This document is no longer open for signing';
    } else if (info.waitingFor.length) {
      body = `${info.waitingFor.join(', ')} must sign before you. Please check back later.`;
    }
    return (
      <SimpleCard appName={appName} title={title} body={body}>
        {info.document.hasFinal && <button type="button" className="btn primary" onClick={() => downloadFile(`/sign/${token}/file?version=final&download=1`, headers)}>Download signed PDF</button>}
      </SimpleCard>
    );
  }

  const setValue = (id, v) => setValues((cur) => ({ ...cur, [id]: { ...cur[id], ...v } }));
  // One signature per document: setting it fills (or updates) every field of that type.
  const applyToSameType = (type, v) => {
    setValues((cur) => {
      const next = { ...cur };
      for (const f of fields) if (f.type === type) next[f.id] = v;
      return next;
    });
  };

  const detailsSig = (kind) => (info.saved?.[kind]?.image ? { ...info.saved[kind], source: 'details' } : null);
  const savedFor = (kind) => (accountMatch ? accountSigs[kind] || detailsSig(kind) : detailsSig(kind) || deviceSigs[kind]) || null;

  const openField = (f) => {
    if (f.type === 'SIGNATURE' || f.type === 'INITIALS') {
      const saved = savedFor(f.type);
      // Empty field + saved signature: fill it in one click. Clicking a filled field opens the editor.
      if (saved && !values[f.id]?.image) {
        applyToSameType(f.type, { image: saved.image, meta: { method: 'saved' } });
        setNotice(`Your saved ${f.type === 'INITIALS' ? 'initials were' : 'signature was'} added. Click it to change.`);
        return;
      }
      setModal({ kind: f.type, field: f });
    }
    else if (isPrintField(f.type)) {
      const filled = fields.find((x) => x.type === f.type && (values[x.id]?.image || values[x.id]?.biometricSessionId));
      if (filled && !values[f.id]?.image && !values[f.id]?.biometricSessionId) {
        applyToSameType(f.type, values[filled.id]);
        setNotice(`The same ${FIELD_TYPES[f.type].label.toLowerCase()} was added to every matching field on this document.`);
        return;
      }
      setModal({ kind: 'PRINT', field: f });
    }
    else if (f.type === 'PROFILE_PHOTO') {
      const filled = fields.find((x) => x.type === 'PROFILE_PHOTO' && values[x.id]?.image);
      if (filled && !values[f.id]?.image) {
        applyToSameType('PROFILE_PHOTO', values[filled.id]);
        setNotice('Your profile photo was added to every matching field on this document.');
        return;
      }
      setModal({ kind: 'PROFILE_PHOTO', field: f });
    }
    else if (f.type === 'CHECKBOX') setValue(f.id, { text: values[f.id]?.text === 'true' ? 'false' : 'true' });
  };

  const goNext = () => {
    const f = remaining[0];
    if (!f) return;
    const el = document.querySelector(`[data-field="${f.id}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (isImageField(f.type)) setTimeout(() => openField(f), 350);
    else el?.querySelector('input')?.focus();
  };

  // Saved details the signer changed on this document (one entry per saved value).
  const changedDetails = () => {
    const seen = new Set();
    const out = [];
    for (const f of fields) {
      const slot = savedSlot(f, info.saved);
      if (!slot?.value || seen.has(slot.id)) continue;
      const v = values[f.id];
      const changed = isImageField(f.type)
        ? !!v?.image && v.image !== slot.value.image
        : !!v?.text?.trim() && v.text.trim() !== slot.value.text;
      if (!changed) continue;
      seen.add(slot.id);
      out.push(f.type === 'TEXT' ? f.label.trim() : FIELD_TYPES[f.type].label);
    }
    return out;
  };

  // Ask before overwriting saved details; first-time details are saved straight away.
  const finish = () => {
    if (!info.canSaveDetails) return submit('none');
    const changed = changedDetails();
    if (changed.length) setModal({ kind: 'SAVE_DETAILS', changed });
    else submit('new');
  };

  const submit = async (saveDetails) => {
    setModal(null);
    setBusy(true);
    setError('');
    try {
      const payload = {};
      for (const f of fields) {
        const v = values[f.id];
        if (!v) continue;
        // A live scanner capture is sent by reference: the server already holds the image.
        if (v.biometricSessionId) payload[f.id] = { biometricSessionId: v.biometricSessionId };
        else payload[f.id] = isImageField(f.type) ? { image: v.image, meta: v.meta } : { text: v.text };
      }
      const r = await api(`/sign/${token}/submit`, { method: 'POST', headers, body: { consent: true, values: payload, saveDetails } });
      setState({ phase: 'done', completed: r.completed });
      window.scrollTo(0, 0);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sign-page">
      <header className="sign-head">
        {openedFromApp()
          ? <Link to="/app" className="btn ghost small" aria-label="Back to my documents">‹ Back</Link>
          : <div className="brand"><span className="brand-mark" />{appName}</div>}
        <div className="sign-title">
          <b>{info.document.title}</b>
          <span className="muted small">Signing as {info.recipient.name}</span>
        </div>
        <div className="spacer" />
        <button type="button" className="btn ghost small" onClick={() => setModal({ kind: 'DECLINE' })}>Decline</button>
      </header>

      <div className="sign-body">
        {filledFromSaved > 0 && (
          <div className="alert info sign-saved-note">
            We filled in {filledFromSaved} field{filledFromSaved === 1 ? '' : 's'} with the details you saved last time.
            Check them and change anything that's different before you finish.
          </div>
        )}
        <PdfViewer
          load={load}
          renderOverlay={(page, pageInfo) => fields.filter((f) => f.page === page).map((f) => (
            <SignField key={f.id} f={f} scale={pageInfo.scale} value={values[f.id]} fromEmployee={!!(info.employeeValues?.[f.type] || (isEmployeeField(f.type) && f.defaultValue))} done={isDone(f)} onOpen={() => openField(f)} onText={(text) => setValue(f.id, { text })} />
          ))}
        />
      </div>

      {notice && <div className="toast" role="status">{notice}</div>}

      <footer className="sign-bar">
        <div className="sign-progress">
          {remaining.length ? `${remaining.length} required field${remaining.length === 1 ? '' : 's'} left` : 'All required fields complete'}
          {remaining.length > 0 && <button type="button" className="btn small" onClick={goNext}>Next field ↓</button>}
        </div>
        <label className="check consent">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          I agree to sign this document electronically and that my electronic signature, thumbprint and fingerprint are as valid as handwritten ones.
          {info.canSaveDetails && <span className="muted"> Your signature, initials and details are saved to fill in future documents from this sender; thumbprints and fingerprints are never saved.</span>}
        </label>
        {error && <div className="alert error small">{error}</div>}
        <button type="button" className="btn primary" disabled={busy || remaining.length > 0 || !consent} onClick={finish}>
          {busy ? 'Submitting…' : 'Finish signing'}
        </button>
      </footer>

      {(modal?.kind === 'SIGNATURE' || modal?.kind === 'INITIALS') && (
        <SignaturePad
          kind={modal.kind === 'INITIALS' ? 'initials' : 'signature'}
          defaultText={modal.kind === 'INITIALS' ? info.recipient.name.split(/\s+/).map((w) => w[0]).join('').toUpperCase() : info.recipient.name}
          onClose={() => setModal(null)}
          key={savedFor(modal.kind) ? 'with-saved' : 'no-saved'}
          saved={savedFor(modal.kind)}
          saveOption={accountMatch ? 'account' : 'device'}
          onDone={async ({ image, method, remember }) => {
            const kind = modal.kind;
            applyToSameType(kind, { image, meta: { method } });
            setModal(null);
            if (!remember) return;
            if (accountMatch) {
              try {
                await saveAccountSignature(kind, image, method);
                setAccountSigs((cur) => ({ ...cur, [kind]: { image, method, source: 'account' } }));
                setNotice('Saved to your account for next time.');
              } catch (e) {
                setNotice(`Could not save to your account: ${e.message}`);
              }
            } else {
              setDeviceSignature(kind, signerKey(info.recipient), image, method);
              setDeviceSigs((cur) => ({ ...cur, [kind]: { image, method, source: 'device' } }));
              setNotice('Remembered on this device for next time.');
            }
          }}
          onForget={async () => {
            const kind = modal.kind;
            if (accountMatch) {
              await deleteAccountSignature(kind).catch(() => {});
              setAccountSigs((cur) => ({ ...cur, [kind]: null }));
            } else {
              forgetDeviceSignature(kind, signerKey(info.recipient));
              setDeviceSigs((cur) => ({ ...cur, [kind]: null }));
            }
          }}
        />
      )}
      {modal?.kind === 'PRINT' && (
        <FingerprintCapture
          finger={modal.field.type === 'FINGERPRINT'}
          digit={FIELD_TYPES[modal.field.type]?.digit}
          scannerOnly={modal.field.capturePolicy === 'scanner'}
          live={{ token, headers, fieldId: modal.field.id, consentText: info.biometric?.consentText }}
          onClose={() => setModal(null)}
          onDone={({ image, meta, biometricSessionId }) => {
            applyToSameType(modal.field.type, { image, meta, biometricSessionId });
            setNotice(`Your ${FIELD_TYPES[modal.field.type].label.toLowerCase()} was added to every matching field on this document.`);
            setModal(null);
          }}
        />
      )}
      {modal?.kind === 'PROFILE_PHOTO' && (
        <PhotoCapture
          title="Add your profile photo"
          onClose={() => setModal(null)}
          onDone={({ image, meta }) => {
            applyToSameType('PROFILE_PHOTO', { image, meta });
            setNotice('Your profile photo was added to this document. It will be saved with your signature.');
            setModal(null);
          }}
        />
      )}
      {modal?.kind === 'SAVE_DETAILS' && (
        <Modal
          title="Update your saved details?"
          onClose={() => setModal(null)}
          footer={(
            <>
              <button type="button" className="btn ghost" onClick={() => submit('new')} disabled={busy}>Only for this document</button>
              <button type="button" className="btn primary" onClick={() => submit('all')} disabled={busy}>Update saved details</button>
            </>
          )}
        >
          <p>You changed {modal.changed.length === 1 ? 'this detail' : 'these details'} from what you saved last time:</p>
          <ul>{modal.changed.map((c) => <li key={c}>{c}</li>)}</ul>
          <p className="muted small">Update them to use the new values on future documents too, or keep the old saved values and use the new ones only on this document. Either way, this document is signed with what you see on it.</p>
        </Modal>
      )}
      {modal?.kind === 'DECLINE' && (
        <DeclineModal
          onClose={() => setModal(null)}
          onDecline={async (reason) => {
            await api(`/sign/${token}/decline`, { method: 'POST', headers, body: { reason } });
            setState({ phase: 'declined' });
          }}
        />
      )}
    </div>
  );
}

function SignField({ f, scale, value, done, onOpen, onText, fromEmployee }) {
  const style = {
    left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.width * 100}%`, height: `${f.height * 100}%`,
    '--fh': `${f.height * 100}cqh`,
  };
  const cls = `sign-field type-${f.type.toLowerCase()} ${done ? 'done' : ''} ${f.required ? 'required' : ''}`;
  const t = FIELD_TYPES[f.type];
  // The sender's chosen size, shown at the page's current zoom.
  const textStyle = f.fontSize && scale ? { fontSize: `${f.fontSize * scale}px` } : undefined;

  if (isImageField(f.type)) {
    return (
      <button type="button" className={cls} style={style} data-field={f.id} onClick={onOpen} title={t.label}>
        {value?.image ? <img src={value.image} alt={t.label} /> : <span className="sign-field-cta">{isPrintField(f.type) ? `${t.icon} ${t.label}` : `✍ ${t.label}`}</span>}
      </button>
    );
  }
  if (f.type === 'CHECKBOX') {
    return (
      <button type="button" className={cls} style={style} data-field={f.id} onClick={onOpen} aria-pressed={value?.text === 'true'} title="Checkbox">
        {value?.text === 'true' ? '✓' : ''}
      </button>
    );
  }
  if (f.type === 'DATE') {
    return <div className={cls} style={style} data-field={f.id} title="Date signed (set automatically)"><span className="sign-text" style={textStyle}>{value?.text}</span></div>;
  }
  if (fromEmployee) {
    return <div className={`${cls} locked`} style={style} data-field={f.id} title={`${t.label}, from your employee record`}><span className="sign-text" style={textStyle}>{value?.text}</span></div>;
  }
  if (f.locked && f.defaultValue) {
    return <div className={`${cls} locked`} style={style} data-field={f.id} title="Filled in by the sender"><span className="sign-text" style={textStyle}>{f.defaultValue}</span></div>;
  }
  return (
    <div className={cls} style={style} data-field={f.id}>
      <input
        className="sign-input"
        style={textStyle}
        value={value?.text || ''}
        placeholder={f.label || (f.type === 'CNIC' ? '12345-1234567-1' : t.label)}
        maxLength={f.type === 'NAME' ? 200 : 500}
        inputMode={f.type === 'CNIC' || f.type === 'EMPLOYEE_ID' ? 'numeric' : f.type === 'EMAIL' ? 'email' : undefined}
        onChange={(e) => onText(e.target.value)}
      />
    </div>
  );
}

function DeclineModal({ onClose, onDecline }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title="Decline to sign?" onClose={onClose} footer={(
      <>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn danger" disabled={busy} onClick={async () => {
          setBusy(true);
          try { await onDecline(reason.trim()); } catch (e) { setError(e.message); setBusy(false); }
        }}>Decline</button>
      </>
    )}>
      <p>The document will be closed for all signers. You can tell the sender why (optional).</p>
      <textarea className="input" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason" />
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

function SimpleCard({ appName, title, body, children }) {
  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="brand big"><span className="brand-mark" />{appName}</div>
        <h1>{title}</h1>
        {body && <p className="muted">{body}</p>}
        {children}
        {openedFromApp() && <Link className="btn primary block sa-back" to="/app">Back to my documents</Link>}
      </div>
    </div>
  );
}
