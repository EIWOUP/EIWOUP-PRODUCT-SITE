'use strict';
/* ════════════════════════════════════════════════════════════════════
   Checkout (buy.html): buying Pro as a monthly Razorpay subscription.

   /api/subscribe says what this visitor may do (sign up for the trial,
   subscribe now, subscribe starting when their paid days end, or nothing
   because they are already subscribed). "Subscribe" opens Razorpay
   Checkout for a subscription the server created; when the customer
   pays, Checkout hands back a signed receipt that /api/subscribe checks
   and books. Razorpay's webhook books the same payment too, so a closed
   tab or a lost connection never loses a payment.

   While Pro is sold on WhatsApp (st.pay === 'whatsapp'), the button logs
   a support ticket and opens WhatsApp with a fixed message instead; the
   customer pays by UPI there and EIMC switches Pro on within 24 hours.

   A coupon code (typed here, or ?coupon=CODE in the link) takes money off
   the FIRST month only; /api/subscribe checks it and says what is paid
   now and what each month costs after that.
   ════════════════════════════════════════════════════════════════════ */

import { PLANS, inr, CURRENCY, GST_RATE, TRIAL_DAYS, CAPS, hasCap, mainPlan } from '/js/pricing-data.js';
import { signedIn } from '/js/auth.js';
import { ways, waysNote } from '/js/web-terminal.js';

const q = new URLSearchParams(location.search);
// the plan asked for if it is on sale; otherwise (no plan, or one the admin has hidden) the headline paid plan
const asked = (q.get('plan') || '').toLowerCase();
const plan = PLANS.find(p => p.id === asked) || (asked === 'free' ? null : mainPlan());
const host = document.getElementById('order');
const side = document.getElementById('order-side');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const date = d => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const money = n => `${CURRENCY}${Number(n).toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const days = TRIAL_DAYS === 1 ? 'day' : 'days';

const WA_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true" style="vertical-align:-4px;margin-right:8px"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2Zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.4.1-.7.3-.2.3-.9.9-.9 2.2s.9 2.5 1 2.7c.1.2 1.8 2.8 4.4 3.9 1.6.7 2.3.8 3.1.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.2-1.2-.1-.1-.3-.2-.5-.3Z"/></svg>';
let wa = false;   // sold on WhatsApp (set from /api/subscribe)
let st = null;    // the last /api/subscribe answer
let coupon = null; // the applied coupon's terms (from /api/subscribe { action: 'coupon' })
const cleanCode = v => String(v || '').replace(/\s+/g, '').toUpperCase().slice(0, 32);
const linkCode = cleanCode(q.get('coupon'));
let draft = linkCode;  // what the coupon input shows (emptied by Remove coupon)
const here = `buy.html?plan=${plan?.id || asked || 'pro'}${linkCode ? `&coupon=${encodeURIComponent(linkCode)}` : ''}`;
// the coupon input (top-level code below renders before the later declarations run)
const INPUT_STYLE = 'flex:1;min-width:0;height:46px;padding:0 14px;border-radius:11px;border:1px solid var(--line);'
  + 'background:rgb(var(--g0) / .6);color:var(--bone);font:400 14.5px/1.4 var(--sans);outline:none;text-transform:uppercase';

async function getJSON(url, opts) {
  const r = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
  let data = null;
  try { data = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) { const e = new Error(data?.error || 'Something went wrong. Try again.'); e.code = data?.code; e.status = r.status; throw e; }
  return data;
}

if (!plan || plan.monthly === 0) {
  host.innerHTML = `
    <h1 class="d2">Nothing to pay for here</h1>
    <p class="lede mt24">${asked === 'free' || plan ? 'The Free plan needs no checkout: download it and run it.' : 'No plan is on sale right now.'}</p>
    <div class="btns mt32">
      <a class="btn btn-fill" href="download.html">Download free</a>
      <a class="btn" href="pricing.html">See the plans</a>
    </div>`;
  side?.remove();
} else {
  renderSide();
  try { st = await getJSON(`/api/subscribe?plan=${encodeURIComponent(plan.id)}`); } catch { /* shown below */ }
  // a new account whose Gmail is not confirmed yet confirms it first (invoices go there)
  if (st?.verifyNeeded) location.replace('signup.html?verify=1');
  render(st);
  // a shared link with ?coupon=CODE applies it straight away
  if (linkCode && st?.signedIn && st.canBuy) applyCoupon(linkCode, true);
}

/* ── the order box ────────────────────────────────────────────────── */
function render(st) {
  const net = st?.plan?.price ?? plan.monthly;
  const total = st?.plan?.total ?? Math.round(net * (1 + GST_RATE) * 100) / 100;
  const gst = Math.round((total - net) * 100) / 100;
  wa = st?.pay === 'whatsapp';
  const c = coupon;
  const firstGst = c ? Math.round((c.firstTotal - c.finalPrice) * 100) / 100 : 0;

  host.innerHTML = `
    <div class="kicker plain">Checkout &middot; Monthly</div>
    <h1 class="d2">EIMC ${esc(plan.name)}</h1>
    <p class="lede mt24">${esc(plan.blurb)}</p>

    <div class="box mt32">
      <div class="brow"><span class="k">Plan</span><span class="v">EIMC ${esc(plan.name)}</span></div>
      <div class="brow"><span class="k">Billing</span><span class="v">${wa ? 'Monthly, renewed on WhatsApp' : 'Monthly, renews by itself'}</span></div>
      <div class="brow"><span class="k">Price</span><span class="v">${money(net)} / month</span></div>
      ${c ? `
      <div class="brow"><span class="k">Coupon <b>${esc(c.code)}</b>${c.name ? ` &middot; ${esc(c.name)}` : ''}</span><span class="v">&minus;${money(c.discount)} first month</span></div>
      <div class="brow"><span class="k">GST (${Math.round(GST_RATE * 100)}%)</span><span class="v">${money(firstGst)}</span></div>
      <div class="brow total"><span class="k">First month</span><span class="v">${money(c.firstTotal)}</span></div>
      <div class="brow"><span class="k">Then each month, from ${date(c.renewsFrom)}</span><span class="v">${money(total)}</span></div>` : `
      <div class="brow"><span class="k">GST (${Math.round(GST_RATE * 100)}%)</span><span class="v">${money(gst)}</span></div>
      <div class="brow total"><span class="k">Charged each month</span><span class="v">${money(total)}</span></div>`}
      ${couponArea(st)}
      <div id="pay-area">${payArea(st, total)}</div>
    </div>

    <p class="dim mt24" style="font-size:12.5px">${wa ? `
      Prices in INR, GST included. Pay by UPI on WhatsApp, and renew each month the same way. Pro switches on
      within 24 hours of your payment, on this account. EIMC never asks for your UPI PIN or an OTP: never share them.
      By subscribing you agree to the <a class="tlink" href="terms.html">Terms</a> and the
      <a class="tlink" href="refund.html">Cancellation &amp; refund policy</a>.` : `
      Prices in INR, GST included in the monthly charge. Payments are handled by Razorpay: pay by card
      or UPI Autopay, and EIMC never sees your card number or UPI PIN. Cancel any time from your
      account; you keep ${esc(plan.name)} until the end of the month you paid for.
      By subscribing you agree to the <a class="tlink" href="terms.html">Terms</a> and the
      <a class="tlink" href="refund.html">Cancellation &amp; refund policy</a>.`}
    </p>`;
  wa ? wireWhatsApp() : wire();
  wireCoupon();
}

/* ── coupon code ──────────────────────────────────────────────────── */

function couponArea(st) {
  if (!st?.signedIn || !st.sales?.on || !st.canBuy) return '';
  if (coupon) {
    return `<p class="dim mt16" style="font-size:12.5px">Coupon <b>${esc(coupon.code)}</b> is applied: ${money(coupon.discount)} off your
      first month. Every month after that is the normal price. <button type="button" class="tlink" id="cp-remove"
      style="background:none;border:0;padding:0;font:inherit;cursor:pointer">Remove coupon</button></p>`;
  }
  return `
    <p class="mt16" style="font-size:13px"><button type="button" class="tlink" id="cp-open" aria-expanded="false"
      style="background:none;border:0;padding:0;font:inherit;cursor:pointer">Have a coupon code?</button></p>
    <form id="cp-form" class="mt16" hidden novalidate style="display:flex;gap:10px">
      <input id="cp-code" type="text" maxlength="32" autocomplete="off" spellcheck="false" autocapitalize="characters"
        placeholder="Coupon code" aria-label="Coupon code" style="${INPUT_STYLE}" value="${esc(draft)}">
      <button class="btn" type="submit" id="cp-apply">Apply</button>
    </form>
    <div class="note warn mt16" id="cp-msg" hidden></div>`;
}

function wireCoupon() {
  const open = document.getElementById('cp-open'), form = document.getElementById('cp-form');
  open?.addEventListener('click', () => {
    form.hidden = !form.hidden;
    form.style.display = form.hidden ? 'none' : 'flex';
    open.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) document.getElementById('cp-code').focus();
  });
  if (form) form.style.display = form.hidden ? 'none' : 'flex';
  form?.addEventListener('submit', e => { e.preventDefault(); applyCoupon(document.getElementById('cp-code').value); });
  document.getElementById('cp-remove')?.addEventListener('click', () => { coupon = null; draft = ''; keepInUrl(null); render(st); });
}

function keepInUrl(code) {
  const u = new URL(location.href);
  code ? u.searchParams.set('coupon', code) : u.searchParams.delete('coupon');
  history.replaceState(null, '', u);
}

async function applyCoupon(raw, fromLink = false) {
  const code = cleanCode(raw);
  const msg = n => {
    const m = document.getElementById('cp-msg'), form = document.getElementById('cp-form');
    if (form) { form.hidden = false; form.style.display = 'flex'; }
    if (m) { m.textContent = n; m.hidden = !n; }
  };
  if (!code) { msg('Type your coupon code first.'); return; }
  const btn = document.getElementById('cp-apply');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  try {
    const r = await getJSON('/api/subscribe', { method: 'POST', body: JSON.stringify({ action: 'coupon', plan: plan.id, code }) });
    coupon = r.coupon;
    keepInUrl(coupon.code);
    render(st);
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = 'Apply'; }
    if (e.code === 'expired') { location.href = `login.html?next=${encodeURIComponent(location.pathname + location.search)}`; return; }
    if (e.code === 'EMAIL_UNVERIFIED') { location.replace('signup.html?verify=1'); return; }
    if (fromLink) keepInUrl(null);
    msg(e.message);
  }
}

function payArea(st, total) {
  if (!st) {
    return `<div class="note warn mt24">We could not reach the server. Check your connection and <a class="tlink" href="">try again</a>.</div>`;
  }
  if (!st.signedIn) {
    return `
      <a class="btn btn-block btn-gold mt24" href="signup.html">Create account &amp; start my ${TRIAL_DAYS}-day trial</a>
      <p class="dim mt16" style="font-size:12.5px">The trial is free and takes no card. Already have an account?
        <a class="tlink" href="login.html?next=${encodeURIComponent(here)}">Log in to subscribe</a></p>`;
  }
  if (!st.sales?.on) {
    return `<div class="note gold mt24">${esc(st.sales?.message || 'Online payments are not switched on yet.')}</div>
      <a class="btn btn-block mt16" href="account.html#subscription">See my plan</a>`;
  }
  if (!st.canBuy) {
    return `<div class="note gold mt24">${esc(st.message || 'You are already subscribed.')}</div>
      <a class="btn btn-block mt16" href="account.html#subscription">Manage my subscription</a>`;
  }
  if (wa) {
    return `
    <button class="btn btn-block btn-fill mt24" id="pay">${WA_ICON}Subscribe on WhatsApp &middot; ${coupon ? `${money(coupon.firstTotal)} first month` : `${money(total)} a month`}</button>
    <div class="note gold mt16"><b>Verified within 24 hours.</b> Send us the message on WhatsApp, pay by UPI, and your
      account is verified and ${esc(plan.name)} switched on within 24 hours of your payment.</div>
    <div class="note mt16" id="pay-msg" hidden></div>`;
  }
  const period = st.current?.status === 'trialing' ? 'trial' : 'Pro period';
  const later = coupon
    ? `<p class="dim mt16" style="font-size:12.5px">The discounted first month (${money(coupon.firstTotal)}) is paid today${st.startsAt
         ? ` and starts when your current ${period} ends on <b>${date(st.startsAt)}</b>` : ''}. From <b>${date(coupon.renewsFrom)}</b>
         the normal ${money(total)} is charged each month. Your bank may ask you to approve the mandate now.</p>`
    : st.startsAt
    ? `<p class="dim mt16" style="font-size:12.5px">Your current ${period} runs until
         <b>${date(st.startsAt)}</b>, so the first monthly charge is on that day, not today. Your bank may ask you to
         approve the mandate now.</p>`
    : '';
  return `
    <button class="btn btn-block btn-fill mt24" id="pay">Subscribe &middot; ${coupon ? `${money(coupon.firstTotal)} first month` : `${money(total)} a month`}</button>
    ${later}
    ${st.sales.mode === 'test' ? '<p class="dim mt16" style="font-size:12px">Test mode: use Razorpay\'s test card or UPI ID. No real money moves.</p>' : ''}
    <div class="note mt16" id="pay-msg" hidden></div>`;
}

/* ── paying ───────────────────────────────────────────────────────── */
function loadCheckout() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((ok, no) => {
    const s = Object.assign(document.createElement('script'), { src: 'https://checkout.razorpay.com/v1/checkout.js', async: true });
    s.onload = () => (window.Razorpay ? ok() : no(new Error('Razorpay Checkout did not load.')));
    s.onerror = () => no(new Error('Razorpay Checkout could not be loaded. Check your connection, or turn off an ad blocker for this page.'));
    document.head.append(s);
  });
}

function say(msg, kind = '') {
  const n = document.getElementById('pay-msg');
  if (!n) return;
  n.className = `note mt16 ${kind}`;
  n.innerHTML = msg;
  n.hidden = false;
}

function wire() {
  const btn = document.getElementById('pay');
  if (!btn) return;
  const label = btn.innerHTML;
  const idle = () => { btn.disabled = false; btn.innerHTML = label; };

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Opening secure checkout…';
    try {
      const [co] = await Promise.all([
        getJSON('/api/subscribe', { method: 'POST', body: JSON.stringify({ action: 'start', plan: plan.id, coupon: coupon?.code || null }) }),
        loadCheckout(),
      ]);
      const rzp = new window.Razorpay({
        key: co.key,
        subscription_id: co.subscriptionId,
        name: co.name,
        description: co.description,
        image: `${location.origin}/assets/eimc.png`,
        prefill: co.prefill,
        notes: co.notes,
        theme: { color: '#2f5ae6' },
        handler: resp => confirmPayment(resp, btn),
        modal: { ondismiss: () => { idle(); say('Checkout closed. Nothing was charged.'); } },
      });
      rzp.on('payment.failed', e => {
        idle();
        say(`<b>The payment did not go through.</b> ${esc(e?.error?.description || 'Try again, or use another card or UPI app.')}`, 'warn');
      });
      rzp.open();
    } catch (e) {
      idle();
      if (e.code === 'expired') { location.href = `login.html?next=${encodeURIComponent(here)}`; return; }
      if (e.code === 'EMAIL_UNVERIFIED') { location.replace('signup.html?verify=1'); return; }
      if (e.code === 'coupon') { coupon = null; keepInUrl(null); render(st); }
      say(esc(e.message), 'warn');
    }
  });
}

async function confirmPayment(resp, btn) {
  btn.disabled = true;
  btn.textContent = 'Confirming your payment…';
  let r = null;
  for (let i = 0; i < 3 && !r; i++) {
    try { r = await getJSON('/api/subscribe', { method: 'POST', body: JSON.stringify({ action: 'verify', ...resp }) }); } catch (e) {
      if (e.code === 'signature' || i === 2) { done(false, e.message); return; }
      await new Promise(ok => setTimeout(ok, 1500));
    }
  }
  done(true, r.message, r.state);
}

function done(okay, message, state) {
  const area = document.getElementById('pay-area');
  if (!okay) {
    area.innerHTML = `<div class="note warn mt24">${esc(message)}</div>
      <a class="btn btn-block mt16" href="account.html#subscription">Go to my account</a>`;
    return;
  }
  area.innerHTML = `
    <div class="note gold mt24"><b>Thank you!</b> ${esc(message)}</div>
    <p class="dim mt16" style="font-size:12.5px">${state === 'scheduled'
      ? 'Your first invoice appears under Account &rarr; Orders &amp; invoices on the day of the first charge.'
      : 'Your invoice is under Account &rarr; Orders &amp; invoices. EIMC Terminal picks up the new plan within the hour, or at once if you restart it.'}</p>
    <div class="btns mt16">
      <a class="btn btn-gold" href="account.html#subscription">See my subscription</a>
      <span class="btns" data-ways>${ways(null)}</span>
    </div>
    <p class="dim mt16" style="font-size:12.5px" data-ways-note hidden></p>`;
  offerWays(area);
}

/* the browser version beside the Windows app, once the account says it is open for this customer */
async function offerWays(area) {
  let a;
  try { a = await getJSON('/api/account'); } catch { return; }
  const box = area.querySelector('[data-ways]'), note = area.querySelector('[data-ways-note]');
  if (!a?.webTerminal || !box) return;
  box.innerHTML = ways(a.webTerminal, { gold: false });
  note.textContent = waysNote(a.subscription.seats);
  note.hidden = false;
}

/* ── subscribing on WhatsApp ──────────────────────────────────────── */
function wireWhatsApp() {
  const btn = document.getElementById('pay');
  if (!btn) return;
  const label = btn.innerHTML;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Opening WhatsApp…';
    // open the tab inside the click, or the browser blocks it as a pop-up once we have awaited
    const tab = window.open('', '_blank');
    try {
      const r = await getJSON('/api/subscribe', { method: 'POST', body: JSON.stringify({ action: 'whatsapp', plan: plan.id, coupon: coupon?.code || null }) });
      if (tab && !tab.closed) { try { tab.opener = null; } catch { /* fine */ } tab.location.href = r.url; }
      sent(r, !tab);
    } catch (e) {
      tab?.close();
      btn.disabled = false; btn.innerHTML = label;
      if (e.code === 'expired') { location.href = `login.html?next=${encodeURIComponent(here)}`; return; }
      if (e.code === 'EMAIL_UNVERIFIED') { location.replace('signup.html?verify=1'); return; }
      if (e.code === 'coupon') { coupon = null; keepInUrl(null); render(st); }
      say(esc(e.message), 'warn');
    }
  });
}

function sent(r, blocked) {
  const area = document.getElementById('pay-area');
  area.innerHTML = `
    <div class="note gold mt24"><b>Your request ${esc(r.ticket)} is in.</b> ${blocked
      ? 'Tap the button below to open WhatsApp and send the message.'
      : 'WhatsApp opened in a new tab with your message ready: press send.'}</div>
    <a class="btn btn-block btn-fill mt16" href="${esc(r.url)}" target="_blank" rel="noopener">${WA_ICON}${blocked ? 'Open WhatsApp' : 'Open WhatsApp again'}</a>
    <p class="dim mt16" style="font-size:12.5px">We reply on WhatsApp +91 91048 44881 with the UPI details. After you pay,
      <b>your account is verified and Pro switched on within 24 hours</b>. EIMC Terminal picks up the new plan within the
      hour after that, or at once if you restart it. No WhatsApp? Reply on the support ticket instead.</p>
    <div class="btns mt16">
      <a class="btn" href="account.html#support">See my request</a>
      <span class="btns" data-ways>${ways(null)}</span>
    </div>
    <p class="dim mt16" style="font-size:12.5px" data-ways-note hidden></p>`;
  offerWays(area);
}

/* ── what the plan includes ───────────────────────────────────────── */
function renderSide() {
  if (!side) return;
  side.innerHTML = `
    <div class="box">
      <h3>What ${esc(plan.name)} unlocks</h3>
      <ul class="bul tick">
        ${CAPS.map(c => `<li class="${hasCap(plan, c.key) ? '' : 'no'}">${esc(c.name)}</li>`).join('')}
      </ul>
      <p class="dim mt16" style="font-size:12px">
        Sign in to EIMC Terminal with this account (client ID or email, and your password). It stays signed
        in and checks your plan in the background, on ${plan.devices || 1} device${(plan.devices || 1) === 1 ? '' : 's'} at a time.
      </p>
    </div>
    <div class="note mt24">
      <b>Not sure yet?</b> Every new account gets ${TRIAL_DAYS} ${days} of ${esc(plan.name)} free, no card needed, and
      the Free plan runs every mode on demo data with no expiry. <a class="tlink" href="pricing.html">Compare the plans</a>
    </div>`;
}
