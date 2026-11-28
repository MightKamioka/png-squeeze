// PNG row filters and the per-row choice heuristics.

// cur: the row; prev: the row above (a zero row for y = 0); out[o..] receives the filtered row.
function filterInto(t, cur, prev, bpp, out, o) {
  const n = cur.length;
  if (t === 0) {
    for (let i = 0; i < n; i++) out[o + i] = cur[i];
  } else if (t === 1) {
    for (let i = 0; i < bpp && i < n; i++) out[o + i] = cur[i];
    for (let i = bpp; i < n; i++) out[o + i] = cur[i] - cur[i - bpp];
  } else if (t === 2) {
    for (let i = 0; i < n; i++) out[o + i] = cur[i] - prev[i];
  } else if (t === 3) {
    for (let i = 0; i < bpp && i < n; i++) out[o + i] = cur[i] - (prev[i] >> 1);
    for (let i = bpp; i < n; i++) out[o + i] = cur[i] - ((cur[i - bpp] + prev[i]) >> 1);
  } else {
    for (let i = 0; i < bpp && i < n; i++) out[o + i] = cur[i] - prev[i];
    for (let i = bpp; i < n; i++) {
      const a = cur[i - bpp];
      const b = prev[i];
      const c = prev[i - bpp];
      const p = a + b - c;
      const pa = p > a ? p - a : a - p;
      const pb = p > b ? p - b : b - p;
      const pc = p > c ? p - c : c - p;
      out[o + i] = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
    }
  }
}

const NLOGN = new Float64Array(8193);
for (let i = 1; i < NLOGN.length; i++) NLOGN[i] = i * Math.log2(i);

// Row cost functions over a filtered row at buf[o, o + n).
function minsum(buf, o, n) {
  let s = 0;
  for (let i = o; i < o + n; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const seen = new Uint32Array(65536);
let stamp = 0;
function pairs(buf, o, n) {
  stamp++;
  let c = 0;
  for (let i = o + 1; i < o + n; i++) {
    const k = (buf[i - 1] << 8) | buf[i];
    if (seen[k] !== stamp) {
      seen[k] = stamp;
      c++;
    }
  }
  return c;
}
const hist = new Uint32Array(256);
function entropy(buf, o, n) {
  hist.fill(0);
  for (let i = o; i < o + n; i++) hist[buf[i]]++;
  let s = 0;
  for (let v = 0; v < 256; v++) if (hist[v]) s += NLOGN[Math.min(hist[v], 8192)];
  return n * Math.log2(Math.min(n, 8192)) - s;
}
const COST = { minsum, pairs, entropy };

/**
 * Raw data (each row behind its filter byte) for `choice`: 0..4 a fixed filter, or 'minsum' | 'pairs' | 'entropy'
 * (per row the lowest cost, the lower type on ties).
 */
export function filterImage(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const zero = new Uint8Array(stride);
  const trial = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? zero : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterInto(choice, cur, prev, bpp, raw, at + 1);
      continue;
    }
    const cost = COST[choice];
    let bt = 0;
    let bc = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trial, 0);
      const c = cost(trial, 0, stride);
      if (c < bc) {
        bc = c;
        bt = t;
        best.set(trial);
      }
    }
    raw[at] = bt;
    raw.set(best, at + 1);
  }
  return raw;
}

export const HEURISTICS = ['minsum', 'pairs', 'entropy'];

/**
 * Brute-force row choice: each row takes the filter whose bytes deflate smallest after the (up to) 32 KiB already
 * written, tried with node:zlib at `level`; the lower type on ties.
 */
export function filterBrute(samples, width, height, bpp, level, deflate) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const zero = new Uint8Array(stride);
  const trials = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(stride + 1);
    r[0] = t;
    return r;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? zero : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const ctx = raw.subarray(Math.max(0, at - 32768), at);
    let bt = 0;
    let bc = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trials[t], 1);
      const c = deflate(trials[t], ctx, level);
      if (c < bc) {
        bc = c;
        bt = t;
      }
    }
    raw.set(trials[bt], at);
  }
  return raw;
}
