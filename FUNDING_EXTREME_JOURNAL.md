# FUNDING-EXTREME LAB — 2026-09-23

**Question.** "OI Delta and funding Extreme. Backtest funding Extreme."

**Answer.** The crowded-side veto hypothesis is **backwards on this book** —
the crowded side was the *profitable* side. NULL, no gate adopted. OI delta has
no testable history (recorded per-trade since 09-09, ~98 live rows; the L1
archive does not export it) — parked as a forward-shadow candidate only.

## Run

```
bun run lab:funding        # src/lib/run-funding-extreme-lab.ts
```

- Harness: shared `buildBaseBars` (L1 archive 2026-09-05 → 09-22, 32 pairs,
  29,142 bars, 20,124 base entries) + shipped rlock exit — identical base to
  the exhaustion / volume-size labs.
- Funding read: the pre-coalesced L1 gauge (16,845/20,124 entries carried a
  valid read; the harness now exports `fundingRate` un-coalesced so a legal
  0.0000 is distinguishable from a missing read).
- Side-aligned funding: longs read f, shorts read −f (positive = YOUR side is
  the crowded one, paying to stay in).

## Distribution + outcome by band

| side-aligned funding | n | R/t | WR | PF |
|---|---|---|---|---|
| ≤ −0.0002 (shorts crowded) | 514 | +0.11 | 40.5% | 1.19 |
| −0.0002 .. 0 | 6,884 | **+0.24** | 45.8% | 1.45 |
| 0 / no read | 570 | +0.15 | 47.9% | 1.30 |
| +0.0001 and below .. +0.0001 | 6,571 | +0.21 | 44.7% | 1.39 |
| **+0.0001 .. +0.0002** | 1,885 | **+0.55** | **57.6%** | **2.31** |
| +0.0002 .. +0.0003 | 357 | −0.07 | 34.5% | 0.90 |
| ≥ +0.0003 | 64 | +0.16 | 39.1% | 1.26 |

The +0.0001..+0.0002 band — mildly crowded, NOT extreme — is the **best band on
the book**: +0.55 R/t at 57.6% WR, more than double the book average. MEXC's
funding rarely leaves this region (p90 ≈ +0.0002), so this band marks exactly
the periods where the crowd leans one way but nobody is paying an extreme
price yet — trend-continuation conditions.

## Veto arms (the hypothesis, tested honestly)

| arm | deleted n | deleted R/t | kept R/t | paired-t | verdict |
|---|---|---|---|---|---|
| veto f ≥ +0.0001 | 2,306 | **+0.44** | +0.22 | 0.53 | fail — deletes winners |
| veto f ≥ +0.0002 | 421 | −0.03 | +0.26 | 1.46 | fail (t < 2.5) |
| veto f ≥ +0.0003 | 64 | +0.16 | +0.25 | 1.31 | fail |
| veto f ≤ −0.0002 (shorts) | 521 | +0.13 | — | 2.28 | fail (thin bucket, t<2.5) |

- The p75 veto (≥ +0.0001) deletes a +0.44 R/t cohort — catastrophic misread.
- The only mildly-positive arm (≥ +0.0002) still fails the bar (t 1.46) and
  its kept book UNDERPERFORMS the random-deletion control (0% of random
  deletions did worse — the gate adds nothing over blind deletion).

## Why the hypothesis failed here (reading, clearly labeled as such)

This is a 15m trend-following book with a 4H filter. Funding mildly above
baseline correlates with the very conditions the strategy selects: an extended,
one-directional move with the crowd leaning in. On MEXC perps in this window,
"crowded" was not "topped" — it was "trending". The classic funding-extreme
signal belongs to reversal books or to regimes where funding is orders of
magnitude larger (100%+ APR spikes on small caps). MEXC's 0.01%-per-8h baseline
compresses the whole distribution; the true "extreme" tail (> +0.0003) is
64 entries in 17 days and is NOT where the losses live.

## OI delta — not backtestable today

`openInterestDelta` is recorded on live/paper trade rows (since 09-09) — ~98
live rows, not exported in the L1 archive, no historical series. Any OI
backtest today would be n≈98 and self-selected. **Parked as a forward-shadow
candidate**: shadow-tag OI-delta at entry (record, never block), price it at
journal time in 3–4 weeks, same promotion bar. Same treatment recommended for
the funding reading under a longer window if MEXC ever leaves its compressed
baseline (the ≥+0.0003 tail is the only band where the classic story might
live — 64 entries is nothing).

## Config impact

None. No gate, weight, or toggle changed — both books keep running exactly as
they are. The `fundingRate` field addition to the lab harness is lab-only
 infrastructure (BaseBar), not a book change.

## Artifacts

- `src/lib/run-funding-extreme-lab.ts` (`bun run lab:funding`)
- `data/lab/funding-extreme-lab.json`
- `lab-replay.ts`: `BaseBar.fundingRate` export (pre-coalesced).
- `tsc -b --noEmit` clean.
