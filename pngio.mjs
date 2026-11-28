// PNG reading and writing: CRC-32, Adler-32, an input decoder (any filter type) and a chunk writer.
import { inflateSync } from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  const n = bytes.length;
  for (let i = 0; i < n; ) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Undo the five PNG filters in place on `raw` (rows behind a filter byte); returns the unfiltered samples. */
export function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const t = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = y > 0 ? out[up + i] : 0;
      const c = y > 0 && i >= bpp ? out[up + i - bpp] : 0;
      let p = 0;
      if (t === 1) p = a;
      else if (t === 2) p = b;
      else if (t === 3) p = (a + b) >> 1;
      else if (t === 4) p = paeth(a, b, c);
      else if (t !== 0) throw new Error('bad filter type ' + t);
      out[dst + i] = (x + p) & 0xff;
    }
  }
  return out;
}

/** The input screenshot as {width, height, rgba}. Throws on anything it does not understand. */
export function decodeInput(buf) {
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('not a PNG');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let hdr = null;
  let plte = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') hdr = { width: dv.getUint32(pos + 8), height: dv.getUint32(pos + 12), depth: buf[pos + 16], ct: buf[pos + 17], interlace: buf[pos + 20] };
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!hdr || hdr.depth !== 8 || hdr.interlace !== 0 || !(hdr.ct in BPP)) throw new Error('unsupported PNG');
  const { width, height, ct } = hdr;
  const bpp = BPP[ct];
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== height * (width * bpp + 1)) throw new Error('bad data length');
  const s = unfilter(raw, width, height, bpp);
  if (ct === 6) return { width, height, rgba: s };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, d = 0, p = 0; i < width * height; i++, d += 4, p += bpp) {
    let r, g, b, a = 255;
    if (ct === 0) r = g = b = s[p];
    else if (ct === 2) [r, g, b] = [s[p], s[p + 1], s[p + 2]];
    else if (ct === 4) { r = g = b = s[p]; a = s[p + 1]; }
    else {
      const k = s[p];
      [r, g, b] = [plte[k * 3], plte[k * 3 + 1], plte[k * 3 + 2]];
      a = trns && k < trns.length ? trns[k] : 255;
    }
    rgba[d] = r; rgba[d + 1] = g; rgba[d + 2] = b; rgba[d + 3] = a;
  }
  return { width, height, rgba };
}

/** A PNG file from [type, data] chunks. */
export function pngOf(chunks) {
  let total = 8;
  for (const [, d] of chunks) total += 12 + d.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set(SIG, 0);
  let pos = 8;
  for (const [type, d] of chunks) {
    dv.setUint32(pos, d.length);
    for (let i = 0; i < 4; i++) out[pos + 4 + i] = type.charCodeAt(i);
    out.set(d, pos + 8);
    dv.setUint32(pos + 8 + d.length, crc32(out, pos + 4, pos + 8 + d.length));
    pos += 12 + d.length;
  }
  return out;
}

export function ihdrOf(width, height, ct) {
  const b = new Uint8Array(13);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  b[8] = 8;
  b[9] = ct;
  return b;
}
