import { useState } from 'react';
import Modal from './Modal.jsx';
import { DRIVERS, ENABLED_DRIVERS, DEFAULT_DRIVER, toPngDataUrl } from '../lib/fingerprint.js';

const STORAGE_KEY = 'fp-driver';

/**
 * Captures a thumbprint from a USB fingerprint scanner (through the vendor's local service),
 * or from an uploaded image when no scanner is available.
 * onDone({ image, meta }) receives a PNG data URL and capture details.
 */
export default function FingerprintCapture({ onDone, onClose, finger = false }) {
  // Thumbprint and Fingerprint fields capture the same way; only the wording differs.
  const print = finger ? 'fingerprint' : 'thumbprint';
  const digit = finger ? 'finger' : 'thumb';
  const saved = localStorage.getItem(STORAGE_KEY);
  const [driverId, setDriverId] = useState(ENABLED_DRIVERS.includes(saved) ? saved : DEFAULT_DRIVER);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const driver = DRIVERS[driverId];

  const pickDriver = (id) => {
    setDriverId(id);
    localStorage.setItem(STORAGE_KEY, id);
    setError('');
    setResult(null);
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
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={!result} onClick={() => onDone(result)}>Use this {print}</button>
        </>
      )}
    >
      {ENABLED_DRIVERS.length > 1 && (
        <label className="field-label">
          Capture method
          <select className="input" value={driverId} onChange={(e) => pickDriver(e.target.value)}>
            {ENABLED_DRIVERS.map((id) => <option key={id} value={id}>{DRIVERS[id].name}</option>)}
          </select>
        </label>
      )}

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
      {error && <div className="alert error">{error}</div>}
    </Modal>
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
