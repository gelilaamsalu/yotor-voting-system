/**
 * Optional email delivery for activation links (spec section 2, step 2).
 *
 * Email is ON only when SMTP_HOST is set. Without it the API still issues links and returns them
 * to the administrator to distribute, so nothing breaks. `nodemailer` is loaded lazily so the
 * server starts even before the package is installed.
 */
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

export function mailEnabled(): boolean {
  return Boolean(process.env.SMTP_HOST);
}

export function appBaseUrl(): string {
  const raw = process.env.APP_URL || (process.env.FRONTEND_ORIGIN || 'http://localhost:3000').split(',')[0];
  return raw.trim().replace(/\/+$/, '');
}

let transporter: any = null;

async function getTransporter() {
  if (transporter) return transporter;
  const nodemailer: any = await import('nodemailer');
  const lib = nodemailer.default ?? nodemailer;
  const port = Number(process.env.SMTP_PORT || 587);
  transporter = lib.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  return transporter;
}

export async function sendActivationEmail(opts: {
  to: string;
  fullName: string;
  electionTitle: string;
  token: string;
}): Promise<void> {
  const link = `${appBaseUrl()}/activate?token=${encodeURIComponent(opts.token)}`;
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@yotor.local';
  const t = await getTransporter();
  await t.sendMail({
    from,
    to: opts.to,
    subject: `Activate your account: ${opts.electionTitle}`,
    text:
      `Hello ${opts.fullName},\n\n` +
      `You are registered to vote online in "${opts.electionTitle}".\n` +
      `Activate your account and choose a password here (the link works once and expires in 72 hours):\n\n` +
      `${link}\n\nIf you did not expect this email, ignore it.`,
    html:
      `<p>Hello ${escapeHtml(opts.fullName)},</p>` +
      `<p>You are registered to vote online in <b>${escapeHtml(opts.electionTitle)}</b>.</p>` +
      `<p><a href="${escapeHtml(link)}">Activate your account and choose a password</a><br>` +
      `<small>The link works once and expires in 72 hours.</small></p>` +
      `<p><small>If you did not expect this email, ignore it.</small></p>`,
  });
}
