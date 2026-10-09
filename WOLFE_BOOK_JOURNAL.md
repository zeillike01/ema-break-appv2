# Wolfe Book Journal — forward-testing the 4Y run's strongest strategy

**Book tag:** `wolfe` · **Account:** $150 paper · **Tick:** hourly at :13 (`wolfe-tick` cron)
**Code:** `src/convex/wolfeTick.ts` (scan) · `src/convex/paperTrading.ts`
(`ensureWolfeAccount`, `getWolfeAccount`, `closeWolfeSignalExits`) ·
`src/components/WolfeBookPanel.tsx` · **Panel:** Paper Workspace → Wolfe Waves tab.

## What it trades and why

The luxphase2 `wolfe-waves` StratDef — the exact object the 4Y backtest
measured (S3, +177.5% avg/coin, Sharpe 1.55, Robust, positive 12/13 coins
and 4/4 regimes) — run forward on live 1H MEXC bars. Reusing the definition
instead of re-implementing it means the forward record tests the evidenced
thing; the two cannot drift.

## Mechanics (deviations from the backtest are fenced here, not in the spec)

- **Universe (from 2026-10-08):** 39 coins = Layer-1 ex-BTC (29, derived
  from `LAYER1_PAIRS` — adds/removes flow through automatically) plus 10
  Wolfe-only extras: BNB, QNT, JUP, UNI, HBAR, AAVE, XLM, LTC, CRV, ALGO
  (`src/lib/wolfe-universe.ts`). Selection: active MEXC USDT perps, listed
  ≥90 days, 24h turnover ≥$10m, normal 1H ATR%. The extras are NOT in
  Layer 1 and are NOT backtested — judged on the forward record alone.
  Before: frozen 13 backtested coins incl. BTC. Ledger reset to empty +
  $150 on the same date.
- **Scan log:** every hourly tick writes a `wolfeRuns` row (universe size,
  scanned, entries, signal exits, skip/error counts + messages). The panel
  shows the latest run, so "no setup" and "coin skipped/failed" are
  distinguishable.
- **Bracket:** 1xATR(14) stop, 2R fixed target, 1% risk/trade, 2x-equity
  notional cap, leverage 1 — the backtest's own numbers.
- **Entries:** signal-bar close, not next-bar-open (the tick runs :13 past
  the hour; fills are a documented ~13-minute proxy).
- **Exits:** stops/targets on the shared 5-minute exit tick (book-agnostic;
  no per-book logic added, so it cannot drift). SMA20 signal exits — 35% of
  backtest exits — are evaluated hourly by the tick itself at the closed
  bar and booked via `closeWolfeSignalExits` (gross-R convention, backtest
  cost model: 0.05% fee + 0.05% slippage per side).
- **No r-lock trail** (rows carry no trail fields, so the lock pass skips
  them — the backtest's fixed 2R bracket is preserved, not "upgraded").
- **Idempotency:** insertTrade's (book, coin, signalTime) dedupe +
  one-position-per-(book, coin) lock make re-runs and overlaps safe.
- **No cooldown tracker** (layer2-only); Wolfe fires ~0.35 signals/coin/day.

## How to read the forward record (in 1–2 weeks)

Open the Wolfe Waves tab. Compare against the backtest baseline, not against
zero: WR ~44%, PF ~1.2–1.4, R/trade ≈ +0.1–0.2R, expectancy positive across regimes.
With ~10 signals/day stack-wide on the 30-coin universe, two weeks ≈ 140
trades — enough to check the shape (win rate, exit mix) but thin for PF. Red flags that
abort the live decision: WR < 35%, signal exits > 60% of closes (would mean
the SMA20 leg dominates live in a way it didn't in-sample), or any
two consecutive stop-outs on the same coin (pattern-break regime).

## Live-book gate (decision, not a date)

Go live only if: (1) ≥ 40 closed trades, (2) PF > 1.0 with WR ≥ 38%,
(3) no bookkeeping divergence (ledger R vs replayed bars — rerun the shadow
runner against the wolfe tag before deciding). Live implementation then
mirrors A+→live precedent: same bracket, exchange orders, r-lock OFF
(the evidence has no trail in it).
