// Tests for the second iteration: payment-at-placement, take-payment, paid-before-pickup,
// reverse moves, shift open/close reconciliation, and shift/staff reporting.

import { rmSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'laundry-feat-'));
process.env.FORCE_FILE_STORE = '1';
process.env.DATA_DIR = dir;
process.env.SESSION_SECRET = 'feat-secret';
delete process.env.RESEND_API_KEY;

const { handleRequest } = await import('../netlify/functions/api.js');
const { sentLog, clearSentLog, inviteEmail, orderEmail, followUpEmail, readyTooLongEmail } = await import('../netlify/functions/lib/email.js');
const { effectiveBaseUrl, inQuietHours, findFollowUpOrders, findReadyTooLong, revenueReport, reportToCsv, shiftOf } = await import('../netlify/functions/lib/logic.js');
const { runStuckCheck } = await import('../netlify/functions/stuck-check.js');
const featStore = await import('../netlify/functions/lib/store.js');

let pass = 0, fail = 0; const out = [];
const ok = (n, c, x = '') => { if (c) { pass++; out.push(`  ✅ ${n}`); } else { fail++; out.push(`  ❌ ${n} ${x}`); } };
const section = (t) => out.push(`\n▶ ${t}`);
const api = (method, p, opts = {}) => handleRequest({ method, path: p, query: opts.query || {}, body: opts.body || {}, headers: opts.headers || {} });
const H = (t) => ({ authorization: `Bearer ${t}` });
const CUR_SHIFT = ((h) => (h >= 6 && h < 14) ? 'AM' : (h >= 14 && h < 22) ? 'PM' : 'Night')(new Date().getHours());

try {
  await api('POST', '/api/setup', { body: { hostelName: 'somewhere nice', adminName: 'Ama', adminPin: '123412' } });
  const auth = await api('POST', '/api/auth/pin', { body: { pin: '123412' } });
  const adminT = auth.body.token;
  await api('PUT', '/api/settings', { headers: H(adminT), body: { currency: { code: 'GHS', symbol: '₵' }, pricePerLoad: 10, piecesPerLoad: 25 } });

  section('Payment chosen at order placement');
  let r = await api('POST', '/api/orders', { body: { guestName: 'Kojo B', guestEmail: 'kojo@example.com', items: 10, paymentTiming: 'now', paymentMethod: 'card' } });
  const A = r.body.id;
  r = await api('GET', `/api/orders/public/${r.body.publicId}`);
  ok('guest order stores pay-now + card', r.body.paymentTiming === 'now' && r.body.paymentMethod === 'card' && r.body.paymentStatus === 'unpaid', JSON.stringify(r.body));

  let r2 = await api('POST', '/api/orders', { body: { guestName: 'Efua P', guestEmail: 'efua@example.com', items: 30 } });
  const B = r2.body.id;
  const Bpub = r2.body.publicId;
  r2 = await api('GET', `/api/orders/public/${r2.body.publicId}`);
  ok('default timing is pay-at-pickup', r2.body.paymentTiming === 'pickup' && r2.body.paymentMethod === null);

  section('Shift: open (laundry handover, must acknowledge)');
  r = await api('POST', '/api/shifts/open', { headers: H(adminT), body: { type: 'AM' } });
  ok('open blocked without acknowledgement', r.status === 400, `got ${r.status}`);
  r = await api('POST', '/api/shifts/open', { headers: H(adminT), body: { type: 'AM', acknowledged: true } });
  ok('shift opens and auto-selects the due shift', r.status === 201 && r.body.type === CUR_SHIFT && r.body.status === 'open', `type ${r.body.type} vs due ${CUR_SHIFT}`);
  ok('no cash fields on shift', r.body.openingFloat === undefined);
  ok('records opening acknowledgement', r.body.openingAcknowledged === true);
  r = await api('POST', '/api/shifts/open', { headers: H(adminT), body: { type: 'AM', acknowledged: true } });
  ok('cannot open a second shift', r.status === 409);
  r = await api('GET', '/api/shifts/current', { headers: H(adminT) });
  ok('current shift reports open + in-progress list', r.body.open === true && Array.isArray(r.body.inProgress));
  ok('in-progress items carry payment status', r.body.inProgress.every(o => 'paymentStatus' in o));

  section('Accept + paid-before-pickup rule');
  await api('POST', `/api/orders/${A}/accept`, { headers: H(adminT), body: { room: '5' } }); // not collecting yet
  await api('POST', `/api/orders/${A}/advance`, { headers: H(adminT), body: {} }); // cleaning
  await api('POST', `/api/orders/${A}/advance`, { headers: H(adminT), body: {} }); // ready
  r = await api('POST', `/api/orders/${A}/advance`, { headers: H(adminT), body: {} }); // try completed
  ok('cannot mark picked up while unpaid', r.status === 409, `got ${r.status}`);

  section('Take payment (cash) → attribution + shift cash');
  r = await api('POST', `/api/orders/${A}/pay`, { headers: H(adminT), body: { method: 'cash' } });
  ok('payment recorded', r.status === 200 && r.body.paymentStatus === 'paid' && r.body.paymentMethod === 'cash');
  ok('payment attributed to staff', r.body.paidBy && r.body.paidBy.name === 'Ama');
  ok('payment linked to open shift', !!r.body.paidShiftId);
  r = await api('POST', `/api/orders/${A}/advance`, { headers: H(adminT), body: {} }); // now completed
  ok('now can mark picked up', r.status === 200 && r.body.status === 'completed');
  ok('completedBy recorded', r.body.completedBy && r.body.completedBy.name === 'Ama');

  section('Reverse status move');
  r = await api('POST', `/api/orders/${B}/accept`, { headers: H(adminT), body: { room: '8' } });
  await api('POST', `/api/orders/${B}/advance`, { headers: H(adminT), body: {} }); // cleaning
  r = await api('POST', `/api/orders/${B}/revert`, { headers: H(adminT), body: {} });
  ok('admin reverts cleaning → accepted', r.status === 200 && r.body.status === 'accepted', JSON.stringify(r.body.error || r.body.status));

  // cashier without reverseStatus cannot revert
  r = await api('POST', '/api/cashiers', { headers: H(adminT), body: { name: 'Yaw', pin: '432143', role: 'cashier', permissions: { advanceStatus: true, reverseStatus: false } } });
  const yawId = r.body.id;
  const yawAuth = await api('POST', '/api/auth/pin', { body: { pin: '432143' } });
  r = await api('POST', `/api/orders/${B}/revert`, { headers: H(yawAuth.body.token), body: {} });
  ok('cashier without reverseStatus blocked', r.status === 403, `got ${r.status}`);

  section('Push subscriptions');
  r = await api('GET', '/api/push/key');
  ok('push key endpoint responds (null when unset)', r.status === 200 && ('key' in r.body));
  r = await api('POST', '/api/push/subscribe', { body: { subscription: { endpoint: 'https://push/1', keys: { p256dh: 'a', auth: 'b' } } } });
  ok('subscribe requires sign-in', r.status === 401);
  r = await api('POST', '/api/push/subscribe', { headers: H(adminT), body: { subscription: { endpoint: 'https://push/1', keys: { p256dh: 'a', auth: 'b' } } } });
  ok('signed-in staff can subscribe', r.status === 200 && r.body.ok);
  r = await api('POST', '/api/push/subscribe', { headers: H(adminT), body: { subscription: { endpoint: 'https://push/1', keys: {} } } });
  ok('duplicate subscription is de-duped', r.status === 200 && r.body.existing === true);

  section('Unread guest messages (drives the message ping)');
  await api('POST', `/api/orders/public/${Bpub}/messages`, { body: { text: 'Is it ready yet?' } });
  r = await api('GET', '/api/orders', { headers: H(adminT) });
  let bOrder = r.body.find(o => o.id === B);
  ok('order exposes unread guest message', bOrder.messages.some(m => m.sender === 'guest' && !m.readByStaff));
  await api('POST', `/api/orders/${B}/read`, { headers: H(adminT) });
  r = await api('GET', '/api/orders', { headers: H(adminT) });
  bOrder = r.body.find(o => o.id === B);
  ok('marking read clears the unread flag', bOrder.messages.every(m => m.readByStaff));

  section('Shift close (confirm laundry in progress, no cash)');
  r = await api('POST', '/api/shifts/close', { headers: H(adminT), body: { acknowledged: false } });
  ok('close blocked without acknowledgement', r.status === 400, `got ${r.status}`);
  // Order B is in progress (accepted) at this point; confirm it.
  r = await api('POST', '/api/shifts/close', { headers: H(adminT), body: { acknowledged: true, confirmedOrderIds: [B], note: 'all present' } });
  ok('shift closes with acknowledgement', r.status === 200 && r.body.status === 'closed' && r.body.acknowledged === true, JSON.stringify(r.body.error || ''));
  ok('records confirmed laundry items', r.body.confirmedOrderIds.includes(B));
  ok('records in-progress count at close', typeof r.body.closingInProgress === 'number');
  ok('no cash fields recorded', r.body.closingCash === undefined && r.body.variance === undefined);

  section('Report: shift + staff breakdowns');
  r = await api('GET', '/api/report', { headers: H(adminT) });
  ok('report has byShift buckets', r.body.byShift && ['AM', 'PM', 'Night'].every(k => k in r.body.byShift));
  ok('report has byStaff', Array.isArray(r.body.byStaff) && r.body.byStaff.length >= 1, JSON.stringify(r.body.byStaff));
  const ama = r.body.byStaff.find(s => s.name === 'Ama');
  ok('staff activity counts accepted', ama && ama.accepted === 2, JSON.stringify(ama));
  ok('staff activity counts payment + collected', ama && ama.payments === 1 && ama.collected === 10, JSON.stringify(ama));
  ok('orders carry shift label', r.body.orders.every(o => ['AM', 'PM', 'Night'].includes(o.shift)));
  const csv = await api('GET', '/api/report/csv', { headers: H(adminT) });
  ok('CSV includes By shift + By staff', /By shift/.test(csv.body) && /By staff/.test(csv.body) && /Accepted by/.test(csv.body));

  section('Reports key: the revenue report for Insight, and nothing else');
  const KEY = 'insight-reads-the-laundry';
  delete process.env.REPORTS_API_KEY;
  r = await api('GET', '/api/report', { headers: H(KEY) });
  ok('with no key set, a key opens nothing', r.status === 401, `got ${r.status}`);
  process.env.REPORTS_API_KEY = KEY;
  r = await api('GET', '/api/report', { headers: H(KEY) });
  ok('the key opens the revenue report', r.status === 200 && r.body.totals && Array.isArray(r.body.orders), `got ${r.status}`);
  r = await api('GET', '/api/report', { headers: H('not-the-key') });
  ok('a wrong key is refused', r.status === 401, `got ${r.status}`);
  r = await api('GET', '/api/report/csv', { headers: H(KEY) });
  ok('the key does not export the CSV', r.status === 401, `got ${r.status}`);
  for (const [m, p] of [['GET', '/api/orders'], ['GET', '/api/settings'], ['GET', '/api/cashiers'], ['PUT', '/api/settings']]) {
    r = await api(m, p, { headers: H(KEY), body: { hostelName: 'taken over' } });
    ok(`the key does not open ${m} ${p}`, r.status === 401, `got ${r.status}`);
  }
  r = await api('GET', '/api/report', { headers: H(adminT) });
  ok('a PIN session still opens the report', r.status === 200);
  delete process.env.REPORTS_API_KEY;

  section('Report filtered to a single shift');
  const nowH = new Date().getHours();
  const curShift = (nowH >= 6 && nowH < 14) ? 'AM' : (nowH >= 14 && nowH < 22) ? 'PM' : 'Night';
  const otherShift = curShift === 'AM' ? 'PM' : 'AM';
  r = await api('GET', '/api/report', { headers: H(adminT), query: { shift: curShift } });
  ok('report filtered to the current shift returns its orders', r.body.range.shift === curShift && r.body.totals.orders > 0, JSON.stringify(r.body.range));
  r = await api('GET', '/api/report', { headers: H(adminT), query: { shift: otherShift } });
  ok('report filtered to a different shift returns none', r.body.range.shift === otherShift && r.body.totals.orders === 0);
  const csvShift = await api('GET', '/api/report/csv', { headers: H(adminT), query: { shift: curShift } });
  ok('CSV notes the selected shift', new RegExp('Shift,' + curShift).test(csvShift.body));

  section('Shift history endpoint');
  r = await api('GET', '/api/shifts', { headers: H(adminT) });
  ok('shift history lists the closed shift', r.status === 200 && r.body.length === 1 && r.body[0].acknowledged === true);

  section('Handover auto-closes the prior open shift');
  await api('POST', '/api/shifts/open', { headers: H(adminT), body: { acknowledged: true } });
  r = await api('POST', '/api/shifts/open', { headers: H(adminT), body: { acknowledged: true, handover: true } });
  ok('handover opens the new (due) shift', r.status === 201 && r.body.type === CUR_SHIFT);
  r = await api('GET', '/api/shifts', { headers: H(adminT) });
  ok('only one shift open after handover', r.body.filter(s => s.status === 'open').length === 1);

  section('Staff invitation email');
  r = await api('POST', `/api/cashiers/${yawId}/invite`, { headers: H(adminT), body: { email: 'yaw@example.com', pin: '000000' } });
  ok('invite rejected when the PIN is wrong', r.status === 400, `got ${r.status}`);
  clearSentLog();
  r = await api('POST', `/api/cashiers/${yawId}/invite`, { headers: H(adminT), body: { email: 'yaw@example.com', pin: '432143' } });
  ok('invite sent with the correct PIN', r.status === 200 && r.body.sentTo === 'yaw@example.com', JSON.stringify(r.body));
  ok('invitation email dispatched', sentLog().some((e) => e.to === 'yaw@example.com' && /invited/i.test(e.subject)));
  r = await api('GET', '/api/cashiers', { headers: H(adminT) });
  ok('cashier email stored from invite', (r.body.find((x) => x.id === yawId) || {}).email === 'yaw@example.com');
  r = await api('POST', `/api/cashiers/${yawId}/invite`, { headers: H(yawAuth.body.token), body: { email: 'x@x.com', pin: '432143' } });
  ok('non-manager cannot send invites', r.status === 403);
  const inv = inviteEmail({ name: 'Yaw Mensah', role: 'admin', permissions: {}, pin: '432143' }, { hostelName: 'somewhere nice', accentColor: '#0f766e', baseUrl: 'https://x.netlify.app' }, { inviterName: 'Ama' });
  ok('invite email includes the PIN', /4321/.test(inv.html));
  ok('invite email states admin full access + app link', /Administrator/.test(inv.html) && /full access/i.test(inv.html) && /https:\/\/x\.netlify\.app\/app/.test(inv.html));
  ok('invite email has no do-not-reply footer', !/do not reply/i.test(inv.html));
  // The app button/link should appear even if the admin never set a Base URL.
  process.env.URL = 'https://fallback.netlify.app';
  ok('email URL falls back to the Netlify site URL', effectiveBaseUrl({ baseUrl: '' }) === 'https://fallback.netlify.app');
  ok('an explicit Base URL wins (trailing slash trimmed)', effectiveBaseUrl({ baseUrl: 'https://custom.example/' }) === 'https://custom.example');
  const invFb = inviteEmail({ name: 'Kofi', role: 'cashier', permissions: { acceptOrders: true }, pin: '246824' }, { hostelName: 'X', baseUrl: 'https://fallback.netlify.app' }, {});
  ok('invite email shows the Open-app button + link', /Open the laundry app/.test(invFb.html) && /https:\/\/fallback\.netlify\.app\/app/.test(invFb.html));
  delete process.env.URL;

  section('Multiple stuck-order alert recipients');
  r = await api('PUT', '/api/settings', { headers: H(adminT), body: { alertRecipients: 'a@x.com, b@x.com; c@x.com\nnot-an-email, a@x.com' } });
  ok('recipients parsed, de-duped, validated', Array.isArray(r.body.alertRecipients) && r.body.alertRecipients.length === 3 && r.body.alertRecipients.includes('a@x.com'), JSON.stringify(r.body.alertRecipients));

  section('Email formatting');
  const { orderEmail } = await import('../netlify/functions/lib/email.js');
  const em = orderEmail('accepted',
    { number: 5, guestName: 'Test User', items: 3, loads: 1, price: 10, paymentStatus: 'unpaid', pickupAt: new Date().toISOString(), publicId: 'p' },
    { hostelName: 'somewhere nice', currency: { symbol: '₵' } });
  ok('email footer line removed', !/do not reply directly/i.test(em.html));
  ok('status badge is on its own row, separate from the sentence', /Accepted<\/span><\/p>\s*<p[^>]*>Your laundry order/.test(em.html), 'badge not separated');

  section('Price change requires a reason');
  r = await api('PATCH', `/api/orders/${B}`, { headers: H(adminT), body: { price: 99 } });
  ok('price change without a reason is blocked', r.status === 400, `got ${r.status}`);
  r = await api('PATCH', `/api/orders/${B}`, { headers: H(adminT), body: { price: 99, priceReason: 'added express service' } });
  ok('price change with a reason is accepted', r.status === 200 && r.body.price === 99);
  ok('reason recorded in the order log', r.body.logs.some((l) => /reason: added express service/.test(l.detail)));

  section('Admin can reset the order-number sequence');
  r = await api('GET', '/api/sequence', { headers: H(adminT) });
  ok('reads the next order number', typeof r.body.next === 'number');
  r = await api('POST', '/api/sequence', { headers: H(adminT), body: { next: 5000 } });
  ok('sets the next order number', r.status === 200 && r.body.next === 5000);
  r = await api('POST', '/api/orders', { body: { guestName: 'Seq Test', guestEmail: 'seq@example.com', items: 3 } });
  ok('the next new order uses it', r.body.number === 5000, `got ${r.body.number}`);
  r = await api('POST', '/api/sequence', { headers: H(yawAuth.body.token), body: { next: 10 } });
  ok('non-admin cannot change the sequence', r.status === 403);

  section('Default pickup is 6PM the next day');
  let pu = await api('POST', '/api/orders', { body: { guestName: 'Pick Up', guestEmail: 'pu@example.com', items: 2 } });
  await api('POST', `/api/orders/${pu.body.id}/accept`, { headers: H(adminT), body: { room: 'Duafe' } });
  r = await api('GET', `/api/orders/public/${pu.body.publicId}`);
  const pk = new Date(r.body.pickupAt);
  ok('pickup defaults to 18:00', pk.getHours() === 18 && pk.getMinutes() === 0, r.body.pickupAt);

  section('Completed order gives a friendly advance message');
  r = await api('POST', `/api/orders/${A}/advance`, { headers: H(adminT), body: {} });
  ok('advancing a completed order is not a scary error', r.status === 409 && /already been picked up/i.test(r.body.error), JSON.stringify(r.body));

  section('Shift activity summary');
  r = await api('GET', '/api/shifts/current', { headers: H(adminT) });
  ok('current shift includes an activity summary', r.body.open === true && !!r.body.activity && typeof r.body.activity.received.count === 'number' && typeof r.body.activity.payments.total === 'number', JSON.stringify(r.body.activity || {}));

  section('Reason required when the cashier changes price at accept');
  const pr = await api('POST', '/api/orders', { body: { guestName: 'Prc', guestEmail: 'prc@example.com', items: 5 } });
  r = await api('POST', `/api/orders/${pr.body.id}/accept`, { headers: H(adminT), body: { room: 'Duafe', price: 30 } });
  ok('changing accept price without a reason is blocked', r.status === 400, `got ${r.status}`);
  r = await api('POST', `/api/orders/${pr.body.id}/accept`, { headers: H(adminT), body: { room: 'Duafe', price: 30, priceReason: 'bulky items' } });
  ok('changing accept price with a reason is accepted', r.status === 200 && r.body.price === 30, JSON.stringify(r.body.error || r.body.price));
  ok('accept price change is logged with the reason', r.body.logs.some((l) => /reason: bulky items/.test(l.detail)));

  section('Quiet hours logic');
  ok('2 AM is within 18:00–07:00 quiet window', inQuietHours(new Date(2020, 0, 1, 2, 0, 0), 18, 7) === true);
  ok('noon is not quiet', inQuietHours(new Date(2020, 0, 1, 12, 0, 0), 18, 7) === false);
  ok('equal from/to disables quiet entirely', inQuietHours(new Date(), 0, 0) === false);

  section('Laundry person role');
  r = await api('POST', '/api/cashiers', { headers: H(adminT), body: { name: 'Kwame', pin: '202020', role: 'laundry' } });
  ok('laundry role created', r.status === 201 && r.body.role === 'laundry', JSON.stringify(r.body));
  ok('laundry has advanceStatus but not takePayment/acceptOrders', r.body.permissions.advanceStatus === true && !r.body.permissions.takePayment && !r.body.permissions.acceptOrders);
  const laundryAuth = await api('POST', '/api/auth/pin', { body: { pin: '202020' } });
  const lo = await api('POST', '/api/orders', { body: { guestName: 'L Guest', guestEmail: 'l@example.com', items: 5 } });
  await api('POST', `/api/orders/${lo.body.id}/accept`, { headers: H(adminT), body: { room: 'Duafe', paymentStatus: 'paid', paymentMethod: 'cash' } });
  r = await api('POST', `/api/orders/${lo.body.id}/advance`, { headers: H(laundryAuth.body.token), body: {} });
  ok('laundry advances accepted → cleaning', r.status === 200 && r.body.status === 'cleaning');
  r = await api('POST', `/api/orders/${lo.body.id}/advance`, { headers: H(laundryAuth.body.token), body: {} });
  ok('laundry advances cleaning → ready', r.status === 200 && r.body.status === 'ready');
  r = await api('POST', `/api/orders/${lo.body.id}/advance`, { headers: H(laundryAuth.body.token), body: {} });
  ok('laundry cannot mark picked up', r.status === 403, `got ${r.status}`);
  r = await api('POST', `/api/orders/${lo.body.id}/advance`, { headers: H(adminT), body: {} });
  ok('admin can mark picked up', r.status === 200 && r.body.status === 'completed');

  section('Delay reason snoozes the follow-up');
  await api('PUT', '/api/settings', { headers: H(adminT), body: { quietFrom: 0, quietTo: 0, followUpHours: 0.5, followUpEveryHours: 0.5, pickupLeadHours: 0 } });
  const d1 = await api('POST', '/api/orders', { body: { guestName: 'D Guest', guestEmail: 'd@example.com', items: 4 } });
  await api('POST', `/api/orders/${d1.body.id}/accept`, { headers: H(adminT), body: { room: 'X' } });
  let ords = await featStore.getCollection('orders');
  ords.find((o) => o.id === d1.body.id).acceptedAt = new Date(Date.now() - 3600000).toISOString(); // 1h ago
  await featStore.saveCollection('orders', ords);
  let due = await findFollowUpOrders();
  ok('accepted-too-long order is due', due.some((o) => o.id === d1.body.id));
  r = await api('POST', `/api/orders/${d1.body.id}/delay-reason`, { headers: H(adminT), body: { reason: 'machine broken' } });
  ok('delay reason recorded', r.status === 200 && r.body.delayReason === 'machine broken');
  due = await findFollowUpOrders();
  ok('snoozed order is not due', !due.some((o) => o.id === d1.body.id));

  section('Pickup-approaching triggers, past-pickup does not');
  await api('PUT', '/api/settings', { headers: H(adminT), body: { quietFrom: 0, quietTo: 0, followUpHours: 100, pickupLeadHours: 3 } });
  const p1 = await api('POST', '/api/orders', { body: { guestName: 'P Guest', guestEmail: 'p@example.com', items: 3 } });
  await api('POST', `/api/orders/${p1.body.id}/accept`, { headers: H(adminT), body: { room: 'X', pickupAt: new Date(Date.now() + 2 * 3600000).toISOString() } });
  due = await findFollowUpOrders();
  ok('order 2h before pickup (lead 3h) is due', due.some((o) => o.id === p1.body.id && o._reason === 'pickupSoon'), JSON.stringify(due.map((o) => [o.id, o._reason])));
  ords = await featStore.getCollection('orders');
  ords.find((o) => o.id === p1.body.id).pickupAt = new Date(Date.now() - 3600000).toISOString(); // pickup 1h ago
  await featStore.saveCollection('orders', ords);
  due = await findFollowUpOrders();
  ok('order past pickup time is NOT due (no sound after pickup)', !due.some((o) => o.id === p1.body.id));
  // A READY order approaching pickup should NOT trigger a follow-up (it's already done).
  const p2 = await api('POST', '/api/orders', { body: { guestName: 'P2', guestEmail: 'p2@example.com', items: 2, paymentTiming: 'pickup' } });
  await api('POST', `/api/orders/${p2.body.id}/accept`, { headers: H(adminT), body: { room: 'X', pickupAt: new Date(Date.now() + 2 * 3600000).toISOString() } });
  await api('POST', `/api/orders/${p2.body.id}/advance`, { headers: H(adminT), body: {} }); // cleaning
  await api('POST', `/api/orders/${p2.body.id}/advance`, { headers: H(adminT), body: {} }); // ready
  due = await findFollowUpOrders();
  ok('a READY order approaching pickup is NOT due', !due.some((o) => o.id === p2.body.id));

  section('Admin-defined rooms');
  r = await api('PUT', '/api/settings', { headers: H(adminT), body: { rooms: 'Duafe\nSankofa, Adinkra\nDuafe' } });
  ok('rooms parsed and de-duped', Array.isArray(r.body.rooms) && r.body.rooms.length === 3 && r.body.rooms.includes('Duafe'), JSON.stringify(r.body.rooms));

  section('Colours: chosen in Settings, checked, and restorable');
  r = await api('GET', '/api/settings', { headers: H(adminT) });
  ok('defaults: built-in accent, automatic second colour, built-in stage colours', r.body.accentColor === '#0f766e' && r.body.accent2Color === '' && Object.keys(r.body.stageColors).length === 0, JSON.stringify(r.body).slice(0, 200));
  r = await api('PUT', '/api/settings', { headers: H(adminT), body: { accentColor: '#5d3f15', accent2Color: '#a0522d', hoverColor: '#fff8ed', stageColors: { new: '#777777', ready: '#2e7d32', cleaning: 'orange', bogus: '#123456' } } });
  ok('saves accent, second colour and valid stage colours', r.body.accentColor === '#5d3f15' && r.body.accent2Color === '#a0522d' && r.body.stageColors.new === '#777777' && r.body.stageColors.ready === '#2e7d32', JSON.stringify(r.body.stageColors));
  ok('drops colours that are not #rrggbb, and unknown stages', !('cleaning' in r.body.stageColors) && !('bogus' in r.body.stageColors));
  r = await api('GET', '/api/public-settings');
  ok('guest pages get the colours too', r.body.accent2Color === '#a0522d' && r.body.stageColors.new === '#777777');
  r = await api('PUT', '/api/settings', { headers: H(adminT), body: { accentColor: 'red; background:url(x)' } });
  ok('a bad accent falls back to the default', r.body.accentColor === '#0f766e');
  r = await api('PUT', '/api/settings', { headers: H(adminT), body: { accentColor: '#0f766e', accent2Color: '', hoverColor: '#FFF8ED', stageColors: {} } });
  ok('restore defaults clears the custom colours', r.body.accent2Color === '' && Object.keys(r.body.stageColors).length === 0 && r.body.hoverColor === '#FFF8ED');

  section('Backup export / restore');
  r = await api('GET', '/api/backup', { headers: H(adminT) });
  ok('export returns a full snapshot', r.status === 200 && r.body.app === 'hostel-laundry' && Array.isArray(r.body.cashiers) && Array.isArray(r.body.orders));
  const snap = r.body;
  r = await api('GET', '/api/backup', { headers: H(yawAuth.body.token) });
  ok('non-admin cannot export', r.status === 403);
  r = await api('POST', '/api/backup/restore', { headers: H(adminT), body: { data: { foo: 1 } } });
  ok('rejects a non-backup file', r.status === 400);
  r = await api('POST', '/api/backup/restore', { headers: H(adminT), body: { data: { app: 'hostel-laundry', cashiers: [{ role: 'cashier', active: true }] } } });
  ok('refuses a restore with no admin (anti-lockout)', r.status === 400);
  r = await api('POST', '/api/backup/restore', { headers: H(adminT), body: { data: snap } });
  ok('restores a valid snapshot', r.status === 200 && r.body.ok);

  section('Notification devices + open-shift flag');
  r = await api('POST', '/api/push/subscribe', { headers: H(adminT), body: { subscription: { endpoint: 'https://push/dev1', keys: { p256dh: 'a', auth: 'b' } }, label: 'Reception PC' } });
  ok('device subscribes with a label', r.status === 200 && r.body.ok);
  r = await api('GET', '/api/push/devices', { headers: H(adminT) });
  const dev = r.body.find((d) => d.label === 'Reception PC');
  ok('admin lists devices (default: no shift reminder)', r.status === 200 && dev && dev.role === 'admin' && dev.shiftReminders === false, JSON.stringify(dev || {}));
  r = await api('PATCH', `/api/push/devices/${dev.id}`, { headers: H(adminT), body: { shiftReminders: true } });
  ok('admin flags a device for the open-shift reminder', r.status === 200 && r.body.device.shiftReminders === true);
  r = await api('GET', '/api/push/devices', { headers: H(yawAuth.body.token) });
  ok('non-admin cannot manage devices', r.status === 403);
  r = await api('DELETE', `/api/push/devices/${dev.id}`, { headers: H(adminT) });
  ok('admin removes a device', r.status === 200 && r.body.ok);

  section('Required fields (admin-controlled)');
  // email required by default
  r = await api('POST', '/api/orders', { body: { guestName: 'No Email', items: 3, paymentTiming: 'pickup' } });
  ok('order without email is blocked when required', r.status === 400, `got ${r.status}`);
  await api('PUT', '/api/settings', { headers: H(adminT), body: { requireEmail: false } });
  r = await api('POST', '/api/orders', { body: { guestName: 'No Email', items: 3 } });
  ok('order without email allowed once requirement is off', r.status === 201);
  r = await api('GET', `/api/orders/public/${r.body.publicId}`);
  ok('payment defaults to pay-at-pickup', r.body.paymentTiming === 'pickup');
  await api('PUT', '/api/settings', { headers: H(adminT), body: { requireEmail: true } });
  // room required on accept by default
  const rq = await api('POST', '/api/orders', { body: { guestName: 'Room Req', guestEmail: 'rr@example.com', items: 2, paymentTiming: 'pickup' } });
  r = await api('POST', `/api/orders/${rq.body.id}/accept`, { headers: H(adminT), body: {} });
  ok('accept without a room is blocked when required', r.status === 400, `got ${r.status}`);
  await api('PUT', '/api/settings', { headers: H(adminT), body: { requireRoomOnAccept: false } });
  r = await api('POST', `/api/orders/${rq.body.id}/accept`, { headers: H(adminT), body: {} });
  ok('accept without a room allowed once requirement is off', r.status === 200 && r.body.status === 'accepted');
  await api('PUT', '/api/settings', { headers: H(adminT), body: { requireRoomOnAccept: true } });

  section('Partial payments (permission-gated)');
  r = await api('POST', '/api/cashiers', { headers: H(adminT), body: { name: 'Pesa', pin: '777777', role: 'cashier', permissions: { takePayment: true, partialPayment: false, advanceStatus: true } } });
  ok('cashier created without partial-payment permission', r.status === 201 && r.body.permissions.partialPayment === false);
  const pesaAuth = await api('POST', '/api/auth/pin', { body: { pin: '777777' } });
  const po = await api('POST', '/api/orders', { body: { guestName: 'Pay Guest', guestEmail: 'payg@example.com', items: 10, paymentTiming: 'pickup' } });
  r = await api('POST', `/api/orders/${po.body.id}/accept`, { headers: H(adminT), body: { room: 'X' } });
  ok('order accepted with computed price 10', r.body.price === 10 && r.body.amountPaid === 0, JSON.stringify(r.body.price));
  r = await api('POST', `/api/orders/${po.body.id}/pay`, { headers: H(pesaAuth.body.token), body: { amount: 4, method: 'cash' } });
  ok('cashier without permission cannot pay partial', r.status === 403, `got ${r.status}`);
  r = await api('POST', `/api/orders/${po.body.id}/pay`, { headers: H(adminT), body: { amount: 4, method: 'cash' } });
  ok('admin records a partial payment', r.status === 200 && r.body.paymentStatus === 'partial' && r.body.amountPaid === 4, JSON.stringify(r.body.paymentStatus));
  await api('POST', `/api/orders/${po.body.id}/advance`, { headers: H(adminT), body: {} }); // cleaning
  await api('POST', `/api/orders/${po.body.id}/advance`, { headers: H(adminT), body: {} }); // ready
  r = await api('POST', `/api/orders/${po.body.id}/advance`, { headers: H(adminT), body: {} }); // try picked up
  ok('cannot mark picked up while only partly paid', r.status === 409);
  r = await api('POST', `/api/orders/${po.body.id}/pay`, { headers: H(pesaAuth.body.token), body: { method: 'card' } }); // full remaining — allowed for anyone
  ok('paying the full remaining is allowed without partial permission', r.status === 200 && r.body.paymentStatus === 'paid' && r.body.amountPaid === 10, JSON.stringify(r.body.amountPaid));
  r = await api('POST', `/api/orders/${po.body.id}/advance`, { headers: H(adminT), body: {} });
  ok('can mark picked up once fully paid', r.status === 200 && r.body.status === 'completed');
  r = await api('GET', '/api/report', { headers: H(adminT) });
  ok('report by-method includes the ledger split (cash 4 + card 6)', r.body.byMethod.cash >= 4 && r.body.byMethod.card >= 6, JSON.stringify(r.body.byMethod));

  section('By-shift cash/card breakdown + editable payment date');
  r = await api('GET', '/api/report', { headers: H(adminT) });
  const nowShift = ((h) => (h >= 6 && h < 14) ? 'AM' : (h >= 14 && h < 22) ? 'PM' : 'Night')(new Date().getHours());
  const bkt = r.body.byShift[nowShift];
  ok('by-shift bucket has cash + card fields', typeof bkt.cash === 'number' && typeof bkt.card === 'number');
  ok('by-shift cash + card equals collected', Math.abs((bkt.cash + bkt.card) - bkt.collected) < 0.01, JSON.stringify(bkt));
  // A fixed date, deliberately, and one no window below reaches. This was
  // `Date.now() - 5 days`, which meant the payment landed on a different day
  // every day the suite ran — and on 18 August 2026 it landed exactly on the
  // 13 August window three sections down, adding a stray 6 to a total that
  // expected 70. A test that only passes on most days is worse than no test:
  // it reports a money bug that is not there, on a date nobody can predict.
  //
  // Nothing here needs the date to be relative to today. What is being checked
  // is that an admin may correct a payment date at all.
  const newDate = '2026-05-04T13:45:00.000Z';
  r = await api('PATCH', `/api/orders/${po.body.id}`, { headers: H(adminT), body: { paidAt: newDate } });
  ok('admin can change the payment date', r.status === 200 && r.body.paidAt === newDate, r.body.paidAt);
  {
    // And that it went where it was told, rather than merely being accepted.
    //
    // Asserted on the ledger rather than on a day's total. This order was paid
    // twice — 4 cash, then 6 card — and only the last payment moves, which is
    // right: the cash was genuinely taken when it was taken. A whole-day total
    // would therefore be 6 on most days and 10 on 4 May itself, when the cash
    // leg is also "today". That is the same trap the fixed date above avoids,
    // and an assertion is not exempt from it.
    const stored = (await featStore.getCollection('orders')).find((o) => o.id === po.body.id);
    ok('the corrected date reaches the ledger, not just the order', stored.payments.at(-1).at === newDate, JSON.stringify(stored.payments));
    ok('the earlier payment stays when it was taken', stored.payments[0].at !== newDate, JSON.stringify(stored.payments[0]));

    // And that reporting follows the correction. By method, because the card
    // leg is the one that moved and the cash leg is wherever it was taken.
    const moved = await revenueReport({ from: '2026-05-04', to: '2026-05-04' });
    ok('the moved payment reports on its corrected date', moved.byMethod.card === 6, JSON.stringify(moved.byMethod));
  }

  section('Report attributes payments by who took them and when (bugfix)');
  {
    const keep = await featStore.getCollection('orders');
    const orders = [];   // this section's own, for the reason given below
    const paidIso = '2026-06-15T09:55:00.000Z';
    const acceptedIso = '2026-06-10T20:00:00.000Z'; // a different day and shift
    orders.push({
      id: 'ord_legacy_1039', number: 1039, status: 'completed',
      guestName: 'Legacy Guest', room: '9', items: 20, loads: 2, price: 50,
      createdAt: acceptedIso, acceptedAt: acceptedIso, acceptedBy: { id: 'u_ama', name: 'Ama' },
      amountPaid: 50, paymentStatus: 'paid', paymentMethod: 'cash',
      paidAt: paidIso, paidBy: { id: 'u_jess', name: 'Jessica' },
      payments: [], // paid before the ledger existed — only legacy fields set
    });
    await featStore.saveCollection('orders', orders);

    const rep = await revenueReport({ from: '2026-06-14T00:00:00.000Z', to: '2026-06-16T23:59:59.000Z' });
    const jess = (rep.byStaff || []).find((s) => s.name === 'Jessica');
    ok('payment attributed to whoever took it (Jessica), not the accepter', !!jess && jess.collected === 50 && jess.cash === 50 && jess.card === 0 && jess.payments === 1, JSON.stringify(jess));
    const payShift = shiftOf(paidIso);
    ok('collected lands in the shift the payment was taken', rep.byShift[payShift].collected === 50 && rep.byShift[payShift].cash === 50, JSON.stringify(rep.byShift));
    ok('legacy pre-ledger payment is counted in totals + byMethod', rep.totals.collected === 50 && rep.byMethod.cash === 50, JSON.stringify({ t: rep.totals, m: rep.byMethod }));

    const rep2 = await revenueReport({ from: '2026-06-15T00:00:00.000Z', to: '2026-06-15T23:59:59.000Z' });
    ok('collected counts even when the order was accepted outside the window', rep2.totals.collected === 50, JSON.stringify(rep2.totals));
    ok('revenue excludes an order accepted outside the window', rep2.totals.revenue === 0, JSON.stringify(rep2.totals));

    await featStore.saveCollection('orders', keep);
  }

  section('Collected counts every payment taken in the window');
  {
    const keep = await featStore.getCollection('orders');
    const D1 = '2026-07-10T09:00:00.000Z'; // accepted, well before the window
    const D2 = '2026-07-15T09:55:00.000Z'; // taken inside the window
    const LATE = '2026-07-15T23:59:59.500Z'; // last half-second of the day
    const jess = { id: 'u_jess', name: 'Jessica' };
    const mary = { id: 'u_mary', name: 'Mary' };
    const base = { guestName: 'G', room: '1', items: 10, loads: 1, createdAt: D1, acceptedAt: D1, acceptedBy: jess };
    // Only this section's own orders are in the store while it runs. Every
    // assertion below states an exact total for a fixed window, and that is a
    // claim about these fixtures. Orders created "now" by earlier sections pour
    // into the same window whenever the suite happens to run on one of these
    // dates, and the totals then fail for a reason that has nothing to do with
    // the behaviour under test.
    await featStore.saveCollection('orders', ([
      // legacy 60 (never in the ledger) topped up with 40 through the ledger
      { ...base, id: 'rc1', number: 9001, status: 'completed', price: 100, amountPaid: 100, paymentStatus: 'paid', paymentMethod: 'cash', paidAt: D2, paidBy: mary, payments: [{ id: 'p1', amount: 40, method: 'cash', at: D2, by: mary }] },
      // paid, then the order was cancelled — there is no refund flow, the money stays
      { ...base, id: 'rc2', number: 9002, status: 'cancelled', price: 50, amountPaid: 50, paymentStatus: 'paid', paymentMethod: 'card', paidAt: D2, paidBy: mary, payments: [{ id: 'p2', amount: 50, method: 'card', at: D2, by: mary }] },
      // taken by nobody in particular (imported / pre-login record)
      { ...base, id: 'rc3', number: 9003, status: 'completed', price: 30, amountPaid: 30, paymentStatus: 'paid', paymentMethod: 'cash', paidAt: D2, paidBy: null, payments: [{ id: 'p3', amount: 30, method: 'cash', at: D2, by: null }] },
      // deposit taken while the order is still sitting at "new"
      { ...base, id: 'rc4', number: 9004, status: 'new', price: 0, amountPaid: 20, paymentStatus: 'partial', paymentMethod: 'cash', paidAt: D2, paidBy: mary, payments: [{ id: 'p4', amount: 20, method: 'cash', at: D2, by: mary }] },
      // right on the closing edge of the range
      { ...base, id: 'rc5', number: 9005, status: 'completed', price: 25, amountPaid: 25, paymentStatus: 'paid', paymentMethod: 'cash', paidAt: LATE, paidBy: mary, payments: [{ id: 'p5', amount: 25, method: 'cash', at: LATE, by: mary }] },
    ]));

    const rep = await revenueReport({ from: '2026-07-15T00:00:00.000Z', to: '2026-07-15T23:59:59.999Z' });
    const staff = (n) => (rep.byStaff || []).find((s) => s.name === n) || {};
    ok('un-ledgered part of a topped-up order is still counted', staff('Mary').collected >= 100, JSON.stringify(staff('Mary')));
    ok('payment on a cancelled order still counts', rep.byMethod.card === 50, JSON.stringify(rep.byMethod));
    ok('payment on an order still at "new" counts', rep.totals.collected === 225, JSON.stringify(rep.totals));
    ok('payment at 23:59:59.5 falls inside the day', staff('Mary').payments === 5 && staff('Mary').collected === 195, JSON.stringify(staff('Mary')));
    ok('payment with no recorded taker gets its own row', staff('Unattributed').collected === 30, JSON.stringify(staff('Unattributed')));
    const r2 = (n) => Math.round(n * 100) / 100;
    const staffSum = r2((rep.byStaff || []).reduce((a, s) => a + s.collected, 0));
    const shiftSum = r2(['AM', 'PM', 'Night'].reduce((a, s) => a + rep.byShift[s].collected, 0));
    ok('staff column adds up to Collected', staffSum === rep.totals.collected, `${staffSum} vs ${rep.totals.collected}`);
    ok('shift column adds up to Collected', shiftSum === rep.totals.collected, `${shiftSum} vs ${rep.totals.collected}`);

    const bare = await revenueReport({ from: '2026-07-15', to: '2026-07-15' });
    ok('a bare date range covers the whole day', bare.totals.collected === rep.totals.collected, JSON.stringify(bare.totals));

    const other = await revenueReport({ from: '2026-07-16T00:00:00.000Z', to: '2026-07-16T23:59:59.999Z' });
    ok('none of it leaks into the next day', other.totals.collected === 0, JSON.stringify(other.totals));

    await featStore.saveCollection('orders', keep);
  }

  section('Status-only payments from the earliest builds still count');
  {
    const keep = await featStore.getCollection('orders');
    const jess = { id: 'u_jess', name: 'Jessica' };
    // Exactly what the original applyPayment() left behind: status, method, paidAt,
    // paidBy — no amountPaid, no ledger. Its log line read "Payment received · card".
    await featStore.saveCollection('orders', ([{
      id: 'ord_status_only', number: 1039, status: 'completed', guestName: 'V', room: "Milly's",
      items: 10, loads: 1, price: 70,
      createdAt: '2026-08-13T08:30:00.000Z', acceptedAt: '2026-08-13T08:30:00.000Z', acceptedBy: jess,
      paymentStatus: 'paid', paymentMethod: 'card',
      paidAt: '2026-08-13T09:55:00.000Z', paidBy: jess, paidShiftId: 'sh_1',
    }]));

    const rep = await revenueReport({ from: '2026-08-13T00:00:00.000Z', to: '2026-08-13T23:59:59.999Z' });
    const j = (rep.byStaff || []).find((s) => s.name === 'Jessica') || {};
    ok('a paid order with no amount recorded counts at its price', rep.totals.collected === 70, JSON.stringify(rep.totals));
    ok('it keeps the card/cash method it was taken with', rep.byMethod.card === 70 && rep.byMethod.cash === 0, JSON.stringify(rep.byMethod));
    ok('it is credited to whoever took it', j.payments === 1 && j.collected === 70 && j.card === 70, JSON.stringify(j));
    ok('it lands in the shift it was taken in', rep.byShift[shiftOf('2026-08-13T09:55:00.000Z')].collected === 70, JSON.stringify(rep.byShift));
    ok('an order marked paid is not also reported as owing', rep.totals.outstanding === 0, JSON.stringify(rep.totals));

    // A 'partial' order with no figure is unknowable — it must not be guessed at.
    await featStore.saveCollection('orders', ([{
      id: 'ord_partial_only', number: 1044, status: 'completed', guestName: 'W', room: '2',
      items: 10, loads: 1, price: 70,
      createdAt: '2026-08-13T08:30:00.000Z', acceptedAt: '2026-08-13T08:30:00.000Z', acceptedBy: jess,
      paymentStatus: 'partial', paymentMethod: 'cash', paidAt: '2026-08-13T09:55:00.000Z', paidBy: jess,
    }]));
    const rep2 = await revenueReport({ from: '2026-08-13T00:00:00.000Z', to: '2026-08-13T23:59:59.999Z' });
    ok('a partial payment with no amount is not invented', rep2.totals.collected === 0 && rep2.totals.outstanding === 70, JSON.stringify(rep2.totals));

    await featStore.saveCollection('orders', keep);
  }

  section('Ready-for-pickup 12h alert (admin + chosen users)');
  await api('PATCH', `/api/cashiers/${yawId}`, { headers: H(adminT), body: { email: 'yaw@example.com' } });
  await api('PUT', '/api/settings', { headers: H(adminT), body: { readyStuckHours: 12, adminEmail: 'admin@x.com', readyAlertUserIds: [yawId], followUpHours: 1000, quietFrom: 0, quietTo: 0 } });
  const rr = await api('POST', '/api/orders', { body: { guestName: 'Ready G', guestEmail: 'ready@example.com', items: 2, paymentTiming: 'pickup' } });
  await api('POST', `/api/orders/${rr.body.id}/accept`, { headers: H(adminT), body: { room: 'X', paymentStatus: 'paid', paymentMethod: 'cash' } });
  await api('POST', `/api/orders/${rr.body.id}/advance`, { headers: H(adminT), body: {} }); // cleaning
  await api('POST', `/api/orders/${rr.body.id}/advance`, { headers: H(adminT), body: {} }); // ready
  let rords = await featStore.getCollection('orders');
  rords.find((o) => o.id === rr.body.id).readyAt = new Date(Date.now() - 13 * 3600000).toISOString(); // ready 13h ago
  await featStore.saveCollection('orders', rords);
  const readyStuck = await findReadyTooLong();
  ok('order ready >12h is detected', readyStuck.some((o) => o.id === rr.body.id));
  clearSentLog();
  let rc = await runStuckCheck();
  ok('ready alert reports it', rc.readyStuck >= 1, JSON.stringify(rc));
  ok('email went to admin', sentLog().some((e) => e.to === 'admin@x.com' && /ready but not picked/i.test(e.subject)));
  ok('email went to the chosen staff user', sentLog().some((e) => e.to === 'yaw@example.com' && /ready but not picked/i.test(e.subject)));
  rc = await runStuckCheck();
  ok('does not re-alert the same ready order', !(rc.readyStuck >= 1));

  section('Admin: repair payment records written by older builds');
  {
    const keep = await featStore.getCollection('orders');
    const jess = { id: 'u_jess', name: 'Jessica' };
    await featStore.saveCollection('orders', ([
      // generation 1: status only
      { id: 'bf1', number: 8001, status: 'completed', guestName: 'A', room: '1', items: 10, loads: 1, price: 70,
        createdAt: '2026-08-13T08:00:00.000Z', acceptedAt: '2026-08-13T08:00:00.000Z', acceptedBy: jess,
        paymentStatus: 'paid', paymentMethod: 'card', paidAt: '2026-08-13T09:55:00.000Z', paidBy: jess, paidShiftId: 'sh_x' },
      // generation 2: an amount, but no ledger
      { id: 'bf2', number: 8002, status: 'completed', guestName: 'B', room: '2', items: 10, loads: 1, price: 50,
        createdAt: '2026-08-13T08:00:00.000Z', acceptedAt: '2026-08-13T08:00:00.000Z', acceptedBy: jess,
        amountPaid: 50, paymentStatus: 'paid', paymentMethod: 'cash', paidAt: '2026-08-13T10:00:00.000Z', paidBy: jess },
      // generation 3: already complete, must be left alone
      { id: 'bf3', number: 8003, status: 'completed', guestName: 'C', room: '3', items: 10, loads: 1, price: 30,
        createdAt: '2026-08-13T08:00:00.000Z', acceptedAt: '2026-08-13T08:00:00.000Z', acceptedBy: jess,
        amountPaid: 30, paymentStatus: 'paid', paymentMethod: 'cash', paidAt: '2026-08-13T11:00:00.000Z', paidBy: jess,
        payments: [{ id: 'p', amount: 30, method: 'cash', at: '2026-08-13T11:00:00.000Z', by: jess }] },
    ]));

    r = await api('POST', '/api/orders/backfill-payments', { headers: H(yawAuth.body.token), body: { apply: false } });
    ok('non-admin cannot repair payment records', r.status === 403, `got ${r.status}`);

    r = await api('POST', '/api/orders/backfill-payments', { headers: H(adminT), body: { apply: false } });
    ok('dry run finds both older shapes and skips the current one', r.body.orders === 2 && r.body.amount === 120, JSON.stringify(r.body.repairs));
    const untouched = (await featStore.getCollection('orders')).find((o) => o.id === 'bf1');
    ok('dry run changes nothing', !untouched.amountPaid && !(untouched.payments || []).length);

    r = await api('POST', '/api/orders/backfill-payments', { headers: H(adminT), body: { apply: true } });
    ok('apply repairs both orders', r.body.orders === 2 && r.body.amount === 120, JSON.stringify(r.body));
    const after = await featStore.getCollection('orders');
    const bf1 = after.find((o) => o.id === 'bf1');
    ok('a status-only order gains an amount and a ledger entry', bf1.amountPaid === 70 && bf1.payments.length === 1 && bf1.payments[0].amount === 70);
    ok('the rebuilt entry keeps the original method, time and cashier', bf1.payments[0].method === 'card' && bf1.payments[0].at === '2026-08-13T09:55:00.000Z' && bf1.payments[0].by.name === 'Jessica', JSON.stringify(bf1.payments[0]));
    ok('the rebuilt entry is marked as reconstructed', bf1.payments[0].backfilled === true);
    ok('an amount-only order gains its ledger entry', after.find((o) => o.id === 'bf2').payments.length === 1);
    ok('an already-complete order is untouched', after.find((o) => o.id === 'bf3').payments.length === 1);

    r = await api('POST', '/api/orders/backfill-payments', { headers: H(adminT), body: { apply: true } });
    ok('running it again finds nothing left to repair', r.body.orders === 0, JSON.stringify(r.body));

    const rep = await revenueReport({ from: '2026-08-13T00:00:00.000Z', to: '2026-08-13T23:59:59.999Z' });
    ok('the repaired money reports the same as before the repair', rep.totals.collected === 150, JSON.stringify(rep.totals));

    await featStore.saveCollection('orders', keep);
  }

  section('Report: the orders behind each shift total');
  {
    const keep = await featStore.getCollection('orders');
    const jess = { id: 'u_jess', name: 'Jessica' };
    const mk = (id, number, price, method, at) => ({
      id, number, status: 'completed', guestName: 'G', room: '1', items: 10, loads: 1, price,
      createdAt: at, acceptedAt: at, acceptedBy: jess,
      amountPaid: price, paymentStatus: 'paid', paymentMethod: method, paidAt: at, paidBy: jess,
      payments: [{ id: 'p' + id, amount: price, method, at, by: jess }],
    });
    await featStore.saveCollection('orders', ([
      mk('sb1', 7001, 70, 'cash', '2026-09-01T08:00:00.000Z'),
      mk('sb2', 7002, 30, 'card', '2026-09-01T09:00:00.000Z'),
      mk('sb3', 7003, 50, 'cash', '2026-09-01T15:00:00.000Z'),
    ]));
    const rep = await revenueReport({ from: '2026-09-01', to: '2026-09-01' });
    const am = rep.byShift[shiftOf('2026-09-01T08:00:00.000Z')];
    ok('each shift lists the payments behind its total', am.payments.length === 2, JSON.stringify(am.payments));
    ok('the listed payments carry order, amount, method and taker', am.payments[0].number === 7001 && am.payments[0].amount === 70 && am.payments[0].method === 'cash' && am.payments[0].by === 'Jessica', JSON.stringify(am.payments[0]));
    const cash = am.payments.filter((p) => p.method === 'cash').reduce((a, p) => a + p.amount, 0);
    const card = am.payments.filter((p) => p.method === 'card').reduce((a, p) => a + p.amount, 0);
    ok('they add up to the shift cash and card figures', cash === am.cash && card === am.card, `${cash}/${am.cash} ${card}/${am.card}`);
    ok('the CSV lists them too', /Payments behind each shift total/.test(reportToCsv(rep)) && /#7001,cash,70/.test(reportToCsv(rep)), reportToCsv(rep).split('\n').filter((l) => /7001/.test(l)).join(' | '));
    await featStore.saveCollection('orders', keep);
  }

  section('Discounts: issued by admins, applied by permitted staff');
  {
    r = await api('POST', '/api/discounts', { headers: H(adminT), body: { code: 'staff 20', label: 'staff rate', type: 'percent', value: 20 } });
    ok('admin issues a discount, code normalised', r.status === 201 && r.body.code === 'STAFF20', JSON.stringify(r.body));
    const d20 = r.body.id;
    r = await api('POST', '/api/discounts', { headers: H(adminT), body: { code: 'STAFF20', type: 'percent', value: 5 } });
    ok('duplicate codes are refused', r.status === 409, `got ${r.status}`);
    r = await api('POST', '/api/discounts', { headers: H(adminT), body: { code: 'BAD', type: 'percent', value: 150 } });
    ok('a percentage over 100 is refused', r.status === 400, `got ${r.status}`);
    r = await api('POST', '/api/discounts', { headers: H(adminT), body: { code: 'LONGSTAY', type: 'fixed', value: 15, maxUses: 1 } });
    ok('a fixed-amount code with a use limit is accepted', r.status === 201 && r.body.maxUses === 1);
    const dFixed = r.body.id;
    r = await api('POST', '/api/discounts', { headers: H(yawAuth.body.token), body: { code: 'NOPE', type: 'percent', value: 5 } });
    ok('a cashier cannot issue discounts', r.status === 403, `got ${r.status}`);

    // Apply at acceptance.
    let g = await api('POST', '/api/orders', { body: { guestName: 'Disc One', guestEmail: 'd1@example.com', items: 25 } });
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: '7', price: 100, priceReason: 'flat', discountCode: 'STAFF20' } });
    ok('a percentage discount comes off the total', r.status === 200 && r.body.price === 80 && r.body.listPrice === 100, JSON.stringify({ p: r.body.price, l: r.body.listPrice }));
    ok('the order records which code was used and by whom', r.body.discount.code === 'STAFF20' && r.body.discount.amount === 20 && r.body.discount.by.name === 'Ama', JSON.stringify(r.body.discount));
    const discOrder = r.body.id;

    // A cashier without the permission may not discount.
    g = await api('POST', '/api/orders', { body: { guestName: 'Disc Two', guestEmail: 'd2@example.com', items: 25 } });
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(yawAuth.body.token), body: { room: '8', discountCode: 'STAFF20' } });
    ok('a cashier without the permission cannot apply one', r.status === 403, `got ${r.status}`);

    // Grant it, then the same cashier can.
    await api('PATCH', `/api/cashiers/${yawId}`, { headers: H(adminT), body: { permissions: { acceptOrders: true, advanceStatus: true, takePayment: true, discount: true } } });
    const yaw2 = await api('POST', '/api/auth/pin', { body: { pin: '432143' } });
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(yaw2.body.token), body: { room: '8', price: 100, priceReason: 'flat', discountCode: 'LONGSTAY' } });
    ok('a cashier granted the permission can apply one', r.status === 200 && r.body.price === 85, JSON.stringify({ s: r.status, p: r.body.price }));

    r = await api('GET', '/api/discounts', { headers: H(adminT) });
    ok('uses are counted per code', r.body.find((d) => d.code === 'STAFF20').uses === 1 && r.body.find((d) => d.code === 'LONGSTAY').uses === 1, JSON.stringify(r.body.map((d) => [d.code, d.uses])));
    ok('a code at its limit reads as spent', r.body.find((d) => d.code === 'LONGSTAY').spent === true);

    g = await api('POST', '/api/orders', { body: { guestName: 'Disc Three', guestEmail: 'd3@example.com', items: 25 } });
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: '9', discountCode: 'LONGSTAY' } });
    ok('a spent code is refused', r.status === 409, `got ${r.status}`);

    // Removing a discount restores the price and hands the use back.
    r = await api('PATCH', `/api/orders/${discOrder}`, { headers: H(adminT), body: { removeDiscount: true } });
    ok('removing a discount puts the price back', r.status === 200 && r.body.price === 100 && !r.body.discount, JSON.stringify({ p: r.body.price, d: r.body.discount }));
    r = await api('GET', '/api/discounts', { headers: H(adminT) });
    ok('the use is handed back to the code', r.body.find((d) => d.code === 'STAFF20').uses === 0);

    // A discount must not drop the total below what has already been paid.
    r = await api('PATCH', `/api/orders/${discOrder}`, { headers: H(adminT), body: { paymentStatus: 'paid', paymentMethod: 'cash' } });
    ok('the full price is payable once the discount is gone', r.body.amountPaid === 100);
    r = await api('PATCH', `/api/orders/${discOrder}`, { headers: H(adminT), body: { discountCode: 'STAFF20' } });
    ok('a discount below the amount already paid is refused', r.status === 409, `got ${r.status} ${r.body.error || ''}`);

    // Reporting.
    const dr = await revenueReport({});
    ok('the report totals what discounting cost', dr.totals.discounts === 15 && dr.totals.discountedCount === 1, JSON.stringify({ d: dr.totals.discounts, c: dr.totals.discountedCount }));
    ok('the CSV reports discounts', /Discounts given/.test(reportToCsv(dr)));

    await api('DELETE', `/api/discounts/${d20}`, { headers: H(adminT) });
    await api('DELETE', `/api/discounts/${dFixed}`, { headers: H(adminT) });
    r = await api('GET', '/api/discounts', { headers: H(adminT) });
    ok('discounts can be removed', r.body.length === 0, JSON.stringify(r.body));
  }

  section('Emails link the logo instead of inlining it');
  {
    // A logo well within the 400KB the upload form allows. Inlined as base64 this
    // alone puts every email past Gmail's ~102KB limit, which clips the message and
    // leaves the body blank — and no major client renders a data: image anyway.
    const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') + 'A'.repeat(300 * 1024);
    const logo = `data:image/png;base64,${png}`;
    r = await api('PUT', '/api/settings', { headers: H(adminT), body: { logoDataUrl: logo, baseUrl: 'https://laundry.example.com' } });
    ok('the logo is stored and stamped with a version', r.status === 200 && r.body.logoVersion > 0, JSON.stringify({ v: r.body.logoVersion }));
    const stamped = r.body.logoVersion;

    const settings = r.body;
    const sample = { number: 1, publicId: 'pub1', guestName: 'Ama B', items: 10, loads: 1, price: 70, pickupAt: '2026-09-14T18:00:00.000Z' };
    const mails = [
      ['order', orderEmail('accepted', sample, settings).html],
      ['follow-up', followUpEmail([{ number: 1, guestName: 'Ama B', room: '3', status: 'accepted', acceptedAt: '2026-09-13T08:00:00.000Z' }], settings).html],
      ['ready-too-long', readyTooLongEmail([{ number: 1, guestName: 'Ama B', room: '3', readyAt: '2026-09-13T08:00:00.000Z' }], settings, 12).html],
      ['invite', inviteEmail({ name: 'Yaw', role: 'cashier', permissions: {} }, settings, { pin: '432143' }).html],
    ];
    for (const [what, html] of mails) {
      ok(`${what} email inlines no data: image`, !/src="data:/.test(html), html.slice(0, 200));
      ok(`${what} email stays well under Gmail's clip limit`, Buffer.byteLength(html, 'utf8') < 100 * 1024, `${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB`);
    }
    ok('the logo is linked over https with a cache-busting version', mails[0][1].includes(`https://laundry.example.com/api/logo?v=${stamped}`), (mails[0][1].match(/<img src="[^"]*"/) || [])[0]);

    // The endpoint itself: public, real bytes, right content type.
    r = await api('GET', '/api/logo');
    ok('the logo endpoint needs no sign-in', r.status === 200, `got ${r.status}`);
    ok('it returns the decoded image, not a data URL', r.isBase64 === true && r.contentType === 'image/png' && r.body === png, JSON.stringify({ t: r.contentType, b64: r.isBase64 }));

    // Changing the logo must move the version so mail clients refetch it.
    r = await api('PUT', '/api/settings', { headers: H(adminT), body: { logoDataUrl: logo.replace('AAAA', 'BBBB') } });
    ok('changing the logo bumps the version', r.body.logoVersion > stamped, JSON.stringify({ was: stamped, now: r.body.logoVersion }));
    r = await api('PUT', '/api/settings', { headers: H(adminT), body: { hostelName: 'somewhere nice' } });
    ok('an unrelated settings change leaves it alone', r.body.logoVersion > stamped && r.body.logoVersion === (await api('GET', '/api/settings', { headers: H(adminT) })).body.logoVersion);

    // No logo at all: the endpoint 404s and emails simply carry the wordmark.
    r = await api('PUT', '/api/settings', { headers: H(adminT), body: { logoDataUrl: '' } });
    const noLogo = r.body;
    r = await api('GET', '/api/logo');
    ok('no logo uploaded gives a clean 404', r.status === 404, `got ${r.status}`);
    ok('emails still render without a logo', !/<img/.test(orderEmail('accepted', sample, noLogo).html));

    // No base URL to link to: drop the image rather than fall back to inlining.
    const noBase = { ...noLogo, logoDataUrl: logo, baseUrl: '' };
    const savedEnv = process.env.URL; delete process.env.URL;
    ok('without a base URL the logo is dropped, never inlined', !/src="data:/.test(orderEmail('accepted', sample, noBase).html));
    if (savedEnv) process.env.URL = savedEnv;

    await api('PUT', '/api/settings', { headers: H(adminT), body: { logoDataUrl: '', baseUrl: '' } });
  }

  section('Accept: reception can correct the item count');
  {
    const g = await api('POST', '/api/orders', { body: { guestName: 'Count Me', guestEmail: 'c@example.com', items: 20 } });
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: 'C1', items: 30 } });
    ok('the counted items replace the guest’s number', r.status === 200 && r.body.items === 30, JSON.stringify({ s: r.status, i: r.body.items }));
    ok('loads and price follow the counted items', r.body.loads === 2 && r.body.price === 20, JSON.stringify({ l: r.body.loads, p: r.body.price }));
    ok('the correction is in the log', (r.body.logs || []).some((l) => /counted 30 items \(guest said 20\)/.test(l.detail)));
  }

  section('Payment up front (admin switch)');
  {
    const place = (name, timing = 'pickup') => api('POST', '/api/orders', { body: { guestName: name, guestEmail: 'p@example.com', items: 10, paymentTiming: timing } });
    // An order accepted unpaid while the switch is off…
    const before = await place('Before Switch');
    await api('POST', `/api/orders/${before.body.id}/accept`, { headers: H(adminT), body: { room: 'P1' } });
    r = await api('PUT', '/api/settings', { headers: H(adminT), body: { requirePrepay: true } });
    ok('admin turns payment up front on', r.status === 200 && r.body.requirePrepay === true);
    r = await api('GET', '/api/public-settings');
    ok('the guest order page is told', r.body.requirePrepay === true);
    const g = await place('Prepay Guest', 'pickup');
    const timingOf = async (id) => (await api('GET', `/api/orders/${id}`, { headers: H(adminT) })).body.paymentTiming;
    ok('a guest can no longer choose pay at pickup', (await timingOf(g.body.id)) === 'now');
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: 'P1' } });
    ok('accepting without taking payment is refused', r.status === 400 && /up front/.test(r.body.error), JSON.stringify(r.body));
    r = await api('GET', `/api/orders/${g.body.id}`, { headers: H(adminT) });
    ok('…and the order stays new', r.body.status === 'new');
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: 'P1', amountPaid: 5, paymentMethod: 'cash' } });
    ok('a part payment is refused too', r.status === 400 && /full/.test(r.body.error), JSON.stringify(r.body));
    await api('POST', '/api/discounts', { headers: H(adminT), body: { code: 'PREPAY10', type: 'percent', value: 10 } });
    const usesOf = async () => (await api('GET', '/api/discounts', { headers: H(adminT) })).body.find((d) => d.code === 'PREPAY10').uses;
    const usesBefore = await usesOf();
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: 'P1', discountCode: 'PREPAY10', amountPaid: 8, paymentMethod: 'cash' } });
    ok('a refused accept does not use up the discount code', r.status === 400 && (await usesOf()) === usesBefore, JSON.stringify({ s: r.status, u: await usesOf(), usesBefore }));
    r = await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: 'P1', paymentStatus: 'paid', paymentMethod: 'card' } });
    ok('accepting with the full payment works', r.status === 200 && r.body.status === 'accepted' && r.body.paymentStatus === 'paid', JSON.stringify({ s: r.status, p: r.body.paymentStatus }));
    r = await api('POST', `/api/orders/${g.body.id}/advance`, { headers: H(adminT), body: {} });
    ok('a paid order goes into the wash', r.status === 200 && r.body.status === 'cleaning');
    r = await api('POST', `/api/orders/${before.body.id}/advance`, { headers: H(adminT), body: {} });
    ok('an older unpaid order cannot go into the wash', r.status === 409 && /up front/.test(r.body.error), JSON.stringify(r.body));
    await api('POST', `/api/orders/${before.body.id}/pay`, { headers: H(adminT), body: { method: 'cash' } });
    r = await api('POST', `/api/orders/${before.body.id}/advance`, { headers: H(adminT), body: {} });
    ok('once paid, it can', r.status === 200 && r.body.status === 'cleaning', JSON.stringify({ s: r.status, e: r.body.error }));
    r = await api('PUT', '/api/settings', { headers: H(adminT), body: { requirePrepay: false } });
    const after = await place('After Switch', 'pickup');
    ok('switched off: pay at pickup is back', r.body.requirePrepay === false && (await timingOf(after.body.id)) === 'pickup');
    r = await api('POST', `/api/orders/${after.body.id}/accept`, { headers: H(adminT), body: { room: 'P1' } });
    ok('switched off: accepting unpaid works again', r.status === 200 && r.body.paymentStatus === 'unpaid');
  }

  section('Undo: the person who moved an order can take it back briefly');
  {
    const mk = async (name) => {
      const g = await api('POST', '/api/orders', { body: { guestName: name, guestEmail: 'u@example.com', items: 5 } });
      await api('POST', `/api/orders/${g.body.id}/accept`, { headers: H(adminT), body: { room: 'U1' } });
      return g.body.id;
    };
    const U = await mk('Undo One');
    r = await api('POST', `/api/orders/${U}/advance`, { headers: H(adminT), body: {} });
    ok('starting cleaning stamps when it started', r.body.status === 'cleaning' && !!r.body.cleaningAt && r.body.lastMove?.to === 'cleaning', JSON.stringify(r.body.lastMove));
    r = await api('POST', `/api/orders/${U}/undo`, { headers: H(yawAuth.body.token) });
    ok('someone else cannot undo it', r.status === 403, `got ${r.status}`);
    r = await api('POST', `/api/orders/${U}/undo`, { headers: H(adminT) });
    ok('the same person can undo it', r.status === 200 && r.body.status === 'accepted', JSON.stringify({ s: r.status, st: r.body.status }));
    ok('undo clears what the move stamped', !r.body.cleaningBy && !r.body.cleaningAt, JSON.stringify({ by: r.body.cleaningBy, at: r.body.cleaningAt }));
    ok('undo is logged', (r.body.logs || []).some((l) => l.action === 'undone' && /accepted → cleaning/.test(l.detail)));
    r = await api('POST', `/api/orders/${U}/undo`, { headers: H(adminT) });
    ok('there is nothing left to undo', r.status === 409, `got ${r.status}`);

    // A cashier without Move back can still undo their own tap.
    r = await api('POST', `/api/orders/${U}/advance`, { headers: H(yawAuth.body.token), body: {} });
    ok('a cashier without Move back advances', r.status === 200 && r.body.status === 'cleaning', `got ${r.status}`);
    r = await api('POST', `/api/orders/${U}/undo`, { headers: H(yawAuth.body.token) });
    ok('and can undo their own move without the Move back permission', r.status === 200 && r.body.status === 'accepted', `got ${r.status} ${r.body.error || ''}`);

    // Ready → undo clears readyAt / readyBy.
    await api('POST', `/api/orders/${U}/advance`, { headers: H(adminT), body: {} });
    r = await api('POST', `/api/orders/${U}/advance`, { headers: H(adminT), body: {} });
    ok('marked ready', r.body.status === 'ready' && !!r.body.readyAt);
    r = await api('POST', `/api/orders/${U}/undo`, { headers: H(adminT) });
    ok('undoing Mark ready puts it back in Cleaning and clears readyAt', r.body.status === 'cleaning' && !r.body.readyAt && !r.body.readyBy && !!r.body.cleaningAt, JSON.stringify({ st: r.body.status, ra: r.body.readyAt }));

    // After the window it is too late.
    await api('POST', `/api/orders/${U}/advance`, { headers: H(adminT), body: {} });
    const all = await featStore.getCollection('orders');
    all.find((o) => o.id === U).lastMove.at = new Date(Date.now() - 60000).toISOString();
    await featStore.saveCollection('orders', all);
    r = await api('POST', `/api/orders/${U}/undo`, { headers: H(adminT) });
    ok('after the undo window it is refused', r.status === 409 && /Too late/.test(r.body.error), `got ${r.status} ${r.body.error}`);

    // A Move back ends the undo chance.
    const V = await mk('Undo Two');
    await api('POST', `/api/orders/${V}/advance`, { headers: H(adminT), body: {} });
    await api('POST', `/api/orders/${V}/revert`, { headers: H(adminT), body: {} });
    r = await api('POST', `/api/orders/${V}/undo`, { headers: H(adminT) });
    ok('after a Move back there is nothing to undo', r.status === 409, `got ${r.status}`);

    // Cancel can be undone too, back to the stage it was in.
    r = await api('POST', `/api/orders/${V}/cancel`, { headers: H(adminT), body: { reason: 'wrong bag' } });
    ok('cancelled', r.body.status === 'cancelled');
    r = await api('POST', `/api/orders/${V}/cancel`, { headers: H(adminT), body: {} });
    ok('cancelling twice is refused', r.status === 409, `got ${r.status}`);
    r = await api('POST', `/api/orders/${V}/undo`, { headers: H(adminT) });
    ok('undoing a cancel restores the stage it was in', r.status === 200 && r.body.status === 'accepted', JSON.stringify({ s: r.status, st: r.body.status }));

    // Guests can see when each stage happened.
    await api('POST', `/api/orders/${V}/advance`, { headers: H(adminT), body: {} });
    const pubV = (await api('GET', `/api/orders/${V}`, { headers: H(adminT) })).body.publicId;
    r = await api('GET', `/api/orders/public/${pubV}`);
    ok('the guest tracking view carries stage times', !!r.body.cleaningAt && r.body.readyAt === null && !r.body.logs, JSON.stringify({ c: r.body.cleaningAt, r: r.body.readyAt }));
  }

  section('Admin: delete orders in a timeframe');
  const before = (await api('GET', '/api/orders', { headers: H(adminT) })).body.length;
  ok('there are orders to delete', before > 0);
  r = await api('POST', '/api/orders/delete-range', { headers: H(yawAuth.body.token), body: { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' } });
  ok('non-admin cannot bulk delete', r.status === 403, `got ${r.status}`);
  r = await api('POST', '/api/orders/delete-range', { headers: H(adminT), body: { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' } });
  ok('admin deletes orders in range', r.status === 200 && r.body.removed === before, JSON.stringify(r.body));
  r = await api('GET', '/api/orders', { headers: H(adminT) });
  ok('orders cleared after delete', r.body.length === 0);
} catch (err) {
  fail++; out.push(`\n💥 ${err.stack || err}`);
}

console.log(out.join('\n'));
console.log(`\n${'─'.repeat(40)}\n${pass} passed, ${fail} failed`);
rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
