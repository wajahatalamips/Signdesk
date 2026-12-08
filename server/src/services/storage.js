import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

// Files are stored under STORAGE_DIR with server-generated names only;
// user input never becomes part of a path.

export async function ensureStorage() {
  for (const sub of ['documents', 'images', 'images/employee-biometrics', 'keys', 'templates']) {
    await fs.mkdir(path.join(config.storageDir, sub), { recursive: true });
  }
}

function resolveSafe(rel) {
  const full = path.resolve(config.storageDir, rel);
  if (!full.startsWith(config.storageDir + path.sep)) throw new Error('Invalid storage path');
  return full;
}

export async function saveFile(sub, ext, buffer) {
  const rel = path.posix.join(sub, `${crypto.randomUUID()}.${ext}`);
  const full = resolveSafe(rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buffer);
  return rel;
}

export const readFile = (rel) => fs.readFile(resolveSafe(rel));
export const filePath = (rel) => resolveSafe(rel);
export const deleteFile = (rel) => fs.rm(resolveSafe(rel), { force: true });

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
