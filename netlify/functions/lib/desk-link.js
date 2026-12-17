// What the laundry has waiting on the front desk, for HIVE to ask.
//
// Receptionists work from HIVE's Reception screen, and HIVE will not let a
// shift be closed while the laundry still needs them. So HIVE asks here, server
// to server, each time that screen is drawn and again when a till is closed.
//
// Nothing is sent that a guest would mind a colleague seeing: an order's
// number, the guest's name and room, and one line saying what is needed. No
// prices, no messages, no email addresses.
//
// The request is signed with a key the two hold and nobody else does:
// DESK_LINK_KEY here, and the same value typed into HIVE under Reception,
// Setup. It opens this one question and nothing else. A request older than
// five minutes is refused.

import crypto from 'node:crypto';

const LABEL = 'desk-link';
const WINDOW_MS = 5 * 60 * 1000;
export const DESK_PATH = '/api/link/desk';
/** What HIVE sends: nothing. Signed all the same, so the signature covers a known body. */
export const DESK_BODY = '{}';

const sign = (secret, at, path, bodyText) => crypto.createHmac('sha256', secret)
  .update(`${LABEL}\n${at}\n${path}\n${bodyText}`).digest('hex');

/** The headers HIVE sends. Here for the tests, and so the two ends can be read side by side. */
export function signDesk(secret, path = DESK_PATH, bodyText = DESK_BODY, at = Date.now()) {
  return { 'x-desk-at': String(at), 'x-desk-sig': sign(secret, String(at), path, bodyText) };
}

/** Whether a request is from HIVE: right secret, right path, recent. */
export function verifyDesk(secret, { at, sig, path = DESK_PATH, bodyText = DESK_BODY, now = Date.now() } = {}) {
  if (!secret || !at || !sig) return false;
  const stamp = Number(at);
  if (!Number.isFinite(stamp) || Math.abs(now - stamp) > WINDOW_MS) return false;
  const want = Buffer.from(sign(secret, String(at), path, bodyText));
  const got = Buffer.from(String(sig));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  return `${Math.round(h / 24)} days`;
};

/**
 * The orders that need somebody at the front desk, most pressing first.
 *
 * `blocks` is what holds a shift open, and it is only ever something the
 * receptionist can do there and then: accept a new order, take a payment the
 * wash is waiting on, answer a guest. An order that is ready and has sat
 * uncollected is shown, and holds nothing up: the guest may simply be out.
 */
export function deskNeeds(orders, settings = {}, now = Date.now()) {
  const out = [];
  const stuckMs = (Number(settings.readyStuckHours) || 12) * 3600000;
  for (const o of orders) {
    if (!['new', 'accepted', 'cleaning', 'ready'].includes(o.status)) continue;
    const who = [o.guestName, o.room].filter(Boolean).join(' · ');
    const base = { id: o.id, ref: String(o.number ?? o.id), who };
    const unread = (o.messages || []).filter((m) => m.sender === 'guest' && !m.readByStaff);

    if (o.status === 'new') {
      out.push({ ...base, what: 'New order waiting to be accepted', blocks: true, rank: 0,
        detail: `Placed ${ago(now - new Date(o.createdAt).getTime())} ago · ${o.items} item${Number(o.items) === 1 ? '' : 's'}` });
    } else if (settings.requirePrepay && o.status === 'accepted' && o.paymentStatus !== 'paid') {
      out.push({ ...base, what: 'Take payment before it goes into the wash', blocks: true, rank: 1,
        detail: `Accepted ${ago(now - new Date(o.acceptedAt || o.createdAt).getTime())} ago` });
    }
    if (unread.length) {
      const last = unread[unread.length - 1];
      out.push({ ...base, what: 'Guest message not answered', blocks: true, rank: 2,
        detail: `Sent ${ago(now - new Date(last.at).getTime())} ago` });
    }
    if (o.status === 'ready' && o.readyAt && now - new Date(o.readyAt).getTime() > stuckMs) {
      out.push({ ...base, what: 'Ready, not collected', blocks: false, rank: 3,
        detail: `Ready for ${ago(now - new Date(o.readyAt).getTime())}${o.paymentStatus !== 'paid' ? ' · not paid yet' : ''}` });
    }
  }
  return out.sort((a, b) => a.rank - b.rank || String(a.ref).localeCompare(String(b.ref), 'en', { numeric: true }))
    .map(({ rank, ...item }) => item);
}
