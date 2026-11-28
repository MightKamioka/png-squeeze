// Lossless PNG squeeze: for each screenshot, screen the colour forms (palette / grey / grey+alpha / RGB / RGBA / tRNS
// key) and per-row filter choices with zlib, then write the best with our own optimal-parsing deflate (verified by
// inflating it again; zlib's stream is kept if ours is not smaller or does not verify).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeInput } from './pngio.mjs';
import { encodeImage } from './encode.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodeInput(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { png } = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
