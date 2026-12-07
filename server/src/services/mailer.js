import nodemailer from 'nodemailer';
import { config } from '../config.js';

let transport;

/** Sends mail via SMTP if configured; otherwise logs it to the console (dev). */
export async function sendMail({ to, subject, text }) {
  if (!config.smtp.host) {
    console.log(`[mail] SMTP not configured. Would send to ${to}:\n  ${subject}\n  ${text.replace(/\n/g, '\n  ')}`);
    return;
  }
  transport ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
  await transport.sendMail({ from: config.smtp.from, to, subject, text });
}
