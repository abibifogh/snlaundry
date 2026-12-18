// Single API router for the whole app. Netlify redirects /api/* here.
//
// handleRequest() is exported separately so the test harness can drive every
// endpoint without spinning up HTTP.

import { verifyToken, can, PERMISSIONS, isReportsKey, LINEN_PERMS, prepareSecret, secretSource } from './lib/auth.js';
import { addressOf, takeTurn, clearAddress } from './lib/throttle.js';
import * as L from './lib/logic.js';
import * as Linen from './lib/linen.js';
import { DESK_PATH, deskNeeds, verifyDesk } from './lib/desk-link.js';
import { vapidPublicKey, addSubscription, removeSubscription, listDevices, updateSubscription, removeSubscriptionById } from './lib/push.js';

const json = (status, body) => ({ status, body });

function requireUser(headers) {
  const auth = headers['authorization'] || headers['Authorization'] || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  const payload = verifyToken(token);
  if (!payload) throw L.httpError(401, 'Not signed in — enter your PIN.');
  return payload;
}

async function requirePerm(headers, perm) {
  const payload = requireUser(headers);
  const user = await L.getCashierById(payload.id);
  if (!user || !user.active) throw L.httpError(401, 'Session no longer valid.');
  if (!can(user, perm)) throw L.httpError(403, 'You do not have permission for this action.');
  return user;
}

// Any one of several permissions (e.g. anybody with a linen permission may look).
async function requireAnyPerm(headers, perms) {
  const payload = requireUser(headers);
  const user = await L.getCashierById(payload.id);
  if (!user || !user.active) throw L.httpError(401, 'Session no longer valid.');
  if (!perms.some((p) => can(user, p))) throw L.httpError(403, 'You do not have permission for this action.');
  return user;
}

async function requireAdmin(headers) {
  const payload = requireUser(headers);
  const user = await L.getCashierById(payload.id);
  if (!user || user.role !== 'admin') throw L.httpError(403, 'Admin only.');
  return user;
}

export async function handleRequest({ method, path, query = {}, body = {}, headers = {} }) {
  // Normalize: strip leading /api and split.
  const clean = path.replace(/^\/(\.netlify\/functions\/api|api)/, '').replace(/^\/+|\/+$/g, '');
  const parts = clean ? clean.split('/') : [];
  const m = method.toUpperCase();

  try {
    // The secret sessions are signed with: found, or made and kept, before anything is signed or checked.
    await prepareSecret();

    // ---------- meta / public ----------
    // 'env' when SESSION_SECRET is set in Netlify, as it should be; 'stored' when the site made its own.
    if (parts[0] === 'health') return json(200, { ok: true, sessionSecret: secretSource(), storage: await (await import('./lib/store.js')).storeInfo() });

    // The hostel logo as a real image, for email clients (public, cacheable).
    if (parts[0] === 'logo' && m === 'GET') {
      const img = await L.getLogoImage();
      return { status: 200, body: img.base64, contentType: img.contentType, isBase64: true };
    }

    if (parts[0] === 'status') {
      const settings = await L.getSettings();
      return json(200, { configured: settings.configured, isSetup: await L.isSetup(), hostelName: settings.hostelName });
    }

    if (parts[0] === 'setup' && m === 'POST') {
      return json(200, await L.firstRunSetup(body));
    }

    if (parts[0] === 'public-settings' && m === 'GET') {
      const s = await L.getSettings();
      return json(200, {
        hostelName: s.hostelName, logoDataUrl: s.logoDataUrl, accentColor: s.accentColor, hoverColor: s.hoverColor,
        accent2Color: s.accent2Color, stageColors: s.stageColors,
        currency: s.currency, piecesPerLoad: s.piecesPerLoad, pricePerLoad: s.pricePerLoad,
        turnaroundHours: s.turnaroundHours, requireEmail: s.requireEmail, requirePrepay: s.requirePrepay,
      });
    }

    // Public: the VAPID public key (needed by the browser to subscribe to push).
    if (parts[0] === 'push' && parts[1] === 'key' && m === 'GET') {
      return json(200, { key: vapidPublicKey() });
    }

    if (parts[0] === 'auth' && parts[1] === 'pin' && m === 'POST') {
      // Each try is written down before its PIN is looked at; past the limit none is looked at.
      const address = addressOf(headers);
      const turn = await takeTurn(address);
      if (!turn.allowed) {
        const minutes = Math.max(1, Math.ceil(turn.retryAfter / 60));
        return { status: 429, body: { error: `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, retryAfter: turn.retryAfter }, retryAfter: turn.retryAfter };
      }
      const res = await L.authenticatePin(body.pin);
      if (!res) return json(401, { error: 'Incorrect PIN' }); // its mark stays: that is the count
      await clearAddress(address);
      return json(200, res);
    }

    // ---------- guest order endpoints (public) ----------
    if (parts[0] === 'orders' && parts[1] === 'public') {
      const publicId = parts[2];
      if (m === 'GET' && publicId) {
        const o = await L.getOrderByPublicId(publicId);
        if (!o) return json(404, { error: 'Order not found' });
        return json(200, guestView(o));
      }
      if (m === 'POST' && publicId && parts[3] === 'messages') {
        const o = await L.guestSendMessage(publicId, body.text);
        return json(200, guestView(o));
      }
    }

    // HIVE asking what is waiting on the front desk (see lib/desk-link.js).
    // Not a signed-in person: a signed request from the staff app's server.
    if (parts[0] === 'link' && parts[1] === 'desk' && m === 'POST') {
      const secret = process.env.DESK_LINK_KEY || '';
      if (!secret) return json(503, { error: 'The laundry is not linked to HIVE yet: DESK_LINK_KEY is not set.' });
      const signed = verifyDesk(secret, { at: headers['x-desk-at'] || headers['X-Desk-At'], sig: headers['x-desk-sig'] || headers['X-Desk-Sig'], path: DESK_PATH });
      if (!signed) return json(401, { error: 'That request was not signed by HIVE.' });
      return json(200, { ok: true, items: deskNeeds(await L.listOrders(), await L.getSettings()) });
    }

    if (parts[0] === 'orders' && parts.length === 1 && m === 'POST') {
      // guest places an order
      const o = await L.createOrder(body);
      return json(201, { id: o.id, publicId: o.publicId, number: o.number });
    }

    // ---------- everything below requires a signed-in cashier ----------
    if (parts[0] === 'me' && m === 'GET') {
      const payload = requireUser(headers);
      const user = await L.getCashierById(payload.id);
      if (!user) return json(401, { error: 'Session invalid' });
      return json(200, { user, permissionCatalogue: PERMISSIONS });
    }

    if (parts[0] === 'orders') {
      const id = parts[1];
      if (m === 'GET' && !id) {
        await requireUser(headers);
        return json(200, await L.listOrders(query));
      }
      if (m === 'GET' && id) {
        await requireUser(headers);
        const o = await L.getOrder(id);
        return o ? json(200, o) : json(404, { error: 'Not found' });
      }
      if (m === 'POST' && id && parts[2] === 'accept') {
        const user = await requirePerm(headers, 'acceptOrders');
        return json(200, await L.acceptOrder(id, body, user));
      }
      if (m === 'POST' && id && parts[2] === 'advance') {
        const user = await requirePerm(headers, 'advanceStatus');
        return json(200, await L.advanceStatus(id, body.target, user));
      }
      if (m === 'POST' && id && parts[2] === 'delay-reason') {
        const user = await requirePerm(headers, 'advanceStatus');
        return json(200, await L.setDelayReason(id, body.reason, user));
      }
      // Undo needs no extra permission: only the person who made the move may, and only briefly.
      if (m === 'POST' && id && parts[2] === 'undo') {
        const payload = requireUser(headers);
        const user = await L.getCashierById(payload.id);
        if (!user || !user.active) throw L.httpError(401, 'Session no longer valid.');
        return json(200, await L.undoLastMove(id, user));
      }
      if (m === 'POST' && id && parts[2] === 'revert') {
        const user = await requirePerm(headers, 'reverseStatus');
        return json(200, await L.revertStatus(id, user, body.reason));
      }
      if (m === 'POST' && id && parts[2] === 'pay') {
        const user = await requirePerm(headers, 'takePayment');
        return json(200, await L.recordPayment(id, { amount: body.amount, method: body.method }, user));
      }
      if (m === 'PATCH' && id) {
        // Modifying an order: if it is already accepted (or beyond), require modifyAccepted.
        const existing = await L.getOrder(id);
        if (!existing) return json(404, { error: 'Not found' });
        const perm = existing.status === 'new' ? 'acceptOrders' : 'modifyAccepted';
        const user = await requirePerm(headers, perm);
        return json(200, await L.modifyOrder(id, body, user));
      }
      if (m === 'POST' && id && parts[2] === 'cancel') {
        const user = await requirePerm(headers, 'cancelOrders');
        return json(200, await L.cancelOrder(id, user, body.reason));
      }
      if (m === 'POST' && id && parts[2] === 'reply') {
        const user = await requirePerm(headers, 'messageGuests');
        return json(200, await L.staffReply(id, body.text, user));
      }
      if (m === 'POST' && id && parts[2] === 'read') {
        await requireUser(headers);
        return json(200, await L.markThreadRead(id));
      }
    }

    if (parts[0] === 'threads' && m === 'GET') {
      await requirePerm(headers, 'messageGuests');
      return json(200, await L.listThreads());
    }

    // ---------- push subscriptions ----------
    if (parts[0] === 'push') {
      if (parts[1] === 'subscribe' && m === 'POST') {
        const payload = requireUser(headers);
        return json(200, await addSubscription(body.subscription, { label: body.label, role: payload.role }));
      }
      if (parts[1] === 'unsubscribe' && m === 'POST') {
        requireUser(headers);
        return json(200, await removeSubscription(body.endpoint));
      }
      // Admin: manage the registered devices (labels + open-shift reminder opt-in).
      if (parts[1] === 'devices' && m === 'GET' && !parts[2]) {
        await requireAdmin(headers);
        return json(200, await listDevices());
      }
      if (parts[1] === 'devices' && parts[2] && m === 'PATCH') {
        await requireAdmin(headers);
        return json(200, await updateSubscription(parts[2], body));
      }
      if (parts[1] === 'devices' && parts[2] && m === 'DELETE') {
        await requireAdmin(headers);
        return json(200, await removeSubscriptionById(parts[2]));
      }
    }

    // ---------- admin: bulk delete orders in a date range ----------
    if (parts[0] === 'orders' && parts[1] === 'delete-range' && m === 'POST') {
      await requireAdmin(headers);
      return json(200, await L.deleteOrdersInRange(body));
    }

    // ---------- admin: repair payment records written by older builds ----------
    // Defaults to a dry run; pass { apply: true } to write the changes.
    if (parts[0] === 'orders' && parts[1] === 'backfill-payments' && m === 'POST') {
      const user = await requireAdmin(headers);
      return json(200, await L.backfillPaymentRecords({ apply: body.apply === true }, user));
    }

    // ---------- discounts ----------
    if (parts[0] === 'discounts') {
      const id = parts[1];
      // Anyone allowed to apply a discount needs to see the codes on offer.
      if (m === 'GET' && !id) { await requirePerm(headers, 'discount'); return json(200, await L.listDiscounts()); }
      if (m === 'POST' && !id) { const u = await requirePerm(headers, 'manageSettings'); return json(201, await L.createDiscount(body, u)); }
      if (m === 'PATCH' && id) { const u = await requirePerm(headers, 'manageSettings'); return json(200, await L.updateDiscount(id, body, u)); }
      if (m === 'DELETE' && id) { await requirePerm(headers, 'manageSettings'); return json(200, await L.deleteDiscount(id)); }
    }

    // ---------- admin: full data backup / restore ----------
    if (parts[0] === 'backup') {
      if (m === 'GET' && !parts[1]) { await requireAdmin(headers); return json(200, await L.exportAll()); }
      if (m === 'POST' && parts[1] === 'restore') { await requireAdmin(headers); return json(200, await L.importAll(body.data)); }
    }

    // ---------- admin: order number sequence ----------
    if (parts[0] === 'sequence') {
      if (m === 'GET') { await requireAdmin(headers); return json(200, { next: await L.getNextOrderNumber() }); }
      if (m === 'POST') { await requireAdmin(headers); return json(200, await L.setOrderSequence(body.next)); }
    }

    // ---------- shifts (till sessions) ----------
    if (parts[0] === 'shifts') {
      if (m === 'GET' && parts[1] === 'current') {
        const payload = requireUser(headers);
        const user = await L.getCashierById(payload.id);
        return json(200, await L.currentShiftView(user));
      }
      if (m === 'POST' && parts[1] === 'open') {
        const payload = requireUser(headers);
        const user = await L.getCashierById(payload.id);
        return json(201, await L.openShift(body, user));
      }
      if (m === 'POST' && parts[1] === 'close') {
        const payload = requireUser(headers);
        const user = await L.getCashierById(payload.id);
        return json(200, await L.closeShift(body, user));
      }
      if (m === 'GET' && !parts[1]) {
        await requirePerm(headers, 'viewReports');
        return json(200, await L.listShifts(query));
      }
    }

    // ---------- cashiers ----------
    if (parts[0] === 'cashiers') {
      const id = parts[1];
      if (m === 'GET' && !id) { await requirePerm(headers, 'manageCashiers'); return json(200, await L.listCashiers()); }
      if (m === 'POST' && !id) { await requirePerm(headers, 'manageCashiers'); return json(201, await L.createCashier(body)); }
      if (m === 'POST' && id && parts[2] === 'invite') { const u = await requirePerm(headers, 'manageCashiers'); return json(200, await L.inviteCashier(id, body, u)); }
      if (m === 'PATCH' && id) { const u = await requirePerm(headers, 'manageCashiers'); return json(200, await L.updateCashier(id, body, u)); }
      if (m === 'DELETE' && id) { await requirePerm(headers, 'manageCashiers'); return json(200, await L.deleteCashier(id)); }
    }

    // ---------- settings ----------
    if (parts[0] === 'settings') {
      if (m === 'GET') { await requireUser(headers); return json(200, await L.getSettings()); }
      if (m === 'PUT') { await requirePerm(headers, 'manageSettings'); return json(200, await L.updateSettings(body)); }
    }

    // ---------- bed linen & towels ----------
    if (parts[0] === 'linen') {
      const sub = parts[1];
      if (m === 'GET' && !sub) { await requireAnyPerm(headers, LINEN_PERMS); return json(200, await Linen.linenView()); }
      if (m === 'GET' && sub === 'piece' && parts[2]) { await requireAnyPerm(headers, LINEN_PERMS); return json(200, await Linen.pieceHistory(decodeURIComponent(parts[2]))); }
      if (m === 'PUT' && sub === 'setup') { const u = await requirePerm(headers, 'linenManage'); return json(200, await Linen.saveLinenSetup(body, u)); }
      if (m === 'POST' && sub === 'pieces') { const u = await requirePerm(headers, 'linenManage'); return json(201, await Linen.addPieces(body, u)); }
      if (m === 'POST' && sub === 'change') { const u = await requirePerm(headers, 'linenUse'); return json(200, await Linen.changePlace(body, u)); }
      if (m === 'POST' && sub === 'booking') { const u = await requirePerm(headers, 'linenCheckout'); return json(200, await Linen.setBooking(body, u)); }
      if (m === 'POST' && sub === 'checkout') { const u = await requirePerm(headers, 'linenCheckout'); return json(200, await Linen.markCheckout(body, u)); }
      if (m === 'POST' && sub === 'wash') { const u = await requirePerm(headers, 'linenWash'); return json(201, await Linen.sendToWash(body, u)); }
      if (m === 'POST' && sub === 'batches' && parts[2] && parts[3] === 'receive') { const u = await requirePerm(headers, 'linenWash'); return json(200, await Linen.receiveBatch(parts[2], body, u)); }
      if (m === 'POST' && sub === 'move') { const u = await requirePerm(headers, 'linenUse'); return json(200, await Linen.moveClean(body, u)); }
      if (m === 'POST' && sub === 'count') { const u = await requirePerm(headers, 'linenUse'); return json(200, await Linen.stockCount(body, u)); }
      if (m === 'POST' && sub === 'found') { const u = await requireAnyPerm(headers, ['linenUse', 'linenWash']); return json(200, await Linen.markFound(body, u)); }
      if (m === 'POST' && sub === 'reset') { const u = await requireAdmin(headers); return json(200, await Linen.resetLinen(body, u)); }
      // Sets: a room's bed linen and towels kept together (see lib/linen.js).
      if (m === 'POST' && sub === 'sets' && !parts[2]) { const u = await requirePerm(headers, 'linenManage'); return json(200, await Linen.saveRoomSets(body, u)); }
      if (m === 'POST' && sub === 'sets' && parts[2] && parts[3] === 'fill') { const u = await requirePerm(headers, 'linenManage'); return json(201, await Linen.fillSet(parts[2], body, u)); }
      if (m === 'POST' && sub === 'strip') { const u = await requirePerm(headers, 'linenUse'); return json(200, await Linen.stripRoom(body, u)); }
      if (m === 'POST' && sub === 'take') { const u = await requirePerm(headers, 'linenUse'); return json(200, await Linen.takeSet(body, u)); }
      if (m === 'POST' && sub === 'putaway') { const u = await requirePerm(headers, 'linenWash'); return json(200, await Linen.putAwaySet(body, u)); }
      if (m === 'POST' && sub === 'check-damaged') { const u = await requirePerm(headers, 'linenManage'); return json(200, await Linen.checkDamaged(body, u)); }
      if (m === 'POST' && sub === 'retire') {
        // Damage and wear: anyone who handles linen. Lost / charged: managers only.
        const u = ['lost', 'charged'].includes(body.reason) ? await requirePerm(headers, 'linenManage') : await requireAnyPerm(headers, ['linenUse', 'linenWash']);
        return json(200, await Linen.retirePieces(body, u));
      }
    }

    // ---------- reports ----------
    if (parts[0] === 'report') {
      if (parts[1] === 'csv') {
        await requirePerm(headers, 'exportReports');
        const report = await L.revenueReport(query);
        return { status: 200, body: L.reportToCsv(report), contentType: 'text/csv', filename: 'revenue-report.csv' };
      }
      if (m === 'GET') {
        // Insight reads this every night with the reports key; people with their PIN session.
        const bearer = (headers['authorization'] || headers['Authorization'] || '').replace(/^Bearer\s+/i, '');
        if (!isReportsKey(bearer)) await requirePerm(headers, 'viewReports');
        return json(200, await L.revenueReport(query));
      }
    }

    return json(404, { error: `No route for ${m} /${parts.join('/')}` });
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    return json(status, { error: err.message || 'Server error' });
  }
}

function guestView(o) {
  // Only expose what a guest should see.
  return {
    publicId: o.publicId, number: o.number, guestName: o.guestName,
    items: o.items, loads: o.loads, status: o.status, room: o.room,
    price: o.price, paymentStatus: o.paymentStatus, paymentTiming: o.paymentTiming,
    paymentMethod: o.paymentMethod, pickupAt: o.pickupAt,
    createdAt: o.createdAt, acceptedAt: o.acceptedAt,
    cleaningAt: L.stageAt(o, 'cleaning'), readyAt: L.stageAt(o, 'ready'), completedAt: L.stageAt(o, 'completed'),
    messages: (o.messages || []).map((mm) => ({ sender: mm.sender, staffName: mm.staffName, text: mm.text, at: mm.at })),
  };
}

// On every answer: never guessed as another kind of file, never shown inside
// another site's page, and nothing about where it was asked from passed on.
// (netlify.toml sets the same for the pages; functions answer for themselves.)
const SAFE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

// ---------- Netlify handler adapter ----------
export const handler = async (event) => {
  let body = {};
  if (event.body) {
    try { body = JSON.parse(event.body); } catch { body = {}; }
  }
  const headers = event.headers || {};
  const query = event.queryStringParameters || {};
  const res = await handleRequest({
    method: event.httpMethod,
    path: event.path,
    query, body, headers,
  });

  if (res.isBase64) {
    return {
      statusCode: res.status,
      headers: {
        ...SAFE_HEADERS,
        'Content-Type': res.contentType,
        // Immutable per version: the URL carries ?v= and changes when the logo does.
        'Cache-Control': 'public, max-age=86400',
      },
      body: res.body,
      isBase64Encoded: true,
    };
  }
  if (res.contentType === 'text/csv') {
    return {
      statusCode: res.status,
      headers: {
        ...SAFE_HEADERS,
        'Cache-Control': 'no-store',
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${res.filename}"`,
      },
      body: res.body,
    };
  }
  return {
    statusCode: res.status,
    headers: {
      ...SAFE_HEADERS,
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      ...(res.retryAfter ? { 'Retry-After': String(res.retryAfter) } : {}),
    },
    body: JSON.stringify(res.body),
  };
};
