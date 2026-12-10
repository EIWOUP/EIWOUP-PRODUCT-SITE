/* The installer is for signed-in customers whose Gmail is verified.

   GET /api/account?download (api/account.js) checks the session and the verified email, then
   sends the browser to the latest installer with a short-lived signed ticket:
       /download/EIMC-Setup-<version>.exe?t=<exp>.<user>.<sig>
   middleware.js lets /download/* through only with a valid ticket, so the file's address alone
   is not enough. Both sides sign with the same secret (EMAIL_CODE_SECRET, as api/_email.js).
   EIMC Terminal is untouched: its "Download" link opens the same address in the browser, which
   lands here, signs in if needed, and starts the download. */
import crypto from 'node:crypto';
import { one } from './_db.js';

export const TICKET_SEC = 10 * 60;          // long enough to start (and resume) one download

export function ticketSecret() {
  const s = process.env.EMAIL_CODE_SECRET || process.env.EIMC_SIGNING_KEY || '';
  if (s.length < 16) throw new Error('EMAIL_CODE_SECRET is not set');
  return s;
}

/* must match sign() in middleware.js */
export function ticket(userId, pathname, now = Date.now()) {
  const exp = Math.floor(now / 1000) + TICKET_SEC;
  const sig = crypto.createHmac('sha256', ticketSecret()).update(`dl:${exp}:${userId}:${pathname}`).digest('base64url');
  return `${exp}.${userId}.${sig}`;
}

const redirect = (res, to) => {
  res.statusCode = 302;
  res.setHeader('Location', to);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
};

/* me = currentUser(req) or null */
export async function sendToInstaller(req, res, me) {
  if (!me) return redirect(res, '/login.html?next=download.html%3Fget%3D1');
  const u = await one(`SELECT email_verified FROM users WHERE id = $1`, [me.user_id]);
  if (!u?.email_verified) return redirect(res, '/signup.html?verify=1');
  const r = await one(`SELECT download_url FROM app_releases WHERE is_latest AND channel = 'stable'`);
  let url = null;
  try { url = r?.download_url ? new URL(r.download_url, 'https://eimc.vercel.app') : null; } catch { url = null; }
  if (!url) return redirect(res, '/download.html');
  // our own /download/ folder: same host as this request, with a ticket; anywhere else as it is
  const ours = [req.headers.host, 'eimc.vercel.app'].includes(url.host);
  if (!ours || !url.pathname.startsWith('/download/')) return redirect(res, url.href);
  return redirect(res, `${url.pathname}?t=${ticket(String(me.user_id), url.pathname)}`);
}
