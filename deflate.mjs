// A zlib-stream writer with its own LZ77 parser: hash-chain match search, iterated cost-model optimal parsing, greedy
// block splitting and dynamic Huffman blocks with length-limited (package-merge) codes. Deterministic; pure functions
// of (data, options). The caller verifies the stream by inflating it.
import { adler32 } from './pngio.mjs';

const MAXLEN = 258;
const WINDOW = 32768;

// ---- symbol tables -------------------------------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(MAXLEN + 1); // length -> index 0..28
for (let c = 0; c < 29; c++) {
  const hi = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let l = LEN_BASE[c]; l <= hi; l++) LEN_CODE[l] = c;
}
LEN_CODE[258] = 28;
const DIST_CODE = new Uint8Array(WINDOW + 1); // distance -> index 0..29
for (let c = 0; c < 30; c++) {
  const hi = c === 29 ? WINDOW : DIST_BASE[c + 1] - 1;
  for (let d = DIST_BASE[c]; d <= hi; d++) DIST_CODE[d] = c;
}
const NEXT_TOP = new Uint16Array(MAXLEN + 2); // smallest length-code top above l
for (let l = 0; l <= MAXLEN; l++) {
  let t = l + 1;
  while (t < MAXLEN && LEN_CODE[t + 1] === LEN_CODE[t]) t++;
  NEXT_TOP[l] = Math.min(t, MAXLEN);
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ---- length-limited Huffman (package-merge) ------------------------------------------------------------------------
/** Code lengths (<= maxBits) for the symbols with freq > 0; a lone symbol gets length 1. */
function buildLengths(freq, nsym, maxBits) {
  const lens = new Uint8Array(nsym);
  const used = [];
  for (let i = 0; i < nsym; i++) if (freq[i] > 0) used.push(i);
  const n = used.length;
  if (n === 0) return lens;
  if (n === 1) {
    lens[used[0]] = 1;
    return lens;
  }
  used.sort((a, b) => freq[a] - freq[b] || a - b);
  const L = maxBits;
  const w = Float64Array.from(used, (i) => freq[i]);
  const lvW = new Array(L + 1);
  const lvLeaf = new Array(L + 1);
  lvW[L] = w;
  lvLeaf[L] = new Uint8Array(n).fill(1);
  for (let l = L - 1; l >= 1; l--) {
    const below = lvW[l + 1];
    const npk = below.length >> 1;
    const total = n + npk;
    const ww = new Float64Array(total);
    const lf = new Uint8Array(total);
    let a = 0;
    let b = 0;
    for (let k = 0; k < total; k++) {
      const pw = b < npk ? below[2 * b] + below[2 * b + 1] : Infinity;
      if (a < n && w[a] <= pw) {
        ww[k] = w[a++];
        lf[k] = 1;
      } else {
        ww[k] = pw;
        b++;
      }
    }
    lvW[l] = ww;
    lvLeaf[l] = lf;
  }
  const sortedLens = new Uint8Array(n);
  let take = 2 * n - 2;
  for (let l = 1; l <= L; l++) {
    const leaf = lvLeaf[l];
    const m = Math.min(take, leaf.length);
    let c = 0;
    for (let k = 0; k < m; k++) if (leaf[k]) c++;
    for (let i = 0; i < c; i++) sortedLens[i]++;
    take = 2 * (m - c);
  }
  for (let i = 0; i < n; i++) lens[used[i]] = sortedLens[i];
  return lens;
}

/** Canonical codes, bit-reversed for LSB-first writing. */
function codesOf(lens) {
  const n = lens.length;
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const out = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (!l) continue;
    let c = next[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) {
      r = (r << 1) | (c & 1);
      c >>= 1;
    }
    out[i] = r;
  }
  return out;
}

// ---- dynamic block header ------------------------------------------------------------------------------------------
/** Code-length-code token stream for a length sequence: [sym, extraValue, extraBits] triples flattened. */
function rleTokens(seq, use16, use17) {
  const t = [];
  const n = seq.length;
  for (let i = 0; i < n; ) {
    const v = seq[i];
    let j = i;
    while (j < n && seq[j] === v) j++;
    let run = j - i;
    if (v === 0 && use17) {
      while (run >= 11) {
        const r = Math.min(run, 138);
        t.push(18, r - 11, 7);
        run -= r;
      }
      if (run >= 3) {
        t.push(17, run - 3, 3);
        run = 0;
      }
    } else if (v !== 0 && use16 && run >= 4) {
      t.push(v, 0, 0);
      run--;
      while (run >= 3) {
        const r = Math.min(run, 6);
        t.push(16, r - 3, 2);
        run -= r;
      }
    }
    while (run-- > 0) t.push(v, 0, 0);
    i = j;
  }
  return t;
}

/** The cheapest header plan for the two length arrays: {bits, hlit, hdist, tokens, clLens, hclen}. */
function planHeader(litLens, distLens) {
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLens.subarray(0, hlit));
  seq.set(distLens.subarray(0, hdist), hlit);
  let best = null;
  for (const [u16, u17] of [[true, true], [false, true], [true, false], [false, false]]) {
    const tokens = rleTokens(seq, u16, u17);
    const cf = new Uint32Array(19);
    for (let i = 0; i < tokens.length; i += 3) cf[tokens[i]]++;
    const clLens = buildLengths(cf, 19, 7);
    let hclen = 19;
    while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
    let bits = 14 + 3 * hclen;
    for (let s = 0; s < 19; s++) bits += cf[s] * clLens[s];
    for (let i = 0; i < tokens.length; i += 3) bits += tokens[i + 2];
    if (best === null || bits < best.bits) best = { bits, hlit, hdist, tokens, clLens, hclen };
  }
  return best;
}

/** Exact size and code set of a dynamic block with these symbol counts (lc includes the EOB). */
function blockInfo(lc, dc) {
  let lf = lc;
  let df = dc;
  let nl = 0;
  let nd = 0;
  for (let i = 0; i < 286; i++) if (lc[i]) nl++;
  for (let i = 0; i < 30; i++) if (dc[i]) nd++;
  if (nl < 2) {
    lf = Uint32Array.from(lc);
    for (let i = 0; i < 2 && nl < 2; i++) if (!lf[i]) (lf[i] = 1), nl++;
  }
  if (nd < 2) {
    df = Uint32Array.from(dc);
    for (let i = 0; i < 2 && nd < 2; i++) if (!df[i]) (df[i] = 1), nd++;
  }
  const litLens = buildLengths(lf, 286, 15);
  const distLens = buildLengths(df, 30, 15);
  let bits = 0;
  for (let i = 0; i < 286; i++) if (lc[i]) bits += lc[i] * litLens[i];
  for (let c = 0; c < 29; c++) bits += lc[257 + c] * LEN_EXTRA[c];
  for (let i = 0; i < 30; i++) if (dc[i]) bits += dc[i] * (distLens[i] + DIST_EXTRA[i]);
  const hdr = planHeader(litLens, distLens);
  return { bits: bits + hdr.bits + 3, litLens, distLens, hdr };
}

// ---- bit writer ----------------------------------------------------------------------------------------------------
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.acc = 0;
    this.n = 0;
  }
  put(v, k) {
    if (this.pos + 8 > this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf);
      this.buf = nb;
    }
    this.acc |= v << this.n;
    this.n += k;
    while (this.n >= 8) {
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.n -= 8;
    }
  }
  flush() {
    if (this.n > 0) this.put(0, 8 - this.n);
  }
}

function writeBlock(bw, syms, a, b, info, final) {
  const { litLens, distLens, hdr } = info;
  const lcode = codesOf(litLens);
  const dcode = codesOf(distLens);
  bw.put(final ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(hdr.hlit - 257, 5);
  bw.put(hdr.hdist - 1, 5);
  bw.put(hdr.hclen - 4, 4);
  for (let i = 0; i < hdr.hclen; i++) bw.put(hdr.clLens[CL_ORDER[i]], 3);
  const clCode = codesOf(hdr.clLens);
  const t = hdr.tokens;
  for (let i = 0; i < t.length; i += 3) {
    bw.put(clCode[t[i]], hdr.clLens[t[i]]);
    if (t[i + 2]) bw.put(t[i + 1], t[i + 2]);
  }
  for (let i = a; i < b; i++) {
    const s = syms[i];
    if (s < 256) bw.put(lcode[s], litLens[s]);
    else {
      const len = s >>> 16;
      const dist = s & 0xffff;
      const lc = LEN_CODE[len];
      bw.put(lcode[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc]) bw.put(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[dist];
      bw.put(dcode[dc], distLens[dc]);
      if (DIST_EXTRA[dc]) bw.put(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.put(lcode[256], litLens[256]);
}

// ---- match finding -------------------------------------------------------------------------------------------------
/**
 * For every position the "staircase" of matches: entries (len << 16 | dist) of strictly increasing length, each the
 * nearest candidate seen in the chain walk. off[i]..off[i+1] indexes ent.
 */
function findMatches(data, maxChain, nice, tieChain, hints) {
  const n = data.length;
  const head = new Int32Array(1 << 16).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const off = new Uint32Array(n + 1);
  let ent = new Uint32Array(Math.max(1024, n * 2));
  let ne = 0;
  let pLen = 0;
  let pDist = 0;
  for (let i = 0; i < n; i++) {
    off[i] = ne;
    if (i + 2 >= n) {
      pLen = 0;
      continue;
    }
    const h = Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 0x9e3779b1) >>> 16;
    let j = head[h];
    prev[i] = j;
    head[h] = i;
    const maxLen = Math.min(MAXLEN, n - i);
    let bestLen = 2;
    let bestDist = 0;
    if (ne + 24 > ent.length) {
      const ne2 = new Uint32Array(ent.length * 2);
      ne2.set(ent);
      ent = ne2;
    }
    // Seed with the previous position's match, shifted by one.
    if (pLen >= 4) {
      let l = pLen - 1;
      const d = pDist;
      while (l < maxLen && data[i + l] === data[i + l - d]) l++;
      if (l >= 3) {
        bestLen = l;
        bestDist = d;
        ent[ne++] = (l << 16) | d;
      }
    }
    // A nearer candidate of the seeded length replaces the seed; otherwise only longer matches are kept.
    let tie = bestDist > 0;
    // Inside a long match a fresh search rarely pays: shrink the budget (zlib's good_length idea).
    const budget = pLen >= 32 ? Math.max(8, maxChain >> 4) : pLen >= 12 ? Math.max(8, maxChain >> 2) : maxChain;
    let chain = budget;
    while (j >= 0 && chain-- > 0) {
      const d = i - j;
      if (d > WINDOW) break;
      if (tie && (d >= bestDist || chain < budget - tieChain)) tie = false;
      if (!tie && bestLen >= nice) break;
      if (data[j + bestLen - 1] === data[i + bestLen - 1]) {
        let l = 0;
        while (l < maxLen && data[j + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = d;
          ent[ne++] = (l << 16) | d;
          tie = false;
        } else if (tie && l === bestLen) {
          bestDist = d;
          ent[ne - 1] = (l << 16) | d;
          tie = false;
        }
      }
      j = prev[j];
    }
    // Row-multiple distances: a flat image has thousands of equal short n-grams, so the chain may not reach the row above.
    if (pLen < 32) {
      for (let q = 0; q < hints.length; q++) {
        const d = hints[q];
        if (d > i) break;
        if (data[i - d + bestLen - 1] === data[i + bestLen - 1] && bestLen < maxLen) {
          let l = 0;
          while (l < maxLen && data[i - d + l] === data[i + l]) l++;
          if (l > bestLen) {
            while (ne > off[i] && (ent[ne - 1] & 0xffff) >= d) ne--;
            ent[ne++] = (l << 16) | d;
            bestLen = l;
            bestDist = d;
          }
        }
      }
    }
    if (bestDist > 0 && bestLen >= 3) {
      pLen = bestLen;
      pDist = bestDist;
    } else pLen = 0;
  }
  off[n] = ne;
  return { off, ent };
}

/** Distances k x rowStep inside the window (ascending), at most 40. */
function hintsOf(rowStep) {
  const h = [];
  if (rowStep > 0) for (let d = rowStep; d <= WINDOW && h.length < 40; d += rowStep) h.push(d);
  return h;
}

// ---- parsing -------------------------------------------------------------------------------------------------------
function costsFromCounts(lc, dc) {
  let lt = 0;
  for (let i = 0; i < 286; i++) lt += lc[i];
  let dt = 0;
  for (let i = 0; i < 30; i++) dt += dc[i];
  const lit = new Float64Array(286);
  const dist = new Float64Array(30);
  for (let i = 0; i < 286; i++) lit[i] = Math.log2((lt + 1) / Math.max(lc[i], 0.5));
  for (let i = 0; i < 30; i++) dist[i] = Math.log2((dt + 1) / Math.max(dc[i], 0.5));
  return { lit, dist };
}

function countSyms(syms, a, b, lc, dc) {
  lc.fill(0);
  dc.fill(0);
  for (let i = a; i < b; i++) {
    const s = syms[i];
    if (s < 256) lc[s]++;
    else {
      lc[257 + LEN_CODE[s >>> 16]]++;
      dc[DIST_CODE[s & 0xffff]]++;
    }
  }
  lc[256]++;
}

/** Initial parse: greedy longest match, to seed the cost model. */
function greedyParse(data, m) {
  const n = data.length;
  const out = new Uint32Array(n);
  let k = 0;
  for (let i = 0; i < n; ) {
    const e = m.off[i + 1];
    if (e > m.off[i]) {
      const v = m.ent[e - 1];
      out[k++] = v;
      i += v >>> 16;
    } else out[k++] = data[i++];
  }
  return out.slice(0, k);
}

/** Cheapest parse under the cost models [{start, cm}]: each applies from its start position to the next one's. */
function optimalParse(data, m, models, bufs) {
  const n = data.length;
  const { off, ent } = m;
  const { cost, lenA, distA, prune } = bufs;
  const prepared = models.map(({ start, cm }) => {
    const lenT = new Float64Array(MAXLEN + 1);
    for (let l = 3; l <= MAXLEN; l++) lenT[l] = cm.lit[257 + LEN_CODE[l]] + LEN_EXTRA[LEN_CODE[l]];
    const distT = new Float64Array(30);
    for (let c = 0; c < 30; c++) distT[c] = cm.dist[c] + DIST_EXTRA[c];
    return { start, lit: cm.lit, lenT, distT };
  });
  let mi = 0;
  let { lit: litCost, lenT: lenTotal, distT: distTotal } = prepared[0];
  let nextStart = prepared.length > 1 ? prepared[1].start : Infinity;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    if (i >= nextStart) {
      mi++;
      ({ lit: litCost, lenT: lenTotal, distT: distTotal } = prepared[mi]);
      nextStart = mi + 1 < prepared.length ? prepared[mi + 1].start : Infinity;
    }
    const c = cost[i];
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      lenA[i + 1] = 1;
    }
    let lo = 3;
    for (let k = off[i], e = off[i + 1]; k < e; k++) {
      const v = ent[k];
      const L = v >>> 16;
      const D = v & 0xffff;
      const base = c + distTotal[DIST_CODE[D]];
      if (L === MAXLEN) lo = L;
      // From length `prune` up only the lengths that end a length code (and L itself) are tried: inside a code every length costs the same.
      for (let l = lo; ; ) {
        const t = base + lenTotal[l];
        if (t < cost[i + l]) {
          cost[i + l] = t;
          lenA[i + l] = l;
          distA[i + l] = D;
        }
        if (l >= L) break;
        const nx = l < prune ? l + 1 : NEXT_TOP[l];
        l = nx < L ? nx : L;
      }
      lo = L + 1;
    }
  }
  const out = new Uint32Array(n);
  let k = n;
  for (let pos = n; pos > 0; ) {
    const l = lenA[pos];
    out[--k] = l === 1 ? data[pos - 1] : (l << 16) | distA[pos];
    pos -= l;
  }
  return out.slice(k);
}

// ---- block splitting -----------------------------------------------------------------------------------------------
function splitBlocks(syms, chunk) {
  const total = syms.length;
  let blocks = [];
  for (let a = 0; a < total; a += chunk) {
    const b = Math.min(total, a + chunk);
    const lc = new Uint32Array(286);
    const dc = new Uint32Array(30);
    countSyms(syms, a, b, lc, dc);
    blocks.push({ a, b, lc, dc, bits: blockInfo(lc, dc).bits });
  }
  const mergeCost = (x, y) => {
    const lc = new Uint32Array(286);
    const dc = new Uint32Array(30);
    for (let i = 0; i < 286; i++) lc[i] = x.lc[i] + y.lc[i] - (i === 256 ? 1 : 0);
    for (let i = 0; i < 30; i++) dc[i] = x.dc[i] + y.dc[i];
    return { lc, dc, bits: blockInfo(lc, dc).bits };
  };
  // delta[k] = bits saved by merging blocks k and k+1 (cached; recomputed only around a merge)
  const merged = [];
  const delta = [];
  for (let k = 0; k + 1 < blocks.length; k++) {
    merged[k] = mergeCost(blocks[k], blocks[k + 1]);
    delta[k] = merged[k].bits - blocks[k].bits - blocks[k + 1].bits;
  }
  while (blocks.length > 1) {
    let bk = -1;
    let bd = 0;
    for (let k = 0; k < delta.length; k++) if (delta[k] < bd) (bd = delta[k]), (bk = k);
    if (bk < 0) break;
    const m = merged[bk];
    blocks.splice(bk, 2, { a: blocks[bk].a, b: blocks[bk + 1].b, lc: m.lc, dc: m.dc, bits: m.bits });
    merged.splice(bk, 1);
    delta.splice(bk, 1);
    for (const k of [bk - 1, bk]) {
      if (k >= 0 && k + 1 < blocks.length) {
        merged[k] = mergeCost(blocks[k], blocks[k + 1]);
        delta[k] = merged[k].bits - blocks[k].bits - blocks[k + 1].bits;
      }
    }
  }
  return blocks;
}

// ---- entry point ---------------------------------------------------------------------------------------------------
/**
 * A zlib stream (RFC 1950) of data. opts:
 *   maxChain  hash-chain visits per position        nice       stop searching once a match is this long
 *   tieChain  visits spent looking for a nearer match of the seeded length
 *   rowStep   row length in bytes: multiples of it are always tried as match distances
 *   prune     from this match length up, the parse relaxes only code-boundary lengths
 *   iterations global cost-model refinements         rounds     per-block cost-model re-parses (stop early when none helps)
 *   chunk     initial block size in symbols before greedy merging
 */
export function deflateCustom(data, opts = {}) {
  const { maxChain = 64, nice = 64, tieChain = 8, rowStep = 0, prune = MAXLEN, iterations = 5, rounds = 8, chunk = 1024 } = opts;
  const n = data.length;
  const m = findMatches(data, maxChain, nice, tieChain, hintsOf(rowStep));
  const bufs = { cost: new Float64Array(n + 1), lenA: new Uint16Array(n + 1), distA: new Uint16Array(n + 1), prune };
  const lc = new Uint32Array(286);
  const dc = new Uint32Array(30);
  // Phase 1: one global cost model, refined from each parse's own statistics.
  let syms = greedyParse(data, m);
  countSyms(syms, 0, syms.length, lc, dc);
  let best = syms;
  let bestBits = blockInfo(lc, dc).bits;
  let cm = costsFromCounts(lc, dc);
  for (let it = 0; it < iterations; it++) {
    syms = optimalParse(data, m, [{ start: 0, cm }], bufs);
    countSyms(syms, 0, syms.length, lc, dc);
    const bits = blockInfo(lc, dc).bits;
    if (bits < bestBits) {
      bestBits = bits;
      best = syms;
    }
    cm = costsFromCounts(lc, dc);
  }
  let blocks = splitBlocks(best, chunk);
  let bestTotal = blocks.reduce((t, b) => t + b.bits, 0);
  // Phase 2: re-parse with each block's own statistics, re-split, keep whichever total is smaller.
  for (let r = 0; r < rounds; r++) {
    const models = [];
    let pos = 0;
    let k = 0;
    for (const b of blocks) {
      models.push({ start: pos, cm: costsFromCounts(b.lc, b.dc) });
      for (; k < b.b; k++) pos += best[k] < 256 ? 1 : best[k] >>> 16;
    }
    const s2 = optimalParse(data, m, models, bufs);
    const b2 = splitBlocks(s2, chunk);
    const t2 = b2.reduce((t, b) => t + b.bits, 0);
    if (t2 < bestTotal) {
      bestTotal = t2;
      best = s2;
      blocks = b2;
    } else break;
  }
  const bw = new BitWriter(Math.max(1024, (bestTotal >> 3) + 1024));
  bw.put(0x78, 8);
  bw.put(0xda, 8);
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    writeBlock(bw, best, b.a, b.b, blockInfo(b.lc, b.dc), k === blocks.length - 1);
  }
  bw.flush();
  const ad = adler32(data);
  bw.put(ad >>> 24, 8);
  bw.put((ad >>> 16) & 255, 8);
  bw.put((ad >>> 8) & 255, 8);
  bw.put(ad & 255, 8);
  return bw.buf.slice(0, bw.pos);
}
