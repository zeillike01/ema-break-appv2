# SHORT-GATE Journal — Mech-1: does the SHORT trend-gate cost money?

**Run:** 2026-10-03 · `bun mech1-short-gate-lab.ts` · raw output in `data/lab/mech1-short-gate.json`
**Code:** `mech1-short-gate-lab.ts` (single-pass A/B, no repo-config edit — read-only on `data/lab/2sided-config.json`)
**Verdict: REJECT relaxing the gate. `shortTrendGate` stays `true`. No `DEFAULT_CONFIG` change, no engine change.**

## Hypothesis

The SHORT hard trend gate (SHORT requires 15m `emaFast < emaSlow`, strictly) vetoes
shorts that would have been profitable. Prior veto-counterfactual evidence claimed
+13.7R over 92 vetoed setups. If relaxing the gate (one-flag delta
`shortTrendGate: true -> false`) re-admits a profitable short cohort at a
day-paired |t| > 2.0 with sign consistency across time halves, promote it;
otherwise keep the gate.

## Method (same dataset, no peek, closed candles only)

- Sample: L1 snapshot archive 2026-09-05 -> 2026-09-25 (5,184 ticks, 32 pairs)
  joined to local 15m kline cache; entry at the closed bar's close; L1 read must
  be at-or-before closeTime and ≤20 min stale; outcomes simulated forward-only
  over ≤192 bars with the shipped r-lock exit (arm 1.5R / step 0.25 / cap 6R) —
  verbatim semantics from `run-2sided-score-lab.ts` (`backtest:2sided`).
- Single scoring pass with `shortTrendGate=false`; the ON arm (gate enforced) is
  derived post-hoc EXACTLY (the gate is a pure post-side veto:
  `side==="SHORT" && emaFast>=emaSlow -> null`; all downstream gates already
  applied in the pass). FRESH-setup dedup (`prevGated` continuation) tracked per
  arm. All other gates/weights/sessions/cap identical across arms.
- Validation of the harness: the ON arm reproduces the 2026-10-02 battery
  baseline EXACTLY — 7,672 setups / +1,542.9R / 0.201 R/t — on the same code
  path, so the contrast is apples-to-apples.

## Results

| arm | n | net R | R/trade | WR | maxDD | LONG n / R | SHORT n / R | train R/t | test R/t |
|---|---|---|---|---|---|---|---|---|---|
| ON (shipped, gate enforced) | 7,672 | +1,542.9 | **0.201** | 44.5% | 324.5 | 4,270 / +1,235.9 | 3,402 / +307.0 | 0.091 | 0.311 |
| OFF (gate relaxed) | 5,777 | +736.9 | **0.128** | 42.0% | 209.8 | 1,853 / +396.8 | 3,924 / +340.1 | 0.153 | 0.102 |

- Day-paired OFF-minus-ON per-day mean-R contrast: **t = -1.00 over 19 days**
  (wrong direction, far below the |t| > 2.0 promotion bar).
- Re-admitted set (OFF-only, proven to be 100% SHORT-with-bad-trend by
  construction): **584 setups, +13.4R @ 0.023 R/t, WR 38.7%** — noise at
  one-ninth the book rate, below any cost hurdle. The old "+13.7R over 92"
  counterfactual does not survive a full replay with FRESH dedup on this window.
- The OFF arm also *loses* 2,479 ON-only setups (+819.5R, mostly LONGs): a
  dedup-boundary artifact — relaxing the gate merges alternating SHORT/LONG bars
  into single gated runs, so the arms' FRESH boundaries differ. Reported, not
  hidden; the clean read is the re-admitted cohort itself, which fails.

## Decision

**REJECT.** The gate keeps 584 dilutive setups (0.023 R/t, 38.7% WR) out of the
book and the relaxed arm underperforms on every metric with a negative paired
day-t. `shortTrendGate=true` retained; `DEFAULT_CONFIG`, tests, and engines
untouched (rsi-guard + trend-gate 15/15 still pass). The prior +13.7R/92 claim is
superseded by this replay — veto counterfactuals without FRESH dedup overstate
re-admit value.

## Next

Mech-2 (cooldown/session re-admit) is next in the mission order. Note for that
work: engine-level gates (cooldown, session, 7-position cap) are NOT in this
replay harness — same for both arms here — so Mech-2 needs the decision-record /
missed-gate evidence (`MISSED_GATES` journal), not this script.
