import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import forge from 'node-forge';
import { config } from '../config.js';

let cached;

/**
 * Returns { p12: Buffer, passphrase } for sealing completed PDFs.
 * Uses SIGNING_CERT_P12 if configured; otherwise generates (once) a self-signed
 * certificate in storage/keys. A self-signed seal proves the file has not changed
 * since it was sealed, but PDF readers will show it as "unknown identity" until you
 * configure a certificate issued by a trusted CA.
 */
export async function getSigningCert() {
  if (cached) return cached;
  if (config.signingCertPath) {
    cached = { p12: await fs.readFile(config.signingCertPath), passphrase: config.signingCertPassphrase };
    return cached;
  }
  const p12Path = path.join(config.storageDir, 'keys', 'self-signed.p12');
  const passPath = path.join(config.storageDir, 'keys', 'self-signed.pass');
  try {
    cached = { p12: await fs.readFile(p12Path), passphrase: (await fs.readFile(passPath, 'utf8')).trim() };
    return cached;
  } catch {
    // fall through and generate
  }
  console.log('[cert] generating self-signed document-sealing certificate');
  const passphrase = crypto.randomBytes(24).toString('hex');
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + crypto.randomBytes(8).toString('hex');
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10);
  const attrs = [
    { name: 'commonName', value: `${config.appName} Document Seal` },
    { name: 'organizationName', value: config.appName },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, nonRepudiation: true },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], passphrase, { algorithm: '3des' });
  const p12 = Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
  await fs.writeFile(p12Path, p12, { mode: 0o600 });
  await fs.writeFile(passPath, passphrase, { mode: 0o600 });
  cached = { p12, passphrase };
  return cached;
}
