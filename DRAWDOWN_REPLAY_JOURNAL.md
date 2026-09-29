# Drawdown Replay Journal — backtesting the current implemented strategy over the drawdown window

**Run:** 2026-09-29 · `bun run src/lib/run-drawdown-replay.ts` · window **2026-09-28 00:00 UTC → run time (~18h)**
**Question:** the live book bled drawdowns starting ~2026-09-28 — is the *currently implemented* strategy the cause?

---

## Context

The local Convex backend is not persistent in this workspace, so live trade rows since
09-28 could not be queried (`bun convex data liveTrades` → "Local backend isn't running";
`bun convex dev --once` shuts the backend down when the command exits). The window was
therefore reconstructed from MEXC bars: the harness re-runs the shipped `runBacktest`
engine over the same universe with the **current live config**, so the drawdown can be
attributed to the strategy itself rather than to data loss.

The 15m disk caches only reached 09-16 (4h reached 09-28); the harness fetched the
missing tail from MEXC on first run (public read-only klines, normal cache behavior).

## Config mirrored from live (src/convex/strategyEngine.ts + layer2-signal)

| knob | value | source |
|---|---|---|
| SL | 1.5% | live book: stop is exactly 1.500% on all 75 ledger rows |
| leverage | 60x | `LEVERAGE = 60` (liq ≈1.67% vs 1.5% stop) |
| risk / trade | 1% | `RISK_PCT = 0.01` |
| r-lock | start 1.5 / step 0.25 / **max 8R** | `trailLockStartR/StepR/MaxR` (max 6→8 per 2026-09-27 user change) |
| HTF gate | 4h EMA75 | harness `filterType: "ema"` on 4h |
| cooldown | 1h per pair, after loss | live cooldown |
| vol floor | ATR% ≥ 0.60 long | `atrFloorPctLong = 0.60` (added 2026-09-27) |

R normalization identical to `run-rlock-max-audit.ts`: **1R = SL% × leverage = 90
leveraged-pnl points**. Universe: `SEP11_25_SNAPSHOT` (25 pairs).

## Results

| arm | n | WR | net R | R/t | PF | maxDD(R) | exit mix |
|---|---|---|---|---|---|---|---|
| **BOOK** (shipped config) | 12 | 42% | **−0.61** | −0.05 | 0.92 | **3.34** | 7 Stop · 4 Trail Lock · 1 End of data |
| NOFLOOR (ATR floor off) | 13 | 38% | −1.73 | −0.13 | 0.81 | 4.45 | worse — the 09-27 floor is helping |
| TOP2/6h (entry cap) | 12 | 42% | −0.61 | −0.05 | 0.92 | 3.34 | identical — no over-trading this window |

BOOK chronological equity curve (cum R):

```
09-28 07:15  SEI     Stop Loss    −1.11   cum −1.11
09-28 10:30  INJ     Stop Loss    −1.11   cum −2.23
09-28 12:15  DOGE    Stop Loss    −1.11   cum −3.34   ← trough (maxDD 3.34R)
09-28 13:45  ARB     Trail Lock   +2.39   cum −0.95
09-28 17:00  LINK    Trail Lock   +1.64   cum +0.68
09-28 18:00  INJ     Stop Loss    −1.11   cum −0.43
09-28 18:00  WIF     Stop Loss    −1.11   cum −1.54
09-28 19:00  TIA     Trail Lock   +1.39   cum −0.16
09-28 19:15  PENDLE  Trail Lock   +1.39   cum +1.23
09-28 20:15  JASMY   Stop Loss    −1.11   cum +0.12
09-28 22:45  WIF     Stop Loss    −1.11   cum −1.00
09-28 22:45  HYPE    End of data  +0.38   cum −0.61
```

## What caused the drawdowns

1. **A chop-fade day, not a strategy malfunction.** The book went −3.34R through three
   morning stops (SEI, INJ, DOGE), then recovered to −0.61R on four trail-lock wins
   (ARB +2.39R, LINK +1.64R, TIA/PENDLE +1.39R). A 3.34R max drawdown is consistent
   with the book's historical stop-family behavior (−41R over 40 stops in
   `LIVE_BOOK_LEDGER.md`), not a new failure mode.
2. **The 4h EMA75 gate stayed UP the whole window** — BTC close ~83.3–84.8k vs EMA75
   ~82.6–82.7k on every 09-27/09-28 bar — while price bled ~−1.7% intraday. Longs were
   permitted on a fade day. This is the structural exposure, and it predates yesterday:
   the gate is a trend filter, not a chop filter.
3. **Repeat offenders:** INJ and WIF each took 2 stops (−2.23R per pair); every loss
   hit within ~1.5–2.5h of entry. The 1h loss-cooldown did not prevent INJ's re-entry
   8h later (correctly — the cooldown is 1h by design, and the second INJ entry was a
   fresh confirmed signal).
4. **Entries cluster 17:00–22:59 UTC** (7 of 12) — US-session hours.

## Verdict

The currently implemented strategy did not break. The drawdown is the strategy's known
stop-family cost running through a fade day the 4h EMA75 gate cannot see. The 2026-09-27
ATR floor is pulling its weight (NOFLOOR is −1.73R vs BOOK −0.61R on one extra, worse
entry).

---

## VERIFICATION — drawdown replay

- **date / source / window:** 2026-09-29 · `runBacktest` over MEXC 15m+4h kline caches
  (tails refetched from MEXC; 25/25 pairs loaded) · entries 2026-09-28 00:00 UTC → run
- **config parity:** every knob in the table above cross-checked against
  `src/convex/strategyEngine.ts` (`LEVERAGE = 60`, `RISK_PCT = 0.01`, r-lock mutation
  args) and `src/lib/layer2-signal.ts` (`trailLockStartR 1.5 / StepR 0.25 / MaxR 8`,
  `atrFloorPctLong 0.60`); R normalization byte-identical to `run-rlock-max-audit.ts`
- **engine identity:** same `runBacktest` + shared `rLockBarStep` rule the books run —
  one implementation, harness and books cannot diverge
- **gates verified:** BTC 4h EMA75 regime recomputed independently (inline EMA over the
  cache) — UP on all bars 09-27 00:00 → 09-28 20:00 UTC, matching the harness's permit
- **exit mix sanity:** 7 stops at −1.11R (nominal −1R + fees/funding at 60x, consistent
  with the ledger's −1.0 to −1.2R stop family), trail locks at 1.39–2.39R inside the
  1.5/0.25/8R ladder, 1 position force-closed at end of data
- **known gaps:** live rows since 09-28 not queryable (non-persistent local Convex
  backend), so this is a reconstruction, not a reconciliation; the replay models the
  harness's gates, not the live engine's advisor vetoes / blocklist ticks / spread
  checks, so the live count may differ slightly; **2-day window, n = 12 — no paired-day
  t-test is possible**, this is attribution, not a promotion claim
- **shipped state:** new lab harness only (`src/lib/run-drawdown-replay.ts`); **no
  strategy code changed**
