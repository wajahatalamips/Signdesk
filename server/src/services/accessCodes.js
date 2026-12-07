import crypto from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';

/*
 * Staff access codes for the signer app. A staff member types their code to unlock the app for an
 * employee, so the server must find the account from the code alone: codes are stored as an
 * HMAC keyed with a secret derived from JWT_SECRET (searchable and unique, useless without the
 * secret). Changing JWT_SECRET therefore invalidates every access code.
 * Short codes are protected by rate limits and lockouts, not by the hash.
 */
const key = crypto.createHash('sha256').update(`signdesk/access-code/${config.jwtSecret}`).digest();

export const codeHmac = (code) => crypto.createHmac('sha256', key).update(String(code)).digest('hex');

export const MIN_CODE = 6;

/** '' removes the code. */
export const accessCodeSchema = z.string().trim().max(32)
  .refine((v) => v === '' || v.length >= MIN_CODE, `Use at least ${MIN_CODE} characters`);

/** Same message whatever the reason, so setting a code never reveals someone else's. */
export const CODE_TAKEN = "This code can't be used. Choose a different one.";
