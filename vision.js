'use strict';
/*
  TrayCount vision (v2) — DINOv2 "patch matching"
  ------------------------------------------------
  The picture is cut into small squares (patches, 14×14 px). DINOv2, a free model that runs in this
  browser, describes every square with 384 numbers. A square of Amul chocolate wrapper gets numbers
  close to the squares of your Amul chocolate photo, wherever and however it lies on the tray.

  1. Add stock: from each product photo we keep the squares that are the product (not the
     background), at 3 sizes, because on the tray it may look bigger or smaller than in the photo.
  2. Empty tray: every square of the empty tray is "background".
  3. Checkout: every square is labelled with the product (or background) it looks most like.
     Squares with the same label that touch form one product. Touching products are fine,
     because their squares get different labels.
*/
const Vision = (() => {
  const MODEL_ID = 'onnx-community/dinov2-with-registers-small';
  const TJS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
  const P = 14, D = 384, REG = 5;                // patch size, numbers per patch, CLS + 4 register tokens
  const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
  // Phones have far less memory: an 820-px picture makes the model use several hundred MB at once,
  // and Safari closes the tab. So on phones and tablets product photos are learned at 2 sizes, not 3.
  const MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  const REF_SIDES = MOBILE ? [420, 588] : [420, 588, 820];   // product photo is learned at these sizes (long side, px)
  const QUICK = MOBILE ? 336 : 392;              // Add stock: quick low-res look while you show the product
  const VERSION = 'dinov2r-s/1';                 // stored features are tied to this; change → recompute
  let model = null, T = null, device = 'wasm';

  async function init(onStatus = () => {}) {
    T = await import(TJS);
    T.env.allowLocalModels = false;
    const tries = [];
    if (navigator.gpu) tries.push({ device: 'webgpu', dtype: 'fp16' });
    tries.push({ device: 'wasm', dtype: 'q8' });
    let err;
    for (const t of tries) {
      try {
        onStatus(`Downloading the recognition model (${t.dtype === 'q8' ? '24' : '44'} MB, only the first time)…`);
        model = await T.AutoModel.from_pretrained(MODEL_ID, { ...t, progress_callback: (p) => {
          if (p.status === 'progress' && p.total) onStatus(`Downloading the recognition model… ${Math.round(p.loaded / p.total * 100)}%`);
        } });
        device = t.device;
        await features(blank(56, 56));            // warm-up (and proves this device works)
        return device;
      } catch (e) { err = e; console.warn('model on', t.device, 'failed:', e); model = null; }
    }
    throw err;
  }
  function blank(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

  // draw src (canvas/video/image, optionally a sub-rect) so its LONG side ≈ longSide, size rounded to 14 px
  function prep(src, longSide, rect) {
    const sw = rect ? rect.w : (src.videoWidth || src.width), sh = rect ? rect.h : (src.videoHeight || src.height);
    const k = longSide / Math.max(sw, sh);
    const W = Math.max(P, Math.round(sw * k / P) * P), H = Math.max(P, Math.round(sh * k / P) * P);
    const c = blank(W, H), x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingQuality = 'high';
    if (rect) x.drawImage(src, rect.x, rect.y, rect.w, rect.h, 0, 0, W, H); else x.drawImage(src, 0, 0, W, H);
    return c;
  }
  // canvas (size multiple of 14) → { gw, gh, F: Float32Array(gw*gh*384), each patch unit length }
  async function features(c) {
    const W = c.width, H = c.height, n = W * H;
    const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const x = new Float32Array(3 * n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      x[i] = (px[j] / 255 - MEAN[0]) / STD[0];
      x[n + i] = (px[j + 1] / 255 - MEAN[1]) / STD[1];
      x[2 * n + i] = (px[j + 2] / 255 - MEAN[2]) / STD[2];
    }
    const out = await model({ pixel_values: new T.Tensor('float32', x, [1, 3, H, W]) });
    const h = out.last_hidden_state, all = h.data instanceof Float32Array ? h.data : Float32Array.from(h.data);
    const gw = W / P, gh = H / P, F = all.slice(REG * D, (REG + gw * gh) * D);
    h.dispose && h.dispose();
    for (let i = 0; i < gw * gh; i++) {
      let s = 0; for (let d = 0; d < D; d++) s += F[i * D + d] ** 2;
      s = 1 / (Math.sqrt(s) || 1); for (let d = 0; d < D; d++) F[i * D + d] *= s;
    }
    return { gw, gh, F };
  }
  const dot = (A, i, B, j) => { let s = 0; const a = i * D, b = j * D; for (let d = 0; d < D; d++) s += A[a + d] * B[b + d]; return s; };

  // connected groups of true cells (4-neighbours). gap: also join cells 1 square apart.
  function components(m, gw, gh) {
    const lab = new Int32Array(gw * gh), sizes = [0]; let n = 0;
    for (let i = 0; i < m.length; i++) {
      if (!m[i] || lab[i]) continue;
      n++; lab[i] = n; let c = 0; const st = [i];
      while (st.length) {
        const k = st.pop(); c++;
        const x = k % gw, y = (k / gw) | 0;
        const nb = [x > 0 ? k - 1 : -1, x < gw - 1 ? k + 1 : -1, y > 0 ? k - gw : -1, y < gh - 1 ? k + gw : -1];
        for (const q of nb) if (q >= 0 && m[q] && !lab[q]) { lab[q] = n; st.push(q); }
      }
      sizes.push(c);
    }
    return { lab, sizes, n };
  }

  // Which squares of a product photo are the product? Background = the left and right edges of the photo
  // (keep the product away from the sides). Squares unlike any edge square, biggest connected group.
  // all=true (camera shots in Add stock): the top and bottom edges count as background too, so a hand
  // holding the product from below is mostly left out instead of being learned as part of the product.
  function foreground(f, all = false) {
    const { gw, gh, F } = f, b = Math.max(2, Math.floor(gw / 8)), bv = all ? Math.max(2, Math.floor(gh / 8)) : 0, bg = [];
    const border = (x, y) => x < b || x >= gw - b || y < bv || y >= gh - bv;
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (border(x, y)) bg.push(y * gw + x);
    const m = new Uint8Array(gw * gh);
    for (let i = 0; i < gw * gh; i++) {
      if (border(i % gw, (i / gw) | 0)) continue;
      let mx = -1; for (const j of bg) { const s = dot(F, i, F, j); if (s > mx) mx = s; }
      m[i] = mx < 0.55 ? 1 : 0;
    }
    const { lab, sizes } = components(m, gw, gh);
    let best = 0; for (let k = 1; k < sizes.length; k++) if (sizes[k] > (sizes[best] || 0)) best = k;
    const idx = []; for (let i = 0; i < lab.length; i++) if (best && lab[i] === best) idx.push(i);
    return idx;
  }
  function pick(F, idx, cap) {                      // copy rows idx (evenly thinned to ≤ cap)
    const step = Math.max(1, idx.length / cap), out = [];
    for (let k = 0; k < idx.length && out.length < cap; k += step) out.push(idx[Math.floor(k)]);
    const R = new Float32Array(out.length * D);
    out.forEach((i, r) => R.set(F.subarray(i * D, i * D + D), r * D));
    return R;
  }
  // a product photo → its product squares at 3 sizes (one Float32Array, rows of 384) + how many
  async function learnPhoto(src, cap = 160, all = false) {
    const parts = []; let fgShare = 0;
    for (const L of REF_SIDES) {
      const f = await features(prep(src, L)), idx = foreground(f, all);
      if (L === 588) fgShare = idx.length / (f.gw * f.gh);
      parts.push(pick(f.F, idx, cap));
    }
    const n = parts.reduce((s, p) => s + p.length / D, 0), R = new Float32Array(n * D);
    let o = 0; for (const p of parts) { R.set(p, o); o += p.length; }
    return { R, n, fgShare };
  }
  // Add stock: a quick low-res look at the camera. Is a product in the middle of the picture, and which
  // squares are it? → { ok, why, share, box (0..1 of the picture), R: up to 120 product squares }
  async function quickLook(src) {
    const f = await features(prep(src, QUICK)), idx = foreground(f, true), { gw, gh } = f;
    const share = idx.length / (gw * gh);
    let x0 = gw, y0 = gh, x1 = 0, y1 = 0;
    for (const i of idx) { const x = i % gw, y = (i / gw) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const box = idx.length ? { x: x0 / gw, y: y0 / gh, w: (x1 - x0 + 1) / gw, h: (y1 - y0 + 1) / gh } : null;
    const why = share < 0.03 ? 'none' : share > 0.6 ? 'big' : null;
    return { ok: !why, why, share, box, R: pick(f.F, idx, 120) };
  }
  // how well squares A are explained by squares B: for each A square its best match in B, averaged
  function coverage(A, B) {
    const na = A.length / D, nb = B.length / D; if (!na || !nb) return 0;
    let t = 0;
    for (let i = 0; i < na; i++) { let mx = -1; for (let j = 0; j < nb; j++) { const s = dot(A, i, B, j); if (s > mx) mx = s; } t += mx; }
    return t / na;
  }
  // empty tray → background squares
  async function learnBackground(src, longSide, rect, cap = 900) {
    const f = await features(prep(src, longSide, rect));
    return pick(f.F, [...Array(f.gw * f.gh).keys()], cap);
  }

  // ---- matching on the GPU with TensorFlow.js: similarity of every square to every learned square ----
  let bank = null;                                // { ids, R: tf.Tensor[G*Pmax,384], G, Pmax }
  function setBank(groups /* [{id, R: Float32Array}] , group 0 = background */) {
    if (bank) bank.R.dispose();
    const G = groups.length, Pmax = Math.max(1, ...groups.map((g) => g.R.length / D));
    const R = new Float32Array(G * Pmax * D);       // padded with zeros (similarity 0)
    groups.forEach((g, i) => R.set(g.R, i * Pmax * D));
    bank = { ids: groups.map((g) => g.id), R: tf.tensor2d(R, [G * Pmax, D]), G, Pmax };
  }
  // f: features of the checkout picture → per square: best group, its score, margin over the 2nd best
  async function score(f, k = 3) {
    const N = f.gw * f.gh, { G, Pmax } = bank;
    const s = tf.tidy(() => {
      const S = tf.matMul(tf.tensor2d(f.F, [N, D]), bank.R, false, true).reshape([N, G, Pmax]);
      return tf.topk(S, Math.min(k, Pmax)).values.mean(2);   // [N, G]
    });
    const sc = await s.data(); s.dispose();
    return sc;
  }

  // label squares and group them into products.
  // opts: unknown = score below which a square is "something not in stock", conf/tau = how sure.
  function analyse(f, sc, opts = {}) {
    const { gw, gh } = f, N = gw * gh, G = bank.G;
    const U = opts.unknown ?? 0.5, tau = opts.tau ?? 0.05, conf = opts.conf ?? 6;
    const roi = opts.roi || { x0: 0, y0: 0, x1: gw - 1, y1: gh - 1 };
    const lab = new Int16Array(N), marg = new Float32Array(N), best = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = i % gw, y = (i / gw) | 0;
      if (x < roi.x0 || x > roi.x1 || y < roi.y0 || y > roi.y1) { lab[i] = 0; continue; }
      let b = -1, bv = -9, sv = -9;
      for (let g = 0; g < G; g++) { const v = sc[i * G + g]; if (v > bv) { sv = bv; bv = v; b = g; } else if (v > sv) sv = v; }
      if (bv < U) { sv = bv; bv = U; b = -1; }           // looks like nothing learned: unknown thing
      else if (U > sv) sv = U;
      lab[i] = b; best[i] = bv; marg[i] = bv - sv;
    }
    const roiN = (roi.x1 - roi.x0 + 1) * (roi.y1 - roi.y0 + 1);
    const minA = Math.max(4, Math.round(roiN * (opts.minShare ?? 0.012)));
    const found = [];
    for (let g = -1; g < G; g++) {
      if (g === 0) continue;                              // background
      const m = new Uint8Array(N); for (let i = 0; i < N; i++) m[i] = lab[i] === g ? 1 : 0;
      const { lab: cl, sizes, n } = components(m, gw, gh);
      for (let c = 1; c <= n; c++) {
        let sure = 0, x0 = gw, y0 = gh, x1 = 0, y1 = 0, edge = false; const bs = [];
        for (let i = 0; i < N; i++) {
          if (cl[i] !== c) continue;
          if (marg[i] > tau) sure++;
          bs.push(best[i]);
          const x = i % gw, y = (i / gw) | 0;
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          if (x === roi.x0 || x === roi.x1 || y === roi.y0 || y === roi.y1) edge = true;
        }
        const size = sizes[c];
        bs.sort((a, b) => b - a);
        const top = bs[Math.floor(bs.length * 0.1)] || 0;   // how well its best-matching squares match
        if (g === -1) {                                   // unknown: must be big, and not reaching in from the edge (hands)
          if (size >= 2.5 * minA && !edge) found.push({ id: null, size, box: { x0, y0, x1, y1 } });
        } else if (size >= minA && sure >= Math.max(conf, 0.2 * size)) {
          // a weak match is more likely a product you haven't added: say "not recognised", don't guess a price
          if (top >= (opts.minTop ?? 0.67)) found.push({ id: bank.ids[g], size, sure, top, box: { x0, y0, x1, y1 } });
          else if (size >= 2.5 * minA && !edge) found.push({ id: null, guess: bank.ids[g], size, top, box: { x0, y0, x1, y1 } });
        }
      }
    }
    return { found, lab, gw, gh };
  }

  return { init, prep, features, learnPhoto, learnBackground, quickLook, coverage, setBank, score, analyse, foreground,
           get device() { return device; }, get ready() { return !!model; }, VERSION, D, MOBILE };
})();
