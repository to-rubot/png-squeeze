// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Reads every instance under the input directory (/input/<id>/image.png, or
// MAKEFUN_INPUT_DIR) and writes the same image to the output directory
// (/output/<id>/image.png, or MAKEFUN_OUTPUT_DIR) as the smallest PNG it can
// build deterministically in one pass of work:
//
//   - the input PNG (colour type 6, stored) is decoded and unfiltered here;
//   - the image is analysed once: at most 256 colours, all grey, all opaque,
//     or a single fully transparent key colour;
//   - candidate forms are built from that analysis: palette (colour type 3,
//     several palette orders), grey (0), grey+alpha (4), RGB (2), RGBA (6),
//     and the tRNS-key forms (0 or 2 with one transparent value) when the
//     image keys cleanly;
//   - for each form, the five PNG filters are tried per row and combined by
//     three row heuristics (minimum signed sum, fewest distinct byte pairs,
//     minimum order-0 entropy) alongside the five fixed-filter rows, giving
//     eight filtered candidates per form — plus, for narrow forms, a ninth
//     candidate whose rows are chosen by brute force (each trial deflated
//     against the raw written so far);
//   - candidates are screened with zlib at level 6 (the same weight the
//     contest's scale compressor uses), the two lightest are re-deflated at
//     level 9 under the default and filtered strategies, and the smallest
//     finished file (IHDR, PLTE, tRNS, one IDAT, IEND — nothing else) wins.
//
// The search is budgeted by work alone: no clock is read, no randomness is
// used, and two runs of the program write byte-identical outputs.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Assemble a PNG file from [type, data] chunks, each with length and CRC. */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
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
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth 8
  d[9] = colourType;
  return d;
}

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decode a PNG of the kinds this contest uses into RGBA bytes. The input
 * screenshots arrive as colour type 6 with every row unfiltered, but the
 * decoder handles every colour type and filter so nothing rests on that.
 */
function decodeToRgba(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  let idatSize = 0;
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG header');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') {
      idat.push(data);
      idatSize += len;
    } else if (type === 'IEND') break;
    at += 12 + len;
  }
  const joined = new Uint8Array(idatSize);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(joined);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  // Unfilter into the image's own samples first.
  const samples = new Uint8Array(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowAt = y * stride;
    const upAt = rowAt - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const left = x >= ch ? samples[rowAt + x - ch] : 0;
      const up = y > 0 ? samples[upAt + x] : 0;
      const upLeft = y > 0 && x >= ch ? samples[upAt + x - ch] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + left;
      else if (filter === 2) out = v + up;
      else if (filter === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      samples[rowAt + x] = out & 0xff;
    }
  }
  if (colourType === 6) return { rgba: samples, width, height };
  // Expand every other colour type to RGBA, honouring PLTE and tRNS exactly.
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += ch, d += 4) {
    if (colourType === 3) {
      const idx = samples[s];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    } else if (colourType === 0 || colourType === 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      if (colourType === 4) rgba[d + 3] = samples[s + 1];
      else if (trns !== null && g === ((trns[0] << 8) | trns[1])) rgba[d + 3] = 0;
      else rgba[d + 3] = 255;
    } else {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      if (trns !== null && samples[s] === ((trns[0] << 8) | trns[1]) && samples[s + 1] === ((trns[2] << 8) | trns[3]) && samples[s + 2] === ((trns[4] << 8) | trns[5])) rgba[d + 3] = 0;
      else rgba[d + 3] = 255;
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------- image forms

/** One pass over the pixels: opaque?, grey?, and the colour counts (<=256). */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, { rgba: [rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]], count: 1, first: i });
      } else k.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

/**
 * The single fully transparent value the image may key through tRNS instead
 * of an alpha channel: every non-opaque pixel is that exact value at alpha
 * 0, and no opaque pixel shares it. Returns a grey level or an RGB triple
 * packed as 0xRRGGBB, or -1 when the image does not key.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) taken from RGBA. */
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ct === 4) out[s + 1] = rgba[d + 3];
    else if (ct === 2) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/**
 * A palette form in one order: entries with any transparency come first (so
 * the tRNS chunk stays short), then by count, by luminance, or by first
 * appearance in scan order, as `order` names.
 */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.first - y.first;
    if (order === 'scan') return x.first - y.first;
    return y.count - x.count || x.first - y.first;
  });
  const index = new Map();
  entries.forEach((c, i) => index.set((c.rgba[0] << 24) | (c.rgba[1] << 16) | (c.rgba[2] << 8) | c.rgba[3], i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every form that holds this image exactly, cheapest families first. */
function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    for (const order of ['count', 'luminance', 'scan']) forms.push(paletteForm(rgba, info.colours, order));
    if (!info.grey) return forms;
  }
  const key = info.opaque ? -1 : transparentKey(rgba, info.grey);
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = info.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering

/** c * log2(c) for every count a row histogram can hold, built once. */
const CLOG = (() => {
  const strideMax = 1280 * 4;
  const t = new Float64Array(strideMax + 1);
  for (let c = 2; c <= strideMax; c++) t[c] = c * Math.log2(c);
  return t;
})();

/** Filter one row of `cur` against `prev` (null on the first row) by type t. */
function filterRowInto(t, cur, prev, bpp, out) {
  const n = cur.length;
  if (t === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred;
    if (t === 1) pred = left;
    else if (t === 2) pred = up;
    else if (t === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

const pairSeen = new Uint32Array(65536);
let pairStamp = 0;

/** The three row costs of one filtered trial row, in a single pass. */
function rowCosts(row, hist) {
  let minsum = 0;
  let pairs = 0;
  hist.fill(0);
  pairStamp++;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    minsum += b < 128 ? b : 256 - b;
    hist[b]++;
    if (i > 0) {
      const pair = (row[i - 1] << 8) | b;
      if (pairSeen[pair] !== pairStamp) {
        pairSeen[pair] = pairStamp;
        pairs++;
      }
    }
  }
  let entropy = 0;
  for (let b = 0; b < 256; b++) entropy -= CLOG[hist[b]];
  return [minsum, pairs, entropy];
}

/**
 * The filtered candidates of one form: the five fixed-filter streams and
 * the three per-row heuristic streams (minimum signed sum, fewest distinct
 * pairs, minimum entropy). All five trials of a row are filtered once and
 * scored once, then copied into each stream they win.
 */
function filteredCandidates(samples, width, height, bpp) {
  const stride = width * bpp;
  const rawSize = height * (stride + 1);
  const names = ['fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4', 'minsum', 'pairs', 'entropy'];
  const raws = names.map(() => new Uint8Array(rawSize));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hist = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const best = [Infinity, Infinity, Infinity];
    const bestType = [0, 0, 0];
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      raws[t][at] = t;
      raws[t].set(trials[t], at + 1);
      const costs = rowCosts(trials[t], hist);
      for (let h = 0; h < 3; h++) {
        if (costs[h] < best[h]) {
          best[h] = costs[h];
          bestType[h] = t;
        }
      }
    }
    for (let h = 0; h < 3; h++) {
      const t = bestType[h];
      raws[5 + h][at] = t;
      raws[5 + h].set(trials[t], at + 1);
    }
  }
  return names.map((name, i) => ({ name, raw: raws[i] }));
}

/**
 * One more filtered candidate for narrow forms (bpp at most 2, so a row is
 * at most 2,560 samples): brute force per row, in the manner of the
 * contest's own reference — each row's five trials are deflated at level 4
 * with the raw written so far (up to 32 KiB) as dictionary, and the trial
 * whose stream is shortest is kept. The work is fixed by the image's size,
 * never by a clock, so runs stay byte-identical.
 */
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let bestType = 0;
    let bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[0] = t;
      filterRowInto(t, cur, prev, bpp, trial.subarray(1));
      const opts = before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before };
      const len = deflateSync(trial, opts).length;
      if (len < bestLen) {
        bestLen = len;
        bestType = t;
      }
    }
    trial[0] = bestType;
    filterRowInto(bestType, cur, prev, bpp, trial.subarray(1));
    raw.set(trial, at);
  }
  return raw;
}

// ---------------------------------------------------------------- squeezing

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
  { level: 9, memLevel: 9, strategy: constants.Z_FIXED },
];

/** The finished PNG of one form whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Bytes a form adds around its IDAT stream: signature, chunk frames, PLTE, tRNS. */
function overheadOf(form) {
  let n = 8 + 25 + 12 + 12; // signature, IHDR chunk, IDAT frame, IEND chunk
  if (form.plte !== null) n += 12 + form.plte.length;
  if (form.trns !== null) n += 12 + form.trns.length;
  return n;
}

/** The smallest PNG this program can build for one screenshot. */
function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  const screened = [];
  for (const form of formsOf(rgba, info)) {
    const overhead = overheadOf(form);
    const candidates = filteredCandidates(form.samples, width, height, form.bpp);
    if (form.bpp <= 2) candidates.push({ name: 'brute', raw: filteredBrute(form.samples, width, height, form.bpp) });
    for (const cand of candidates) {
      const zlib = deflateSync(cand.raw, SCREEN_OPTS);
      screened.push({ form, raw: cand.raw, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), size: zlib.length + overhead });
    }
  }
  screened.sort((a, b) => a.size - b.size);
  let bestFile = null;
  // The lightest screened stream is already a finished file; keep it as the
  // floor, then try to beat it by re-deflating the two lightest raws at
  // level 9 under each final strategy.
  const floor = screened[0];
  bestFile = pngOfForm(width, height, floor.form, floor.zlib);
  const tried = new Set();
  for (const cand of screened.slice(0, 2)) {
    if (tried.has(cand.raw)) continue;
    tried.add(cand.raw);
    for (const opts of FINAL_OPTS) {
      const zlib = deflateSync(cand.raw, opts);
      if (zlib.length + overheadOf(cand.form) < bestFile.length) {
        bestFile = pngOfForm(width, height, cand.form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length));
      }
    }
  }
  return bestFile;
}

// -------------------------------------------------------------------- main

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const { rgba, width, height } = decodeToRgba(bytes);
  const out = squeeze(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
