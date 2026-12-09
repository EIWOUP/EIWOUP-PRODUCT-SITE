/* /api/subscribe  — buying Pro (signed-in customers; the session cookie decides who)

   GET                               -> what buy.html should offer: on sale?, the price, the
                                        customer's current plan, and whether a new subscription
                                        would start now or when their paid days / trial end
   POST { action: 'start', plan }    -> opens (or re-offers) a Razorpay subscription and returns
                                        the options Razorpay Checkout needs in the browser
   POST { action: 'coupon', plan, code }
                                     -> checks a coupon code for this customer (logged as an attempt)
                                        and returns what they would pay: the discounted first month,
                                        then the full price from the next month
   POST { action: 'start', plan, coupon? } and { action: 'whatsapp', plan, coupon? } take the code too
   POST { action: 'whatsapp' }       -> while Pro is sold on WhatsApp (payMode() 'whatsapp'): logs the
                                        request as a support ticket (one per day is reused) and returns
                                        the wa.me link with the fixed message for the customer to send
   POST { action: 'verify', razorpay_payment_id, razorpay_subscription_id, razorpay_signature }
                                     -> checks Checkout's signature, reads the subscription back
                                        from Razorpay and books it (the webhook would too: whichever
                                        arrives first books it, the other finds it done) */
import { one, tx } from './_db.js';
import { BillingError, WHATSAPP, applyGateway, buyState, istDate, paiseOf, payMode, plusMonth, salesOpen, startCheckout } from './_billing.js';
import { checkCoupon } from './_coupons.js';
import { GatewayError, checkoutSignatureOk, keyId, rzp } from './_razorpay.js';
import { body, clientIp, currentUser, fail, sameOrigin, send } from './_session.js';
import { emailState } from './_email.js';

const ID = /^[A-Za-z0-9_]{6,64}$/;
// after Razorpay took the payment, a failure here only delays the booking: the webhook books it too
const AFTER_PAYMENT = 'Your payment went through, but we could not confirm it just yet. Pro switches on within a few minutes; refresh your account page then. If it does not, write to support@eimc.app.';
const iso = d => (d ? new Date(d).toISOString() : null);
const REQUEST_SUBJECT = 'Subscription request — EIMC Pro';
const rupees = n => `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

// The plan asked for if it is a paid plan on sale; otherwise the first paid plan on sale
// (EIMC-Admin's Order). So a hidden plan cannot be bought, and old ?plan=pro links still work.
/* what a checked coupon means in money, for buy.html */
function couponTerms(cp, startsAt) {
  const from = startsAt ? new Date(startsAt) : new Date();
  return {
    code: cp.code, name: cp.name, discount: cp.discount, listPrice: cp.listPrice, finalPrice: cp.finalPrice,
    firstTotal: paiseOf(cp.finalPrice) / 100, renewTotal: paiseOf(cp.listPrice) / 100,
    firstFrom: iso(from), renewsFrom: iso(plusMonth(from)), endsAt: iso(cp.endsAt),
  };
}

const salePlan = code => one(`SELECT code, name, price_monthly FROM plans WHERE is_sellable AND price_monthly > 0
                              ORDER BY (code = $1) DESC, sort_order, code LIMIT 1`, [String(code || '').slice(0, 20)]);

async function state(uid, code) {
  const [sales, plan, st] = await Promise.all([
    salesOpen(),
    salePlan(code),
    uid ? buyState(uid) : null,
  ]);
  const price = Number(plan?.price_monthly || 0);
  const s = st?.current;
  return {
    signedIn: !!uid,
    pay: payMode(),
    sales,
    plan: plan && { code: plan.code, name: plan.name, price, total: paiseOf(price) / 100 },
    current: s ? {
      plan: s.plan_code, status: s.status, accessUntil: iso(s.access_until), periodEnd: iso(s.current_period_end),
      gateway: s.gateway, autoRenew: s.auto_renew, cancelAtPeriodEnd: s.cancel_at_period_end,
    } : null,
    canBuy: !!st && st.canBuy && sales.on,
    reason: st ? st.reason : 'signin',
    message: st ? st.message : null,
    startsAt: iso(st?.startsAt),
  };
}

export default async function handler(req, res) {
  let action = null;
  try {
    const me = await currentUser(req);
    const uid = me ? String(me.user_id) : null;

    if (req.method === 'GET') {
      const [st, es] = await Promise.all([state(uid, new URL(req.url, 'http://x').searchParams.get('plan')), uid ? emailState(uid) : null]);
      return send(res, 200, { ...st, verifyNeeded: !!es?.needed });
    }
    if (req.method !== 'POST') return fail(res, 405, 'Method not allowed.');
    if (!sameOrigin(req)) return fail(res, 403, 'Bad origin.');
    if (!uid) return fail(res, 401, 'Log in to subscribe.', 'expired');
    const b = await body(req);
    action = b.action;
    // an email waiting for its code buys nothing (invoices go to it); a payment already taken
    // ('verify') is still booked
    if (['start', 'coupon', 'whatsapp'].includes(b.action) && (await emailState(uid))?.needed)
      return fail(res, 403, 'Verify your email first: enter the 6-digit code we sent you on your account page.', 'EMAIL_UNVERIFIED');

    const ip = clientIp(req), ua = req.headers['user-agent'] || null;
    const hasCoupon = typeof b.coupon === 'string' && b.coupon.trim() !== '';

    if (b.action === 'coupon') {
      const plan = await salePlan(b.plan);
      if (!plan) return fail(res, 409, 'No plan is on sale right now.', 'closed');
      const st = await buyState(uid);
      const r = await checkCoupon(uid, plan.code, b.code, { ip, ua });
      if (!r.ok) return fail(res, r.result === 'RATE_LIMIT' ? 429 : 400, r.message, 'coupon');
      return send(res, 200, { ok: true, coupon: couponTerms(r.coupon, st.startsAt) });
    }

    if (b.action === 'whatsapp') {
      if (payMode() !== 'whatsapp') return fail(res, 409, 'Subscribe with the online checkout on this page.', 'closed');
      const st = await buyState(uid);
      if (!st.canBuy) return fail(res, 409, st.message, st.reason);
      const [u, plan] = await Promise.all([
        one(`SELECT full_name, email, client_id FROM users WHERE id = $1`, [uid]),
        salePlan(b.plan),
      ]);
      if (!plan) return fail(res, 409, 'No plan is on sale right now.', 'closed');
      const price = Number(plan.price_monthly), total = paiseOf(price) / 100;
      let cp = null;
      if (hasCoupon) {
        const r = await checkCoupon(uid, plan.code, b.coupon, { ip, ua });
        if (!r.ok) return fail(res, r.result === 'RATE_LIMIT' ? 429 : 400, r.message, 'coupon');
        cp = r.coupon;
      }
      const text = (no) => [
        `Hello EIMC, I want to subscribe to EIMC ${plan.name} (monthly).`,
        `Client ID: ${u.client_id}`,
        `Name: ${u.full_name || '-'}`,
        `Email: ${u.email}`,
        ...(cp ? [
          `Coupon: ${cp.code} (${rupees(cp.discount)} off the first month)`,
          `First month: ${rupees(paiseOf(cp.finalPrice) / 100)} (${rupees(cp.finalPrice)} + 18% GST)`,
          `Then: ${rupees(total)} a month (${rupees(price)} + 18% GST)`,
        ] : [`Amount: ${rupees(total)} a month (${rupees(price)} + 18% GST)`]),
        `Request no: ${no}`,
        'Please send me the UPI details to confirm my subscription.',
      ].join('\n');
      // one request a day: clicking again reuses the open ticket instead of filling the inbox
      let t = await one(`SELECT ticket_no FROM support_tickets WHERE user_id = $1 AND subject = $2
                           AND status NOT IN ('resolved','closed') AND created_at > now() - interval '1 day'
                         ORDER BY created_at DESC LIMIT 1`, [uid, REQUEST_SUBJECT]);
      if (t) t.reused = true;
      else {
        t = await tx(async c => {
          const r = (await c.query(`INSERT INTO support_tickets (user_id, category, subject, include_system) VALUES ($1, 'Billing & payments', $2, false)
                                    RETURNING id, ticket_no`, [uid, REQUEST_SUBJECT])).rows[0];
          await c.query(`INSERT INTO support_messages (ticket_id, sender, body) VALUES ($1, 'customer', $2)`,
            [r.id, `${text(r.ticket_no)}\n\n(Sent from the website's Subscribe button. The customer was sent to WhatsApp +${WHATSAPP} to pay by UPI.)`]);
          return r;
        });
      }
      const msg = text(t.ticket_no);
      if (cp && t.reused) {
        // the open request is reused: note the coupon on it too (once per code)
        await tx(async c => {
          const tk = (await c.query(`SELECT id FROM support_tickets WHERE ticket_no = $1`, [t.ticket_no])).rows[0];
          if (tk && !(await c.query(`SELECT 1 FROM support_messages WHERE ticket_id = $1 AND body LIKE $2`, [tk.id, `%Coupon: ${cp.code} %`])).rowCount) {
            await c.query(`INSERT INTO support_messages (ticket_id, sender, body) VALUES ($1, 'customer', $2)`,
              [tk.id, `${msg}\n\n(Sent again from the website's Subscribe button with a coupon code.)`]);
          }
        });
      }
      return send(res, 200, { ok: true, ticket: t.ticket_no, text: msg, url: `https://wa.me/${WHATSAPP}?text=${encodeURIComponent(msg)}` });
    }

    if (b.action === 'start') {
      if (payMode() !== 'razorpay') return fail(res, 503, 'Pro is sold on WhatsApp for now. Use the Subscribe on WhatsApp button.', 'closed');
      const sales = await salesOpen();
      if (!sales.on) return fail(res, 503, sales.message, 'closed');
      const chosen = await salePlan(b.plan);
      if (!chosen) return fail(res, 409, 'No plan is on sale right now.', 'closed');
      const { checkout, plan } = await startCheckout(uid, chosen.code, { coupon: hasCoupon ? b.coupon : null, ip, ua });
      const u = await one(`SELECT full_name, email, phone, client_id FROM users WHERE id = $1`, [uid]);
      const first = checkout.first_paise ? Number(checkout.first_paise) : null;
      return send(res, 200, {
        key: keyId(), mode: sales.mode, subscriptionId: checkout.provider_subscription_id,
        name: 'EIMC Terminal',
        description: first
          ? `${plan.name}: first month ₹${Number(checkout.price) - Number(checkout.discount)} + 18% GST (coupon ${checkout.coupon_code}), then ₹${Number(checkout.price)} + 18% GST a month`
          : `${plan.name}, monthly: ₹${Number(checkout.price)} + 18% GST`,
        amount: first || checkout.amount_paise, startsAt: iso(first ? checkout.first_start : checkout.starts_at),
        coupon: checkout.coupon_code || null,
        prefill: { name: u.full_name, email: u.email, contact: u.phone || '' },
        notes: { client_id: String(u.client_id) },
      });
    }

    if (b.action === 'verify') {
      const pid = String(b.razorpay_payment_id || ''), sid = String(b.razorpay_subscription_id || '');
      if (!ID.test(pid) || !ID.test(sid) || !checkoutSignatureOk(pid, sid, String(b.razorpay_signature || ''))) {
        return fail(res, 400, 'We could not confirm this payment. If money left your account, it is safe: write to support@eimc.app with your client ID.', 'signature');
      }
      const co = await one(`SELECT * FROM checkouts WHERE provider_subscription_id = $1 AND user_id = $2`, [sid, uid]);
      if (!co) return fail(res, 404, 'That checkout is not on this account.', 'unknown');
      const [entity, payment] = await Promise.all([
        rzp('GET', `/subscriptions/${sid}`),
        rzp('GET', `/payments/${pid}?expand[]=card`).catch(() => null),
      ]);
      // to the second, like Razorpay's event times, so an event from the same second still applies
      const r = await applyGateway({ entity, payment, eventAt: new Date(Math.floor(Date.now() / 1000) * 1000), charge: 'full' });
      const now = await state(uid, co.plan_code);
      const scheduled = !!co.starts_at && entity.status === 'authenticated' && !co.first_paise;
      return send(res, 200, {
        ok: true,
        state: r.status === 'active' ? 'active' : scheduled ? 'scheduled' : 'confirming',
        message: r.status === 'active'
          ? `Pro is on until ${istDate(entity.current_end ? entity.current_end * 1000 : co.starts_at)}. It renews by itself each month.`
          : scheduled
            ? `You are subscribed. Pro continues on ${istDate(co.starts_at)}, with the first charge that day.`
            : 'Payment received. Your bank is still confirming the mandate; Pro switches on as soon as it does (usually within minutes).',
        current: now.current,
      });
    }
    return fail(res, 400, 'Unknown action.');
  } catch (e) {
    if (e instanceof BillingError) return fail(res, e.status, e.message, e.code);
    if (e instanceof GatewayError) {
      console.error('subscribe: razorpay', e.status, e.code, e.message);
      return fail(res, 502, action === 'verify' ? AFTER_PAYMENT : 'The payment provider did not answer properly. Nothing was charged. Try again in a minute.', 'gateway');
    }
    console.error('subscribe', e);
    return fail(res, 500, action === 'verify' ? AFTER_PAYMENT : 'Something went wrong on our side. Nothing was charged. Try again.');
  }
}
