# Displacement Test — research journal

Entry-strategy research for the EMA 50 Break + Market Structure Shift core
(15m entries, 4H EMA 75 filter). Appended to, never rewritten.

---

## 2026-09-22 — "The Higher Low is a wiggle detector" → displacement test

**The complaint.** The operator was watching INJ's 4H weave around its filter
EMA: price crosses EMA 75 repeatedly, the 4H gate flips which side is allowed,
and 15m setups inside the range get stopped out.

**The diagnosis.** The entry core calls any pivot low that prints above the
previous pivot low a "Higher Low". In a range that is a relative-pivot wiggle
detector — the pivot is two ticks higher, the 4H gate happens to be flipped the
right way, and the trade is born into a tape going nowhere. The strategy's own
name claims a Market Structure Shift; a relative pivot is not one.

**The proposed fix (one condition, at the point the HL/LH is confirmed).**

> The leg off the Higher Low must close **above the most recent swing high**
> (SHORT: close below the most recent swing low), and that leg must span
> **≥ k × ATR(14)** on the closed 15m bars.

Nothing else changes: the break-and-close through the 15m EMA 50, the HL/LH
requirement, the "no retest of the EMA needed" rule and the 4H EMA 75 filter all
stay exactly as specified. `k` is the single knob.

**Why this shape.** A range does not produce an ATR-sized break through the pivot
on the other side of the structure, so the chop signal never becomes an entry at
all — no gate, no threshold on the tape, nothing to overfit downstream.

## VERIFICATION — displacement entry core
- **date / harness / window / universe:** 2026-09-22 · `bun run backtest:displacement`
  (`src/lib/run-displacement-lab.ts`) · 2026-03-20 → 2026-09-19 · `SEP11_25_SNAPSHOT`
  (25 pairs, 437,557 × 15m bars) · shipped layer-2 brackets (SL 1.5%, 50x, 1% risk),
  R-LOCK 1.5 → 6R exit, real MEXC fees + slippage + funding.
- **parity anchors:** momentum core **3,212 trades / +0.026 R/t** (documented
  3,212 / +0.026); fixed-2R **3,071 / −0.065** (documented 3,071 / −0.065). Both
  match to the digit — the grid below is interpretable.
- **promotion bar:** **NOT met** in either reading.
  - `break` timing, k = 1.00 (pre-registered PRIMARY): 2,025t, −0.047 R/t,
    **Δ −0.073 R/t, paired-day t = −1.45** (184 days), 44% of days better.
  - `confirm` timing, k = 1.00: 1,447t, −0.071 R/t, **Δ −0.097, t = −1.27**.
  - Every k from 0 to 1.50 is negative; IS −0.042 / OOS −0.104 on the primary.
- **autopsy:** the diagnosis was RIGHT and the fix is still wrong — the failure
  is entry price, not selection.
  | | trades | anchor R/t | arm R/t | timing cost |
  |---|---|---|---|---|
  | break · setups both cores keep | 1,556 | +0.305 | −0.011 | **−0.316** |
  | break · setups the rule drops | 1,656 | −0.237 | — | (selection gain) |
  | confirm · setups both cores keep | 937 | −0.056 | −0.056 | **0.000** |
  | confirm · setups the rule drops | 2,275 | +0.060 | — | (selection LOSS) |

  The anchor's own trades bucketed by the displacement their setup had:
  never displaced **622t / 6.1% WR / −591.7R / −0.951 R/t** (19.4% of the book);
  0.5–1.0 ATR 27t / −0.118; 1.0–2.0 ATR 213t / −0.210; **≥ 2.0 ATR 2,350t /
  +0.307**. The metric is aligned with where the R lives.

  Waiting for the break enters *after* price has already cleared the prior pivot
  — systematically later and higher than the shipped core, costing 0.316 R/trade
  on the very setups both cores keep. Removing that cost (evaluate the
  displacement inside the HL's own confirmation window, which lands on the same
  entry bar — timing cost measured at exactly 0.000) reveals that the *fast*
  immediate break through structure is itself a worse entry than a slower
  structure build: it drops setups averaging +0.060 R/t and keeps −0.056.
  The amplitude knob is also nearly inert in that mode (k = 0 → 1.25 moves 60
  trades), so there is no second dial to tune — and no overfit story to tell.
- **what changed in code:**
  - `src/lib/displacement.ts` — **shipped, UNARMED**. Pure Wilder ATR(14), the
    causal scanner (`scanDisplacementSignals`, two entry timings), the live
    readout (`readDisplacementState`). Nothing in the engine imports it; no cron
    calls it. Documented with the outcome in its header, chop-gate style.
  - `src/lib/backtest.ts` — new opt-in `signalCore: "displacement"` + `kAtr` +
    `displacementEntry` knobs. Defaults unchanged → the shipped path is
    byte-identical (the anchor proves it).
  - `src/lib/strategy.ts` — exported `buildHtfFilterRows` / `htfDecision` so the
    new core reads the *same* 4H gate table. No behaviour change.
  - `src/lib/run-displacement-lab.ts` + `backtest:displacement` — the lab.
  - `src/convex/displacementScan.ts` + `DisplacementBoard` (Dashboard → Structure)
    — a read-only live board of the state the rule describes. No orders, no
    writes.
  - `src/lib/displacement.test.ts` — 14 tests, including a mirror-symmetry check
    (EMA is affine and true range is reflection-invariant, so the flipped series
    must produce the identical amplitude/ATR profile) and a causality test that
    every signal sits at least `pivotLookback` bars after its pivot.
- **shipped state:** **refuted / logged-only.** Not armed in paper or live.
- **checks:** `bun convex dev --once` clean · `bun tsc -b --noEmit` clean ·
  `bun run test` 524 passing (35 files).

**What this leaves open.** The never-displaced cohort is a real −0.95 R/trade
bleed over ~19% of the book, and no *causal, price-only structure* rule tested
here separates it from the rest. A next candidate has to be ex-ante at the HL
bar itself — i.e. something decidable the moment the HL is confirmed, without
waiting on a break that has not happened yet.
