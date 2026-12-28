// Linen sets: a room's bed linen and towels kept together.
//
// The housekeeper scans the wardrobe to take a set and any one dirty piece to
// strip the room (or just its towels); laundry starts cleaning and puts the set
// back. Underneath, every piece is still tracked on its own.

import { rmSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'laundry-sets-'));
process.env.FORCE_FILE_STORE = '1';
process.env.DATA_DIR = dir;
process.env.SESSION_SECRET = 'sets-secret';
delete process.env.RESEND_API_KEY;

const { handleRequest } = await import('../netlify/functions/api.js');

let pass = 0, fail = 0; const out = [];
const ok = (n, c, x = '') => { if (c) { pass++; out.push(`  ✅ ${n}`); } else { fail++; out.push(`  ❌ ${n} ${x}`); } };
const section = (t) => out.push(`\n▶ ${t}`);
const api = (method, p, opts = {}) => handleRequest({ method, path: p, query: opts.query || {}, body: opts.body || {}, headers: opts.headers || {} });
const H = (t) => ({ authorization: `Bearer ${t}` });

try {
  await api('POST', '/api/setup', { body: { hostelName: 'somewhere nice', adminName: 'Akosua', adminPin: '123412' } });
  const A = H((await api('POST', '/api/auth/pin', { body: { pin: '123412' } })).body.token);
  await api('POST', '/api/cashiers', { headers: A, body: { name: 'Ama', pin: '222222', role: 'housekeeping' } });
  await api('POST', '/api/cashiers', { headers: A, body: { name: 'Kojo', pin: '333333', role: 'laundry' } });
  const hk = H((await api('POST', '/api/auth/pin', { body: { pin: '222222' } })).body.token);
  const ld = H((await api('POST', '/api/auth/pin', { body: { pin: '333333' } })).body.token);
  const doc = async () => (await api('GET', '/api/linen', { headers: A })).body;
  const of = (d, set) => d.pieces.filter((p) => p.set === set);
  const bath = (d, p) => d.types.find((t) => t.id === p.typeId).category === 'bath';

  await api('PUT', '/api/linen/setup', { headers: A, body: { rooms: [
    { name: 'Volta', cupboard: false, beds: [{ label: 'Bed', size: 'Queen' }], towels: { btowel: 2, htowel: 2, ftowel: 1 } },
    { name: 'Dorm', cupboard: false, beds: [{ label: 'Bed 1', size: 'Single' }, { label: 'Bed 2', size: 'Single' }], towels: {} },
  ] } });

  section('Setting up sets');
  let r = await api('POST', '/api/linen/sets', { headers: hk, body: { room: 'Volta', count: 3 } });
  ok('housekeeping cannot set up sets', r.status === 403);
  r = await api('POST', '/api/linen/sets', { headers: A, body: { room: 'Volta', count: 3 } });
  ok('admin gives Volta three sets', r.status === 200 && r.body.sets.length === 3 && r.body.sets.map((s) => s.n).join() === '1,2,3', JSON.stringify(r.body));
  let d = await doc();
  const volta = d.rooms.find((x) => x.name === 'Volta');
  ok('the room now uses sets, and its cupboard is the wardrobe', volta.sets === true && volta.cupboard === true);
  const [s1, s2, s3] = d.sets.map((s) => s.id);
  r = await api('POST', '/api/linen/sets', { headers: A, body: { room: 'Volta', count: 4 } });
  ok('more than two sets is fine', r.body.sets.length === 4);
  r = await api('POST', '/api/linen/sets', { headers: A, body: { room: 'Volta', count: 3 } });
  ok('and an empty set can be taken away again', r.body.sets.length === 3);

  r = await api('POST', `/api/linen/sets/${s1}/fill`, { headers: A, body: {} });
  ok('a set is filled with new pieces: queen bed linen and the room towels', r.status === 201 && r.body.codes.length === 10, JSON.stringify(r.body));
  r = await api('POST', `/api/linen/sets/${s1}/fill`, { headers: A, body: {} });
  ok('a full set cannot be filled again', r.status === 400);
  await api('POST', '/api/linen/pieces', { headers: A, body: { typeId: 'pcase', qty: 3 } });
  d = await doc();
  const loose = d.pieces.filter((p) => !p.set && p.typeId === 'pcase').map((p) => p.code);
  r = await api('POST', `/api/linen/sets/${s2}/fill`, { headers: A, body: { codes: loose } });
  ok('stock already labelled can go into a set, but only as many as it takes', r.status === 400 && /pillowcases/.test(r.body.error), JSON.stringify(r.body));
  r = await api('POST', `/api/linen/sets/${s2}/fill`, { headers: A, body: { codes: loose.slice(0, 2) } });
  ok('two pillowcases from stock go into set 2', r.status === 201 && r.body.codes.length === 2);
  r = await api('POST', `/api/linen/sets/${s2}/fill`, { headers: A, body: {} });
  ok('the rest of set 2 is made new', r.body.codes.length === 8);
  await api('POST', `/api/linen/sets/${s3}/fill`, { headers: A, body: {} });
  d = await doc();
  ok('every set is clean in the Volta wardrobe', [s1, s2, s3].every((s) => of(d, s).length === 10 && of(d, s).every((p) => p.status === 'clean' && p.loc === 'Volta')));

  section('Take a whole set');
  r = await api('POST', '/api/linen/strip', { headers: hk, body: { room: 'Volta' } });
  ok('nothing to strip in an empty room', r.status === 400 && /Take a clean set/.test(r.body.error));
  r = await api('POST', '/api/linen/take', { headers: hk, body: { set: s1 } });
  ok('housekeeping takes set 1', r.status === 200 && r.body.codes.length === 10, JSON.stringify(r.body));
  d = await doc();
  const bed = d.rooms.find((x) => x.name === 'Volta').beds[0];
  ok('bed linen is on the bed, towels in the room', of(d, s1).every((p) => p.status === 'in_use' && p.room === 'Volta' && (bath(d, p) ? p.bed === null : p.bed === bed.id)));
  ok('the bed and towels count as made today', bed.state === 'made' && bed.changedAt && d.rooms.find((x) => x.name === 'Volta').towelsState === 'made');
  r = await api('POST', '/api/linen/take', { headers: hk, body: { set: s2 } });
  ok('a second set cannot go in before the room is stripped', r.status === 400 && /stripped/.test(r.body.error));

  section('Towels only');
  const t1 = of(d, s1).filter((p) => bath(d, p)).map((p) => p.code);
  r = await api('POST', '/api/linen/strip', { headers: hk, body: { room: 'Volta', part: 'towels' } });
  ok('the towels come off, the bed stays made', r.status === 200 && r.body.off.length === 5);
  d = await doc();
  ok('only the towels are in the dirty bin', of(d, s1).filter((p) => p.status === 'soiled').map((p) => p.code).sort().join() === t1.sort().join() && of(d, s1).filter((p) => p.status === 'in_use').length === 5);
  r = await api('POST', '/api/linen/take', { headers: hk, body: { set: s2, part: 'towels' } });
  ok('towels are borrowed from set 2 while set 1 towels are dirty', r.status === 200 && r.body.codes.length === 5);
  d = await doc();
  ok('set 2 bed linen stays in the wardrobe', of(d, s2).filter((p) => p.status === 'clean').length === 5 && of(d, s2).filter((p) => p.status === 'in_use').every((p) => bath(d, p)));
  r = await api('POST', '/api/linen/take', { headers: hk, body: { set: s2 } });
  ok('a split set cannot be taken whole', r.status === 400);

  section('Strip the room, with a piece not there');
  const lostOne = of(d, s2).find((p) => p.typeId === 'htowel').code;
  r = await api('POST', '/api/linen/strip', { headers: hk, body: { room: 'Volta', missing: ['L99999'] } });
  ok('only pieces recorded in the room can be missing', r.status === 400);
  r = await api('POST', '/api/linen/strip', { headers: hk, body: { room: 'Volta', missing: [lostOne] } });
  ok('stripping takes set 1 linen and the borrowed set 2 towels', r.status === 200 && r.body.off.length === 9, JSON.stringify(r.body));
  d = await doc();
  const lp = d.pieces.find((p) => p.code === lostOne);
  ok('the towel that was not there is missing, with the room and set on it', lp.status === 'missing' && /Volta/.test(lp.missingFrom) && /set 2/.test(lp.missingFrom), lp.missingFrom);
  ok('the bed is stripped', d.rooms.find((x) => x.name === 'Volta').beds[0].state === 'stripped');
  r = await api('POST', '/api/linen/take', { headers: hk, body: { set: s3 } });
  ok('set 3 goes in', r.status === 200);

  section('Laundry: to clean, cleaning, back in the wardrobe');
  d = await doc();
  const dirty = d.pieces.filter((p) => p.status === 'soiled').map((p) => p.code);
  ok('everything stripped is waiting to be cleaned', dirty.length === 14, dirty.length);
  r = await api('POST', '/api/linen/wash', { headers: ld, body: { codes: dirty } });
  ok('laundry starts cleaning', r.status === 201);
  const batch = r.body;
  r = await api('POST', '/api/linen/putaway', { headers: hk, body: { set: s1 } });
  ok('housekeeping cannot put sets away', r.status === 403);
  r = await api('POST', '/api/linen/putaway', { headers: ld, body: { set: s2, part: 'towels' } });
  ok('the set 2 towels go back', r.status === 200 && r.body.codes.length === 4 && r.body.short.length === 1, JSON.stringify(r.body));
  d = await doc();
  ok('they are clean in the wardrobe with one more wash', of(d, s2).filter((p) => bath(d, p) && p.status === 'clean').every((p) => p.loc === 'Volta' && p.washes === 1));
  ok('the wash is still open while set 1 is out', d.batches.find((b) => b.id === batch.id).status === 'washing');
  r = await api('POST', '/api/linen/putaway', { headers: ld, body: { set: s1 } });
  ok('set 1 goes back whole', r.status === 200 && r.body.codes.length === 10);
  d = await doc();
  ok('and the wash counts as received', d.batches.find((b) => b.id === batch.id).status === 'received');
  r = await api('POST', '/api/linen/putaway', { headers: ld, body: { set: s1 } });
  ok('nothing left to put away', r.status === 400);
  r = await api('POST', `/api/linen/sets/${s2}/fill`, { headers: A, body: {} });
  ok('the missing towel can be replaced with one new piece', r.status === 201 && r.body.codes.length === 1);

  section('Folding a mixed wash leaves set pieces alone');
  await api('POST', '/api/linen/strip', { headers: hk, body: { room: 'Volta' } });
  await api('POST', '/api/linen/pieces', { headers: A, body: { typeId: 'dsheet', qty: 1 } });
  d = await doc();
  const looseSheet = d.pieces.find((p) => !p.set && p.typeId === 'dsheet').code;
  await api('POST', '/api/linen/change', { headers: hk, body: { room: 'Dorm', bed: d.rooms.find((x) => x.name === 'Dorm').beds[0].id, on: [looseSheet] } });
  await api('POST', '/api/linen/change', { headers: hk, body: { room: 'Dorm', bed: d.rooms.find((x) => x.name === 'Dorm').beds[0].id, off: [looseSheet] } });
  d = await doc();
  const mixed = (await api('POST', '/api/linen/wash', { headers: ld, body: { codes: d.pieces.filter((p) => p.status === 'soiled').map((p) => p.code) } })).body;
  r = await api('POST', `/api/linen/batches/${mixed.id}/receive`, { headers: ld, body: { back: [looseSheet] } });
  d = await doc();
  ok('the loose sheet is folded; set 3 is not marked missing', r.status === 200 && r.body.missing.length === 0 && of(d, s3).every((p) => p.status === 'washing'), JSON.stringify(r.body.missing));
  r = await api('POST', '/api/linen/putaway', { headers: ld, body: { set: s3 } });
  ok('set 3 is put away later', r.status === 200 && r.body.codes.length === 10);

  section('Taking sets away');
  await api('POST', '/api/linen/take', { headers: hk, body: { set: s1 } });
  r = await api('POST', '/api/linen/sets', { headers: A, body: { room: 'Volta', count: 0 } });
  ok('a set in use cannot be removed', r.status === 400 && /set 1/.test(r.body.error), JSON.stringify(r.body));
  r = await api('PUT', '/api/linen/setup', { headers: A, body: { rooms: [{ name: 'Dorm', originalName: 'Dorm', beds: d.rooms.find((x) => x.name === 'Dorm').beds, towels: {} }] } });
  ok('a room with sets cannot be removed', r.status === 400 && /sets/.test(r.body.error), JSON.stringify(r));
  r = await api('PUT', '/api/linen/setup', { headers: A, body: { rooms: [
    { name: 'Volta River', originalName: 'Volta', cupboard: true, beds: d.rooms.find((x) => x.name === 'Volta').beds, towels: { btowel: 2, htowel: 2, ftowel: 1 } },
    { name: 'Dorm', originalName: 'Dorm', beds: d.rooms.find((x) => x.name === 'Dorm').beds, towels: {} },
  ] } });
  d = await doc();
  ok('a rename carries the sets along', r.status === 200 && d.sets.every((s) => s.room === 'Volta River') && d.rooms[0].sets === true, JSON.stringify(r.body).slice(0, 200));

  section('A room that can be a Double or a Triple');
  {
    const rooms = (await doc()).rooms.map((x) => ({ ...x, originalName: x.name }));
    rooms.push({ name: 'Duafe', beds: [{ label: 'Bed', size: 'Double' }, { label: 'Sofa bed', size: 'Single', altOnly: true }],
      towels: { btowel: 2, htowel: 2, ftowel: 1 }, alt: { name: 'Triple', mainName: 'Double', towels: { btowel: 3, htowel: 3, ftowel: 1 } } });
    r = await api('PUT', '/api/linen/setup', { headers: A, body: { rooms } });
    ok('Duafe is set up with a sofa bed for the Triple', r.status === 200, JSON.stringify(r.body).slice(0, 200));
    r = await api('POST', '/api/linen/sets', { headers: A, body: { room: 'Duafe', count: 2 } });
    const [t1, t2] = r.body.sets.map((x) => x.id);
    r = await api('POST', `/api/linen/sets/${t1}/fill`, { headers: A, body: {} });
    ok('a set holds enough for the Triple: both beds and the bigger towel set', r.body.codes.length === 3 + 3 + 7, r.body.codes.length);
    await api('POST', `/api/linen/sets/${t2}/fill`, { headers: A, body: {} });
    r = await api('POST', '/api/linen/take', { headers: hk, body: { set: t1 } });
    d = await doc();
    const duafe = d.rooms.find((x) => x.name === 'Duafe');
    const sofa = duafe.beds.find((b) => b.altOnly);
    ok('booked as a Double, only the double bed and its towels go in', r.status === 200 && r.body.codes.length === 3 + 5 && r.body.kept === 5, JSON.stringify(r.body));
    ok('the sofa bed stays unmade and its linen stays in the wardrobe', sofa.state !== 'made' && of(d, t1).filter((p) => p.status === 'clean').length === 5);
    r = await api('POST', '/api/linen/take', { headers: hk, body: { set: t1, part: 'extra' } });
    ok('nothing extra is needed while it is a Double', r.status === 400 && /everything/.test(r.body.error), JSON.stringify(r.body));
    await api('POST', '/api/linen/booking', { headers: A, body: { room: 'Duafe', alt: true } });
    r = await api('POST', '/api/linen/take', { headers: hk, body: { set: t1, part: 'extra' } });
    d = await doc();
    ok('booked as a Triple: the sofa bed linen and the extra towels come from the same set', r.status === 200 && r.body.codes.length === 3 + 2, JSON.stringify(r.body));
    ok('the sofa bed is made and the whole set is in the room', d.rooms.find((x) => x.name === 'Duafe').beds.find((b) => b.altOnly).state === 'made' && of(d, t1).every((p) => p.status === 'in_use'));
    r = await api('POST', '/api/linen/strip', { headers: hk, body: { room: 'Duafe' } });
    ok('stripping takes everything, extra bed included', r.status === 200 && r.body.off.length === 13);
    r = await api('POST', '/api/linen/take', { headers: hk, body: { set: t2 } });
    ok('still a Triple: the next set goes in whole', r.status === 200 && r.body.codes.length === 13 && r.body.kept === 0, JSON.stringify(r.body));
  }

  section('Label size for sewn-in labels');
  d = await doc();
  ok('labels start at 62 × 30 mm with a 5 mm sewing margin', d.labelSize.w === 62 && d.labelSize.h === 30 && d.labelSize.margin === 5, JSON.stringify(d.labelSize));
  r = await api('PUT', '/api/linen/setup', { headers: hk, body: { labelSize: { w: 90, h: 40, margin: 6 } } });
  ok('housekeeping cannot change the label size', r.status === 403);
  r = await api('PUT', '/api/linen/setup', { headers: A, body: { labelSize: { w: 90.3, h: 40, margin: 6 } } });
  ok('admin saves a size, to the half millimetre', r.status === 200 && r.body.labelSize.w === 90.5 && r.body.labelSize.margin === 6, JSON.stringify(r.body.labelSize));
  r = await api('PUT', '/api/linen/setup', { headers: A, body: { labelSize: { w: 900, h: 2, margin: -3 } } });
  ok('sizes stay within what fits a page', r.body.labelSize.w === 194 && r.body.labelSize.h === 12 && r.body.labelSize.margin === 0, JSON.stringify(r.body.labelSize));

  section('Admin resets the linen');
  r = await api('POST', '/api/linen/reset', { headers: hk, body: { mode: 'clean', confirm: 'RESET' } });
  ok('housekeeping cannot reset', r.status === 403);
  r = await api('POST', '/api/linen/reset', { headers: A, body: { mode: 'clean', confirm: 'yes' } });
  ok('the word RESET is needed', r.status === 400 && /RESET/.test(r.body.error));
  d = await doc();
  const before = d.pieces.filter((p) => p.status !== 'retired').length;
  ok('something is in use or missing before the reset', d.pieces.some((p) => ['in_use', 'missing'].includes(p.status)));
  r = await api('POST', '/api/linen/reset', { headers: A, body: { mode: 'clean', confirm: 'reset' } });
  d = await doc();
  ok('counting back in: every piece is clean, codes kept', r.status === 200 && r.body.pieces === before && d.pieces.every((p) => p.status === 'clean' || p.status === 'retired'), JSON.stringify(r.body));
  ok('set pieces are in their wardrobe, loose ones in the storeroom', d.pieces.filter((p) => p.set).every((p) => p.loc === d.sets.find((x) => x.id === p.set).room) && d.pieces.filter((p) => !p.set).every((p) => p.loc === 'store'));
  ok('wash counts survive', d.pieces.some((p) => p.washes > 0));
  ok('beds show as not made', d.rooms.every((x) => x.beds.every((b) => b.state === 'stripped' && !b.changedAt)));
  r = await api('POST', '/api/linen/take', { headers: hk, body: { set: s1 } });
  ok('and a set can be taken straight away', r.status === 200);
  r = await api('POST', '/api/linen/reset', { headers: A, body: { mode: 'all', confirm: 'RESET' } });
  d = await doc();
  ok('starting again deletes every piece and wash', r.status === 200 && d.pieces.length === 0 && d.batches.length === 0);
  ok('rooms, sets and items are kept', d.rooms.length === 3 && d.sets.length === 5 && d.types.length === 6);
  r = await api('POST', `/api/linen/sets/${s1}/fill`, { headers: A, body: {} });
  ok('numbering starts again at L00001', r.body.codes[0] === 'L00001', JSON.stringify(r.body));
  ok('the log keeps a line about it', d.log.some((l) => l.action === 'Linen reset'));
} catch (err) {
  fail++; out.push(`\n💥 ${err.stack || err}`);
}

console.log(out.join('\n'));
console.log(`\n${'─'.repeat(40)}\n${pass} passed, ${fail} failed`);
rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
