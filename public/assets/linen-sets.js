// Linen sets: a room's bed linen and towels kept together.
//
// Every piece in a set carries a label with the room, the set number, its
// place in the set ("Pillowcase 2 of 2") and the set's QR code, so a scan of
// any one piece means the whole set. Each room's wardrobe (its linen cupboard)
// has a tag of its own. On the staff screens:
//
//   Strip a room       scan any dirty piece → whole set or towels only → tick the pop-up
//   Take clean linen   scan the wardrobe → take a whole set, or towels only
//   Linen to clean     laundry taps what goes into the machine (no scan to receive)
//   Put linen away     scan the wardrobe → tap what is going back in
//
// Admins set rooms up under Linen → Sets. Loaded after linen.js and
// linen-simple.js, and uses their helpers.
'use strict';

// ------------------------------------------------------------------ data ---
function lnSetsOn() { return !!(LN.doc && (LN.doc.sets || []).length); }
function lnSet(id) { return (LN.doc.sets || []).find((s) => s.id === id); }
function lnSetName(s) { return s ? `${s.room} · Set ${s.n}` : ''; }
function lnRoomSets(room) { return (LN.doc.sets || []).filter((s) => s.room === room).sort((a, b) => a.n - b.n); }
function lnBath(p) { return lnType(p.typeId).category === 'bath'; }
function lnLive(p) { return p.status !== 'retired'; }
function lnSetPieces(id) { return LN.doc.pieces.filter((p) => p.set === id && lnLive(p)).sort((a, b) => a.code.localeCompare(b.code)); }
// What one set holds: the room's beds as normally booked, and its towels.
function lnSetContents(room) {
  const r = LN.doc.rooms.find((x) => x.name === room);
  const need = {};
  if (!r) return need;
  r.beds.forEach((b) => Object.entries(LN.doc.bedSets[b.size] || {}).forEach(([k, n]) => { need[k] = (need[k] || 0) + n; }));
  const towels = { ...(r.towels || {}) };
  Object.entries((r.alt && r.alt.towels) || {}).forEach(([k, n]) => { towels[k] = Math.max(towels[k] || 0, n); });
  Object.entries(towels).forEach(([k, n]) => { need[k] = (need[k] || 0) + n; });
  return need;
}
function lnSetSize(room) { return Object.values(lnSetContents(room)).reduce((a, b) => a + b, 0); }
// What the room takes as it's booked now (the sofa bed and bigger towel set only as a Triple).
function lnBookingNeed(room) {
  const r = LN.doc.rooms.find((x) => x.name === room);
  const need = {};
  if (!r) return need;
  r.beds.filter((b) => lnBedActive(r, b)).forEach((b) => Object.entries(LN.doc.bedSets[b.size] || {}).forEach(([k, n]) => { need[k] = (need[k] || 0) + n; }));
  Object.entries(lnRoomTowels(r)).forEach(([k, n]) => { need[k] = (need[k] || 0) + n; });
  return need;
}
// How many pieces a made-up room still lacks for its booking (e.g. it became a Triple).
function lnRoomLacks(room) {
  const here = lnInRoom(room);
  if (!here.length) return 0;
  const left = lnBookingNeed(room);
  here.forEach((p) => { if (left[p.typeId]) left[p.typeId]--; });
  return Object.values(left).reduce((a, n) => a + Math.max(0, n), 0);
}
// "Pillowcase 2 of 2": its place among the set's pieces of that kind.
function lnSetPieceName(p) {
  const name = lnTypeName(p.typeId);
  if (!p.set) return name;
  const s = lnSet(p.set);
  const same = lnSetPieces(p.set).filter((x) => x.typeId === p.typeId);
  const n = Math.max(same.length, (s && lnSetContents(s.room)[p.typeId]) || 0);
  return n > 1 ? `${name} ${same.findIndex((x) => x.code === p.code) + 1} of ${n}` : name;
}
// The set behind a scan: a set label holds "SET:S0001/L00042"; a plain piece code works too.
function lnSetFromScan(text) {
  const m = String(text || '').toUpperCase().match(/SET:(S\d+)/);
  if (m) return lnSet(m[1]) || null;
  const p = lnPiece(lnCode(text));
  return p && p.set ? lnSet(p.set) : null;
}
function lnInRoom(room, towelsOnly) { return LN.doc.pieces.filter((p) => p.status === 'in_use' && p.room === room && (!towelsOnly || (!p.bed && lnBath(p)))); }
// "Bed linen: Set 1 · Towels: Set 2" — what is in the room now.
function lnRoomNow(room) {
  const here = lnInRoom(room);
  const which = (bath) => [...new Set(here.filter((p) => lnBath(p) === bath).map((p) => (p.set ? 'Set ' + lnSet(p.set).n : 'loose')))].join(', ') || 'none';
  return `Bed linen: <b>${esc(which(false))}</b> · Towels: <b>${esc(which(true))}</b>`;
}
// Laundry's lines: one per set and status, a whole set when both its bed linen
// and towels are there together. Pieces not in a set are one line of their own.
function lnSetUnits(status, room) {
  const by = {};
  LN.doc.pieces.filter((p) => p.status === status && (!room || (p.set && lnSet(p.set) && lnSet(p.set).room === room))).forEach((p) => {
    const k = p.set || 'loose';
    (by[k] = by[k] || { set: p.set ? lnSet(p.set) : null, codes: [], bed: false, bath: false, at: '' }).codes.push(p.code);
    by[k][lnBath(p) ? 'bath' : 'bed'] = true;
    if (String(p.statusAt) > by[k].at) by[k].at = p.statusAt || '';
  });
  return Object.entries(by).map(([key, u]) => ({ ...u, key, part: u.bed && u.bath ? 'all' : u.bath ? 'towels' : 'linen' }))
    .sort((a, b) => (a.set ? 0 : 1) - (b.set ? 0 : 1) || (a.set && b.set ? a.set.room.localeCompare(b.set.room) || a.set.n - b.set.n : 0));
}
function lnUnitName(u) {
  if (!u.set) return `Loose pieces · ${u.codes.length}`;
  return lnSetName(u.set) + (u.part === 'all' ? '' : u.part === 'towels' ? ' · towels' : ' · bed linen');
}
function lnSetMissing(id) { return LN.doc.pieces.filter((p) => p.set === id && p.status === 'missing'); }
// Who stripped it, from the log: the latest entry that names one of its pieces.
function lnWhoMoved(codes) {
  const l = [...LN.doc.log].reverse().find((x) => (x.codes || []).some((c) => codes.includes(c)));
  return l ? `${l.by} · ${fmt(l.at)}` : '';
}

// -------------------------------------------------------------- printing ---
// Set labels: the room in Prata on the cream ribbon, the set number big, the
// piece's picture and place in the set, and the set's QR (which also carries
// the piece's own code, so the older piece screens still read it).
function lnPrintSetLabels(codes) {
  const list = codes.map(lnPiece).filter((p) => p && p.set && lnSet(p.set));
  if (!list.length) return alert('These pieces are not in a set.');
  const name = state.settings?.hostelName || '';
  const b = LN_BRAND;
  const labels = list.map((p) => {
    const s = lnSet(p.set);
    return `<div class="l" style="--item:${lnColor(p.typeId)}">
      <img class="qr" src="${lnQr(`SET:${s.id}/${p.code}`, 200)}" alt="">
      <div class="t"><div class="rib prata">${esc(s.room)}</div><div class="no">Set ${s.n}</div>
        <div class="it">${lnPic(p.typeId, 18)}<span>${esc(lnSetPieceName(p))}</span></div>
        <div class="ft"><span class="prata">${esc(name)}</span><span class="cd">No. ${Number(p.code.slice(1))}</span></div></div></div>`;
  }).join('');
  lnPrintWindow('Set labels', `
    .g { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4mm; }
    .l { display: grid; grid-template-columns: 22mm 1fr; gap: 3mm; align-items: center; background: ${b.sandy}; border: .3mm solid ${b.rule}; border-left: 3mm solid var(--item); border-radius: 2mm; padding: 2.5mm 3mm; break-inside: avoid; }
    .qr { width: 22mm; height: 22mm; background: #fff; padding: .8mm; border-radius: 1mm; display: block; }
    .t { min-width: 0; }
    .rib { font-size: 11pt; color: ${b.brown}; line-height: 1.1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .no { font-weight: 500; font-size: 15pt; line-height: 1.05; color: ${b.ink}; }
    .it { display: flex; align-items: center; gap: 1.2mm; font-weight: 400; font-size: 8.5pt; color: #323232; margin-top: .6mm; }
    .ft { display: flex; justify-content: space-between; align-items: baseline; gap: 2mm; margin-top: 1mm; padding-top: 1mm; border-top: .3mm solid ${b.rule}; }
    .ft .prata { font-size: 7.5pt; color: ${b.brown}; white-space: nowrap; }
    .ft .cd { font-size: 6.5pt; color: ${b.grey}; }
  `, `<b>Set labels</b>${list.length} label(s). Every piece in a set shares the set's QR code. Print on wash-proof label stock, or on fabric labels to sew or iron into a corner.`,
  `<div class="g">${labels}</div>`);
}
window.lnPrintSetLabels = lnPrintSetLabels;
window.lnPrintSet = (id) => lnDownloadLabels(lnSetPieces(id).map((p) => p.code));
window.lnPrintRoomSetLabels = (i) => { const r = LN.doc.rooms[i]; lnDownloadLabels(lnRoomSets(r.name).flatMap((s) => lnSetPieces(s.id).map((p) => p.code))); };

// A tag for each room's wardrobe: scanning it opens the wardrobe on the staff screens.
window.lnPrintWardrobeTags = (i) => {
  const rooms = i == null ? LN.doc.rooms.filter((r) => r.sets) : [LN.doc.rooms[i]];
  if (!rooms.length) return alert('No room uses sets yet.');
  const logo = state.settings?.logoDataUrl || '';
  const name = state.settings?.hostelName || '';
  const b = LN_BRAND;
  const cards = rooms.map((r) => `<div class="c">
      <div class="top">${logo ? `<img class="logo" src="${logo}" alt="${esc(name)}">` : `<div class="word prata">${esc(name)}</div>`}</div>
      <div class="rib prata">${esc(r.name)}<small>Linen wardrobe</small></div>
      <img class="qr" src="${lnQr('WARD:' + r.name, 320)}" alt="">
      <div class="how">Scan to take a set, or to put one back</div>
      <div class="foot"><span>${lnRoomSets(r.name).length} sets</span><span class="prata">${esc(name)}</span></div>
    </div>`).join('');
  lnPrintWindow('Wardrobe tags', `
    .g { display: flex; flex-wrap: wrap; gap: 6mm; }
    .c { width: calc(50% - 3mm); background: #fff; border: .4mm solid ${b.rule}; border-radius: 4mm; padding: 6mm 0 5mm; text-align: center; break-inside: avoid; display: flex; flex-direction: column; align-items: center; gap: 4mm; overflow: hidden; }
    .top { height: 30mm; display: flex; align-items: center; justify-content: center; }
    .logo { width: 30mm; height: 30mm; object-fit: contain; }
    .word { font-size: 18pt; color: ${b.brown}; }
    .rib { align-self: flex-start; background: ${b.sandy}; color: ${b.ink}; font-size: 24pt; line-height: 1.1; padding: 3mm 14mm 3mm 10mm; border-top: .5mm solid ${b.rule}; border-bottom: .5mm solid ${b.rule};
      clip-path: polygon(0 0, 100% 0, calc(100% - 5mm) 50%, 100% 100%, 0 100%); max-width: 92%; overflow-wrap: anywhere; text-align: left; }
    .rib small { display: block; font-family: Roboto, Arial, sans-serif; font-size: 10pt; color: ${b.grey}; margin-top: 1mm; }
    .qr { width: 50mm; height: 50mm; display: block; }
    .how { font-size: 10.5pt; color: ${b.grey}; }
    .foot { align-self: stretch; margin: 0 8mm; padding-top: 2.5mm; border-top: .4mm solid ${b.sandy}; display: flex; justify-content: space-between; font-size: 8pt; color: ${b.grey}; }
    .foot .prata { color: ${b.brown}; font-size: 9pt; }
  `, '<b>Wardrobe tags</b>Stick one on the door of each room\'s linen wardrobe.', `<div class="g">${cards}</div>`);
};

// ----------------------------------------------------- admin: Linen → Sets ---
const LN_PART_WORD = { clean: 'In wardrobe', in_use: 'In the room', soiled: 'To clean', washing: 'Cleaning', missing: 'Missing' };
const LN_PART_CLS = { clean: 'ln-ok', in_use: 'ln-blue', soiled: 'ln-amber', washing: 'ln-violet', missing: 'ln-bad' };
function lnPartTag(pieces) {
  const live = pieces.filter((p) => p.status !== 'missing');
  if (!pieces.length) return '<span class="muted">—</span>';
  const st = [...new Set(live.map((p) => p.status))];
  const tag = st.length === 1 ? `<span class="ln-tag ${LN_PART_CLS[st[0]] || 'ln-mute'}">${LN_PART_WORD[st[0]] || st[0]}</span>` : st.length ? '<span class="ln-tag ln-mute">Split</span>' : '';
  const miss = pieces.length - live.length;
  return tag + (miss ? ` <span class="ln-tag ln-bad">${miss} missing</span>` : '');
}
function lnSetsTab(v) {
  const rooms = LN.doc.rooms;
  v.innerHTML = `<div class="card">
    <h3 style="margin-top:0">Linen sets</h3>
    <p class="hint">A set is one room's bed linen and towels together. Every piece is labelled with the room, its set number and the set's QR code, and the room's wardrobe gets a tag. Housekeeping then scans any one dirty piece to strip the room (or just its towels), and the wardrobe to take a clean set. Laundry needs no scan to receive: what is stripped goes straight onto its list. Rooms without sets keep working piece by piece.</p>
    <div class="ln-sroom-f" style="margin-bottom:4px"><button class="small" onclick="lnDownloadLabels()">⬇ Download all labels (PDF)</button>${rooms.some((r) => r.sets) ? '<button class="small secondary" onclick="lnDownloadWardrobeTags()">⬇ Download all wardrobe tags (PDF)</button>' : ''}</div>
    ${LN.setMsg ? `<div class="notice info">${LN.setMsg}</div>` : ''}
    ${rooms.length ? rooms.map((r, i) => {
      const sets = lnRoomSets(r.name);
      const size = lnSetSize(r.name);
      const what = Object.entries(lnSetContents(r.name)).map(([k, n]) => `${n} × ${esc(lnTypeName(k).toLowerCase())}`).join(', ');
      return `<div class="ln-sroom">
        <div class="ln-sroom-h"><div><b>${esc(r.name)}</b><div class="muted small">${size ? `${size} pieces a set: ${what}` : 'No beds or towels set up yet'}</div>${r.alt && size ? `<div class="muted small">Enough for a ${esc(r.alt.name || 'bigger booking')}. Booked as a ${esc(r.alt.mainName || 'smaller room')}, the extra bed's linen and towels stay in the wardrobe.</div>` : ''}</div>
          <div class="ln-step"><span class="muted small">Sets</span><button class="secondary small" onclick="lnSetCount(${i},-1)" ${sets.length ? '' : 'disabled'} aria-label="Fewer sets">−</button><b>${sets.length}</b><button class="secondary small" onclick="lnSetCount(${i},1)" ${size ? '' : 'disabled'} aria-label="More sets">+</button></div></div>
        ${sets.length ? `<div class="table-wrap"><table class="data ln-settable"><thead><tr><th>Set</th><th>Bed linen</th><th>Towels</th><th>Pieces</th><th></th></tr></thead><tbody>${sets.map((s) => {
          const ps = lnSetPieces(s.id);
          const have = ps.filter((p) => p.status !== 'missing').length;
          return `<tr><td><b>Set ${s.n}</b></td><td>${lnPartTag(ps.filter((p) => !lnBath(p)))}</td><td>${lnPartTag(ps.filter(lnBath))}</td>
            <td>${have} of ${size}${have < size ? ' <span class="ln-tag ln-amber">Short</span>' : ''}</td>
            <td class="ln-setacts">${have < size ? `<button class="small" onclick="lnSetFill('${s.id}')">Make ${size - have} new</button><button class="secondary small" onclick="lnSetFromStock('${s.id}')">From stock</button>` : ''}${ps.length ? `<button class="secondary small" onclick="lnPrintSet('${s.id}')">Labels</button>` : ''}</td></tr>`;
        }).join('')}</tbody></table></div>
        <div class="ln-sroom-f"><button class="secondary small" onclick="lnPrintRoomSetLabels(${i})">⬇ ${esc(r.name)} labels (PDF)</button><button class="secondary small" onclick="lnPrintWardrobeTags(${i})">Print wardrobe tag</button></div>` : ''}
      </div>`;
    }).join('') : '<p class="muted">Add rooms under Setup first.</p>'}
  </div>`;
}
window.lnSetCount = async (i, step) => {
  const r = LN.doc.rooms[i];
  try { await api('POST', '/linen/sets', { room: r.name, count: lnRoomSets(r.name).length + step }); LN.setMsg = ''; await lnReload(); }
  catch (e) { lnErr(e); }
};
window.lnSetFill = async (id) => {
  try {
    const r = await api('POST', `/linen/sets/${id}/fill`, {});
    await lnReload();
    LN.setMsg = `${r.codes.length} new piece(s) made for ${esc(lnSetName(lnSet(id)))}. <button class="small" onclick="lnDownloadLabels(${esc(JSON.stringify(r.codes))})">Download their labels</button>`;
    lnSetsTab($('#lnView'));
  } catch (e) { lnErr(e); }
};
// Labelled stock into a set: scan each clean piece, then print set labels for them.
window.lnSetFromStock = (id) => { LN.fs = { id, codes: [] }; lnDrawFromStock(); };
function lnDrawFromStock() {
  const f = LN.fs, s = lnSet(f.id);
  const short = { ...lnSetContents(s.room) };
  lnSetPieces(s.id).filter((p) => p.status !== 'missing').forEach((p) => { if (short[p.typeId]) short[p.typeId]--; });
  f.codes.forEach((c) => { const t = lnPiece(c).typeId; if (short[t]) short[t]--; });
  const left = Object.entries(short).filter(([, n]) => n > 0);
  openModal(`
    <button class="ghost small close" onclick="closeModal()">✕</button>
    <h3>Fill ${esc(lnSetName(s))} from stock</h3><div id="fsMsg"></div>
    <p class="hint" style="margin:0 0 8px">Scan clean pieces from the storeroom. ${left.length ? 'Still needed: ' + left.map(([k, n]) => `${n} × ${esc(lnTypeName(k).toLowerCase())}`).join(', ') + '.' : 'The set is full.'}</p>
    ${lnScanField('fsScan')}
    <div class="ln-chips">${f.codes.map((c, i) => `<span class="ln-chip"><b>${c}</b> ${esc(lnTypeName(lnPiece(c).typeId))} <button onclick="LN.fs.codes.splice(${i},1);lnDrawFromStock()" aria-label="Remove">✕</button></span>`).join('')}</div>
    <div class="ln-foot"><span class="muted">${f.codes.length} piece(s)</span><button onclick="lnFromStockSubmit()" ${f.codes.length ? '' : 'disabled'}>Put in the set</button></div>`);
  lnBindScan('fsScan', (code) => {
    const p = lnPiece(code);
    if (!p) return { err: `${code} isn't a known piece.` };
    if (p.set) return { err: `${code} is already in ${lnSetName(lnSet(p.set))}.` };
    if (p.status !== 'clean') return { err: `${code} is ${LN_STATUS[p.status][0].toLowerCase()}. Only clean pieces go into a set.` };
    if (f.codes.includes(code)) return { err: `${code} already scanned.` };
    if (!(short[p.typeId] > 0)) return { err: `The set has all its ${lnTypeName(p.typeId).toLowerCase()}s.` };
    f.codes.push(code); lnDrawFromStock();
    return { ok: `${code} ${lnTypeName(p.typeId)}` };
  });
}
window.lnDrawFromStock = lnDrawFromStock;
window.lnFromStockSubmit = async () => {
  const f = LN.fs;
  try {
    const r = await api('POST', `/linen/sets/${f.id}/fill`, { codes: f.codes });
    closeModal(); await lnReload();
    LN.setMsg = `${r.codes.length} piece(s) put in ${esc(lnSetName(lnSet(f.id)))}. They need set labels now. <button class="small" onclick="lnDownloadLabels(${esc(JSON.stringify(r.codes))})">Download their labels</button>`;
    lnSetsTab($('#lnView'));
  } catch (e) { notice($('#fsMsg'), 'err', e.message); }
};

// ------------------------------------------------------ staff screens: sets ---
LS_SCAN.push('strip', 'ward');
const LS_SET_ICON = {
  strip: '<svg width="46" height="46" viewBox="0 0 48 48" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14h28l-3 26H13z"/><path d="M6 14h36M19 8h10"/></svg>',
};
function lsSetRooms() { return LN.doc.rooms.filter((r) => r.sets); }
function lsRoomIdx(name) { return LN.doc.rooms.findIndex((r) => r.name === name); }
function lsDueIn(room) { return lnPlaces().filter((pl) => pl.room.name === room && lnPlaceDue(pl)); }
function lsRoomButtons(rooms, onclick, sub) {
  return `<div class="ls-rooms">${rooms.map((r) => { const s = sub(r); return `<button class="ls-room ${s.due ? 'due' : ''}" onclick="${onclick}(${lsRoomIdx(r.name)})"><span class="sw" style="background:${lsRoomColor(r.name)}"></span><b>${esc(r.name)}</b><span class="${s.due ? 'flag' : 'sub'}">${s.due ? '● ' : ''}${esc(s.text)}</span></button>`; }).join('')}</div>`;
}
// What a scan means on the set screens. Returns true when handled.
const LS_SET_SCAN = {
  strip(text) {
    const s = lnSetFromScan(text);
    if (!s) {
      const p = lnPiece(lnCode(text));
      return lsFlash(false, p ? p.typeId : null, p ? 'Not in a set' : 'Not one of ours', p ? 'Use "Change a bed" for this one.' : 'Give it to the supervisor.');
    }
    if (!lnInRoom(s.room).length) return lsFlash(false, null, s.room, 'Nothing is recorded in this room. Take a clean set.');
    lsFlash(true, null, s.room, 'What are you changing?');
    lsGo('stripwhat', { room: s.room, ask: [] });
  },
  ward(text) {
    const m = String(text || '').match(/^(?:WARD|ROOM):(.+)$/i);
    const r = m && LN.doc.rooms.find((x) => x.name.toLowerCase() === m[1].trim().toLowerCase());
    if (!r) return lsFlash(false, null, 'Scan the wardrobe tag', 'Or tap the room.');
    lsOpenWard(r);
  },
};
function lsOpenWard(r) {
  if (!r.sets) return lsFlash(false, null, r.name, 'This room has no sets.');
  lsFlash(true, null, `${r.name} wardrobe`, '');
  const way = LS.way || (can('linenUse') && !can('linenWash') ? '' : can('linenWash') && !can('linenUse') ? 'add' : '');
  lsGo(way ? 'ward' + way : 'wardopts', { room: r.name });
}
window.lsPickStrip = (i) => LS_SET_SCAN.strip(lnRoomSets(LN.doc.rooms[i].name).length ? `SET:${lnRoomSets(LN.doc.rooms[i].name)[0].id}` : '');
window.lsPickWard = (i) => lsOpenWard(LN.doc.rooms[i]);
window.lsMiss = (code) => { LS.ask = LS.ask.includes(code) ? LS.ask.filter((c) => c !== code) : [...LS.ask, code]; lsDraw(); };
window.lsSel = (key) => { LS.sel = (LS.sel || []).includes(key) ? LS.sel.filter((k) => k !== key) : [...(LS.sel || []), key]; lsDraw(); };
window.lsStrip = () => lsSend(async () => {
  await api('POST', '/linen/strip', { room: LS.room, part: LS.part, missing: LS.ask });
  await lsReload();
  lsGo('stripdone');
});
window.lsTake = (id, part) => lsSend(async () => {
  const r = await api('POST', '/linen/take', { set: id, part });
  await lsReload();
  lsGo('wardtaken', { picked: id, part, kept: r.kept || 0, ask: (r.short || []).map((x) => x.typeId) });
});
window.lsPutAway = (id, part) => lsSend(async () => {
  const r = await api('POST', '/linen/putaway', { set: id, part });
  await lsReload();
  lsGo('wardadded', { picked: id, part, ask: (r.short || []).map((x) => x.typeId) });
});
window.lsStartCleaning = () => lsSend(async () => {
  const units = lnSetUnits('soiled');
  const codes = units.filter((u) => (LS.sel || []).includes(u.key)).flatMap((u) => u.codes);
  await api('POST', '/linen/wash', { codes });
  await lsReload();
  LS.sel = [];
  lsFlash(true, null, 'Cleaning', `${codes.length} piece${codes.length === 1 ? '' : 's'}`);
  lsDraw();
});

Object.assign(LS_SCREENS, {
  strip() {
    const rooms = lsSetRooms().filter((r) => lnInRoom(r.name).length);
    return {
      top: lsBar('Strip a room', 'lsHome()'),
      body: `${lsListen('Scan the label on any sheet or towel in the room.')}<p class="ls-say">Scan any dirty piece</p>
        ${rooms.length ? `<p class="ls-p">Or tap the room:</p>${lsRoomButtons(rooms, 'lsPickStrip', (r) => { const d = lsDueIn(r.name).length; return { due: d, text: d ? 'Due today' : 'In use' }; })}` : '<p class="ls-p">No room has linen in it. Take a clean set first.</p>'}`,
      foot: lsTypeLink,
    };
  },
  stripwhat() {
    const towels = lnInRoom(LS.room, true).length;
    return {
      top: lsBar(LS.room, "lsGo('strip')"),
      body: `<p class="ls-p">${lnRoomNow(LS.room)}</p><p class="ls-say">What are you changing?</p>`,
      foot: `<button class="ls-big" onclick="lsGo('stripcheck',{part:'all',ask:[]})">Whole set: bed and towels</button>${towels ? `<button class="ls-big alt" onclick="lsGo('stripcheck',{part:'towels',ask:[]})">Towels only</button>` : ''}`,
    };
  },
  stripcheck() {
    const list = lnInRoom(LS.room, LS.part === 'towels').sort((a, b) => lnBath(a) - lnBath(b) || a.typeId.localeCompare(b.typeId) || a.code.localeCompare(b.code));
    const n = list.length - LS.ask.length;
    return {
      top: lsBar(LS.part === 'towels' ? `${LS.room} · towels` : `${LS.room} · whole set`, "lsGo('stripwhat')"),
      body: `${lsListen('Is every piece collected? Tap any piece that is not there.')}<p class="ls-say">Is every piece collected?</p><p class="ls-p">Tap any piece that is not there.</p>
        <div class="ls-slots">${list.map((p) => { const gone = LS.ask.includes(p.code);
          return `<button class="ls-slot ${gone ? 'miss' : 'got'}" onclick="lsMiss('${p.code}')">${lnPic(p.typeId, 44)}<div class="nm">${esc(lnSetPieceName(p))}</div><div class="cd">${gone ? 'Not there' : p.set ? 'Set ' + lnSet(p.set).n : 'Collected'}</div></button>`; }).join('')}</div>`,
      foot: `<button class="ls-big" onclick="lsStrip()">${LS.ask.length ? `Confirm, ${LS.ask.length} not there` : `All ${n} collected`}</button>`,
    };
  },
  stripdone() {
    const all = LS.part === 'all';
    return {
      top: lsBar('', null),
      body: `<div class="ls-done"><div class="ring">${LS_ICON.tick}</div><h3>${esc(LS.room)} ${all ? 'is' : 'towels are'} with laundry</h3>
        <p>It is on laundry's list. Nothing else to scan.${LS.ask.length ? ' The supervisor will look for what was not there.' : ''}</p></div>`,
      foot: `<button class="ls-big" onclick="lsGo('ward',{way:'${all ? 'take' : 'towels'}'})">${all ? 'Take a clean set' : 'Take clean towels'}</button><button class="ls-big alt" onclick="lsHome()">Home</button>`,
    };
  },
  ward() {
    const word = { take: 'Take a clean set', towels: 'Take clean towels', add: 'Put clean linen away' }[LS.way] || 'Wardrobe';
    const rooms = LS.way === 'add' ? lsSetRooms().filter((r) => lnSetUnits('washing', r.name).length) : lsSetRooms();
    return {
      top: lsBar(word, 'lsHome()'),
      body: `${lsListen('Scan the tag on the wardrobe door.')}<p class="ls-say">Scan the wardrobe tag</p>
        ${rooms.length ? `<p class="ls-p">Or tap the room:</p>${lsRoomButtons(rooms, 'lsPickWard', (r) => { const n = LS.way === 'add' ? lnSetUnits('washing', r.name).length : lnRoomSets(r.name).filter((s) => lsSetReady(s, 'all')).length; return { due: 0, text: LS.way === 'add' ? `${n} to put away` : `${n} clean set${n === 1 ? '' : 's'}` }; })}` : '<p class="ls-p">Nothing to put away.</p>'}`,
    };
  },
  wardopts() {
    return {
      top: lsBar(`${LS.room} wardrobe`, "lsGo('ward')"),
      body: `<p class="ls-p">${lnRoomNow(LS.room)}</p><p class="ls-say">What are you doing?</p>`,
      foot: `${can('linenUse') && lnRoomLacks(LS.room) ? `<button class="ls-big" onclick="lsGo('wardextra')">Making up the extra bed</button>` : ''}${can('linenUse') ? `<button class="ls-big ${lnRoomLacks(LS.room) ? 'alt' : ''}" onclick="lsGo('wardtake')">Taking a whole set</button><button class="ls-big alt" onclick="lsGo('wardtowels')">Taking towels only</button>` : ''}${can('linenWash') ? `<button class="ls-big ${can('linenUse') ? 'alt' : ''}" onclick="lsGo('wardadd')">Adding clean linen</button>` : ''}`,
    };
  },
  wardtake() {
    const here = lnInRoom(LS.room);
    const ready = lnRoomSets(LS.room).filter((s) => lsSetReady(s, 'all'));
    return {
      top: lsBar('Which set?', "lsGo('wardopts')"),
      body: `${here.length ? `<div class="notice info">${here.length} piece${here.length === 1 ? ' is' : 's are'} still in ${esc(LS.room)}. Strip the room first.</div>` : ''}
        ${ready.length ? `<div class="ls-rooms">${ready.map((s) => { const miss = lnSetMissing(s.id).length;
          return `<button class="ls-room ${miss ? 'due' : ''}" onclick="lsTake('${s.id}','all')" ${here.length ? 'disabled' : ''}><span class="sw" style="background:${lsRoomColor(s.room)}"></span><b>Set ${s.n}</b><span class="${miss ? 'flag' : 'sub'}">${miss ? `Short ${miss}` : 'Bed linen and towels'}</span></button>`; }).join('')}</div>`
        : '<p class="ls-say">No whole set in this wardrobe.</p><p class="ls-p">Tell the laundry.</p>'}`,
    };
  },
  wardtowels() {
    const here = lnInRoom(LS.room, true);
    const own = [...new Set(lnInRoom(LS.room).filter((p) => !lnBath(p) && p.set).map((p) => p.set))];
    const ready = lnRoomSets(LS.room).filter((s) => lsSetReady(s, 'towels')).sort((a, b) => own.includes(b.id) - own.includes(a.id) || a.n - b.n);
    return {
      top: lsBar('Whose towels?', "lsGo('wardopts')"),
      body: `${here.length ? `<div class="notice info">Towels are still in ${esc(LS.room)}. Collect them first.</div>` : ''}
        ${ready.length ? `<div class="ls-rooms">${ready.map((s) => `<button class="ls-room" onclick="lsTake('${s.id}','towels')" ${here.length ? 'disabled' : ''}><span class="sw" style="background:${lsRoomColor(s.room)}"></span><b>Set ${s.n} towels</b><span class="${own.includes(s.id) ? 'flag' : 'sub'}">${own.includes(s.id) ? '● Matches the bed' : `Set ${s.n} bed linen stays`}</span></button>`).join('')}</div>
          <p class="ls-p">If the set's own towels are still in the wash, use another set's. They come back together at the next full strip.</p>`
        : '<p class="ls-say">No clean towels in this wardrobe.</p><p class="ls-p">Tell the laundry.</p>'}`,
    };
  },
  wardextra() {
    const r = LN.doc.rooms.find((x) => x.name === LS.room);
    const inUse = [...new Set(lnInRoom(LS.room).filter((p) => p.set).map((p) => p.set))];
    const ready = lnRoomSets(LS.room).filter((s) => lnSetPieces(s.id).some((p) => p.status === 'clean')).sort((a, b) => inUse.includes(b.id) - inUse.includes(a.id) || a.n - b.n);
    return {
      top: lsBar('Extra bed', "lsGo('wardopts')"),
      body: `<p class="ls-p">${esc(LS.room)} is booked as ${esc(lnBookedAs(r) || 'bigger')} now and needs ${lnRoomLacks(LS.room)} more piece${lnRoomLacks(LS.room) === 1 ? '' : 's'}.</p><p class="ls-say">Take them from which set?</p>
        ${ready.length ? `<div class="ls-rooms">${ready.map((s) => `<button class="ls-room" onclick="lsTake('${s.id}','extra')"><span class="sw" style="background:${lsRoomColor(s.room)}"></span><b>Set ${s.n}</b><span class="${inUse.includes(s.id) ? 'flag' : 'sub'}">${inUse.includes(s.id) ? '● Same set as the bed' : 'In the wardrobe'}</span></button>`).join('')}</div>`
          : '<p class="ls-p">Nothing clean in this wardrobe. Tell the laundry.</p>'}`,
    };
  },
  wardtaken() {
    const s = lnSet(LS.picked);
    const own = LS.part === 'towels' && !lnInRoom(LS.room).some((p) => !lnBath(p) && p.set === LS.picked);
    return {
      top: lsBar('', null),
      body: `<div class="ls-done"><div class="ring">${LS_ICON.tick}</div><h3>${esc(LS.part === 'towels' ? `Set ${s.n} towels` : LS.part === 'extra' ? 'Extra bed and towels' : `Set ${s.n}`)} in ${esc(s.room)}</h3>
        ${LS.ask.length ? `<p>This set is short: ${LS.ask.map((t) => esc(lnTypeName(t).toLowerCase())).join(', ')}. Laundry has been told.</p>` : own ? `<p>Borrowed from Set ${s.n}. Its bed linen stays in the wardrobe for now.</p>` : LS.kept ? `<p>Make the room up. The extra bed's linen and towels stay in the wardrobe.</p>` : '<p>Make the room up.</p>'}</div>`,
      foot: '<button class="ls-big" onclick="lsHome()">Home</button>',
    };
  },
  wardadd() {
    const units = lnSetUnits('washing', LS.room);
    return {
      top: lsBar('What are you adding?', "lsGo('wardopts')"),
      body: `${lsListen('Sort the clean pieces by the set number on their labels. Then tap the set you are putting away.')}
        ${units.length ? `<div class="ls-rooms">${units.map((u) => `<button class="ls-room" onclick="lsPutAway('${u.set.id}','${u.part}')"><span class="sw" style="background:${lsRoomColor(u.set.room)}"></span><b>${esc(u.part === 'all' ? `Set ${u.set.n}` : `Set ${u.set.n} ${u.part === 'towels' ? 'towels' : 'bed linen'}`)}</b><span class="sub">${u.codes.length} pieces</span></button>`).join('')}</div>`
        : `<p class="ls-say">Nothing from ${esc(LS.room)} is being cleaned.</p>`}`,
    };
  },
  wardadded() {
    const s = lnSet(LS.picked);
    const whole = lnSetPieces(s.id).every((p) => ['clean', 'missing'].includes(p.status));
    return {
      top: lsBar('', null),
      body: `<div class="ls-done"><div class="ring">${LS_ICON.tick}</div><h3>In the ${esc(s.room)} wardrobe</h3>
        <p>${LS.ask.length ? `Set ${s.n} is still short: ${LS.ask.map((t) => esc(lnTypeName(t).toLowerCase())).join(', ')}.` : whole ? `Set ${s.n} is whole again.` : `Set ${s.n} ${LS.part === 'towels' ? 'towels' : LS.part === 'linen' ? 'bed linen' : ''} put away.`}</p></div>`,
      foot: `<button class="ls-big" onclick="lsGo('toclean')">Back to the list</button><button class="ls-big alt" onclick="lsHome()">Home</button>`,
    };
  },
  toclean() {
    const dirty = lnSetUnits('soiled'), cleaning = lnSetUnits('washing');
    const sel = (LS.sel || []).filter((k) => dirty.some((u) => u.key === k));
    LS.sel = sel;
    const row = (u, pick) => { const miss = u.set ? lnSetMissing(u.set.id).length : 0; const on = sel.includes(u.key);
      return `<button class="ls-type-row ${on ? 'on' : ''}" ${pick ? `onclick="lsSel('${u.key}')"` : 'disabled'}><span class="ls-chk">${pick ? (on ? '✓' : '') : ''}</span><span><b>${esc(lnUnitName(u))}</b><small>${pick ? esc(lnWhoMoved(u.codes)) : `${u.codes.length} pieces`}${miss ? ` · ${miss} not there` : ''}</small></span></button>`; };
    return {
      top: lsBar('Linen to clean', 'lsHome()'),
      body: `${lsListen('Tap what is going into the machine, then tap Start cleaning. When it is clean, put each set away at its wardrobe.')}
        <div class="ls-h"><b>To clean</b><span>${dirty.length}</span></div>
        <div class="ls-type-list">${dirty.map((u) => row(u, true)).join('') || '<p class="ls-p">Nothing waiting.</p>'}</div>
        <div class="ls-h"><b>Cleaning</b><span>${cleaning.length}</span></div>
        <div class="ls-type-list">${cleaning.map((u) => row(u, false)).join('') || '<p class="ls-p">Nothing in the machine.</p>'}</div>`,
      foot: `<button class="ls-big" onclick="lsStartCleaning()" ${sel.length ? '' : 'disabled'}>${sel.length ? `Start cleaning (${sel.length})` : 'Tap what goes in the machine'}</button>
        ${cleaning.some((u) => u.set) ? `<button class="ls-big alt" onclick="lsGo('ward',{way:'add'})">Put clean linen away</button>` : ''}`,
    };
  },
});
// A set can go out when everything of that part is clean (missing pieces aside).
function lsSetReady(s, part) {
  const ps = lnSetPieces(s.id).filter((p) => part === 'all' || lnBath(p));
  const live = ps.filter((p) => p.status !== 'missing');
  return live.length > 0 && live.every((p) => p.status === 'clean');
}
// Tiles for the home screen (linen-simple.js asks for them).
function lsSetTiles() {
  const out = [];
  if (!lsSetRooms().length) return out;
  if (can('linenUse')) {
    const due = lsSetRooms().reduce((n, r) => n + (lsDueIn(r.name).length ? 1 : 0), 0);
    out.push(`<button class="ls-tile t-teal" onclick="lsGo('strip',{way:''})"><span class="ic">${LS_SET_ICON.strip}</span><span>Strip a room<small>${due ? `${due} room${due === 1 ? '' : 's'} due` : 'Scan any dirty piece'}</small></span></button>`);
    out.push(`<button class="ls-tile t-blue" onclick="lsGo('ward',{way:''})"><span class="ic">${LS_ICON.cupboard}</span><span>Take clean linen<small>Scan the room wardrobe</small></span></button>`);
  }
  if (can('linenWash')) {
    const n = lnSetUnits('soiled').length, w = lnSetUnits('washing').filter((u) => u.set).length;
    out.push(`<button class="ls-tile t-teal" onclick="lsGo('toclean',{sel:[]})"><span class="ic">${LS_ICON.machine}</span><span>Linen to clean<small>${n ? `${n} waiting` : 'Nothing waiting'}${w ? ` · ${w} cleaning` : ''}</small></span></button>`);
    if (w) out.push(`<button class="ls-tile t-blue" onclick="lsGo('ward',{way:'add'})"><span class="ic">${LS_ICON.cupboard}</span><span>Put clean linen away<small>Scan the room wardrobe</small></span></button>`);
  }
  return out;
}

// ------------------------------------------------------------ PDF downloads ---
// One file with every label, or every wardrobe tag, to keep or send to a label
// printer. Built in the browser with jsPDF and the Prata font (both bundled in
// /assets/vendor, loaded the first time they're needed); text is Helvetica.
let _lnPdf = null;
function lnLoadPdf() {
  if (_lnPdf) return _lnPdf;
  _lnPdf = (async () => {
    if (!window.jspdf) {
      await new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = '/assets/vendor/jspdf.umd.min.js';
        s.onload = res; s.onerror = () => rej(new Error("Couldn't load the PDF maker. Check the connection and try again."));
        document.head.appendChild(s);
      });
    }
    const buf = await (await fetch('/assets/vendor/Prata-Regular.ttf')).arrayBuffer();
    let bin = ''; const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  })().catch((e) => { _lnPdf = null; throw e; });
  return _lnPdf;
}
async function lnNewPdf() {
  const prata = await lnLoadPdf();
  const doc = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4', compress: true });
  doc.addFileToVFS('Prata-Regular.ttf', prata);
  doc.addFont('Prata-Regular.ttf', 'Prata', 'normal');
  return doc;
}
function lnPdfFit(doc, text, maxW) {
  let t = String(text || '');
  if (doc.getTextWidth(t) <= maxW) return t;
  while (t.length > 1 && doc.getTextWidth(t + '...') > maxW) t = t.slice(0, -1);
  return t.trimEnd() + '...';
}
function lnTypeOrder(p) { const i = LN.doc.types.findIndex((t) => t.id === p.typeId); return (lnBath(p) ? 1000 : 0) + (i < 0 ? 999 : i); }
function lnToday() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// Every label, set pieces first (room by room, set by set), then loose pieces.
function lnAllLabelCodes() {
  const live = LN.doc.pieces.filter(lnLive);
  const inSets = (LN.doc.sets || []).slice().sort((a, b) => lsRoomIdx(a.room) - lsRoomIdx(b.room) || a.n - b.n)
    .flatMap((s) => lnSetPieces(s.id).sort((a, b) => lnTypeOrder(a) - lnTypeOrder(b) || a.code.localeCompare(b.code)).map((p) => p.code));
  return [...inSets, ...live.filter((p) => !p.set || !lnSet(p.set)).map((p) => p.code)];
}

// A QR code drawn as squares: sharp at any size and tiny in the file (a
// picture per label made a few hundred labels weigh close to 100 MB).
function lnPdfQr(doc, text, x, y, size) {
  const q = new QRCode(document.createElement('div'), { text, width: 32, height: 32, correctLevel: QRCode.CorrectLevel.M });
  const m = q._oQRCode, n = m.getModuleCount(), cell = size / (n + 2);
  doc.setFillColor('#ffffff'); doc.rect(x, y, size, size, 'F');
  doc.setFillColor(LN_BRAND.brown);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n;) {
      if (!m.isDark(r, c)) { c++; continue; }
      let e = c; while (e < n && m.isDark(r, e)) e++;
      doc.rect(x + (1 + c) * cell, y + (1 + r) * cell, (e - c) * cell + 0.02, cell + 0.02, 'F');
      c = e;
    }
  }
}
// Shrink the text to fit (down to 70% of its size), then shorten it.
function lnPdfFitSize(doc, text, maxW, size) {
  let pt = size;
  doc.setFontSize(pt);
  while (doc.getTextWidth(String(text || '')) > maxW && pt > Math.max(4.5, size * 0.7)) doc.setFontSize(pt -= 0.25);
  return lnPdfFit(doc, text, maxW);
}

// Label size (Linen → Sets, saved for everyone): the label as cut, and the
// margin round its edge that gets sewn into the linen, which the design keeps out of.
const LN_LABEL_DEFAULT = { w: 62, h: 30, margin: 5 };
function lnLabelSize() { return { ...LN_LABEL_DEFAULT, ...(LN.doc.labelSize || {}) }; }
// How labels of a size sit on A4: 8 mm page margins, 3 mm between labels, at most 3 across.
function lnLabelLayout(z, count = 0) {
  const M = 8, G = 3, usableW = 210 - 2 * M, usableH = 297 - 2 * M;
  const cols = Math.min(3, Math.floor((usableW + G) / (z.w + G)));
  const rows = Math.floor((usableH + G) / (z.h + G));
  const safeW = +(z.w - 2 * z.margin).toFixed(1), safeH = +(z.h - 2 * z.margin).toFixed(1);
  const maxFor = (n) => Math.floor(((usableW + G) / n - G) * 2) / 2; // widest label that still fits n across
  let err = '';
  if (cols < 1) err = `A ${z.w} mm label is wider than the page. Make it ${usableW} mm or narrower.`;
  else if (rows < 1) err = `A ${z.h} mm label is taller than the page.`;
  else if (safeW < 24 || safeH < 8) err = `With a ${z.margin} mm sewing margin, a ${z.w} × ${z.h} mm label leaves only ${Math.max(0, safeW)} × ${Math.max(0, safeH)} mm for the design. It needs at least 24 × 8 mm: make the label bigger or the margin smaller.`;
  const per = Math.max(0, cols) * Math.max(0, rows);
  return { M, G, cols, rows, per, pages: per && count ? Math.ceil(count / per) : 0, safeW, safeH, err, max3: maxFor(3), max2: maxFor(2) };
}

// Download: first the size, worked out against the page when the admin presses the button.
window.lnDownloadLabels = (codes) => {
  const list = (codes || lnAllLabelCodes()).filter((c) => lnPiece(c));
  if (!list.length) return toast('No labels to download yet.');
  LN.dl = { codes: list, size: lnLabelSize() };
  lnDrawLabelDialog();
};
function lnLabelSummary() {
  const z = LN.dl.size, L = lnLabelLayout(z, LN.dl.codes.length);
  if (L.err) return `<div class="notice err">${esc(L.err)}</div>`;
  const why = L.cols === 3 ? '' : L.cols === 2 ? ` For 3 across, labels must be ${L.max3} mm wide or less.` : ` For 2 across, labels must be ${L.max2} mm wide or less.`;
  return `<div class="notice info"><b>${L.cols} across × ${L.rows} down</b>: ${L.per} labels on each A4 page, ${L.pages} page${L.pages === 1 ? '' : 's'} for ${LN.dl.codes.length} label${LN.dl.codes.length === 1 ? '' : 's'}. The design fits in ${L.safeW} × ${L.safeH} mm inside the sewing margin.${why}</div>`;
}
function lnDrawLabelDialog() {
  const z = LN.dl.size;
  const f = (k, label, min, max) => `<div><label>${label}</label><input type="number" inputmode="decimal" step="0.5" min="${min}" max="${max}" value="${z[k]}" oninput="LN.dl.size.${k}=+this.value||0;$('#dlSum').innerHTML=lnLabelSummary()"></div>`;
  openModal(`
    <button class="ghost small close" onclick="closeModal()">✕</button>
    <h3>Download labels</h3>
    <p class="hint" style="margin:0 0 8px">Set the size each label is cut to, and how much of its edge is sewn into the linen. Nothing is printed in the sewing margin; a light dashed line shows where to stitch.</p>
    <div class="toolbar">${f('w', 'Width (mm)', 25, 194)}${f('h', 'Height (mm)', 12, 120)}${f('margin', 'Sewing margin (mm)', 0, 20)}</div>
    <div id="dlSum">${lnLabelSummary()}</div>
    <div class="ln-foot"><button class="secondary" onclick="closeModal()">Cancel</button><button onclick="lnDownloadLabelsNow()">Download PDF</button></div>`);
}
window.lnLabelSummary = lnLabelSummary;
window.lnDownloadLabelsNow = async () => {
  const z = { w: +LN.dl.size.w, h: +LN.dl.size.h, margin: +LN.dl.size.margin };
  const L = lnLabelLayout(z, LN.dl.codes.length);
  if (L.err) { $('#dlSum').innerHTML = lnLabelSummary(); return; }
  const was = lnLabelSize();
  if (can('linenManage') && (was.w !== z.w || was.h !== z.h || was.margin !== z.margin)) {
    try { await api('PUT', '/linen/setup', { labelSize: z }); LN.doc.labelSize = z; } catch (e) { notice($('#dlSum'), 'err', e.message); return; }
  }
  closeModal();
  await lnMakeLabelsPdf(LN.dl.codes.map(lnPiece).filter(Boolean), z, L);
};

async function lnMakeLabelsPdf(list, z, L) {
  toast(`Making ${list.length} label${list.length === 1 ? '' : 's'}…`);
  let doc;
  try { doc = await lnNewPdf(); } catch (e) { return toast(e.message); }
  const b = LN_BRAND, name = state.settings?.hostelName || '';
  const m = z.margin, k = Math.min(1.6, L.safeH / 23); // type scales with the room left inside the margin
  list.forEach((p, i) => {
    const at = i % L.per;
    if (i && !at) doc.addPage();
    const x = L.M + (at % L.cols) * (z.w + L.G), y = L.M + Math.floor(at / L.cols) * (z.h + L.G);
    const s = p.set ? lnSet(p.set) : null;
    // The label as cut: cream all over, a fine cut line, and the stitch line in the middle of the margin.
    doc.setFillColor(b.sandy); doc.setDrawColor(b.rule); doc.setLineWidth(0.25); doc.rect(x, y, z.w, z.h, 'FD');
    if (m >= 1) {
      doc.setDrawColor('#cdb998'); doc.setLineWidth(0.2); doc.setLineDashPattern([1.2, 1], 0);
      doc.rect(x + m / 2, y + m / 2, z.w - m, z.h - m, 'S');
      doc.setLineDashPattern([], 0);
    }
    // Everything below stays inside the margin.
    const sx = x + m, sy = y + m, sw = L.safeW, sh = L.safeH;
    const stripe = Math.min(2, sw * 0.06);
    doc.setFillColor(lnColor(p.typeId)); doc.rect(sx, sy, stripe, sh, 'F');
    const q = Math.min(sh, sw * 0.42), qx = sx + stripe + 1;
    lnPdfQr(doc, s ? `SET:${s.id}/${p.code}` : p.code, qx, sy + (sh - q) / 2, q);
    const tx = qx + q + 1.8, tw = sx + sw - tx;
    let ty = sy;
    if (s) {
      doc.setFont('Prata', 'normal'); doc.setTextColor(b.brown);
      doc.text(lnPdfFitSize(doc, s.room, tw, 11 * k), tx, ty += 3.6 * k);
      doc.setFont('helvetica', 'bold'); doc.setTextColor(b.ink);
      doc.text(lnPdfFitSize(doc, `Set ${s.n}`, tw, 15 * k), tx, ty += 5.9 * k);
    } else {
      doc.setFont('helvetica', 'bold'); doc.setTextColor(b.ink);
      doc.text(lnPdfFitSize(doc, `No. ${Number(p.code.slice(1))}`, tw, 17 * k), tx, ty += 6.2 * k);
    }
    const dot = 2.4 * k;
    doc.setFillColor(lnColor(p.typeId)); doc.rect(tx, ty + 1.9 * k, dot, dot, 'F');
    doc.setFont('helvetica', 'normal'); doc.setTextColor('#323232');
    doc.text(lnPdfFitSize(doc, s ? lnSetPieceName(p) : lnTypeName(p.typeId), tw - dot - 1, 8.5 * k), tx + dot + 1, ty += 4.3 * k);
    doc.setDrawColor(b.rule); doc.setLineWidth(0.2); doc.line(tx, sy + sh - 3.2 * k, sx + sw, sy + sh - 3.2 * k);
    const no = s ? `No. ${Number(p.code.slice(1))}` : p.code;
    doc.setFont('helvetica', 'normal'); doc.setTextColor(b.grey); doc.setFontSize(6.5 * k);
    const noW = doc.getTextWidth(no);
    doc.text(no, sx + sw, sy + sh - 0.6 * k, { align: 'right' });
    doc.setFont('Prata', 'normal'); doc.setTextColor(b.brown);
    doc.text(lnPdfFitSize(doc, name, sx + sw - noW - 1.2 - tx, 7.5 * k), tx, sy + sh - 0.6 * k);
  });
  doc.save(`linen-labels-${lnToday()}.pdf`);
}
window.lnDownloadFiltered = () => lnDownloadLabels(lnFilteredCodes());

window.lnDownloadWardrobeTags = async () => {
  const rooms = LN.doc.rooms.filter((r) => r.sets);
  if (!rooms.length) return toast('No room uses sets yet.');
  toast(`Making ${rooms.length} wardrobe tag${rooms.length === 1 ? '' : 's'}…`);
  let doc;
  try { doc = await lnNewPdf(); } catch (e) { return toast(e.message); }
  const b = LN_BRAND, name = state.settings?.hostelName || '', logo = state.settings?.logoDataUrl || '';
  const fmt = (logo.match(/^data:image\/(png|jpe?g)/i) || [])[1];
  let lp = null;
  if (fmt) { try { lp = doc.getImageProperties(logo); } catch { lp = null; } }
  const W = 94, H = 136, G = 6, M = 8;
  rooms.forEach((r, i) => {
    const k = i % 4;
    if (i && !k) doc.addPage();
    const x = M + (k % 2) * (W + G), y = M + Math.floor(k / 2) * (H + G), cx = x + W / 2;
    doc.setDrawColor(b.rule); doc.setLineWidth(0.4); doc.setFillColor('#ffffff'); doc.roundedRect(x, y, W, H, 4, 4, 'FD');
    if (lp) { // the logo as uploaded, never under 2.5 cm across
      const sc = Math.min(30 / lp.width, 30 / lp.height), lw = lp.width * sc, lh = lp.height * sc;
      doc.addImage(logo, fmt.toUpperCase().replace('JPG', 'JPEG'), cx - lw / 2, y + 6 + (30 - lh) / 2, lw, lh);
    } else {
      doc.setFont('Prata', 'normal'); doc.setFontSize(18); doc.setTextColor(b.brown);
      doc.text(lnPdfFit(doc, name, W - 12), cx, y + 24, { align: 'center' });
    }
    // the cream ribbon with a notched end
    doc.setFont('Prata', 'normal'); doc.setFontSize(24);
    const room = lnPdfFit(doc, r.name, W * 0.92 - 26);
    const rw = Math.min(W * 0.92, doc.getTextWidth(room) + 26), ry = y + 40, rh = 18;
    doc.setFillColor(b.sandy);
    doc.lines([[rw, 0], [-5, rh / 2], [5, rh / 2], [-rw, 0]], x, ry, [1, 1], 'F', true);
    doc.setDrawColor(b.rule); doc.setLineWidth(0.5); doc.line(x, ry, x + rw, ry); doc.line(x, ry + rh, x + rw, ry + rh);
    doc.setTextColor(b.ink); doc.text(room, x + 10, ry + 10);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(b.grey); doc.text('Linen wardrobe', x + 10, ry + 15.5);
    lnPdfQr(doc, 'WARD:' + r.name, cx - 25, y + 62, 50);
    doc.setFontSize(10.5); doc.text('Scan to take a set, or to put one back', cx, y + 119, { align: 'center' });
    doc.setDrawColor(b.sandy); doc.setLineWidth(0.4); doc.line(x + 8, y + 124, x + W - 8, y + 124);
    doc.setFontSize(8); doc.text(`${lnRoomSets(r.name).length} sets`, x + 8, y + 129.5);
    doc.setFont('Prata', 'normal'); doc.setFontSize(9); doc.setTextColor(b.brown); doc.text(lnPdfFit(doc, name, W / 2), x + W - 8, y + 129.5, { align: 'right' });
  });
  doc.save(`wardrobe-tags-${lnToday()}.pdf`);
};
