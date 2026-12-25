// Who is given the web terminal's button (DB 21_web_terminal.sql, api/account.js -> webTerminal).
//
//   DATABASE_URL=postgres://postgres:PASSWORD@localhost:5432/eimc_web_test node tools/test-web-button.mjs
//
// SAFETY: refuses any database that is not on localhost or whose name does not contain "test".
// Starts its own dev server, with no mail server (nothing is emailed).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.DATABASE_URL || '';
const m = DB.match(/@(localhost|127\.0\.0\.1)(:\d+)?\/([A-Za-z0-9_]+)/);
if (!m || !/test/.test(m[3])) { console.error('Refusing to run: DATABASE_URL must be a LOCAL database whose name contains "test".'); process.exit(2); }

const PORT = 5000 + Math.floor(Math.random() * 800), BASE = `http://localhost:${PORT}`;
const server = spawn(process.execPath, [path.join(root, 'tools', 'dev-server.mjs')], {
  env: { ...process.env, EIMC_DATABASE_URL: DB, PORT: String(PORT), EMAIL_CODE_SECRET: crypto.randomBytes(24).toString('hex'), SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', RESEND_API_KEY: '', VERCEL: '' },
  stdio: 'ignore',
});
const db = new pg.Pool({ connectionString: DB, max: 2, options: '-c search_path=eimc,public' });
const sql = async (t, p) => (await db.query(t, p)).rows;
let passed = 0, n = 0;
const ok = (c, what) => { if (!c) throw new Error(`FAIL: ${what}`); passed++; console.log(`ok  ${what}`); };
const call = async (url, body, cookie) => {
  const r = await fetch(BASE + url, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.91.${1 + (Date.now() % 250)}.${++n}`, ...(cookie ? { cookie } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
};
const mode = v => sql(`UPDATE app_policy SET web_terminal = $1`, [v]);
const URL_ = 'https://eimc-terminal.vercel.app/';

async function main() {
  for (let i = 0; i < 80; i++) { try { await fetch(BASE + '/index.html'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  await sql(`UPDATE app_policy SET email_verify_required = false`);
  const people = {};
  for (const who of ['trial', 'paid', 'free', 'ended', 'cancelled', 'tester']) {
    const r = await call('/api/signup', { name: `Web ${who}`, email: `web.${who}.${Date.now()}@gmail.com`, phone: `9${String(Date.now()).slice(-7)}${10 + ++n}`.slice(0, 10), password: 'secret123', agree: true });
    if (r.status >= 300) throw new Error(`sign-up of ${who}: ${r.status} ${JSON.stringify(r.json)}`);
    people[who] = { cookie: r.headers.get('set-cookie').split(';')[0], id: r.json.userId };
  }
  const set = (who, s) => sql(`UPDATE subscriptions SET ${s} WHERE user_id = $1 AND is_current`, [people[who].id]);
  await set('paid', `status = 'active', billing_cycle = 'monthly', trial_end = NULL, current_period_start = now(), current_period_end = now() + interval '30 days'`);
  await set('cancelled', `status = 'active', billing_cycle = 'monthly', trial_end = NULL, current_period_end = now() + interval '9 days', cancel_at_period_end = true, auto_renew = false`);
  await set('ended', `trial_end = now() - interval '2 days', current_period_end = now() - interval '2 days'`);
  await sql(`DELETE FROM subscriptions WHERE user_id = $1`, [people.free.id]);
  await sql(`INSERT INTO web_testers (user_id) VALUES ($1), ($2)`, [people.tester.id, people.ended.id]);
  const sees = async who => { const r = await call('/api/account', null, people[who].cookie); if (r.status !== 200) throw new Error(`account of ${who}: ${r.status}`); return r.json.webTerminal; };

  ok((await call('/api/account')).status === 401, 'a visitor gets no account data at all');
  await mode('off');
  for (const who in people) ok(await sees(who) === null, `off: ${who} sees no button`);
  await mode('testers');
  for (const who in people) ok(await sees(who) === (who === 'tester' ? URL_ : null), `testers: ${who} ${who === 'tester' ? 'sees it' : 'does not'}`);
  await mode('everyone');
  for (const who in people) { const want = ['trial', 'paid', 'cancelled', 'tester'].includes(who); ok(await sees(who) === (want ? URL_ : null), `everyone: ${who} ${want ? 'sees it' : 'does not'}`); }

  // a site that is newer than its database: no button, and the account still opens
  await sql(`ALTER FUNCTION eimc.web_terminal_open(bigint) RENAME TO web_terminal_open_x`);
  try { ok(await sees('paid') === null, 'without the database change the account opens and shows no button'); }
  finally { await sql(`ALTER FUNCTION eimc.web_terminal_open_x(bigint) RENAME TO web_terminal_open`); }
  // the download page asks this without a sign-in
  const pub = async () => (await call('/api/app/status?for=site')).json.web;
  await mode('off'); ok(await pub() === false, 'public status: off');
  await mode('testers'); ok(await pub() === false, 'public status: testers is not public');
  await mode('everyone'); ok(await pub() === true, 'public status: everyone');
  ok(!('web' in (await call('/api/app/status')).json), 'the Windows app gets the same answer as before');
  await mode('off');
  console.log(`\n${passed} checks passed`);
}
let code = 0;
try { await main(); } catch (e) { console.error(e.message); code = 1; }
server.kill(); await db.end(); process.exit(code);
