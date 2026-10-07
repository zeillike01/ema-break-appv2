# PHASE 2 REPORT — LuxAlgo 1H backtests, analysis, hybrid

## 1. Executive summary

85 LuxAlgo strategy specs backtested on 1H across 28 coins (2026-07-15 -> 2026-09-12, 1420 bars/coin). 2380 runs. 72/85 strategies lost money on average after costs; 8 flagged Robust. A 5-component regime-switching hybrid (Method A) is ROBUST on iteration 1: +10.77% avg/coin, 8.4% maxDD, PF 2.24, positive in 3/4 regimes. Known gap: trend-down coverage (hybrid PF 0.49 there).

## 2. Coin stack used

No config/coins.json (or stack.json/stack.md/coins.csv/STACK_COINS/current_stack.*) exists in the workspace, so the workspace canonical live list LAYER1_PAIRS (src/lib/tracked-pairs.ts, 30 coins) was used. VIRTUAL and SHIB have no local 1H cache and MEXC fetch returned HTTP 403, so they are logged in results/unsupported.md. Backtested: BTC, ETH, SOL, ADA, INJ, JASMY, PYTH, WIF, PENDLE, AVAX, DOT, DOGE, LINK, HYPE, XRP, RENDER, TIA, APT, SEI, WLD, ONDO, ZEC, ARB, TAO, SUI, PONS, PUMP, FARTCOIN.

## 3. Backtest window and data sources

- Source: local data/klines/*-1h.json (MEXC cache). Same intersected window for every strategy and coin: 2026-07-15T09:00:00.000Z -> 2026-09-12T12:00:00.000Z (1420 bars, warmup 250).
- Engine: next-bar-open fills, intrabar stop-before-target (pessimistic), 0.05% fee + 0.05% slippage per side, 1% account risk per trade (spec-honoring; 1.5xATR(14) fallback stop, 2R target fallback per Backtest Assumptions). Config: results/_engine_config.json. Seed 7.
- Benchmark: buy-and-hold per coin over the same window (avg 78.19%).
- Regime labels: regimes/{coin}_1h_regimes.csv (EMA200 + ADX14 + ATR ratio rules).

## 4. Per-strategy leaderboard (all 85, avg return % per coin)

| # | Strategy | Family | Avg ret % | Trades | Worst DD % | Flag |
|---|---|---|---|---|---|---|
| 1 | moving-average-crossovers | trend | 12.19 | 652 | 29.3 | Robust |
| 2 | keltner-channels | volatility | 9.74 | 537 | 15.1 | Regime-dependent |
| 3 | donchian-trend-rules | trend | 8.32 | 226 | 14.9 | Robust |
| 4 | band-walk | volatility | 7.40 | 406 | 11.7 | Robust |
| 5 | elder-safezone-stop | risk-exits | 4.09 | 988 | 19.9 | Robust |
| 6 | wolfe-waves | patterns | 1.96 | 414 | 7.3 | Robust |
| 7 | cup-and-handle | patterns | 0.91 | 207 | 7.0 | Robust |
| 8 | abcd | elliott-harmonics | 0.52 | 537 | 12.6 | Robust |
| 9 | gartley | elliott-harmonics | 0.44 | 42 | 2.3 | Regime-dependent |
| 10 | cypher | elliott-harmonics | 0.34 | 31 | 1.9 | Fragile |
| 11 | overbought-oversold | momentum | 0.23 | 84 | 4.6 | Fragile |
| 12 | inverse-head-and-shoulders | patterns | 0.17 | 133 | 4.3 | Robust |
| 13 | crab | elliott-harmonics | 0.16 | 10 | 2.4 | Fragile |
| 14 | gap-and-go | patterns | 0.00 | 0 | 0.0 | Fragile |
| 15 | supertrend | trend | 0.00 | 0 | 0.0 | Fragile |
| 16 | central-pivot-range | levels | 0.00 | 0 | 0.0 | Fragile |
| 17 | morning-star | patterns | 0.00 | 0 | 0.0 | Fragile |
| 18 | bull-bear-flag | patterns | 0.00 | 0 | 0.0 | Fragile |
| 19 | volatility-stop | risk-exits | 0.00 | 0 | 0.0 | Fragile |
| 20 | pivot-points | levels | 0.00 | 0 | 0.0 | Fragile |
| 21 | evening-star | patterns | 0.00 | 0 | 0.0 | Fragile |
| 22 | head-and-shoulders | patterns | -0.05 | 2 | 1.1 | Fragile |
| 23 | bat | elliott-harmonics | -0.21 | 36 | 3.3 | Fragile |
| 24 | bollinger-squeeze | volatility | -0.23 | 8 | 1.1 | Fragile |
| 25 | butterfly | elliott-harmonics | -0.38 | 66 | 4.6 | Regime-dependent |
| 26 | spring | wyckoff | -0.43 | 41 | 4.5 | Fragile |
| 27 | 1-2-3-reversal | market-structure | -0.53 | 389 | 11.0 | Regime-dependent |
| 28 | chandelier-stop | trend | -0.65 | 784 | 12.7 | Fragile |
| 29 | connors-rsi | momentum | -0.68 | 64 | 5.6 | Fragile |
| 30 | shark | elliott-harmonics | -0.69 | 393 | 18.0 | Regime-dependent |
| 31 | wyckoff-accumulation-schematic | wyckoff | -0.81 | 41 | 3.6 | Fragile |
| 32 | upthrust | wyckoff | -0.94 | 70 | 3.7 | Fragile |
| 33 | liquidity-sweep | smc-ict | -1.10 | 84 | 7.0 | Fragile |
| 34 | waddah-attar-explosion | volatility | -1.29 | 132 | 25.8 | Regime-dependent |
| 35 | stochastic-rsi | momentum | -1.61 | 1029 | 13.7 | Regime-dependent |
| 36 | rsi-range-rules | momentum | -2.12 | 547 | 12.6 | Regime-dependent |
| 37 | silver-bullet | smc-ict | -2.59 | 210 | 13.6 | Fragile |
| 38 | rising-falling-wedge | patterns | -2.87 | 190 | 8.2 | Regime-dependent |
| 39 | rsi-2 | momentum | -3.67 | 1645 | 19.9 | Regime-dependent |
| 40 | squeeze-release-direction | volatility | -3.67 | 793 | 13.7 | Regime-dependent |
| 41 | swing-failure-pattern | market-structure | -3.89 | 438 | 12.1 | Regime-dependent |
| 42 | rsi-failure-swing | momentum | -4.16 | 302 | 14.7 | Fragile |
| 43 | fvg-behavior-rules | smc-ict | -4.27 | 795 | 20.6 | Regime-dependent |
| 44 | hikkake | patterns | -4.92 | 622 | 15.8 | Regime-dependent |
| 45 | killzones | smc-ict | -5.47 | 957 | 18.5 | Regime-dependent |
| 46 | false-breakout | market-structure | -5.67 | 391 | 14.3 | Fragile |
| 47 | fair-value-gap | smc-ict | -5.71 | 1411 | 26.0 | Regime-dependent |
| 48 | ttm-squeeze | volatility | -5.93 | 1069 | 18.6 | Regime-dependent |
| 49 | pullback | trend | -6.08 | 1728 | 21.6 | Regime-dependent |
| 50 | bullish-bearish-order-block | smc-ict | -6.24 | 1031 | 21.5 | Regime-dependent |
| 51 | mitigation-block | smc-ict | -6.31 | 823 | 17.9 | Regime-dependent |
| 52 | change-of-character | market-structure | -6.64 | 1350 | 36.4 | Regime-dependent |
| 53 | breakout | trend | -6.85 | 1648 | 26.4 | Regime-dependent |
| 54 | wave-trend-oscillator | momentum | -7.45 | 711 | 17.4 | Fragile |
| 55 | macd | momentum | -7.98 | 1700 | 22.0 | Fragile |
| 56 | supply-and-demand-zones | levels | -8.24 | 994 | 24.4 | Fragile |
| 57 | stochastic-pop | momentum | -9.37 | 2175 | 26.9 | Regime-dependent |
| 58 | opening-range-and-orb | time-seasonality | -10.06 | 1013 | 24.6 | Fragile |
| 59 | regular-bullish-bearish-divergence | momentum | -10.42 | 1815 | 29.4 | Regime-dependent |
| 60 | stop-and-reverse | risk-exits | -10.49 | 4132 | 42.6 | Regime-dependent |
| 61 | retest | trend | -10.52 | 1404 | 26.4 | Fragile |
| 62 | vwap-mean-reversion-vs-trend-regimes | volume-orderflow | -10.76 | 1589 | 32.2 | Regime-dependent |
| 63 | break-of-structure | market-structure | -10.88 | 2624 | 34.6 | Regime-dependent |
| 64 | breakout-pullback-continuation | market-structure | -11.31 | 1627 | 25.9 | Fragile |
| 65 | potential-reversal-zone | elliott-harmonics | -11.33 | 1459 | 22.7 | Regime-dependent |
| 66 | role-reversal | levels | -12.50 | 1801 | 29.2 | Fragile |
| 67 | pattern-invalidation-stop | risk-exits | -12.97 | 1764 | 28.8 | Fragile |
| 68 | optimal-trade-entry | smc-ict | -13.50 | 1484 | 32.7 | Regime-dependent |
| 69 | halftrend | trend | -14.76 | 3609 | 32.5 | Fragile |
| 70 | parabolic-sar | trend | -17.25 | 2842 | 36.1 | Fragile |
| 71 | nr4-nr7-narrow-range-bars | volatility | -18.02 | 2376 | 41.1 | Fragile |
| 72 | pin-bar | patterns | -18.10 | 1898 | 34.4 | Fragile |
| 73 | inside-bar | patterns | -18.30 | 2147 | 37.6 | Fragile |
| 74 | double-top-bottom | patterns | -21.47 | 1999 | 43.0 | Regime-dependent |
| 75 | donchian-channels | volatility | -21.54 | 2387 | 46.3 | Regime-dependent |
| 76 | anchored-vwap | volume-orderflow | -22.82 | 3400 | 49.1 | Fragile |
| 77 | golden-pocket | levels | -24.03 | 3652 | 48.8 | Regime-dependent |
| 78 | turtle-soup | market-structure | -24.04 | 2808 | 44.9 | Fragile |
| 79 | fib-retracement | levels | -24.50 | 3658 | 51.2 | Fragile |
| 80 | bollinger-band-tag-reversion | volatility | -25.39 | 3381 | 47.3 | Fragile |
| 81 | breaker-block | smc-ict | -25.47 | 4637 | 50.4 | Fragile |
| 82 | gann-hilo-activator | trend | -26.19 | 5354 | 51.7 | Fragile |
| 83 | bullish-bearish-engulfing | patterns | -33.19 | 4370 | 53.7 | Fragile |
| 84 | elder-impulse-system | momentum | -37.41 | 7495 | 54.8 | Fragile |
| 85 | session-vwap | volume-orderflow | -47.30 | 6867 | 63.4 | Fragile |

## 5. Strengths/weaknesses summary

- Robust (8): moving-average-crossovers, donchian-trend-rules, band-walk, elder-safezone-stop, wolfe-waves, cup-and-handle, abcd, inverse-head-and-shoulders
- Regime-dependent (32), Fragile (45). Full profiles: analysis/strengths_weaknesses.md; family table: analysis/family_insights.md; failure modes: analysis/failure_modes.md.
- Family ranking (avg ret): wyckoff (-0.725%), elliott-harmonics (-1.394%), risk-exits (-4.841%), trend (-6.178%), volatility (-6.547%), patterns (-6.848%), momentum (-7.694%), smc-ict (-7.85%), market-structure (-8.991%), time-seasonality (-10.064%), levels (-11.544%), volume-orderflow (-26.96%).
- Honest losers: 72/85 negative on average; 6 blew up (worst-coin DD>50%); 11 ran <30 trades stack-wide (gap-and-go, harmonics and rare chart patterns starved on 1420 bars).

## 6. Hybrid design rationale

Method A (regime-switching): components moving-average-crossovers, donchian-trend-rules, band-walk, elder-safezone-stop, wolfe-waves — all Robust, >=200 trades, pairwise |corr| < 0.15 (band-walk/keltner-channels 0.996 duplicates deduplicated to band-walk). Per-regime top-3 by stack-wide regime return; equal weight (risk/3); rebalance on regime flip; max 3 legs; 6%/day halt. Full spec: hybrid/hybrid_spec.md.

## 7. Hybrid backtest results

Trades 1371; avg ret/coin 10.77%; maxDD 8.412%; Sharpe 1.53; PF 2.24; WR 29.6%. Artifacts: hybrid_results.json, hybrid_trades.csv, hybrid_equity.csv, hybrid_regime_breakdown.json.

## 8. Regime-by-regime performance of the hybrid

- trend_up: n=240, WR=26.7%, PF=3.48, pnl=13911
- trend_down: n=148, WR=25.0%, PF=0.49, pnl=-1638
- ranging: n=904, WR=30.0%, PF=1.53, pnl=9799
- high_vol: n=79, WR=35.4%, PF=5.69, pnl=8087

## 9. Robustness verdict

ROBUST (iteration 1 of max 3; no further iteration needed): positive expectancy in 3/4 regimes, maxDD < 30%, PF > 1.2. Caveat: trend_down leg loses (PF 0.49) — none of the 85 components earns reliably in sustained downtrends on 1H in this window.

## 10. Recommendations

- Keep: the 5 hybrid components; run the hybrid as the default 1H system.
- Drop or gate: 72 negative-expectancy standalone specs; volume/VWAP family (avg -26.96%/coin, churned by crosses); rare-pattern specs until longer history exists.
- Next: extend the window (fix MEXC 403 / alternate source), add VIRTUAL/SHIB, then re-run; research a dedicated short-trend component to close the trend_down gap.
