import { useCallback, useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';
import { api } from '../api.js';
import { DRIVERS, ENABLED_DRIVERS, DEFAULT_DRIVER, toPngDataUrl } from '../lib/fingerprint.js';
import { IN_APP, connectorStatus, connectorCapture, connectorCancel, describeCaptureError } from '../lib/connector.js';

const STORAGE_KEY = 'fp-driver';
const CAPTURE_SECONDS = 30;

/**
 * Captures a thumbprint or fingerprint for one field.
 *  - "connector": a live capture with the ZK9500 through the SignDesk Connector, bound to a server-side
 *    capture session for this signer, field and document version (needs `live`).
 *  - other vendor services, or an uploaded image (not offered when the field is scanner-only).
 * onDone({ image, meta, biometricSessionId? }) receives a PNG data URL and capture details.
 *
 * live = { token, headers, fieldId, consentText } — the signing link's token and headers.
 */
export default function FingerprintCapture({ onDone, onClose, finger = false, digit: digitHint, live = null, scannerOnly = false }) {
  // Thumbprint and Fingerprint fields capture the same way; only the wording differs.
  const print = finger ? 'fingerprint' : 'thumbprint';
  const digit = digitHint || (finger ? 'finger' : 'thumb');
  const drivers = scannerOnly ? ['connector'] : ENABLED_DRIVERS.filter((d) => d !== 'connector' || live);
  const saved = localStorage.getItem(STORAGE_KEY);
  const initial = drivers.includes(saved) ? saved : drivers.includes(DEFAULT_DRIVER) ? DEFAULT_DRIVER : drivers[0];
  const [driverId, setDriverId] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const driver = DRIVERS[driverId];
  const connectorRef = useRef(null);

  const pickDriver = (id) => {
    connectorRef.current?.discard();
    setDriverId(id);
    localStorage.setItem(STORAGE_KEY, id);
    setError('');
    setResult(null);
  };

  const close = () => {
    connectorRef.current?.discard();
    onClose();
  };

  const capture = async () => {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const r = await driver.capture({ timeoutSec: 15 });
      setResult({ image: r.image, meta: { device: r.device, quality: r.quality, nfiq: r.nfiq, method: 'device', capturedAt: new Date().toISOString() } });
    } catch (e) {
      setError(e.message || 'Capture failed');
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/^image\/(png|jpeg|bmp|webp)$/.test(file.type)) {
      setError('Choose a PNG, JPEG, BMP or WebP image');
      return;
    }
    const url = URL.createObjectURL(file);
    try {
      const image = await toPngDataUrl(url);
      setResult({ image, meta: { device: 'Uploaded image', method: 'upload', capturedAt: new Date().toISOString() } });
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const lowQuality = result?.meta?.quality != null && result.meta.quality < 40;

  return (
    <Modal
      title={`Add your ${print}`}
      onClose={close}
      footer={(
        <>
          <button type="button" className="btn ghost" onClick={close}>Cancel</button>
          <button
            type="button"
            className="btn primary"
            disabled={!result || busy}
            onClick={() => { connectorRef.current?.keep(); onDone(result); }}
          >
            Use this {print}
          </button>
        </>
      )}
    >
      {drivers.length > 1 && (
        <label className="field-label">
          Capture method
          <select className="input" value={driverId} onChange={(e) => pickDriver(e.target.value)} disabled={busy}>
            {drivers.map((id) => <option key={id} value={id}>{DRIVERS[id].name}</option>)}
          </select>
        </label>
      )}
      {scannerOnly && <p className="small muted">This {print} must be captured live with the fingerprint scanner.</p>}

      {driverId === 'connector' ? (
        <ConnectorCapture
          control={connectorRef}
          live={live}
          print={print}
          digit={digit}
          onBusy={setBusy}
          onResult={setResult}
          canUpload={drivers.includes('upload')}
          onUseUpload={() => pickDriver('upload')}
        />
      ) : (
        <div className="fp-stage">
          <div className={`fp-preview ${busy ? 'scanning' : ''}`}>
            {result ? <img src={result.image} alt={`Captured ${print}`} /> : <FingerprintIcon />}
          </div>
          <div className="fp-info">
            {driverId === 'upload' ? (
              <>
                <p>Upload a clear scan or photo of your {print}.</p>
                <div className="row gap wrap">
                  {/* On phones and tablets this opens the camera directly. */}
                  <label className="btn primary touch-only">
                    Take photo
                    <input type="file" accept="image/*" capture="environment" hidden onChange={onFile} />
                  </label>
                  <label className="btn">
                    Choose image
                    <input type="file" accept="image/png,image/jpeg,image/bmp,image/webp" hidden onChange={onFile} />
                  </label>
                </div>
              </>
            ) : (
              <>
                <p>{busy ? `Place your ${digit} flat on the scanner…` : `Click Scan, then place your ${digit} flat on the scanner.`}</p>
                <button type="button" className="btn" onClick={capture} disabled={busy}>
                  {busy ? 'Scanning…' : result ? 'Scan again' : `Scan ${print}`}
                </button>
              </>
            )}
            {result?.meta?.quality != null && (
              <p className={`small ${lowQuality ? 'warn-text' : 'muted'}`}>
                Image quality: {result.meta.quality}{lowQuality ? ' (low; consider scanning again)' : ''}
              </p>
            )}
          </div>
        </div>
      )}
      {error && <div className="alert error">{error}</div>}
    </Modal>
  );
}

/**
 * Live capture through the SignDesk Connector:
 *  1. check the connector and scanner, 2. explicit consent, 3. open a capture session on the server
 *  (single-use token), 4. the connector captures and delivers the image to the server, 5. preview from
 *  the server, 6. recapture discards the old session. Unused sessions are cancelled on close.
 */
function ConnectorCapture({ control, live, print, digit, onBusy, onResult, canUpload, onUseUpload }) {
  const [status, setStatus] = useState(null);            // connector status; null while checking
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState('idle');            // idle | starting | waiting | loading | done | failed
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const [left, setLeft] = useState(CAPTURE_SECONDS);
  const session = useRef(null);                          // { id, used }
  const abort = useRef(null);
  const base = `/sign/${live?.token}/biometric-sessions`;

  const discardSession = useCallback(() => {
    const s = session.current;
    session.current = null;
    if (!s || s.used) return;
    abort.current?.abort();
    connectorCancel(s.id);
    api(`${base}/${s.id}`, { method: 'DELETE', headers: live.headers }).catch(() => {});
  }, [base, live]);

  // The parent tells us when the capture is used (keep the session) or the dialog closes (discard it).
  useEffect(() => {
    control.current = {
      keep: () => { if (session.current) session.current.used = true; },
      discard: discardSession,
    };
    return () => { control.current = null; };
  }, [control, discardSession]);

  const check = useCallback(async () => {
    setStatus(await connectorStatus());
  }, []);

  useEffect(() => { check(); }, [check]);
  // Until the scanner is ready, look again every few seconds (so plugging it in is noticed).
  const ready = status?.reachable && status.paired && status.scanner?.connected;
  useEffect(() => {
    if (ready || phase === 'waiting') return undefined;
    const t = setInterval(check, 4000);
    return () => clearInterval(t);
  }, [ready, phase, check]);

  useEffect(() => {
    if (phase !== 'waiting') return undefined;
    setLeft(CAPTURE_SECONDS);
    const t = setInterval(() => setLeft((n) => Math.max(0, n - 1)), 1000);
    return () => clearInterval(t);
  }, [phase]);

  const start = async () => {
    setError('');
    setPreview(null);
    onResult(null);
    discardSession();                                    // recapture: the earlier capture is discarded
    onBusy(true);
    setPhase('starting');
    let sid = null;
    try {
      const st = await connectorStatus();
      setStatus(st);
      if (!st.reachable) throw Object.assign(new Error(st.error), { code: 'unreachable' });
      if (!st.paired) throw Object.assign(new Error(''), { code: 'not_paired' });
      if (!st.scanner?.connected) throw Object.assign(new Error(''), { code: 'no_device' });

      const opened = await api(base, {
        method: 'POST', headers: live.headers, body: { fieldId: live.fieldId, connectorId: st.connectorId, consent: true },
      });
      sid = opened.session.id;
      session.current = { id: sid, used: false };
      setPhase('waiting');
      abort.current = new AbortController();
      await connectorCapture({ sessionId: sid, captureToken: opened.captureToken, timeoutSec: CAPTURE_SECONDS, signal: abort.current.signal });

      setPhase('loading');
      const got = await api(`${base}/${sid}`, { headers: live.headers });
      if (got.session.status !== 'CAPTURED' || !got.preview) throw new Error('The server did not receive the capture. Try again.');
      setPreview({ image: got.preview, device: got.session.device });
      setPhase('done');
      onResult({
        image: got.preview,
        biometricSessionId: sid,
        meta: { method: 'scanner', device: got.session.device?.model, capturedAt: got.session.capturedAt },
      });
    } catch (e) {
      // A capture that didn't finish is discarded on the server too.
      if (session.current?.id === sid) discardSession();
      setPhase(e.code === 'cancelled' ? 'idle' : 'failed');
      setError(e.code === 'cancelled' ? '' : describeCaptureError(e, digit));
      if (['no_device', 'unreachable', 'not_paired'].includes(e.code)) check();
    } finally {
      abort.current = null;
      onBusy(false);
    }
  };

  const cancel = () => {
    const s = session.current;
    if (s) connectorCancel(s.id);
    abort.current?.abort();
  };

  const busy = ['starting', 'waiting', 'loading'].includes(phase);
  const canStart = ready && consent && !busy;

  return (
    <>
      <ConnectorIndicator status={status} onCheck={check} busy={busy} />
      <label className="consent-check">
        <input type="checkbox" checked={consent} disabled={busy} onChange={(e) => setConsent(e.target.checked)} />
        <span>{live?.consentText || `I consent to my ${print} being captured with a fingerprint scanner and placed on this document as part of my signature.`}</span>
      </label>

      <div className="fp-stage">
        <div className={`fp-preview ${phase === 'waiting' ? 'scanning' : ''}`}>
          {preview ? <img src={preview.image} alt={`Captured ${print}`} /> : <FingerprintIcon />}
        </div>
        <div className="fp-info">
          {phase === 'waiting' ? (
            <>
              <p><strong>Place your {digit} flat on the scanner now.</strong></p>
              <div className="fp-progress" aria-label={`${left} seconds left`}><span style={{ width: `${(left / CAPTURE_SECONDS) * 100}%` }} /></div>
              <p className="small muted">{left} s left</p>
              <button type="button" className="btn" onClick={cancel}>Stop</button>
            </>
          ) : phase === 'starting' ? (
            <p>Getting the scanner ready…</p>
          ) : phase === 'loading' ? (
            <p>Captured. Loading the preview…</p>
          ) : phase === 'done' ? (
            <>
              <p>Check that the {print} is clear. If it is smudged or faint, scan again.</p>
              {preview?.device && <p className="small muted">Scanner: {preview.device.model}{preview.device.serial ? `, serial ${preview.device.serial}` : ''}</p>}
              <button type="button" className="btn" onClick={start} disabled={!canStart}>Scan again</button>
            </>
          ) : (
            <>
              <p>{consent ? `Click Scan, then place your ${digit} on the scanner.` : 'Tick the consent box above to use the scanner.'}</p>
              <button type="button" className="btn primary" onClick={start} disabled={!canStart}>{phase === 'failed' ? 'Try again' : `Scan ${print}`}</button>
            </>
          )}
        </div>
      </div>
      {error && (
        <div className="alert error">
          {error}
          {canUpload && !ready && <> {' '}<button type="button" className="link-btn" onClick={onUseUpload}>Upload an image instead</button></>}
        </div>
      )}
    </>
  );
}

function ConnectorIndicator({ status, onCheck, busy }) {
  let dot = 'off';
  let text = 'Looking for the fingerprint scanner…';
  if (status) {
    if (!status.reachable) text = IN_APP ? status.error || 'The scanner is not available in this app' : 'SignDesk Connector not found on this computer';
    else if (!status.paired) { dot = 'warn'; text = IN_APP ? 'This device is not paired for live capture yet (Settings → Fingerprint scanner)' : 'SignDesk Connector is not paired yet'; }
    else if (!status.scanner?.connected) { dot = 'warn'; text = status.scanner?.problem || 'No fingerprint scanner connected'; }
    else { dot = 'ok'; text = `Scanner ready: ${status.scanner.model}${status.scanner.serial ? ` (${status.scanner.serial})` : ''}`; }
  }
  return (
    <div className="conn-status" role="status">
      <span className={`dot ${dot}`} aria-hidden="true" />
      <span>{text}</span>
      {status && dot !== 'ok' && !busy && <button type="button" className="link-btn" onClick={onCheck}>Check again</button>}
    </div>
  );
}

function FingerprintIcon() {
  return (
    <svg viewBox="0 0 64 64" width="72" height="72" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M20 18a18 18 0 0 1 30 13v6" />
      <path d="M14 28a18 18 0 0 1 3-7" />
      <path d="M24 46c2-5 2-10 2-15a6 6 0 0 1 12 0c0 7-1 13-4 19" />
      <path d="M18 42c1-4 2-7 2-11a12 12 0 0 1 24 0c0 6-1 11-3 16" />
      <path d="M32 31c0 9-2 17-6 23" />
      <path d="M49 44c-1 4-2 7-4 10" />
    </svg>
  );
}
