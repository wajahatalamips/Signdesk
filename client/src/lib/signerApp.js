import { api } from '../api.js';

/*
 * Signer app session (employee CNIC + a staff member's access code). Kept apart from the staff session cookie: the app sends
 * its token as a Bearer header. Shared tablets: the session also ends after IDLE_MINUTES without
 * a tap, so the next person never sees someone else's documents.
 */
const KEY = 'signdesk.signerApp';
export const IDLE_MINUTES = 5;

export function getSession() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!s?.token) return null;
    if (s.expiresAt && Date.now() > s.expiresAt) { clearSession(); return null; }
    return s;
  } catch {
    return null;
  }
}

export function saveSession({ token, employee, unlockedBy, expiresInHours }) {
  localStorage.setItem(KEY, JSON.stringify({ token, employee, unlockedBy, expiresAt: Date.now() + expiresInHours * 3600 * 1000 }));
}

export function clearSession() {
  localStorage.removeItem(KEY);
}

export function signerApi(path, opts = {}) {
  const s = getSession();
  return api(`/signer-app${path}`, { ...opts, headers: { ...(opts.headers || {}), ...(s ? { Authorization: `Bearer ${s.token}` } : {}) } });
}

export async function signOut() {
  try { if (getSession()) await signerApi('/logout', { method: 'POST' }); } catch { /* already ended */ }
  clearSession();
}

/** True when the signing page was opened from the signer app (adds "Back to my documents"). */
export const openedFromApp = () => new URLSearchParams(window.location.search).get('app') === '1';

/** The Android app's native bridge, if this page runs inside it. */
export const nativeBridge = () => (typeof window !== 'undefined' ? window.SignDeskNative : undefined);
