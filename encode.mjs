// The encoder: screen (colour form x filter choice) with zlib, then spend the custom deflate on the best.
// Every effort limit is fixed by the input's shape (work, never wall time), so two runs write the same bytes.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { formsOf, chunkBytes } from './forms.mjs';
import { filterImage, filterBrute, HEURISTICS } from './filters.mjs';
import { deflateCustom } from './deflate.mjs';
import { pngOf, ihdrOf } from './pngio.mjs';

const CHOICES = [0, 1, 2, 3, 4, ...HEURISTICS];
// Palette indices are not intensities: only the unfiltered and the pair-count choices ever win there.
const PALETTE_CHOICES = [0, 'pairs'];

/** Custom-deflate effort presets, picked by the raw data size. */
export const PRESETS = {
  small: { maxChain: 512, nice: 128, iterations: 5, rounds: 8, tieChain: 8, chunk: 512 },
  medium: { maxChain: 256, nice: 96, iterations: 5, rounds: 8, tieChain: 8, chunk: 1024, prune: 96 },
  large: { maxChain: 128, nice: 96, iterations: 5, rounds: 10, tieChain: 8, chunk: 1024, prune: 64 },
};

function fullPreset(rawLen) {
  return rawLen <= 1_100_000 ? PRESETS.small : rawLen <= 3_000_000 ? PRESETS.medium : PRESETS.large;
}

function pngOfForm(width, height, f, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, f.colourType)]];
  if (f.plte !== null) chunks.push(['PLTE', f.plte]);
  if (f.trns !== null) chunks.push(['tRNS', f.trns]);
  chunks.push(['IDAT', idat], ['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The custom deflate's stream, or null if it throws or does not inflate back to `raw` exactly. */
function safeCustom(raw, preset) {
  try {
    const out = deflateCustom(raw, preset);
    const back = inflateSync(out);
    if (back.length !== raw.length || Buffer.compare(back, raw) !== 0) return null;
    return out;
  } catch {
    return null;
  }
}

/** zlib's size of one trial row after `ctx` (the brute-force filter choice). */
const rowDeflate = (row, ctx, level) =>
  deflateSync(row, ctx.length ? { level, memLevel: 9, dictionary: ctx } : { level, memLevel: 9 }).length;

/**
 * Encode an RGBA image. `log` (optional) receives {stage, ...} records for the tests.
 * Returns {png, form, choice}.
 */
export function encodeImage(rgba, width, height, log = null) {
  const { forms } = formsOf(rgba);
  const note = (o) => log && log(o);
  const rawOf = (c) => c.raw ?? filterImage(c.f.samples, width, height, c.f.bpp, c.choice);
  const label = (c) => `${c.f.name}/${c.choice}`;

  // Stage A: every (form, filter) by zlib level 6, then a brute-force row choice on the best form.
  const cands = [];
  for (const f of forms) {
    const extra = chunkBytes(f);
    for (const choice of f.colourType === 3 ? PALETTE_CHOICES : CHOICES) {
      const raw = filterImage(f.samples, width, height, f.bpp, choice);
      cands.push({ f, choice, a: deflateSync(raw, { level: 6 }).length + extra, extra });
    }
  }
  cands.sort((x, y) => x.a - y.a);
  {
    const { f, extra } = cands[0];
    const raw = filterBrute(f.samples, width, height, f.bpp, 4, rowDeflate);
    cands.push({ f, choice: 'brute', raw, a: deflateSync(raw, { level: 6 }).length + extra, extra });
    cands.sort((x, y) => x.a - y.a);
  }
  note({ stage: 'A', n: cands.length, best: cands.slice(0, 4).map((c) => `${label(c)}:${c.a}`) });

  // Stage B: the top two by zlib level 9, default and filtered strategies.
  const top = cands.slice(0, 2);
  for (const c of top) {
    const raw = rawOf(c);
    let bestZ = null;
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(raw, { level: 9, strategy });
      if (bestZ === null || z.length < bestZ.length) bestZ = z;
    }
    c.b = bestZ.length + c.extra;
    c.zstream = bestZ;
  }
  top.sort((x, y) => x.b - y.b);
  note({ stage: 'B', top: top.map((c) => `${label(c)}:${c.b}`) });

  // Stage C: the full-effort custom deflate on the zlib-9 winner; its stream replaces zlib's only if it verifies and is smaller.
  const win = top[0];
  const raw = rawOf(win);
  const custom = safeCustom(raw, { ...fullPreset(raw.length), rowStep: width * win.f.bpp + 1 });
  note({ stage: 'C', cand: label(win), zlib9: win.b, custom: custom ? custom.length + win.extra : null });
  const useCustom = custom !== null && custom.length < win.zstream.length;
  const winner = win;
  const stream = useCustom ? custom : win.zstream;
  note({ stage: 'final', form: winner.f.name, choice: winner.choice, bytes: stream.length + winner.extra, zlibBest: win.b, custom: useCustom });
  return { png: pngOfForm(width, height, winner.f, stream), form: winner.f.name, choice: winner.choice };
}
