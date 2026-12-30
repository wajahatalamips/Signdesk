import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { errorHandler, notFound } from './http.js';
import { ensureStorage } from './services/storage.js';
import { getSigningCert } from './services/certificate.js';
import { authRouter } from './routes/auth.js';
import { dashboardRouter } from './routes/dashboard.js';
import { documentsRouter } from './routes/documents.js';
import { signRouter } from './routes/sign.js';
import { meRouter } from './routes/me.js';
import { adminRouter, directoryRouter } from './routes/admin.js';
import { contactsRouter } from './routes/contacts.js';
import { templatesRouter } from './routes/templates.js';
import { employeesRouter } from './routes/employees.js';
import { documentTypesRouter } from './routes/documentTypes.js';
import { signerAppRouter } from './routes/signerApp.js';
import { biometricRouter } from './routes/biometric.js';
import { purgeBiometric } from './services/biometric.js';
import { ensureSuperAdmin } from './auth.js';
import { employeeLookupRouter } from './routes/employeeLookup.js';

function helmetFor(https) {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // pdf.js compiles WebAssembly image decoders (JBIG2 / JPEG 2000) used by scanned PDFs.
        scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        workerSrc: ["'self'", 'blob:'],
        // Fingerprint scanner vendors expose a local capture service on the signer's own machine.
        connectSrc: ["'self'", 'https://localhost:*', 'http://localhost:*', 'https://127.0.0.1:*', 'http://127.0.0.1:*'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: https ? [] : null,
      },
    },
    strictTransportSecurity: https,
    crossOriginEmbedderPolicy: false,
  });
}

export function createApp() {
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  // The site may be reached over both http and https. Over http, `upgrade-insecure-requests` would make
  // browsers (and the Signer app's WebView) fetch every script and API call over https and fail when
  // https isn't there, and HSTS means nothing. So both are sent only on https requests.
  const secureHeaders = helmetFor(true);
  const plainHeaders = helmetFor(false);
  app.use((req, res, next) => (req.secure ? secureHeaders : plainHeaders)(req, res, next));
  app.use(cookieParser());
  app.use(express.json({
    limit: '12mb', // signing payloads carry PNG images
    // Connector requests are HMAC-signed over the exact bytes received.
    verify: (req, res, buf) => { if (req.originalUrl.startsWith('/api/biometric/')) req.rawBody = buf; },
  }));

  // CSRF: the session cookie is SameSite=Lax; additionally require a JSON/XHR request for mutating API calls.
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('x-requested-with') !== 'fetch') {
      return res.status(403).json({ error: 'Missing X-Requested-With header' });
    }
    next();
  });

  app.get('/api/health', async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true, app: config.appName });
  });
  app.get('/api/config', (req, res) => res.json({
    appName: config.appName,
    allowSignup: config.allowSignup,
    flowhcmConfigured: !!(config.flowhcm.employeesUrl
      && config.flowhcm.email && config.flowhcm.password && config.flowhcm.token
      && (config.flowhcm.loginUrl || config.flowhcm.authToken)),
  }));
  app.use('/api/auth', authRouter);
  app.use('/api/documents', documentsRouter);
  app.use('/api/dashboard', dashboardRouter);
  app.use('/api/sign', signRouter);
  app.use('/api/me', meRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/directory', directoryRouter);
  app.use('/api/contacts', contactsRouter);
  app.use('/api/templates', templatesRouter);
  app.use('/api/employees', employeesRouter);
  app.use('/api/employee-lookup', employeeLookupRouter);
  app.use('/api/document-types', documentTypesRouter);
  app.use('/api/signer-app', signerAppRouter);
  app.use('/api/biometric', biometricRouter);
  app.use('/api', () => { throw notFound('Unknown API route'); });

  if (config.serveClient && fs.existsSync(path.join(config.clientDist, 'index.html'))) {
    app.use(express.static(config.clientDist, { index: false, maxAge: '1h' }));
    app.get(/.*/, (req, res) => res.sendFile(path.join(config.clientDist, 'index.html')));
  }

  app.use(errorHandler);
  return app;
}

async function main() {
  // Signing links, reset emails and pairing codes use APP_URL: without it they point at localhost.
  if (!process.env.APP_URL) console.warn(`[config] APP_URL is not set: signing links will use ${config.appUrl}. Set it to the address people use, e.g. http://192.168.1.10:5434 or https://sign.company.local`);
  await ensureStorage();
  await migrate();
  await ensureSuperAdmin();
  await getSigningCert();
  // Remove expired fingerprint images and old capture records now and every 5 minutes.
  const purge = () => purgeBiometric().catch((e) => console.error('[biometric] purge failed', e));
  await purge();
  setInterval(purge, 5 * 60 * 1000).unref();
  const app = createApp();
  app.listen(config.port, () => {
    console.log(`[${config.appName}] API listening on http://localhost:${config.port}`);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
