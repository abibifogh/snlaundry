// What the laundry tells HIVE is waiting on the front desk.
//
// HIVE will not let a receptionist close a shift while the laundry still needs
// them, so two things here matter more than the rest: that only HIVE can ask,
// and that what holds a shift open is only ever something the receptionist can
// do there and then.

import { rmSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'laundry-desk-'));
process.env.FORCE_FILE_STORE = '1';
process.env.DATA_DIR = dir;
process.env.SESSION_SECRET = 'desk-secret';
process.env.DESK_LINK_KEY = 'shared-with-hive';
delete process.env.RESEND_API_KEY;

const { handleRequest } = await import('../netlify/functions/api.js');
const { DESK_PATH, deskNeeds, signDesk, verifyDesk } = await import('../netlify/functions/lib/desk-link.js');

let pass = 0, fail = 0; const out = [];
const ok = (n, c, x = '') => { if (c) { pass++; out.push(`  ✅ ${n}`); } else { fail++; out.push(`  ❌ ${n} ${x}`); } };
const section = (t) => out.push(`\n▶ ${t}`);
const api = (method, p, opts = {}) => handleRequest({ method, path: p, query: {}, body: opts.body || {}, headers: opts.headers || {} });
const H = (t) => ({ authorization: `Bearer ${t}` });
const ask = (headers) => api('POST', DESK_PATH, { headers });
const SECRET = 'shared-with-hive';

try {
  section('Only HIVE can ask');
  {
    ok('a signed request is answered', (await ask(signDesk(SECRET))).status === 200);
    ok('no signature is refused', (await ask({})).status === 401);
    ok('another secret is refused', (await ask(signDesk('somebody else'))).status === 401);
    ok('a request six minutes old is refused', (await ask(signDesk(SECRET, DESK_PATH, '{}', Date.now() - 6 * 60000))).status === 401);
    ok('a signature for another address is refused', (await ask(signDesk(SECRET, '/api/link/other'))).status === 401);
    ok('and a made-up signature does not match', !verifyDesk(SECRET, { at: String(Date.now()), sig: 'f'.repeat(64) }));
    const was = process.env.DESK_LINK_KEY;
    delete process.env.DESK_LINK_KEY;
    ok('not linked yet: said plainly', (await ask(signDesk(SECRET))).status === 503);
    process.env.DESK_LINK_KEY = was;
  }

  section('What is waiting on the desk');
  await api('POST', '/api/setup', { body: { hostelName: 'somewhere nice', adminName: 'Ama', adminPin: '123412' } });
  const token = (await api('POST', '/api/auth/pin', { body: { pin: '123412' } })).body.token;
  {
    ok('nothing to begin with', (await ask(signDesk(SECRET))).body.items.length === 0);
    const made = (await api('POST', '/api/orders', { body: { guestName: 'Jon Gray', guestEmail: 'jon@guest.test', items: 12 } })).body;
    const [item] = (await ask(signDesk(SECRET))).body.items;
    ok('a new order waits to be accepted, and holds the shift', item.what === 'New order waiting to be accepted' && item.blocks === true, JSON.stringify(item));
    ok('it carries the number, the name and no more', item.ref === String(made.number) && item.who === 'Jon Gray' && !('price' in item) && !JSON.stringify(item).includes('guest.test'));

    await api('POST', `/api/orders/public/${made.publicId}/messages`, { body: { text: 'Can I get it back by 4pm?' } });
    const now = (await ask(signDesk(SECRET))).body.items;
    ok('a guest message nobody has answered holds it too', now.some((x) => x.what === 'Guest message not answered' && x.blocks), JSON.stringify(now));
    ok('the message itself is not sent', !JSON.stringify(now).includes('4pm'));
  }

  section('What holds a shift open, and what does not');
  {
    const at = Date.parse('2026-11-29T12:00:00Z');
    const iso = (hoursAgo) => new Date(at - hoursAgo * 3600000).toISOString();
    const orders = [
      { id: 'a', number: 1047, guestName: 'Lena', room: 'Sankofa', status: 'ready', readyAt: iso(14), paymentStatus: 'unpaid', items: 4, createdAt: iso(40) },
      { id: 'b', number: 1050, guestName: 'Kwame', status: 'accepted', acceptedAt: iso(1), paymentStatus: 'unpaid', items: 6, createdAt: iso(2) },
      { id: 'c', number: 1051, guestName: 'Esi', status: 'cleaning', paymentStatus: 'paid', items: 3, createdAt: iso(3) },
      { id: 'd', number: 1052, guestName: 'Jon', status: 'new', items: 1, createdAt: iso(0.4) },
      { id: 'e', number: 1040, guestName: 'Old', status: 'collected', items: 2, createdAt: iso(90), messages: [{ sender: 'guest', readByStaff: false, at: iso(80) }] },
      { id: 'f', number: 1053, guestName: 'Yaa', status: 'ready', readyAt: iso(2), paymentStatus: 'paid', items: 2, createdAt: iso(20) },
    ];
    const plain = deskNeeds(orders, { readyStuckHours: 12 }, at);
    ok('new first, then the rest', plain.map((x) => x.ref).join() === '1052,1047', plain.map((x) => x.ref).join());
    ok('one item reads as one item', plain[0].detail.endsWith('1 item'));
    ok('uncollected is shown and holds nothing up', plain[1].what === 'Ready, not collected' && plain[1].blocks === false && plain[1].detail.includes('not paid yet'));
    ok('ready two hours ago is nobody’s problem yet', !plain.some((x) => x.ref === '1053'));
    ok('an order being washed needs nothing from the desk', !plain.some((x) => x.ref === '1051'));
    ok('a collected order is over, whatever was left unread on it', !plain.some((x) => x.ref === '1040'));

    const prepay = deskNeeds(orders, { readyStuckHours: 12, requirePrepay: true }, at);
    const pay = prepay.find((x) => x.ref === '1050');
    ok('with payment up front, an accepted unpaid order waits on the desk', pay?.what === 'Take payment before it goes into the wash' && pay.blocks === true);
    ok('without it, the same order waits on nobody', !plain.some((x) => x.ref === '1050'));
  }

  section('Accepting the order clears it');
  {
    const list = (await api('GET', '/api/orders', { headers: H(token) })).body;
    const order = (Array.isArray(list) ? list : list.orders).find((o) => o.guestName === 'Jon Gray');
    await api('POST', `/api/orders/${order.id}/reply`, { headers: H(token), body: { text: 'Yes, ready by 4pm.' } });
    const after = (await ask(signDesk(SECRET))).body.items;
    ok('answered: only the new order is left', after.length === 1 && after[0].what === 'New order waiting to be accepted', JSON.stringify(after));
  }
} catch (err) {
  fail++;
  out.push(`\n💥 UNCAUGHT: ${err.stack || err}`);
}

console.log(out.join('\n'));
console.log(`\n${'─'.repeat(40)}`);
console.log(`${pass} passed, ${fail} failed`);
rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
