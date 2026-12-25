/* /api/account
   GET                     -> the whole account object js/account.js renders
   POST { action, args }   -> one change (saveProfile, savePrefs, ...)
   Every query is limited to the signed-in user's own user_id.

   Email codes (api/_email.js): while codes are required and the email is not verified yet, GET
   still answers (the page shows the code step from `emailCheck`) but every POST other than the
   EMAIL_ACTIONS below is refused with code EMAIL_UNVERIFIED. A verified customer changes their
   email with startEmailChange -> verifyEmailCode: the old email stays until the code is entered. */
import { many, one, q, tx } from './_db.js';
import { body, clientIp, currentUser, fail, sameOrigin, send } from './_session.js';
import { EmailError, canonical, checkCode, emailState, gmailOnly, resendIn, sendCode } from './_email.js';
import { cancelAtGateway, gatewaySub, paiseOf, salesOpen } from './_billing.js';
import { sendToInstaller } from './_download.js';

const CATS = ['Billing & payments', 'Licence & activation', 'EIMC-DATA connection', 'Data & accuracy', 'Bug report', 'Account', 'Something else'];
const TAGS = ['Charts', 'Order flow', 'Options', 'Setups', 'Trading', 'Terminal', 'Platform', 'Account'];
const GST = 0.18;

const iso = d => (d ? new Date(d).toISOString() : null);
const num = v => (v == null ? 0 : Number(v));
const r2 = n => Math.round(n * 100) / 100;
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const BRAND = { visa: 'Visa', mastercard: 'Mastercard', rupay: 'RuPay', amex: 'Amex', diners: 'Diners' };
const cycleWord = c => (c === 'trial' ? 'trial' : 'monthly');   // only monthly billing is sold
const plus = d => { const x = new Date(d); x.setMonth(x.getMonth() + 1); return x; };

class UserError extends Error { constructor(m, code, status = 400) { super(m); this.code = code; this.status = status; } }

const WEB_TERMINAL = 'https://eimc-terminal.vercel.app/';

/* ═══════════════════════════════════════════════════════ read */
async function account(uid) {
  const [es, wait] = await Promise.all([emailState(uid), resendIn(uid)]);
  const u = await one(
    `SELECT u.*, p.*, np.*, sec.two_factor_enabled
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       LEFT JOIN notification_preferences np ON np.user_id = u.id
       LEFT JOIN user_security sec ON sec.user_id = u.id
      WHERE u.id = $1`, [uid]);

  const s = await one(
    `SELECT s.*, pl.name AS plan_name, pl.price_monthly, pl.max_devices, pl.live_data,
            eimc.access_until(s) AS access_until,
            EXISTS (SELECT 1 FROM checkouts c WHERE c.provider_subscription_id = s.provider_subscription_id) AS gateway,
            EXISTS (SELECT 1 FROM subscriptions h WHERE h.user_id = s.user_id AND h.billing_cycle = 'trial' AND h.id <> s.id) AS had_trial
       FROM subscriptions s JOIN plans pl ON pl.code = s.plan_code
      WHERE s.user_id = $1 AND s.is_current`, [uid]);

  const [webOpen, methods, devices, orders, tickets, logins, ideas, lic, notes, release, pending, sales, coupons] = await Promise.all([
    // who sees the web terminal's button (DB 21, set in EIMC-Admin); without the setting nobody does
    one(`SELECT eimc.web_terminal_open($1) AS on`, [uid]).then(r => r.on, () => false),
    many(`SELECT * FROM payment_methods WHERE user_id = $1 AND status <> 'removed' ORDER BY is_default DESC, created_at DESC`, [uid]),
    many(`SELECT * FROM devices WHERE user_id = $1 AND NOT revoked ORDER BY last_seen DESC`, [uid]),
    many(`SELECT o.*, i.invoice_no,
                 CASE pm.method_type WHEN 'card' THEN initcap(pm.card_brand) || ' •••• ' || pm.card_last4
                                     WHEN 'upi'  THEN 'UPI Autopay' ELSE pm.method_type END AS paid_with
            FROM orders o
            LEFT JOIN invoices i ON i.order_id = o.id
            LEFT JOIN LATERAL (SELECT * FROM payments p WHERE p.order_id = o.id ORDER BY p.paid_at DESC LIMIT 1) p ON true
            LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
           WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [uid]),
    many(`SELECT t.*, (SELECT m.body FROM support_messages m WHERE m.ticket_id = t.id AND m.sender = 'agent'
                        ORDER BY m.created_at DESC LIMIT 1) AS last_reply
            FROM support_tickets t WHERE t.user_id = $1 ORDER BY t.created_at DESC`, [uid]),
    many(`SELECT user_agent, location, at FROM login_history WHERE user_id = $1 AND success ORDER BY at DESC LIMIT 5`, [uid]),
    many(`SELECT f.*, f.base_votes + (SELECT count(*) FROM feature_votes v WHERE v.feature_request_id = f.id) AS votes,
                 EXISTS (SELECT 1 FROM feature_votes v WHERE v.feature_request_id = f.id AND v.user_id = $1) AS voted
            FROM feature_requests f ORDER BY f.created_at DESC`, [uid]),
    one(`SELECT * FROM licences WHERE user_id = $1`, [uid]),
    // messages the EIMC team sends from the admin panel (push and in-app)
    many(`SELECT id, channel, title, body, is_read, created_at FROM notifications
           WHERE user_id = $1 AND channel IN ('in_app', 'push') ORDER BY created_at DESC LIMIT 50`, [uid]),
    one(`SELECT version FROM app_releases WHERE is_latest AND channel = 'stable'`),
    // paid for and waiting for its first charge: a continuation, or a bank still confirming
    one(`SELECT c.* FROM checkouts c WHERE c.user_id = $1 AND c.status = 'authenticated'
           AND NOT EXISTS (SELECT 1 FROM subscriptions x WHERE x.provider_subscription_id = c.provider_subscription_id)
         ORDER BY c.created_at DESC LIMIT 1`, [uid]),
    salesOpen(),
    // coupon codes this customer has used (the discount was on the first month)
    many(`SELECT r.code, c.name, r.discount, r.status, r.subscription_id, coalesce(r.redeemed_at, r.reserved_at) AS at, o.order_no
            FROM coupon_redemptions r JOIN coupons c ON c.id = r.coupon_id LEFT JOIN orders o ON o.id = r.order_id
           WHERE r.user_id = $1 AND r.status IN ('redeemed', 'refunded') ORDER BY at DESC`, [uid]),
  ]);

  // ---- subscription (free plan if none)
  const now = new Date();
  let sub;
  if (s) {
    const trial = s.status === 'trialing';
    const start = s.current_period_start || s.started_at;
    const end = trial ? (s.trial_end || s.current_period_end) : (s.current_period_end || plus(start));
    const cycle = 'monthly';
    const price = num(s.gateway ? s.price : s.price_monthly);   // a paying customer keeps the price they signed up at
    const gst = r2(price * GST);
    sub = {
      plan: s.plan_code, planName: s.plan_name + (trial ? ' trial' : ''),
      cycle, cycleNext: 'monthly', status: s.status,
      price, gst, total: r2(price + gst),
      currentStart: iso(start), currentEnd: iso(end),
      accessUntil: iso(s.access_until), hasAccess: !!s.access_until,
      autoRenew: s.auto_renew, cancelAtPeriodEnd: s.cancel_at_period_end,
      seats: s.seats || s.max_devices, trialUsed: trial || s.had_trial,
      gateway: s.gateway, live: !!(s.live_data && s.access_until),
      coupon: (() => {
        const c = coupons.find(x => String(x.subscription_id) === String(s.id) && x.status === 'redeemed');
        return c ? { code: c.code, name: c.name, discount: num(c.discount) } : null;
      })(),
    };
  } else {
    const end = plus(now);
    sub = { plan: 'free', planName: 'Free', cycle: 'monthly', cycleNext: 'monthly', status: 'free', price: 0, gst: 0, total: 0,
      currentStart: iso(now), currentEnd: iso(end), accessUntil: null, hasAccess: false,
      autoRenew: false, cancelAtPeriodEnd: false, seats: 1, trialUsed: false, gateway: false, live: false };
  }

  const mapMethod = m => m.method_type === 'card'
    ? { id: `pm-${m.id}`, type: 'card', label: BRAND[m.card_brand] || 'Card', detail: `•••• ${m.card_last4}`,
        // cards saved from a Razorpay payment carry no expiry date (Razorpay does not share it)
        note: m.card_exp_month && m.card_exp_year
          ? `${m.status === 'expired' ? 'Expired' : 'Expires'} ${String(m.card_exp_month).padStart(2, '0')}/${String(m.card_exp_year).slice(-2)}`
          : [m.card_funding && `${m.card_funding[0].toUpperCase()}${m.card_funding.slice(1)} card`, m.card_issuer_bank].filter(Boolean).join(' · '),
        added: iso(m.created_at), default: m.is_default }
    : { id: `pm-${m.id}`, type: m.method_type, label: m.method_type === 'upi' ? 'UPI Autopay' : 'Net banking',
        detail: m.upi_vpa_masked || m.bank_name || '', note: m.method_type === 'upi' ? 'Autopay mandate' : '',
        added: iso(m.created_at), default: m.is_default };
  const ms = methods.map(mapMethod);
  if (ms.length && !ms.some(m => m.default)) ms[0].default = true;

  const ticketStatus = t => (['resolved', 'closed'].includes(t) ? 'resolved' : t === 'waiting_customer' ? 'waiting' : 'open');
  const itemName = (plan, cycle, fallback) => plan ? `${plan[0].toUpperCase()}${plan.slice(1)} — ${cycleWord(cycle)}` : fallback;

  return {
    profile: {
      clientId: String(u.client_id), name: u.full_name, email: u.email, phone: u.phone || '',
      city: u.city || '', state: u.state || '', country: u.country || 'India',
      language: u.language || 'English', timezone: 'Asia/Kolkata (IST)',
      experience: u.experience || '', trades: u.trades || '',
      memberSince: iso(u.created_at), emailVerified: u.email_verified, phoneVerified: u.phone_verified,
      twoFactor: !!u.two_factor_enabled, pendingEmail: u.pending_email || null,
    },
    // needed = locked until the 6-digit code is entered (the page shows only the code step)
    emailCheck: { needed: es.needed, required: es.required, email: es.email, pending: es.pending, resendIn: wait },
    subscription: sub,
    webTerminal: webOpen && sub.hasAccess && !es.needed ? WEB_TERMINAL : null,
    // the terminal signs in with the account itself (client ID or email + password); no key to paste
    licence: { version: release?.version || null, revoked: !!lic?.revoked, maxDevices: lic?.max_devices || sub.seats },
    devices: devices.map((d, i) => ({
      id: `dev-${d.id}`, name: d.label || 'Device', os: d.os || 'Windows', version: d.app_version || '',
      lastSeen: iso(d.last_seen), here: i === 0,
    })),
    methods: ms,
    billing: {
      name: u.billing_name || u.full_name, gstin: u.gstin || '', line1: u.billing_line1 || '', line2: u.billing_line2 || '',
      city: u.billing_city || '', state: u.billing_state || '', pin: u.billing_pin || '',
    },
    orders: orders.map(o => ({
      id: o.order_no, invoice: o.invoice_no, date: iso(o.created_at),
      item: itemName(o.plan_code, o.billing_cycle, o.description),
      period: [iso(o.period_start || o.created_at), iso(o.period_end || plus(o.created_at))],
      amount: num(o.amount) - num(o.discount), gst: num(o.gst_amount), total: num(o.total),
      listPrice: num(o.amount), discount: num(o.discount), coupon: o.coupon_code || null,
      method: o.paid_with || '—', status: o.status,
    })),
    coupons: coupons.map(c => ({ code: c.code, name: c.name, discount: num(c.discount), status: c.status, date: iso(c.at), order: c.order_no || null })),
    // the next charge Razorpay will really make (nothing for a trial, Free, or an ending plan)
    upcoming: pending && pending.first_paise
      ? { date: iso(pending.first_start || now), item: `Pro — first month (coupon ${pending.coupon_code})`,
          amount: r2(num(pending.price) - num(pending.discount)),
          gst: r2(pending.first_paise / 100 - (num(pending.price) - num(pending.discount))), total: pending.first_paise / 100 }
      : pending
      ? { date: iso(pending.starts_at || now), item: 'Pro — monthly', amount: num(pending.price),
          gst: r2(pending.amount_paise / 100 - num(pending.price)), total: pending.amount_paise / 100 }
      : sub.gateway && sub.autoRenew && !sub.cancelAtPeriodEnd && ['active', 'past_due'].includes(sub.status)
        ? { date: sub.currentEnd, item: `${s.plan_name} — monthly`, amount: num(s.price),
            gst: r2(paiseOf(s.price) / 100 - num(s.price)), total: paiseOf(s.price) / 100 }
        : null,
    pending: pending ? { startsAt: iso(pending.starts_at), confirming: !pending.starts_at || !!pending.first_paise } : null,
    sales: { on: sales.on, mode: sales.mode, message: sales.message },
    notifications: notes.map(n => ({
      id: `note-${n.id}`, channel: n.channel, title: n.title, body: n.body || '', read: n.is_read, created: iso(n.created_at),
    })),
    tickets: tickets.map(t => ({
      id: t.ticket_no, subject: t.subject, category: t.category, status: ticketStatus(t.status),
      created: iso(t.created_at), updated: iso(t.updated_at), last: t.last_reply || '',
    })),
    sessions: logins.map((l, i) => ({ device: deviceName(l.user_agent), where: l.location || 'India', when: iso(l.at), current: i === 0 })),
    prefs: { renewal: u.renewal ?? true, invoices: u.invoices ?? true, product: u.product ?? true, setups: u.setups ?? false, offers: u.offers ?? false },
    ideas: ideas.map(f => ({
      id: `idea-${f.id}`, title: f.title, body: f.description || '', status: f.status, votes: Number(f.votes),
      tag: f.tag, mine: f.user_id === uid, voted: f.voted, shipped: f.shipped_version || undefined, created: iso(f.created_at),
    })),
  };
}

function deviceName(ua = '') {
  if (/EIMC/.test(ua)) return 'EIMC Terminal';
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : '';
  return os ? `${b} on ${os}` : b;
}

const idOf = (v, prefix) => {
  const m = String(v || '').match(new RegExp(`^${prefix}-(\\d{1,18})$`));
  if (!m) throw new UserError('That item was not found.');
  return m[1];
};

/* ═══════════════════════════════════════════════════════ writes */
const actions = {
  async saveProfile(uid, [p = {}]) {
    const name = str(p.name, 120).replace(/\s+/g, ' ');
    const phone = str(p.phone, 20).replace(/[\s-]/g, '');
    if (!name) throw new UserError('Enter your name.');
    if (phone && !/^\+?\d{10,15}$/.test(phone)) throw new UserError('Enter a valid mobile number.');
    const [first, ...rest] = name.split(' ');
    const normPhone = phone ? (phone.startsWith('+') ? phone : `+91${phone.slice(-10)}`) : null;
    await tx(async c => {
      const cur = await c.query(`SELECT email, phone FROM users WHERE id = $1`, [uid]);
      const was = cur.rows[0];
      // the email is changed only by a code (startEmailChange -> verifyEmailCode), never here
      await c.query(`UPDATE users SET first_name = $2, last_name = $3, phone = $4,
                       phone_verified = phone_verified AND phone IS NOT DISTINCT FROM $4
                     WHERE id = $1`, [uid, first, rest.join(' ') || '', normPhone]);
      await c.query(`UPDATE user_profiles SET city = $2, state = $3, experience = $4, trades = $5, language = $6, updated_at = now()
                     WHERE user_id = $1`, [uid, str(p.city, 80), str(p.state, 80), str(p.experience, 60), str(p.trades, 120), str(p.language, 40) || 'English']);
      await c.query(`INSERT INTO audit_log (user_id, actor, action, details) VALUES ($1, 'customer', 'profile.updated', $2)`,
        [uid, JSON.stringify({ phoneChanged: was.phone !== normPhone })]);
    }).catch(e => { if (e.code === '23505') throw new UserError('That mobile number is already used by another account.'); throw e; });
    return { ok: true };
  },

  async savePrefs(uid, [p = {}]) {
    const b = k => p[k] === true;
    await q(`UPDATE notification_preferences SET renewal = $2, invoices = $3, product = $4, setups = $5, offers = $6,
               email_marketing = $6, email_product_updates = $4, updated_at = now() WHERE user_id = $1`,
      [uid, b('renewal'), b('invoices'), b('product'), b('setups'), b('offers')]);
    return p;
  },

  async saveBilling(uid, [d = {}]) {
    const gstin = str(d.gstin, 15).toUpperCase();
    if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) throw new UserError('That is not a valid 15-character GSTIN.');
    const pin = str(d.pin, 6);
    if (pin && !/^[1-9]\d{5}$/.test(pin)) throw new UserError('Use a 6-digit PIN code.');
    await q(`UPDATE user_profiles SET billing_name = $2, gstin = nullif($3, ''), billing_line1 = $4, billing_line2 = $5,
               billing_city = $6, billing_state = $7, billing_pin = $8, updated_at = now() WHERE user_id = $1`,
      [uid, str(d.name, 120), gstin, str(d.line1), str(d.line2), str(d.city, 80), str(d.state, 80), pin]);
    return d;
  },

  async setDefaultMethod(uid, [id]) {
    const pm = idOf(id, 'pm');
    await tx(async c => {
      const r = await c.query(`SELECT id FROM payment_methods WHERE id = $1 AND user_id = $2 AND status = 'active'`, [pm, uid]);
      if (!r.rowCount) throw new UserError('That payment method cannot be used.');
      await c.query(`UPDATE payment_methods SET is_default = false WHERE user_id = $1 AND is_default`, [uid]);
      await c.query(`UPDATE payment_methods SET is_default = true WHERE id = $1`, [pm]);
      await c.query(`UPDATE subscriptions SET payment_method_id = $1 WHERE user_id = $2 AND is_current`, [pm, uid]);
    });
  },

  async setCancel(uid, [cancel, reason]) {
    const on = cancel === true;
    const cur = await one(`SELECT * FROM subscriptions WHERE user_id = $1 AND is_current`, [uid]);
    const gw = await gatewaySub(cur?.provider_subscription_id);
    if (gw) {
      // Razorpay charges this subscription by itself: stop it there first, or it keeps charging.
      // A cancel there is final, so "keep my subscription" afterwards means subscribing again.
      if (!on) {
        if (cur.cancel_at_period_end) throw new UserError('A cancelled subscription cannot be restarted at the payment provider. Subscribe again from this page instead: it starts when your paid days end, so nothing is charged twice.', 'final');
        return { ok: true };
      }
      if (cur.cancel_at_period_end) return { ok: true };
      try {
        await cancelAtGateway(cur.provider_subscription_id, cur.status === 'active');
      } catch (e) {
        console.error('account: razorpay cancel', e.status, e.message);
        throw new UserError('The payment provider did not confirm the cancellation, so nothing has changed yet. Try again in a minute, or write to support@eimc.app.', 'gateway', 502);
      }
    }
    const r = await q(`UPDATE subscriptions SET cancel_at_period_end = $2, auto_renew = NOT $2,
                         provider_event_at = CASE WHEN $4 THEN date_trunc('second', now()) ELSE provider_event_at END,
                         cancelled_at = CASE WHEN $2 THEN now() END, cancel_reason = CASE WHEN $2 THEN nullif($3, '') END,
                         status = CASE WHEN $2 AND status = 'active' THEN 'cancelled'
                                       WHEN NOT $2 AND status = 'cancelled' AND current_period_end > now() THEN 'active'
                                       ELSE status END
                       WHERE user_id = $1 AND is_current AND status IN ('active','trialing','past_due','cancelled','halted')`,
      [uid, on, str(reason, 500), gw]);
    if (!r.rowCount) throw new UserError('There is no subscription to change.');
    await q(`INSERT INTO audit_log (user_id, actor, action, details) VALUES ($1, 'customer', $2, $3)`,
      [uid, on ? 'subscription.cancel' : 'subscription.resume', JSON.stringify({ reason: str(reason, 500) || null })]);
  },

  async cancelScheduled(uid) {
    const co = await one(`SELECT * FROM checkouts c WHERE c.user_id = $1 AND c.status = 'authenticated'
                            AND NOT EXISTS (SELECT 1 FROM subscriptions x WHERE x.provider_subscription_id = c.provider_subscription_id)
                          ORDER BY c.created_at DESC LIMIT 1`, [uid]);
    if (!co) throw new UserError('There is no scheduled subscription to cancel.');
    try { await cancelAtGateway(co.provider_subscription_id, false); } catch (e) {
      console.error('account: razorpay cancel scheduled', e.status, e.message);
      throw new UserError('The payment provider did not confirm the cancellation, so nothing has changed yet. Try again in a minute.', 'gateway', 502);
    }
    await q(`UPDATE checkouts SET status = 'cancelled' WHERE id = $1`, [co.id]);
    await q(`INSERT INTO audit_log (user_id, actor, action, details) VALUES ($1, 'customer', 'subscription.cancel_scheduled', $2)`,
      [uid, JSON.stringify({ provider_subscription_id: co.provider_subscription_id })]);
  },

  async markNotificationsRead(uid) {
    await q(`UPDATE notifications SET is_read = true WHERE user_id = $1 AND NOT is_read AND channel IN ('in_app', 'push')`, [uid]);
  },

  async removeDevice(uid, [id]) {
    const r = await q(`UPDATE devices SET revoked = true WHERE id = $1 AND user_id = $2 AND NOT revoked`, [idOf(id, 'dev'), uid]);
    if (!r.rowCount) throw new UserError('That device was not found.');
  },

  async createTicket(uid, [t = {}]) {
    const category = CATS.includes(t.category) ? t.category : 'Something else';
    const subject = str(t.subject, 120), message = str(t.message, 4000);
    if (!subject || !message) throw new UserError('Add a subject and describe what happened.');
    const open = await one(`SELECT count(*)::int AS n FROM support_tickets WHERE user_id = $1 AND created_at > now() - interval '1 day'`, [uid]);
    if (open.n >= 10) throw new UserError('You have sent a lot of tickets today. We will reply to those first.');
    const row = await tx(async c => {
      const r = await c.query(`INSERT INTO support_tickets (user_id, category, subject, include_system) VALUES ($1, $2, $3, $4)
                               RETURNING ticket_no, created_at`, [uid, category, subject, t.system === true]);
      await c.query(`INSERT INTO support_messages (ticket_id, sender, body)
                     SELECT id, 'customer', $2 FROM support_tickets WHERE ticket_no = $1`, [r.rows[0].ticket_no, message]);
      return r.rows[0];
    });
    return { id: row.ticket_no, category, subject, status: 'open', created: iso(row.created_at), updated: iso(row.created_at), last: '' };
  },

  async submitIdea(uid, [i = {}]) {
    const title = str(i.title, 90), text = str(i.body, 1200);
    const tag = TAGS.includes(i.tag) ? i.tag : 'Terminal';
    if (!title) throw new UserError('Give your idea a title.');
    const row = await tx(async c => {
      const r = await c.query(`INSERT INTO feature_requests (user_id, title, description, tag) VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
        [uid, title, text, tag]);
      await c.query(`INSERT INTO feature_votes (feature_request_id, user_id) VALUES ($1, $2)`, [r.rows[0].id, uid]);
      return r.rows[0];
    });
    return { id: `idea-${row.id}`, title, body: text, tag, status: 'new', votes: 1, mine: true, voted: true, created: iso(row.created_at) };
  },

  async vote(uid, [id, on]) {
    const fid = idOf(id, 'idea');
    if (on === true) {
      await q(`INSERT INTO feature_votes (feature_request_id, user_id)
               SELECT id, $2 FROM feature_requests WHERE id = $1 AND status <> 'shipped'
               ON CONFLICT DO NOTHING`, [fid, uid]);
    } else {
      await q(`DELETE FROM feature_votes v USING feature_requests f
                WHERE v.feature_request_id = $1 AND v.user_id = $2 AND f.id = v.feature_request_id AND f.user_id IS DISTINCT FROM $2`, [fid, uid]);
    }
  },

  /* ---- email codes (api/_email.js) */
  // a new code: for the sign-up email while unverified, else for the pending new email
  async sendEmailCode(uid, [], session, req) {
    const es = await emailState(uid);
    if (!es.verified) return sendCode({ userId: uid, email: es.email, purpose: 'signup', ip: clientIp(req) });
    if (es.pending) return sendCode({ userId: uid, email: es.pending, purpose: 'change', ip: clientIp(req) });
    throw new UserError('Your email is already verified.');
  },

  async verifyEmailCode(uid, [code]) {
    const es = await emailState(uid);
    if (!es.verified) {
      const row = await checkCode({ userId: uid, purpose: 'signup', code });
      if (row.email.toLowerCase() !== es.email.toLowerCase()) throw new UserError('This code was for another address. Press Resend.', 'expired');
      const r = (await one(`SELECT eimc.verify_email($1, 'customer') AS r`, [uid])).r;
      return { verified: true, email: es.email, trialStarted: !!r.trial_started, trialEnds: r.trial_end || null };
    }
    if (!es.pending) throw new UserError('Your email is already verified.');
    const row = await checkCode({ userId: uid, purpose: 'change', code });
    if (row.email.toLowerCase() !== es.pending.toLowerCase()) throw new UserError('This code was for another address. Press Resend.', 'expired');
    await tx(async c => {
      await c.query(`UPDATE users SET email = pending_email, pending_email = NULL, email_verified = true,
                       email_verified_at = now(), updated_at = now() WHERE id = $1`, [uid]);
      await c.query(`INSERT INTO audit_log (user_id, actor, action, details) VALUES ($1, 'customer', 'email.changed', $2)`,
        [uid, JSON.stringify({ from: es.email, to: es.pending })]);
    }).catch(e => { if (e.code === '23505') throw new UserError('That Gmail is already used by another account.', 'email'); throw e; });
    return { verified: true, email: es.pending, changed: true };
  },

  // the code step's "Change email": an unverified sign-up fixes a mistyped address
  async changeSignupEmail(uid, [email], session, req) {
    const es = await emailState(uid);
    if (es.verified) throw new UserError('Your email is verified. Change it under Profile.');
    const e = gmailOnly(email);
    if (e === es.email.toLowerCase()) return sendCode({ userId: uid, email: e, purpose: 'signup', ip: clientIp(req) });
    const wait = await resendIn(uid);       // check the gap before changing anything
    if (wait > 0) throw new EmailError(`Wait ${wait} seconds, then send the code to the new address.`, 'wait', 429, { resendIn: wait });
    if (await one(`SELECT 1 FROM users WHERE email_canonical = $1 AND id <> $2`, [canonical(e), uid]))
      throw new UserError('An account with this email already exists. Log in with it instead.', 'email');
    await q(`UPDATE users SET email = $2, updated_at = now() WHERE id = $1`, [uid, e])
      .catch(x => { if (x.code === '23505') throw new UserError('An account with this email already exists.', 'email'); throw x; });
    await q(`INSERT INTO audit_log (user_id, actor, action, details) VALUES ($1, 'customer', 'email.signup_fixed', $2)`,
      [uid, JSON.stringify({ from: es.email, to: e })]);
    return { ...(await sendCode({ userId: uid, email: e, purpose: 'signup', ip: clientIp(req) })), email: e };
  },

  // Profile -> Change email: the new Gmail waits as pending_email until its code is entered
  async startEmailChange(uid, [email], session, req) {
    const es = await emailState(uid);
    const e = gmailOnly(email);
    if (canonical(e) === canonical(es.email)) throw new UserError('That is already your email.', 'email');
    const wait = await resendIn(uid);
    if (wait > 0) throw new EmailError(`Wait ${wait} seconds before asking for another code.`, 'wait', 429, { resendIn: wait });
    if (await one(`SELECT 1 FROM users WHERE email_canonical = $1 AND id <> $2`, [canonical(e), uid]))
      throw new UserError('That Gmail is already used by another account.', 'email');
    const r = await sendCode({ userId: uid, email: e, purpose: 'change', ip: clientIp(req) });
    await q(`UPDATE users SET pending_email = $2 WHERE id = $1`, [uid, e]);
    return { ...r, pending: e };
  },

  async cancelEmailChange(uid) {
    await q(`UPDATE users SET pending_email = NULL WHERE id = $1`, [uid]);
    await q(`UPDATE email_codes SET dead = true WHERE user_id = $1 AND purpose = 'change' AND used_at IS NULL`, [uid]);
    return { ok: true };
  },

  async changePassword(uid, [current, next], session) {
    const cur = String(current || ''), nxt = String(next || '');
    const ok = await one(`SELECT eimc.check_password($1, $2) AS ok`, [uid, cur]);
    if (!ok?.ok) throw new UserError('Your current password is not right.', 'password');
    if (nxt.length < 8) throw new UserError('Use at least 8 characters.', 'password');
    if (nxt.length > 128) throw new UserError('Use at most 128 characters.', 'password');
    if (nxt === cur) throw new UserError('Choose a password different from the current one.', 'password');
    await tx(async c => {
      await c.query(`SELECT eimc.set_password($1, $2)`, [uid, nxt]);
      // sign out every other browser and terminal; keep this one
      await c.query(`UPDATE sessions SET revoked = true WHERE user_id = $1 AND id <> $2 AND NOT revoked`, [uid, session.session_id]);
      await c.query(`INSERT INTO audit_log (user_id, actor, action) VALUES ($1, 'customer', 'password.changed')`, [uid]);
    });
  },
};

/* ═══════════════════════════════════════════════════════ route */
// what an account waiting for its email code may still do
const EMAIL_ACTIONS = new Set(['sendEmailCode', 'verifyEmailCode', 'changeSignupEmail']);

export default async function handler(req, res) {
  try {
    const me = await currentUser(req);
    // GET /api/account?download -> the installer, for a signed-in, verified customer (api/_download.js)
    if (req.method === 'GET' && new URL(req.url, 'http://x').searchParams.has('download')) return await sendToInstaller(req, res, me);
    if (!me) return fail(res, 401, 'Your session has ended. Please log in again.', 'expired');
    const uid = String(me.user_id);

    if (req.method === 'GET') return send(res, 200, await account(uid));

    if (req.method === 'POST') {
      if (!sameOrigin(req)) return fail(res, 403, 'Bad origin.');
      const b = await body(req);
      const fn = Object.hasOwn(actions, b.action) ? actions[b.action] : null;
      if (!fn) return fail(res, 400, 'Unknown action.');
      if (!EMAIL_ACTIONS.has(b.action) && (await emailState(uid))?.needed)
        return fail(res, 403, 'Verify your email first: enter the 6-digit code we sent you.', 'EMAIL_UNVERIFIED');
      const result = await fn(uid, Array.isArray(b.args) ? b.args : [], me, req);
      return send(res, 200, result ?? { ok: true });
    }
    return fail(res, 405, 'Method not allowed.');
  } catch (e) {
    if (e instanceof UserError) return fail(res, e.status, e.message, e.code);
    if (e instanceof EmailError) return send(res, e.status, { error: e.message, code: e.code, ...e.extra });
    console.error('account', e);
    return fail(res, 500, 'Something went wrong on our side. Try again.');
  }
}
