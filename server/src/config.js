import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function required(name, fallback) {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing required env var ${name}`);
  return v;
}

const isProd = process.env.NODE_ENV === 'production';

export const config = {
  isProd,
  appName: process.env.APP_NAME || 'SignDesk',
  port: Number(process.env.PORT || 4000),
  // Public URL of the web app; used to build signing links and reset links.
  appUrl: (process.env.APP_URL || 'http://localhost:5173').replace(/\/$/, ''),
  databaseUrl: required('DATABASE_URL', isProd ? undefined : 'postgres://signdesk:signdesk@localhost:5433/signdesk'),
  jwtSecret: required('JWT_SECRET', isProd ? undefined : 'dev-only-insecure-secret-change-me'),
  jwtTtl: process.env.JWT_TTL || '7d',
  storageDir: path.resolve(root, process.env.STORAGE_DIR || 'storage'),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 20),
  // PKCS#12 certificate used to digitally sign completed PDFs.
  // If not provided, a self-signed certificate is generated into the storage dir on first start.
  signingCertPath: process.env.SIGNING_CERT_P12 || '',
  signingCertPassphrase: process.env.SIGNING_CERT_PASSPHRASE || '',
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'no-reply@localhost',
  },
  // Account created (or promoted) as Super admin on startup.
  superAdmin: {
    email: (process.env.SUPER_ADMIN_EMAIL || '').trim(),
    password: process.env.SUPER_ADMIN_PASSWORD || '',
    name: process.env.SUPER_ADMIN_NAME || 'Super Admin',
  },
  // Set to false so only admins can create accounts.
  allowSignup: process.env.ALLOW_SIGNUP !== 'false',
  // Sign-in, sign-up and password-reset attempts per IP per 15 minutes.
  authRateLimit: Number(process.env.AUTH_RATE_LIMIT) || 30,
  // Serve the built React app from ../client/dist when present (single-process deploy).
  serveClient: process.env.SERVE_CLIENT !== 'false',
  clientDist: path.resolve(root, '..', 'client', 'dist'),
  trustProxy: process.env.TRUST_PROXY || (isProd ? '1' : 'loopback'),
  biometric: {
    // 64 hex characters (32 bytes) used to encrypt temporary fingerprint images and connector keys.
    // Empty: derived from JWT_SECRET (changing JWT_SECRET then invalidates registered connectors).
    key: process.env.BIOMETRIC_KEY || '',
    // How long a connector has to deliver a capture, and the signer to finish signing with it.
    captureSeconds: Number(process.env.BIOMETRIC_CAPTURE_SECONDS) || 90,
    sessionMinutes: Number(process.env.BIOMETRIC_SESSION_MINUTES) || 20,
    // Capture-session metadata (never images) is deleted after this many days. 0 = keep.
    retentionDays: Number(process.env.BIOMETRIC_RETENTION_DAYS ?? 365),
    // Max clock difference accepted on connector request signatures.
    clockSkewSeconds: 300,
  },
  // FlowHCM IPS integration (Employees sync). Leave blank to hide the sync button.
  flowhcm: {
    loginUrl: (process.env.FLOWHCM_LOGIN_URL || '').trim(),
    employeesUrl: (process.env.FLOWHCM_EMPLOYEES_URL || '').trim(),
    email: (process.env.FLOWHCM_EMAIL || '').trim(),
    password: process.env.FLOWHCM_PASSWORD || '',
    // Short integration key sent in the JSON body as "Token" (e.g. TKVs2).
    token: (process.env.FLOWHCM_TOKEN || '').trim(),
    // Optional: long auth header from IntegrationLogin / Postman "Token" header.
    authToken: (process.env.FLOWHCM_AUTH_TOKEN || '').trim(),
  },
};
