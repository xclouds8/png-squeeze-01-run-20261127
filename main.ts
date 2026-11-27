// png-squeeze-01 v1: lossless PNG re-encoder.
// Strategy (measured on the practice set, ~705/1000 mean points vs scale 667, baseline ~420):
//  - pick the best colour form per image (palette <=256 colours, grey, grey+alpha, RGB,
//    RGBA, plus a tRNS key when every non-opaque pixel shares one transparent value),
//  - pick the best filter per form (fixed 0/1/2/4, per-row minimum-sum, per-row fewest
//    distinct byte pairs, per-row brute force weighed by zlib level 4 over the 32 KiB
//    written before the row),
//  - write the winner with the smallest of several zlib streams (level 6, level 9,
//    level 9 filtered strategy).
// Node 22, standard library only, fully deterministic (no clock, no environment input
// beyond the input/output directories, no randomness). Pure JavaScript (erasable TS).
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
// Decode any PNG the contest accepts into RGBA. Throws on anything malformed.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) throw new Error(`chunk ${type}`);
    if (header === null && type !== 'IHDR') throw new Error('first chunk not IHDR');
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('IHDR length');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported IHDR');
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('interlaced/compression');
    } else if (type === 'PLTE') {
      if (header.colourType !== 3 || len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (header.colourType === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('bad tRNS');
      } else if (header.colourType === 0 || header.colourType === 2) {
        if (len !== (header.colourType === 0 ? 2 : 6)) throw new Error('bad tRNS');
      } else throw new Error('tRNS with alpha type');
      trns = data;
    } else if (type === 'IDAT') {
      if (header.colourType === 3 && palette === null) throw new Error('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('IEND not empty');
      ended = true;
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index');
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filter search
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------------------------------------------------------------- final encode
const FINAL_SETTINGS = [
  { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
];
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
function packFixedPaeth(rgba, width, height) {
  const bpp = 4;
  const byteWidth = width * bpp;
  const rawData = new Uint8Array((byteWidth + 1) * height);
  let rawPos = 0;
  let pxPos = 0;
  for (let y = 0; y < height; y++) {
    rawData[rawPos] = 4;
    rawPos++;
    filterRow(4, rgba.subarray(pxPos, pxPos + byteWidth), y === 0 ? null : rgba.subarray(pxPos - byteWidth, pxPos), bpp, rawData.subarray(rawPos, rawPos + byteWidth));
    rawPos += byteWidth;
    pxPos += byteWidth;
  }
  const compressed = deflateSync(rawData, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  return pngOf([['IHDR', ihdrOf(width, height, 6)], ['IDAT', new Uint8Array(compressed)], ['IEND', new Uint8Array(0)]]);
}
function encode(rgba, width, height) {
  const best = screen(rgba, width, height);
  let out = null;
  for (const settings of FINAL_SETTINGS) {
    const zlib = deflateSync(best.data, settings);
    const png = pngOfForm(width, height, best.form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length));
    if (out === null || png.length < out.length) out = png;
  }
  // The screen ranks by zlib level 6, but a fixed filter can win at level 9 (seen on
  // practice i003: fixed Paeth beats brute force at level 9 while losing at level 6).
  // Challenge the winner with every fixed filter of its form, at level 9.
  if (best.form.colourType !== 3) {
    const stride = width * best.form.bpp;
    const size = height * (stride + 1);
    const data = new Uint8Array(size);
    for (let f = 0; f <= 4; f++) {
      for (let y = 0; y < height; y++) {
        const cur = best.form.samples.subarray(y * stride, (y + 1) * stride);
        const prev = y === 0 ? null : best.form.samples.subarray((y - 1) * stride, y * stride);
        data[y * (stride + 1)] = f;
        filterRow(f, cur, prev, best.form.bpp, data.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
      }
      for (const settings of [{ level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }]) {
        const zlib = deflateSync(data, settings);
        const png = pngOfForm(width, height, best.form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length));
        if (png.length < out.length) out = png;
      }
    }
  }
  // v2: DP optimal-parsing deflate challenger (small streams only).
  if (best.data.length <= 1048576) {
    try {
      const dp = myDeflateDP(best.data, { maxChain: 512, goodEnough: 258, passes: 1, smallFull: 16, blockBytes: 131072 });
      const png = pngOfForm(width, height, best.form, dp.zlib);
      if (png.length < out.length) out = png;
    } catch { /* DP failed: keep the zlib winner */ }
  }
  return out;
}

// ---------------------------------------------------------------- DP deflate (v2)
// Optimal-parsing DEFLATE: DP over literal/match choices with a bit-cost model
// (fixed Huffman costs pass 1, dynamic costs from pass-1 frequencies pass 2).
// Challenger only: the zlib best-of stream always wins unless DP is smaller.
// Applied only when the filtered stream is <= 1 MiB (time budget: DP costs
// ~4-9 s per 922 KiB; the 2.7-3.7 MB streams would blow the 60 s wall limit).

// --- DEFLATE tables ---
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
function lenSym(len) {
  // largest base <= len
  let s = 0;
  for (let i = 0; i < 29; i++) { if (len >= LEN_BASE[i]) s = i; else break; }
  if (len === 258) s = 28;
  return s; // 0..28 -> symbol 257+s
}
function distSym(d) {
  let s = 0;
  for (let i = 0; i < 30; i++) { if (d >= DIST_BASE[i]) s = i; else break; }
  return s;
}

// --- Huffman: lengths from frequencies, max 15, zlib-style overflow fix ---
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  // heap of [freq, symbol] using simple array sort on active nodes
  let nodes = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) nodes.push([freq[i], i]);
  if (nodes.length === 0) return len;
  if (nodes.length === 1) { len[nodes[0][1]] = 1; return len; }
  // build tree with two queues (sorted by freq)
  nodes.sort((a, b) => a[0] - b[0]);
  const q1 = nodes.map((x) => ({ f: x[0], sym: x[1], left: null, right: null }));
  const q2 = [];
  let i1 = 0, i2 = 0;
  const take = () => {
    if (i2 >= q2.length) return q1[i1++];
    if (i1 >= q1.length) return q2[i2++];
    return q1[i1].f <= q2[i2].f ? q1[i1++] : q2[i2++];
  };
  while (q1.length - i1 + (q2.length - i2) > 1) {
    const a = take(), b = take();
    q2.push({ f: a.f + b.f, sym: -1, left: a, right: b });
  }
  const root = q2.length ? q2[q2.length - 1] : q1[i1];
  const depth = new Uint8Array(n);
  const walk = (nd, d) => {
    if (nd.sym >= 0) { depth[nd.sym] = d; return; }
    walk(nd.left, d + 1); walk(nd.right, d + 1);
  };
  walk(root, 0);
  // count lengths, fix overflow like zlib gen_bitlen
  const bl = new Int32Array(maxBits + 2);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (depth[i] > 0) {
      if (depth[i] > maxBits) { bl[maxBits]++; overflow++; }
      else bl[depth[i]]++;
    }
  }
  if (overflow > 0) {
    // zlib: move leaves down until overflow resolved
    do {
      let bits = maxBits - 1;
      while (bl[bits] === 0) bits--;
      bl[bits]--; bl[bits + 1] += 2; bl[maxBits]--; overflow -= 2;
    } while (overflow > 0);
    // reassign: most frequent symbols get shortest lengths
    const order = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let b = 1; b <= maxBits; b++) {
      for (let j = 0; j < bl[b]; j++) len[order[k++]] = b;
    }
    // symbols with freq>0 but unassigned (shouldn't happen) get maxBits
    for (; k < order.length; k++) len[order[k]] = maxBits;
    return len;
  }
  return depth;
}

function huffCodes(len) {
  const n = len.length;
  const codes = new Uint32Array(n);
  const bl = new Int32Array(16);
  for (let i = 0; i < n; i++) bl[len[i]]++;
  bl[0] = 0;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    if (len[i] > 0) {
      codes[i] = next[len[i]];
      next[len[i]]++;
    }
  }
  // reverse bits for MSB-first emission
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let c = codes[i], r = 0;
    for (let b = 0; b < len[i]; b++) { r = (r << 1) | (c & 1); c >>= 1; }
    rev[i] = r;
  }
  return rev;
}

// --- bit writer ---
class Bits {
  constructor() { this.out = []; this.acc = 0; this.nbits = 0; }
  put(val, n) { // LSB-first
    this.acc |= (val << this.nbits) >>> 0;
    this.nbits += n;
    while (this.nbits >= 8) { this.out.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; }
  }
  putCode(code, n) { // Huffman code: bits already reversed, emit LSB-first = MSB of original first
    this.put(code, n);
  }
  align() {
    if (this.nbits > 0) { this.out.push(this.acc & 255); this.acc = 0; this.nbits = 0; }
  }
  bytes() { return Uint8Array.from(this.out); }
}

// --- encode one block of tokens [t0,t1) ---
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function blockBits(tok, t0, t1, litLen, distLen) {
  let bits = 0;
  for (let t = t0; t < t1; t++) {
    if (!tok.isMatch[t]) bits += litLen[tok.val[t]];
    else {
      const ls = lenSym(tok.val[t]);
      const ds = distSym(tok.dist[t]);
      bits += litLen[257 + ls] + LEN_EXTRA[ls] + distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256]; // end of block
  return bits;
}

function encodeBlock(bw, tok, t0, t1, isLast) {
  // frequencies
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = t0; t < t1; t++) {
    if (!tok.isMatch[t]) litFreq[tok.val[t]]++;
    else { litFreq[257 + lenSym(tok.val[t])]++; distFreq[distSym(tok.dist[t])]++; }
  }
  litFreq[256] = 1;
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  // trim trailing zeros
  let hlit = 29; while (hlit > 0 && litFreq[256 + hlit] === 0 && litLen[256 + hlit] === 0) hlit--;
  // number of litlen codes: at least 257
  let nLit = 257;
  for (let i = 288 - 1; i >= 257; i--) if (litLen[i] > 0) { nLit = i + 1; break; }
  let nDist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i] > 0) { nDist = i + 1; break; }
  const dynData = blockBits(tok, t0, t1, litLen, distLen);
  // dynamic header cost
  const seq = new Uint8Array(nLit + nDist);
  seq.set(litLen.subarray(0, nLit), 0);
  seq.set(distLen.subarray(0, nDist), nLit);
  // RLE the seq with 16/17/18
  const cl = []; // [sym, extra, extraBits]
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      if (v === 0) {
        let run = 0;
        while (i + run < seq.length && seq[i + run] === 0 && run < 138) run++;
        if (run >= 11) { const n = Math.min(run, 138); cl.push([18, n - 11, 7]); i += n; }
        else if (run >= 3) { const n = Math.min(run, 10); cl.push([17, n - 3, 3]); i += n; }
        else { for (let k = 0; k < run; k++) cl.push([0, 0, 0]); i += run; }
      } else {
        cl.push([v, 0, 0]); i++;
        let run = 0;
        while (i + run < seq.length && seq[i + run] === v && run < 6) run++;
        if (run >= 3) { const n = Math.min(run, 6); cl.push([16, n - 3, 2]); i += n; }
      }
    }
  }
  const clFreq = new Int32Array(19);
  for (const [s] of cl) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  let headerBits = 5 + 5 + 4 + 19 * 3; // rough upper; compute exactly below
  let nCl = 19;
  while (nCl > 4 && clLen[CLEN_ORDER[nCl - 1]] === 0) nCl--;
  headerBits = 5 + 5 + 4 + nCl * 3;
  for (const [s, e, eb] of cl) headerBits += clLen[s] + eb;
  const dynTotal = 3 + headerBits + dynData;
  const fixTotal = 3 + blockBits(tok, t0, t1, FIXED_LIT_LEN, FIXED_DIST_LEN);
  if (fixTotal <= dynTotal) {
    bw.put(isLast ? 1 : 0, 1);
    bw.put(1, 2); // BTYPE=01 fixed
    const litCode = huffCodes(FIXED_LIT_LEN);
    const distCode = huffCodes(FIXED_DIST_LEN);
    for (let t = t0; t < t1; t++) {
      if (!tok.isMatch[t]) bw.putCode(litCode[tok.val[t]], FIXED_LIT_LEN[tok.val[t]]);
      else {
        const ls = lenSym(tok.val[t]);
        const ds = distSym(tok.dist[t]);
        bw.putCode(litCode[257 + ls], FIXED_LIT_LEN[257 + ls]);
        if (LEN_EXTRA[ls]) bw.put(tok.val[t] - LEN_BASE[ls], LEN_EXTRA[ls]);
        bw.putCode(distCode[ds], 5);
        if (DIST_EXTRA[ds]) bw.put(tok.dist[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.putCode(litCode[256], FIXED_LIT_LEN[256]);
    return { type: 'fixed', bits: fixTotal };
  }
  bw.put(isLast ? 1 : 0, 1);
  bw.put(2, 2); // BTYPE=10 dynamic
  bw.put(nLit - 257, 5);
  bw.put(nDist - 1, 5);
  bw.put(nCl - 4, 4);
  for (let i = 0; i < nCl; i++) bw.put(clLen[CLEN_ORDER[i]], 3);
  const clCode = huffCodes(clLen);
  for (const [s, e, eb] of cl) {
    bw.putCode(clCode[s], clLen[s]);
    if (eb) bw.put(e, eb);
  }
  const litCode = huffCodes(litLen);
  const distCode = huffCodes(distLen);
  for (let t = t0; t < t1; t++) {
    if (!tok.isMatch[t]) bw.putCode(litCode[tok.val[t]], litLen[tok.val[t]]);
    else {
      const ls = lenSym(tok.val[t]);
      const ds = distSym(tok.dist[t]);
      bw.putCode(litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) bw.put(tok.val[t] - LEN_BASE[ls], LEN_EXTRA[ls]);
      bw.putCode(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) bw.put(tok.dist[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.putCode(litCode[256], litLen[256]);
  return { type: 'dynamic', bits: dynTotal, litLen, distLen };
}

function encodeTokens(data, tok, blockBytes) {
  const bw = new Bits();
  let t0 = 0;
  let nextBoundary = blockBytes;
  for (let t = 0; t < tok.ntok; t++) {
    if (tok.pos[t] >= nextBoundary && t > t0) {
      encodeBlock(bw, tok, t0, t, false);
      t0 = t;
      nextBoundary = tok.pos[t] + blockBytes;
    }
  }
  encodeBlock(bw, tok, t0, tok.ntok, true);
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return { zlib: out, ntok: tok.ntok };
}


// --- DP optimal parsing tokenizer (replaces lazy tokenize) ---
const LEN_SYM_OF_LEN = new Uint8Array(259);
for (let l = 3; l <= 258; l++) LEN_SYM_OF_LEN[l] = lenSym(l);

function dpTokenizeBlock(data, b0, b1, litCost, distCost, opts = {}) {
  const maxChain = opts.maxChain ?? 64;
  const goodEnough = opts.goodEnough ?? 64;
  const N = b1 - b0;
  const cost = new Float64Array(N + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(N + 1);
  const chDist = new Int32Array(N + 1);
  const HSIZE = 1 << 15, HMASK = HSIZE - 1;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(N).fill(-1);
  const sublen = new Int32Array(259);
  const hashAt = opts.hash4
    ? (p) => (((data[b0 + p] << 24) ^ (data[b0 + p + 1] << 16) ^ (data[b0 + p + 2] << 8) ^ data[b0 + p + 3]) * 2654435761 >>> 16) & HMASK
    : (p) => (((data[b0 + p] << 16) ^ (data[b0 + p + 1] << 8) ^ data[b0 + p + 2]) * 2654435761 >>> 16) & HMASK;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const ls = LEN_SYM_OF_LEN[l];
    lenCost[l] = litCost[257 + ls] + LEN_EXTRA[ls];
  }
  const distCostOf = (d) => {
    const ds = distSym(d);
    return distCost[ds] + DIST_EXTRA[ds];
  };
  for (let p = 0; p < N; p++) {
    const cp = cost[p];
    const nc = cp + litCost[data[b0 + p]];
    if (nc < cost[p + 1]) { cost[p + 1] = nc; choice[p + 1] = 0; }
    if (p + 3 > N) continue;
    if (opts.hash4 && p + 4 > N) continue;
    const h = hashAt(p);
    let cur = head[h];
    let chain = maxChain;
    let maxL = 0;
    sublen.fill(0);
    const maxLen = Math.min(258, N - p);
    while (cur !== -1 && chain-- > 0) {
      const d = p - cur;
      if (d > 32768) break;
      if (maxL < maxLen && data[b0 + cur + maxL] === data[b0 + p + maxL]) {
        // NOTE: hash collisions are possible, so the match length must be
        // verified from byte 0 (never assume bytes 0..2 match from the hash).
        let l = 0;
        while (l < maxLen && data[b0 + cur + l] === data[b0 + p + l]) l++;
        if (l > maxL) {
          for (let j = maxL + 1; j <= l; j++) if (sublen[j] === 0) sublen[j] = d;
          maxL = l;
          if (l >= maxLen) break;
          if (l >= goodEnough) break;
        }
      }
      cur = prev[cur];
    }
    if (maxL >= 3) {
      for (let j = 3; j <= maxL; j++) {
        const d = sublen[j];
        if (d === 0) continue;
        if (opts.fullLengths || j <= (opts.smallFull ?? 0) || j === maxL || sublen[j + 1] !== d) {
          const c = cp + lenCost[j] + distCostOf(d);
          if (c < cost[p + j]) { cost[p + j] = c; choice[p + j] = j; chDist[p + j] = d; }
        }
      }
    }
    prev[p] = head[h];
    head[h] = p;
  }
  const rev = [];
  let p = N;
  while (p > 0) {
    const ch = choice[p];
    if (ch === 0) { rev.push([0, data[b0 + p - 1], 0, p - 1]); p -= 1; }
    else { rev.push([1, ch, chDist[p], p - ch]); p -= ch; }
  }
  let cap = 1 << 16;
  let isMatch = new Uint8Array(cap);
  let val = new Int32Array(cap);
  let dist = new Int32Array(cap);
  let posA = new Int32Array(cap);
  let ntok = 0;
  for (let i = rev.length - 1; i >= 0; i--) {
    if (ntok === cap) {
      cap *= 2;
      const a = new Uint8Array(cap); a.set(isMatch); isMatch = a;
      const b = new Int32Array(cap); b.set(val); val = b;
      const c = new Int32Array(cap); c.set(dist); dist = c;
      const e = new Int32Array(cap); e.set(posA); posA = e;
    }
    isMatch[ntok] = rev[i][0]; val[ntok] = rev[i][1]; dist[ntok] = rev[i][2]; posA[ntok] = rev[i][3]; ntok++;
  }
  return { isMatch: isMatch.subarray(0, ntok), val: val.subarray(0, ntok), dist: dist.subarray(0, ntok), pos: posA.subarray(0, ntok), ntok, cost: cost[N] };
}

function tokenizeAllDP(data, litCost, distCost, opts) {
  const blockBytes = opts.blockBytes ?? 131072;
  let cap = 1 << 20;
  let isMatch = new Uint8Array(cap);
  let val = new Int32Array(cap);
  let dist = new Int32Array(cap);
  let pos = new Int32Array(cap);
  let ntok = 0;
  for (let b0 = 0; b0 < data.length; b0 += blockBytes) {
    const b1 = Math.min(data.length, b0 + blockBytes);
    const t = dpTokenizeBlock(data, b0, b1, litCost, distCost, opts);
    for (let i = 0; i < t.ntok; i++) {
      if (ntok === cap) {
        cap *= 2;
        const a = new Uint8Array(cap); a.set(isMatch); isMatch = a;
        const b = new Int32Array(cap); b.set(val); val = b;
        const c = new Int32Array(cap); c.set(dist); dist = c;
        const e = new Int32Array(cap); e.set(pos); pos = e;
      }
      isMatch[ntok] = t.isMatch[i]; val[ntok] = t.val[i]; dist[ntok] = t.dist[i]; pos[ntok] = b0 + t.pos[i]; ntok++;
    }
  }
  return { isMatch: isMatch.subarray(0, ntok), val: val.subarray(0, ntok), dist: dist.subarray(0, ntok), pos: pos.subarray(0, ntok), ntok };
}

function myDeflateDP(data, opts = {}) {
  const blockBytes = opts.blockBytes ?? 131072;
  const passes = opts.passes ?? 2;
  let litCost = new Float64Array(288);
  let distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) distCost[i] = 5;
  let best = null;
  for (let pass = 0; pass < passes; pass++) {
    const tok = tokenizeAllDP(data, litCost, distCost, opts);
    const enc = encodeTokens(data, tok, blockBytes);
    if (best === null || enc.zlib.length < best.zlib.length) best = { zlib: enc.zlib, ntok: tok.ntok };
    if (pass + 1 < passes) {
      const litFreq = new Int32Array(288);
      const distFreq = new Int32Array(30);
      for (let t = 0; t < tok.ntok; t++) {
        if (!tok.isMatch[t]) litFreq[tok.val[t]]++;
        else { litFreq[257 + lenSym(tok.val[t])]++; distFreq[distSym(tok.dist[t])]++; }
      }
      litFreq[256] = 1;
      const ll = huffLengths(litFreq, 15);
      const dl = huffLengths(distFreq, 15);
      litCost = new Float64Array(288);
      distCost = new Float64Array(30);
      for (let i = 0; i < 288; i++) litCost[i] = ll[i] > 0 ? ll[i] : FIXED_LIT_LEN[i];
      for (let i = 0; i < 30; i++) distCost[i] = dl[i] > 0 ? dl[i] : 5;
    }
  }
  return best;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}


// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const image = decodePng(new Uint8Array(readFileSync(inPath)));
    try {
      writeFileSync(outPath, encode(image.rgba, image.width, image.height));
    } catch {
      writeFileSync(outPath, packFixedPaeth(image.rgba, image.width, image.height));
    }
  } catch {
    // Unreadable input: copy it through so the instance is at least answered.
    copyFileSync(inPath, outPath);
  }
}
