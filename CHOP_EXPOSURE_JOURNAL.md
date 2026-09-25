# Chop Exposure Journal — was the 09-22 drawdown chop, and can it be avoided?

**Run:** 2026-09-25 · `bun run lab:livechop` (new: `src/lib/run-live-chop-lab.ts`) · asked mid-drawdown
**Question:** the live book lost **19.55R over four consecutive losing days** (09-22 → 09-25). "47
trades and caught in a choppy market, right? How do we avoid trading this market structure?"

## Short answer

**No — not by any chop definition this repo trades on, and every chop rule already built here would
have made this drawdown WORSE.** What the four days actually were: a **long-only book in a
breadth-neutral tape**. 47 of 47 trades were LONG.

## Method

Every one of the 115 closed live rows is joined to two readings taken at its entry bar, on closed
candles only:

- **ER(10)** — Kaufman Efficiency Ratio on 4H closes, computed with the *shipped* function imported
  from `chop-gate.ts` (so the lab cannot drift from the gate it is testing);
- **UBI** — Universe Breadth Index (share of the fresh universe with 15m EMA50 rising over 4h minus
  falling), the dd-reduction lab's own definition.

Coverage guard: 11 pairs in the kline cache are legacy members of an older universe (BTC, ETH, JTO,
ENA, FARTCOIN, FET, FLOKI, GRASS, NEAR, OP, PEPE) that stop in mid-September and are deliberately
never refreshed by `fetch-kline-cache.ts` (they are not in `LAYER1_PAIRS`). A first run that included
them produced a *constant* ER column and a UBI contaminated by eleven frozen votes — they are now
excluded: **31/42 pairs count.**

## 1. The tape by day — the losing days were not choppy

| day | trades | net R | median 4H ER | UBI mean | live R/t |
|---|---|---|---|---|---|
| 09-19 | 11 | +0.52 | 0.518 | +0.366 | +0.05 |
| 09-20 | 16 | **+5.28** | **0.188 (most chop-like day of the week)** | −0.204 | +0.33 |
| 09-21 | 41 | **+14.62** | 0.306 | **+0.605 (broad up)** | +0.36 |
| 09-22 | 18 | −2.90 | 0.469 | +0.247 | −0.16 |
| 09-23 | 12 | −7.12 | 0.277 | −0.097 | −0.59 |
| 09-24 | 16 | −8.51 | 0.264 | −0.102 | −0.53 |
| 09-25 | 1 | −1.02 | 0.253 | +0.452 | −1.02 |

The most chop-like day of the week (09-20, ER 0.188) was the book's **second best**. Median ER at
entry *inside* the drawdown was **0.420** (min 0.024, max 0.987 — the whole range). ER does not
separate these four days from the three winning ones.

## 2. Live rows by ER — the refutation reproduces live

| ER(10) at entry | n | net R | R/t | WR% |
|---|---|---|---|---|
| < 0.20 (pure weave) | 38 | **+4.16** | +0.11 | 39.5 |
| 0.20 – 0.25 | 5 | +1.90 | +0.38 | 40.0 |
| 0.25 – 0.30 | 5 | −6.14 | −1.23 | 0.0 |
| ≥ 0.30 (trending) | 67 | +0.96 | +0.01 | 37.3 |

The cohort a floor is built to remove — the pure weave — is **positive**, exactly as the 6-month A/B
found (`chop-gate.ts` header: ER < 0.20 band was the weakest bleed at +0.014 R/t while 0.25–0.30 was
the negative band at −0.039). On these rows: `ER<0.25` blocks **43 trades worth +6.05R** and turns a
+0.01 R/t book into **−0.07**; `ER<0.20` blocks +4.16R; `ER<0.30` is a wash (−0.09R). **The chop gate
would have deepened this drawdown.** It stays off.

## 3. Live rows by breadth — where the drawdown sat

| UBI at entry | n | net R | R/t |
|---|---|---|---|
| ≤ −0.5 (broad down) | 12 | +0.68 | +0.06 |
| −0.5 .. −0.2 | 7 | −5.94 | −0.85 |
| −0.2 .. +0.2 (chop) | 24 | +1.09 | +0.05 |
| +0.2 .. +0.5 | 13 | −5.39 | −0.41 |
| **≥ +0.5 (broad up)** | **59** | **+10.43** | **+0.18** |

The book's money is in broad-up tape (+10.43R of the +0.87R total) and the drawdown sits in the
middle and mildly-aligned bands. That is the **same shape the 19-day replay found** (longs into a
falling universe: 0.00 R/t over 2,307 entries; broad-up: +0.41). Caveat that matters: the middle
cells here are n=7 and n=13 — noise — and only the broad-up cell has a sample worth reading.

Side-alignment counterfactual on these rows: blocking LONGs when UBI < −0.2 removes 19 rows worth
−5.26R (kept book +6.13R, R/t 0.06); blocking LONGs when UBI < 0 removes 29 rows worth −12.54R (kept
book **+13.42R**, R/t 0.16). The effect moves by a factor of two on where the line is drawn — the
signature of a weak signal, and the reason the dd-reduction lab's veto arms failed their bar
(t 0.59–1.59 over 20k+ entries).

## 4. What the drawdown actually was

| | trades | net R | R/t | WR% |
|---|---|---|---|---|
| before 09-22 | 68 | **+20.42** | +0.30 | 45.6 |
| from 09-22 | 47 | **−19.55** | **−0.42** | **23.4** |

47 trades, all LONG, 23.4% win rate. The entries were wrong, not the exits — the exit sweep
(`EXIT_SWEEP_JOURNAL.md`) already showed the shipped exit is the best cell that clears significance,
so there is no exit adjustment that rescues a 23% hit rate.

## Verdict

1. **It was not ER-chop**, and no ER rule helps. Both chop mechanisms this project has built
   (`chop-gate.ts` on the 6-month grid, `displacement.ts` on the same grid) were already refuted, and
   the live rows reproduce the refutation rather than overturning it.
2. **What it was:** a long-only book in a breadth-neutral/mixed tape. The book has taken **zero
   shorts in its entire life** (115 rows), including all 47 drawdown rows — while its own replay says
   shorts in broad-down tape are the income side. In a neutral tape a long-only version of a
   two-sided strategy has nothing to do.
3. **The only lever with a real live effect is breadth alignment on longs** (+13.42R on this window),
   and it is a *forward-test candidate, not a fix*: the threshold swings the answer, the replay's veto
   arms failed their bar, and this counterfactual is in-sample over 115 rows — the exact trap that
   killed the 0.75R-arming-rung counterfactual one day earlier.
4. **Not adopted.** No gate, threshold, config row or engine path changed. The useful output is the
   diagnosis: stop looking for a chop filter, and note that the two-sided strategy is being run
   one-sided.

**Checks:** `tsc -b --noEmit` clean · `bun run lab:livechop` completes; the ER column is computed with
the shipped `efficiencyRatio`, and the coverage guard excludes the 11 stale legacy pairs.
