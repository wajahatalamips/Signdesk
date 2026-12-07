// The SignDesk Connector: the Windows app next to a ZKTeco ZK9500 that captures fingerprints.
// It listens on this PC only (http://127.0.0.1:52181) and accepts requests only from the SignDesk
// server it is paired with. The page never receives the image from the connector: the connector
// sends it straight to the server with the session's single-use capture token, and the page then
// reads a preview from the server.
//
// Inside the SignDesk Signer Android app the app itself is the connector (a paired device with the
// scanner on USB-OTG): the same calls go to window.SignDeskNative instead of the local web address.

const env = import.meta.env;
export const CONNECTOR_URL = (env.VITE_FP_CONNECTOR_URL || 'http://127.0.0.1:52181').replace(/\/$/, '');

/** Running inside the SignDesk Signer Android app (any version). */
export const IN_APP = typeof window !== 'undefined' && !!window.SignDeskNative;
/** The app can capture live (newer app versions). */
export const NATIVE_CONNECTOR = IN_APP && typeof window.SignDeskNative.connectorStatus === 'function';

export class ConnectorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const NOT_REACHABLE = 'The SignDesk Connector is not running on this computer, or it is not paired with this SignDesk server. '
  + 'Start it from the Start menu (it shows a fingerprint icon in the taskbar tray) and try again.';

async function call(path, { method = 'GET', body, timeoutMs, signal } = {}) {
  const ctrl = new AbortController();
  const timer = timeoutMs ? setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs) : null;
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${CONNECTOR_URL}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
      credentials: 'omit',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ConnectorError(data.code || 'error', data.error || `The connector answered ${res.status}`);
    return data;
  } catch (e) {
    if (e instanceof ConnectorError) throw e;
    if (signal?.aborted) throw new ConnectorError('cancelled', 'The capture was cancelled');
    if (ctrl.signal.aborted) throw new ConnectorError('unreachable', 'The SignDesk Connector did not answer in time.');
    // A network error: not running, blocked, or this site isn't allowed (the browser hides which).
    throw new ConnectorError('unreachable', NOT_REACHABLE);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The app answers asynchronous calls through window.__signdeskNativeResult(requestId, json). */
function nativeCall(invoke, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const id = `nc${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const pending = (window.__signdeskNativePending ||= {});
    window.__signdeskNativeResult ||= (rid, json) => window.__signdeskNativePending?.[rid]?.(json);
    const done = () => { clearTimeout(timer); delete pending[id]; signal?.removeEventListener('abort', onAbort); };
    const timer = setTimeout(() => { done(); reject(new ConnectorError('unreachable', 'The scanner did not answer in time.')); }, timeoutMs);
    const onAbort = () => { done(); reject(new ConnectorError('cancelled', 'The capture was cancelled')); };
    signal?.addEventListener('abort', onAbort);
    pending[id] = (json) => {
      done();
      let r;
      try { r = JSON.parse(json); } catch { reject(new ConnectorError('error', 'Unexpected answer from the app')); return; }
      if (r.ok) resolve(r);
      else reject(new ConnectorError(r.code || 'error', r.error || 'The capture failed'));
    };
    invoke(id);
  });
}

/** Whether this device (the app) is paired for live capture. Synchronous; false outside the app. */
export function appPaired() {
  if (!NATIVE_CONNECTOR) return false;
  try { return !!JSON.parse(window.SignDeskNative.connectorStatus()).paired; } catch { return false; }
}

/**
 * Connector and scanner state: { reachable, paired, connectorId, scanner: { connected, model, serial, problem }, busy }.
 * Never throws.
 */
export async function connectorStatus() {
  if (NATIVE_CONNECTOR) {
    try {
      return { reachable: true, ...JSON.parse(window.SignDeskNative.connectorStatus()) };
    } catch {
      return { reachable: false, error: 'The SignDesk app did not report the scanner state.' };
    }
  }
  if (IN_APP) {
    return { reachable: false, error: 'This version of the SignDesk app cannot capture fingerprints live. Install the latest version of the app.' };
  }
  try {
    const s = await call('/status', { timeoutMs: 2500 });
    return { reachable: true, ...s };
  } catch (e) {
    return { reachable: false, error: e.message };
  }
}

/** Ask the connector to capture for a session. Resolves when the server has the image. */
export function connectorCapture({ sessionId, captureToken, timeoutSec, signal }) {
  if (NATIVE_CONNECTOR) {
    const onAbort = () => window.SignDeskNative.connectorCancel(sessionId);
    signal?.addEventListener('abort', onAbort, { once: true });
    return nativeCall((id) => window.SignDeskNative.connectorCapture(id, sessionId, captureToken, timeoutSec), (timeoutSec + 40) * 1000, signal)
      .finally(() => signal?.removeEventListener('abort', onAbort));
  }
  return call('/capture', { method: 'POST', body: { sessionId, captureToken, timeoutSec }, timeoutMs: (timeoutSec + 20) * 1000, signal });
}

export async function connectorCancel(sessionId) {
  if (NATIVE_CONNECTOR) { try { window.SignDeskNative.connectorCancel(sessionId); } catch { /* ignore */ } return; }
  try { await call('/cancel', { method: 'POST', body: { sessionId }, timeoutMs: 3000 }); } catch { /* it stops on its own timeout */ }
}

/** What to tell the signer when a capture fails, and whether trying again can help. */
export function describeCaptureError(e, digit = 'finger') {
  switch (e?.code) {
    case 'timeout': return `No ${digit} was detected. Place your ${digit} flat on the scanner's glass and try again.`;
    case 'no_device': return IN_APP
      ? 'The fingerprint scanner is not connected. Connect it to this device with the USB-OTG cable, allow SignDesk to use it, and try again.'
      : 'The fingerprint scanner is not connected. Plug it into this computer (or try another USB port) and try again.';
    case 'busy': return 'The scanner is busy with another capture. Wait a moment and try again.';
    case 'cancelled': return 'The capture was cancelled.';
    case 'not_paired': return IN_APP
      ? 'This device is not paired for live fingerprint capture yet. Ask an administrator to pair it (Settings → Fingerprint scanner in the app).'
      : 'The SignDesk Connector on this computer is not paired yet. Ask an administrator to pair it.';
    case 'device_error': return `The scanner reported a problem: ${e.message}. Unplug it, plug it back in and try again.`;
    default: return e?.message || 'The capture failed. Try again.';
  }
}
