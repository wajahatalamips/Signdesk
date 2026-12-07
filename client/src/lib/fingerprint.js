// Fingerprint (thumbprint) capture drivers.
//
// Browsers cannot talk to USB fingerprint scanners directly. Scanner vendors ship a small
// background service that runs on the signer's PC and exposes capture over localhost; the
// web page calls that service. Each driver below wraps one vendor service and returns a PNG
// data URL plus quality info.
//
// "connector" (the SignDesk Connector for the ZK9500) is the supported scanner path; secugen and mantra
// are other vendors' local services (VITE_FP_DRIVERS chooses which are offered).
//
// Driver endpoints can be overridden at build time with VITE_FP_* environment variables.
// Verify the endpoint and response format against your device's SDK documentation; vendors
// occasionally change ports or field names between versions.

import { CONNECTOR_URL, NATIVE_CONNECTOR, appPaired } from './connector.js';

const env = import.meta.env;

/** Convert any browser-decodable image (BMP/JPEG/PNG base64) to a PNG data URL, cropped to its content. */
export async function toPngDataUrl(src, { maxSide = 600 } = {}) {
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error('The scanner returned an image the browser could not read'));
    i.src = src;
  });
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return c.toDataURL('image/png');
}

async function postJson(url, body, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function postForm(url, params, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: ctrl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function serviceError(driver, err) {
  if (err?.name === 'AbortError') return new Error('The scanner did not respond in time. Place your thumb on the scanner and try again.');
  if (err instanceof TypeError) {
    return new Error(
      `Could not reach the ${driver.name} service at ${driver.url}. Check that the scanner is plugged in and its ` +
      'service is running. If it uses https, open that address once in this browser and accept the certificate.',
    );
  }
  return err;
}

export const DRIVERS = {
  // ZKTeco ZK9500 through the SignDesk Connector (Windows). Unlike the drivers below, the image goes
  // from the connector to the server, bound to a single-use capture session; see lib/connector.js.
  connector: {
    id: 'connector',
    name: NATIVE_CONNECTOR ? 'Fingerprint scanner on this device' : 'Fingerprint scanner (SignDesk Connector)',
    url: NATIVE_CONNECTOR ? 'the SignDesk app' : CONNECTOR_URL,
    live: true,
  },

  // SecuGen Hamster series via SecuGen WebAPI (SgiBioSrv).
  secugen: {
    id: 'secugen',
    name: 'SecuGen (WebAPI)',
    url: env.VITE_FP_SECUGEN_URL || 'https://localhost:8443/SGIFPCapture',
    async capture({ timeoutSec = 15, quality = 50 } = {}) {
      let r;
      try {
        r = await postForm(this.url, {
          Timeout: String(timeoutSec * 1000),
          Quality: String(quality),
          licstr: env.VITE_FP_SECUGEN_LICENSE || '',
          templateFormat: 'ISO',
        }, (timeoutSec + 5) * 1000);
      } catch (e) {
        throw serviceError(this, e);
      }
      if (Number(r.ErrorCode) !== 0 || !r.BMPBase64) {
        throw new Error(`Scanner error ${r.ErrorCode}${r.ErrorDescription ? `: ${r.ErrorDescription}` : ''}`);
      }
      return {
        image: await toPngDataUrl(`data:image/bmp;base64,${r.BMPBase64}`),
        quality: r.ImageQuality != null ? Number(r.ImageQuality) : undefined,
        nfiq: r.NFIQ != null ? Number(r.NFIQ) : undefined,
        device: [r.Manufacturer || 'SecuGen', r.Model].filter(Boolean).join(' '),
      };
    },
  },

  // Mantra MFS100 / MFS110 via the Mantra client service.
  mantra: {
    id: 'mantra',
    name: 'Mantra MFS100',
    url: env.VITE_FP_MANTRA_URL || 'http://localhost:8004/mfs100/capture',
    async capture({ timeoutSec = 15, quality = 60 } = {}) {
      let r;
      try {
        r = await postJson(this.url, { Quality: String(quality), TimeOut: String(timeoutSec) }, (timeoutSec + 5) * 1000);
      } catch (e) {
        throw serviceError(this, e);
      }
      if (String(r.ErrorCode) !== '0' || !r.BitmapData) {
        throw new Error(`Scanner error ${r.ErrorCode}${r.ErrorDescription ? `: ${r.ErrorDescription}` : ''}`);
      }
      return {
        image: await toPngDataUrl(`data:image/bmp;base64,${r.BitmapData}`),
        quality: r.Quality != null ? Number(r.Quality) : undefined,
        nfiq: r.Nfiq != null ? Number(r.Nfiq) : undefined,
        device: 'Mantra MFS100',
      };
    },
  },

  // A USB scanner on the Android tablet/phone running the SignDesk signer app (ZKTeco via OTG).
  // The app injects window.SignDeskNative; capture is asynchronous, so the app answers by calling
  // window.__signdeskNativeResult(requestId, json) with { ok, image (base64 PNG), quality, device, error }.
  android: {
    id: 'android',
    name: 'Scanner on this device',
    url: 'the SignDesk app',
    async capture({ timeoutSec = 20 } = {}) {
      const bridge = window.SignDeskNative;
      if (!bridge?.captureFingerprint) throw new Error('Open this page in the SignDesk app to use the scanner.');
      const id = `fp${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
      const r = await new Promise((resolve, reject) => {
        const pending = (window.__signdeskNativePending ||= {});
        const timer = setTimeout(() => { delete pending[id]; reject(new Error('The scanner did not respond in time. Place your thumb on the scanner and try again.')); }, (timeoutSec + 10) * 1000);
        pending[id] = (json) => { clearTimeout(timer); delete pending[id]; try { resolve(JSON.parse(json)); } catch { reject(new Error('Unexpected answer from the scanner')); } };
        window.__signdeskNativeResult ||= (rid, json) => window.__signdeskNativePending?.[rid]?.(json);
        bridge.captureFingerprint(id, timeoutSec);
      });
      if (!r.ok || !r.image) throw new Error(r.error || 'No thumbprint was captured. Try again.');
      return {
        image: await toPngDataUrl(`data:image/png;base64,${r.image}`),
        quality: r.quality != null ? Number(r.quality) : undefined,
        device: r.device || 'Fingerprint scanner',
      };
    },
  },

  // Fallback with no scanner: the signer uploads a photo or scan of their thumbprint.
  upload: {
    id: 'upload',
    name: 'Upload an image',
    url: null,
  },
};

// Inside the SignDesk Android app the device's own scanner comes first (plus upload/camera as a fallback).
// A device paired for live capture (Settings → Fingerprint scanner in the app) uses the connector flow,
// so captures are recorded as live scanner captures; otherwise the older image-only 'android' driver.
const inApp = typeof window !== 'undefined' && !!window.SignDeskNative?.captureFingerprint;
const appDriver = appPaired() ? 'connector' : 'android';
const enabled = (inApp ? `${appDriver},upload` : (env.VITE_FP_DRIVERS || 'connector,secugen,mantra,upload'))
  .split(',').map((s) => s.trim()).filter((d) => DRIVERS[d] && (d !== 'android' || inApp));
export const ENABLED_DRIVERS = enabled.length ? enabled : ['upload'];
// Phones/tablets in a normal browser can't reach PC scanner services: start with photo/upload there.
const touchOnly = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches && !window.matchMedia?.('(pointer: fine)').matches;
export const DEFAULT_DRIVER = inApp ? appDriver
  : touchOnly && ENABLED_DRIVERS.includes('upload') ? 'upload'
  : ENABLED_DRIVERS.includes(env.VITE_FP_DEFAULT) ? env.VITE_FP_DEFAULT : ENABLED_DRIVERS[0];
