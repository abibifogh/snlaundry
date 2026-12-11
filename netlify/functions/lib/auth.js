// Authentication + authorization.
//
// Model:
//   - The whole deployment is ONE locked terminal ("central lock-in").
//   - Each staff member (cashier/admin) has a personal PIN.
//   - Entering a PIN "switches" the active cashier and issues a short signed
//     session token — no full email/password login required.
//   - Admins can create cashiers and grant granular permissions (CleanCloud-style
//     access levels).

import crypto from 'node:crypto';
import { readJSONFresh, writeJSON } from './store.js';

// ---- The session secret ----
//
// Sessions are signed with SESSION_SECRET, set in Netlify. This code is public,
// so there is no secret written in it to fall back on: a site with none set
// makes a random one the first time it is needed and keeps it in the store,
// where only the site can read it. Setting SESSION_SECRET takes over from it
// (everybody signs in once more).
const SECRET_KEY = '__session_secret';
// How long a copy of the stored secret is trusted before the store is asked again.
export const SECRET_RECHECK_MS = 30 * 1000;
let _kept = null;
let _keptAt = 0;

/**
 * Before any session is signed or checked: the secret is found, or made and kept.
 *
 * The store is the one that counts, never this copy. Two copies of the site
 * that start in the same moment can each make a secret, and only one of the
 * two is the one kept: so the kept one is read again every half minute, and a
 * copy that made the other one drops it for the kept one. Without that, it
 * would go on signing sessions the rest of the site refuses, and people would
 * be let in and thrown out at random for as long as that copy lived.
 */
export async function prepareSecret(now = Date.now()) {
  if (process.env.SESSION_SECRET) return;
  if (_kept && now - _keptAt < SECRET_RECHECK_MS) return;
  let doc = await readJSONFresh(SECRET_KEY, null);
  if (!doc?.value) {
    await writeJSON(SECRET_KEY, { value: crypto.randomBytes(32).toString('hex'), createdAt: new Date().toISOString() });
    doc = await readJSONFresh(SECRET_KEY, null);
  }
  _kept = doc.value;
  _keptAt = now;
}

/** Where the secret comes from, for /api/health: 'env' as it should be, or 'stored'. */
export const secretSource = () => (process.env.SESSION_SECRET ? 'env' : 'stored');

const SECRET = () => {
  const s = process.env.SESSION_SECRET || _kept;
  if (!s) throw new Error('The session secret is not ready: prepareSecret() runs first.');
  return s;
};

// ---- PIN hashing ----
//
// scrypt, salted: slow on purpose, so a copy of the stored PINs is not read
// back in a moment. PINs kept the older way (one round of SHA-256) still open
// the door, and are kept the new way the next time their person signs in.
const SCRYPT = { N: 8192, r: 8, p: 1 };
const scryptHex = (pin, salt) => crypto.scryptSync(String(pin), String(salt), 32, SCRYPT).toString('hex');
const sha256Hex = (pin, salt) => crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex');
const sameText = (x, y) => {
  const a = Buffer.from(String(x));
  const b = Buffer.from(String(y));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export function hashPin(pin, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return { salt: s, hash: `s1$${scryptHex(pin, s)}` };
}

/** Kept the older, fast way: to be kept again once the PIN is known. */
export const isOldHash = (hash) => !String(hash || '').startsWith('s1$');

export function verifyPin(pin, salt, hash) {
  const kept = String(hash || '');
  if (kept.startsWith('s1$')) return sameText(scryptHex(pin, salt), kept.slice(3));
  return sameText(sha256Hex(pin, salt), kept);
}

// ---- Session tokens (compact HMAC-signed, stateless) ----
export function signToken(payload, ttlSeconds = 60 * 60 * 12) {
  const body = { ...payload, exp: Date.now() + ttlSeconds * 1000 };
  const json = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET()).update(json).digest('base64url');
  return `${json}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [json, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET()).update(json).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let body;
  try {
    body = JSON.parse(Buffer.from(json, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!body.exp || body.exp < Date.now()) return null;
  return body;
}

// ---- The reports key: a fixed key for a reporting system (Insight) ----
//
// A PIN session lasts 12 hours, so a system that reads the revenue report every
// night cannot hold one. REPORTS_API_KEY is set by hand in Netlify and handed to
// that system; it opens the revenue report (read-only) and nothing else. Unset,
// it opens nothing.
export function isReportsKey(token, env = process.env) {
  const key = String(env.REPORTS_API_KEY || '');
  if (!key || !token || typeof token !== 'string') return false;
  const a = crypto.createHash('sha256').update(token).digest();
  const b = crypto.createHash('sha256').update(key).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---- Permission catalogue (what each access level can toggle) ----
export const PERMISSIONS = {
  acceptOrders: 'Accept new guest orders',
  advanceStatus: 'Move orders forward (cleaning → ready → picked up)',
  reverseStatus: 'Move orders backward (e.g. ready → cleaning)',
  modifyAccepted: 'Edit an order after it has been accepted',
  cancelOrders: 'Cancel / delete orders',
  takePayment: 'Record payments',
  partialPayment: 'Record partial payments (less than the full amount)',
  discount: 'Apply discount codes to orders',
  messageGuests: 'Reply to guest messages',
  viewReports: 'View revenue reports & analytics',
  exportReports: 'Export reports (CSV / PDF)',
  manageCashiers: 'Add/remove cashiers & set access levels',
  manageSettings: 'Change hostel settings (pricing, currency, logo, etc.)',
  linenUse: 'Linen: change beds and towels, restock cupboards, count stock, report damage',
  linenWash: 'Linen: send linen to the wash and receive it back',
  linenCheckout: 'Linen: mark rooms as checked out',
  linenManage: 'Linen: set up rooms and items, add new pieces, write off missing, reports',
};

export const LINEN_PERMS = ['linenUse', 'linenWash', 'linenCheckout', 'linenManage'];

// Admins implicitly have everything.
export function can(user, permission) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return !!(user.permissions && user.permissions[permission]);
}

// Default permissions for a "laundry person": they only move laundry through
// cleaning → ready. No accepting, payments, messaging, reports or settings.
export function defaultLaundryPermissions() {
  return {
    acceptOrders: false,
    advanceStatus: true,
    reverseStatus: false,
    modifyAccepted: false,
    cancelOrders: false,
    takePayment: false,
    discount: false,
    messageGuests: false,
    viewReports: false,
    exportReports: false,
    manageCashiers: false,
    manageSettings: false,
    linenWash: true,
  };
}

// Default permissions for housekeeping: the Linen tab only — change beds and
// towels, restock cupboards, count stock and report damage.
export function defaultHousekeepingPermissions() {
  return {
    acceptOrders: false,
    advanceStatus: false,
    takePayment: false,
    messageGuests: false,
    linenUse: true,
  };
}

// Default permission set for a brand-new cashier (safe, minimal).
export function defaultCashierPermissions() {
  return {
    acceptOrders: true,
    advanceStatus: true,
    reverseStatus: false, // admin-granted only by default
    modifyAccepted: false, // only admins by default — matches the requirement
    cancelOrders: false,
    takePayment: true,
    partialPayment: false, // admin-granted only
    discount: false, // admin-granted only
    messageGuests: true,
    viewReports: false,
    exportReports: false,
    manageCashiers: false,
    manageSettings: false,
    linenCheckout: true, // reception marks rooms as checked out
  };
}

export function newId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}
