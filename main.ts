// png-squeeze-01 variant B — front end: PNG decode, colour-type forms, filters, PNG write.
// (The DEFLATE encoder is spliced in by dev/build-main.mjs from dev/deflate.mjs.)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// ---- CRC-32 (PNG) ----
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

// ---- PNG chunk assembly ----
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [chunkBytes('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunkBytes('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunkBytes('tRNS', form.trns));
  chunks.push(chunkBytes('IDAT', idat));
  chunks.push(chunkBytes('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---- PNG decode (to RGBA) ----
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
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
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter type ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---- Image analysis ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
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

// The one fully transparent value the image may key by tRNS instead of an alpha channel.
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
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
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const pc = paletteForm(rgba, colours, 'count');
    forms.push({ colourType: 3, bpp: 1, samples: pc.indices, plte: pc.plte, trns: pc.trns, filters: [0] });
    const pl = paletteForm(rgba, colours, 'luminance');
    forms.push({ colourType: 3, bpp: 1, samples: pl.indices, plte: pl.plte, trns: pl.trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---- Filtering ----
function filterRowInto(type, cur, prev, bpp, out) {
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

// How many distinct pairs of neighbouring bytes a filtered row holds.
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Brute-force per-row filter choice: each of the five filters compressed by zlib at level 4
// after the 32 KiB written before it, the smallest kept (the kit's brute force, reimplemented).
const BRUTE_CONTEXT = 32768;
function bruteFiltered(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(rowLen);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
      const opts = before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before };
      const cost = deflateSync(trial[t], opts).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// Build every candidate filtered dataset of a form in one pass over the rows.
// Returns [{ choice, data }] for each choice in form.filters.
function filteredCandidates(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const wantFixed = form.filters.filter((c) => typeof c === 'number');
  const wantMinsum = form.filters.includes('minsum');
  const wantPairs = form.filters.includes('pairs');
  const wantBrute = form.filters.includes('brute');
  const fixedBufs = new Map();
  for (const t of wantFixed) fixedBufs.set(t, new Uint8Array(height * rowLen));
  const minsumBuf = wantMinsum ? new Uint8Array(height * rowLen) : null;
  const pairsBuf = wantPairs ? new Uint8Array(height * rowLen) : null;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const sums = new Float64Array(5);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    if (wantFixed.length === 1 && wantFixed[0] === 0 && !wantMinsum && !wantPairs) {
      // Fast path: unfiltered only.
      const buf = fixedBufs.get(0);
      buf[at] = 0;
      buf.set(cur, at + 1);
      continue;
    }
    for (let t = 0; t < 5; t++) filterRowInto(t, cur, prev, bpp, trial[t]);
    for (const t of wantFixed) {
      const buf = fixedBufs.get(t);
      buf[at] = t;
      buf.set(trial[t], at + 1);
    }
    if (wantMinsum) {
      let bestType = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        sums[t] = signedSum(trial[t]);
        if (sums[t] < best) {
          best = sums[t];
          bestType = t;
        }
      }
      minsumBuf[at] = bestType;
      minsumBuf.set(trial[bestType], at + 1);
    }
    if (wantPairs) {
      let bestType = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const c = pairsOf(trial[t]);
        if (c < best) {
          best = c;
          bestType = t;
        }
      }
      pairsBuf[at] = bestType;
      pairsBuf.set(trial[bestType], at + 1);
    }
  }
  const out = [];
  for (const t of wantFixed) out.push({ choice: t, data: fixedBufs.get(t) });
  if (wantMinsum) out.push({ choice: 'minsum', data: minsumBuf });
  if (wantPairs) out.push({ choice: 'pairs', data: pairsBuf });
  if (wantBrute) out.push({ choice: 'brute', data: bruteFiltered(form, width, height) });
  return out;
}

// ---- Custom DEFLATE encoder (zlib wrapper), written from scratch ----

// ---- DEFLATE length / distance tables (RFC 1951) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length -> symbol (257..285) for lengths 3..258 (needs 16 bits: values exceed 255)
const LEN_CODE = new Uint16Array(259);
for (let s = 0; s < 29; s++) {
  const span = s === 28 ? 1 : LEN_BASE[s + 1] - LEN_BASE[s];
  for (let i = 0; i < span; i++) LEN_CODE[LEN_BASE[s] + i] = 257 + s;
}
const DIST_CODE = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const span = s === 29 ? 32769 - DIST_BASE[s] : DIST_BASE[s + 1] - DIST_BASE[s];
  for (let i = 0; i < span; i++) DIST_CODE[DIST_BASE[s] + i] = s;
}

// Fixed Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

const WSIZE = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const BLOCK = 262144; // 256 KiB of input per deflate block
const CHAIN = 4096; // max chain steps per match search (zlib level 9 uses 4096; we trade a little size for speed)
const FULL_DP_CHAIN = 32; // chain steps for the full optimal-parse DP (small: the DP runs at every position)
const GOOD_LEN = 258; // once a match is this long, stop the chain early
const LAZY_GOOD = 32; // matches this long skip the lazy check

function hash3(d, p) {
  return (Math.imul(((d[p] << 16) | (d[p + 1] << 8) | d[p + 2]) >>> 0, 2654435761) >>> 17) & (HASH_SIZE - 1);
}

// ---- Adler-32 ----
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- Bit writer (LSB-first packing) ----
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(64, cap));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  putBits(v, n) {
    // v holds n bits in its low bits; they go out low bit first.
    this.bitBuf |= (v & ((1 << n) - 1)) << this.bitCnt;
    this.bitCnt += n;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  putByte(v) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }
  alignByte() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

function reverseBits(v, n) {
  let r = 0;
  for (let i = 0; i < n; i++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r;
}

// Canonical Huffman codes from code lengths; codes are bit-reversed so putBits emits them MSB-first.
function buildCodes(lengths) {
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) codes[s] = reverseBits(nextCode[l]++, l);
  }
  return codes;
}

// ---- Length-limited Huffman code lengths ----
// Build the optimal (unlimited) Huffman tree for the frequencies, clamp any length over maxLen,
// then repair the length multiset the way zlib's gen_bitlen does: each repair step takes one leaf
// from the longest length below maxLen, splits it into two leaves one deeper, and pulls one
// over-long leaf up to that depth; that keeps the Kraft sum at exactly 1. Finally the repaired
// multiset is dealt out to the symbols in increasing frequency order (longest lengths to the
// rarest symbols). Returns Uint8Array of lengths (0 = unused), each <= maxLen, Kraft sum == 1.
function limitedLengths(freqs, maxLen) {
  const n0 = freqs.length;
  const lengths = new Uint8Array(n0);
  const syms = [];
  for (let i = 0; i < n0; i++) if (freqs[i] > 0) syms.push(i);
  const n = syms.length;
  if (n === 0) return lengths;
  if (n === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Huffman tree by the two-queue method. Leaves are 0..n-1 (syms[i]); internal nodes n..2n-2.
  const total = 2 * n - 1;
  const weight = new Float64Array(total);
  const childA = new Int32Array(total).fill(-1);
  const childB = new Int32Array(total).fill(-1);
  const parent = new Int32Array(total).fill(-1);
  for (let i = 0; i < n; i++) weight[i] = freqs[syms[i]];
  // Leaves sorted by (weight, leaf index) — deterministic.
  const order = syms.map((_, i) => i).sort((a, b) => (weight[a] - weight[b]) || (a - b));
  let qa = 0; // head of the leaf queue (into `order`)
  const qb = []; // merged-node queue (weights non-decreasing by construction)
  let qbh = 0;
  let next = n; // next internal node index
  const takeSmallest = () => {
    const a = qa < n ? order[qa] : -1;
    const b = qbh < qb.length ? qb[qbh] : -1;
    if (b < 0 || (a >= 0 && (weight[a] < weight[b] || (weight[a] === weight[b] && a < b)))) {
      qa++;
      return a;
    }
    qbh++;
    return b;
  };
  while (next < total) {
    const x = takeSmallest();
    const y = takeSmallest();
    childA[next] = x;
    childB[next] = y;
    parent[x] = next;
    parent[y] = next;
    weight[next] = weight[x] + weight[y];
    qb.push(next);
    next++;
  }
  const root = total - 1;
  // Depths by a stack walk from the root.
  const depth = new Int32Array(total);
  const stack = [root];
  depth[root] = 0;
  let overflow = 0; // every node (leaf or internal) deeper than maxLen
  const blCount = new Uint32Array(maxLen + 1);
  while (stack.length) {
    const node = stack.pop();
    const d = depth[node];
    if (d > maxLen) overflow++;
    const a = childA[node];
    const b = childB[node];
    if (a < 0) {
      // A leaf: node < n, its symbol is syms[node].
      const len = d > maxLen ? maxLen : d;
      blCount[len]++;
    } else {
      depth[a] = d + 1;
      depth[b] = d + 1;
      stack.push(a);
      stack.push(b);
    }
  }
  // Repair the multiset while any node sits deeper than maxLen.
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // cannot happen for a full tree with n >= 2; guard only
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  // Deal the multiset out: longest lengths to the rarest symbols.
  const byFreq = syms.slice().sort((a, b) => (freqs[a] - freqs[b]) || (a - b));
  let at = 0;
  for (let bits = maxLen; bits >= 1; bits--) {
    for (let k = 0; k < blCount[bits]; k++) lengths[byFreq[at++]] = bits;
  }
  return lengths;
}

// Make sure at least two symbols carry frequency (a one-symbol alphabet is fragile for decoders).
function ensureTwo(freqs, a, b) {
  let count = 0;
  let only = -1;
  for (let i = 0; i < freqs.length; i++) if (freqs[i] > 0) { count++; only = i; }
  if (count === 0) freqs[a] = 1;
  else if (count === 1) freqs[only === a ? b : a] = 1;
}

// ---- LZ77 matcher state (persists across blocks: the window is the whole stream) ----
class Matcher {
  constructor() {
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(WSIZE).fill(-1);
  }
  insert(d, p) {
    const h = hash3(d, p);
    if (this.head[h] === p) return; // already the head: inserting again would self-loop (dist 0)
    this.prev[p & (WSIZE - 1)] = this.head[h];
    this.head[h] = p;
  }
  // Longest match at pos (data[pos..end)); returns [len, dist]. Searches positions < pos only.
  // `limit` caps the chain walk (default CHAIN); a small limit keeps a full-parse DP affordable.
  find(d, pos, end, limit = CHAIN) {
    const maxLen = Math.min(MAX_MATCH, end - pos);
    if (maxLen < MIN_MATCH) return [0, 0];
    let cand = this.head[hash3(d, pos)];
    let bestLen = 0;
    let bestDist = 0;
    let steps = 0;
    while (cand >= 0 && pos - cand <= WSIZE && steps < limit) {
      steps++;
      if (bestLen === 0 || d[cand + bestLen] === d[pos + bestLen]) {
        let len = 0;
        while (len < maxLen && d[cand + len] === d[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = pos - cand;
          if (len >= maxLen) break;
          // A good match shrinks the remaining search budget (zlib-style): the walk
          // still continues for a while, so a much longer match further down the
          // chain (e.g. the previous row) is not cut off after a handful of steps.
          if (len >= GOOD_LEN) limit = steps + ((limit - steps) >> 2);
        }
      }
      cand = this.prev[cand & (WSIZE - 1)];
    }
    return [bestLen, bestDist];
  }
}

// Tokenize one block [start, end) with lazy matching.
// Returns { val: Int32Array (literal byte, or match length), dist: Int32Array (0 = literal), count }.
// When `cache` is given ({len, dist} Int32Arrays of size end-start), every match the search
// finds is recorded at its position, for a later optimal-parse pass.
function tokenize(d, start, end, m, cache = null) {
  const cap = end - start + 1;
  const val = new Int32Array(cap);
  const dist = new Int32Array(cap);
  let count = 0;
  let pos = start;
  let pendLen = 0;
  let pendDist = 0;
  while (pos < end) {
    if (pendLen === 0) {
      const [len, ds] = m.find(d, pos, end);
      if (len >= MIN_MATCH && cache !== null) {
        cache.len[pos - start] = len;
        cache.dist[pos - start] = ds;
      }
      if (pos + 2 < end) m.insert(d, pos);
      pendLen = len;
      pendDist = ds;
    }
    if (pendLen >= MIN_MATCH) {
      if (pendLen < LAZY_GOOD && pos + 1 < end) {
        const [len2, ds2] = m.find(d, pos + 1, end);
        if (len2 >= MIN_MATCH && cache !== null) {
          cache.len[pos + 1 - start] = len2;
          cache.dist[pos + 1 - start] = ds2;
        }
        if (len2 > pendLen) {
          // Literal here; the match at pos+1 is better. It is already found; carry it.
          val[count] = d[pos];
          dist[count] = 0;
          count++;
          if (pos + 1 + 2 < end) m.insert(d, pos + 1);
          pos++;
          pendLen = len2;
          pendDist = ds2;
          continue;
        }
      }
      val[count] = pendLen;
      dist[count] = pendDist;
      count++;
      for (let k = 1; k < pendLen; k++) {
        if (pos + k + 2 < end) m.insert(d, pos + k);
      }
      pos += pendLen;
      pendLen = 0;
    } else {
      val[count] = d[pos];
      dist[count] = 0;
      count++;
      pos++;
      pendLen = 0;
    }
  }
  return { val, dist, count };
}

// Optimal-parse (shortest path) re-tokenization of one block, using the matches the greedy
// pass found (recorded in `cache` at their positions) as the match options. Costs come from
// Huffman code lengths built on the greedy token stream; the returned token stream is
// re-optimized for those costs. Only positions the greedy pass visited carry a match option;
// every position carries the literal option, so the parse is always valid. Deterministic:
// fixed loop order, no data-dependent timing.
function optimalParse(d, start, end, cache, litLen, distLen) {
  const N = end - start;
  const INF = 1e9;
  const cost = new Int32Array(N + 1);
  for (let i = 0; i <= N; i++) cost[i] = INF;
  const prevLen = new Int16Array(N + 1);
  const prevDist = new Int32Array(N + 1);
  cost[0] = 0;
  const lenCost = new Int32Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const lcode = LEN_CODE[l];
    lenCost[l] = litLen[lcode] + LEN_EXTRA[lcode - 257];
  }
  for (let i = 0; i < N; i++) {
    const ci = cost[i];
    if (ci >= INF) continue;
    const lc = ci + litLen[d[start + i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevLen[i + 1] = 0;
    }
    const L = cache.len[i];
    if (L >= MIN_MATCH) {
      const D = cache.dist[i];
      const dc = DIST_CODE[D];
      const dcCost = distLen[dc] + DIST_EXTRA[dc];
      const base = ci + dcCost;
      for (let l = MIN_MATCH; l <= L; l++) {
        const mc = base + lenCost[l];
        if (mc < cost[i + l]) {
          cost[i + l] = mc;
          prevLen[i + l] = l;
          prevDist[i + l] = D;
        }
      }
    }
  }
  const cap = N + 1;
  const val = new Int32Array(cap);
  const dist = new Int32Array(cap);
  let count = 0;
  let i = N;
  while (i > 0) {
    const l = prevLen[i];
    if (l === 0) {
      val[count] = d[start + i - 1];
      dist[count] = 0;
      count++;
      i--;
    } else {
      val[count] = l;
      dist[count] = prevDist[i];
      count++;
      i -= l;
    }
  }
  val.subarray(0, count).reverse();
  dist.subarray(0, count).reverse();
  return { val, dist, count };
}

// Full optimal parse: shortest-path DP with the longest match found at EVERY position
// (chain limited by `chainLimit`, positions inserted into the matcher as they are visited).
// This is the zopfli-style parse; it can start a match at any position, so it finds the
// row-aligned matches a greedy parse misses. `litLen`/`distLen` are the Huffman costs.
// Deterministic: fixed loop order, no data-dependent timing.
function tokenizeOptimalFull(d, start, end, m, litLen, distLen, chainLimit) {
  const N = end - start;
  const INF = 1e9;
  const cost = new Int32Array(N + 1);
  for (let i = 0; i <= N; i++) cost[i] = INF;
  const prevLen = new Int16Array(N + 1);
  const prevDist = new Int32Array(N + 1);
  cost[0] = 0;
  // Per-length match cost (code + extra bits), excluding the distance part: depends only on
  // the Huffman lengths, so compute once per block instead of per position.
  const lenCost = new Int32Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const lcode = LEN_CODE[l];
    lenCost[l] = litLen[lcode] + LEN_EXTRA[lcode - 257];
  }
  for (let i = 0; i < N; i++) {
    const pos = start + i;
    const ci = cost[i];
    // Longest match here (matcher holds all positions < pos).
    const [L, D] = m.find(d, pos, end, chainLimit);
    if (pos + 2 < end) m.insert(d, pos);
    if (ci >= INF) continue;
    const lc = ci + litLen[d[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevLen[i + 1] = 0;
    }
    if (L >= MIN_MATCH) {
      const dc = DIST_CODE[D];
      const dcCost = distLen[dc] + DIST_EXTRA[dc];
      const maxL = Math.min(L, N - i);
      const base = ci + dcCost;
      for (let l = MIN_MATCH; l <= maxL; l++) {
        const mc = base + lenCost[l];
        if (mc < cost[i + l]) {
          cost[i + l] = mc;
          prevLen[i + l] = l;
          prevDist[i + l] = D;
        }
      }
    }
  }
  const cap = N + 1;
  const val = new Int32Array(cap);
  const dist = new Int32Array(cap);
  let count = 0;
  let i = N;
  while (i > 0) {
    const l = prevLen[i];
    if (l === 0) {
      val[count] = d[start + i - 1];
      dist[count] = 0;
      count++;
      i--;
    } else {
      val[count] = l;
      dist[count] = prevDist[i];
      count++;
      i -= l;
    }
  }
  val.subarray(0, count).reverse();
  dist.subarray(0, count).reverse();
  return { val, dist, count };
}

// RLE-encode a code-length sequence into code-length-alphabet symbols.
// Returns { syms: number[], extra: number[] } where syms[i] is 0..18 and extra[i] the extra bits value.
function rleCodeLengths(lengths) {
  const syms = [];
  const extra = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    let run = 1;
    while (i + run < n && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        syms.push(18);
        extra.push(take - 11);
        left -= take;
      }
      if (left >= 3) {
        syms.push(17);
        extra.push(left - 3);
        left = 0;
      }
      while (left-- > 0) {
        syms.push(0);
        extra.push(0);
      }
    } else {
      syms.push(v);
      extra.push(0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        syms.push(16);
        extra.push(take - 3);
        left -= take;
      }
      while (left-- > 0) {
        syms.push(v);
        extra.push(0);
      }
    }
    i += run;
  }
  return { syms, extra };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Frequencies + length-limited Huffman lengths for a token stream (mirrors emitBlock).
function huffmanLengths(toks) {
  const { val, dist, count } = toks;
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < count; i++) {
    if (dist[i] === 0) litFreq[val[i]]++;
    else {
      litFreq[LEN_CODE[val[i]]]++;
      distFreq[DIST_CODE[dist[i]]]++;
    }
  }
  litFreq[256]++;
  ensureTwo(litFreq, 0, 1);
  ensureTwo(distFreq, 0, 1);
  return {
    litFreq,
    distFreq,
    litLen: limitedLengths(litFreq, 15),
    distLen: limitedLengths(distFreq, 15),
  };
}

// Huffman code lengths for use as a DP cost model. Symbols unused by the greedy stream
// get length 0 from limitedLengths, which would make them FREE in the DP (it would emit a
// flood of "free" literals). Give them the fixed-Huffman length instead, a realistic cost.
function dpCostLengths(toks) {
  const { litLen, distLen } = huffmanLengths(toks);
  const cl = litLen.slice();
  const cd = distLen.slice();
  for (let i = 0; i < 286; i++) if (cl[i] === 0) cl[i] = FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) if (cd[i] === 0) cd[i] = FIXED_DIST_LEN[i];
  return { litLen: cl, distLen: cd };
}

// Total length/distance extra bits of a token stream (the dynamic-Huffman data-bit total
// must include these; omitting them underestimates dynamic cost and biases fixed-vs-dynamic).
function extraBitsOf(toks) {
  const { val, dist, count } = toks;
  let extra = 0;
  for (let i = 0; i < count; i++) {
    if (dist[i] !== 0) {
      const lc = LEN_CODE[val[i]];
      extra += LEN_EXTRA[lc - 257] + DIST_EXTRA[DIST_CODE[dist[i]]];
    }
  }
  return extra;
}

// Estimated bits of a token stream under its best (fixed or dynamic) Huffman coding,
// excluding the 3-bit block header (same for both streams). Mirrors emitBlock's accounting.
function streamBits(toks) {
  const { val, dist, count } = toks;
  const { litFreq, distFreq, litLen, distLen } = huffmanLengths(toks);
  let fixedBits = FIXED_LIT_LEN[256];
  for (let i = 0; i < count; i++) {
    if (dist[i] === 0) fixedBits += FIXED_LIT_LEN[val[i]];
    else {
      const lc = LEN_CODE[val[i]];
      fixedBits += FIXED_LIT_LEN[lc] + LEN_EXTRA[lc - 257] + 5 + DIST_EXTRA[DIST_CODE[dist[i]]];
    }
  }
  let hlit = 285;
  while (hlit > 256 && litLen[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const seq = [];
  for (let i = 0; i <= hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i <= hdist; i++) seq.push(distLen[i]);
  const { syms } = rleCodeLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s]++;
  ensureTwo(clFreq, 0, 1);
  const clLen = limitedLengths(clFreq, 7);
  let hclen = 18;
  while (hclen > 3 && clLen[CL_ORDER[hclen]] === 0) hclen--;
  let clBits = 0;
  for (const s of syms) clBits += clLen[s];
  let dynDataBits = litLen[256] + extraBitsOf(toks);
  for (let i = 0; i < 286; i++) if (litFreq[i]) dynDataBits += litFreq[i] * litLen[i];
  for (let i = 0; i < 30; i++) if (distFreq[i]) dynDataBits += distFreq[i] * distLen[i];
  const dynBits = 14 + 3 * (hclen + 1) + clBits + dynDataBits;
  return Math.min(fixedBits, dynBits);
}

// Encode one block's tokens into bw. Returns the bit length of the block (excluding the 3-bit header
// accounting done by the caller is not needed; this returns total bits written for the block).
function emitBlock(bw, toks, last) {
  const { val, dist, count } = toks;
  // Frequencies.
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < count; i++) {
    if (dist[i] === 0) litFreq[val[i]]++;
    else {
      litFreq[LEN_CODE[val[i]]]++;
      distFreq[DIST_CODE[dist[i]]]++;
    }
  }
  litFreq[256]++; // end of block
  // Fixed-Huffman cost (bits, excluding the 3-bit block header).
  let fixedBits = FIXED_LIT_LEN[256];
  for (let i = 0; i < count; i++) {
    if (dist[i] === 0) fixedBits += FIXED_LIT_LEN[val[i]];
    else {
      const lc = LEN_CODE[val[i]];
      fixedBits += FIXED_LIT_LEN[lc] + LEN_EXTRA[lc - 257] + 5 + DIST_EXTRA[DIST_CODE[dist[i]]];
    }
  }
  // Dynamic-Huffman lengths.
  ensureTwo(litFreq, 0, 1);
  ensureTwo(distFreq, 0, 1);
  const litLen = limitedLengths(litFreq, 15);
  const distLen = limitedLengths(distFreq, 15);
  let hlit = 285;
  while (hlit > 256 && litLen[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const seq = [];
  for (let i = 0; i <= hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i <= hdist; i++) seq.push(distLen[i]);
  const { syms, extra } = rleCodeLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s]++;
  ensureTwo(clFreq, 0, 1);
  const clLen = limitedLengths(clFreq, 7);
  let hclen = 18;
  while (hclen > 3 && clLen[CL_ORDER[hclen]] === 0) hclen--;
  const clCount = hclen + 1;
  let clBits = 0;
  for (const s of syms) clBits += clLen[s];
  let dynDataBits = litLen[256] + extraBitsOf(toks);
  for (let i = 0; i < 286; i++) if (litFreq[i]) dynDataBits += litFreq[i] * litLen[i];
  for (let i = 0; i < 30; i++) if (distFreq[i]) dynDataBits += distFreq[i] * distLen[i];
  const dynBits = 14 + 3 * clCount + clBits + dynDataBits;

  const litCode = buildCodes(litLen);
  const distCode = buildCodes(distLen);
  const clCode = buildCodes(clLen);
  const fixedLitCode = buildCodes(FIXED_LIT_LEN);
  const fixedDistCode = buildCodes(FIXED_DIST_LEN);

  if (fixedBits <= dynBits) {
    bw.putBits(last ? 1 : 0, 1);
    bw.putBits(1, 2); // BTYPE fixed
    for (let i = 0; i < count; i++) {
      if (dist[i] === 0) {
        bw.putBits(fixedLitCode[val[i]], FIXED_LIT_LEN[val[i]]);
      } else {
        const lc = LEN_CODE[val[i]];
        bw.putBits(fixedLitCode[lc], FIXED_LIT_LEN[lc]);
        if (LEN_EXTRA[lc - 257]) bw.putBits(val[i] - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
        const dc = DIST_CODE[dist[i]];
        bw.putBits(fixedDistCode[dc], 5);
        if (DIST_EXTRA[dc]) bw.putBits(dist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    bw.putBits(fixedLitCode[256], FIXED_LIT_LEN[256]);
  } else {
    bw.putBits(last ? 1 : 0, 1);
    bw.putBits(2, 2); // BTYPE dynamic
    bw.putBits(hlit - 256, 5); // HLIT = (#lit/len codes) - 257, and there are hlit+1 codes
    bw.putBits(hdist, 5);
    bw.putBits(clCount - 4, 4);
    for (let i = 0; i < clCount; i++) bw.putBits(clLen[CL_ORDER[i]], 3);
    for (let i = 0; i < syms.length; i++) {
      const s = syms[i];
      bw.putBits(clCode[s], clLen[s]);
      if (s === 16) bw.putBits(extra[i], 2);
      else if (s === 17) bw.putBits(extra[i], 3);
      else if (s === 18) bw.putBits(extra[i], 7);
    }
    for (let i = 0; i < count; i++) {
      if (dist[i] === 0) {
        bw.putBits(litCode[val[i]], litLen[val[i]]);
      } else {
        const lc = LEN_CODE[val[i]];
        bw.putBits(litCode[lc], litLen[lc]);
        if (LEN_EXTRA[lc - 257]) bw.putBits(val[i] - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
        const dc = DIST_CODE[dist[i]];
        bw.putBits(distCode[dc], distLen[dc]);
        if (DIST_EXTRA[dc]) bw.putBits(dist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    bw.putBits(litCode[256], litLen[256]);
  }
}

// Whole zlib stream (header 0x78 0x9C, deflate blocks, Adler-32) of `data`.
function deflateCustom(data) {
  const bw = new BitWriter(data.length + 1024);
  bw.putByte(0x78);
  bw.putByte(0x9c);
  const m = new Matcher();
  const mDP = new Matcher(); // full-DP matcher: inserts every position exactly once, never shared
  let start = 0;
  while (start < data.length) {
    const end = Math.min(data.length, start + BLOCK);
    const cache = { len: new Int32Array(end - start), dist: new Int32Array(end - start) };
    let toks = tokenize(data, start, end, m, cache);
    // Optimal-parse re-tokenization with the greedy stream's Huffman costs; keep whichever
    // token stream is smaller under its own best Huffman coding.
    const { litLen, distLen } = dpCostLengths(toks);
    const toks2 = optimalParse(data, start, end, cache, litLen, distLen);
    if (streamBits(toks2) <= streamBits(toks)) toks = toks2;
    // Full optimal parse (match at every position) with the same cost model; keep if smaller.
    // It wins on match-rich blocks and loses on flat ones, so take the min per block.
    const toks3 = tokenizeOptimalFull(data, start, end, mDP, litLen, distLen, FULL_DP_CHAIN);
    if (streamBits(toks3) <= streamBits(toks)) toks = toks3;
    // Stored-block fallback: if the block would not compress, store it raw.
    const rawBits = (end - start) * 8;
    // Estimate: fixed/dynamic both cost at least ~1 bit/token; use a cheap guard instead:
    // only take the stored path when the token stream is almost all literals.
    let litCount = 0;
    for (let i = 0; i < toks.count; i++) if (toks.dist[i] === 0) litCount++;
    if (litCount === toks.count && toks.count > 0 && (end - start) > 1024) {
      // All literals: fixed Huffman still usually wins; check by emitting fixed vs stored.
      // Fixed cost is at most 9 bits/literal; stored is 8 bits + 5 bytes/block. Use stored only
      // when the block is essentially random (fixed would exceed stored).
      // Compute fixed bits cheaply from the token stream.
      let fixedBits = FIXED_LIT_LEN[256];
      for (let i = 0; i < toks.count; i++) fixedBits += FIXED_LIT_LEN[toks.val[i]];
      if (fixedBits > rawBits + 32) {
        bw.putBits(end === data.length ? 1 : 0, 1);
        bw.putBits(0, 2);
        bw.alignByte();
        const len = end - start;
        bw.putByte(len & 0xff);
        bw.putByte((len >>> 8) & 0xff);
        bw.putByte((~len) & 0xff);
        bw.putByte(((~len) >>> 8) & 0xff);
        bw.ensure(len);
        bw.buf.set(data.subarray(start, end), bw.pos);
        bw.pos += len;
        start = end;
        continue;
      }
    }
    emitBlock(bw, toks, end === data.length);
    start = end;
  }
  if (data.length === 0) {
    // Empty input: one final fixed block with only the end symbol.
    bw.putBits(1, 1);
    bw.putBits(1, 2);
    const c = buildCodes(FIXED_LIT_LEN);
    bw.putBits(c[256], FIXED_LIT_LEN[256]);
  }
  bw.alignByte();
  const ad = adler32(data);
  bw.putByte((ad >>> 24) & 0xff);
  bw.putByte((ad >>> 16) & 0xff);
  bw.putByte((ad >>> 8) & 0xff);
  bw.putByte(ad & 0xff);
  return bw.bytes();
}

// Self-check helper (dev only): round-trip through node zlib.

// ---- Screening + main loop (spliced after the DEFLATE encoder) ----
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

function compressOne(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunkOverhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const cand of filteredCandidates(form, width, height)) {
      const z6 = deflateSync(cand.data, SCREEN);
      const bytes = z6.length + chunkOverhead;
      if (best === null || bytes < best.bytes) {
        best = { form, choice: cand.choice, data: cand.data, bytes };
      }
    }
  }
  // Final deflate: our own encoder against zlib level 9 on the winner's filtered data; keep the smaller.
  const own = deflateCustom(best.data);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 8 });
  const idat = own.length <= z9.length ? own : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  return pngOfForm(width, height, best.form, idat);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressOne(image.rgba, image.width, image.height));
}
