/* Vercel Routing Middleware: the installer in /download/ is served only with a valid ticket.

   api/_download.js (via GET /api/account?download) hands a signed-in, Gmail-verified customer
   a 10-minute ticket: /download/<file>?t=<exp>.<user>.<sig>. Without a ticket the browser is
   sent to /api/account?download, which signs in / verifies first and then comes back here with
   one. A ticket that is wrong or out of date goes to the download page instead (no loop). */
export const config = { matcher: '/download/:path*' };

const enc = new TextEncoder();
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/* must match ticket() in api/_download.js */
async function sign(secret, exp, user, path) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(`dl:${exp}:${user}:${path}`)));
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const go = (url, to) => new Response(null, { status: 302, headers: { Location: new URL(to, url).href, 'Cache-Control': 'no-store' } });

export default async function middleware(request) {
  const url = new URL(request.url);
  const t = url.searchParams.get('t');
  if (!t) return go(url, '/api/account?download');
  const secret = process.env.EMAIL_CODE_SECRET || process.env.EIMC_SIGNING_KEY || '';
  const m = t.match(/^(\d{10})\.(\d{1,20})\.([A-Za-z0-9_-]{43})$/);
  const fresh = m && Number(m[1]) > Date.now() / 1000;
  if (secret.length >= 16 && fresh && same(m[3], await sign(secret, m[1], m[2], url.pathname)))
    return new Response(null, { headers: { 'x-middleware-next': '1' } });     // let the file through
  return go(url, '/download.html?dl=expired');
}
