import axios from 'axios';
import logger from '../config/logger';
import { env } from '../config';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** Last messages sent, kept in memory so tests and local development can read links and codes. */
export const outbox: MailMessage[] = [];

export async function sendMail(message: MailMessage) {
  // Keep the in-memory outbox behavior for your tests/dev environments
  outbox.push(message);
  if (outbox.length > 50) outbox.shift();

  if (!env.BREVO_API_KEY) {
    logger.info(
      { to: message.to, subject: message.subject },
      '✉️  Email (BREVO_API_KEY not configured, not sent)'
    );
    return false;
  }

  try {
    // Every email goes out in the joinStudy layout (logo header + footer). Text-only emails are escaped and linked.
    const htmlContent = brandedHtml(message.html ?? textToHtml(message.text));

    const response = await axios.post(
      'https://api.brevo.com/v3/smtp/email',
      {
        sender: {
          email: env.MAIL_FROM,
          name: env.APP_NAME || 'joinStudy',
        },
        to: [{ email: message.to }],
        subject: message.subject,
        htmlContent: htmlContent,
        textContent: message.text, // Brevo accepts plain text fallback too
      },
      {
        headers: {
          'api-key': env.BREVO_API_KEY,
          'Content-Type': 'application/json',
        },
      }
    );

    logger.info(
      { to: message.to, messageId: response.data.messageId },
      '✅ Email sent via Brevo'
    );
    return true;
  } catch (err: any) {
    // Retains your design rule: Never crash standard flow if the third-party email provider goes down
    logger.error(
      { 
        err: err.response?.data || err.message, 
        to: message.to, 
        subject: message.subject 
      }, 
      '❌ Brevo email failed to send'
    );
    return false;
  }
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Plain text to safe HTML: escapes it, keeps line breaks and turns web addresses into links. */
export function textToHtml(text: string) {
  return escapeHtml(text || '')
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)'"]/g, (url) => `<a href="${url}" style="color:#5b3fd6">${url}</a>`)
    .split(/\n{2,}/)
    .map((para) => `<p style="margin:0 0 14px">${para.replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/**
 * The joinStudy email layout: the logo header (a hosted PNG, since email apps don't show SVG),
 * the message, then the footer. Tables and inline styles so it holds up in Gmail, Outlook and Apple Mail.
 * The header image has the navy background baked in, so the logo stays readable in dark mode too.
 */
export function brandedHtml(body: string) {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f4f3f8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f3f8"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#100E23;padding:0;line-height:0"><a href="${env.FRONTEND_URL}" style="display:block"><img src="${env.EMAIL_LOGO_URL}" width="520" alt="joinStudy" style="display:block;width:100%;max-width:520px;height:auto;border:0;color:#ffffff;font-family:Arial,sans-serif;font-size:22px;font-weight:700"></a></td></tr>
<tr><td style="padding:28px 28px 8px;font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#120e22">${body}</td></tr>
<tr><td style="padding:8px 28px 24px;font-family:Arial,sans-serif;font-size:13px;line-height:1.5;color:#7f7a96">joinStudy Inc. · <a href="mailto:hello@joinstudy.io" style="color:#7f7a96">hello@joinstudy.io</a></td></tr>
</table></td></tr></table></body></html>`;
}

// The layout (logo, footer) is added in sendMail, so these templates hold only the message itself.
const wrap = (body: string) => body;

export const emails = {
  verify: (name: string, link: string): Omit<MailMessage, 'to'> => ({
    subject: 'Verify your joinStudy email',
    text: `Hi ${name},\n\nConfirm your email to finish creating your joinStudy account:\n${link}\n\nThis link expires in 24 hours.`,
    html: wrap(`<p>Hi ${name},</p><p>Confirm your email to finish creating your joinStudy account.</p><p><a href="${link}" style="background:#f0c93a;color:#251d00;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:600">Verify my email</a></p><p>This link expires in 24 hours.</p>`),
  }),
  otp: (name: string, code: string): Omit<MailMessage, 'to'> => ({
    subject: `${code} is your joinStudy reset code`,
    text: `Hi ${name},\n\nYour password reset code is ${code}. It expires in 10 minutes.\n\nIf you didn't ask for this, you can ignore this email.`,
    html: wrap(`<p>Hi ${name},</p><p>Your password reset code is</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>It expires in 10 minutes. If you didn't ask for this, you can ignore this email.</p>`),
  }),
  workEmailCode: (name: string, code: string): Omit<MailMessage, 'to'> => ({
    subject: `${code} is your joinStudy verification code`,
    text: `Hi ${name},\n\nEnter ${code} on joinStudy to confirm this is your work email. It expires in 15 minutes.\n\nIf you didn't ask for this, you can ignore this email.`,
    html: wrap(`<p>Hi ${name},</p><p>Enter this code on joinStudy to confirm this is your work email:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>It expires in 15 minutes. If you didn't ask for this, you can ignore this email.</p>`),
  }),
};
