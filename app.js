'use strict';
/*
  TrayCount — everything runs in the browser, no server needed for the AI.

  1. "Calibrate" stores a tiny 160px picture of the EMPTY tray.
  2. Each frame is compared to that picture: pixels that changed = objects.
     Changed pixels are grouped into blobs → one blob per item (keep a small gap between items).
  3. Each blob is cropped and passed through MobileNet v2 (≈2 MB model, runs on the GPU via WebGL)
     which turns it into a 1280-number "fingerprint".
  4. The fingerprint is compared with the fingerprints you taught for each inventory item
     (nearest neighbour + a little bit of size). Best match → price.
*/

const SW = 160, CROP = 224, LS_KEY = 'traycount.v1';
let SH = 90, N = SW * SH;

const $ = (s) => document.querySelector(s);
const video = $('#video'), overlay = $('#overlay'), octx = overlay.getContext('2d');
const frameCv = document.createElement('canvas'), fctx = frameCv.getContext('2d', { willReadFrequently: true });
const small = document.createElement('canvas'), sctx = small.getContext('2d', { willReadFrequently: true });
const crop = document.createElement('canvas'); crop.width = crop.height = CROP;
const cctx = crop.getContext('2d');
const maskCv = document.createElement('canvas'), mctx = maskCv.getContext('2d');

const state = {
  items: [],
  settings: { diff: 70, match: 0.62, ignoreEdge: true, showMask: false, currency: '₹' },
  bg: null,
};
let model = null, stream = null, busy = false, paused = false;
let lastSig = null, committedSig = null, serverless = false;
let mode = 'checkout';                         // 'checkout' | 'add'  — two separate flows
let draft = null;                   // product being added in the Add stock flow

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (v) => state.settings.currency + (Math.round(v * 100) / 100).toLocaleString('en-IN');
function setStatus(t) { $('#status').textContent = t; }
function hint(t) { $('#hint').textContent = t || ''; }
let toastT;
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2600); }
const uid = () => Math.random().toString(36).slice(2, 10);

// ---------------- persistence ----------------
function b64FromBytes(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function bytesFromB64(b) { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
// fingerprints are stored as 8-bit numbers (≈1.7 KB per photo) so hundreds fit in localStorage
function packEmb(f) { let m = 0; for (const v of f) if (v > m) m = v; m = m || 1; const q = new Uint8Array(f.length); for (let i = 0; i < f.length; i++) q[i] = Math.round(Math.max(0, f[i]) / m * 255); return { q: b64FromBytes(q), m }; }
function unpackEmb(s) { const q = bytesFromB64(s.q); const e = new Float32Array(q.length); let n = 0; for (let i = 0; i < q.length; i++) { e[i] = q[i] / 255 * s.m; n += e[i] * e[i]; } n = Math.sqrt(n) || 1; for (let i = 0; i < e.length; i++) e[i] /= n; return e; }
const hydrate = (it) => ({ id: it.id || uid(), name: it.name, price: +it.price || 0, samples: (it.samples || []).map((s) => ({ ...s, e: unpackEmb(s) })) });
const serializeItems = () => state.items.map((it) => ({ id: it.id, name: it.name, price: it.price, samples: it.samples.map(({ q, m, a, t }) => ({ q, m, a, t })) }));

function save() {
  const out = { settings: state.settings, items: serializeItems(), bg: state.bg ? { w: SW, h: SH, d: b64FromBytes(state.bg) } : null };
  try { localStorage.setItem(LS_KEY, JSON.stringify(out)); } catch (e) { toast('Browser storage full. Export your inventory and clear some photos.'); }
}
function load() {
  try {
    const d = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); if (!d) return;
    Object.assign(state.settings, d.settings || {});
    state.items = (d.items || []).map(hydrate);
    if (d.bg) state._savedBg = d.bg;
  } catch (e) { console.warn(e); }
}

// ---------------- camera ----------------
async function startCam(deviceId) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  const v = { width: { ideal: 1280 }, height: { ideal: 720 } };
  if (deviceId) v.deviceId = { exact: deviceId }; else v.facingMode = { ideal: 'environment' };   // phone: back camera
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: v });
  video.srcObject = stream;
  await video.play();
  const vw = video.videoWidth, vh = video.videoHeight;
  overlay.width = frameCv.width = vw; overlay.height = frameCv.height = vh;
  SH = Math.round(SW * vh / vw); N = SW * SH;
  small.width = maskCv.width = SW; small.height = maskCv.height = SH;
  const sb = state._savedBg;
  state.bg = sb && sb.w === SW && sb.h === SH ? bytesFromB64(sb.d) : null;
}
async function listCams() {
  const sel = $('#camSel');
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  sel.innerHTML = '';
  devs.forEach((d, i) => sel.add(new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
  const cur = stream && stream.getVideoTracks()[0].getSettings().deviceId;
  if (cur) sel.value = cur;
}

// ---------------- vision ----------------
function snap() { fctx.drawImage(video, 0, 0, frameCv.width, frameCv.height); }
function grab() {
  sctx.drawImage(frameCv, 0, 0, SW, SH);
  const d = sctx.getImageData(0, 0, SW, SH).data, rgb = new Uint8Array(N * 3);
  for (let i = 0, j = 0; i < N; i++, j += 4) { rgb[i * 3] = d[j]; rgb[i * 3 + 1] = d[j + 1]; rgb[i * 3 + 2] = d[j + 2]; }
  return rgb;
}
async function calibrate() {
  if (!video.videoWidth) return;
  hint('Calibrating… keep the tray empty');
  const acc = new Float32Array(N * 3), K = 10;
  for (let k = 0; k < K; k++) { snap(); const f = grab(); for (let i = 0; i < f.length; i++) acc[i] += f[i]; await sleep(60); }
  state.bg = Uint8Array.from(acc, (v) => Math.round(v / K));
  state._savedBg = { w: SW, h: SH, d: b64FromBytes(state.bg) };
  save(); hint(''); toast('Empty tray saved ✓');
}
function morph(m, dilate) {
  const o = new Uint8Array(N);
  for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) {
    let s = 0, c = 0;
    for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= SH) continue;
      for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx < 0 || xx >= SW) continue; c++; s += m[yy * SW + xx]; } }
    o[y * SW + x] = dilate ? (s > 0 ? 1 : 0) : (s === c ? 1 : 0);
  }
  return o;
}
function segment(f) {
  const bg = state.bg;
  // auto-exposure compensation: median brightness ratio (objects cover < half the tray)
  const r = [];
  for (let i = 0; i < N; i += 5) { const b = bg[i * 3] + bg[i * 3 + 1] + bg[i * 3 + 2]; if (b > 30) r.push((f[i * 3] + f[i * 3 + 1] + f[i * 3 + 2]) / b); }
  r.sort((a, b) => a - b);
  const g = Math.min(1.5, Math.max(0.67, r.length ? r[r.length >> 1] : 1));
  const thr = state.settings.diff;
  let m = new Uint8Array(N);
  for (let i = 0, k = 0; i < N; i++, k += 3) {
    const d = Math.abs(f[k] - bg[k] * g) + Math.abs(f[k + 1] - bg[k + 1] * g) + Math.abs(f[k + 2] - bg[k + 2] * g);
    m[i] = d > thr ? 1 : 0;
  }
  m = morph(m, false); m = morph(m, true);           // remove speckle noise
  m = morph(m, true); m = morph(m, true); m = morph(m, false); // close small holes inside an item

  const lab = new Int32Array(N), st = new Int32Array(N), blobs = [], minPx = Math.max(20, N * 0.003);
  let id = 0;
  for (let i = 0; i < N; i++) {
    if (!m[i] || lab[i]) continue;
    id++; let sp = 0; st[sp++] = i; lab[i] = id;
    let x0 = SW, y0 = SH, x1 = 0, y1 = 0, area = 0;
    while (sp) {
      const p = st[--sp], x = p % SW, y = (p / SW) | 0; area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = id; st[sp++] = p - 1; }
      if (x < SW - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = id; st[sp++] = p + 1; }
      if (y > 0 && m[p - SW] && !lab[p - SW]) { lab[p - SW] = id; st[sp++] = p - SW; }
      if (y < SH - 1 && m[p + SW] && !lab[p + SW]) { lab[p + SW] = id; st[sp++] = p + SW; }
    }
    if (area < minPx) continue;
    const edge = x0 === 0 || y0 === 0 || x1 === SW - 1 || y1 === SH - 1;
    if (edge && state.settings.ignoreEdge) continue;
    blobs.push({ x0, y0, x1, y1, area });
  }
  blobs.sort((a, b) => b.area - a.area);
  return { mask: m, blobs };
}
async function embedBlob(b) {
  const vw = frameCv.width, vh = frameCv.height, sx = vw / SW, sy = vh / SH;
  const x0 = b.x0 * sx, y0 = b.y0 * sy, x1 = (b.x1 + 1) * sx, y1 = (b.y1 + 1) * sy;
  const side = Math.min(Math.max(x1 - x0, y1 - y0) * 1.2, vw, vh);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const ox = Math.min(Math.max(0, cx - side / 2), vw - side), oy = Math.min(Math.max(0, cy - side / 2), vh - side);
  const { e } = await embedRect({ x: ox, y: oy, w: side, h: side });
  return { e, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
}
async function embedRect(r) {
  cctx.drawImage(frameCv, r.x, r.y, r.w, r.h, 0, 0, CROP, CROP);
  const t = tf.tidy(() => { const e = model.infer(crop, true).squeeze(); return e.div(e.norm()); });
  const e = new Float32Array(await t.data()); t.dispose();
  return { e, box: r };
}
function classify(e, a) {
  let best = null, bestS = -1;
  for (const it of state.items) {
    for (const s of it.samples) {
      let d = 0; const se = s.e;
      for (let i = 0; i < e.length; i++) d += e[i] * se[i];
      if (s.a) d -= Math.min(0.12, 0.08 * Math.abs(Math.log(a / s.a))); // size: a phone is bigger than a remote
      if (d > bestS) { bestS = d; best = it; }
    }
  }
  return bestS >= state.settings.match ? { item: best, score: bestS } : { item: null, score: bestS, guess: best };
}

// ---------------- main loop ----------------
async function detect() {
  snap();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  if (!state.bg) { hint('Take everything off the tray and press "Calibrate empty tray".'); commit([]); return; }
  const { mask, blobs } = segment(grab());
  if (state.settings.showMask) drawMask(mask);
  const results = [];
  for (const b of blobs.slice(0, 12)) {
    const { e, box } = await embedBlob(b);
    results.push({ ...classify(e, b.area / N), box });
  }
  if (!paused) hint(!state.items.length ? 'No products yet. Add them in the "Add stock" tab.' : blobs.length ? '' : 'Tray is empty.');
  drawResults(results);
  commit(results);
}
function drawMask(m) {
  const img = mctx.createImageData(SW, SH);
  for (let i = 0; i < N; i++) if (m[i]) { img.data[i * 4] = 47; img.data[i * 4 + 1] = 124; img.data[i * 4 + 2] = 246; img.data[i * 4 + 3] = 120; }
  mctx.putImageData(img, 0, 0);
  octx.imageSmoothingEnabled = false;
  octx.drawImage(maskCv, 0, 0, overlay.width, overlay.height);
}
function drawResults(rs) {
  const lw = Math.max(2, overlay.width / 400), fs = Math.max(14, overlay.width / 55);
  octx.font = `600 ${fs}px -apple-system, sans-serif`;
  for (const r of rs) {
    const c = r.item ? '#22c55e' : '#f59e0b';
    octx.strokeStyle = c; octx.lineWidth = lw;
    octx.strokeRect(r.box.x, r.box.y, r.box.w, r.box.h);
    const label = r.item ? `${r.item.name} · MRP ${money(r.item.price)}` : `Unknown${r.guess ? ` (${r.guess.name}?)` : ''}`;
    const tw = octx.measureText(label).width + 12, ty = Math.max(0, r.box.y - fs - 8);
    octx.fillStyle = c; octx.fillRect(r.box.x, ty, tw, fs + 8);
    octx.fillStyle = '#000'; octx.fillText(label, r.box.x + 6, ty + fs);
  }
}
function commit(rs) {
  const sig = rs.map((r) => (r.item ? r.item.id : '?')).sort().join(',');
  const stable = sig === lastSig; lastSig = sig;
  if (!stable || sig === committedSig) return;   // only update after 2 identical frames in a row
  committedSig = sig;
  const lines = new Map(); let unknown = 0, total = 0;
  for (const r of rs) {
    if (!r.item) { unknown++; continue; }
    const l = lines.get(r.item.id) || { name: r.item.name, price: r.item.price, qty: 0 };
    l.qty++; lines.set(r.item.id, l); total += r.item.price;
  }
  const bill = { items: [...lines.values()], unknown, total, currency: state.settings.currency, ts: Date.now() };
  renderBill(bill);
  if (!serverless) fetch('api/bill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bill) }).catch(() => {});
}
function renderBill(b) {
  $('#total').textContent = money(b.total);
  const ul = $('#billList'); ul.innerHTML = '';
  for (const l of b.items) { const li = document.createElement('li'); li.innerHTML = `<span></span><span>${money(l.price * l.qty)}</span>`; li.firstChild.textContent = `${l.name} · MRP ${money(l.price)}${l.qty > 1 ? ' × ' + l.qty : ''}`; ul.append(li); }
  if (b.unknown) { const li = document.createElement('li'); li.className = 'unk'; li.innerHTML = `<span>⚠ ${b.unknown} item(s) not recognised</span><span>—</span>`; ul.append(li); }
}
async function tick() {
  if (!busy && !paused && model && video.readyState >= 2) {
    busy = true;
    try { await (mode === 'checkout' ? detect() : addTick()); } catch (e) { console.error(e); }
    busy = false;
  }
  setTimeout(tick, 300);
}
async function pauseLoop() { paused = true; while (busy) await sleep(20); }

// ---------------- teaching ----------------
function makeSample(e, b) {
  const tc = document.createElement('canvas'); tc.width = tc.height = 56;
  tc.getContext('2d').drawImage(crop, 0, 0, 56, 56);   // crop canvas holds the last embedded item
  return { ...packEmb(e), a: b ? b.area / N : null, t: tc.toDataURL('image/jpeg', 0.7), e };
}
// "+ Photos" on an item already in the inventory: hold it in the box, 5 photos
async function teach(it, shots = 5) {
  if (!model) return toast('Model still loading…');
  await pauseLoop();
  try {
    for (let k = 0; k < shots; k++) {
      hint(`Adding photos of "${it.name}": ${k + 1}/${shots}. Hold it in the box and turn it a little.`);
      await sleep(800);
      snap();
      octx.clearRect(0, 0, overlay.width, overlay.height);
      const r = guideRect();
      drawGuide(r, '#2f7cf6', `${k + 1}/${shots}`);
      const { e } = await embedRect(r);
      it.samples.push(makeSample(e, null));
    }
    save(); renderInv(); toast(`"${it.name}" now has ${it.samples.length} photos`);
  } finally { hint(''); lastSig = committedSig = null; paused = false; }
}

// ---------------- Add stock flow: hold the product up to the camera and turn it ----------------
// No tray needed. Whatever is inside the guide box is the product. A photo is kept automatically
// whenever the view is steady AND shows an angle it hasn't seen yet. Confidence = how well the photos
// it already has can recognise the angles you're showing now (plus enough different photos).
const GUIDE = 0.62, NEW_VIEW = 0.92, KNOWN = 0.82, MIN_PHOTOS = 5, WINDOW = 20, MAX_PHOTOS = 30, CAP_GAP_MS = 350;
const newDraft = () => ({ id: uid(), name: '', price: 0, samples: [] });
let lastCap = 0, sharpRef = 0, recent = [], lastSaved = null, conf = 0, lookalike = null;
draft = newDraft();

const dot = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; };
function guideRect() {
  const vw = frameCv.width, vh = frameCv.height, s = Math.min(vw, vh) * GUIDE;
  return { x: (vw - s) / 2, y: (vh - s) / 2, w: s, h: s };
}
// contrast: is there something with detail in the box? (a blank wall has almost none)
// sharpness: edge strength, drops when the product is moving fast and the photo is blurred
function boxQuality(r) {
  const Z = 96; sctx.drawImage(frameCv, r.x, r.y, r.w, r.h, 0, 0, Z, Z);
  const d = sctx.getImageData(0, 0, Z, Z).data, g = new Float32Array(Z * Z);
  let s = 0, s2 = 0;
  for (let i = 0, j = 0; i < g.length; i++, j += 4) { const v = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]; g[i] = v; s += v; s2 += v * v; }
  const n = Z * Z, contrast = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
  let e = 0;
  for (let y = 1; y < Z - 1; y++) for (let x = 1; x < Z - 1; x++) { const i = y * Z + x; e += Math.abs(4 * g[i] - g[i - 1] - g[i + 1] - g[i - Z] - g[i + Z]); }
  return { contrast, sharp: e / ((Z - 2) * (Z - 2)) };
}
function setCap(text, cls = '') { const el = $('#capState'); el.textContent = text; el.className = 'capstate ' + cls; }
function setConf(p) {
  conf = p;
  $('#confBar span').style.width = p + '%';
  $('#confBar').className = 'confbar ' + (p >= 90 ? 'good' : p >= 60 ? 'mid' : '');
  $('#confPct').textContent = draft.samples.length ? p + '%' : '';
}
function drawGuide(r, color, label) {
  const lw = Math.max(3, overlay.width / 300), fs = Math.max(14, overlay.width / 50);
  octx.setLineDash([lw * 4, lw * 3]); octx.strokeStyle = color; octx.lineWidth = lw;
  octx.strokeRect(r.x, r.y, r.w, r.h); octx.setLineDash([]);
  if (!label) return;
  octx.font = `600 ${fs}px -apple-system, sans-serif`;
  const tw = octx.measureText(label).width + 14, ty = Math.max(0, r.y - fs - 10);
  octx.fillStyle = color; octx.fillRect(r.x, ty, tw, fs + 10);
  octx.fillStyle = '#000'; octx.fillText(label, r.x + 7, ty + fs + 2);
}
function bestSim(e, samples) { let m = 0; for (const s of samples) { const d = dot(e, s.e); if (d > m) m = d; } return m; }
function findLookalike() {
  // which saved product do this product's photos resemble most? (checkout might mix them up)
  let best = null, bestV = 0;
  for (const it of state.items) {
    if (!it.samples.length) continue;
    let tot = 0; for (const s of draft.samples) tot += bestSim(s.e, it.samples);
    const v = tot / draft.samples.length;
    if (v > bestV) { bestV = v; best = it; }
  }
  return bestV >= 0.80 ? { item: best, v: bestV } : null;
}
async function addTick() {
  snap();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const r = guideRect();
  const q = boxQuality(r);
  if (q.contrast < 14) {
    drawGuide(r, '#ffffff', null);
    return setCap(lastSaved ? `Saved "${lastSaved}" ✓ Show the next product inside the box.` : 'Hold the product inside the box.', lastSaved ? 'good' : '');
  }
  const { e } = await embedRect(r);
  sharpRef = Math.max(q.sharp, sharpRef * 0.97);          // remembers how sharp a still photo is
  const steady = q.sharp >= sharpRef * 0.55;              // much blurrier than that = moving too fast
  // right after saving, wait until a different product is shown
  if (lastSaved) {
    const prev = state.items[0];
    if (prev && bestSim(e, prev.samples) > 0.80) { drawGuide(r, '#22c55e', 'Saved ✓'); return setCap(`Saved "${lastSaved}" ✓ Show the next product.`, 'good'); }
    lastSaved = null;
  }
  const n0 = draft.samples.length;
  let near = bestSim(e, draft.samples);
  if (steady && (n0 === 0 || near < NEW_VIEW) && n0 < MAX_PHOTOS && performance.now() - lastCap > CAP_GAP_MS) {
    draft.samples.push(makeSample(e, null)); lastCap = performance.now(); near = 1; renderDraft();
    if (draft.samples.length % 3 === 0) lookalike = findLookalike();
  }
  if (steady) { recent.push(near); if (recent.length > WINDOW) recent.shift(); }
  const n = draft.samples.length;
  // confidence = share of the last few seconds of views it already recognises,
  // scaled down until it has watched long enough, capped until it has enough different photos
  const coverage = recent.length ? recent.filter((v) => v >= KNOWN).length / recent.length : 0;
  let p = Math.round(100 * coverage * Math.min(1, recent.length / WINDOW));
  if (n < MIN_PHOTOS) p = Math.min(p, 50 + n * 6);
  if (lookalike) p = Math.min(p, 70);
  setConf(p);
  const dup = $('#dupNote');
  if (lookalike) { dup.hidden = false; dup.textContent = `⚠ Looks a lot like "${lookalike.item.name}" (MRP ${money(lookalike.item.price)}). If it's the same product, don't save it again. If it's different, show more of the sides that differ.`; }
  else dup.hidden = true;
  const color = p >= 90 ? '#22c55e' : !steady ? '#f59e0b' : '#2f7cf6';
  drawGuide(r, color, `${n} photos · ${p}%`);
  if (!steady) setCap('Too blurry. Turn it a little slower…');
  else if (p >= 90) setCap('✓ Got it. I can recognise this product. Type the name and MRP, then Save.', 'good');
  else if (n < MIN_PHOTOS) setCap(`Learning… turn it to show other sides (${n}/${MIN_PHOTOS} views).`);
  else setCap(`Learning ${p}%: keep turning it, show the front, back and sides.`);
}
function renderDraft() {
  const strip = $('#wStrip'); strip.innerHTML = '';
  draft.samples.slice(-15).forEach((s) => { const im = new Image(); im.src = s.t; strip.append(im); });
  if (!draft.samples.length) setConf(0);
}
function resetDraft() { draft = newDraft(); recent = []; sharpRef = 0; lookalike = null; $('#dupNote').hidden = true; renderDraft(); }
function saveDraft() {
  const name = $('#wName').value.trim(), price = +$('#wPrice').value;
  if (!draft.samples.length) return toast('Show the product to the camera first so it can learn what it looks like');
  if (!name) { $('#wName').focus(); return toast('Type the product name'); }
  if (!(price > 0)) { $('#wPrice').focus(); return toast('Type the MRP'); }
  if (conf < 60 && !confirm(`Confidence is only ${conf}%. Checkout may not recognise it well. Save anyway?`)) return;
  draft.name = name; draft.price = price;
  state.items.unshift(draft);
  save(); renderInv();
  toast(`Saved "${name}" · MRP ${money(price)} ✓`);
  lastSaved = name;
  resetDraft();
  $('#wName').value = ''; $('#wPrice').value = '';
}

// ---------------- the two flows ----------------
function setMode(m) {
  mode = m === 'add' ? 'add' : 'checkout';
  if (location.hash !== '#' + mode) history.replaceState(null, '', '#' + mode);
  $('#view-checkout').hidden = mode !== 'checkout';
  $('#view-add').hidden = mode !== 'add';
  $('#calib').hidden = $('.settings').hidden = mode === 'add';   // tray tools only matter at checkout
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.mode === mode));
  octx.clearRect(0, 0, overlay.width, overlay.height);
  lastSig = committedSig = null;
  hint('');
  if (mode === 'add') { recent = []; sharpRef = 0; }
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
          <button class="teach">+ Photos</button>
          <button class="clear">Clear photos</button>
          <button class="danger del">Delete</button>
          <span></span>
        </div>
        <div class="strip"></div>
      </div>`;
    const first = it.samples[0];
    if (first) li.querySelector('.thumb').style.backgroundImage = `url(${first.t})`;
    li.querySelector('.nm').value = it.name;
    li.querySelector('.pr').value = it.price;
    li.querySelector('.acts span').textContent = `MRP ${money(it.price)} · ${it.samples.length} photos`;
    const strip = li.querySelector('.strip');
    it.samples.slice(-12).forEach((s) => { const im = new Image(); im.src = s.t; strip.append(im); });
    li.querySelector('.nm').onchange = (e) => { it.name = e.target.value.trim() || it.name; save(); committedSig = null; };
    li.querySelector('.pr').onchange = (e) => { it.price = +e.target.value || 0; save(); committedSig = null; };
    li.querySelector('.teach').onclick = () => teach(it);
    li.querySelector('.clear').onclick = () => { if (confirm(`Remove all photos of "${it.name}"?`)) { it.samples = []; save(); renderInv(); } };
    li.querySelector('.del').onclick = () => { if (confirm(`Delete "${it.name}"?`)) { state.items = state.items.filter((x) => x !== it); save(); renderInv(); committedSig = null; } };
    ul.append(li);
  }
}
function bindUI() {
  const S = state.settings;
  const diff = $('#diff'), match = $('#match');
  diff.value = S.diff; $('#diffOut').textContent = S.diff;
  match.value = S.match; $('#matchOut').textContent = S.match;
  diff.oninput = () => { S.diff = +diff.value; $('#diffOut').textContent = S.diff; save(); };
  match.oninput = () => { S.match = +match.value; $('#matchOut').textContent = S.match; save(); committedSig = null; };
  $('#ignoreEdge').checked = S.ignoreEdge; $('#ignoreEdge').onchange = (e) => { S.ignoreEdge = e.target.checked; save(); };
  $('#showMask').checked = S.showMask; $('#showMask').onchange = (e) => { S.showMask = e.target.checked; save(); };
  $('#calib').onclick = async () => { await pauseLoop(); try { await calibrate(); } finally { paused = false; } };
  $('#camSel').onchange = async (e) => { await pauseLoop(); try { await startCam(e.target.value); toast('Camera changed. Calibrate the tray again.'); } finally { paused = false; } };
  // --- Add stock flow ---
  $('#wSave').onclick = saveDraft;
  $('#wPrice').onkeydown = (e) => { if (e.key === 'Enter') saveDraft(); };
  $('#wName').onkeydown = (e) => { if (e.key === 'Enter') $('#wPrice').focus(); };
  $('#wRetake').onclick = () => { lastSaved = null; resetDraft(); };
  document.querySelectorAll('.tabs a').forEach((a) => { a.onclick = (e) => { e.preventDefault(); setMode(a.dataset.mode); }; });
  window.addEventListener('hashchange', () => setMode(location.hash === '#add' ? 'add' : 'checkout'));
  $('#exportBtn').onclick = async () => {
    const file = new File([JSON.stringify({ app: 'traycount', v: 1, items: serializeItems() })], 'traycount-inventory.json', { type: 'application/json' });
    // phone: open the share sheet (AirDrop / WhatsApp / Files); laptop: download the file
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'TrayCount inventory' }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  };
  $('#importFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      const incoming = (d.items || []).map(hydrate);
      const ids = new Set(state.items.map((i) => i.id));
      for (const it of incoming) {
        if (!ids.has(it.id)) state.items.push(it);
        else Object.assign(state.items.find((x) => x.id === it.id), it);   // same product: take the imported version
      }
      save(); renderInv(); toast(`Imported ${incoming.length} items`);
    } catch (err) { toast('That file is not a TrayCount inventory'); }
    e.target.value = '';
  };
  fetch('api/info').then((r) => r.json()).then((j) => {
    $('#phoneLink').innerHTML = `On your phone (same Wi-Fi), open <b></b>`;
    $('#phoneLink b').textContent = j.display;
  }).catch(() => {
    serverless = true;
    $('#phoneLink').textContent = location.hostname.endsWith('github.io')
      ? 'Online version: you can open this same link on your phone and use its camera. The live bill screen on the phone needs "python3 server.py" on the Mac.'
      : 'Start it with "python3 server.py" to show the bill on your phone.';
  });
}

async function main() {
  load(); bindUI(); renderInv();
  setMode(location.hash === '#add' ? 'add' : 'checkout');
  if (!window.isSecureContext) { setStatus('Open this page as http://localhost:8000 so the camera is allowed'); }
  try {
    setStatus('Starting camera…');
    await startCam();
    listCams();
  } catch (e) {
    setStatus('Camera blocked: ' + e.message); hint('Allow camera access for this page in your browser, then reload.'); return;
  }
  try {
    setStatus('Loading the AI model (≈2 MB, only downloaded the first time)…');
    await tf.ready();
    model = await mobilenet.load({ version: 2, alpha: 0.5 });
    setStatus(`Ready · ${tf.getBackend()} · runs entirely in this browser`);
  } catch (e) {
    setStatus('Could not load the model (are you online the first time?): ' + e.message); return;
  }
  tick();
}
main();
