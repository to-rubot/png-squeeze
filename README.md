# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/to-rubot/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/to-rubot/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for screenshots. For every instance of a set it
reads the stored 1280x720 RGBA screenshot at `/input/<id>/image.png` and
writes the same image — every pixel's red, green, blue and alpha exact,
including the colour of fully transparent pixels — to
`/output/<id>/image.png` as the smallest PNG it can build.

How it squeezes:

- The image is analysed once: at most 256 colours, all grey, all opaque, or
  a single fully transparent key colour.
- Candidate forms follow from that analysis: palette (colour type 3, in
  count, luminance and scan orders), grey (0), grey+alpha (4), RGB (2),
  RGBA (6), and the tRNS-key forms when the image keys cleanly.
- For each form, the five PNG filters are combined per row by three
  heuristics (minimum signed sum, fewest distinct byte pairs, minimum
  order-0 entropy) alongside the five fixed-filter streams; narrow forms
  also get a brute-force candidate whose rows are chosen by deflating each
  trial against the raw written so far.
- Candidates are screened with zlib at level 6; the two lightest are
  re-deflated at level 9 under several strategies, and the smallest
  finished file wins. The output holds only IHDR, PLTE, tRNS, one IDAT and
  IEND, at bit depth 8, never interlaced.

On the kit's practice set this scores 705,304 (all 8 instances exact),
against the house baseline fixed-paeth 1.0.0's 420,399 on the same set.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

The program is `main.ts` at the repository root. It uses only the Node 22
standard library, installs nothing, needs no network, budgets its search
by work alone (it never reads the clock), and writes the same bytes on
every run: two executions on the practice set produce byte-identical
outputs in about 22 seconds for the whole set of eight, well inside the
60-second wall.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
