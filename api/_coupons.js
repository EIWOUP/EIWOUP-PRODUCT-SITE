/* Coupon codes (shared by api/subscribe.js and _billing.js; not a route).

   The rules live in the database (16_coupons.sql: coupon_quote / coupon_reserve), so the website
   and EIMC-Admin never disagree. A coupon takes a percent or a rupee amount off the FIRST payment
   only; renewals are the full price. At least Rs 1 always remains to pay.

   Every code a customer types is logged in coupon_attempts (valid or not). A customer may try
   ATTEMPTS_PER_HOUR codes that do not work in an hour, so codes cannot be guessed by trying many. */
import { one, q } from './_db.js';

export const ATTEMPTS_PER_HOUR = 10;
export const cleanCode = s => String(s || '').replace(/\s+/g, '').toUpperCase().slice(0, 40);
export const looksLikeCode = s => /^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(s);

// What the customer reads for each result (plain words; no reasons that help guessing)
const MESSAGES = {
  NOT_FOUND: 'That coupon code is not valid. Check the spelling and try again.',
  DISABLED: 'That coupon code is no longer available.',
  NOT_STARTED: 'That coupon code cannot be used yet.',
  EXPIRED: 'That coupon code has expired.',
  USED_UP: 'That coupon code has been used the maximum number of times.',
  USER_LIMIT: 'You have already used this coupon code.',
  NEW_CUSTOMERS_ONLY: 'That coupon code is for new customers only.',
  NOT_ELIGIBLE: 'That coupon code is not available on your account.',
  PLAN_NOT_ELIGIBLE: 'That coupon code does not apply to this plan.',
  BELOW_MINIMUM: 'That coupon code cannot be used on this plan.',
  RATE_LIMIT: 'Too many coupon codes were tried. Try again in an hour.',
};
export const couponMessage = result => MESSAGES[result] || 'That coupon code cannot be used right now.';

export async function logAttempt({ code, couponId = null, uid = null, plan = null, result, ip = null, ua = null }) {
  await q(`INSERT INTO coupon_attempts (code_entered, coupon_id, user_id, plan_code, result, ip, user_agent)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [String(code).slice(0, 40) || '-', couponId, uid, plan, result, ip, ua ? String(ua).slice(0, 300) : null]).catch(e => console.error('coupon attempt log', e));
}

/* Check a code for a customer and plan, and log the attempt. Returns
   { ok, result, message, coupon: { id, code, name, listPrice, discount, finalPrice, endsAt } } */
export async function checkCoupon(uid, planCode, raw, { ip = null, ua = null, log = true } = {}) {
  const code = cleanCode(raw);
  if (log) {
    // only codes that did not work count: re-applying a good code (page refresh) never locks anyone out
    const n = await one(`SELECT count(*)::int AS n FROM coupon_attempts WHERE user_id = $1 AND result <> 'OK' AND at > now() - interval '1 hour'`, [uid]);
    if (n.n >= ATTEMPTS_PER_HOUR) {
      await logAttempt({ code, uid, plan: planCode, result: 'RATE_LIMIT', ip, ua });
      return { ok: false, result: 'RATE_LIMIT', message: couponMessage('RATE_LIMIT'), coupon: null };
    }
  }
  const r = looksLikeCode(code)
    ? await one(`SELECT * FROM eimc.coupon_quote($1, $2, $3)`, [code, uid, planCode])
    : { result: 'NOT_FOUND', coupon_id: null };
  if (log) await logAttempt({ code, couponId: r.coupon_id, uid, plan: planCode, result: r.result, ip, ua });
  const ok = r.result === 'OK';
  return {
    ok, result: r.result, message: ok ? null : couponMessage(r.result),
    coupon: ok ? {
      id: String(r.coupon_id), code: r.code, name: r.name, listPrice: Number(r.list_price),
      discount: Number(r.discount), finalPrice: Number(r.final_price), endsAt: r.ends_at,
    } : null,
  };
}
