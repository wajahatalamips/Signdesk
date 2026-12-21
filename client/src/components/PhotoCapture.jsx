import { useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';
import { toPngDataUrl } from '../lib/fingerprint.js';

/**
 * Capture a profile photo using the device front camera / webcam, or upload an image.
 * onDone({ image, meta }) receives a PNG data URL.
 */
export default function PhotoCapture({ onDone, onClose, title = 'Add your profile photo' }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);

  const stopCamera = () => {
    for (const track of streamRef.current?.getTracks?.() || []) track.stop();
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraReady(false);
    setCameraOn(false);
  };

  useEffect(() => () => stopCamera(), []);

  const startCamera = async () => {
    setError('');
    setBusy(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOn(true);
      // Wait a tick for video element to mount.
      requestAnimationFrame(async () => {
        const v = videoRef.current;
        if (!v) return;
        v.srcObject = stream;
        try { await v.play(); } catch { /* autoplay policies */ }
        setCameraReady(true);
      });
    } catch (e) {
      const msg = e?.name === 'NotAllowedError'
        ? 'Camera access was blocked. Allow camera access in the browser, or upload a photo instead.'
        : e?.name === 'NotFoundError'
          ? 'No camera was found on this device. You can upload a photo instead.'
          : (e?.message || 'Could not start the camera.');
      setError(msg);
      stopCamera();
    } finally {
      setBusy(false);
    }
  };

  const captureFrame = async () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) { setError('Camera is not ready yet.'); return; }
    setBusy(true);
    setError('');
    try {
      const side = Math.min(v.videoWidth, v.videoHeight);
      const sx = Math.max(0, (v.videoWidth - side) / 2);
      const sy = Math.max(0, (v.videoHeight - side) / 2);
      const out = 720;
      const c = document.createElement('canvas');
      c.width = out;
      c.height = out;
      const ctx = c.getContext('2d');
      // Mirror front-camera preview so the captured photo matches what user sees.
      ctx.translate(out, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(v, sx, sy, side, side, 0, 0, out, out);
      const image = c.toDataURL('image/png');
      setResult({
        image,
        meta: { device: 'Webcam (front camera)', method: 'device', capturedAt: new Date().toISOString() },
      });
      stopCamera();
    } catch (e) {
      setError(e?.message || 'Could not capture photo.');
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/^image\/(png|jpeg|jpg|webp|bmp)$/i.test(file.type) && !/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
      setError('Choose a PNG, JPG, WEBP or BMP image.');
      return;
    }
    setBusy(true);
    setError('');
    const url = URL.createObjectURL(file);
    try {
      const image = await toPngDataUrl(url, { maxSide: 1200 });
      setResult({ image, meta: { device: 'Uploaded photo', method: 'upload', capturedAt: new Date().toISOString() } });
      stopCamera();
    } catch (err) {
      setError(err?.message || 'Could not read that image.');
    } finally {
      URL.revokeObjectURL(url);
      setBusy(false);
      e.target.value = '';
    }
  };

  const retake = () => {
    setResult(null);
    setError('');
    void startCamera();
  };

  return (
    <Modal
      title={title}
      onClose={() => { stopCamera(); onClose(); }}
      footer={(
        <>
          <button type="button" className="btn ghost" onClick={() => { stopCamera(); onClose(); }}>Cancel</button>
          <button type="button" className="btn primary" disabled={!result || busy} onClick={() => onDone(result)}>Use this photo</button>
        </>
      )}
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        Use your front camera / webcam to take a live photo, or upload an image. The photo will be saved on the signed document.
      </p>

      {error && <div className="alert error" style={{ marginBottom: 12 }}>{error}</div>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center' }}>
        {!result && (
          <div style={{ width: 'min(320px, 100%)', aspectRatio: '1 / 1', background: '#0f172a', borderRadius: 12, overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
            {cameraOn ? (
              <video ref={videoRef} autoPlay playsInline muted style={{ width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)' }} />
            ) : (
              <div className="muted small" style={{ padding: 16, textAlign: 'center' }}>Camera preview will appear here.</div>
            )}
          </div>
        )}

        {result?.image && (
          <div style={{ width: 'min(320px, 100%)', aspectRatio: '1 / 1', background: '#f8fafc', borderRadius: 12, overflow: 'hidden', border: '1px solid #e2e8f0' }}>
            <img src={result.image} alt="Profile preview" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
          {!cameraOn && !result && (
            <button type="button" className="btn primary" onClick={startCamera} disabled={busy}>
              {busy ? 'Starting camera…' : 'Start front camera'}
            </button>
          )}
          {cameraOn && !result && (
            <>
              <button type="button" className="btn primary" onClick={captureFrame} disabled={busy || !cameraReady}>
                {busy ? 'Capturing…' : 'Capture photo'}
              </button>
              <button type="button" className="btn ghost" onClick={stopCamera} disabled={busy}>Stop camera</button>
            </>
          )}
          {result && (
            <button type="button" className="btn ghost" onClick={retake} disabled={busy}>Retake</button>
          )}
          <label className={`btn ghost${busy ? ' disabled' : ''}`} style={{ cursor: busy ? 'default' : 'pointer' }}>
            Upload photo
            <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden onChange={onFile} disabled={busy} />
          </label>
        </div>
      </div>
    </Modal>
  );
}
