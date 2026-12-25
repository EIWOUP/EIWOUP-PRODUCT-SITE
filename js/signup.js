'use strict';
/* The sign-up page: create an account (Gmail only), sign in, then the 6-digit code from the
   Gmail starts the 1-day Pro trial. Everything that matters is checked again on the server
   (api/signup.js, api/account.js, api/_email.js).
   signup.html?verify=1 opens straight on the code step: the account, buy and login pages send
   a signed-in customer whose email is not confirmed yet here. */

import { api, signUp, signedIn } from '/js/auth.js';
import { mountThemeToggle } from '/js/theme-toggle.js';
import { ways, waysNote } from '/js/web-terminal.js';

mountThemeToggle();

const $ = s => document.querySelector(s);
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
document.querySelectorAll('[data-year]').forEach(n => { n.textContent = new Date().getFullYear(); });

// live Pro price in the brand panel (same source as every other page)
import('/js/pricing-data.js').then(({ planById, inr }) => {
  const pro = planById('pro');
  if (pro) document.querySelectorAll('[data-price="pro"]').forEach(n => { n.textContent = inr(pro.monthly); });
}).catch(() => {});

const form = $('#su-form'), go = $('#lg-go'), err = $('#lg-err'), card = $('#lg-card');
const F = { name: $('#su-name'), email: $('#su-email'), phone: $('#su-phone'), password: $('#su-pw') };

function fail(msg, field) {
  err.textContent = msg;
  err.classList.add('on');
  card.classList.remove('shake'); void card.offsetWidth; card.classList.add('shake');
  const el = F[field] || (field === 'agree' ? $('#su-agree') : null);
  if (el) { el.closest('.inp')?.classList.add('bad'); el.focus(); }
}
Object.values(F).forEach(f => f.addEventListener('input', () => { f.closest('.inp').classList.remove('bad'); err.classList.remove('on'); }));
F.phone.addEventListener('input', () => { F.phone.value = F.phone.value.replace(/[^\d]/g, '').replace(/^(91|0)(?=\d{10})/, '').slice(0, 10); });
F.email.addEventListener('blur', () => { F.email.value = F.email.value.trim().toLowerCase(); });

/* password strength: length, letters + digits, mixed case, a symbol */
const meter = $('#su-meter'), hint = $('#su-pw-hint');
F.password.addEventListener('input', () => {
  const p = F.password.value;
  const s = !p ? 0 : 1 + (p.length >= 8 && /[A-Za-z]/.test(p) && /\d/.test(p)) + (/[a-z]/.test(p) && /[A-Z]/.test(p)) + (/[^A-Za-z0-9]/.test(p) && p.length >= 10);
  meter.dataset.s = String(s);
  hint.textContent = !p ? 'Use letters and at least one number.'
    : s < 2 ? 'Too weak: at least 8 characters, with letters and a number.' : s < 3 ? 'Good. Mixed case or a symbol makes it stronger.' : 'Strong password.';
});
$('#su-eye').addEventListener('click', e => {
  const show = F.password.type === 'password';
  F.password.type = show ? 'text' : 'password';
  e.currentTarget.setAttribute('aria-pressed', String(show));
  e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  F.password.focus();
});

form.addEventListener('submit', async e => {
  e.preventDefault();
  if (go.disabled) return;
  const name = F.name.value.trim().replace(/\s+/g, ' ');
  const email = F.email.value.trim().toLowerCase();
  const phone = F.phone.value.replace(/\D/g, '');
  const password = F.password.value;
  if (name.length < 2) return fail('Enter your full name.', 'name');
  const bad = gmailProblem(email);
  if (bad) return fail(bad, 'email');
  if (!/^[6-9]\d{9}$/.test(phone)) return fail('Enter a 10-digit Indian mobile number.', 'phone');
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) return fail('Use at least 8 characters, with letters and a number.', 'password');
  if (!$('#su-agree').checked) return fail('Please tick the box to confirm you have read the risk notice.', 'agree');

  go.disabled = true; go.classList.add('busy'); $('.lg-go-t').textContent = 'Creating your account';
  try {
    try { sessionStorage.setItem('eimc.justSignedUp', '1'); } catch { /* fine */ }
    const r = await signUp({ name, email, phone, password, agree: true, offers: $('#su-offers').checked, website: $('#su-web').value });
    if (r.verify) { who = { first: name.split(' ')[0], clientId: r.clientId }; showCode(r.verify); }
    else done(r, name);
  } catch (ex) {
    try { sessionStorage.removeItem('eimc.justSignedUp'); } catch { /* fine */ }
    go.disabled = false; go.classList.remove('busy'); $('.lg-go-t').textContent = 'Create account';
    fail(ex.message, ex.field);
  }
});

/* same rules as api/_email.js gmailOnly(); null = fine */
function gmailProblem(e) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return 'Enter a valid email address.';
  const [n, d] = e.split('@');
  if (d !== 'gmail.com') return 'Use a Gmail address (ending in @gmail.com).';
  if (n.includes('+')) return 'Use your plain Gmail address, without + and anything after it.';
  if (!/^[a-z0-9.]+$/.test(n) || /^\.|\.$|\.\./.test(n)) return 'That is not a valid Gmail address.';
  return null;
}

/* ---- step 2: the code */
let who = { first: 'trader', clientId: '' };
const C = { box: $('#su-code'), form: $('#su-code-form'), input: $('#su-code-in'), go: $('#su-code-go'), err: $('#su-code-err'),
  to: $('#su-code-to'), resend: $('#su-resend'), change: $('#su-change'), cform: $('#su-change-form'), cin: $('#su-change-in') };
let tick = 0;

function codeFail(msg) {
  C.err.textContent = msg; C.err.classList.add('on');
  card.classList.remove('shake'); void card.offsetWidth; card.classList.add('shake');
}
function countdown(sec) {
  clearInterval(tick);
  let left = Math.max(0, sec | 0);
  const paint = () => { C.resend.disabled = left > 0; C.resend.textContent = left > 0 ? `Resend code in ${left} s` : 'Resend code'; };
  paint();
  tick = setInterval(() => { left -= 1; paint(); if (left <= 0) clearInterval(tick); }, 1000);
}
function showCode(v) {
  C.to.textContent = v.email || 'your Gmail';
  C.cin.value = v.email || '';
  countdown(v.resendIn || 0);
  if (v.sent === false && v.error) codeFail(v.error);
  const step = $('#su-step');
  const show = () => { step.hidden = true; C.box.hidden = false; C.input.focus({ preventScroll: true }); try { sessionStorage.removeItem('eimc.justSignedUp'); } catch { /* fine */ } };
  if (REDUCED || step.hidden) show(); else { step.style.transition = 'opacity .25s'; step.style.opacity = '0'; setTimeout(show, 250); }
}
C.input.addEventListener('input', () => {
  C.input.value = C.input.value.replace(/\D/g, '').slice(0, 6);
  C.err.classList.remove('on');
  if (C.input.value.length === 6) C.form.requestSubmit();
});
C.form.addEventListener('submit', async e => {
  e.preventDefault();
  if (C.go.disabled) return;
  if (!/^\d{6}$/.test(C.input.value)) return codeFail('Enter the 6-digit code from the email.');
  C.go.disabled = true; C.go.classList.add('busy');
  try {
    const r = await api.verifyEmailCode(C.input.value);
    C.box.hidden = true;
    done({ clientId: who.clientId, trialEnds: r.trialEnds }, who.first);
  } catch (ex) {
    C.input.value = '';
    if (ex.code === 'expired' && /session/i.test(ex.message)) location.replace('login.html?next=signup.html%3Fverify%3D1');
    codeFail(ex.message);
  } finally { C.go.disabled = false; C.go.classList.remove('busy'); }
});
C.resend.addEventListener('click', async () => {
  C.resend.disabled = true;
  try { const r = await api.sendEmailCode(); countdown(r.resendIn); C.err.classList.remove('on'); C.input.focus(); }
  catch (ex) { codeFail(ex.message); countdown(ex.data?.resendIn || 0); }
});
C.change.addEventListener('click', () => { C.cform.hidden = !C.cform.hidden; if (!C.cform.hidden) C.cin.focus(); });
C.cform.addEventListener('submit', async e => {
  e.preventDefault();
  const email = C.cin.value.trim().toLowerCase();
  const bad = gmailProblem(email);
  if (bad) return codeFail(bad);
  $('#su-change-go').disabled = true;
  try {
    const r = await api.changeSignupEmail(email);
    C.to.textContent = r.email || email; C.cform.hidden = true; C.err.classList.remove('on');
    countdown(r.resendIn); C.input.value = ''; C.input.focus();
  } catch (ex) { codeFail(ex.message); if (ex.data?.resendIn) countdown(ex.data.resendIn); }
  finally { $('#su-change-go').disabled = false; }
});

/* signed in but the email is not confirmed yet: open on the code step */
if (new URLSearchParams(location.search).has('verify') && signedIn()) {
  $('#su-step').hidden = true;
  api.account().then(A => {
    if (!A.emailCheck?.needed) return location.replace('account.html');
    who = { first: (A.profile.name || '').split(' ')[0] || 'trader', clientId: A.profile.clientId };
    showCode({ email: A.emailCheck.email, resendIn: A.emailCheck.resendIn });
  }).catch(() => { $('#su-step').hidden = false; });
}

function done(r, name) {
  $('#su-first').textContent = name.split(' ')[0];
  $('#su-id').textContent = r.clientId;
  if (!r.trialEnds) $('#su-until').closest('p').textContent = 'Your account is ready and your email is confirmed.';
  else $('#su-until').textContent = new Date(r.trialEnds).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  const step = $('#su-step'), ok = $('#su-done');
  const show = () => { step.hidden = true; ok.hidden = false; ok.focus({ preventScroll: true }); try { sessionStorage.removeItem('eimc.justSignedUp'); } catch { /* fine */ } };
  if (REDUCED) show(); else { step.style.transition = 'opacity .25s'; step.style.opacity = '0'; setTimeout(show, 250); }
  // the browser version too, when it is open for this customer
  api.account().then(a => {
    if (!a?.webTerminal) return;
    $('#su-ways').innerHTML = ways(a.webTerminal, { block: true, gold: false });
    $('#su-ways-note').textContent = waysNote(a.subscription.seats);
    $('#su-ways-note').hidden = false;
  }).catch(() => {});
  $('#su-copy').addEventListener('click', async e => {
    try { await navigator.clipboard.writeText(r.clientId); e.currentTarget.textContent = 'Copied'; } catch { /* select it instead */ }
  });
}

if (!$('#su-step').hidden) F.name.focus({ preventScroll: true });

/* the brand panel video, as on the login page */
(function bg() {
  const v = $('#lg-vid');
  if (!v) return;
  if (REDUCED || getComputedStyle(v).display === 'none') { v.removeAttribute('autoplay'); v.pause(); return; }
  const play = () => { const p = v.play(); if (p && p.catch) p.catch(() => {}); };
  document.addEventListener('visibilitychange', () => (document.hidden ? v.pause() : play()));
  play();
})();
