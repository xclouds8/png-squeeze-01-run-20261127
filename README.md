# png-squeeze-01 — Squeeze screenshots into the smallest PNG

A lossless PNG re-encoder: reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes the smallest lossless PNG it can to
`/output/<id>/image.png`.

## How it works

1. **Colour-form selection.** For each image it tries every form that holds
   the pixels exactly: palette (≤ 256 colours, count-ordered and
   luminance-ordered, transparent entries first with a short `tRNS`),
   grey, grey+alpha, RGB, RGBA, plus a `tRNS` key when every non-opaque
   pixel shares one transparent value. Fully-transparent pixels keep
   their exact RGB — nothing is ever altered.
2. **Filter search.** Each form is tried with fixed filters (None, Sub, Up,
   Paeth), per-row minimum-sum, per-row fewest-distinct-byte-pairs, and
   per-row brute force (each row's five filters weighed by zlib level 4
   over the 32 KiB written before it). Candidates are ranked by zlib
   level 6 size.
3. **Final encode.** The winner is written with the smallest of five zlib
   streams (level 6, level 9 with memLevel 8/9, level 9 filtered with
   memLevel 8/9). Because level-6 ranking can disagree with level 9, the
   winner's form is also challenged with every fixed filter at level 9
   (memLevel 8) and the smallest file wins.

## Results (practice set, kit scorer)

| instance | theme | bytes | scale | baseline | points |
|----------|-------|-------|-------|----------|--------|
| i001 | flat | 12,496 | 13,547 | 25,099 | 718.4 |
| i002 | rich | 51,852 | 55,063 | 59,994 | 705.5 |
| i003 | alpha | 106,587 | 107,892 | 107,297 | 674.4 |
| i004 | grey | 105,548 | 110,521 | 159,860 | 696.3 |
| i005 | flat | 16,495 | 18,669 | 30,157 | 742.3 |
| i006 | rich | 178,549 | 185,295 | 203,550 | 690.7 |
| i007 | alpha | 60,833 | 64,285 | 78,176 | 701.9 |
| i008 | grey | 24,840 | 26,807 | 44,018 | 714.2 |

**Total score: 705,452 / 1,000,000** (baseline fixed-paeth: 420,399;
scale = 666,667). All 8 instances answered, pixels exact, two runs
byte-identical. Runtime ~19 s for the set on one CPU (limit 60 s).

## Run

```
node main.ts            # reads /input, writes /output
```

Node 22, standard library only, no network, no clock reads, fully
deterministic. See `../png-squeeze-01-work/BUILD-REPORT.md` for the full
build report (techniques tried, measurements, limitations).
