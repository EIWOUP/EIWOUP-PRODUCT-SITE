// End-to-end test of the terminal licence API (/api/app/*), the way EIMC Terminal will use it.
//
//   DATABASE_URL=postgres://postgres:PASSWORD@localhost:5432/eimc_app_test node tools/test-app-api.mjs
//
// SAFETY: it refuses any database that is not on localhost or whose name does not contain
// "test", because it edits subscriptions, devices and settings. Create one with
//   C:\EIMC\DB\setup-database.ps1 -Database eimc_app_test
// It signs with a throwaway Ed25519 key generated here, never the production key.
// Optional: TOKEN_OUT=<file> writes a fresh token + public key for the Python cross-check.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.DATABASE_URL || '';
const m = DB.match(/@(localhost|127\.0\.0\.1)(:\d+)?\/([A-Za-z0-9_]+)/);
if (!m || !/test/.test(m[3])) {
  console.error('Refusing to run: DATABASE_URL must be a LOCAL database whose name contains "test".');
  process.exit(2);
}

/* ---------------------------------------------------------------- throwaway key + server */
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64url');
const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
const KID = 'test';
const WEB_KEY = crypto.randomBytes(32).toString('hex');     // shared with the web terminal's server
const PORT = 3000 + Math.floor(Math.random() * 900) + 50;
const BASE = `http://localhost:${PORT}`;

const server = spawn(process.execPath, [path.join(root, 'tools', 'dev-server.mjs')], {
  env: { ...process.env, EIMC_DATABASE_URL: process.env.TEST_APP_DATABASE_URL || DB, PORT: String(PORT), EIMC_SIGNING_KEY: seed, EIMC_SIGNING_KEY_ID: KID, EIMC_WEB_SERVER_KEY: WEB_KEY },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });
const db = new pg.Pool({ connectionString: DB, max: 2 });

/* ---------------------------------------------------------------- helpers */
let passed = 0;
function ok(cond, what) {
  if (!cond) throw new Error(`FAIL: ${what}`);
  passed++; console.log(`ok  ${what}`);
}
async function call(route, payload, method = 'POST', headers = {}) {
  const r = await fetch(BASE + route, {
    method, headers: { 'content-type': 'application/json', 'user-agent': 'EIMC Terminal test', 'x-forwarded-for': IP, ...headers },
    body: method === 'POST' ? JSON.stringify(payload || {}) : undefined,
  });
  let json = null; try { json = await r.json(); } catch { /* not json */ }
  return { status: r.status, json, headers: r.headers };
}
function verify(token, device) {
  const [enc, sig] = token.split('.');
  const good = crypto.verify(null, Buffer.from(enc, 'ascii'), publicKey, Buffer.from(sig, 'base64url'));
  const claims = JSON.parse(Buffer.from(enc, 'base64url').toString('utf8'));
  return { good, claims, deviceOk: device ? claims.dev === device : true };
}
const sql = (t, p) => db.query(t, p);
const devA = crypto.randomBytes(16).toString('hex');      // 32 hex, like licensing/fingerprint.py
const devB = crypto.randomBytes(16).toString('hex');
const VER = '1.25.218.93';
const IP = `10.9.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;   // fresh per run: sign-ups are limited per IP

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/api/app/status'); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('dev server did not start:\n' + serverLog);
}

/* ---------------------------------------------------------------- the test */
async function main() {
  await waitForServer();
  // other suites (the admin's) may have run on this test database: back to the seeded state
  await sql(`UPDATE app_releases SET is_latest = false`);
  await sql(`UPDATE app_releases SET is_latest = true WHERE version = $1 AND channel = 'stable'`, [VER]);
  await sql(`UPDATE app_policy SET min_supported_version = '0.0.0.0'`);
  await sql(`UPDATE service_status SET is_down = false`);

  // status: public, cached, reports the seeded release
  let r = await call('/api/app/status', null, 'GET');
  ok(r.status === 200 && r.json.version.latest === VER, 'status lists the latest release');
  ok(/s-maxage=30/.test(r.headers.get('cache-control') || ''), 'status is edge-cacheable');
  ok(r.json.service.down === false && Array.isArray(r.json.notices), 'status has service + notices');

  // a real customer, made by the site's own sign-up (1-day Pro trial, 1 device)
  const tag = crypto.randomBytes(4).toString('hex');
  const email = `apptest.${tag}@gmail.com`, password = 'Test1234pass';
  const phone = '9' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
  r = await call('/api/signup', { name: 'App Test', email, phone, password, agree: true });
  ok(r.status === 201, `sign-up through /api/signup (${r.status} ${r.json?.error || ''})`);
  const uid = r.json.userId;
  const cid = r.json.clientId;
  ok(/^EIMC[1-9]\d{7}$/.test(cid), `sign-up gives an EIMC + 8 digit client ID (${cid})`);
  const signupTrial = (await sql(`SELECT trial_end - started_at AS len FROM subscriptions WHERE user_id = $1 AND is_current`, [uid])).rows[0];
  if (signupTrial) ok(signupTrial.len.days === 1 && !signupTrial.len.hours, 'the sign-up trial lasts 1 day');
  r = await call('/api/login', { id: cid.toLowerCase(), password });
  ok(r.status === 200, `website sign-in with the client ID in lower case (${r.status} ${r.json?.error || ''})`);
  const sid = (r.headers.get('set-cookie') || '').split(';')[0];

  // the installer: only for a signed-in customer with a verified Gmail (api/_download.js + middleware.js)
  const get = (p, cookie) => fetch(BASE + p, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const file = fs.readdirSync(path.join(root, 'download')).find(f => f.endsWith('.exe'));
  const oldUrl = (await sql(`SELECT download_url FROM app_releases WHERE is_latest`)).rows[0]?.download_url;
  await sql(`UPDATE app_releases SET download_url = $1 WHERE is_latest`, [`https://eimc.vercel.app/download/${file}`]);
  try {
    let d = await get('/api/account?download');
    ok(d.status === 302 && d.headers.get('location') === '/login.html?next=download.html%3Fget%3D1', 'download signed out -> sign in, then back to download');
    d = await get(`/download/${file}`);
    ok(d.status === 302 && new URL(d.headers.get('location')).pathname === '/api/account', 'the installer address alone -> the sign-in check');
    d = await get(`/download/${file}?t=9999999999.${uid}.${'A'.repeat(43)}`);
    ok(d.status === 302 && /\/download\.html\?dl=expired$/.test(d.headers.get('location')), 'a forged ticket is refused (no loop)');
    await sql(`UPDATE users SET email_verified = false WHERE id = $1`, [uid]);
    d = await get('/api/account?download', sid);
    ok(d.status === 302 && d.headers.get('location') === '/signup.html?verify=1', 'unverified email -> enter the code first');
    await sql(`UPDATE users SET email_verified = true WHERE id = $1`, [uid]);
    d = await get('/api/account?download', sid);
    const to = d.headers.get('location') || '';
    ok(d.status === 302 && to.startsWith(`/download/${file}?t=`), 'verified and signed in -> the installer with a ticket');
    d = await get(to);
    ok(d.status === 200, `the ticket opens the installer (${d.status})`);
    await d.body?.cancel();
    const [exp, who, sg] = to.split('?t=')[1].split('.');
    d = await get(`/download/other.exe?t=${exp}.${who}.${sg}`);
    ok(d.status === 302 && /dl=expired/.test(d.headers.get('location')), 'a ticket opens only its own file');
    d = await get(`/download/${file}?t=${exp}.${Number(who) + 1}.${sg}`);
    ok(d.status === 302 && /dl=expired/.test(d.headers.get('location')), 'a ticket is bound to its customer');
    // /api/logout is served by the login function (vercel.json rewrite)
    d = await fetch(BASE + '/api/logout', { method: 'POST', headers: { cookie: sid, 'content-type': 'application/json' }, body: '{}' });
    ok(d.status === 200 && (await d.json()).ok === true, 'POST /api/logout signs the browser out');
    d = await get('/api/account?download', sid);
    ok(d.status === 302 && d.headers.get('location').startsWith('/login.html'), '...and that session can no longer download');
  } finally {
    await sql(`UPDATE app_releases SET download_url = $1 WHERE is_latest`, [oldUrl]);
  }

  // sign-in failures
  r = await call('/api/app/login', { id: email, password: 'wrong-pass1', device_id: devA, app_version: VER });
  ok(r.status === 401 && r.json.code === 'AUTH', 'wrong password = AUTH');
  r = await call('/api/app/login', { id: email, password, device_id: 'not-a-pc', app_version: VER });
  ok(r.status === 400 && r.json.code === 'BAD_REQUEST', 'bad device id = BAD_REQUEST');
  r = await call('/api/app/login', { id: email, password, device_id: devA });
  ok(r.status === 400 && r.json.code === 'BAD_REQUEST', 'missing app version = BAD_REQUEST');

  // sign in on PC A
  r = await call('/api/app/login', { id: `${cid.slice(0, 8)} ${cid.slice(8)}`, password, device_id: devA, device_label: 'PC-A', os: 'Windows 11', app_version: VER });
  ok(r.status === 200, `sign in on PC A with the client ID, spaced (${r.status} ${r.json?.error || ''})`);
  let rtA = r.json.refreshToken;
  let v = verify(r.json.licenceToken, devA);
  ok(v.good, 'licence signature verifies with the public key');
  ok(v.deviceOk && v.claims.sub === uid && v.claims.ver === VER && v.claims.kid === KID && v.claims.v === 1, 'licence claims: sub, dev, ver, kid, v');
  ok(v.claims.plan === 'pro' && v.claims.live === true && v.claims.until > 0, 'trial = pro + live, with access end');
  ok(v.claims.exp <= v.claims.until && v.claims.exp > v.claims.iat, 'licence never outlives the paid period');
  ok(Object.keys(JSON.parse(Buffer.from(r.json.licenceToken.split('.')[0], 'base64url'))).join() ===
     Object.keys(v.claims).sort().join(), 'payload keys are sorted (tokens.py format)');
  ok(r.json.account.userId === uid && r.json.policy.version.latest === VER, 'login returns account + policy');
  const dbHash = (await sql(`SELECT device_hash FROM devices WHERE user_id = $1 AND label = 'PC-A'`, [uid])).rows[0]?.device_hash;
  ok(dbHash === crypto.createHash('sha256').update(devA).digest('hex'), 'DB stores only sha256 of the PC id');
  ok((await sql(`SELECT count(*)::int n FROM app_refresh_tokens WHERE token_hash = $1`, [rtA])).rows[0].n === 0, 'refresh token itself is not stored');

  // second PC over the 1-device limit
  r = await call('/api/app/login', { id: email, password, device_id: devB, app_version: VER });
  ok(r.status === 403 && r.json.code === 'DEVICE_LIMIT', 'second PC refused: DEVICE_LIMIT');

  // refresh rotates; an immediate reuse is a race, a late reuse is theft
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 200 && r.json.refreshToken !== rtA && verify(r.json.licenceToken, devA).good, 'refresh rotates and re-issues');
  ok(r.json.account?.clientId === cid && r.json.account?.userId === uid, 'refresh returns the account (client ID)');
  const rtA2 = r.json.refreshToken;
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 409 && r.json.code === 'STALE_REFRESH', 'just-rotated token reused = STALE_REFRESH');
  await sql(`UPDATE app_refresh_tokens SET last_used_at = now() - interval '10 minutes' WHERE replaced_by IS NOT NULL AND user_id = $1`, [uid]);
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 401 && r.json.code === 'SIGNED_OUT', 'old token reused later = SIGNED_OUT');
  r = await call('/api/app/refresh', { refresh_token: rtA2, device_id: devA, app_version: VER });
  ok(r.status === 401, 'theft revokes the newer token too');
  ok((await sql(`SELECT count(*)::int n FROM licence_events WHERE user_id = $1 AND event = 'token_reuse'`, [uid])).rows[0].n === 1, 'token reuse logged');

  // sign in again on A; a token copied to PC B is useless there
  r = await call('/api/app/login', { id: email, password, device_id: devA, app_version: VER });
  ok(r.status === 200, 'PC A signs in again');
  rtA = r.json.refreshToken;
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devB, app_version: VER });
  ok(r.status === 401 && r.json.code === 'SIGNED_OUT', 'refresh token copied to another PC = SIGNED_OUT');
  r = await call('/api/app/refresh', { refresh_token: 'x'.repeat(43), device_id: devA, app_version: VER });
  ok(r.status === 401, 'made-up refresh token = SIGNED_OUT');

  // version cutoff, with the update info the terminal needs
  await sql(`UPDATE app_policy SET min_supported_version = '9.0.0.0'`);
  await sql(`UPDATE app_releases SET download_url = 'https://example.com/EIMC-Setup.exe' WHERE is_latest`);
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 426 && r.json.code === 'UPDATE_REQUIRED' && r.json.update.minSupported === '9.0.0.0'
     && r.json.update.downloadUrl === 'https://example.com/EIMC-Setup.exe', 'old build = UPDATE_REQUIRED with download link');
  r = await call('/api/app/login', { id: email, password, device_id: devA, app_version: VER });
  ok(r.status === 426, 'old build cannot sign in either');
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: '9.0.0.0' });
  ok(r.status === 200, 'new build passes the cutoff');
  rtA = r.json.refreshToken;
  await sql(`UPDATE app_policy SET min_supported_version = '0.0.0.0'`);

  // maintenance
  await sql(`UPDATE service_status SET is_down = true, reason = 'Maintenance', message = 'Back at 6 PM'`);
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 503 && r.json.code === 'SERVICE_DOWN' && r.json.error === 'Back at 6 PM' && r.json.service.reason === 'Maintenance',
     'service down = SERVICE_DOWN with the message');
  r = await call('/api/app/status', null, 'GET');
  ok(r.json.service.down === true, 'status shows the outage too');
  await sql(`UPDATE service_status SET is_down = false`);

  // notices: everyone vs one plan (start clean: an earlier run on this test database left its own)
  await sql(`DELETE FROM announcements`);
  await sql(`INSERT INTO announcements (title, body, shown_on) VALUES ('All', 'for everyone', 'terminal')`);
  await sql(`INSERT INTO announcements (title, body, shown_on, plan_code) VALUES ('Pro', 'pro only', 'both', 'pro')`);
  await sql(`INSERT INTO announcements (title, body, shown_on) VALUES ('Site', 'site only', 'site')`);
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 200 && r.json.notices.map(n => n.title).sort().join() === 'All,Pro', 'terminal notices: everyone + own plan, not site-only');
  rtA = r.json.refreshToken;
  ok(r.json.subscription?.status === 'trial' && r.json.subscription.pcs.used === 1 && r.json.subscription.pcs.max === 1
     && Array.isArray(r.json.messages), 'refresh carries the subscription card (trial, 1 of 1 PCs) and messages');
  let licA = r.json.licenceToken;
  r = await call('/api/app/status', null, 'GET');
  ok(r.json.notices.map(n => n.title).join() === 'All', 'public status lists only notices for everyone');

  // inbox: the account popover's 5-minute poll, authorised by the licence itself
  const inbox = (token, payload = {}) => fetch(BASE + '/api/app/inbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': IP, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ device_id: devA, app_version: VER, ...payload }),
  }).then(async x => ({ status: x.status, json: await x.json().catch(() => null) }));
  r = await inbox(licA);
  ok(r.status === 200 && r.json.subscription.status === 'trial' && r.json.notices.map(n => n.title).sort().join() === 'All,Pro'
     && r.json.policy.version.latest === VER && r.json.messages.length === 1 && /^Welcome to EIMC/.test(r.json.messages[0].title),
     'inbox with a valid licence: subscription, notices, policy, and the sign-up welcome message');
  // one message sent on in_app + push (two rows, same second) is one message; email rows are not listed
  await sql(`INSERT INTO notifications (user_id, channel, title, body, created_at)
             SELECT $1, ch, 'Hello from EIMC', 'Your setup is ready', now() - interval '2 minutes' FROM unnest(ARRAY['in_app','push']) ch`, [uid]);
  await sql(`INSERT INTO notifications (user_id, channel, title, body) VALUES ($1, 'email', 'Email only', 'x')`, [uid]);
  const other = (await sql(`SELECT id FROM users WHERE id <> $1 ORDER BY id LIMIT 1`, [uid])).rows[0].id;
  const otherNote = (await sql(`INSERT INTO notifications (user_id, channel, title, body, created_at) VALUES ($1, 'in_app', 'Not yours', 'x', now() - interval '5 minutes') RETURNING id`, [other])).rows[0].id;
  r = await inbox(licA);
  const hello = r.json.messages.filter(m => m.title === 'Hello from EIMC');
  ok(r.json.messages.length === 2 && hello.length === 1 && hello[0].read === false && /^note-\d+$/.test(hello[0].id)
     && r.json.messages[0].created >= r.json.messages[1].created, 'in_app + push copies of one message show once, unread, newest first; email is not listed');
  r = await inbox(licA, { read_up_to: r.json.messages[0].created });
  ok(r.json.messages.every(m => m.read), 'read_up_to marks the shown messages read');
  ok((await sql(`SELECT bool_and(is_read) b FROM notifications WHERE user_id = $1 AND channel IN ('in_app','push')`, [uid])).rows[0].b === true,
     'both copies are read on the website account page too');
  ok((await sql(`SELECT is_read FROM notifications WHERE id = $1`, [otherNote])).rows[0].is_read === false, "another customer's messages are not touched");
  await sql(`DELETE FROM notifications WHERE id = $1`, [otherNote]);
  // what the customer reads on the status badge
  const subAs = async (set, want, what) => {
    await sql(`UPDATE subscriptions SET ${set} WHERE user_id = $1 AND is_current`, [uid]);
    const x = await inbox(licA);
    ok(x.json.subscription.status === want, `${what} = ${want}`);
  };
  await subAs(`status = 'active', current_period_start = now() - interval '1 day', current_period_end = now() + interval '29 days'`, 'active', 'paid and renewing');
  await subAs(`cancel_at_period_end = true`, 'ending', 'cancelled with paid days left');
  await subAs(`cancel_at_period_end = false, status = 'past_due'`, 'payment_due', 'renewal payment failed');
  await subAs(`status = 'trialing'`, 'trial', 'trial');
  // planned maintenance: sent while it is ahead or running, gone once over
  await sql(`UPDATE service_status SET planned_start = now() + interval '1 day', planned_end = now() + interval '1 day 2 hours', planned_message = 'Server upgrade'`);
  r = await inbox(licA);
  ok(r.json.policy.service.planned?.message === 'Server upgrade' && r.json.policy.service.down === false, 'planned maintenance reaches the terminal (service not down)');
  await sql(`UPDATE service_status SET planned_start = now() - interval '3 hours', planned_end = now() - interval '1 hour'`);
  r = await inbox(licA);
  ok(r.json.policy.service.planned === null, 'finished maintenance is no longer sent');
  await sql(`UPDATE service_status SET planned_start = NULL, planned_end = NULL, planned_message = NULL`);
  // refusals: no licence, another PC, edited, expired, signed with another key
  const mintWith = (key, claims) => {
    const payload = { ...v.claims, ...claims };
    const enc = Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(payload).sort().map(k => [k, payload[k]])))).toString('base64url');
    return `${enc}.${crypto.sign(null, Buffer.from(enc, 'ascii'), key).toString('base64url')}`;
  };
  v = verify(licA, devA);
  r = await inbox(null);
  ok(r.status === 401 && r.json.code === 'SIGNED_OUT', 'inbox without a licence = SIGNED_OUT');
  r = await inbox(licA, { device_id: devB });
  ok(r.status === 401 && r.json.code === 'SIGNED_OUT', "inbox with another PC's licence = SIGNED_OUT");
  const [encA, sigA] = licA.split('.');
  r = await inbox(Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(encA, 'base64url')), plan: 'elite' })).toString('base64url') + '.' + sigA);
  ok(r.status === 401, 'inbox with an edited licence = SIGNED_OUT');
  r = await inbox(mintWith(privateKey, { exp: Math.floor(Date.now() / 1000) - 60 }));
  ok(r.status === 401, 'inbox with an expired licence = SIGNED_OUT');
  ok((await inbox(mintWith(privateKey, {}))).status === 200, '(control: the same claims re-signed with the right key pass)');
  r = await inbox(mintWith(crypto.generateKeyPairSync('ed25519').privateKey, {}));
  ok(r.status === 401, 'inbox with a licence signed by another key = SIGNED_OUT');

  // trial over -> still signed in, but Free (demo data), not locked out
  await sql(`UPDATE subscriptions SET trial_end = now() - interval '1 minute', current_period_end = now() - interval '1 minute' WHERE user_id = $1 AND is_current`, [uid]);
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  v = r.status === 200 ? verify(r.json.licenceToken, devA) : {};
  ok(r.status === 200 && v.claims.plan === 'free' && v.claims.live === false && v.claims.until === null
     && r.json.licence.status === 'expired', 'expired trial = Free licence, no live data');
  rtA = r.json.refreshToken;

  // sign-out frees the slot, so PC B can sign in
  r = await call('/api/app/logout', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 200 && r.json.ok, 'sign out');
  r = await call('/api/app/refresh', { refresh_token: rtA, device_id: devA, app_version: VER });
  ok(r.status === 401, 'signed-out PC cannot refresh');
  r = await inbox(licA);
  ok(r.status === 401 && r.json.code === 'SIGNED_OUT', 'a signed-out PC gets SIGNED_OUT from inbox, even with an unexpired licence');
  r = await call('/api/app/logout', { refresh_token: 'y'.repeat(43), device_id: devA });
  ok(r.status === 200 && r.json.ok, 'sign out with an unknown token still answers ok');
  r = await call('/api/app/login', { id: email, password, device_id: devB, device_label: 'PC-B', app_version: VER });
  ok(r.status === 200, 'PC B takes the freed slot');
  const tokenB = r.json.licenceToken, rtB = r.json.refreshToken;

  // admin blocks PC B; then suspends the account
  await sql(`UPDATE devices SET blocked = true WHERE user_id = $1 AND label = 'PC-B'`, [uid]);
  r = await call('/api/app/refresh', { refresh_token: rtB, device_id: devB, app_version: VER });
  ok(r.status === 403 && r.json.code === 'DEVICE_BLOCKED', 'blocked PC = DEVICE_BLOCKED');
  await sql(`UPDATE users SET status = 'suspended' WHERE id = $1`, [uid]);
  r = await call('/api/app/login', { id: email, password, device_id: devA, app_version: VER });
  ok(r.status === 403 && r.json.code === 'BANNED', 'suspended account = BANNED');

  // the web terminal's server signs customers in from one address and names each customer's own
  const net = () => `10.${20 + Math.floor(Math.random() * 200)}.${1 + Math.floor(Math.random() * 250)}`;
  const N = net(), visitor = `${N}.7`, neighbour = `${N}.8`, serverIp = `${N}.1`;
  const viaWeb = (ip, id, pw, key = WEB_KEY) => call('/api/app/login', { id, password: pw, device_id: devA, app_version: VER }, 'POST',
    { 'x-forwarded-for': serverIp, 'x-eimc-web-key': key, 'x-eimc-client-ip': ip });
  for (let i = 0; i < 20; i++) {
    r = await viaWeb(visitor, `web-nobody-${N}-${i}`, 'wrong-pass1');
    if (r.status !== 401) break;
  }
  ok(r.status === 401, 'web terminal: 20 wrong passwords are counted');
  r = await viaWeb(visitor, `web-nobody-${N}-x`, 'wrong-pass1');
  ok(r.status === 429 && r.json.code === 'LOCKED', 'web terminal: then that visitor is LOCKED');
  r = await viaWeb(neighbour, `web-nobody-${N}-y`, 'wrong-pass1');
  ok(r.status === 401, 'web terminal: another visitor is not');
  const seen = async ip => (await sql(`SELECT count(*)::int n FROM login_history WHERE ip_address = $1::inet`, [ip])).rows[0].n;
  ok(await seen(visitor) === 20 && await seen(serverIp) === 0, "web terminal: the history shows the visitor's address, not the server's");
  r = await viaWeb(`${N}.99`, `web-nobody-${N}-z`, 'wrong-pass1', WEB_KEY.slice(1) + '0');
  ok(r.status === 401 && await seen(`${N}.99`) === 0 && await seen(serverIp) === 1, 'a named address without the right key is ignored');

  const events = (await sql(`SELECT event, count(*)::int n FROM licence_events WHERE user_id = $1 GROUP BY event`, [uid])).rows;
  const by = Object.fromEntries(events.map(e => [e.event, e.n]));
  ok(by.activate >= 3 && by.refresh >= 3 && by.denied >= 4 && by.signout === 1, `licence events logged (${JSON.stringify(by)})`);

  // tampering: change one claim, keep the signature
  const [enc, sig] = tokenB.split('.');
  const forged = JSON.parse(Buffer.from(enc, 'base64url'));
  forged.plan = 'elite'; forged.exp += 365 * 86400;
  const tampered = Buffer.from(JSON.stringify(forged)).toString('base64url') + '.' + sig;
  ok(!verify(tampered).good, 'edited licence fails the signature check');

  if (process.env.TOKEN_OUT) {
    fs.writeFileSync(process.env.TOKEN_OUT, JSON.stringify({ token: tokenB, tampered, kid: KID, publicKey: pubRaw, device: devB, otherDevice: devA }));
    console.log(`wrote ${process.env.TOKEN_OUT} for the Python cross-check`);
  }
}

main()
  .then(() => { console.log(`\nALL ${passed} APP API TESTS PASSED`); process.exitCode = 0; })
  .catch(e => { console.error('\n' + (e.stack || e)); if (serverLog.trim()) console.error('\n--- server log ---\n' + serverLog); process.exitCode = 1; })
  .finally(async () => { server.kill(); await db.end(); });
