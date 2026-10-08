# MEGA BACKTEST: 4-YEAR STRATEGY EVALUATION — FINAL REPORT

Window 2022-08-22 → 2026-10-07 (≈4.1y), 1H, 13 coins
(BTC, ETH, SOL, ADA, INJ, JASMY, AVAX, DOT, DOGE, LINK, XRP, ZEC, SHIB).
90 strategies × 13 coins = 1170 runs. Engine luxphase2-v1.
Artifacts: strategies/*.md (90 specs), results-4y/ (1170 JSONs + trades/equity
CSVs + regime breakdowns + family_summary.json + strategy_correlation.csv),
analysis-4y/, hybrid-4y/, cache-4y/ (40k bars/coin).

## STEP 1 — Extract every strategy

Source material is 100% LuxAlgo (library concepts + indicator sources; no
Stonehill Forex files exist in the workspace, so Step 2 of the original brief
has no Stonehill input — documented as N/A, not skipped silently). First pass
found 208 candidates from 853 classified concepts (mcp/classification.json);
dedup removed same-logic/different-name variants (e.g. band-walk/keltner pair
at 0.996 return correlation — kept band-walk). Origin file + every
interpretation is logged per-spec in ## Extraction Notes; fetch gaps are in
strategies/failures.md (44 concepts with no linked indicator — strategy built
from the concept page's signals/description instead).

## STEP 2 — Quality filter (208 → 90)

Kept only strategies with testable entry+exit, no discretion, no repainting,
and a defined risk component (stop or exit rule). Rejected: directionless
XABCD completions that never name a side, session-only concepts with no trade
trigger, and strict duplicates. Rejection reasons live in
strategies/failures.md + analysis-4y/failure_modes.md. 85 LuxAlgo specs +
5 originals (Bonus §1) = 90 backtested.

## STEP 3 — Structure each strategy

Every spec defines: primary signal (LuxAlgo indicator + settings),
confirmation filter(s), volatility/regime filter, exit logic. Anything the
source left silent is a flagged standard default (1H, 1.5xATR(14) stop, 2R
target, 1% risk/trade, 0.05% fee+slippage/side) fenced in
## Backtest Assumptions — never in source fields. Full mapping:
METHOD_NOTES.md.

## STEP 4 — Spec per strategy

90 files in data/lab/luxalgo/strategies/{family}__{slug}.md, indexed in
index.md. Required sections verified on all 90: Source, Asset(s), Timeframe,
Entry rules, Exit rules, Stop loss, Position sizing, Assumptions made.

## STEP 5 — Backtesting engine

src/lib/luxphase2/engine.ts. Next-bar-open fills; signals evaluated at bar i
fill at i+1 open; intrabar stop-before-target (pessimistic); 0.05% fee +
0.05% slippage per side; 1% account risk per trade, notional capped 2x equity;
250-bar warmup; identical capital/costs/sizing for all 90. Confirmed-close
signals only. Causality audit 2026-10-08: swing-marker indicators confirm 3
bars late — one new strategy initially read them unconfirmed (phantom +3138%
avg); fixed to confirmed bars (bars i-8..i-3), unbiased result −95.5%
(disclosed in its spec). Pre-existing pattern-invalidation-stop uses
unconfirmed swings in its exit scan — disclosed limitation; it loses
(−99.9% BTC) so the leak created no false winner.

## STEP 6 — Ranking (all 90, avg/coin; BH avg +48.0%/coin, full-cache basis)

| # | Strategy | Family | Ret % | DD % | WR % | PF | Trades | vs BH |
|---|---|---|---|---|---|---|---|---|
| 1 | wolfe-waves | patterns | 177.45 | 31.3 | 43.7 | 1.39 | 6818 | +129.5 |
| 2 | abcd | elliott-harmonics | 129.73 | 49.1 | 44.7 | 1.19 | 8321 | +81.8 |
| 3 | shark | elliott-harmonics | 88.28 | 39.4 | 44.5 | 1.27 | 5503 | +40.3 |
| 4 | moving-average-crossovers | trend | 41.63 | 81.7 | 24.0 | 1.02 | 9906 | −6.3 |
| 5 | butterfly | elliott-harmonics | 10.64 | 21.7 | 47.7 | 1.37 | 815 | −37.3 |
| 6 | rising-falling-wedge | patterns | 10.31 | 37.9 | 39.2 | 1.04 | 3628 | −37.7 |
| 7 | gartley | elliott-harmonics | 8.69 | 14.0 | 45.6 | 1.33 | 679 | −39.3 |
| 8 | 1-2-3-reversal | market-structure | 8.02 | 39.9 | 33.2 | 1.02 | 5979 | −39.9 |
| 9 | inverse-head-and-shoulders | patterns | 6.99 | 24.3 | 37.1 | 1.09 | 1674 | −41.0 |
| 10 | cypher ⚠thin | elliott-harmonics | 6.32 | 12.0 | 45.9 | 1.31 | 479 | −41.6 |
| 11 | bat ⚠thin | elliott-harmonics | 3.72 | 12.2 | 45.9 | 1.30 | 440 | −44.2 |
| 12 | crab ⚠thin | elliott-harmonics | 3.08 | 8.9 | 48.4 | 1.66 | 188 | −44.9 |
| 13 | head-and-shoulders ⚠thin | patterns | 1.32 | 4.9 | 41.9 | 16.92 | 40 | −46.6 |
| 14 | bull-bear-flag ⚠thin | patterns | 0.05 | 1.2 | 3.8 | 0.12 | 2 | −47.9 |
| 15–20 | gap-and-go, central-pivot-range, volatility-stop, supertrend, evening-star, pivot-points ⚠thin | — | 0.00 | 0.0 | — | — | 0–1 | −48.0 |
| 24 | orig-adx-donchian | original | −3.59 | 59.2 | 8.3 | 3.75 | 546 | −51.6 |
| … | 66 further losers | — | ≤−4.5 | … | … | … | … | … |
| 86–90 (worst) | anchored-vwap … session-vwap | — | ≈−100 | 100 | … | … | 45k–114k | … |

Only 14/90 beat zero; 3/90 beat buy-and-hold (wolfe-waves, abcd, shark).
⚠thin = statistically not meaningful (<500 stack-wide trades, or 0 trades:
gap-and-go/supertrend/session patterns never trigger on 1H crypto — 24/7 no
gaps, classical patterns starve). head-and-shoulders PF 16.92 on n=40 is a
small-sample artifact, not an edge. Worst decile (≈−100%, DD 100%) = churn
death: 45k–114k trades of negative-expectancy mean-reversion (engulfing,
breaker-block, elder-impulse, session-vwap). Family rank: elliott-harmonics
(+19.2%) > wyckoff > patterns > volatility > trend > levels > risk-exits >
market-structure > original (−66.3%) > momentum > smc-ict > time-seasonality >
volume-orderflow (−98.7%).

## BONUS §1 — Five original strategies (own reasoning)

1. orig-harmonic-pullback — harmonic swing + RSI-2 stretch + EMA200 side:
   keep the only robust family's edge, refuse chase entries. Result −95.5%.
   FAILS. (Plus a caught-and-fixed look-ahead leak, Step 5.)
2. orig-adx-donchian — Donchian breakout gated to ADX>25+EMA200 side: keep
   trend systems inside their winning regime. Result −3.6%, PF 3.75, WR 8.3%,
   n=546: lottery profile, ~flat. BEST of the five, still not viable.
3. orig-range-fade — Bollinger fade only while ADX<20, the range specialist
   complement to #2. Result −81.5%. FAILS (range breaks cluster).
4. orig-squeeze-expansion — BB-in-KC squeeze + ROC direction + rising ATR,
   3R targets. Result −97.2%. FAILS (ROC flips late on 1H).
5. orig-psar-chandelier — PSAR-flip entry, Chandelier(22,3) trail, no fixed
   target: fix "caught the trend, exited early". Result −53.6%. FAILS (PSAR
   whipsaw dominates).

Honest summary: 4 fail outright, 1 is ~flat. The 4Y base rate (76/90 lose)
applied to my own designs too — consistent with the finding that 1H crypto
after costs is a hard environment for discrete patterns.

## BONUS §2 — Regime profiles (all 90)

Per-strategy best/worst regime, WR/PF/trade counts, strengths/weaknesses:
analysis-4y/strengths_weaknesses.md; family table: family_insights.md;
failure modes: failure_modes.md; machine-readable: _profiles.json. Headline:
harmonics earn in ranging/neutral; gated trend systems earn only in
trend_up/trend_down; high_vol is PF-positive but thin; 63/90 blew past 50%
worst-coin DD.

## BONUS §3 — Hybrid (robust across regimes)

Method A regime-switching over 6 low-correlation Robust components
(wolfe-waves, abcd, butterfly, 1-2-3-reversal, cypher, bat): each trades its
own signals only while its regime is active, 1/3 risk weight, max 3 legs, 6%/
day halt. Spec: hybrid-4y/hybrid_spec.md. Backtest: +65.94% avg/coin,
worst-coin DD 12.6%, Sharpe 1.46, PF 1.25, WR 41.0%, 13690 trades; positive in
4/4 traded regimes (trend_down PF 1.20 — fixed vs the 2-month run).
Comparison: hybrid_vs_components.md. Honest trade-off: hybrid returns LESS
than wolfe-waves (+177.5%) or abcd (+129.7%) alone — it buys DD compression
(12.6% vs 31–49%) and 4/4-regime coverage. No originals included: none met
the Robust bar (exclusion is performance-based). Verdict: ROBUST.

## Limitations

- 4Y = one realized path (2022–2026 crypto bear+bull); no walk-forward/OOS split.
- 13 MEXC-futures coins; 1H only; rates/funding not modeled beyond 0.05%+0.05%.
- Prose→code translations are approximations (METHOD_NOTES.md); harmonics use
  simplified XABCD geometry; TTM/Waddah use histogram proxies.
- Thin-sample flags (⚠) mark n<500; zero-trade rows are structural (no gaps on 24/7 1H).
- pattern-invalidation-stop exit scan reads unconfirmed swings (pre-existing leak, disclosed; strategy loses regardless).
- Nothing committed — artifacts are untracked in the sandbox.
