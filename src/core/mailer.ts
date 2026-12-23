import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';

let transporter: Transporter | null = null;

/**
 * Brevo (or any SMTP relay) transport. Credentials are shared with the Presence
 * Android server, so the same sender identity is reused for web sign-in codes.
 */
function getSmtpTransporter(): Transporter | null {
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASS: pass } = env;
  if (!host || !user || !pass) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: { user, pass },
      tls: { rejectUnauthorized: env.NODE_ENV === 'production' },
    });
  }
  return transporter;
}

export function isEmailConfigured() {
  if (getSmtpTransporter()) return true;
  return Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);
}

function signInCodeContent(email: string, code: string) {
  const subject = `${code} is your Presence sign-in code`;
  const text = `Your Presence sign-in code is ${code}. It expires in 10 minutes. If you did not request this code, you can ignore this email.`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <div style="max-width:560px;margin:40px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:28px;text-align:center;">
      <h1 style="margin:0;font-size:22px;">Presence</h1>
      <p style="margin:4px 0 0;font-size:13px;color:#94a3b8;">Staff Attendance &amp; Salary Ledger System</p>
    </div>
    <div style="padding:32px 28px;text-align:center;">
      <h2 style="margin:0 0 12px;font-size:18px;color:#0f172a;">Verification Code</h2>
      <p style="margin:0 0 24px;font-size:14px;line-height:1.5;color:#475569;">You requested a single sign-in verification code for <strong>${email}</strong>.</p>
      <div style="display:inline-block;background:#f1f5f9;border:2px dashed #cbd5e1;border-radius:10px;padding:16px 32px;font-size:36px;font-weight:800;letter-spacing:8px;color:#0284c7;margin:12px 0 24px;">${code}</div>
      <p style="font-size:13px;color:#64748b;">This code will expire in <strong>10 minutes</strong>.</p>
    </div>
    <div style="background:#f1f5f9;padding:20px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">
      <p style="margin:0;">&copy; ${new Date().getFullYear()} Presence System. All rights reserved.</p>
    </div>
  </div>
</body>
</html>`;
  return { subject, text, html };
}

async function sendViaResend(email: string, code: string) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) throw new Error('Email delivery is not configured.');
  const { subject, text } = signInCodeContent(email, code);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [email], subject, text }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Resend rejected the message with status ${response.status}.`);
}

export async function sendSignInCode(email: string, code: string) {
  const smtp = getSmtpTransporter();
  if (smtp) {
    const { subject, text, html } = signInCodeContent(email, code);
    await smtp.sendMail({ from: env.SMTP_FROM, to: email, subject, text, html });
    return;
  }
  await sendViaResend(email, code);
}
