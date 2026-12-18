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
const hist = [];                     // last few checkout looks, for a steady bill
let mode = 'checkout', draft = null;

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
  photos: it.photos.map(({ side, src, f }) => ({ side, src, f })) });
async function saveItem(it) {
  try { await idb('items', (s) => s.put(stored(it)), true); }
  catch (e) { toast('Could not save (browser storage full?): ' + e.message, 5000); }
  bankDirty = true; committedSig = null;
}
async function deleteItem(it) { await idb('items', (s) => s.delete(it.id), true); bankDirty = true; committedSig = null; }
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
      photos: (o.photos || []).map((p) => ({ side: p.side || 'front', src: p.src })) };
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
async function learn(photo) { photo.f = packR((await Vision.learnPhoto(await imgFrom(photo.src))).R); }
// make sure every photo has been learned by the current model (first start after an upgrade: re-learn)
async function learnMissing() {
  const todo = []; for (const it of state.items) for (const p of it.photos) if (!p.f || p.f.v !== Vision.VERSION) todo.push([it, p]);
  for (let i = 0; i < todo.length; i++) {
    setStatus(`Learning your products… ${i + 1}/${todo.length}`);
    try { await learn(todo[i][1]); await saveItem(todo[i][0]); } catch (e) { console.warn(e); }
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
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: v });
  camId = stream.getVideoTracks()[0].getSettings().deviceId || '';
  video.srcObject = stream;
  await video.play();
  overlay.width = frameCv.width = video.videoWidth; overlay.height = frameCv.height = video.videoHeight;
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
  $('#iphoneHelp').hidden = devs.some((d) => /iphone/i.test(d.label));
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
  bankDirty = true; hist.length = 0; committedSig = null;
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
function commit(rs) {
  // one look can be off, so the bill uses the middle value of the last 3 looks
  hist.push({ counts: rs.reduce((m, r) => (r.item && m.set(r.item.id, (m.get(r.item.id) || 0) + 1), m), new Map()),
              unk: rs.filter((r) => !r.item).length });
  if (hist.length > 3) hist.shift();
  const mid = (a) => { a = [...a].sort((x, y) => x - y); return a[a.length >> 1]; };
  const lines = []; let total = 0;
  for (const id of new Set(hist.flatMap((h) => [...h.counts.keys()]))) {
    const qty = mid(hist.map((h) => h.counts.get(id) || 0)), it = state.items.find((x) => x.id === id);
    if (qty > 0 && it) { lines.push({ name: it.name, price: it.price, qty }); total += it.price * qty; }
  }
  lines.sort((a, b) => a.name.localeCompare(b.name));
  const unknown = mid(hist.map((h) => h.unk));
  const sig = JSON.stringify([lines, unknown]);
  if (sig === committedSig) return;
  committedSig = sig;
  const bill = { items: lines, unknown, total, currency: state.settings.currency, ts: Date.now() };
  renderBill(bill);
  if (!serverless) fetch('api/bill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bill) }).catch(() => {});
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
  hist.length = 0; committedSig = null; hint(''); paused = false;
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

// ---------------- Add stock: a FRONT photo (+ a BACK photo), then name + MRP ----------------
// Put the product in the middle of the picture, on a plain surface, away from the left and right edges:
// the edges of the photo are used to tell the product apart from what's behind it.
const MAXSIDE = 820;
const newDraft = () => ({ id: uid(), name: '', price: 0, photos: [], replacing: false });
draft = newDraft();
const nextSide = () => (!draft.photos.some((p) => p.side === 'front') ? 'front' : !draft.photos.some((p) => p.side === 'back') ? 'back' : null);
function guideRect() { const W = frameCv.width, H = frameCv.height, s = Math.min(W, H) * 0.8; return { x: (W - s) / 2, y: (H - s) / 2, w: s, h: s }; }
async function addTick() {
  snap();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const r = guideRect(), side = nextSide(), lw = Math.max(3, overlay.width / 300), fs = Math.max(14, overlay.width / 50);
  const color = side ? '#ffffff' : '#22c55e', label = side ? `Put the ${side.toUpperCase()} here` : 'Front + back ✓';
  octx.setLineDash([lw * 4, lw * 3]); octx.strokeStyle = color; octx.lineWidth = lw;
  octx.strokeRect(r.x, r.y, r.w, r.h); octx.setLineDash([]);
  octx.font = `600 ${fs}px -apple-system, sans-serif`;
  const tw = octx.measureText(label).width + 14, ty = Math.max(0, r.y - fs - 10);
  octx.fillStyle = color; octx.fillRect(r.x, ty, tw, fs + 10); octx.fillStyle = '#000'; octx.fillText(label, r.x + 7, ty + fs + 2);
}
function sharpness(c) {
  const Z = 96, t = document.createElement('canvas'); t.width = t.height = Z;
  const x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(c, 0, 0, Z, Z);
  const d = x.getImageData(0, 0, Z, Z).data, g = new Float32Array(Z * Z);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  let e = 0; for (let y = 1; y < Z - 1; y++) for (let xx = 1; xx < Z - 1; xx++) { const i = y * Z + xx; e += Math.abs(4 * g[i] - g[i - 1] - g[i + 1] - g[i - Z] - g[i + Z]); }
  return e;
}
function shrink(src, w, h) {
  const k = Math.min(1, MAXSIDE / Math.max(w, h)), c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
// photo canvas → stored photo (jpeg) + what the model learns from it
async function addPhoto(c, side) {
  const photo = { side, src: c.toDataURL('image/jpeg', 0.85) };
  setCap('Learning this photo…');
  await learn(photo);
  draft.photos = draft.photos.filter((p) => p.side !== side).concat(photo);
  renderDraft();
}
async function takeSide(side) {
  if (!Vision.ready) return toast('Model still loading…');
  const btn = $('#wShot'); btn.disabled = true;
  await pauseLoop();
  try {
    let best = null;                                   // sharpest of 4 frames over ~0.5 s
    for (let k = 0; k < 4; k++) { snap(); const s = sharpness(frameCv); if (!best || s > best.s) best = { s, c: shrink(frameCv, frameCv.width, frameCv.height) }; await sleep(130); }
    await addPhoto(best.c, side);
  } catch (e) { toast('Could not use that photo: ' + e.message); renderDraft(); }
  finally { paused = false; btn.disabled = false; }
}
async function fileToCanvas(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { throw new Error(`Couldn't open "${file.name}". Use a JPG or PNG (iPhone HEIC photos: open them in Safari, or export as JPG first).`); }
  const c = shrink(bmp, bmp.width, bmp.height); bmp.close && bmp.close();
  return c;
}
async function uploadPhotos(files, side) {
  if (!Vision.ready) return toast('Model still loading…');
  files = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic)$/i.test(f.name));
  if (!files.length) return toast('That is not an image file');
  // one file + a chosen side -> that side; otherwise fill the empty sides in order (front, then back)
  const sides = side ? [side] : ['front', 'back'].filter((s) => !draft.photos.some((x) => x.side === s));
  if (!sides.length) sides.push('front', 'back');
  await pauseLoop();
  try {
    for (let i = 0; i < Math.min(files.length, sides.length); i++) await addPhoto(await fileToCanvas(files[i]), sides[i]);
    if (files.length > sides.length) toast('Only front and back are needed, so extra photos were skipped');
  } catch (e) { toast(e.message, 5000); renderDraft(); }
  finally { paused = false; }
}
function renderDraft() {
  for (const side of ['front', 'back']) {
    const p = draft.photos.find((x) => x.side === side), slot = $('#slot-' + side);
    slot.style.backgroundImage = p ? `url(${p.src})` : '';
    slot.classList.toggle('done', !!p);
  }
  const side = nextSide();
  $('#wShot').textContent = side ? `📷 Take ${side} photo` : '✓ Both photos taken';
  $('#wShot').disabled = !side;
  setCap(side === 'front' ? 'Put the product in the box, on a plain table or the empty tray (not touching the left/right edges), then tap the button.'
    : side === 'back' ? 'Front done ✓ Turn it over for the BACK photo, or just type the name and MRP and save (front alone works).'
    : '✓ Photos done. Type the name and MRP, then Save.', side === 'front' ? '' : 'good');
}
function setCap(text, cls = '') { const el = $('#capState'); el.textContent = text; el.className = 'capstate ' + cls; }
function resetDraft() { draft = newDraft(); renderDraft(); $('#wName').value = ''; $('#wPrice').value = ''; }
async function saveDraft() {
  const name = $('#wName').value.trim(), price = +$('#wPrice').value;
  if (!draft.photos.length) return toast('Take or upload a photo first');
  if (!name) { $('#wName').focus(); return toast('Type the product name'); }
  if (!(price > 0)) { $('#wPrice').focus(); return toast('Type the MRP'); }
  const old = state.items.find((x) => x.id === draft.id);
  const it = { id: draft.id, name, price, photos: draft.photos, legacyThumb: null };
  state.items = state.items.filter((x) => x !== old); state.items.unshift(it);
  await saveItem(it);
  if (mergeDuplicates()) toast(`Added these photos to the existing "${name}"`);
  else toast(`Saved "${name}" · MRP ${money(price)} ✓`);
  renderInv(); resetDraft();
}
// "Retake photos" on a product already in the inventory
function teach(it) {
  draft = { id: it.id, name: it.name, price: it.price, photos: [], replacing: true };
  setMode('add'); $('#wName').value = it.name; $('#wPrice').value = it.price;
  renderDraft(); window.scrollTo({ top: 0, behavior: 'smooth' });
  toast(`New photos for "${it.name}": take the front (and back), then Save.`);
}

// ---------------- the two flows ----------------
function setMode(m) {
  mode = m === 'add' ? 'add' : 'checkout';
  if (location.hash !== '#' + mode) history.replaceState(null, '', '#' + mode);
  $('#view-checkout').hidden = mode !== 'checkout';
  $('#view-add').hidden = mode !== 'add';
  $('#calib').hidden = $('#roiBtn').hidden = $('.settings').hidden = mode === 'add';   // tray tools only matter at checkout
  hist.length = 0; committedSig = null;
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.mode === mode));
  octx.clearRect(0, 0, overlay.width, overlay.height);
  hint('');
  if (mode === 'add') renderDraft();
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
    if (it.photos.length) info.textContent = `MRP ${money(it.price)} · ${it.photos.map((p) => p.side).join(' + ')}`;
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
    photos: (o.photos || []).map((p) => ({ side: p.side || 'front', src: p.src })), legacyThumb: null }));
  await pauseLoop();
  try {
    let i = 0;
    for (const it of incoming) {
      i++; toast(`Importing "${it.name}" (${i}/${incoming.length})…`, 60000);
      for (const p of it.photos) await learn(p);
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
  match.oninput = () => { S.match = +match.value; $('#matchOut').textContent = S.match; saveSettings(); committedSig = null; };
  $('#showMask').checked = S.showMask; $('#showMask').onchange = (e) => { S.showMask = e.target.checked; saveSettings(); };
  $('#calib').onclick = async () => { await pauseLoop(); try { await calibrate(); } finally { paused = false; } };
  $('#camSel').onchange = async (e) => {
    await pauseLoop();
    try {
      await startCam(e.target.value);
      state.settings.camId = camId; saveSettings();
      hist.length = 0; committedSig = null;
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
  $('#wRetake').onclick = () => resetDraft();
  $('#wShot').onclick = () => { const side = nextSide(); if (side) takeSide(side); };
  $('#slot-front').onclick = () => takeSide('front');
  $('#slot-back').onclick = () => takeSide('back');
  let upSide = null;
  const pick = (side) => { upSide = side; const f = $('#wFile'); f.multiple = !side; f.value = ''; f.click(); };
  $('#wUpload').onclick = () => pick(null);
  $('#up-front').onclick = () => pick('front');
  $('#up-back').onclick = () => pick('back');
  $('#wFile').onchange = (e) => { if (e.target.files.length) uploadPhotos(e.target.files, upSide); };
  for (const side of ['front', 'back']) {   // drag a photo from Finder onto a slot
    const el = $('#slot-' + side);
    el.ondragover = (e) => { e.preventDefault(); el.classList.add('drop'); };
    el.ondragleave = () => el.classList.remove('drop');
    el.ondrop = (e) => { e.preventDefault(); el.classList.remove('drop'); uploadPhotos(e.dataTransfer.files, side); };
  }
  document.querySelectorAll('.tabs a').forEach((a) => { a.onclick = (e) => { e.preventDefault(); setMode(a.dataset.mode); }; });
  window.addEventListener('hashchange', () => setMode(location.hash === '#add' ? 'add' : 'checkout'));
  $('#exportBtn').onclick = () => {
    const out = { app: 'traycount', v: 2, items: state.items.map((it) => ({ id: it.id, name: it.name, price: it.price, photos: it.photos.map(({ side, src }) => ({ side, src })) })) };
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
