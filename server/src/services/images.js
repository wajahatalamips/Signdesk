import { badRequest } from '../http.js';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decode and validate a `data:image/png;base64,...` URL. */
export function decodePng(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw badRequest('Images must be PNG data URLs');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_IMAGE_BYTES) throw badRequest('Image is too large');
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) throw badRequest('Invalid PNG image');
  return buf;
}

export const toDataUrl = (buf) => `data:image/png;base64,${buf.toString('base64')}`;
