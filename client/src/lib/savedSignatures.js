import { api } from '../api.js';

// Saved signatures come from two places:
//  - "account": stored on the server for a signed-in user (only ever returned to that user).
//  - "device": stored in this browser's localStorage for signers without an account,
//    only when they tick "Remember on this device". Kept per signer so people sharing
//    a computer don't see each other's signatures.

const deviceKey = (kind, who) => `sd-sig:${kind}:${who.trim().toLowerCase()}`;

export function signerKey(recipient) {
  return recipient.email || recipient.name;
}

export function getDeviceSignature(kind, who) {
  try {
    const v = JSON.parse(localStorage.getItem(deviceKey(kind, who)) || 'null');
    return v?.image?.startsWith('data:image/png;base64,') ? { ...v, source: 'device' } : null;
  } catch {
    return null;
  }
}

export function setDeviceSignature(kind, who, image, method) {
  try {
    localStorage.setItem(deviceKey(kind, who), JSON.stringify({ image, method, savedAt: new Date().toISOString() }));
  } catch {
    // storage full or disabled: just don't remember
  }
}

export function forgetDeviceSignature(kind, who) {
  localStorage.removeItem(deviceKey(kind, who));
}

export async function getAccountSignatures() {
  const d = await api('/me/signatures');
  const out = {};
  for (const [kind, v] of Object.entries(d.signatures)) out[kind] = { ...v, source: 'account' };
  return out;
}

export const saveAccountSignature = (kind, image, method) =>
  api(`/me/signatures/${kind}`, { method: 'PUT', body: { image, method } });

export const deleteAccountSignature = (kind) => api(`/me/signatures/${kind}`, { method: 'DELETE' });
