/* POST /api/app/inbox  — what the EIMC Terminal's account popover shows, about every 5 minutes.
     Authorization: Bearer <licence token>
     { device_id, app_version, read_up_to? }
   -> { subscription, notices, messages, policy, serverTime }

   The terminal proves who it is with the licence this server signed (not the refresh token: that
   one rotates on every use). Read only, apart from `read_up_to`: the customer opened the
   Notifications tab, so their personal messages up to that time are marked read, on the website
   account page too. Bans, subscriptions and versions are still decided by /api/app/refresh; this
   only answers SIGNED_OUT (401) when the licence is not valid for this PC any more, and the
   terminal then runs its normal licence check. */
import { one } from '../_db.js';
import { body, fail, send } from '../_session.js';
import {
  AppError, appVersionOf, deviceIdOf, markMessagesRead, policy, popoverData, publicPolicy, sendError, sha256, verifyLicence,
} from '../_licence.js';

const signedOut = () => new AppError(401, 'SIGNED_OUT', 'This device is not signed in to EIMC any more. Sign in again.');

export default async function handler(req, res) {
  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed.');
  try {
    const b = await body(req);
    const deviceId = deviceIdOf(b.device_id);
    appVersionOf(b.app_version);
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    const claims = bearer && verifyLicence(bearer[1], deviceId);
    if (!claims) throw signedOut();

    const ok = await one(
      `SELECT u.id, d.os FROM users u JOIN devices d ON d.user_id = u.id
        WHERE u.id = $1 AND u.status = 'active' AND d.device_hash = $2 AND NOT d.revoked AND NOT d.blocked`,
      [claims.sub, sha256(deviceId)]);
    if (!ok) throw signedOut();

    if (b.read_up_to) await markMessagesRead(claims.sub, b.read_up_to);
    const pol = await policy();
    return send(res, 200, { ...(await popoverData(claims.sub, claims.plan, ok.os)), policy: publicPolicy(pol), serverTime: Date.now() });
  } catch (e) {
    return sendError(res, e, 'app/inbox');
  }
}
