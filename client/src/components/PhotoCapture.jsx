import { useCallback, useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';
import { toPngDataUrl } from '../lib/fingerprint.js';

/**
 * The guided sequence a signer is walked through before the photo is taken.
 * It is a *capture* procedure, not a verification: SignDesk records the photo and
 * the prompts that were shown, and claims nothing about whether a face was matched
 * or a liveness check was passed. Nothing here is ever simulated.
 */
const SEQUENCE = [
  { key: 'center', seconds: 2, prompt: 'Center your face inside the oval', hint: 'Face the camera in even light. No hat or sunglasses.' },
  { key: 'left', seconds: 3, prompt: 'Turn your head slowly to your left', hint: 'Keep going until the timer runs out.' },
  { key: 'right', seconds: 3, prompt: 'Now turn your head slowly to your right', hint: 'Keep going until the timer runs out.' },
  { key: 'hold', seconds: 3, prompt: 'Look straight ahead and hold still', hint: 'The photo is taken when the count reaches zero.' },
];
const TOTAL_SECONDS = SEQUENCE.reduce((n, s) => n + s.seconds, 0);

/**
 * Capture a profile photo with the device front camera, or upload an image.
 * onDone({ image, meta }) receives a PNG data URL.
 */
export default function PhotoCapture({ onDone, onClose, title = 'Add your profile photo', allowUpload = true }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const captureRef = useRef(null);
  const startedAtRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [stream, setStream] = useState(null);
  const [stage, setStage] = useState('idle');   // idle | running | done
  const [stepIdx, setStepIdx] = useState(0);
  const [msLeft, setMsLeft] = useState(0);

  const stopCamera = useCallback(() => {
    for (const track of streamRef.current?.getTracks?.() || []) track.stop();
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setStream(null);
  }, []);

  useEffect(() => () => stopCamera(), [stopCamera]);

  // Attach the stream once React has actually put the <video> on the page. Assigning it in the
  // same tick the element is created is a race: the ref is still null and the preview stays black.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !stream) return;
    v.srcObject = stream;
    v.play().catch(() => { /* autoplay policies; the frames still arrive */ });
  }, [stream]);

  const reset = () => { setStage('idle'); setStepIdx(0); setMsLeft(0); startedAtRef.current = null; };

  const cancelSequence = () => { reset(); stopCamera(); };

  const captureFrame = useCallback(async () => {
    const v = videoRef.current;
    // The first frames can lag the prompts on a slow camera; give them a moment rather than fail.
    for (let i = 0; i < 25 && v && !v.videoWidth; i += 1) await new Promise((r) => setTimeout(r, 100));
    if (!v || !v.videoWidth) { setError('The camera did not deliver a picture. Check that nothing else is using it, then start the check again.'); cancelSequence(); return; }
    try {
      const side = Math.min(v.videoWidth, v.videoHeight);
      const sx = Math.max(0, (v.videoWidth - side) / 2);
      const sy = Math.max(0, (v.videoHeight - side) / 2);
      const out = 720;
      const c = document.createElement('canvas');
      c.width = out;
      c.height = out;
      const ctx = c.getContext('2d');
      // Mirror the front-camera preview so the saved photo matches what the signer saw.
      ctx.translate(out, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(v, sx, sy, side, side, 0, 0, out, out);
      setResult({
        image: c.toDataURL('image/png'),
        meta: {
          device: 'Webcam (front camera)',
          method: 'device',
          guided: true,
          prompts: SEQUENCE.map((s) => ({ step: s.key, prompt: s.prompt, seconds: s.seconds })),
          guidedSeconds: TOTAL_SECONDS,
          sequenceStartedAt: startedAtRef.current,
          capturedAt: new Date().toISOString(),
        },
      });
      setStage('done');
      stopCamera();
    } catch (e) {
      setError(e?.message || 'Could not capture the photo.');
      cancelSequence();
    }
  }, [stopCamera]);
  captureRef.current = captureFrame;

  // Walk the prompts, one step at a time, then take the photo.
  useEffect(() => {
    if (stage !== 'running') return undefined;
    const step = SEQUENCE[stepIdx];
    if (!step) { captureRef.current(); return undefined; }
    const ends = Date.now() + step.seconds * 1000;
    setMsLeft(step.seconds * 1000);
    const id = setInterval(() => {
      const rem = ends - Date.now();
      if (rem <= 0) { clearInterval(id); setMsLeft(0); setStepIdx((i) => i + 1); } else setMsLeft(rem);
    }, 100);
    return () => clearInterval(id);
  }, [stage, stepIdx]);

  const startCheck = async () => {
    setError('');
    setResult(null);
    setBusy(true);
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = media;
      setStream(media);
      startedAtRef.current = new Date().toISOString();
      setStepIdx(0);
      setStage('running');
    } catch (e) {
      setError(e?.name === 'NotAllowedError'
        ? 'Camera access was blocked. Allow camera access in the browser, or upload a photo instead.'
        : e?.name === 'NotFoundError'
          ? 'No camera was found on this device. You can upload a photo instead.'
          : (e?.message || 'Could not start the camera.'));
      stopCamera();
      reset();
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
      setResult({ image, meta: { device: 'Uploaded photo', method: 'upload', guided: false, capturedAt: new Date().toISOString() } });
      setStage('done');
      stopCamera();
    } catch (err) {
      setError(err?.message || 'Could not read that image.');
    } finally {
      URL.revokeObjectURL(url);
      setBusy(false);
      e.target.value = '';
    }
  };

  const close = () => { stopCamera(); onClose(); };
  const step = stage === 'running' ? SEQUENCE[Math.min(stepIdx, SEQUENCE.length - 1)] : null;
  const secondsLeft = Math.ceil(msLeft / 1000);
  const elapsed = SEQUENCE.slice(0, stepIdx).reduce((n, s) => n + s.seconds, 0)
    + (step ? step.seconds - msLeft / 1000 : 0);

  return (
    <Modal
      wide
      title={title}
      onClose={close}
      footer={(
        <>
          <button type="button" className="btn ghost" onClick={close}>Cancel</button>
          <button type="button" className="btn primary" disabled={!result || busy} onClick={() => onDone(result)}>Use this photo</button>
        </>
      )}
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        Follow the prompts on screen. The photo is taken automatically at the end of the {TOTAL_SECONDS}-second
        check and saved on the signed document.
      </p>

      {error && <div className="alert error" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="liveness">
        <div className="liveness-main">
        <div className="liveness-stage">
          {result ? (
            <img className="liveness-shot" src={result.image} alt="Captured photo" />
          ) : (
            <>
              {stream
                ? <video ref={videoRef} autoPlay playsInline muted />
                : <p className="muted small liveness-idle">The camera preview appears here once the check starts.</p>}
              {stream && <div className={`liveness-oval${step?.key === 'hold' ? ' hold' : ''}`} aria-hidden="true" />}
              {step && (
                <div className="liveness-prompt" role="status" aria-live="polite">
                  <strong>{step.prompt}</strong>
                  <span>{step.key === 'hold' ? `Photo in ${secondsLeft}…` : `${secondsLeft}s`}</span>
                </div>
              )}
            </>
          )}
        </div>
        <div className="liveness-actions">
          {stage === 'idle' && (
            <button type="button" className="btn primary" onClick={startCheck} disabled={busy}>
              {busy ? 'Starting camera…' : 'Start live photo check'}
            </button>
          )}
          {stage === 'running' && (
            <button type="button" className="btn ghost" onClick={cancelSequence}>Stop the check</button>
          )}
          {stage === 'done' && (
            <button type="button" className="btn ghost" onClick={() => { setResult(null); reset(); void startCheck(); }} disabled={busy}>
              Take it again
            </button>
          )}
          {allowUpload && stage !== 'running' && (
            <label className={`btn ghost${busy ? ' disabled' : ''}`} style={{ cursor: busy ? 'default' : 'pointer' }}>
              Upload photo instead
              <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden onChange={onFile} disabled={busy} />
            </label>
          )}
        </div>
        </div>

        <div className="liveness-side">
          <ol className="liveness-steps">
            {SEQUENCE.map((s, i) => (
              <li key={s.key} className={stage === 'done' || i < stepIdx ? 'done' : (stage === 'running' && i === stepIdx ? 'current' : '')}>
                <span className="liveness-tick" aria-hidden="true">{stage === 'done' || i < stepIdx ? '✓' : i + 1}</span>
                <span>
                  {s.prompt}
                  {stage === 'running' && i === stepIdx && <em className="liveness-hint">{s.hint}</em>}
                </span>
              </li>
            ))}
          </ol>
          {stage === 'running' && (
            <>
              <div className="liveness-progress"><span style={{ width: `${Math.min(100, (elapsed / TOTAL_SECONDS) * 100)}%` }} /></div>
              <p className="small muted">{Math.max(0, Math.ceil(TOTAL_SECONDS - elapsed))}s of {TOTAL_SECONDS}s remaining</p>
            </>
          )}
          <p className="small muted">
            SignDesk saves this photo and the prompts you were shown, with the time of each. It does not
            run face matching and does not score the result.
          </p>
        </div>
      </div>

    </Modal>
  );
}
