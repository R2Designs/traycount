// Reads MRP / product name / net quantity out of OCR text from an Indian pack label.
// Legal Metrology (Packaged Commodities) Rules make labels say something like:
//   "MRP ₹ 120.00 (Incl. of all taxes)"   "M.R.P. Rs. 45/-"   "M.R.P.(incl. of all taxes): ₹250"
// OCR often misreads ₹ as 2 / % / < / F / ?, and MRP as MRF / NRP, so this parser is deliberately forgiving.
(function (root) {
  'use strict';

  const MRP_KEY = /\b[MN]\s*[.,]?\s*R\s*[.,]?\s*[PF]\b\.?|maximum\s+retail\s+price/i;
  const RUPEE_KEY = /(?:₹|\bRs\b\.?|\bINR\b)/i;
  const NUM = /\d[\d,]*(?:\s?[.,]\s?\d{1,2})?/g;

  function fixDigits(s) {
    // O/o next to digits is almost always 0, l/I/| is 1
    return s
      .replace(/(\d)[Oo]/g, '$10').replace(/[Oo](?=\d)/g, '0')
      .replace(/(\d)[lI|]/g, '$11').replace(/[lI|](?=\d{2})/g, '1');
  }

  function toNumber(tok) {
    let t = tok.replace(/\s/g, '');
    // "1,250.00" -> 1250.00 ; "45,00" (decimal comma) -> 45.00
    if (/,\d{1,2}$/.test(t) && !/\./.test(t)) t = t.replace(/,(\d{1,2})$/, '.$1');
    t = t.replace(/,/g, '');
    const v = parseFloat(t);
    return isFinite(v) ? v : null;
  }

  // Pull the price that follows a keyword match.
  function priceAfter(text, idx) {
    let tail = text.slice(idx, idx + 90);
    // drop "(incl. of all taxes)" / "inclusive of all taxes" so their words don't confuse us
    tail = tail.replace(/\(?\s*incl[^)\n]*taxes\s*\)?/ig, ' ');
    tail = fixDigits(tail);
    const toks = [];
    let m;
    NUM.lastIndex = 0;
    while ((m = NUM.exec(tail)) && toks.length < 4) toks.push({ s: m[0], at: m.index });
    if (!toks.length) return null;
    let pick = toks[0];
    // ₹ misread as a lone "2"/"7"/"3" right before the real number:  "MRP 2 120.00"
    if (/^[237]$/.test(pick.s) && toks[1] && toks[1].at - pick.at <= 3) pick = toks[1];
    const v = toNumber(pick.s);
    if (v == null || v <= 0 || v > 500000) return null;
    // ₹ glued to the number ("MRP 2120.00" for ₹120.00) can't be told apart for sure: flag 4+ digit prices starting with 2
    const intPart = pick.s.split(/[.]/)[0].replace(/[,\s]/g, '');
    const glued = /^2\d{3,}$/.test(intPart);
    return { value: v, raw: pick.s, maybeRupeeAsTwo: glued, alt: glued ? toNumber(pick.s.replace(/^2/, '')) : null };
  }

  function parseLabel(rawText) {
    const text = (rawText || '').replace(/\r/g, '');
    const out = { mrp: null, confidence: 'none', name: '', netQty: '', candidates: [] };

    // 1) MRP keyword
    const re = new RegExp(MRP_KEY.source, 'ig');
    let m;
    while ((m = re.exec(text))) {
      const p = priceAfter(text, m.index + m[0].length);
      if (p) out.candidates.push({ ...p, via: 'MRP' });
    }
    // 2) fallback: ₹ / Rs / INR
    if (!out.candidates.length) {
      const r2 = new RegExp(RUPEE_KEY.source, 'ig');
      while ((m = r2.exec(text))) {
        // skip "per gram / per 100 g" unit prices
        const ctx = text.slice(m.index, m.index + 40);
        if (/per\s*\d*\s*(g|gm|kg|ml|l)\b|unit\s+sale/i.test(ctx)) continue;
        const p = priceAfter(text, m.index + m[0].length);
        if (p) out.candidates.push({ ...p, via: 'Rs' });
      }
    }
    if (out.candidates.length) {
      const c = out.candidates[0];
      out.mrp = c.value;
      out.confidence = c.via === 'MRP' && !c.maybeRupeeAsTwo ? 'high' : 'low';
    }

    // Net quantity
    const q = text.match(/net\s*(?:qty|quantity|wt|weight|content|vol)?\.?\s*[:\-]?\s*(\d+(?:[.,]\d+)?\s*(?:kg|gm|g|ml|ltr|l|N|pcs?|pieces|units?)\b)/i);
    if (q) out.netQty = q[1].replace(/\s+/g, ' ').trim();

    // Product name: "Name of commodity: X", "Product: X", "Generic name: X"
    const n = text.match(/(?:name\s+of\s+(?:the\s+)?(?:commodity|product)|product\s+name|generic\s+name|commodity|product)\s*[:\-]\s*([^\n]{2,60})/i);
    if (n) out.name = n[1].replace(/[^\w\s&'()\-./]/g, '').replace(/\s+/g, ' ').trim();
    if (out.name && out.netQty && !out.name.includes(out.netQty)) out.name += ' ' + out.netQty;
    return out;
  }

  root.parseLabel = parseLabel;
  if (typeof module !== 'undefined') module.exports = { parseLabel };
})(typeof window !== 'undefined' ? window : globalThis);
