/* GET /api/app/status[?for=terminal|site]  — public, no sign-in.
   -> { version: { latest, minSupported, downloadUrl, sha256, ... }, service: { down, reason, ... },
        notices: [...] }

   The terminal calls this before anything else at launch, so it can say "update required" or
   "down for maintenance" even when nobody is signed in, and the download page reads the latest
   installer from it. Only notices meant for everyone are listed here; plan-specific ones come
   with the signed-in licence. Cached at the edge for 30 s: changing a setting in admin reaches
   everyone within about half a minute.

   POST — the web terminal's server only (it proves itself with EIMC_WEB_SERVER_KEY): its own health, once a
   minute, for EIMC-Admin → Web terminal (DB 22 web_status). Numbers only: nothing about a customer. */
import { body, fail, isWebServer, send } from '../_session.js';
import { one, q } from '../_db.js';
import { notices, policy, publicPolicy, sendError } from '../_licence.js';

const NUMBERS = ['online', 'browsers', 'sockets', 'signedIn', 'busy1h', 'busy24h', 'slow1h', 'errors1h', 'load', 'cpus', 'memUsed', 'memTotal'];
const DATES = ['startedAt', 'lastBusyAt'];
async function report(req, res) {
  if (!isWebServer(req)) return fail(res, 403, 'Not allowed.');
  try {
    const b = await body(req), d = {};
    for (const k of NUMBERS) if (Number.isFinite(b[k]) && b[k] >= 0) d[k] = b[k];
    for (const k of DATES) { const t = new Date(b[k] ?? NaN); if (!Number.isNaN(+t)) d[k] = t.toISOString(); }
    for (const k of ['version', 'build', 'feed']) if (typeof b[k] === 'string') d[k] = b[k].slice(0, 40);
    d.service = b.service === true;                 // its own EIMC account, for live prices, is signed in
    await q(`INSERT INTO web_status (id, at, data) VALUES (true, now(), $1) ON CONFLICT (id) DO UPDATE SET at = now(), data = EXCLUDED.data`, [JSON.stringify(d)]);
    return send(res, 200, { ok: true });
  } catch (e) {
    return sendError(res, e, 'app/status report');
  }
}

export default async function handler(req, res) {
  if (req.method === 'POST') return report(req, res);
  if (req.method !== 'GET') return fail(res, 405, 'Method not allowed.');
  try {
    const shownOn = new URL(req.url, 'http://x').searchParams.get('for') === 'site' ? 'site' : 'windows';    // the web terminal does not ask here
    const pol = await policy();
    const payload = { ...publicPolicy(pol), notices: await notices(shownOn) };
    // the website's download page: is the web terminal open to every customer (DB 21)?
    if (shownOn === 'site') payload.web = await one(`SELECT eimc.web_terminal_open(0) AS on`).then(r => !!r?.on, () => false);
    // Same for everyone, so the edge may cache it (send() would force no-store).
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
    res.end(JSON.stringify(payload));
  } catch (e) {
    return sendError(res, e, 'app/status');
  }
}
