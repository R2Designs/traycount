'use strict';
/*
  TrayCount — everything runs in this browser. No server is needed for the AI.

  Recognition (vision.js): DINOv2 compares small squares of the camera picture with the squares
  of your product photos. See vision.js for how it works.

  Saved in this browser (IndexedDB): each product's name, MRP and photos, plus what the model
  learned from the photos. Because the photos themselves are kept, a future model upgrade can
  re-learn your products by itself: no need to add them again.
*/
const D = Vision.D;
const PL = 588;                      // checkout: the tray area (or whole picture) is resized so its long side is this many pixels
const DEFAULTS_VERSION = 1;          // bump when defaults.json changes, so every device picks up new products
const LS_KEY = 'traycount.v2';       // settings (small) live in localStorage; products in IndexedDB

const $ = (s) => document.querySelector(s);
const video = $('#video'), overlay = $('#overlay'), octx = overlay.getContext('2d');
const frameCv = document.createElement('canvas'), fctx = frameCv.getContext('2d', { willReadFrequently: true });

const state = {
  items: [],                         // { id, name, price, photos: [{ side, src, f }], legacyThumb? }
  settings: { match: 0.67, showMask: false, currency: '₹', rois: {} },
  bg: null,                          // background squares of the empty tray (this camera)
};
let stream = null, busy = false, paused = false, camId = '', serverless = false;
let committedSig = null, bankDirty = true;
let mode = 'checkout';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (v) => state.settings.currency + (Math.round(v * 100) / 100).toLocaleString('en-IN');
function setStatus(t) { $('#status').textContent = t; }
function hint(t) { $('#hint').textContent = t || ''; }
let toastT;
function toast(t, ms = 2600) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), ms); }
const uid = () => Math.random().toString(36).slice(2, 10);

// ---------------- storage ----------------
let dbp = null;
function db() {
  return dbp || (dbp = new Promise((ok, no) => {
    const r = indexedDB.open('traycount', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('items', { keyPath: 'id' }); r.result.createObjectStore('bgs'); };
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  }));
}
async function idb(store, fn, rw = false) {
  const d = await db();
  return new Promise((ok, no) => {
    const tx = d.transaction(store, rw ? 'readwrite' : 'readonly'), req = fn(tx.objectStore(store));
    tx.oncomplete = () => ok(req && req.result); tx.onerror = () => no(tx.error);
  });
}
// learned squares are stored as 8-bit numbers (¼ of the size)
function packR(R) {
  const n = R.length / D, q = new Int8Array(R.length), s = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0; for (let d = 0; d < D; d++) m = Math.max(m, Math.abs(R[i * D + d]));
    s[i] = (m || 1) / 127; for (let d = 0; d < D; d++) q[i * D + d] = Math.round(R[i * D + d] / s[i]);
  }
  return { v: Vision.VERSION, q, s };
}
function unpackR(p) { const R = new Float32Array(p.q.length); for (let i = 0; i < p.q.length; i++) R[i] = p.q[i] * p.s[(i / D) | 0]; return R; }
const stored = (it) => ({ id: it.id, name: it.name, price: it.price, legacyThumb: it.legacyThumb || null,
  photos: it.photos.map(({ side, src, f, cam }) => ({ side, src, f, cam: !!cam })) });
async function saveItem(it) {
  try { await idb('items', (s) => s.put(stored(it)), true); }
  catch (e) { toast('Could not save (browser storage full?): ' + e.message, 5000); }
  bankDirty = true; resetBill();
}
async function deleteItem(it) { await idb('items', (s) => s.delete(it.id), true); bankDirty = true; resetBill(); }
function saveSettings() { localStorage.setItem(LS_KEY, JSON.stringify(state.settings)); }

async function load() {
  try { Object.assign(state.settings, JSON.parse(localStorage.getItem(LS_KEY) || '{}')); } catch (e) { console.warn(e); }
  state.items = (await idb('items', (s) => s.getAll())) || [];
  // first run of this version: bring over names and prices from the old version (its photos can't be reused)
  if (!state.items.length && !state.settings.migrated) {
    try {
      const old = JSON.parse(localStorage.getItem('traycount.v1') || 'null');
      if (old) {
        for (const k of ['camId', 'rois', 'currency']) if (old.settings && old.settings[k] != null) state.settings[k] = old.settings[k];
        for (const o of old.items || []) {
          const t = (o.samples || []).find((s) => s.t);
          state.items.push({ id: o.id || uid(), name: o.name, price: +o.price || 0, photos: [], legacyThumb: t ? t.t : null });
        }
      }
    } catch (e) { console.warn(e); }
    state.settings.migrated = true; saveSettings();
    mergeDuplicates();
    for (const it of state.items) await saveItem(it);
  }
  // first visit on this device (or after the bundled list changes): add the bundled products
  if (state.settings.defaultsSeen !== DEFAULTS_VERSION) {
    try { await addDefaults(); state.settings.defaultsSeen = DEFAULTS_VERSION; saveSettings(); }
    catch (e) { console.warn('bundled products not loaded', e); }
  }
}
// Products that ship with the app (defaults.json, same format as Back up). Adds the ones this browser
// doesn't have yet; never touches products already here. Photos are learned later by learnMissing().
async function addDefaults() {
  const r = await fetch('defaults.json', { cache: 'no-cache' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json(), have = new Set(state.items.map((x) => x.id));
  let n = 0;
  for (const o of d.items || []) {
    if (have.has(o.id)) continue;
    const it = { id: o.id, name: o.name, price: +o.price || 0, legacyThumb: null,
      photos: (o.photos || []).map((p) => ({ side: p.side || 'front', src: p.src, cam: !!p.cam })) };
    state.items.push(it); await saveItem(it); n++;
  }
  mergeDuplicates();
  return n;
}
// Products saved twice with the same name and price become one product (photos combined).
function mergeDuplicates() {
  const seen = new Map(), gone = [];
  state.items = state.items.filter((it) => {
    const k = it.name.trim().toLowerCase() + '|' + it.price, first = seen.get(k);
    if (!first) { seen.set(k, it); return true; }
    first.photos = first.photos.concat(it.photos); gone.push(it); return false;
  });
  for (const it of gone) { deleteItem(it); saveItem(seen.get(it.name.trim().toLowerCase() + '|' + it.price)); }
  return gone.length;
}

// ---------------- learning ----------------
const imgFrom = (src) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; });
// n = how many photos the product has: with more photos, fewer squares are kept from each (checkout stays fast)
async function learn(photo, n = 2) {
  const keep = Math.round(Math.min(160, Math.max(60, 320 / n)));
  photo.f = packR((await Vision.learnPhoto(await imgFrom(photo.src), keep, !!photo.cam)).R);
}
// make sure every photo has been learned by the current model (first start after an upgrade: re-learn)
async function learnMissing() {
  const todo = []; for (const it of state.items) for (const p of it.photos) if (!p.f || p.f.v !== Vision.VERSION) todo.push([it, p]);
  for (let i = 0; i < todo.length; i++) {
    setStatus(`Learning your products… ${i + 1}/${todo.length}`);
    try { await learn(todo[i][1], todo[i][0].photos.length); await saveItem(todo[i][0]); } catch (e) { console.warn(e); }
    await sleep(30);                                   // let the browser free memory between photos (phones)
  }
}
function rebuildBank() {
  const groups = [{ id: '__bg', R: state.bg || new Float32Array(D) }];
  for (const it of state.items) {
    const ps = it.photos.filter((p) => p.f && p.f.v === Vision.VERSION); if (!ps.length) continue;
    const parts = ps.map((p) => unpackR(p.f)), R = new Float32Array(parts.reduce((s, x) => s + x.length, 0));
    let o = 0; for (const x of parts) { R.set(x, o); o += x.length; }
    groups.push({ id: it.id, R });
  }
  Vision.setBank(groups); bankDirty = false;
  return groups.length - 1;
}

// ---------------- camera ----------------
async function startCam(deviceId) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  const v = { width: { ideal: 1920 }, height: { ideal: 1080 } };
  if (deviceId) v.deviceId = { exact: deviceId };
  else v.facingMode = { ideal: 'environment' };          // phones: the back camera
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: v });
  camId = stream.getVideoTracks()[0].getSettings().deviceId || '';
  video.srcObject = stream;
  await video.play();
  overlay.width = frameCv.width = video.videoWidth; overlay.height = frameCv.height = video.videoHeight;
  $('.stage').style.setProperty('--ar', video.videoWidth / video.videoHeight);
  // each camera has its own empty-tray picture (MacBook camera and iPhone see the tray differently)
  state.bg = null; bankDirty = true;
  state.bgRec = await idb('bgs', (s) => s.get(camId)).catch(() => null);
  if (Vision.ready) await loadBg();
}
// background squares for this camera + tray area. The empty-tray photo itself is kept, so when you
// change the tray area it is simply learned again (no need to empty the tray).
const roiKey = () => JSON.stringify((state.settings.rois || {})[camId] || null);
async function loadBg() {
  const b = state.bgRec; state.bg = null; bankDirty = true;
  if (!b) return;
  if (b.v === Vision.VERSION && b.roi === roiKey()) { state.bg = unpackR(b); return; }
  if (!b.img) return;                                   // very old calibration: needs a new one
  const R = roiRect();
  state.bg = await Vision.learnBackground(await imgFrom(b.img), PL, R.set ? R : undefined);
  state.bgRec = { ...b, ...packR(state.bg), roi: roiKey() };
  await idb('bgs', (s) => s.put(state.bgRec, camId), true);
}
async function listCams() {
  const sel = $('#camSel');
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  sel.innerHTML = '';
  devs.forEach((d, i) => sel.add(new Option((/iphone/i.test(d.label) ? '📱 ' : '') + (d.label || `Camera ${i + 1}`), d.deviceId)));
  if (camId) sel.value = camId;
  $('#iphoneHelp').hidden = Vision.MOBILE || devs.some((d) => /iphone/i.test(d.label));
  $('#chromeNote').hidden = !(/Chrome\//.test(navigator.userAgent) && /Macintosh/.test(navigator.userAgent));
}
function snap() { fctx.drawImage(video, 0, 0, frameCv.width, frameCv.height); }

// ---------------- checkout ----------------
async function calibrate() {
  if (!video.videoWidth || !Vision.ready) return;
  hint('Calibrating… keep the tray empty');
  snap();
  const R = roiRect();
  state.bg = await Vision.learnBackground(frameCv, PL, R.set ? R : undefined);
  state.bgRec = { ...packR(state.bg), roi: roiKey(), img: frameCv.toDataURL('image/jpeg', 0.9) };
  await idb('bgs', (s) => s.put(state.bgRec, camId), true);
  bankDirty = true; resetBill();
  hint(''); toast('Empty tray saved ✓');
}
// tray area of this camera in frame pixels (whole frame if not set)
function roiRect() {
  const r = (state.settings.rois || {})[camId], W = frameCv.width, H = frameCv.height;
  if (!r) return { x: 0, y: 0, w: W, h: H, set: false };
  return { x: r.x * W, y: r.y * H, w: r.w * W, h: r.h * H, set: true };
}
async function detect() {
  snap();
  if (bankDirty) rebuildBank();
  if (!state.items.some((it) => it.photos.length)) { draw(null); return hint('No products yet. Add them in the "Add stock" tab.'); }
  if (!state.bg) { draw(null); commit([]); return hint('Press "Calibrate empty tray" once, with the tray empty.'); }
  // the tray area is enlarged to PL pixels, so even small products get enough squares
  const R = roiRect();
  const c = Vision.prep(frameCv, PL, R.set ? R : undefined);
  const f = await Vision.features(c), sc = await Vision.score(f);
  const a = Vision.analyse(f, sc, { minTop: state.settings.match });
  const sx = R.w / c.width * 14, sy = R.h / c.height * 14;
  const results = a.found.map((x) => ({
    item: x.id ? state.items.find((it) => it.id === x.id) : null,
    guess: x.guess ? state.items.find((it) => it.id === x.guess) : null,
    box: { x: R.x + x.box.x0 * sx, y: R.y + x.box.y0 * sy, w: (x.box.x1 - x.box.x0 + 1) * sx, h: (x.box.y1 - x.box.y0 + 1) * sy },
  }));
  if (!paused) hint(!R.set ? 'Tip: press "Set tray area" and drag a box around the tray, so hands and the floor are ignored.' : '');
  draw({ results, a, R, sx, sy });
  commit(results);
}
const COLORS = ['#22c55e', '#3b82f6', '#e11d48', '#f59e0b', '#a855f7', '#14b8a6', '#ec4899', '#84cc16'];
function draw(v) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const R = roiRect(), lw = Math.max(2, overlay.width / 500);
  if (R.set) {
    octx.setLineDash([lw * 5, lw * 4]); octx.strokeStyle = 'rgba(255,255,255,.7)'; octx.lineWidth = lw;
    octx.strokeRect(R.x, R.y, R.w, R.h); octx.setLineDash([]);
  }
  if (!v) return;
  if (state.settings.showMask) {               // colour every square by what it looks like
    const { a, sx, sy } = v;
    for (let i = 0; i < a.lab.length; i++) {
      const g = a.lab[i]; if (g === 0) continue;
      octx.fillStyle = g < 0 ? 'rgba(245,158,11,.35)' : COLORS[(g - 1) % COLORS.length] + '55';
      octx.fillRect(R.x + (i % a.gw) * sx, R.y + ((i / a.gw) | 0) * sy, sx, sy);
    }
  }
  const fs = Math.max(14, overlay.width / 60);
  octx.font = `600 ${fs}px -apple-system, sans-serif`;
  const placed = [];                            // label rectangles already drawn
  for (const r of v.results) {
    const c = r.item ? '#22c55e' : '#f59e0b';
    octx.strokeStyle = c; octx.lineWidth = lw * 1.5;
    octx.strokeRect(r.box.x, r.box.y, r.box.w, r.box.h);
  }
  for (const r of v.results) {
    const c = r.item ? '#22c55e' : '#f59e0b';
    const label = r.item ? `${r.item.name} · MRP ${money(r.item.price)}` : `Not recognised${r.guess ? ` (${r.guess.name}?)` : ''}`;
    const tw = octx.measureText(label).width + 12, th = fs + 8;
    let x = Math.min(r.box.x, overlay.width - tw), y = Math.max(0, r.box.y - th);
    // move down until it doesn't cover another label
    for (let k = 0; k < 20 && placed.some((p) => x < p.x + p.w && p.x < x + tw && y < p.y + p.h && p.y < y + th); k++) y += th + 2;
    placed.push({ x, y, w: tw, h: th });
    octx.fillStyle = c; octx.fillRect(x, y, tw, th);
    octx.fillStyle = '#000'; octx.fillText(label, x + 6, y + fs);
  }
}
// ---------------- one final bill ----------------
// A single look can miss a product or see one twice. So the bill is only made final once the tray
// has been STILL for a while: every look while it is still is a vote, and each product's quantity
// is the count most looks agree on. Then the total locks (✓ Final) and stays put until the tray
// is touched again (the picture changes), and counting starts over.
const LOCK_LOOKS = 8;               // at least this many still looks before the bill can lock…
const LOCK_MS = 1800;               // …spread over at least this long
const AGREE = 0.6;                  // every line of the bill must agree with this share of the looks to lock early
const GIVE_UP_MS = 6000;            // still but looks keep disagreeing: lock the best vote after this long
const SURE = 10, SURE_AGREE = 0.8;  // backup: the last 10 looks give the same bill (even if the picture seems to move): lock
const STILL = 4;                    // picture change between two looks above this (and above the camera's own flicker) = hands on the tray
const CHANGED = 6;                  // change since the bill locked above this = the tray changed
const co = { looks: [], recent: [], after: [], mvs: [], since: 0, gray: null, locked: null, lockGray: null, changedN: 0 };
function resetBill() { Object.assign(co, { looks: [], recent: [], after: [], since: 0, locked: null, lockGray: null, changedN: 0 }); committedSig = null; }
// tiny grey picture of the tray area, to see if anything moved. Shrunk smoothly (a straight jump to 32×24 picks
// single pixels, and camera grain then looks like movement), and with the overall brightness taken out
// (the camera keeps adjusting its exposure).
const g1 = document.createElement('canvas'); g1.width = 256; g1.height = 192;
const g1x = g1.getContext('2d', { willReadFrequently: true });
function trayGray() {
  const R = roiRect();
  g1x.imageSmoothingEnabled = true; g1x.imageSmoothingQuality = 'high';
  g1x.drawImage(frameCv, R.x, R.y, R.w, R.h, 0, 0, 256, 192);
  const d = g1x.getImageData(0, 0, 256, 192).data, g = new Float32Array(32 * 24);
  for (let y = 0; y < 192; y++) for (let x = 0; x < 256; x++) {
    const j = (y * 256 + x) * 4;
    g[(y >> 3) * 32 + (x >> 3)] += (0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) / 64;
  }
  let mean = 0; for (const v of g) mean += v; mean /= g.length;
  for (let i = 0; i < g.length; i++) g[i] -= mean;
  return g;
}
const gdiff = (a, b) => { if (!a || !b) return 99; let m = 0; for (let i = 0; i < a.length; i++) m += Math.abs(a[i] - b[i]); return m / a.length; };
function vote(looks) {              // most common count of each product; a tie goes to the latest look
  const mode = (vals) => {
    const n = new Map(); for (const v of vals) n.set(v, (n.get(v) || 0) + 1);
    let best = vals[vals.length - 1]; for (const [v, c] of n) if (c > n.get(best)) best = v;
    return { v: best, agree: n.get(best) / vals.length };
  };
  const lines = []; let total = 0, agree = 1;
  for (const id of new Set(looks.flatMap((h) => [...h.counts.keys()]))) {
    const m = mode(looks.map((h) => h.counts.get(id) || 0)), it = state.items.find((x) => x.id === id);
    agree = Math.min(agree, m.agree);
    if (m.v > 0 && it) { lines.push({ name: it.name, price: it.price, qty: m.v }); total += it.price * m.v; }
  }
  const u = mode(looks.map((h) => h.unk)); agree = Math.min(agree, u.agree);
  lines.sort((a, b) => a.name.localeCompare(b.name));
  return { items: lines, unknown: u.v, total, agree };
}
const sigOf = (v) => JSON.stringify([v.items.map((l) => [l.name, l.qty]), v.unknown]);
function commit(rs) {
  const now = performance.now(), g = trayGray();
  const mv = gdiff(g, co.gray); co.gray = g;
  // how much this camera flickers by itself: the quieter looks of the last few seconds
  if (mv < 99) { co.mvs.push(mv); if (co.mvs.length > 15) co.mvs.shift(); }
  const noise = co.mvs.length >= 5 ? [...co.mvs].sort((x, y) => x - y)[co.mvs.length >> 2] : 0;
  const moving = mv > Math.max(STILL, noise * 3);
  const look = { counts: rs.reduce((m, r) => (r.item && m.set(r.item.id, (m.get(r.item.id) || 0) + 1), m), new Map()),
                 unk: rs.filter((r) => !r.item).length };
  co.recent.push(look); if (co.recent.length > SURE) co.recent.shift();
  co.dbg = `picture change ${mv.toFixed(1)} (still below ${Math.max(STILL, noise * 3).toFixed(1)})`;

  if (co.locked) {                                  // final bill on screen: keep it until the tray changes
    co.after.push(look); if (co.after.length > 6) co.after.shift();
    const changed = gdiff(g, co.lockGray) > Math.max(CHANGED, noise * 4);
    co.changedN = changed ? co.changedN + 1 : 0;
    const v2 = co.after.length >= 6 ? vote(co.after) : null;
    const billChanged = v2 && v2.agree >= SURE_AGREE && sigOf(v2) !== sigOf(co.locked);
    if (co.changedN < 2 && !billChanged) return;   // one odd look (a flicker) doesn't unlock
    co.locked = null; co.lockGray = null; co.after = []; co.looks = []; co.changedN = 0; co.recent = [look];
  }
  if (moving) {
    co.looks = []; co.since = now;
    return showBill(vote(co.recent.slice(-3)), 'moving');
  }
  if (!co.looks.length) co.since = now;
  co.looks.push(look);
  if (co.looks.length > 20) co.looks.shift();      // a sliding window, so an old bad look ages out
  const v = vote(co.looks), held = now - co.since;
  const enough = co.looks.length >= LOCK_LOOKS && held >= LOCK_MS;
  const sure = co.recent.length >= SURE && vote(co.recent);
  if (enough && (v.agree >= AGREE || held >= GIVE_UP_MS)) return lockBill(v, g);
  if (sure && sure.agree >= SURE_AGREE) return lockBill(sure, g);
  showBill(v, 'counting', Math.min(co.looks.length / LOCK_LOOKS, held / LOCK_MS));
}
function lockBill(v, g) { co.locked = v; co.lockGray = g; co.after = []; co.changedN = 0; showBill(v, 'final'); }
// what the bill card shows: 'moving' (hands on the tray), 'counting' (still, collecting looks), 'final' (locked)
function showBill(v, phase, progress = 0) {
  const card = $('.bill');
  card.dataset.phase = phase;
  $('#billState').textContent = phase === 'final' ? '✓ Final total' : phase === 'moving' ? 'Counting… keep the tray still' : 'Counting…';
  $('#billProg').style.width = (phase === 'final' ? 100 : phase === 'moving' ? 0 : Math.round(progress * 100)) + '%';
  $('#billState').title = co.dbg || '';
  if (!v) return;
  const sig = JSON.stringify([v.items, v.unknown, phase === 'final']);
  if (sig === committedSig) return;
  committedSig = sig;
  const bill = { items: v.items, unknown: v.unknown, total: v.total, currency: state.settings.currency, ts: Date.now(), final: phase === 'final' };
  renderBill(bill);
  if (phase === 'final' && !serverless) fetch('api/bill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bill) }).catch(() => {});
}
function renderBill(b) {
  $('#total').textContent = money(b.total);
  const ul = $('#billList'); ul.innerHTML = '';
  for (const l of b.items) { const li = document.createElement('li'); li.innerHTML = `<span></span><span>${money(l.price * l.qty)}</span>`; li.firstChild.textContent = `${l.name} · MRP ${money(l.price)}${l.qty > 1 ? ' × ' + l.qty : ''}`; ul.append(li); }
  if (b.unknown) { const li = document.createElement('li'); li.className = 'unk'; li.innerHTML = `<span>⚠ ${b.unknown} item(s) not recognised</span><span>—</span>`; ul.append(li); }
}
// "Set tray area": drag a box on the camera picture
async function setTrayArea() {
  await pauseLoop();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  hint('Drag a box around the tray (a little bigger than the tray). Click once without dragging to remove the tray area.');
  overlay.classList.add('drawing');
  const pt = (e) => { const b = overlay.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)), y: Math.min(1, Math.max(0, (e.clientY - b.top) / b.height)) }; };
  const r = await new Promise((done) => {
    let a = null;
    overlay.onpointerdown = (e) => { a = pt(e); overlay.setPointerCapture(e.pointerId); };
    overlay.onpointermove = (e) => {
      if (!a) return; const b = pt(e);
      octx.clearRect(0, 0, overlay.width, overlay.height);
      octx.strokeStyle = '#2f7cf6'; octx.lineWidth = Math.max(3, overlay.width / 300);
      octx.strokeRect(Math.min(a.x, b.x) * overlay.width, Math.min(a.y, b.y) * overlay.height, Math.abs(b.x - a.x) * overlay.width, Math.abs(b.y - a.y) * overlay.height);
    };
    overlay.onpointerup = (e) => { const b = pt(e); done(a && { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) }); };
  });
  overlay.onpointerdown = overlay.onpointermove = overlay.onpointerup = null;
  overlay.classList.remove('drawing');
  const rois = { ...(state.settings.rois || {}) };
  if (r && r.w > 0.05 && r.h > 0.05) { rois[camId] = r; toast('Tray area saved ✓'); } else { delete rois[camId]; toast('Tray area removed: the whole picture is used'); }
  state.settings.rois = rois; saveSettings();
  if (state.bgRec) { hint('Learning the empty tray for this area…'); await loadBg(); }
  resetBill(); hint(''); paused = false;
}

async function tick() {
  if (!busy && !paused && Vision.ready && video.readyState >= 2) {
    busy = true;
    try { await (mode === 'checkout' ? detect() : addTick()); } catch (e) { console.error(e); }
    busy = false;
  }
  setTimeout(tick, mode === 'checkout' ? 150 : 300);
}
async function pauseLoop() { paused = true; while (busy) await sleep(20); }

// ---------------- Add stock: guided capture ----------------
// "Add a product" → show the FRONT: the app takes 2–3 small photos by itself, from slightly different
// angles, and says "done" once it knows that side well → the same for the BACK → name + MRP.
// It checks each look: is a product in the box, is it still (not blurry), and is this a new angle?
const SHOT_SIDE = 720;              // stored photos: long side in px, JPEG (about 50 KB each)
const SHOTS_MAX = 3;                // photos per side at most
const NEW_VIEW = 0.82;              // take another photo only if the view is this different from the ones so far
const KNOWN = 0.86;                 // after 2 photos: once what it sees keeps matching this well, the side is done
const MOVE = 10;                    // picture changing more than this between looks = moving, wait
const TURNED = 10;                  // this much change in all since "Front done" = it was turned over
let cap = null;                     // the product being added (null = start screen)
const newCap = (it) => ({ id: it ? it.id : uid(), name: it ? it.name : '', price: it ? it.price : '', replacing: !!it,
  phase: 'front', shots: [], feats: { front: [], back: [] }, lastShot: 0, sideStart: 0, known: 0, holdUntil: 0,
  gray: null, learning: null, learned: 0 });
const SIDE = { front: 'FRONT', back: 'BACK' };
const cat = (arr) => { const R = new Float32Array(arr.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of arr) { R.set(x, o); o += x.length; } return R; };

const grayCv = document.createElement('canvas'); grayCv.width = 32; grayCv.height = 24;
const grayCtx = grayCv.getContext('2d', { willReadFrequently: true });
function motion() {                 // how much the picture changed since the last look (0–255)
  grayCtx.drawImage(frameCv, 0, 0, 32, 24);
  const d = grayCtx.getImageData(0, 0, 32, 24).data, g = new Float32Array(32 * 24);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  let m = 0; if (cap.gray) { for (let i = 0; i < g.length; i++) m += Math.abs(g[i] - cap.gray[i]); m /= g.length; } else m = 99;
  cap.gray = g; return m;
}
function shrink(src, w, h, max = SHOT_SIDE) {
  const k = Math.min(1, max / Math.max(w, h)), c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
function prompt(text, cls = '') { const el = $('#bigPrompt'); el.textContent = text; el.className = 'bigprompt ' + cls; }
function drawGuide(box, ok) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const W = overlay.width, H = overlay.height, lw = Math.max(3, W / 300);
  // keep the product inside this box: the picture's edges are used to tell product from background
  octx.setLineDash([lw * 4, lw * 3]); octx.strokeStyle = 'rgba(255,255,255,.75)'; octx.lineWidth = lw;
  octx.strokeRect(W * 0.125, H * 0.125, W * 0.75, H * 0.75); octx.setLineDash([]);
  if (box) { octx.strokeStyle = ok ? '#22c55e' : '#f59e0b'; octx.lineWidth = lw * 1.3; octx.strokeRect(box.x * W, box.y * H, box.w * W, box.h * H); }
}
async function addTick() {
  if (!cap || (cap.phase !== 'front' && cap.phase !== 'back')) { octx.clearRect(0, 0, overlay.width, overlay.height); return; }
  const now = performance.now();
  if (now < cap.holdUntil) return;                       // showing "Front done ✓"
  if (cap.phase === 'back' && !cap.sideStart) { cap.sideStart = now; prompt('Now turn it over: show the BACK'); }
  snap();
  const c0 = cap, side = cap.phase, mine = cap.feats[side];
  const mv = motion(); if (side === 'back' && mv > 3 && mv < 99) cap.moved += mv;   // > 3: ignore camera noise
  if (mv > MOVE) {
    cap.known = 0; drawGuide(null);
    if (now - cap.lastShot > 1200) prompt(`Hold the ${SIDE[side]} still…`); return;
  }
  const q = await Vision.quickLook(frameCv);
  if (cap !== c0 || cap.phase !== side) return;           // cancelled or moved on meanwhile
  drawGuide(q.box, q.ok);
  if (!q.ok) { cap.known = 0; prompt(q.why === 'big' ? 'Too close: move it back a little' : `Show the ${SIDE[side]} of the product inside the box`); return; }
  // the back: wait until it has been turned over. A bottle's back can look a lot like its front,
  // so "it moved, and now it's still" is the signal; a picture identical to the front is not taken.
  if (side === 'back' && !mine.length) {
    const cf = Vision.coverage(q.R, cat(cap.feats.front));
    const waiting = now - cap.sideStart < 8000;            // after 8 s showing something steady, take it anyway
    if (cf > 0.95 || (cap.moved < TURNED && cf > NEW_VIEW && waiting)) { prompt('Now turn it over: show the BACK'); return; }
  }
  const cov = mine.length ? Vision.coverage(q.R, cat(mine)) : 0;
  const waited = now - cap.lastShot;
  if (!mine.length || (mine.length < SHOTS_MAX && waited > 900 && (cov < NEW_VIEW || (mine.length === 1 && waited > 5000)))) {
    shoot(side, q.R);
  } else {
    cap.known = cov >= KNOWN ? cap.known + 1 : 0;
    prompt(mine.length < 2 ? 'Got it. Now turn it a little ↻ to show another angle' : 'Almost done… keep it there', 'good');
  }
  renderCap(cov);
  if (mine.length >= SHOTS_MAX || (mine.length >= 2 && cap.known >= 3)) sideDone(side);
}
function shoot(side, R) {
  const c = shrink(frameCv, frameCv.width, frameCv.height);
  cap.shots.push({ side, src: c.toDataURL('image/jpeg', 0.8), cam: true });
  cap.feats[side].push(R); cap.lastShot = performance.now(); cap.known = 0;
  const st = $('.stage'); st.classList.remove('flash'); void st.offsetWidth; st.classList.add('flash');
  prompt(`📸 ${SIDE[side][0] + SIDE[side].slice(1).toLowerCase()} photo ${cap.feats[side].length}`, 'good');
}
function sideDone(side) {
  if (side === 'front') {
    prompt('✓ Front done', 'good done'); cap.phase = 'back'; cap.sideStart = 0; cap.known = 0; cap.moved = 0;
    cap.holdUntil = performance.now() + 1600; renderCap(1);
  } else toDetails();
}
async function takeNow() {                                  // the button, if it doesn't take photos by itself
  if (!cap || !Vision.ready) return;
  await pauseLoop();
  try { snap(); const q = await Vision.quickLook(frameCv); shoot(cap.phase, q.R); renderCap(0); }
  finally { paused = false; }
}
// both sides done: learn the photos (in the background) while you type the name and MRP
function toDetails() {
  cap.phase = 'details'; octx.clearRect(0, 0, overlay.width, overlay.height);
  prompt(cap.shots.length ? '✓ Photos done' : '', 'good done');
  $('#wName').value = cap.name; $('#wPrice').value = cap.price || '';
  const c0 = cap, n = cap.shots.length;
  cap.learning = (async () => {
    await pauseLoop();
    try {
      for (let i = 0; i < n; i++) {
        if (cap !== c0) return;
        c0.learned = i; renderCap(); await learn(c0.shots[i], n); await sleep(20);
      }
      c0.learned = n;
    } finally { paused = false; if (cap === c0) renderCap(); }
  })();
  renderCap();
  setTimeout(() => { if (!Vision.MOBILE) $('#wName').focus(); }, 50);
}
function startCapture(it) {
  if (!Vision.ready) return toast('The recognition model is still loading…');
  if (!video.videoWidth) return toast('No camera: allow camera access, or upload photos instead');
  cap = newCap(it); prompt(`Show the FRONT of ${it ? `"${it.name}"` : 'the product'} inside the box`);
  setMode('add'); renderCap(0);
  if (Vision.MOBILE) $('.stage').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function cancelCapture() { cap = null; prompt(''); octx.clearRect(0, 0, overlay.width, overlay.height); renderCap(); }
function renderCap(cov = 0) {
  const ph = cap ? cap.phase : 'idle';
  $('#st-idle').hidden = ph !== 'idle';
  $('#st-cap').hidden = ph !== 'front' && ph !== 'back';
  $('#st-details').hidden = ph !== 'details';
  const order = ['front', 'back', 'details'], at = order.indexOf(ph);
  order.forEach((s, i) => { const li = $('#sp-' + s); li.className = i < at ? 'done' : i === at ? 'on' : ''; });
  if (!cap) { prompt(''); return; }
  if (ph === 'front' || ph === 'back') {
    const n = cap.feats[ph].length, conf = Math.min(1, n / SHOTS_MAX + (n >= 2 ? cap.known / 3 / SHOTS_MAX : 0));
    $('#capState').textContent = `${SIDE[ph][0] + SIDE[ph].slice(1).toLowerCase()}: ${n} of 2–3 photos`;
    const bar = $('#confBar'); bar.firstElementChild.style.width = Math.round(conf * 100) + '%';
    bar.className = 'confbar ' + (conf >= 1 ? 'good' : conf > 0.5 ? 'mid' : '');
    $('#confPct').textContent = Math.round(conf * 100) + '%';
    $('#wSkip').hidden = ph !== 'back';
  }
  if (ph === 'details') {
    const n = cap.shots.length, done = cap.learned >= n;
    const ls = $('#learnState');
    ls.textContent = !n ? 'No photos' : done ? `✓ Product learned (${n} photos). Type its name and MRP.` : `Adding product… learning photo ${cap.learned + 1} of ${n}`;
    ls.className = 'capstate ' + (done && n ? 'good' : '');
    $('#wSave').textContent = cap.replacing ? '✓ Save new photos' : '✓ Save product';
  }
  for (const id of ['#shots', '#shots2']) {
    const el = $(id); el.innerHTML = '';
    for (const s of cap.shots) { const i = new Image(); i.src = s.src; i.title = s.side; el.append(i); }
  }
}
async function fileToCanvas(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { throw new Error(`Couldn't open "${file.name}". Use a JPG or PNG (iPhone HEIC photos: open them in Safari, or export as JPG first).`); }
  const c = shrink(bmp, bmp.width, bmp.height, 820); bmp.close && bmp.close();
  return c;
}
// upload instead of the camera: first photo = front, the others = back
async function uploadPhotos(files) {
  if (!Vision.ready) return toast('The recognition model is still loading…');
  files = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic)$/i.test(f.name));
  if (!files.length) return toast('That is not an image file');
  const c = cap && cap.phase !== 'details' ? cap : newCap();
  c.shots = [];
  try {
    for (let i = 0; i < Math.min(files.length, 6); i++) c.shots.push({ side: i ? 'back' : 'front', src: (await fileToCanvas(files[i])).toDataURL('image/jpeg', 0.85) });
  } catch (e) { return toast(e.message, 5000); }
  if (files.length > 6) toast('Up to 6 photos are used');
  cap = c; setMode('add'); toDetails();
}
async function saveDraft() {
  if (!cap) return;
  const name = $('#wName').value.trim(), price = +$('#wPrice').value;
  if (!name) { $('#wName').focus(); return toast('Type the product name'); }
  if (!(price > 0)) { $('#wPrice').focus(); return toast('Type the MRP'); }
  const c = cap; c.name = name; c.price = price;
  $('#wSave').disabled = true;
  try {
    if (c.learned < c.shots.length) toast('Finishing learning the photos…', 8000);
    await c.learning;
    if (cap !== c) return;
    const photos = c.shots.filter((p) => p.f);
    if (!photos.length) return toast('No usable photos: retake them');
    const old = state.items.find((x) => x.id === c.id);
    const it = { id: c.id, name, price, photos, legacyThumb: null };
    state.items = state.items.filter((x) => x !== old); state.items.unshift(it);
    await saveItem(it);
    if (mergeDuplicates()) toast(`Added these photos to the existing "${name}" ✓`);
    else toast(`✓ ${c.replacing ? 'New photos saved for' : 'Added'} "${name}" · MRP ${money(price)}`, 3500);
    cap = null; renderInv(); renderCap();
  } finally { $('#wSave').disabled = false; }
}
// "Retake photos" on a product already in the inventory
function teach(it) { setMode('add'); startCapture(it); }

// ---------------- the two flows ----------------
function setMode(m) {
  mode = m === 'add' ? 'add' : 'checkout';
  if (location.hash !== '#' + mode) history.replaceState(null, '', '#' + mode);
  $('#view-checkout').hidden = mode !== 'checkout';
  $('#view-add').hidden = mode !== 'add';
  $('#calib').hidden = $('#roiBtn').hidden = $('.settings').hidden = mode === 'add';   // tray tools only matter at checkout
  resetBill();
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.mode === mode));
  octx.clearRect(0, 0, overlay.width, overlay.height);
  hint('');
  if (mode !== 'add' && cap && cap.phase !== 'details') cap = null;      // leaving mid-capture cancels it
  renderCap();
  if (mode !== 'add') prompt('');
}

// ---------------- UI ----------------
function renderInv() {
  const ul = $('#invList'); ul.innerHTML = '';
  $('#invCount').textContent = state.items.length ? `(${state.items.length})` : '';
  if (!state.items.length) { ul.innerHTML = '<li class="muted" style="display:block">No items yet.</li>'; return; }
  for (const it of state.items) {
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="thumb"></div>
      <div>
        <div class="fields"><input class="nm"><input class="pr" type="number" step="0.01" min="0"></div>
        <div class="acts">
          <button class="teach">Retake photos</button>
          <button class="danger del">Delete</button>
          <span></span>
        </div>
      </div>`;
    const t = it.photos[0] ? it.photos[0].src : it.legacyThumb;
    if (t) li.querySelector('.thumb').style.backgroundImage = `url(${t})`;
    li.querySelector('.nm').value = it.name;
    li.querySelector('.pr').value = it.price;
    const info = li.querySelector('.acts span');
    const nf = it.photos.filter((p) => p.side === 'front').length, nb = it.photos.length - nf;
    if (it.photos.length) info.textContent = `MRP ${money(it.price)} · ${nf} front${nb ? ` + ${nb} back` : ''} photo${it.photos.length > 1 ? 's' : ''}`;
    else { info.textContent = '⚠ needs new photos (not recognised until then)'; info.className = 'warn'; }
    const changed = async () => { await saveItem(it); if (mergeDuplicates()) { toast(`Merged with the other "${it.name}" ✓`); renderInv(); } };
    li.querySelector('.nm').onchange = (e) => { it.name = e.target.value.trim() || it.name; changed(); };
    li.querySelector('.pr').onchange = (e) => { it.price = +e.target.value || 0; changed(); };
    li.querySelector('.teach').onclick = () => teach(it);
    li.querySelector('.del').onclick = async () => { if (confirm(`Delete "${it.name}"?`)) { state.items = state.items.filter((x) => x !== it); await deleteItem(it); renderInv(); } };
    ul.append(li);
  }
}
async function importFile(f) {
  const d = JSON.parse(await f.text());
  if (d.app !== 'traycount') throw new Error('not a TrayCount file');
  const incoming = (d.items || []).map((o) => ({ id: o.id || uid(), name: o.name, price: +o.price || 0,
    photos: (o.photos || []).map((p) => ({ side: p.side || 'front', src: p.src, cam: !!p.cam })), legacyThumb: null }));
  await pauseLoop();
  try {
    let i = 0;
    for (const it of incoming) {
      i++; toast(`Importing "${it.name}" (${i}/${incoming.length})…`, 60000);
      for (const p of it.photos) { await learn(p, it.photos.length); await sleep(20); }
      state.items = state.items.filter((x) => x.id !== it.id); state.items.push(it);   // same product: imported version wins
      await saveItem(it);
    }
    mergeDuplicates(); renderInv();
    toast(`Imported ${incoming.length} products ✓`);
  } finally { paused = false; }
}
function bindUI() {
  const S = state.settings, match = $('#match');
  match.value = S.match; $('#matchOut').textContent = S.match;
  match.oninput = () => { S.match = +match.value; $('#matchOut').textContent = S.match; saveSettings(); resetBill(); };
  $('#showMask').checked = S.showMask; $('#showMask').onchange = (e) => { S.showMask = e.target.checked; saveSettings(); };
  $('#recount').onclick = () => { resetBill(); showBill(null, 'counting'); };
  $('#calib').onclick = async () => { await pauseLoop(); try { await calibrate(); } finally { paused = false; } };
  $('#camSel').onchange = async (e) => {
    await pauseLoop();
    try {
      await startCam(e.target.value);
      state.settings.camId = camId; saveSettings();
      resetBill();
      toast(state.bg ? 'Camera changed ✓' : 'Camera changed. In Checkout, press "Calibrate empty tray" once for this camera.');
    } catch (err) { toast('Could not open that camera: ' + err.message); listCams(); }
    finally { paused = false; }
  };
  $('#camRefresh').onclick = () => listCams();
  $('#roiBtn').onclick = () => { if (mode === 'checkout') setTrayArea(); };
  // iPhone (Continuity Camera) appears/disappears while the page is open
  navigator.mediaDevices && navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener('devicechange', () => listCams());
  // --- Add stock flow ---
  $('#wSave').onclick = saveDraft;
  $('#wPrice').onkeydown = (e) => { if (e.key === 'Enter') saveDraft(); };
  $('#wName').onkeydown = (e) => { if (e.key === 'Enter') $('#wPrice').focus(); };
  $('#wStart').onclick = () => startCapture();
  $('#wShot').onclick = takeNow;
  $('#wSkip').onclick = () => { if (cap) toDetails(); };
  $('#wCancel').onclick = $('#wCancel2').onclick = cancelCapture;
  $('#wRetake').onclick = () => { const c = cap; startCapture(c && c.replacing ? state.items.find((x) => x.id === c.id) : null); if (cap && c) { cap.id = c.id; cap.name = $('#wName').value; cap.price = $('#wPrice').value; } };
  $('#wUpload').onclick = () => { const f = $('#wFile'); f.value = ''; f.click(); };
  $('#wFile').onchange = (e) => { if (e.target.files.length) uploadPhotos(e.target.files); };
  $('.stage').ondragover = (e) => { if (mode === 'add') e.preventDefault(); };   // drop photos from Finder on the camera
  $('.stage').ondrop = (e) => { if (mode !== 'add') return; e.preventDefault(); uploadPhotos(e.dataTransfer.files); };
  document.querySelectorAll('.tabs a').forEach((a) => { a.onclick = (e) => { e.preventDefault(); setMode(a.dataset.mode); }; });
  window.addEventListener('hashchange', () => setMode(location.hash === '#add' ? 'add' : 'checkout'));
  $('#exportBtn').onclick = () => {
    const out = { app: 'traycount', v: 2, items: state.items.map((it) => ({ id: it.id, name: it.name, price: it.price, photos: it.photos.map(({ side, src, cam }) => ({ side, src, cam: !!cam })) })) };
    const file = new File([JSON.stringify(out)], 'traycount-products.json', { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  };
  $('#defaultsBtn').onclick = async () => {
    await pauseLoop();
    try {
      const n = await addDefaults();
      if (!n) { toast('All built-in products are already here ✓'); return; }
      await learnMissing(); rebuildBank(); renderInv();
      setStatus(`Ready · ${Vision.device === 'webgpu' ? 'GPU' : 'CPU'} · runs entirely in this browser`);
      toast(`Added ${n} built-in products ✓`);
    } catch (err) { toast('Could not load the built-in products: ' + err.message, 5000); }
    finally { paused = false; }
  };
  $('#importFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { await importFile(f); } catch (err) { toast('That file is not a TrayCount product backup (' + err.message + ')', 5000); }
    e.target.value = '';
  };
  fetch('api/info').then((r) => r.json()).then((j) => {
    $('#phoneLink').innerHTML = 'On your phone (same Wi-Fi), open <b></b>';
    $('#phoneLink b').textContent = j.display;
  }).catch(() => {
    serverless = true;
    $('#phoneLink').textContent = location.hostname.endsWith('github.io')
      ? 'Online version: to show the bill on your phone too, run "python3 server.py" on the Mac and use http://localhost:8000 instead.'
      : 'Start it with "python3 server.py" to show the bill on your phone.';
  });
}

async function main() {
  await load(); bindUI(); renderInv();
  setMode(location.hash === '#add' ? 'add' : 'checkout');
  if (!window.isSecureContext) setStatus('Open this page as http://localhost:8000 so the camera is allowed');
  const modelP = Vision.init(setStatus);               // download the model while the camera starts
  try {
    // reopen the camera you used last time (e.g. your iPhone); fall back to the default one
    try { await startCam(state.settings.camId || undefined); }
    catch (e) { if (!state.settings.camId) throw e; await startCam(); }
    listCams();
  } catch (e) {
    setStatus('Camera blocked: ' + e.message); hint('Allow camera access for this page in your browser, then reload.');
  }
  try {
    const dev = await modelP;
    await learnMissing();
    await loadBg();
    rebuildBank();
    setStatus(`Ready · ${dev === 'webgpu' ? 'GPU' : 'CPU'} · runs entirely in this browser`);
  } catch (e) {
    setStatus('Could not load the recognition model (online the first time?): ' + e.message); return;
  }
  tick();
}
main();
