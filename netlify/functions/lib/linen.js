// Bed linen and towels, tracked piece by piece.
//
// Every sheet, pillowcase and towel has its own code (L00001, L00002 …) printed
// on a QR label. A piece is always in exactly one state:
//
//   clean    — folded, in the storeroom or a room's cupboard (loc)
//   in_use   — on a bed, or in a room's bathroom (room + bed; bed null = towels)
//   soiled   — taken off, waiting to go to the wash
//   washing  — in a wash batch
//   missing  — expected somewhere and not found; stays here until found or written off
//   retired  — out of stock for good: damaged, worn out, lost or charged to a guest
//
// Rooms can also keep their linen in sets (see "Sets" below): one set is the
// room's bed linen and towels together, every piece labelled with the room and
// set number, and the room's wardrobe (its cupboard) holds the clean sets.
//
// The loop is clean → in_use → soiled → washing → clean. A piece only leaves it
// through missing or retired, and every move is written to the log with who did
// it, so the totals always add up and nothing disappears without a name on it.
//
// Everything lives in one document (key "linen"), the same way the rest of the
// app keeps its data: a property has hundreds of pieces, not millions.

import { readJSON, writeJSON } from './store.js';
import { newId } from './auth.js';

const K_LINEN = 'linen';
const LOG_CAP = 5000;

export const PIECE_STATUSES = ['clean', 'in_use', 'soiled', 'washing', 'missing', 'retired'];
export const RETIRE_REASONS = { damaged: 'Damaged', worn: 'Worn out', lost: 'Lost', charged: 'Charged to guest' };
const CATEGORIES = ['bed', 'bath'];

// The defaults follow the room setups in the laundry handbook: double sheets are
// used both on the bed and as the cover sheet; queen and king beds take one big
// sheet with two double sheets as covers; towels depend on the room, not the bed.
export function defaultLinen() {
  return {
    par: 3, // sets per bed / bathroom: one in use, one in the wash, one on the shelf
    bedChangeDays: 3,
    towelChangeDays: 1,
    washAlertHours: 24,
    labelSize: { w: 62, h: 30, margin: 5 }, // mm: the label as cut, and the edge sewn into the linen
    types: [
      // colour: the stripe on the label and the picture on staff screens
      { id: 'dsheet', name: 'Double sheet', category: 'bed', cost: 0, washLife: 200, active: true, color: '#2f6fd6' },
      { id: 'bsheet', name: 'Big sheet', category: 'bed', cost: 0, washLife: 200, active: true, color: '#7a4cc2' },
      { id: 'pcase', name: 'Pillowcase', category: 'bed', cost: 0, washLife: 250, active: true, color: '#d9a400' },
      { id: 'btowel', name: 'Body towel', category: 'bath', cost: 0, washLife: 150, active: true, color: '#1f9d55' },
      { id: 'htowel', name: 'Hand towel', category: 'bath', cost: 0, washLife: 150, active: true, color: '#e2702a' },
      { id: 'ftowel', name: 'Floor towel', category: 'bath', cost: 0, washLife: 150, active: true, color: '#8a5a35' },
    ],
    // Bed sizes are the admin's own list (Setup → "What each bed takes"); each
    // size maps to what one bed of that size takes. Key order is display order.
    bedSets: {
      Single: { dsheet: 2, pcase: 1 },
      Double: { dsheet: 2, pcase: 1 },
      Queen: { bsheet: 1, dsheet: 2, pcase: 2 },
      King: { bsheet: 1, dsheet: 2, pcase: 2 },
    },
    // checkoutAt on a bed: that guest left (dorms check out bed by bed); on the room: the whole room did.
    rooms: [], // { name, cupboard, beds: [{ id, label, size, state, changedAt, checkoutAt }], towels: {typeId: n}, towelsState, towelsChangedAt, checkoutAt }
    pieces: [], // { code, typeId, status, loc, room, bed, washes, cost, supplier, addedAt, statusAt, batchId, missingFrom, retiredReason, note, set }
    sets: [], // { id, room, n, addedAt } — a room's bed linen and towels, kept together
    batches: [], // { id, number, sentAt, sentBy, codes, status, receivedAt, receivedBy, back, rewash, damaged, missing }
    log: [], // { id, at, by, role, action, detail, codes }
    seq: { piece: 0, batch: 0, set: 0 },
  };
}

export async function getLinen() {
  const d = await readJSON(K_LINEN, null);
  const def = defaultLinen();
  if (!d) return def;
  return { ...def, ...d, seq: { ...def.seq, ...(d.seq || {}) }, bedSets: d.bedSets && Object.keys(d.bedSets).length ? d.bedSets : def.bedSets };
}

async function mutate(fn) {
  const d = await getLinen();
  const result = await fn(d);
  await writeJSON(K_LINEN, d);
  return result === undefined ? d : result;
}

// What staff see: everything except the older log entries.
export async function linenView() {
  const d = await getLinen();
  return { ...d, types: d.types.map((t, i) => ({ ...t, color: t.color || PALETTE[i % PALETTE.length] })), log: d.log.slice(-400) };
}

// Colours for item types that don't have one yet, in the order they were added.
const PALETTE = ['#2f6fd6', '#7a4cc2', '#d9a400', '#1f9d55', '#e2702a', '#8a5a35', '#0e7490', '#be185d', '#4d7c0f', '#475569'];

// ------------------------------------------------------------------- setup ---
export async function saveLinenSetup(patch = {}, actor) {
  return mutate((d) => {
    if (patch.par != null) d.par = clampInt(patch.par, 1, 10, 3);
    if (patch.bedChangeDays != null) d.bedChangeDays = clampInt(patch.bedChangeDays, 1, 60, 3);
    if (patch.towelChangeDays != null) d.towelChangeDays = clampInt(patch.towelChangeDays, 1, 60, 1);
    if (patch.washAlertHours != null) d.washAlertHours = clampInt(patch.washAlertHours, 1, 240, 24);
    if (patch.labelSize && typeof patch.labelSize === 'object') {
      const half = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n * 2) / 2)) : def; };
      const z = patch.labelSize;
      d.labelSize = { w: half(z.w, 25, 194, 62), h: half(z.h, 12, 120, 30), margin: half(z.margin, 0, 20, 5) };
    }

    if (Array.isArray(patch.types)) {
      const seen = new Set();
      const next = patch.types.map((t) => {
        const name = String(t.name || '').trim();
        if (!name) throw httpError(400, 'Every item needs a name.');
        const id = t.id && d.types.some((x) => x.id === t.id) ? t.id : slugId(name, d.types);
        if (seen.has(id)) throw httpError(400, `"${name}" is listed twice.`);
        seen.add(id);
        return {
          id, name,
          category: CATEGORIES.includes(t.category) ? t.category : 'bed',
          cost: Math.max(0, Number(t.cost) || 0),
          washLife: clampInt(t.washLife, 10, 2000, 200),
          active: t.active !== false,
          color: /^#[0-9a-f]{6}$/i.test(String(t.color || '')) ? String(t.color).toLowerCase() : ((d.types.find((x) => x.id === id) || {}).color || PALETTE[seen.size % PALETTE.length]),
        };
      });
      // A type that still has pieces can be hidden, never deleted.
      d.types.forEach((old) => {
        if (!seen.has(old.id) && d.pieces.some((p) => p.typeId === old.id)) {
          next.push({ ...old, active: false });
        }
      });
      d.types = next;
    }
    const typeIds = new Set(d.types.map((t) => t.id));

    // Bed sizes: [{ name, originalName, set }]. A rename carries every bed of
    // that size along; a size still used by a bed can't be removed.
    const renamed = {};
    if (Array.isArray(patch.bedSizes)) {
      if (!patch.bedSizes.length) throw httpError(400, 'Keep at least one bed size.');
      const sets = {};
      patch.bedSizes.forEach((z) => {
        const name = String(z.name || '').trim().slice(0, 40);
        if (!name) throw httpError(400, 'Every bed size needs a name.');
        if (Object.keys(sets).some((k) => k.toLowerCase() === name.toLowerCase())) throw httpError(400, `Bed size "${name}" is listed twice.`);
        sets[name] = cleanSet(z.set || {}, typeIds);
        if (z.originalName && z.originalName !== name && d.bedSets[z.originalName]) renamed[z.originalName] = name;
      });
      d.bedSets = sets;
      d.rooms.forEach((r) => r.beds.forEach((b) => { if (renamed[b.size]) b.size = renamed[b.size]; }));
    } else if (patch.bedSets && typeof patch.bedSets === 'object') {
      Object.keys(d.bedSets).forEach((size) => { if (patch.bedSets[size]) d.bedSets[size] = cleanSet(patch.bedSets[size], typeIds); });
    }
    const sizeOf = (size) => {
      const z = renamed[size] || size;
      if (!d.bedSets[z]) throw httpError(400, `"${size}" isn't one of your bed sizes. Pick a size for every bed.`);
      return z;
    };

    if (Array.isArray(patch.rooms)) {
      const names = new Set();
      const next = patch.rooms.map((r) => {
        const name = String(r.name || '').trim();
        if (!name) throw httpError(400, 'Every room needs a name.');
        if (names.has(name.toLowerCase())) throw httpError(400, `Room "${name}" is listed twice.`);
        names.add(name.toLowerCase());
        const old = d.rooms.find((x) => x.name === (r.originalName || name)) || {};
        const beds = (Array.isArray(r.beds) ? r.beds : []).map((b, i) => {
          const prev = (old.beds || []).find((x) => x.id === b.id);
          return {
            id: prev ? prev.id : newId('bed'),
            label: String(b.label || '').trim() || `Bed ${i + 1}`,
            size: sizeOf(b.size),
            state: prev ? prev.state : 'stripped',
            checkoutAt: prev ? prev.checkoutAt || null : null,
            changedAt: prev ? prev.changedAt : null,
            altOnly: !!(r.alt && b.altOnly), // a sofa unless the room is booked the second way
          };
        });
        // A second way the room can be booked (e.g. Double / Triple), with its own towels.
        const alt = r.alt && String(r.alt.name || '').trim() ? {
          name: String(r.alt.name).trim().slice(0, 30),
          mainName: String(r.alt.mainName || '').trim().slice(0, 30) || 'Standard',
          towels: cleanSet(r.alt.towels || {}, typeIds),
        } : null;
        return {
          name,
          cupboard: !!r.cupboard,
          beds,
          towels: cleanSet(r.towels || {}, typeIds),
          alt,
          altOn: !!(alt && old.altOn),
          altAt: alt ? old.altAt || null : null,
          sets: !!old.sets, // switched on under Linen → Sets
          towelsState: old.towelsState || 'stripped',
          towelsChangedAt: old.towelsChangedAt || null,
          checkoutAt: old.checkoutAt || null,
          _from: old.name || null,
        };
      });
      // A room's sets go with it: remove them under Sets first.
      const gone = (d.sets || []).find((x) => !next.some((r) => r._from === x.room));
      if (gone) throw httpError(400, `${gone.room} still has linen sets. Remove them under Linen → Sets before removing the room.`);
      // Pieces in use on a bed that no longer exists, or clean in a cupboard that
      // was switched off, would be stranded — refuse rather than lose track.
      for (const p of d.pieces) {
        if (p.status === 'in_use') {
          const room = next.find((r) => r._from === p.room);
          if (!room || (p.bed && !room.beds.some((b) => b.id === p.bed))) {
            throw httpError(400, `${p.code} is still on ${p.room}${p.bed ? ' ' + bedLabel(d, p.room, p.bed) : ''}. Change that bed before removing it.`);
          }
        }
        if (p.status === 'clean' && p.loc !== 'store') {
          const room = next.find((r) => r._from === p.loc);
          if (!room || !room.cupboard) throw httpError(400, `${p.code} is in the ${p.loc} cupboard. Move it out before removing that cupboard.`);
        }
      }
      // Follow renames.
      for (const r of next) {
        if (r._from && r._from !== r.name) {
          d.pieces.forEach((p) => {
            if (p.room === r._from) p.room = r.name;
            if (p.loc === r._from) p.loc = r.name;
          });
          (d.sets || []).forEach((x) => { if (x.room === r._from) x.room = r.name; });
        }
        delete r._from;
      }
      d.rooms = next;
    }
    for (const r of d.rooms) {
      const b = r.beds.find((x) => !d.bedSets[x.size]);
      if (b) throw httpError(400, `${r.name} ${b.label} is a ${b.size} bed. Change that bed's size before removing the "${b.size}" size.`);
    }
    addLog(d, actor, 'Setup changed', 'Rooms, items or par levels updated');
    return d;
  });
}

// ------------------------------------------------------------- new pieces ---
export async function addPieces({ typeId, qty, cost, supplier, loc = 'store' } = {}, actor) {
  return mutate((d) => {
    const t = d.types.find((x) => x.id === typeId);
    if (!t) throw httpError(400, 'Choose an item type.');
    const n = clampInt(qty, 0, 500, 0);
    if (n < 1) throw httpError(400, 'Quantity must be between 1 and 500.');
    checkLoc(d, loc);
    const unit = cost != null && cost !== '' ? Math.max(0, Number(cost) || 0) : t.cost;
    const at = nowIso();
    const codes = [];
    for (let i = 0; i < n; i++) {
      d.seq.piece += 1;
      const code = 'L' + String(d.seq.piece).padStart(5, '0');
      d.pieces.push({
        code, typeId: t.id, status: 'clean', loc, room: null, bed: null, washes: 0,
        cost: unit, supplier: String(supplier || '').trim(), addedAt: at, statusAt: at,
        batchId: null, missingFrom: null, retiredReason: null, note: '',
      });
      codes.push(code);
    }
    if (unit) t.cost = unit; // the last price paid becomes the reorder price
    addLog(d, actor, 'New stock', `${n} × ${t.name.toLowerCase()} into ${locName(loc)}`, codes);
    return { codes };
  });
}

// ------------------------------------------------- change a bed or towels ---
// Everything currently in the place either comes off (soiled), stays, or is
// reported missing. Then the pieces going on must each be clean.
export async function changePlace({ room, bed = null, off = [], keep = [], on = [] } = {}, actor) {
  return mutate((d) => {
    const r = d.rooms.find((x) => x.name === room);
    if (!r) throw httpError(404, 'Room not found.');
    const b = bed ? r.beds.find((x) => x.id === bed) : null;
    if (bed && !b) throw httpError(404, 'Bed not found.');
    const where = bed ? `${room} ${b.label}` : `${room} towels`;
    if (b && b.altOnly && !r.altOn && codesOf(on).length) throw httpError(400, `${room} ${b.label} is a sofa while the room is booked as ${r.alt ? r.alt.mainName : 'standard'}. Nothing goes on it.`);
    const current = d.pieces.filter((p) => p.status === 'in_use' && p.room === room && (p.bed || null) === (bed || null));
    const curCodes = new Set(current.map((p) => p.code));
    const offC = codesOf(off), keepC = codesOf(keep), onC = codesOf(on);
    for (const c of [...offC, ...keepC]) if (!curCodes.has(c)) throw httpError(400, `${c} isn't recorded on ${where}.`);
    const overlap = offC.find((c) => keepC.includes(c));
    if (overlap) throw httpError(400, `${overlap} can't both come off and stay.`);
    const onPieces = onC.map((c) => {
      const p = pieceOr404(d, c);
      if (curCodes.has(c)) throw httpError(400, `${c} is already on ${where}.`);
      if (!['clean', 'missing'].includes(p.status)) throw httpError(400, `${c} is ${statusWord(p)}. Only clean linen can go on.`);
      return p;
    });
    const at = nowIso();
    const missing = [];
    current.forEach((p) => {
      if (offC.includes(p.code)) setStatus(p, 'soiled', at);
      else if (!keepC.includes(p.code)) { setStatus(p, 'missing', at); p.missingFrom = `Not found on ${where}`; missing.push(p.code); }
    });
    onPieces.forEach((p) => { setStatus(p, 'in_use', at); p.room = room; p.bed = bed || null; });

    const filled = onC.length + keepC.length > 0;
    if (b) { b.state = filled ? 'made' : 'stripped'; if (onC.length) b.changedAt = at; if (onC.length || offC.length) b.checkoutAt = null; }
    else { r.towelsState = filled ? 'made' : 'stripped'; if (onC.length) r.towelsChangedAt = at; }
    if (r.checkoutAt && placesOf(r).every((pl) => pl.changedAt && pl.changedAt >= r.checkoutAt)) r.checkoutAt = null;

    const parts = [];
    if (offC.length) parts.push(`${offC.length} off`);
    if (onC.length) parts.push(`${onC.length} on`);
    if (missing.length) parts.push(`${missing.length} missing`);
    addLog(d, actor, onC.length ? `Changed ${where}` : `Stripped ${where}`, parts.join(', ') || 'No change', [...offC, ...onC, ...missing]);
    return { ok: true, missing };
  });
}

// With a bed: that one guest left (a dorm bed). Without: the whole room.
export async function markCheckout({ room, bed = null } = {}, actor) {
  return mutate((d) => {
    const r = d.rooms.find((x) => x.name === room);
    if (!r) throw httpError(404, 'Room not found.');
    if (bed) {
      const b = r.beds.find((x) => x.id === bed);
      if (!b) throw httpError(404, 'Bed not found.');
      b.checkoutAt = nowIso();
      addLog(d, actor, `Guest left ${room} ${b.label}`, 'Bed due a change');
    } else {
      r.checkoutAt = nowIso();
      addLog(d, actor, `Checked out ${room}`, 'Beds and towels due a change');
    }
    return { ok: true };
  });
}

// Reception says how a room is booked at check-in, e.g. Double or Triple.
export async function setBooking({ room, alt = false } = {}, actor) {
  return mutate((d) => {
    const r = d.rooms.find((x) => x.name === room);
    if (!r) throw httpError(404, 'Room not found.');
    if (!r.alt) throw httpError(400, `${room} has only one way to be booked. Add a second one in Setup.`);
    if (!!r.altOn === !!alt) return { ok: true };
    r.altOn = !!alt; r.altAt = nowIso();
    addLog(d, actor, `${room} booked as ${r.altOn ? r.alt.name : r.alt.mainName}`, r.altOn ? 'Extra bed and towels to make up' : 'Extra bed back to a sofa');
    return { ok: true };
  });
}

// --------------------------------------------------------------- the wash ---
export async function sendToWash({ codes } = {}, actor) {
  return mutate((d) => {
    const list = codesOf(codes);
    if (!list.length) throw httpError(400, 'Choose the pieces going into the wash.');
    const pieces = list.map((c) => {
      const p = pieceOr404(d, c);
      if (p.status !== 'soiled') throw httpError(400, `${c} is ${statusWord(p)}, not in the soiled bin.`);
      return p;
    });
    d.seq.batch += 1;
    const batch = {
      id: newId('wb'), number: 'W-' + String(d.seq.batch).padStart(4, '0'),
      sentAt: nowIso(), sentBy: actorName(actor), codes: list, status: 'washing',
      receivedAt: null, receivedBy: null, back: [], rewash: [], damaged: [], missing: [],
    };
    pieces.forEach((p) => { setStatus(p, 'washing', batch.sentAt); p.batchId = batch.id; });
    d.batches.push(batch);
    addLog(d, actor, `Sent ${batch.number} to wash`, `${list.length} pieces`, list);
    return batch;
  });
}

// Count the batch back. Anything not scanned back, re-wash or damaged is missing.
export async function receiveBatch(id, { back = [], rewash = [], damaged = [], loc = 'store', note = '' } = {}, actor) {
  return mutate((d) => {
    const batch = d.batches.find((b) => b.id === id);
    if (!batch) throw httpError(404, 'Wash batch not found.');
    if (batch.status !== 'washing') throw httpError(400, `${batch.number} has already been received.`);
    checkLoc(d, loc);
    const backC = codesOf(back), rewashC = codesOf(rewash), dmgC = codesOf(damaged);
    const all = [...backC, ...rewashC, ...dmgC];
    const inBatch = new Set(batch.codes);
    for (const c of all) if (!inBatch.has(c)) throw httpError(400, `${c} wasn't sent in ${batch.number}.`);
    if (new Set(all).size !== all.length) throw httpError(400, 'A piece can only be counted once.');
    const at = nowIso();
    const missing = [];
    batch.codes.forEach((c) => {
      const p = d.pieces.find((x) => x.code === c);
      if (!p || p.status !== 'washing' || p.batchId !== batch.id) return; // already found/moved some other way
      // A piece in a set is put away with its set, at the room's wardrobe; not
      // scanning it at the fold doesn't make it missing.
      if (p.set && !all.includes(c)) return;
      p.batchId = null;
      if (backC.includes(c)) { p.washes += 1; setStatus(p, 'clean', at); p.loc = loc; }
      else if (rewashC.includes(c)) { p.washes += 1; setStatus(p, 'soiled', at); }
      else if (dmgC.includes(c)) { p.washes += 1; retire(p, 'damaged', note || `Damaged in ${batch.number}`, at, isManager(actor)); }
      else { setStatus(p, 'missing', at); p.missingFrom = `Short from ${batch.number}`; missing.push(c); }
    });
    Object.assign(batch, {
      status: missing.length ? 'short' : 'received', receivedAt: at, receivedBy: actorName(actor),
      back: backC, rewash: rewashC, damaged: dmgC, missing,
    });
    const parts = [`${backC.length} back clean`];
    if (rewashC.length) parts.push(`${rewashC.length} re-wash`);
    if (dmgC.length) parts.push(`${dmgC.length} damaged`);
    if (missing.length) parts.push(`${missing.length} missing`);
    addLog(d, actor, `Received ${batch.number}`, parts.join(', '), [...all, ...missing]);
    return batch;
  });
}

// ---------------------------------------------------- missing and retired ---
export async function markFound({ codes, as = 'soiled', loc = 'store' } = {}, actor) {
  return mutate((d) => {
    const list = codesOf(codes);
    if (!list.length) throw httpError(400, 'Scan the pieces that were found.');
    if (as === 'clean') checkLoc(d, loc);
    const at = nowIso();
    list.forEach((c) => {
      const p = pieceOr404(d, c);
      if (p.status !== 'missing') throw httpError(400, `${c} isn't missing — it's ${statusWord(p)}.`);
      setStatus(p, as === 'clean' ? 'clean' : 'soiled', at);
      if (as === 'clean') p.loc = loc;
      p.missingFrom = null;
    });
    addLog(d, actor, 'Found missing linen', `${list.length} piece(s), ${as === 'clean' ? 'clean into ' + locName(loc) : 'into the soiled bin'}`, list);
    return { ok: true };
  });
}

// Take pieces out of stock for good. Housekeeping can report damage and wear;
// writing off lost pieces or charging a guest needs the manage permission (the
// route checks that).
export async function retirePieces({ codes, reason, note = '' } = {}, actor) {
  return mutate((d) => {
    if (!RETIRE_REASONS[reason]) throw httpError(400, 'Choose why the pieces are leaving stock.');
    const list = codesOf(codes);
    if (!list.length) throw httpError(400, 'Scan the pieces first.');
    if ((reason === 'lost' || reason === 'charged')) {
      const notMissing = list.map((c) => pieceOr404(d, c)).find((p) => p.status !== 'missing');
      if (notMissing) throw httpError(400, `${notMissing.code} isn't missing. Only missing pieces can be written off as ${RETIRE_REASONS[reason].toLowerCase()}.`);
    }
    const at = nowIso();
    list.forEach((c) => {
      const p = pieceOr404(d, c);
      if (p.status === 'retired') throw httpError(400, `${c} is already out of stock.`);
      if (p.status === 'washing') throw httpError(400, `${c} is in a wash batch. Record it as damaged when the batch is received.`);
      retire(p, reason, String(note || '').trim(), at, reason === 'lost' || reason === 'charged' || isManager(actor));
    });
    addLog(d, actor, RETIRE_REASONS[reason], `${list.length} piece(s)${note ? ' · ' + String(note).trim() : ''}`, list);
    return { ok: true };
  });
}

// A supervisor checks damage reported by staff: confirm it's out of stock, or
// put it back in use (into the soiled bin, to be washed before it goes out).
export async function checkDamaged({ code, usable = false } = {}, actor) {
  return mutate((d) => {
    const p = pieceOr404(d, String(code || '').trim().toUpperCase());
    if (p.status !== 'retired' || p.checked !== false) throw httpError(400, `${p.code} isn't waiting to be checked.`);
    if (usable) {
      setStatus(p, 'soiled', nowIso());
      p.retiredReason = null; p.note = ''; delete p.checked;
      addLog(d, actor, 'Damage checked', `${p.code} is still usable · back to the soiled bin`, [p.code]);
    } else {
      p.checked = true;
      addLog(d, actor, 'Damage checked', `${p.code} confirmed out of stock`, [p.code]);
    }
    return { ok: true };
  });
}

// --------------------------------------------------- storeroom & cupboards ---
export async function moveClean({ codes, to } = {}, actor) {
  return mutate((d) => {
    checkLoc(d, to);
    const list = codesOf(codes);
    if (!list.length) throw httpError(400, 'Choose the pieces to move.');
    list.forEach((c) => {
      const p = pieceOr404(d, c);
      if (p.status !== 'clean') throw httpError(400, `${c} is ${statusWord(p)}. Only clean linen can be moved.`);
      p.loc = to; p.statusAt = nowIso();
    });
    addLog(d, actor, `Moved to ${locName(to)}`, `${list.length} piece(s)`, list);
    return { ok: true };
  });
}

// Scan everything clean at one location. Pieces scanned here are put here
// (whatever the record said); pieces the record expected and nobody scanned
// become missing. A missing piece needs a note.
export async function stockCount({ loc, codes, note = '' } = {}, actor) {
  return mutate((d) => {
    checkLoc(d, loc);
    const seen = codesOf(codes);
    const expected = d.pieces.filter((p) => p.status === 'clean' && p.loc === loc);
    const notFound = expected.filter((p) => !seen.includes(p.code));
    if (notFound.length && !String(note).trim()) throw httpError(400, `${notFound.length} piece(s) weren't scanned. Add a note saying where you looked.`);
    const at = nowIso();
    const moved = [], found = [], corrected = [];
    seen.forEach((c) => {
      const p = pieceOr404(d, c);
      if (p.status === 'retired') throw httpError(400, `${c} was taken out of stock (${RETIRE_REASONS[p.retiredReason] || 'retired'}). Put it aside and tell the manager.`);
      if (p.status === 'clean' && p.loc === loc) return;
      if (p.status === 'clean') moved.push(c);
      else if (p.status === 'missing') found.push(c);
      else corrected.push(`${c} (was ${statusWord(p)})`);
      if (p.batchId) p.batchId = null;
      setStatus(p, 'clean', at); p.loc = loc; p.missingFrom = null;
    });
    notFound.forEach((p) => { setStatus(p, 'missing', at); p.missingFrom = `Not found in ${locName(loc)} count`; });
    const parts = [`${seen.length} counted`];
    if (moved.length) parts.push(`${moved.length} moved here`);
    if (found.length) parts.push(`${found.length} found`);
    if (corrected.length) parts.push(`corrected ${corrected.join(', ')}`);
    if (notFound.length) parts.push(`${notFound.length} missing`);
    if (String(note).trim()) parts.push(String(note).trim());
    addLog(d, actor, `Counted ${locName(loc)}`, parts.join(' · '), [...seen, ...notFound.map((p) => p.code)]);
    return { counted: seen.length, moved: moved.length, found: found.length, corrected: corrected.length, missing: notFound.map((p) => p.code) };
  });
}

// ------------------------------------------------------------------- sets ---
// A set is one room's bed linen and towels, kept together: every piece in it
// carries a label with the room, the set number and the set's QR code, so a
// scan of any one piece means the whole set. Clean sets wait in the room's
// wardrobe (its linen cupboard). The flow is:
//
//   take    — scan the wardrobe, take a whole set (or towels only) into the room
//   strip   — scan any dirty piece: everything in the room (or just its towels)
//             goes to laundry's "to clean" list; whatever isn't there is missing
//   wash    — laundry starts cleaning (the usual wash batch)
//   putAway — scan the wardrobe, put the clean set (or part of it) back
//
// Pieces keep their own codes, statuses and wash counts underneath, so stock,
// losses and reports work the same for rooms with sets and rooms without.

// What one set holds: enough for the room at its bigger booking. Every bed,
// the extra (sofa) bed of a room that can be a Triple included, and the larger
// of its two towel sets. Booked the smaller way, the extras wait in the wardrobe.
export function setContents(d, room) {
  const r = typeof room === 'string' ? d.rooms.find((x) => x.name === room) : room;
  const need = {};
  if (!r) return need;
  r.beds.forEach((b) => Object.entries(d.bedSets[b.size] || {}).forEach(([k, n]) => { need[k] = (need[k] || 0) + n; }));
  const towels = { ...(r.towels || {}) };
  Object.entries((r.alt && r.alt.towels) || {}).forEach(([k, n]) => { towels[k] = Math.max(towels[k] || 0, n); });
  Object.entries(towels).forEach(([k, n]) => { need[k] = (need[k] || 0) + n; });
  return need;
}

// Turn sets on for a room and say how many it keeps. Sets are only added or
// taken away at the end, and only a set with nothing in the room or the wash
// can go; its pieces stay in stock as loose pieces.
export async function saveRoomSets({ room, count } = {}, actor) {
  return mutate((d) => {
    const r = d.rooms.find((x) => x.name === room);
    if (!r) throw httpError(404, 'Room not found.');
    const want = clampInt(count, 0, 12, 0);
    if (want && !Object.keys(setContents(d, r)).length) throw httpError(400, `${room} has no beds or towels set up yet. Add them under Setup first.`);
    d.sets = d.sets || [];
    const mine = d.sets.filter((x) => x.room === room).sort((a, b) => a.n - b.n);
    const added = [], removed = [];
    for (let n = mine.length + 1; n <= want; n++) {
      d.seq.set = (d.seq.set || 0) + 1;
      const s = { id: 'S' + String(d.seq.set).padStart(4, '0'), room, n, addedAt: nowIso() };
      d.sets.push(s); added.push(s);
    }
    for (const s of mine.slice(want).reverse()) {
      const busy = d.pieces.find((p) => p.set === s.id && ['in_use', 'soiled', 'washing'].includes(p.status));
      if (busy) throw httpError(400, `${room} set ${s.n} is ${statusWord(busy)}. Remove it once it's back in the wardrobe.`);
      d.pieces.forEach((p) => { if (p.set === s.id) p.set = null; });
      d.sets = d.sets.filter((x) => x.id !== s.id); removed.push(s);
    }
    r.sets = want > 0;
    if (want) r.cupboard = true; // the wardrobe is the room's linen cupboard
    if (added.length || removed.length) addLog(d, actor, `${room} sets`, `${want} set${want === 1 ? '' : 's'}${added.length ? ` · ${added.length} added` : ''}${removed.length ? ` · ${removed.length} removed` : ''}`);
    return { ok: true, sets: d.sets.filter((x) => x.room === room) };
  });
}

// Fill a set up to what it should hold: with new pieces (made here, ready to
// label) or with clean pieces already in stock (scanned). Either way the set's
// pieces go clean into the room's wardrobe, and the codes come back to print.
export async function fillSet(id, { codes = null } = {}, actor) {
  return mutate((d) => {
    const s = setOr404(d, id);
    const short = setShort(d, s);
    const at = nowIso();
    const out = [];
    if (Array.isArray(codes)) {
      const list = codesOf(codes);
      if (!list.length) throw httpError(400, 'Scan the pieces going into the set.');
      for (const c of list) {
        const p = pieceOr404(d, c);
        if (p.set === s.id) throw httpError(400, `${c} is already in this set.`);
        if (p.status !== 'clean') throw httpError(400, `${c} is ${statusWord(p)}. Only clean pieces can go into a set.`);
        if (!short[p.typeId]) throw httpError(400, `${setName(d, s)} has all its ${lnTypeLower(d, p.typeId)}s.`);
        short[p.typeId]--;
        p.set = s.id; p.loc = s.room; p.statusAt = at;
        out.push(c);
      }
      addLog(d, actor, `Filled ${setName(d, s)}`, `${out.length} piece(s) from stock`, out);
    } else {
      for (const [typeId, n] of Object.entries(short)) {
        const t = d.types.find((x) => x.id === typeId);
        for (let i = 0; i < n; i++) {
          d.seq.piece += 1;
          const code = 'L' + String(d.seq.piece).padStart(5, '0');
          d.pieces.push({
            code, typeId, status: 'clean', loc: s.room, room: null, bed: null, washes: 0,
            cost: t ? t.cost : 0, supplier: '', addedAt: at, statusAt: at,
            batchId: null, missingFrom: null, retiredReason: null, note: '', set: s.id,
          });
          out.push(code);
        }
      }
      if (!out.length) throw httpError(400, `${setName(d, s)} is already full.`);
      addLog(d, actor, `Filled ${setName(d, s)}`, `${out.length} new piece(s)`, out);
    }
    return { codes: out };
  });
}

// Strip a room: everything recorded in it (part "all") or just its towels
// (part "towels") goes to the dirty bin. Codes in `missing` weren't there.
export async function stripRoom({ room, part = 'all', missing = [] } = {}, actor) {
  return mutate((d) => {
    const r = d.rooms.find((x) => x.name === room);
    if (!r) throw httpError(404, 'Room not found.');
    if (!['all', 'towels'].includes(part)) throw httpError(400, 'Strip the whole set or the towels only.');
    const inRoom = d.pieces.filter((p) => p.status === 'in_use' && p.room === room && (part === 'all' || !p.bed));
    if (!inRoom.length) throw httpError(400, part === 'all' ? `Nothing is recorded in ${room}. Take a clean set from the wardrobe.` : `No towels are recorded in ${room}.`);
    const miss = codesOf(missing);
    for (const c of miss) if (!inRoom.some((p) => p.code === c)) throw httpError(400, `${c} isn't recorded in ${room}.`);
    const at = nowIso();
    const off = [];
    inRoom.forEach((p) => {
      if (miss.includes(p.code)) { setStatus(p, 'missing', at); p.missingFrom = `Not there when ${room} was stripped${p.set ? ` (${setName(d, d.sets.find((x) => x.id === p.set))})` : ''}`; }
      else { setStatus(p, 'soiled', at); off.push(p.code); }
    });
    if (part === 'all') r.beds.forEach((b) => { b.state = 'stripped'; b.checkoutAt = null; });
    r.towelsState = 'stripped';
    addLog(d, actor, part === 'all' ? `Stripped ${room}` : `${room} towels off`, `${off.length} to clean${miss.length ? `, ${miss.length} not there` : ''}`, [...off, ...miss]);
    return { ok: true, off, missing: miss };
  });
}

// Take a clean set from the wardrobe into its room: the whole set, or only its
// towels (on a towel day, or when the set's own towels are still in the wash).
// Take a clean set from the wardrobe into its room. part:
//   all    — the whole set, as the room is booked now: the extra bed and the
//            bigger towel set only when it's booked the bigger way (Triple);
//            what isn't needed stays clean in the wardrobe
//   towels — only its towels (a towel day, or the set's own are in the wash)
//   extra  — top up a room already made: the room was booked the bigger way
//            after it was made, so the extra bed and towels come from the set
export async function takeSet({ set, part = 'all' } = {}, actor) {
  return mutate((d) => {
    const s = setOr404(d, set);
    const r = d.rooms.find((x) => x.name === s.room);
    if (!['all', 'towels', 'extra'].includes(part)) throw httpError(400, 'Take the whole set, the towels only, or what the extra bed needs.');
    const need = bookingNeed(d, r);
    const inRoom = d.pieces.filter((p) => p.status === 'in_use' && p.room === s.room);
    const mine = d.pieces.filter((p) => p.set === s.id && (part !== 'towels' || isBath(d, p)));
    const pool = mine.filter((p) => p.status === 'clean');
    if (part === 'all' && mine.some((p) => ['in_use', 'soiled', 'washing'].includes(p.status))) throw httpError(400, `${setName(d, s)} isn't all here. Choose another.`);
    if (!pool.length) throw httpError(400, `${setName(d, s)}${part === 'towels' ? ' towels' : ''} isn't in the wardrobe. Choose another.`);
    if (part === 'all' && inRoom.length) throw httpError(400, `${s.room} hasn't been stripped yet. Scan any dirty piece first.`);
    if (part === 'towels' && inRoom.some((p) => !p.bed && isBath(d, p))) throw httpError(400, `Towels are still recorded in ${s.room}. Collect them first.`);
    if (part === 'extra' && !inRoom.length) throw httpError(400, `${s.room} isn't made up yet. Take a whole set.`);

    // What each place still lacks, by item.
    const lack = (want, have) => { const out = { ...want }; have.forEach((p) => { if (out[p.typeId]) out[p.typeId]--; }); return out; };
    const at = nowIso();
    const placed = [], unmet = {};
    const take = (want, bedId) => {
      Object.entries(want).forEach(([typeId, n]) => {
        for (let i = 0; i < n; i++) {
          const k = pool.findIndex((p) => p.typeId === typeId);
          if (k < 0) { unmet[typeId] = (unmet[typeId] || 0) + 1; continue; }
          const [p] = pool.splice(k, 1);
          setStatus(p, 'in_use', at); p.room = s.room; p.bed = bedId; placed.push(p);
        }
      });
    };
    const madeBeds = [];
    if (part !== 'towels') {
      need.beds.forEach((b) => {
        const want = lack(d.bedSets[b.size] || {}, part === 'extra' ? inRoom.filter((p) => p.bed === b.id) : []);
        if (!Object.values(want).some((n) => n > 0)) return;
        const before = placed.length;
        take(want, b.id);
        if (placed.length > before || part === 'all') madeBeds.push(b);
      });
    }
    const towelsWant = lack(need.towels, part === 'extra' ? inRoom.filter((p) => !p.bed && isBath(d, p)) : []);
    const before = placed.length;
    take(towelsWant, null);
    const towelsIn = placed.length > before;
    if (part === 'extra' && !placed.length) {
      throw httpError(400, Object.values(unmet).some((n) => n > 0) ? `${setName(d, s)} has none of what ${s.room} still needs. Choose another.` : `${s.room} has everything it needs as it's booked now.`);
    }
    madeBeds.forEach((b) => { b.state = 'made'; b.changedAt = at; b.checkoutAt = null; });
    if (towelsIn) { r.towelsState = 'made'; r.towelsChangedAt = at; }
    if (r.checkoutAt && placesOf(r).every((pl) => pl.changedAt && pl.changedAt >= r.checkoutAt)) r.checkoutAt = null;
    const short = Object.entries(unmet).filter(([, n]) => n > 0).map(([typeId, n]) => ({ typeId, n }));
    const word = { all: 'into the room', towels: 'towels into the room', extra: 'extra bed and towels into the room' }[part];
    addLog(d, actor, `${setName(d, s)} ${word}`, `${placed.length} piece(s)${short.length ? `, ${short.reduce((a, x) => a + x.n, 0)} short` : ''}${pool.length && part === 'all' ? `, ${pool.length} stay in the wardrobe` : ''}`, placed.map((p) => p.code));
    return { ok: true, codes: placed.map((p) => p.code), short, kept: pool.length };
  });
}

// What a room takes as it's booked now: the extra (sofa) bed and the bigger
// towel set only when it's booked the bigger way.
function bookingNeed(d, r) {
  return {
    beds: r.beds.filter((b) => !b.altOnly || r.altOn),
    towels: r.altOn && r.alt ? r.alt.towels || {} : r.towels || {},
  };
}

// Laundry puts a clean set (or the part of it that was washed) back in its
// room's wardrobe. Each piece counts one more wash.
export async function putAwaySet({ set, part = 'all' } = {}, actor) {
  return mutate((d) => {
    const s = setOr404(d, set);
    if (!['all', 'linen', 'towels'].includes(part)) throw httpError(400, 'Put away the whole set, its bed linen or its towels.');
    const list = d.pieces.filter((p) => p.set === s.id && p.status === 'washing' && (part === 'all' || (part === 'towels') === isBath(d, p)));
    if (!list.length) throw httpError(400, `Nothing from ${setName(d, s)} is being cleaned.`);
    const at = nowIso();
    const batches = new Set(list.map((p) => p.batchId).filter(Boolean));
    list.forEach((p) => { p.washes += 1; setStatus(p, 'clean', at); p.loc = s.room; });
    // A wash batch is done once nothing in it is still being washed.
    batches.forEach((bid) => {
      const b = d.batches.find((x) => x.id === bid);
      if (!b) return;
      b.back = [...new Set([...(b.back || []), ...list.filter((p) => b.codes.includes(p.code)).map((p) => p.code)])];
      if (b.status === 'washing' && !d.pieces.some((p) => p.status === 'washing' && p.batchId === bid)) {
        Object.assign(b, { status: (b.missing || []).length ? 'short' : 'received', receivedAt: at, receivedBy: actorName(actor) });
      }
    });
    const word = part === 'towels' ? ' towels' : part === 'linen' ? ' bed linen' : '';
    addLog(d, actor, `${setName(d, s)}${word} into the wardrobe`, `${list.length} piece(s) clean`, list.map((p) => p.code));
    return { ok: true, codes: list.map((p) => p.code), short: setShortList(d, s) };
  });
}

function setOr404(d, id) {
  const s = (d.sets || []).find((x) => x.id === String(id || '').trim().toUpperCase());
  if (!s) throw httpError(404, 'No such set.');
  return s;
}
function setName(d, s) { return s ? `${s.room} set ${s.n}` : 'set'; }
function isBath(d, p) { const t = d.types.find((x) => x.id === p.typeId); return !!t && t.category === 'bath'; }
function lnTypeLower(d, typeId) { const t = d.types.find((x) => x.id === typeId); return (t ? t.name : typeId).toLowerCase(); }
// What a set still lacks, counting only pieces that are in it and not missing or out of stock.
function setShort(d, s) {
  const short = { ...setContents(d, s.room) };
  d.pieces.forEach((p) => { if (p.set === s.id && !['missing', 'retired'].includes(p.status) && short[p.typeId]) short[p.typeId]--; });
  Object.keys(short).forEach((k) => { if (short[k] <= 0) delete short[k]; });
  return short;
}
function setShortList(d, s) { return Object.entries(setShort(d, s)).map(([typeId, n]) => ({ typeId, n })); }

// ------------------------------------------------------------------ reset ---
// Admin only, and only with the word RESET typed. Rooms, items, bed sizes and
// sets are kept either way.
//   clean — every piece still in stock is counted back in clean: set pieces in
//           their room's wardrobe, the rest in the storeroom. Missing pieces
//           count as found; open washes are closed. Codes and wash counts stay.
//   all   — every piece is deleted and numbering starts again at L00001, ready
//           for new labels. Washes go too; the activity log keeps one line.
export async function resetLinen({ mode, confirm } = {}, actor) {
  return mutate((d) => {
    if (!['clean', 'all'].includes(mode)) throw httpError(400, 'Choose how to reset the linen.');
    if (String(confirm || '').trim().toUpperCase() !== 'RESET') throw httpError(400, 'Type RESET to confirm.');
    const at = nowIso();
    const n = d.pieces.filter((p) => p.status !== 'retired').length;
    const wardrobe = new Set((d.sets || []).map((s) => s.id));
    if (mode === 'all') {
      const was = d.pieces.length;
      d.pieces = [];
      d.batches = [];
      d.seq.piece = 0; d.seq.batch = 0;
      addLog(d, actor, 'Linen reset', `All ${was} piece(s) deleted. Numbering starts again at L00001.`);
    } else {
      d.pieces.forEach((p) => {
        if (p.status === 'retired') return;
        const set = p.set && wardrobe.has(p.set) ? d.sets.find((x) => x.id === p.set) : null;
        setStatus(p, 'clean', at);
        p.loc = set && d.rooms.some((r) => r.name === set.room && r.cupboard) ? set.room : 'store';
      });
      d.batches.forEach((b) => { if (b.status === 'washing') Object.assign(b, { status: 'received', receivedAt: at, receivedBy: actorName(actor) }); });
      addLog(d, actor, 'Linen reset', `${n} piece(s) counted back in clean. Open washes closed.`);
    }
    d.rooms.forEach((r) => {
      r.beds.forEach((b) => { b.state = 'stripped'; b.changedAt = null; b.checkoutAt = null; });
      r.towelsState = 'stripped'; r.towelsChangedAt = null; r.checkoutAt = null;
    });
    return { ok: true, mode, pieces: mode === 'all' ? 0 : n };
  });
}

export async function pieceHistory(code) {
  const d = await getLinen();
  const c = normCode(code);
  const p = d.pieces.find((x) => x.code === c);
  if (!p) throw httpError(404, `No piece with code ${c}.`);
  return { piece: p, history: d.log.filter((l) => (l.codes || []).includes(c)).slice(-100).reverse() };
}

// --------------------------------------------------------------- internals ---
function placesOf(r) {
  const places = r.beds.map((b) => ({ changedAt: b.changedAt }));
  if (Object.keys(r.towels || {}).length) places.push({ changedAt: r.towelsChangedAt });
  return places;
}
function bedLabel(d, room, bedId) {
  const r = d.rooms.find((x) => x.name === room);
  const b = r && r.beds.find((x) => x.id === bedId);
  return b ? b.label : '';
}
function setStatus(p, status, at) {
  p.status = status; p.statusAt = at;
  if (status !== 'in_use') { p.room = null; p.bed = null; }
  if (status !== 'clean') p.loc = null;
  if (status !== 'washing') p.batchId = null;
  if (status !== 'missing') p.missingFrom = null;
}
// checked: false puts the piece on the supervisor's "Needs checking" list.
function retire(p, reason, note, at, checked = true) {
  setStatus(p, 'retired', at);
  p.retiredReason = reason; p.note = note || '';
  if (checked) delete p.checked; else p.checked = false;
}
function isManager(actor) { return !!actor && (actor.role === 'admin' || !!(actor.permissions && actor.permissions.linenManage)); }
function statusWord(p) {
  return {
    clean: `clean in ${locName(p.loc)}`, in_use: `in use in ${p.room}`, soiled: 'in the soiled bin',
    washing: 'in the wash', missing: 'missing', retired: 'out of stock',
  }[p.status] || p.status;
}
function locName(loc) { return loc === 'store' ? 'the storeroom' : `the ${loc} cupboard`; }
function checkLoc(d, loc) {
  if (loc === 'store') return;
  const r = d.rooms.find((x) => x.name === loc);
  if (!r || !r.cupboard) throw httpError(400, 'Choose the storeroom or a room with a cupboard.');
}
function pieceOr404(d, code) {
  const p = d.pieces.find((x) => x.code === code);
  if (!p) throw httpError(404, `No piece with code ${code}.`);
  return p;
}
// "42", "l42" and "L00042" all mean piece L00042.
export function normCode(c) {
  const s = String(c || '').trim().toUpperCase();
  const m = s.match(/^L?0*(\d+)$/);
  return m ? 'L' + m[1].padStart(5, '0') : s;
}
function codesOf(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(normCode).filter(Boolean))];
}
function cleanSet(set, typeIds) {
  const out = {};
  Object.entries(set || {}).forEach(([k, v]) => { const n = clampInt(v, 0, 20, 0); if (n && typeIds.has(k)) out[k] = n; });
  return out;
}
function slugId(name, types) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16) || 'item';
  let id = base, i = 2;
  while (types.some((t) => t.id === id)) id = base + i++;
  return id;
}
function addLog(d, actor, action, detail, codes = []) {
  d.log.push({ id: newId('ll'), at: nowIso(), by: actorName(actor), role: actor?.role || 'system', action, detail, codes });
  if (d.log.length > LOG_CAP) d.log.splice(0, d.log.length - LOG_CAP);
}
function actorName(actor) { return actor?.name || 'system'; }
function clampInt(v, min, max, def) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
function nowIso() { return new Date().toISOString(); }
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
