# LTF 5M SHORT-MIRROR JOURNAL — the gate stays LONG-only

**Run:** 2026-10-06 · `bun run src/lib/run-ltf5m-short-lab.ts` · code `src/lib/run-ltf5m-short-lab.ts` (+2 tests) · raw output `data/lab/ltf5m-short-lab.json`
**Parent:** `src/lib/ltf5m.ts` (ships LONG-only by evidence boundary) · `run-ltf5m-92d-lab.ts` (LONG arm: t=3.63, halves 2.42/2.69)
**Bar (same as the LONG lab):** paired-day t ≥ 2.2 AND beating the 200-seed random-deletion p95, confirmed on both split-halves.

## 1. Pre-registered headline arm (declared before any number printed)

**Del 5m-against-short** — delete SHORTs whose last CLOSED 5m bar closed ABOVE its EMA20 (the exact mirror of the shipped LONG arm), on the identical 92-day window (2026-06-19 → 09-19), engine (rlock 1.5/0.25/6), and 5m cache.

## 2. Results

Sample: 25 pairs · **802 shorts · R/t 0.030 · WR 41.9%**.

| arm | del n (delR) | kept R/t | t | rand p95 | verdict |
|---|---|---|---|---|---|
| HEADLINE del 5m-against | 290 (**−50.6**) | 0.030→0.146 | **2.34** | +0.050 | clears full window + random… |
| del rising (slope>+0.1%) | 50 (−23.6) | →0.064 | 2.30 | +0.018 | subset of headline (same 290 deletions when OR'd) |
| del RSI>70 / ≤15, chased, vol≥4x | — | — | ≤0.34 | — | nothing |

Split-half on the headline (the leg that matters):

| half | n | R/t | del (delR) | t |
|---|---|---|---|---|
| H1 (Jun19–Aug03) | 441 | 0.096→0.131 | 167 (**+6.2**) | **0.24** |
| H2 (Aug03–Sep19) | 361 | −0.049→0.164 | 123 (−56.8) | **4.14** |

## 3. Verdict: NO WIRE (split-half failure)

The full-window number clears (t=2.34, beats random), but the halves sign-flip: H1 deletes **winners** (+6.2R) at t=0.24 while H2 deletes −56.8R at t=4.14. That is regime-dependence, not an edge — the same shape that killed the dead-channel 1H advisor (H1 wrong, H2 right). The bar requires both halves; H1 fails it outright.

**Gate stays LONG-only.** The `ltf5m-with/against` shadow tags already ride SHORT rows, so the forward record keeps pricing the mirror for free — if a regime arrives where H2-like tape dominates, the tags will show it before any lab re-run does.

## 4. Feature sweep (2026-10-06 — hunting a sweet short arm)

27 pre-registered arms (F1–F6 singles + against-conjunctions + contrarians), strict bar: full t≥2.2 AND H1≥2 AND H2≥2 AND beat random p95. Code `src/lib/run-ltf5m-short-sweep.ts`, raw output `data/lab/ltf5m-short-sweep.json`.

**0/22 clear (5 too thin at n<30).** Closest is F2 rising / against+rising (identical — every rising bar is an above bar): full t=2.30, beats random, H2 3.43, but **H1 1.24 < 2**. The triple (against+rising+RSI>65) manages t=1.83 with H1 0.76. Everything else is ≤1.31 or sign-flipped. The H1 leg kills every candidate: H1's short book (R/t 0.096) simply has no 5m-tell losers worth deleting, while H2's (−0.049) does.

**Question closed at this resolution.** No 5m state — alignment, slope, RSI, volume, drift, recency, or their conjunctions — separates short-side losers in both halves. The gate stays LONG-only; the forward tags remain the only live long-shot, and they cost nothing.

## 5. 3-minute replay (2026-10-06 — one octave down)

Same 27-arm grid on 3m bars built by exact aggregation of the 1m-30d cache (25 pairs, aligned 3-minute boundaries, closed bars only). Window set by the data: 2026-08-29 → 09-27 (29d), split at 09-12T12:00Z. Code `src/lib/run-ltf3m-short-sweep.ts`, raw output `data/lab/ltf3m-short-sweep.json`.

Sample: 23 pairs · **176 shorts** · R/t 0.025 (H1 −0.008 / H2 +0.072).

**0/9 clear (18 arms too thin at n<30 to even test).** Best of the testable: F1-against t=1.41 with halves **+2.46 / −0.23** (the sign-flip again, mirrored across the midpoint), F5-chased t=1.76 (H1 1.11 / H2 1.32 — directionally consistent but below the bar on a 52-trade deletion). Everything else ≤0.82 or negative.

**Nothing at 3m either — with a thin-sample caveat.** 176 shorts cannot power 27 arms; most conjunctions never reach n=30. The two readable signals point opposite ways (F1 flips by half, chased is weak-but-stable). The short-confluence question is closed at 5m and unreadable at 3m; it stays closed until the forward `ltf5m-*` tags — which cost nothing and cover both sides — say otherwise.
