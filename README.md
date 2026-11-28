[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/png-squeeze-01-run-20261127/MightKamioka/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun reward](https://make.fun/badge/png-squeeze-01-run-20261127/MightKamioka/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# Lossless PNG squeeze (png-squeeze-01)

`node main.ts` reads each `/input/<id>/image.png` (a stored RGBA PNG) and writes a smaller PNG with identical pixels to
`/output/<id>/image.png`. Node built-ins only; no network; deterministic.

## What it does

1. **Decode** (`pngio.mjs`): inflate, undo any of the five PNG filters, get RGBA.
2. **Analyse + candidate forms** (`forms.mjs`): opaque? grey? at most 256 distinct RGBA values? one fully transparent
   key colour that no opaque pixel shares? From that it builds the forms that hold the image exactly:
   palette (type 3; transparent entries first so `tRNS` stays short; entries ordered by count, by luminance, or by first
   appearance), grey (0), grey+alpha (4), RGB (2), RGBA (6), and the `tRNS`-key variants of 0 and 2. As in the yardstick,
   a palette form of a non-grey image replaces its RGB/RGBA forms. Colour of fully transparent pixels is never touched.
3. **Filters** (`filters.mjs`): fixed 0-4; per-row minimum-sum, fewest-distinct-byte-pairs, lowest-entropy; and a
   greedy brute-force per-row choice (each row's filter picked by deflating it after the preceding 32 KiB) on the best form.
4. **Screen** (`encode.mjs`): every (form, filter) is sized with zlib level 6 (PLTE/tRNS bytes counted); the best two are
   re-sized with zlib level 9 (default and `Z_FILTERED`).
5. **Custom deflate** (`deflate.mjs`) on the winner: hash-chain match search (plus "row above" distances, i.e. multiples
   of the row length), a shortest-path (optimal) parse driven by a symbol cost model refined over several iterations,
   greedy block splitting, then re-parses where each block is parsed with its *own* cost model, dynamic Huffman blocks
   with package-merge length-limited codes, and a cheapest-of-four code-length header encoding.
6. **Verify**: the custom stream is inflated with `node:zlib` and byte-compared with the filtered data; on any error or
   mismatch it is discarded. The smaller of {custom, zlib} is written.

## Determinism and time

All effort limits are fixed by the input's shape (match-chain depth, number of parse rounds chosen by data size); the
program never reads the clock, so two runs write the same bytes. On the author's PC the 8-image practice set takes about
29 s wall; the effort presets (`PRESETS` in `encode.mjs`) are the knob if the grader's CPU is much slower.
Peak RSS about 270 MB.

## Honest notes

- The custom deflate beats zlib level 9 on every practice instance, by roughly 2-12 %; the largest gains are on
  photo-like and alpha screenshots.
- Anything the custom path cannot prove exact falls back to zlib's stream, which is still smaller than the baseline.
- No code is copied from the kit; decoder, filters, forms and deflate are written from the PNG and DEFLATE specs.

MIT licensed (see `LICENSE`).
