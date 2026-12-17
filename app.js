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
const hist = [];                               // last few checkout looks, for a steady bill
let camId = '';
// tray area for the current camera, in the small 160-px grid (whole view if not set)
function roiGrid() {
  const r = (state.settings.rois || {})[camId];
  if (!r) return { x0: 0, y0: 0, x1: SW - 1, y1: SH - 1, set: false };
  return { x0: Math.max(0, Math.round(r.x * SW)), y0: Math.max(0, Math.round(r.y * SH)),
           x1: Math.min(SW - 1, Math.round((r.x + r.w) * SW)), y1: Math.min(SH - 1, Math.round((r.y + r.h) * SH)), set: true };
}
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
const serializeItems = () => state.items.map((it) => ({ id: it.id, name: it.name, price: it.price, samples: it.samples.map(({ q, m, a, t, side }) => ({ q, m, a, t, side })) }));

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
    if (mergeDuplicates()) save();
  } catch (e) { console.warn(e); }
}
// Products saved twice with the same name and price become one product (photos combined).
function mergeDuplicates() {
  const seen = new Map(); let merged = 0;
  state.items = state.items.filter((it) => {
    const k = it.name.trim().toLowerCase() + '|' + it.price;
    const first = seen.get(k);
    if (!first) { seen.set(k, it); return true; }
    first.samples = first.samples.concat(it.samples); merged++; return false;
  });
  return merged;
}

// ---------------- camera ----------------
async function startCam(deviceId) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  const v = { width: { ideal: 1280 }, height: { ideal: 720 } };
  if (deviceId) v.deviceId = { exact: deviceId };
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: v });
  camId = stream.getVideoTracks()[0].getSettings().deviceId || '';
  video.srcObject = stream;
  await video.play();
  const vw = video.videoWidth, vh = video.videoHeight;
  overlay.width = frameCv.width = vw; overlay.height = frameCv.height = vh;
  SH = Math.round(SW * vh / vw); N = SW * SH;
  small.width = maskCv.width = SW; small.height = maskCv.height = SH;
  // each camera has its own empty-tray photo (MacBook camera and iPhone see the tray differently)
  const sb = (state.settings.bgs || {})[camId] || (state._savedBg && !state._savedBg.cam ? state._savedBg : null);
  state.bg = sb && sb.w === SW && sb.h === SH ? bytesFromB64(sb.d) : null;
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
  state.settings.bgs = { ...(state.settings.bgs || {}), [camId]: { w: SW, h: SH, d: b64FromBytes(state.bg), cam: camId } };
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
  const R = roiGrid();                                // ignore everything outside the tray area
  if (R.set) for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) if (x < R.x0 || x > R.x1 || y < R.y0 || y > R.y1) m[y * SW + x] = 0;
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
    // touching the edge of the view / tray area = a hand, arm or leg coming in: ignore
    const edge = x0 <= R.x0 || y0 <= R.y0 || x1 >= R.x1 || y1 >= R.y1;
    if (edge && state.settings.ignoreEdge) continue;
    blobs.push({ x0, y0, x1, y1, area, edge, id });
  }
  blobs.sort((a, b) => b.area - a.area);
  let changed = 0; for (let i = 0; i < N; i++) changed += m[i];
  const roiArea = (R.x1 - R.x0 + 1) * (R.y1 - R.y0 + 1);
  return { mask: m, blobs, changed: changed / roiArea, lab };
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
function classify(e, a, strict = false) {
  // best score per product, then compare the winner with the best *different* product
  const key = (it) => it.name.trim().toLowerCase();
  let best = null, bestS = -1;
  const per = [];
  for (const it of state.items) {
    let s1 = -1;
    for (const s of it.samples) {
      let d = 0; const se = s.e;
      for (let i = 0; i < e.length; i++) d += e[i] * se[i];
      if (s.a && a) d -= Math.min(0.12, 0.08 * Math.abs(Math.log(a / s.a))); // size: a phone is bigger than a remote
      if (d > s1) s1 = d;
    }
    per.push([it, s1]);
    if (s1 > bestS) { bestS = s1; best = it; }
  }
  let second = 0.40;                                    // ≈ how similar two unrelated things look
  for (const [it, s1] of per) if (best && key(it) !== key(best) && s1 > second) second = s1;
  const m = state.settings.match;
  // sure match, or (not when scanning) a weaker match clearly ahead of every other product
  const ok = strict ? bestS >= m && bestS - second >= 0.04
    : bestS >= m || (bestS >= m - 0.15 && bestS - second >= 0.10);
  return ok ? { item: best, score: bestS } : { item: null, score: bestS, guess: best };
}

// ---------------- main loop ----------------
async function detect() {
  snap();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  if (!state.bg) { hint('Take everything off the tray and press "Calibrate empty tray".'); commit([]); return; }
  const { mask, blobs, changed, lab } = segment(grab());
  if (state.settings.showMask) drawMask(mask);
  drawRoi();
  // most of the picture changed: the camera, tray, cloth or light moved. Don't guess.
  if (changed > 0.55) {
    hint('⚠ The view no longer matches the empty-tray photo (camera, tray, cloth or light moved). Take everything off the tray and press "Calibrate empty tray".');
    commit([], true); return;
  }
  const results = [];
  for (const b of blobs.slice(0, 10)) {
    // products touching each other form one region: split it where it narrows between them
    for (const part of splitBlob(lab, b)) {
      const { e, box } = await embedBlob(part);
      const r = { ...classify(e, part.area / N), box };
      if (part.area / N > 0.06) {                            // big region: maybe several products touching
        const hits = await scanRegion(box, mask);
        if (hits.length >= 2 || (!r.item && hits.length)) { results.push(...hits); continue; }
      }
      if (r.item || !part.edge) results.push(r);
    }
  }
  // the same product found twice in one place (or two labels on one spot): keep the best
  results.sort((a, b) => (b.score || 0) - (a.score || 0));
  const final = [];
  for (const r of results) {
    const dup = final.some((k) => overlap(k.box, r.box) > 0.6 || (r.item && k.item && k.item.id === r.item.id && overlap(k.box, r.box) > 0.2));
    if (!dup) final.push(r);
  }
  if (!paused) hint(!state.items.length ? 'No products yet. Add them in the "Add stock" tab.'
    : !roiGrid().set ? 'Tip: press "Set tray area" and drag a box around the tray, so hands, legs and the floor are ignored.'
    : blobs.length ? '' : 'Tray is empty.');
  drawResults(final);
  commit(final);
}
// Split one region into separate products: shrink it step by step until it falls apart into
// several solid pieces, then grow those pieces back to fill the original region.
function splitBlob(lab, b) {
  const W = b.x1 - b.x0 + 1, H = b.y1 - b.y0 + 1;
  let m = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) m[y * W + x] = lab[(y + b.y0) * SW + x + b.x0] === b.id ? 1 : 0;
  const orig = m, minPart = Math.max(20, N * 0.004);
  const comps = (mm) => {
    const L = new Int32Array(W * H), out = []; let id = 0;
    for (let i = 0; i < W * H; i++) {
      if (!mm[i] || L[i]) continue;
      id++; const st = [i]; L[i] = id; let area = 0;
      while (st.length) {
        const p = st.pop(), x = p % W, y = (p / W) | 0; area++;
        for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1])
          if (q >= 0 && mm[q] && !L[q]) { L[q] = id; st.push(q); }
      }
      out.push({ id, area });
    }
    return { L, out };
  };
  for (let k = 0; k < 8; k++) {
    const e = new Uint8Array(W * H);                       // erode once
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      e[i] = m[i] && m[i - 1] && m[i + 1] && m[i - W] && m[i + W] ? 1 : 0;
    }
    m = e;
    const { L, out } = comps(m);
    const big = out.filter((c) => c.area >= minPart / (k + 2));
    if (!big.length) break;
    if (big.length < 2) continue;
    // grow the seeds back inside the original region (closest seed wins)
    const own = new Int32Array(W * H), q = [];
    const keep = new Set(big.map((c) => c.id));
    for (let i = 0; i < W * H; i++) if (keep.has(L[i])) { own[i] = L[i]; q.push(i); }
    for (let h = 0; h < q.length; h++) {
      const p = q[h], x = p % W, y = (p / W) | 0;
      for (const n of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1])
        if (n >= 0 && orig[n] && !own[n]) { own[n] = own[p]; q.push(n); }
    }
    const parts = big.map((c) => ({ id: c.id, x0: SW, y0: SH, x1: 0, y1: 0, area: 0 }));
    const byId = new Map(parts.map((pp) => [pp.id, pp]));
    for (let i = 0; i < W * H; i++) {
      const pp = byId.get(own[i]); if (!pp) continue;
      const x = (i % W) + b.x0, y = ((i / W) | 0) + b.y0;
      pp.area++; if (x < pp.x0) pp.x0 = x; if (x > pp.x1) pp.x1 = x; if (y < pp.y0) pp.y0 = y; if (y > pp.y1) pp.y1 = y;
    }
    return parts.filter((pp) => pp.area >= minPart)
      .map((pp) => ({ ...pp, edge: pp.x0 === 0 || pp.y0 === 0 || pp.x1 === SW - 1 || pp.y1 === SH - 1 }));
  }
  return [b];
}
function drawRoi() {
  const R = roiGrid(); if (!R.set) return;
  const sx = frameCv.width / SW, sy = frameCv.height / SH, lw = Math.max(2, overlay.width / 500);
  octx.setLineDash([lw * 5, lw * 4]); octx.strokeStyle = 'rgba(255,255,255,.7)'; octx.lineWidth = lw;
  octx.strokeRect(R.x0 * sx, R.y0 * sy, (R.x1 - R.x0 + 1) * sx, (R.y1 - R.y0 + 1) * sy); octx.setLineDash([]);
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
  state.settings.rois = rois; save();
  hist.length = 0; lastSig = committedSig = null; hint(''); paused = false;
}
function blobBox(b) {
  const sx = frameCv.width / SW, sy = frameCv.height / SH;
  return { x: b.x0 * sx, y: b.y0 * sy, w: (b.x1 - b.x0 + 1) * sx, h: (b.y1 - b.y0 + 1) * sy };
}
// Look for known products inside a region by checking square windows of a few sizes.
// Used when products touch each other (one merged region) or when the empty-tray photo is out of date.
async function scanRegion(R, mask) {
  // windows a bit bigger than a product, so each one shows a product with some space around it,
  // like the saved photos do; they may reach outside the region
  const vw = frameCv.width, vh = frameCv.height, wins = [];
  for (const f of [0.3, 0.45, 0.6]) {
    const size = Math.min(f * vh, vw, vh), step = size * 0.35;
    const xs = [], ys = [];
    for (let c = R.x + size * 0.3; c <= R.x + R.w - size * 0.3 + 1; c += step) xs.push(c);
    for (let c = R.y + size * 0.3; c <= R.y + R.h - size * 0.3 + 1; c += step) ys.push(c);
    if (!xs.length) xs.push(R.x + R.w / 2);
    if (!ys.length) ys.push(R.y + R.h / 2);
    for (const cy of ys) for (const cx of xs)
      wins.push({ x: Math.min(Math.max(0, cx - size / 2), vw - size), y: Math.min(Math.max(0, cy - size / 2), vh - size), w: size, h: size, cx, cy });
  }
  const hits = [];
  for (const w of wins.slice(0, 60)) {
    if (mask && maskShare(mask, w) < 0.2) continue;     // mostly empty tray: skip
    const { e } = await embedRect(w);
    const r = classify(e, null, true);
    if (r.item) hits.push({ ...r, win: w });
  }
  // one product per place: drop a weaker window that overlaps a kept window of the same product,
  // or whose centre is close to a kept window's centre
  hits.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const h of hits) {
    const clash = kept.some((k) => {
      const d = Math.hypot(k.win.cx - h.win.cx, k.win.cy - h.win.cy);
      return (k.item.name === h.item.name && overlap(k.win, h.win) > 0.3) || d < 0.3 * Math.min(k.win.w, h.win.w);
    });
    if (!clash) kept.push(h);
  }
  // draw each box inside the region, around the window's centre
  return kept.map((h) => {
    const half = h.win.w * 0.35;
    const x0 = Math.max(R.x, h.win.cx - half), x1 = Math.min(R.x + R.w, h.win.cx + half);
    const y0 = Math.max(R.y, h.win.cy - half), y1 = Math.min(R.y + R.h, h.win.cy + half);
    return { item: h.item, score: h.score, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
  });
}
function maskShare(m, w) {
  const sx = SW / frameCv.width, sy = SH / frameCv.height;
  const x0 = Math.max(0, Math.floor(w.x * sx)), x1 = Math.min(SW - 1, Math.floor((w.x + w.w) * sx));
  const y0 = Math.max(0, Math.floor(w.y * sy)), y1 = Math.min(SH - 1, Math.floor((w.y + w.h) * sy));
  let on = 0, all = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { all++; on += m[y * SW + x]; }
  return all ? on / all : 0;
}
function overlap(a, b) {   // intersection ÷ smaller box
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / Math.min(a.w * a.h, b.w * b.h);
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
function commit(rs, stale = false) {
  // the camera picture flickers, so the bill uses the middle value of the last 5 looks
  hist.push({ counts: rs.reduce((m, r) => (r.item && m.set(r.item.id, (m.get(r.item.id) || 0) + 1), m), new Map()),
              unk: rs.filter((r) => !r.item).length, stale });
  if (hist.length > 5) hist.shift();
  const mid = (a) => { a = [...a].sort((x, y) => x - y); return a[a.length >> 1]; };
  const isStale = mid(hist.map((h) => (h.stale ? 1 : 0))) === 1;
  const lines = []; let total = 0;
  if (!isStale) for (const id of new Set(hist.flatMap((h) => [...h.counts.keys()]))) {
    const qty = mid(hist.map((h) => h.counts.get(id) || 0));
    const it = state.items.find((x) => x.id === id);
    if (qty > 0 && it) { lines.push({ name: it.name, price: it.price, qty }); total += it.price * qty; }
  }
  lines.sort((a, b) => a.name.localeCompare(b.name));
  const unknown = isStale ? 0 : mid(hist.map((h) => h.unk));
  const sig = JSON.stringify([lines, unknown, isStale]);
  if (sig === committedSig) return;
  committedSig = sig;
  const bill = { items: lines, unknown, total, stale: isStale, currency: state.settings.currency, ts: Date.now() };
  renderBill(bill);
  if (!serverless) fetch('api/bill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bill) }).catch(() => {});
}
function renderBill(b) {
  $('#total').textContent = money(b.total);
  const ul = $('#billList'); ul.innerHTML = '';
  for (const l of b.items) { const li = document.createElement('li'); li.innerHTML = `<span></span><span>${money(l.price * l.qty)}</span>`; li.firstChild.textContent = `${l.name} · MRP ${money(l.price)}${l.qty > 1 ? ' × ' + l.qty : ''}`; ul.append(li); }
  if (b.unknown) { const li = document.createElement('li'); li.className = 'unk'; li.innerHTML = `<span>⚠ ${b.unknown} item(s) not recognised</span><span>—</span>`; ul.append(li); }
  if (b.stale) { const li = document.createElement('li'); li.className = 'unk'; li.innerHTML = '<span>⚠ Recalibrate the empty tray</span><span>—</span>'; ul.append(li); }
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

// ---------------- Add stock flow: one FRONT photo + one BACK photo, then name + MRP ----------------
// No tray needed: hold the product up to the MacBook camera, inside the guide box.
// Each photo is the sharpest of a few frames. From that one photo we also store zoomed-in
// versions, because at checkout the product looks smaller on the tray than in your hand.
const GUIDE = 0.62, ZOOMS = [1, 0.85, 0.7];
const newDraft = () => ({ id: uid(), name: '', price: 0, samples: [] });
let lookalike = null;
draft = newDraft();

const dot = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; };
function guideRect() {
  const vw = frameCv.width, vh = frameCv.height, s = Math.min(vw, vh) * GUIDE;
  return { x: (vw - s) / 2, y: (vh - s) / 2, w: s, h: s };
}
// contrast: is something with detail in the box? sharpness: edge strength (drops with motion blur)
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
function findLookalike(samples, skipId) {
  let best = null, bestV = 0;
  for (const it of state.items) {
    if (it.id === skipId || !it.samples.length) continue;
    let tot = 0; for (const s of samples) tot += bestSim(s.e, it.samples);
    const v = tot / samples.length;
    if (v > bestV) { bestV = v; best = it; }
  }
  return bestV >= 0.80 ? { item: best, v: bestV } : null;
}
const nextSide = () => (!draft.samples.some((s) => s.side === 'front') ? 'front' : !draft.samples.some((s) => s.side === 'back') ? 'back' : null);

// live view: just the guide box (no automatic photos)
async function addTick() {
  snap();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const side = nextSide();
  drawGuide(guideRect(), side ? '#ffffff' : '#22c55e', side ? `Show the ${side.toUpperCase()}` : 'Front + back ✓');
}
// take the sharpest of 4 frames over ~0.5 s, embed it at 3 zoom levels
async function capturePhoto(side) {
  let best = null;
  for (let k = 0; k < 4; k++) {
    snap(); const r = guideRect(), q = boxQuality(r);
    if (!best || q.sharp > best.q.sharp) {
      const c = document.createElement('canvas'); c.width = c.height = 320;
      c.getContext('2d').drawImage(frameCv, r.x, r.y, r.w, r.h, 0, 0, 320, 320);
      best = { q, c };
    }
    await sleep(130);
  }
  if (best.q.contrast < 14) return null;                 // blank wall / nothing in the box
  return photoToSamples(best.c, side);
}
// a 320×320 photo (camera or uploaded) -> stored fingerprints at 3 zoom levels + one thumbnail
async function photoToSamples(c, side) {
  const out = [];
  for (const z of ZOOMS) {
    const s = 320 * z, o = (320 - s) / 2;
    cctx.drawImage(c, o, o, s, s, 0, 0, CROP, CROP);
    const t = tf.tidy(() => { const e = model.infer(crop, true).squeeze(); return e.div(e.norm()); });
    const e = new Float32Array(await t.data()); t.dispose();
    out.push({ ...packEmb(e), a: null, e, side, t: null });
  }
  const tc = document.createElement('canvas'); tc.width = tc.height = 120;
  tc.getContext('2d').drawImage(c, 0, 0, 120, 120);
  out[0].t = tc.toDataURL('image/jpeg', 0.75);        // one visible photo per side
  return out;
}
function makeSample(e, b) {   // used by checkout-side code paths that still pass a tray blob
  const tc = document.createElement('canvas'); tc.width = tc.height = 56;
  tc.getContext('2d').drawImage(crop, 0, 0, 56, 56);
  return { ...packEmb(e), a: b ? b.area / N : null, t: tc.toDataURL('image/jpeg', 0.7), e };
}
async function takeSide(side) {
  if (!model) return toast('Model still loading…');
  const btn = $('#wShot'); btn.disabled = true;
  await pauseLoop();
  try {
    const shots = await capturePhoto(side);
    if (!shots) return toast('Nothing in the box. Hold the product inside the dashed box.');
    draft.samples = draft.samples.filter((s) => s.side !== side).concat(shots);
    lookalike = findLookalike(draft.samples, draft.id);
    renderDraft();
  } finally { paused = false; btn.disabled = false; }
}
// ---- uploaded photos (Add stock only) ----
// Fit the whole picture into a square (nothing cut off), padding with the picture's own edge colour.
async function fileToSquare(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { throw new Error(`Couldn't open "${file.name}". Use a JPG or PNG (iPhone HEIC photos: export as JPG first).`); }
  const c = document.createElement('canvas'); c.width = c.height = 320;
  const x = c.getContext('2d');
  const probe = document.createElement('canvas'); probe.width = probe.height = 8;
  const px = probe.getContext('2d'); px.drawImage(bmp, 0, 0, 8, 8);
  const d = px.getImageData(0, 0, 8, 8).data; let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < 64; i++) { const xx = i % 8, yy = (i / 8) | 0; if (xx && yy && xx < 7 && yy < 7) continue; r += d[i * 4]; g += d[i * 4 + 1]; b += d[i * 4 + 2]; n++; }
  x.fillStyle = `rgb(${r / n | 0},${g / n | 0},${b / n | 0})`; x.fillRect(0, 0, 320, 320);
  const k = 320 / Math.max(bmp.width, bmp.height), w = bmp.width * k, h = bmp.height * k;
  x.drawImage(bmp, (320 - w) / 2, (320 - h) / 2, w, h);
  bmp.close && bmp.close();
  return c;
}
async function uploadPhotos(files, side) {
  if (!model) return toast('Model still loading…');
  files = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic)$/i.test(f.name));
  if (!files.length) return toast('That is not an image file');
  // one file + a chosen side -> that side; otherwise fill the empty sides in order (front, then back)
  const sides = side ? [side] : ['front', 'back'].filter((s) => !draft.samples.some((x) => x.side === s));
  if (!sides.length) sides.push('front', 'back');
  await pauseLoop();
  try {
    for (let i = 0; i < Math.min(files.length, sides.length); i++) {
      const shots = await photoToSamples(await fileToSquare(files[i]), sides[i]);
      draft.samples = draft.samples.filter((s) => s.side !== sides[i]).concat(shots);
    }
    if (files.length > sides.length) toast('Only front and back are needed, so extra photos were skipped');
    lookalike = findLookalike(draft.samples, draft.id);
    renderDraft();
  } catch (e) { toast(e.message); }
  finally { paused = false; }
}
function renderDraft() {
  for (const side of ['front', 'back']) {
    const s = draft.samples.find((x) => x.side === side && x.t);
    const slot = $('#slot-' + side);
    slot.style.backgroundImage = s ? `url(${s.t})` : '';
    slot.classList.toggle('done', !!s);
  }
  const side = nextSide();
  $('#wShot').textContent = side ? `📷 Take ${side} photo` : '✓ Both photos taken';
  $('#wShot').disabled = !side;
  setCap(side === 'front' ? 'Hold the FRONT of the product inside the box, then tap the button.'
    : side === 'back' ? 'Now turn it around: hold the BACK inside the box, then tap.'
    : '✓ Photos done. Type the name and MRP, then Save.', side ? '' : 'good');
  const dup = $('#dupNote');
  if (lookalike) { dup.hidden = false; dup.textContent = `⚠ Looks a lot like "${lookalike.item.name}" (MRP ${money(lookalike.item.price)}). If it's the same product, don't save it again.`; }
  else dup.hidden = true;
}
function setCap(text, cls = '') { const el = $('#capState'); el.textContent = text; el.className = 'capstate ' + cls; }
function resetDraft() { draft = newDraft(); lookalike = null; renderDraft(); }
function saveDraft() {
  const name = $('#wName').value.trim(), price = +$('#wPrice').value;
  if (nextSide()) return toast(`Take the ${nextSide()} photo first`);
  if (!name) { $('#wName').focus(); return toast('Type the product name'); }
  if (!(price > 0)) { $('#wPrice').focus(); return toast('Type the MRP'); }
  draft.name = name; draft.price = price;
  state.items = state.items.filter((x) => x.id !== draft.id); state.items.unshift(draft);
  if (mergeDuplicates()) toast(`Added these photos to the existing "${name}"`);
  save(); renderInv();
  toast(`Saved "${name}" · MRP ${money(price)} ✓`);
  resetDraft();
  $('#wName').value = ''; $('#wPrice').value = '';
}
// "Retake photos" on an item already in the inventory
function teach(it) {
  draft = { id: it.id, name: it.name, price: it.price, samples: [] };   // same id: Save replaces it
  lookalike = null;
  setMode('add'); $('#wName').value = it.name; $('#wPrice').value = it.price;
  renderDraft(); window.scrollTo({ top: 0, behavior: 'smooth' });
  toast(`Retaking photos of "${it.name}". Take front + back, then Save.`);
}

// ---------------- the two flows ----------------
function setMode(m) {
  mode = m === 'add' ? 'add' : 'checkout';
  if (location.hash !== '#' + mode) history.replaceState(null, '', '#' + mode);
  $('#view-checkout').hidden = mode !== 'checkout';
  $('#view-add').hidden = mode !== 'add';
  $('#calib').hidden = $('#roiBtn').hidden = $('.settings').hidden = mode === 'add';
  hist.length = 0;   // tray tools only matter at checkout
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.mode === mode));
  octx.clearRect(0, 0, overlay.width, overlay.height);
  lastSig = committedSig = null;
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
          <button class="clear">Clear photos</button>
          <button class="danger del">Delete</button>
          <span></span>
        </div>
        <div class="strip"></div>
      </div>`;
    const first = it.samples.find((s) => s.t);
    if (first) li.querySelector('.thumb').style.backgroundImage = `url(${first.t})`;
    li.querySelector('.nm').value = it.name;
    li.querySelector('.pr').value = it.price;
    li.querySelector('.acts span').textContent = `MRP ${money(it.price)} · ${it.samples.length} photos`;
    const strip = li.querySelector('.strip');
    it.samples.filter((s) => s.t).slice(-6).forEach((s) => { const im = new Image(); im.src = s.t; strip.append(im); });
    li.querySelector('.nm').onchange = (e) => { it.name = e.target.value.trim() || it.name; if (mergeDuplicates()) { toast(`Merged with the other "${it.name}" ✓`); renderInv(); } save(); committedSig = null; };
    li.querySelector('.pr').onchange = (e) => { it.price = +e.target.value || 0; if (mergeDuplicates()) { toast(`Merged with the other "${it.name}" ✓`); renderInv(); } save(); committedSig = null; };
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
  $('#camSel').onchange = async (e) => {
    await pauseLoop();
    try {
      await startCam(e.target.value);
      state.settings.camId = camId; save();
      lastSig = committedSig = null;
      toast(state.bg ? 'Camera changed ✓' : 'Camera changed. In Checkout, press "Calibrate empty tray" once for this camera.');
    } catch (err) { toast('Could not open that camera: ' + err.message); listCams(); }
    finally { paused = false; }
  };
  $('#camRefresh').onclick = () => listCams();
  $('#roiBtn').onclick = () => { if (mode === 'checkout') setTrayArea(); };
  // iPhone (Continuity Camera) appears/disappears while the page is open
  navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener('devicechange', () => listCams());
  // --- Add stock flow ---
  $('#wSave').onclick = saveDraft;
  $('#wPrice').onkeydown = (e) => { if (e.key === 'Enter') saveDraft(); };
  $('#wName').onkeydown = (e) => { if (e.key === 'Enter') $('#wPrice').focus(); };
  $('#wRetake').onclick = () => resetDraft();
  $('#wShot').onclick = () => { const side = nextSide(); if (side) takeSide(side); };
  $('#slot-front').onclick = () => takeSide('front');
  $('#slot-back').onclick = () => takeSide('back');
  // uploads: main button fills the empty side(s); the small buttons under each slot replace that side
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
  $('#exportBtn').onclick = async () => {
    const file = new File([JSON.stringify({ app: 'traycount', v: 1, items: serializeItems() })], 'traycount-inventory.json', { type: 'application/json' });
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
      ? 'Online version: to show the bill on your phone too, run "python3 server.py" on the Mac and use http://localhost:8000 instead.'
      : 'Start it with "python3 server.py" to show the bill on your phone.';
  });
}

async function main() {
  load(); bindUI(); renderInv();
  setMode(location.hash === '#add' ? 'add' : 'checkout');
  if (!window.isSecureContext) { setStatus('Open this page as http://localhost:8000 so the camera is allowed'); }
  try {
    setStatus('Starting camera…');
    // reopen the camera you used last time (e.g. your iPhone); fall back to the default one
    try { await startCam(state.settings.camId || undefined); }
    catch (e) { if (!state.settings.camId) throw e; await startCam(); }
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
