// Image analysis and the candidate colour forms an image can be written in (all exact, all four channels preserved).

/** Pixels as 32-bit words (copy if misaligned). */
function words(rgba) {
  const a = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(a.buffer, a.byteOffset, a.length >>> 2);
}

/** opaque / grey flags and, when at most 256 distinct RGBA values, the colour list (with counts and first positions). */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u = words(rgba);
  let opaque = true;
  let grey = true;
  const info = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u[i];
      const e = info.get(c);
      if (e === undefined) {
        if (info.size === 256) many = true;
        else info.set(c, { count: 1, first: i });
      } else e.count++;
    }
  }
  const colours = many
    ? null
    : [...info].map(([word, e]) => {
        const b = new Uint8Array(Uint32Array.of(word).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word, count: e.count, first: e.first };
      });
  return { opaque, grey, colours };
}

/** The single fully-transparent value that may serve as a tRNS key (grey or RGB), or null. */
export function transparentKey(rgba, grey) {
  let key = -1;
  const val = (d) => (grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]);
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = val(d);
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) if (rgba[d + 3] === 255 && val(d) === key) return null;
  return key;
}

/** Samples for colour type 0, 2, 4 or 6. */
export function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ct === 4) out[s + 1] = rgba[d + 3];
    else if (ct !== 0) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let nt = 0;
  entries.forEach((c, i) => {
    plte.set(c.rgba.slice(0, 3), i * 3);
    if (c.rgba[3] !== 255) nt = i + 1;
  });
  const trns = nt === 0 ? null : Uint8Array.from(entries.slice(0, nt), (c) => c.rgba[3]);
  const u = words(rgba);
  const indices = new Uint8Array(u.length);
  for (let i = 0; i < u.length; i++) indices[i] = index.get(u[i]);
  return { plte, trns, indices };
}

/** Candidate forms for an image: {name, colourType, bpp, samples, plte, trns}. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ name: 'pal-' + order, colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return { forms, opaque, grey };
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
  forms.push({ name: 'ct' + ct, colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return { forms, opaque, grey };
}

/** Bytes the PLTE and tRNS chunks add to the file. */
export const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
