// The door: the secret sessions are signed with, how PINs are kept, how many
// wrong ones are let through, and what every answer tells the browser.
//
// Every failure here is a quiet one. A fixed secret, a PIN kept the fast way,
// or a door that never tires of wrong guesses would all look fine in ordinary
// use — everything would work, for somebody who should not be let in too.

import crypto from 'node:crypto';
import { rmSync, mkdtempSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'laundry-security-'));
process.env.FORCE_FILE_STORE = '1';
process.env.DATA_DIR = dir;
delete process.env.SESSION_SECRET; // on purpose: the site has to look after itself
delete process.env.RESEND_API_KEY;

const { handleRequest, handler } = await import('../netlify/functions/api.js');
const store = await import('../netlify/functions/lib/store.js');
const T = await import('../netlify/functions/lib/throttle.js');
const A = await import('../netlify/functions/lib/auth.js');
const SSO = await import('../netlify/functions/lib/sso.js');

let pass = 0, fail = 0; const out = [];
const ok = (n, c, x = '') => { if (c) { pass++; out.push(`  ✅ ${n}`); } else { fail++; out.push(`  ❌ ${n} ${x}`); } };
const section = (t) => out.push(`\n▶ ${t}`);

const from = (address) => ({ 'x-nf-client-connection-ip': address });
const api = (method, p, opts = {}) =>
  handleRequest({ method, path: p, query: opts.query || {}, body: opts.body || {}, headers: opts.headers || {} });
const H = (token) => ({ authorization: `Bearer ${token}` });
const signIn = (pin, address = '10.0.0.1') => api('POST', '/api/auth/pin', { body: { pin }, headers: from(address) });
const forget = () => T.clearAll();

/** A token signed the way this site signs them, with any secret. */
function tokenSignedWith(secret, payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 3600e3 })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

try {
  // ------------------------------------------------------------------
  section('The secret sessions are signed with');
  let r = await api('POST', '/api/setup', { body: { hostelName: 'Test Lodge', adminName: 'Test Owner', adminPin: '482193' } });
  ok('setup succeeds', r.status === 200, JSON.stringify(r.body));

  r = await signIn('482193');
  ok('admin signs in with no SESSION_SECRET set', r.status === 200 && !!r.body.token, JSON.stringify(r.body));
  const adminT = r.body.token;
  const admin = r.body.user;

  const kept = path.join(dir, '__session_secret.json');
  ok('the site made a secret of its own and kept it', existsSync(kept) && /^[0-9a-f]{64}$/.test(JSON.parse(readFileSync(kept, 'utf8')).value));
  const firstSecret = JSON.parse(readFileSync(kept, 'utf8')).value;
  r = await api('GET', '/api/health');
  ok('health says the secret is the stored one', r.body.sessionSecret === 'stored', JSON.stringify(r.body));
  ok('health never shows the secret itself', !JSON.stringify(r.body).includes(JSON.parse(readFileSync(kept, 'utf8')).value));

  r = await api('GET', '/api/me', { headers: H(adminT) });
  ok('its own token is accepted', r.status === 200 && r.body.user.id === admin.id);

  // The secret that used to be in the code, for anybody to read.
  const forged = tokenSignedWith('dev-insecure-secret-change-me', { id: admin.id, name: admin.name, role: 'admin' });
  r = await api('GET', '/api/me', { headers: H(forged) });
  ok('a token signed with the old built-in secret is refused', r.status === 401, `got ${r.status}`);
  r = await api('GET', '/api/backup', { headers: H(forged) });
  ok('and cannot fetch the backup', r.status === 401, `got ${r.status}`);

  r = await api('GET', '/api/backup', { headers: H(adminT) });
  ok('the backup does not carry the secret or the wrong-PIN counts',
    r.status === 200 && !JSON.stringify(r.body).includes('__session_secret') && !JSON.stringify(r.body).includes(JSON.parse(readFileSync(kept, 'utf8')).value));

  // Another copy of the site started in the same moment and its secret is the one that was kept.
  const others = 'f'.repeat(64);
  await store.writeJSON('__session_secret', { value: others, createdAt: new Date().toISOString() });
  const fromTheOther = tokenSignedWith(others, { id: admin.id, name: admin.name, role: 'admin' });
  await A.prepareSecret(Date.now() + 1000);
  ok('for half a minute this copy trusts the secret it holds', A.verifyToken(adminT)?.id === admin.id);
  await A.prepareSecret(Date.now() + A.SECRET_RECHECK_MS + 1000);
  ok('then it takes the kept one, and accepts what the other copy signed', A.verifyToken(fromTheOther)?.id === admin.id && A.verifyToken(adminT) === null);
  ok('and never makes a new one over a secret that is there', JSON.parse(readFileSync(kept, 'utf8')).value === others);
  // Put back, for the rest of these tests.
  await store.writeJSON('__session_secret', { value: firstSecret, createdAt: new Date().toISOString() });
  await A.prepareSecret(Date.now() + 3 * A.SECRET_RECHECK_MS);
  ok('with the first secret back, the first session is good again', A.verifyToken(adminT)?.id === admin.id);

  process.env.SESSION_SECRET = 'set-by-the-owner';
  ok('SESSION_SECRET, once set, is the one used', A.secretSource() === 'env' && A.verifyToken(adminT) === null && A.verifyToken(A.signToken({ id: 'x' }))?.id === 'x');
  delete process.env.SESSION_SECRET;
  ok('without it the stored one is used again', A.secretSource() === 'stored' && A.verifyToken(adminT)?.id === admin.id);

  // ------------------------------------------------------------------
  section('How PINs are kept');
  let cashiers = await store.getCollection('cashiers');
  ok('a new PIN is kept with scrypt', cashiers[0].hash.startsWith('s1$') && !JSON.stringify(cashiers).includes('482193'));

  // Somebody from before: four digits, one round of SHA-256.
  const salt = 'aa'.repeat(16);
  const oldHash = crypto.createHash('sha256').update(`${salt}:4821`).digest('hex');
  cashiers.push({ id: 'csh_old', name: 'Kofi Test', role: 'cashier', permissions: {}, active: true, salt, hash: oldHash, createdAt: new Date().toISOString() });
  await store.saveCollection('cashiers', cashiers);

  r = await signIn('4821');
  ok('a PIN kept the old way still opens the door', r.status === 200 && r.body.user.id === 'csh_old', JSON.stringify(r.body));
  ok('and the app is told it is a short one', r.body.weakPin === true);
  cashiers = await store.getCollection('cashiers');
  const moved = cashiers.find((c) => c.id === 'csh_old');
  ok('it is kept the new way from then on', moved.hash.startsWith('s1$') && moved.hash !== oldHash && moved.salt !== salt);
  r = await signIn('4821');
  ok('and still opens the door afterwards', r.status === 200 && r.body.user.id === 'csh_old');
  r = await signIn('482193');
  ok('a six-digit PIN is not called short', r.status === 200 && r.body.weakPin === undefined);

  // ------------------------------------------------------------------
  section('New PINs are six digits or more');
  r = await api('POST', '/api/cashiers', { headers: H(adminT), body: { name: 'Ama Test', pin: '1357', role: 'cashier' } });
  ok('four digits is refused for a new cashier', r.status === 400 && /6–8 digits/.test(r.body.error), JSON.stringify(r.body));
  r = await api('POST', '/api/cashiers', { headers: H(adminT), body: { name: 'Ama Test', pin: '135790', role: 'cashier' } });
  ok('six digits is accepted', r.status === 201 && !!r.body.id, `got ${r.status}`);
  const amaId = r.body.id;
  r = await api('PATCH', `/api/cashiers/${amaId}`, { headers: H(adminT), body: { pin: '2468' } });
  ok('four digits is refused when changing a PIN', r.status === 400, JSON.stringify(r.body));
  r = await api('PATCH', `/api/cashiers/${amaId}`, { headers: H(adminT), body: { pin: '246802468' } });
  ok('nine digits is refused', r.status === 400);
  r = await api('PATCH', `/api/cashiers/${amaId}`, { headers: H(adminT), body: { pin: '24680246' } });
  ok('eight digits is accepted', r.status === 200, JSON.stringify(r.body));
  r = await api('PATCH', '/api/cashiers/csh_old', { headers: H(adminT), body: { name: 'Kofi Test' } });
  ok('somebody with an old short PIN can still be edited without changing it', r.status === 200, JSON.stringify(r.body));

  // ------------------------------------------------------------------
  section('Wrong PINs are counted');
  await forget();
  const statuses = [];
  for (let i = 0; i < T.MAX_PER_ADDRESS; i++) statuses.push((await signIn('000000', '10.0.0.9')).status);
  ok(`the first ${T.MAX_PER_ADDRESS} wrong PINs are each just wrong`, statuses.every((s) => s === 401), statuses.join(','));

  r = await signIn('482193', '10.0.0.9');
  ok('after that, even the right PIN is not tried', r.status === 429 && r.body.token === undefined, JSON.stringify(r.body));
  ok('and the answer says how long to wait', /Try again in \d+ minutes?\./.test(r.body.error) && r.body.retryAfter > 0 && r.body.retryAfter <= 600, JSON.stringify(r.body));

  r = await signIn('482193', '10.0.0.10');
  ok('somebody at another address is not held up', r.status === 200);

  const later = Date.now() + T.WINDOW_MS + 1000;
  ok('ten minutes on, the address may try again', (await T.mayTry('10.0.0.9', later)).allowed === true);

  await forget();
  for (let i = 0; i < T.MAX_PER_ADDRESS - 1; i++) await signIn('000000', '10.0.0.11');
  r = await signIn('482193', '10.0.0.11');
  ok('a right PIN before the limit signs in', r.status === 200);
  for (let i = 0; i < T.MAX_PER_ADDRESS - 1; i++) statuses.push((await signIn('000000', '10.0.0.11')).status);
  r = await signIn('482193', '10.0.0.11');
  ok('and starts that address again from nothing', r.status === 200, `got ${r.status}`);

  // Guessing from many addresses at once.
  await forget();
  const now = Date.now();
  for (let i = 0; i < T.MAX_FOR_EVERYBODY; i++) await T.countWrong(`10.1.${i >> 8}.${i & 255}`, now);
  r = await signIn('482193', '10.2.0.1');
  ok('wrong PINs from many addresses close the PIN pad for everybody', r.status === 429, `got ${r.status}`);
  ok('for ten minutes and no longer', (await T.mayTry('10.2.0.1', now + T.WINDOW_MS + 1000)).allowed === true);
  r = await api('GET', '/api/me', { headers: H(adminT) });
  ok('somebody already signed in carries on working', r.status === 200);

  // The hub's hand-off does not use a PIN, so it is the way in while the pad is closed.
  const page = await SSO.handleSsoArrival('a'.repeat(43), {
    env: { INSIGHT_SSO_URL: 'https://insight.example.com/api/sso/redeem', INSIGHT_SSO_SECRET: 'shared-with-the-hub' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ email: 'owner@example.com' }) }),
    list: async () => [{ id: admin.id, name: admin.name, email: 'owner@example.com', role: 'admin', permissions: {}, active: true }],
  });
  const handed = /setItem\("laundry_token", "([^"]+)"\)/.exec(page.body)?.[1];
  ok('signing in from the group hub still works', page.statusCode === 200 && A.verifyToken(handed)?.id === admin.id, page.body.slice(0, 200));
  await forget();

  // A hundred guesses in the same instant must not each find the count at nothing.
  const burst = await Promise.all(Array.from({ length: 100 }, (_, i) => signIn(String(100000 + i), '10.3.0.1')));
  const tried = burst.filter((x) => x.status === 401).length;
  ok('of a hundred guesses sent at once, no more than the limit are tried', tried <= T.MAX_PER_ADDRESS && burst.every((x) => x.status === 401 || x.status === 429), `${tried} were tried`);
  r = await signIn('482193', '10.3.0.1');
  ok('and the address is then shut', r.status === 429);
  await forget();
  const wide = await Promise.all(Array.from({ length: 200 }, (_, i) => signIn(String(200000 + i), `10.4.${i >> 8}.${i & 255}`)));
  const widely = wide.filter((x) => x.status === 401).length;
  ok('nor more than the limit for everybody, from two hundred addresses at once', widely <= T.MAX_FOR_EVERYBODY, `${widely} were tried`);
  await forget();
  for (let i = 0; i < 3; i++) await T.countWrong('10.5.0.1', Date.now() - T.WINDOW_MS - 5000);
  r = await signIn('000000', '10.5.0.2');
  ok('marks that have run out are tidied away', (await store.listMarks('pin-tries/')).length === 1, String((await store.listMarks('pin-tries/')).length));
  await forget();

  ok('the address is read from Netlify first', T.addressOf({ 'x-nf-client-connection-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' }) === '1.2.3.4');
  ok('then from the forwarded chain', T.addressOf({ 'x-forwarded-for': '5.6.7.8, 10.0.0.1' }) === '5.6.7.8');
  ok('and is "unknown" rather than nothing', T.addressOf({}) === 'unknown' && T.addressOf(undefined) === 'unknown');

  // ------------------------------------------------------------------
  section('What every answer tells the browser');
  const event = (method, p, body, address = '10.0.0.20') => ({ httpMethod: method, path: p, headers: from(address), queryStringParameters: {}, body: body ? JSON.stringify(body) : null });
  let res = await handler(event('GET', '/api/health'));
  ok('never to guess the kind of file', res.headers['X-Content-Type-Options'] === 'nosniff');
  ok('never to show it inside another site', res.headers['X-Frame-Options'] === 'DENY');
  ok('to come back over https only', /max-age=31536000/.test(res.headers['Strict-Transport-Security']));
  ok('not to keep a copy of an answer', res.headers['Cache-Control'] === 'no-store');

  for (let i = 0; i < T.MAX_PER_ADDRESS; i++) await handler(event('POST', '/api/auth/pin', { pin: '000000' }, '10.0.0.21'));
  res = await handler(event('POST', '/api/auth/pin', { pin: '482193' }, '10.0.0.21'));
  ok('a closed PIN pad answers 429 with Retry-After', res.statusCode === 429 && Number(res.headers['Retry-After']) > 0, JSON.stringify(res.headers));
  await forget();

  const mark = /script-src 'nonce-([^']+)'/.exec(page.headers['Content-Security-Policy'])?.[1];
  ok('the hand-off page lets only its own script run', !!mark && page.body.includes(`<script nonce="${mark}">`) && /default-src 'none'/.test(page.headers['Content-Security-Policy']));
  ok('and cannot be shown inside another site', page.headers['X-Frame-Options'] === 'DENY' && /frame-ancestors 'none'/.test(page.headers['Content-Security-Policy']));
  const refused = await SSO.handleSsoArrival('', {});
  const mark2 = /style-src 'nonce-([^']+)'/.exec(refused.headers['Content-Security-Policy'])?.[1];
  ok('a refused hand-off carries the same, with a mark of its own', refused.statusCode === 400 && !!mark2 && mark2 !== mark && refused.body.includes(`<style nonce="${mark2}">`));

  const toml = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
  for (const name of ['Strict-Transport-Security', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Permissions-Policy', 'Content-Security-Policy']) {
    ok(`the pages are sent ${name}`, new RegExp(`^\\s*${name} = "`, 'm').test(toml));
  }
  const csp = /Content-Security-Policy = "([^"]+)"/.exec(toml)?.[1] || '';
  ok('scripts come from this site and nowhere else', /script-src 'self' 'unsafe-inline';/.test(csp) && !/script-src[^;]*https?:/.test(csp));
  const html = ['app.html', 'index.html', 'order.html', 'track.html'].map((f) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8')).join('\n');
  ok('and no page asks for a script from another site', !/<script[^>]+src="https?:/.test(html));
} catch (err) {
  fail++;
  out.push(`\n💥 UNCAUGHT: ${err.stack || err}`);
}

console.log(out.join('\n'));
console.log(`\n${'─'.repeat(40)}`);
console.log(`${pass} passed, ${fail} failed`);
rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
