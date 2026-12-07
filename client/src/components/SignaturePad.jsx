import { useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';

const FONTS = [
  { label: 'Script', css: 'italic 54px "Segoe Script", "Brush Script MT", "Snell Roundhand", cursive' },
  { label: 'Classic', css: 'italic 50px Georgia, "Times New Roman", serif' },
  { label: 'Plain', css: '46px "Segoe UI", Helvetica, Arial, sans-serif' },
];

/** Trim transparent borders from a canvas and return a PNG data URL. */
function trimmedPng(canvas) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const pad = 6;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad); maxY = Math.min(height - 1, maxY + pad);
  const out = document.createElement('canvas');
  out.width = maxX - minX + 1;
  out.height = maxY - minY + 1;
  out.getContext('2d').drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

/**
 * Lets the signer use a saved signature, or draw / type a new one.
 *
 * saved:      { image, source: 'account' | 'device' | 'details' } or null ('details': saved on the sender's contact)
 * saveOption: 'account' | 'device' | null. Shows a "save for next time" checkbox
 * onDone({ image, method, remember }) receives a transparent PNG data URL.
 *   method is 'saved' when the saved one was used unchanged.
 * onForget(): called when the user removes their saved signature from here.
 */
export default function SignaturePad({
  kind = 'signature', defaultText = '', saved = null, saveOption = null,
  title: titleOverride, confirmLabel, onDone, onClose, onForget,
}) {
  const [mode, setMode] = useState(saved ? 'saved' : 'draw');
  const [text, setText] = useState(defaultText);
  const [font, setFont] = useState(0);
  const [color, setColor] = useState('#0f172a');
  const [empty, setEmpty] = useState(true);
  // Replacing an existing saved signature defaults to updating it.
  const [remember, setRemember] = useState(!!saved);
  const canvasRef = useRef(null);
  const drawing = useRef(null);

  useEffect(() => {
    if (mode !== 'draw') return;
    const c = canvasRef.current;
    const dpr = window.devicePixelRatio || 1;
    const rect = c.getBoundingClientRect();
    c.width = rect.width * dpr;
    c.height = rect.height * dpr;
    const ctx = c.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    setEmpty(true);
  }, [mode]);

  const pos = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pressure || 0.5 };
  };
  const down = (e) => {
    e.preventDefault();
    canvasRef.current.setPointerCapture(e.pointerId);
    drawing.current = pos(e);
  };
  const move = (e) => {
    if (!drawing.current) return;
    const ctx = canvasRef.current.getContext('2d');
    const p = pos(e);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6 + p.p * 2.2;
    ctx.beginPath();
    ctx.moveTo(drawing.current.x, drawing.current.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    drawing.current = p;
    setEmpty(false);
  };
  const up = () => { drawing.current = null; };
  const clear = () => {
    const c = canvasRef.current;
    c.getContext('2d').clearRect(0, 0, c.width, c.height);
    setEmpty(true);
  };

  const typedPng = () => {
    const c = document.createElement('canvas');
    c.width = 900;
    c.height = 160;
    const ctx = c.getContext('2d');
    ctx.font = FONTS[font].css.replace(/\d+px/, (m) => `${parseInt(m, 10) * 1.6}px`);
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text.trim(), 20, 80, 860);
    return trimmedPng(c);
  };

  const done = () => {
    if (mode === 'saved') return onDone({ image: saved.image, method: 'saved', remember: false });
    const image = mode === 'draw' ? trimmedPng(canvasRef.current) : typedPng();
    if (image) onDone({ image, method: mode, remember: !!saveOption && remember });
  };

  const canSave = mode === 'saved' ? !!saved : mode === 'draw' ? !empty : text.trim().length > 0;
  const title = titleOverride || (kind === 'initials' ? 'Add your initials' : 'Add your signature');
  const thisKind = kind === 'initials' ? 'these initials' : 'this signature';
  const rememberLabel = saveOption === 'account'
    ? `Save ${thisKind} to my account${saved ? ' (replaces the saved one)' : ''}`
    : `Remember ${thisKind} on this device${saved ? ' (replaces the saved one)' : ''}`;

  return (
    <Modal
      title={title}
      onClose={onClose}
      wide
      footer={(
        <>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={!canSave} onClick={done}>
            {confirmLabel || (mode === 'saved' ? `Use saved ${kind}` : `Use ${thisKind}`)}
          </button>
        </>
      )}
    >
      <div className="tabs">
        {saved && <button type="button" className={mode === 'saved' ? 'active' : ''} onClick={() => setMode('saved')}>Saved</button>}
        <button type="button" className={mode === 'draw' ? 'active' : ''} onClick={() => setMode('draw')}>{saved ? 'Draw new' : 'Draw'}</button>
        <button type="button" className={mode === 'type' ? 'active' : ''} onClick={() => setMode('type')}>Type</button>
        <div className="spacer" />
        {mode !== 'saved' && ['#0f172a', '#1d4ed8', '#7f1d1d'].map((c) => (
          <button key={c} type="button" className={`swatch ${color === c ? 'active' : ''}`} style={{ background: c }}
            onClick={() => setColor(c)} aria-label={`Ink colour ${c}`} />
        ))}
      </div>

      {mode === 'saved' && saved && (
        <div className="saved-sig">
          <img src={saved.image} alt={`Saved ${kind}`} />
          <div className="saved-sig-meta">
            <span className="muted small">{saved.source === 'account' ? 'Saved to your account' : saved.source === 'details' ? 'Saved from your last document' : 'Remembered on this device'}</span>
            {onForget && saved.source !== 'details' && (
              <button type="button" className="btn small ghost danger" onClick={onForget}>
                {saved.source === 'account' ? 'Delete saved' : 'Forget on this device'}
              </button>
            )}
          </div>
        </div>
      )}

      {mode === 'draw' && (
        <div className="sig-canvas-wrap">
          <canvas
            ref={canvasRef}
            className="sig-canvas"
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerLeave={up}
          />
          <div className="sig-baseline" />
          <button type="button" className="btn small ghost sig-clear" onClick={clear}>Clear</button>
          {empty && <div className="sig-hint">Draw with your mouse, finger or stylus</div>}
        </div>
      )}

      {mode === 'type' && (
        <div>
          <input className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder={kind === 'initials' ? 'Your initials' : 'Your full name'} autoFocus maxLength={60} />
          <div className="font-choices">
            {FONTS.map((f, i) => (
              <button key={f.label} type="button" className={`font-choice ${font === i ? 'active' : ''}`} onClick={() => setFont(i)}
                style={{ font: f.css.replace(/\d+px/, '30px'), color }}>
                {text || (kind === 'initials' ? 'AB' : 'Your name')}
              </button>
            ))}
          </div>
        </div>
      )}

      {saveOption && mode !== 'saved' && (
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>
            {rememberLabel}
            {saveOption === 'device' && <span className="muted small"> Don't tick this on a shared or public computer.</span>}
          </span>
        </label>
      )}
      {!titleOverride && (
        <p className="muted small">By selecting “{confirmLabel || (mode === 'saved' ? `Use saved ${kind}` : `Use ${thisKind}`)}”, you agree {kind === 'initials' ? 'these electronic initials are your legal initials' : 'this electronic signature is your legal signature'}.</p>
      )}
    </Modal>
  );
}
