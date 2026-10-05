# Residual Breakout Continuation — disk-only experiment

Research only. No production imports, config writes, Convex calls, exchange calls or automatic promotion.
The existing exposure estimator and live/paper 22/22 settings are untouched.

## Run

```bash
bun run lab:residual
bun run lab:residual --pairs=SOL --draws=5 --out=data/lab/residual-breakout-smoke.json
bun run test -- src/lib/__tests__/residual-breakout.test.ts
```

Default output: `data/lab/residual-breakout.json` (schemaVersion 1 JSON).
Optional flags: `--pairs=SOL,ETH`, `--start=2026-09-06T00:00:00Z`,
`--end=2026-09-24T00:00:00Z`, `--draws=500`, `--seed=7`, `--max-open=0`,
`--out=data/lab/name.json`. Dates are inclusive start/exclusive end, UTC midnight,
and must fall inside disk L1 coverage. Default uses all complete UTC days in that archive.
Unknown/invalid arguments fail. Fewer than 500 controls is smoke-only and cannot clear promotion.
The report path must be JSON under data/lab and cannot overwrite an input.

Required inputs: `data/lab/2sided-config.json`, contiguous `data/lab/2sided-l1/pNNN.json`,
`data/klines/BTC-15m.json`, and pair kline caches. Missing required inputs fail with a
message; nothing fetches a replacement. Optional HTF/5m/advisor data follows the
existing gates' fail-open rules, recorded in diagnostics. Refresh inputs separately;
the runner reads even a nonempty L1 tail without altering it.

## Frozen signal specification (declared before experiment)

- Beta OLS: covariance(alt returns, BTC returns) / variance(BTC returns), intercept
  implicit through centering. Exactly 96 preceding 15m returns, ending BEFORE the
  trigger return. Require valid positive prices, equal timestamps and contiguous
  one-bar endpoints. No clamping, neutral fallback or carrying the last fit.
- BTC return variance <= 1e-16, incomplete/invalid/gappy windows: **unavailable—no signal**.
- Each new return: `altReturn - betaAtThisBar * btcReturn`. No intercept subtraction.
- Path: arithmetic cumulative sum of those causal residuals. Each bar uses its own
  lagged fit; a later fit never revises earlier increments. Missing increments reset
  the segment; 20 complete previous path values must warm up again.
- LONG: current path strictly exceeds the preceding 20 path values, and >=2 of the
  last 3 residuals (including trigger) are strictly positive. SHORT mirrors minima
  and negative signs. Ties/zero signs do not qualify.
- Raw comparator: same arithmetic-return path, 20-bar and 2-of-3 rules, no BTC subtraction.
- Evaluate all qualifying bar-close triggers. Repeated qualification is allowed;
  pair lock and entry-time cooldown regulate re-entry. No cherry-picked threshold grid.

## Common safeguards and baseline

`computeLayer2Signal` using the disk-resolved paper snapshot and its **unchanged 22/22**
score supplies the shipped-entry comparator. New triggers bypass only score selection;
common blockers, funding, directional EMA gates, streak/stretch/RSI/ATR guards,
side/session switches, sell-flow, H4 quality gates, 5m, optional UBI, HTF EMA,
chop, reconstructed advisors and BTC regime/slope gates are shared across arms.
All gate reads use bars closed at/before the signal time. No recorded production
state is fabricated. Advisors are recomputed from causal windows, not archived cron
verdicts: this is a historical reconstruction, **not certified live parity**.

## Execution and portfolio

- Fill next contiguous bar OPEN, with adverse entry slippage from `COSTS`.
- Snapshot stop distance and riskPct; fixed starting-equity 1R units, no compounding.
  `riskPct` is the percent of starting equity corresponding to one R. Same sizing
  for every arm. No leveraged margin/forced liquidation model.
- Fixed exit: r-lock **1.5/0.25/6R**, horizon 192 bars. Stop then previously active
  lock before favorable target; new locks activate next bar. Gaps through stop/lock
  fill at the adverse open. Market exits pay slippage/taker fees; target pays maker
  fees. Funding uses the shared adverse per-full-8h cost model.
- Require full contiguous forward horizon for all candidate outcomes; report skipped
  candidates. Exits are timestamped at bar CLOSE, conservatively avoiding reuse of
  slots whose intrabar exit time cannot be resolved.
- Separate chronological portfolio replay per arm: one position per pair, one-hour
  cooldown measured from admitted entry, deterministic pair-name ordering at ties.
  Paper has no cap; default max-open=0. A requested cap applies equally to all arms.
- Admission uses only entry-time state; precomputed outcomes only release positions
  when their exit timestamp arrives. Rejected candidates do not consume slots.
- Mark all admitted open positions every 15m close, including entry fee and accrued
  adverse funding. Report bar-close MTM max drawdown in R, not just exit-ordered DD.
  Intrabar portfolio lows and liquidation are not inferable from this replay.

## Comparisons and promotion

1. Current shipped score entry reconstructed from local L1/config.
2. Raw-price breakout with identical persistence and common safeguards.
3. **Same admitted trade count within each UTC entry day / side**, selected from all
   common-safeguard eligible candidates, with deterministic seed and 500 draws.
   Random selection uses remaining stratum quotas; every draw is causally replayed
   through pair/cooldown/cap constraints. Only EXACT quota matches are accepted;
   maximum 10 attempts per requested draw. Shortfalls are reported and block passing.
   These are offline volume-matched placebos, not deployable trading signals or a
   claim of uniform sampling over all feasible portfolios.

Split complete days chronologically: first two thirds IS, final third historical OOS.
Purge entries in the final 48h of each partition so no outcome crosses the split or
sample end. No parameter fitting on OOS. Report LONG and SHORT separately.

Each IS and OOS comparison against BOTH shipped and raw must have:
- >=30 admitted trades in each arm;
- >=10 shared day blocks;
- positive day-paired per-trade t >=2.5;
- higher net R/trade, positive zero-padded net-R/day difference;
- one-sided matched-random placebo p <=0.05, `(1 + controls >= observed)/(draws + 1)`;
- all 500 exact-matched controls complete.

Day-mean comparisons use shared active days; zero-padded net/day uses every calendar
day. Undefined variance gives null t and cannot pass. The verdict is computed, never
hand-selected. Even a passing screen prints
`HISTORICAL_SCREEN_PASS_REQUIRES_FRESH_FORWARD_CONFIRMATION`: previously examined
history is development evidence, not fresh prospective OOS. No automatic promotion.

## Report contract

Schema version, generated timestamp, frozen specification/costs/resolved configuration,
SHA256 fingerprints of every existing input read, window/split/purge/pairs, coverage
and unavailable-fit diagnostics, candidate counts, admitted trade ledgers (without
repeated source bars), bar-close equity curves, net R / R-per-trade / WR / MTM DD /
peak concurrency and admission block counts, matched-control summaries, IS/OOS
paired statistics and placebo p-values, side breakdowns, verdict and limitations.

## Verification record

**Verified 2026-10-05 on the final files** (workspace capacity restored by terminating
17 orphaned Vite dev servers left by a stale environment root; the current project's
preview was restarted afterwards and reported ready, port 5174).

- `bun run test -- src/lib/__tests__/residual-breakout.test.ts` → **12 passed (12)**.
  Covers strict fits, no fallback, missing-bar handling, prefix causality, both trigger
  directions, next-open costs, adverse-first exits, delayed lock activation, gap fills,
  admission/refill/cooldown, exact reproducible controls, padded-day statistics and
  read-only L1 tails.
- `bun tsc -b --noEmit` → **exit 0, no diagnostics**. This was the first compiler pass
  over these files; it found 6 real errors, all fixed before the run above: five
  `Array.prototype.at` calls (ES2020 lib does not carry it) in
  `run-residual-breakout-lab.ts` and the focused test, and one wrong config read — the
  BTC-regime knobs are not members of the typed `StrategyConfig`, they ride the raw
  config row (`strategyEngine.ts` reads them as `(cfg as any).…`). The guard now reads
  `stored.btcRegimeEnabled !== false` (engine default ON) and treats a missing/zero
  `btcRegimeLongSlopeMin` as OFF; the previous form could have blocked LONGs in a
  downward-sloping regime while the engine would not.
- `bun run lab:residual --draws=500` → **completed**, wrote `data/lab/residual-breakout.json`
  (857 KB): window 2026-09-06 → 2026-09-25, split 2026-09-18, 48h purge, 32 pairs,
  5,184 disk ticks, 110 input SHA256 fingerprints, 3,018 shipped / 107 residual /
  399 raw candidates, pool 3,737, **500/500 exact-matched controls** (2,968 attempts).

**Verdict: `NOT_PROMOTED`.** IS (64 residual trades) and OOS (0 residual trades) both
fail the bar against shipped and against raw: IS per-trade t 0.465 (7 shared days) vs
shipped and 0.734 vs raw, both placebo p 0.487; OOS has no residual entries at all, so
no paired block exists and promotion cannot pass. The residual arm's whole window is
64 trades / −4.43R (−0.069 R/trade) against shipped 510 / +67.96R (0.133 R/trade) and
raw 183 / +30.84R (0.169 R/trade). Nothing in the shipped book changed; the 22/22
weights were read only and asserted, never written.

**Standing limitations of this run** (also printed in the report): no `*-5m` kline files
exist on disk, so the 5m LTF gate received an empty series and failed open for every
pair (reported in `diagnostics.missingFiles`); 10,013 of 33,873 scored bars were skipped
on stale L1 reads and 25,770 bar index pairs had no valid strict 96-bar beta fit
(`unaligned-or-invalid`), which is the intended no-fallback behaviour, not a defect;
`p009.json` is a pre-existing user change and was hashed, not modified. The screen is
historical evidence only — a pass would still require fresh forward confirmation, and
this run did not pass. The earlier SOL smoke report remains a pre-final-edit artifact
and is not promotion evidence.
