# H4 GATE 3-MONTH BACKTEST — 2026-09-23

**Question.** "Then back test it for at least 3 months" — do the four paper
quality gates hold beyond the 17-day L1 window they were measured on?

**Answer.** The two *loser-deleting* gates survive and compose. The two
*4h-candle-size* gates reverse: over 3 months they delete profitable entries.
Paper config updated accordingly (size gates OFF, climax + RSI-heat stay ON).

## Run

```
bun run lab:gate3m        # src/lib/run-h4gate-3month-lab.ts
```

- Engine: `backtest.ts` (the audited kline engine of the 6-month R-lock lab):
  EMA50-break + HL/LH entries, 4H EMA75 filter, confirmLag ON (no look-ahead),
  shipped R-lock exit 1.5R/0.25/6, COSTS charged. `r = leveraged pnl% / 75`.
- Gates: the SAME `h4GateBlocks` code the paper engine runs, with the SAME
  estimators (`h4ShadowFromKlines`, `rsi7FromCloses`, `extAtrApprox`).
- Window: 2026-06-19 → 2026-09-19 (92 days), 25/25 era pairs, 225,493 15m bars.
- Baseline (pre-gate) entries: **1,618**.
- Caveat: the full scored book needs L1 order-book/flow snapshots, which do not
  exist historically; the kline engine holds the strategy skeleton + exit
  constant and tests the GATES as the only variable. `extAtr` here is computed
  against EMA(21) on engine entries, not against the scored book's slower EMA —
  direction identical, population not identical to the 17-day L1 replay.

## Headline (identical entries engine, gates the only variable)

| arm | n | WR | net R | R/t | PF | maxDD |
|---|---|---|---|---|---|---|
| BASELINE (gates off) | 1,618 | 41.1% | +49.1 | +0.030 | 1.046 | 94.1R |
| climax only | 1,579 | 41.2% | +54.3 | +0.034 | 1.053 | 93.5R |
| big-pb only | 1,455 | 41.1% | **+37.1** | +0.025 | 1.039 | 80.5R |
| dead-pb only | 1,593 | 41.0% | +46.2 | +0.029 | 1.044 | 93.0R |
| rsi-heat only | 1,606 | 41.3% | +57.0 | +0.035 | 1.054 | 92.7R |
| **climax+rsi (losers-only)** | 1,568 | 41.4% | **+61.1** | **+0.039** | **1.060** | 92.0R |
| ALL ON (as wired yesterday) | 1,384 | 41.3% | +46.9 | +0.034 | 1.052 | 79.1R |

## Per-gate deleted population (the money table)

| gate | n deleted | WR | net R | R/t | PF |
|---|---|---|---|---|---|
| h4-vol-climax | 39 | 35.9% | **−5.2** | −0.135 | 0.81 |
| h4-big-before-pb | 163 | 41.1% | **+12.0** | +0.074 | 1.11 |
| h4-dead-before-pb | 25 | 48.0% | +2.9 | +0.117 | 1.20 |
| rsi-heat-80 | 12 | 16.7% | **−7.9** | −0.655 | 0.29 |

- **Climax and RSI-heat keep deleting losers on 3 months** (−0.135 and −0.655
  R/t). RSI-heat is rare on engine entries (12) but brutal when it fires.
- **The two size gates delete +0.074 and +0.117 R/t cohorts** — the 17-day
  window's poisoned buckets (0.07 / 0.12 R/t) were a regime artifact, not a
  stable property. Honest reversal, recorded as such.

## Statistical bar

- Paired-day, ALL ON − baseline: +0.016 R/t, **t = 0.90** (92 days) → no.
- Paired-day, climax+rsi − baseline: +0.011 R/t, **t = 1.74** (92 days) →
  still below 2, but the best gate-arm of the session on this engine.
- Random control (delete 234 at random, 500 draws): climax+rsi's +12.0R delta
  beats 61% of random deletions on netR (not significant); the ALL-ON DD cut
  (94.1 → 79.1R) is achieved by 98.2% of random same-n deletions → **the DD
  improvement is "fewer trades", not gate skill.**
- Verdict class: **directionally real, not yet significant.** Same honest
  posture as every gate this session.

## Decisions taken (config, not code)

- `updateConfig(paper)` → `h4PullbackBigBlock: false`, `h4PullbackDeadBlock: false`.
  Climax gate and `rsiHeatMax 80` stay ON via their lab defaults. Verified by
  reading back the paper config row.
- The gates remain individually toggleable; the code is unchanged — this is a
  config flip, exactly why the knobs exist.
- Live: untouched (still disarmed; still reads none of these knobs).

## Forward-test note

The shadow tags keep recording on both books, including for the now-disabled
size gates — the paper book will re-measure the big/dead pullback buckets on
fresh data at every journal check. If the forward record re-poisons, the toggles
go back on with one config write.

## Artifacts

- `src/lib/run-h4gate-3month-lab.ts` (`bun run lab:gate3m`)
- `data/lab/h4gate-3month-lab.json`
- `tsc -b --noEmit` clean.
