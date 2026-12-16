// Wrong PINs, counted.
//
// The PIN is the whole of the door, so guessing has to be slow. Two limits,
// each over ten minutes: one per address (a phone or tablet that keeps getting
// it wrong), and one for everybody (somebody guessing from many addresses at
// once). Past either, no PIN is tried at all until enough of the ten minutes
// has gone by; a right PIN clears its address. Signing in from the group hub
// does not use a PIN, so an admin is never locked out by somebody else's
// guessing.
//
// How it counts matters as much as what. Every try is written down *before*
// its PIN is looked at, as a mark of its own, and the marks are counted after.
// A hundred guesses sent in the same instant therefore each leave a mark, and
// only the first few find the count still under the limit. One shared number,
// read and then written, would let all hundred through: each would read the
// same count before any had written.

import crypto from 'node:crypto';
import { putMark, listMarks, dropMarks } from './store.js';

const PREFIX = 'pin-tries/';
export const WINDOW_MS = 10 * 60 * 1000;
export const MAX_PER_ADDRESS = 8;
export const MAX_FOR_EVERYBODY = 60;

// A mark's name says when it was made and for which address: <when>.<random>.<address>
const nameOf = (address, now) => `${PREFIX}${Math.floor(now).toString(36).padStart(9, '0')}.${crypto.randomBytes(5).toString('hex')}.${Buffer.from(String(address).slice(0, 64)).toString('base64url')}`;
const readName = (key) => {
  const [when, , who] = key.slice(PREFIX.length).split('.');
  return { key, at: parseInt(when, 36), who: Buffer.from(who || '', 'base64url').toString() };
};

async function marks(now) {
  const all = (await listMarks(PREFIX)).map(readName).filter((m) => Number.isFinite(m.at));
  return { live: all.filter((m) => now - m.at < WINDOW_MS), old: all.filter((m) => now - m.at >= WINDOW_MS) };
}

/** Seconds until `list` is back under `max`, or 0 when it already is. */
function waitOf(list, max, now) {
  if (list.length < max) return 0;
  const times = list.map((m) => m.at).sort((a, b) => a - b);
  // Enough of the oldest have to pass out of the ten minutes to leave room for one more.
  return Math.max(1, Math.ceil((times[list.length - max] + WINDOW_MS - now) / 1000));
}

const waitFor = (live, address, now) => Math.max(
  waitOf(live.filter((m) => m.who === address), MAX_PER_ADDRESS, now),
  waitOf(live, MAX_FOR_EVERYBODY, now),
);

/** The address a request came from, as Netlify gives it. */
export function addressOf(headers = {}) {
  const from = headers || {};
  const h = (name) => from[name] || from[name.toLowerCase()] || '';
  const first = h('x-nf-client-connection-ip') || h('client-ip') || String(h('x-forwarded-for')).split(',')[0];
  return String(first || 'unknown').trim() || 'unknown';
}

/** May this address try a PIN now? Looks only; writes nothing. `retryAfter` is in seconds. */
export async function mayTry(address, now = Date.now()) {
  const wait = waitFor((await marks(now)).live, address, now);
  return wait ? { allowed: false, retryAfter: wait } : { allowed: true };
}

/**
 * Before a PIN is looked at: this try is written down, then the tries counted.
 *
 * Refused when the limit was already reached (nothing is written, so a flood
 * of refused tries leaves nothing behind), or when this try turns out to be
 * one too many among several that arrived together. Allowed otherwise — and
 * if the PIN then proves wrong, the mark simply stays: that is the count.
 */
export async function takeTurn(address, now = Date.now()) {
  const before = await marks(now);
  const wait = waitFor(before.live, address, now);
  if (wait) return { allowed: false, retryAfter: wait };

  const mine = nameOf(address, now);
  await putMark(mine);
  if (before.old.length) await dropMarks(before.old.slice(0, 100).map((m) => m.key)); // tidy what has run out

  const { live } = await marks(now);
  const sameAddress = live.filter((m) => m.who === address);
  if (sameAddress.length > MAX_PER_ADDRESS || live.length > MAX_FOR_EVERYBODY) {
    return { allowed: false, retryAfter: Math.max(1, waitFor(live.filter((m) => m.key !== mine), address, now)) };
  }
  return { allowed: true };
}

/** A wrong PIN written down directly (the tests use this to fill the count). */
export async function countWrong(address, now = Date.now()) {
  await putMark(nameOf(address, now));
}

/** A right PIN: its address starts again from nothing. */
export async function clearAddress(address, now = Date.now()) {
  const { live } = await marks(now);
  await dropMarks(live.filter((m) => m.who === address).map((m) => m.key));
}

/** Every mark gone. */
export async function clearAll() {
  await dropMarks(await listMarks(PREFIX));
}
