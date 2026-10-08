# Hybrid vs components (4Y, Method A regime-switching, iteration 1)

Window 2022-08-22 → 2026-10-07, 13 coins, 1H. Component rows are stack-wide
averages from results-4y (same engine, costs, BH basis). Hybrid row is the
mean of per-coin hybrid metrics from hybrid_results.json. BH basis for all
rows: full-cache WARMUP basis (avg +48.0%/coin).

| System | Avg ret/coin % | Worst-coin DD % | Sharpe | PF | WR % | Trades |
|---|---|---|---|---|---|---|
| wolfe-waves | 177.54 | 31.3 | 1.55 | 1.39 | 43.7 | 6818 |
| abcd | 129.74 | 49.1 | 0.99 | 1.19 | 44.7 | 8321 |
| butterfly | 10.64 | 21.7 | 0.39 | 1.37 | 47.7 | 815 |
| 1-2-3-reversal | 8.04 | 39.9 | 0.12 | 1.02 | 33.2 | 5979 |
| cypher | 6.34 | 12.0 | 0.34 | 1.31 | 45.9 | 479 |
| bat | 3.74 | 12.2 | 0.22 | 1.30 | 45.9 | 440 |
| **hybrid** | **65.94** | **12.6** | **1.46** | **1.25** | **41.0** | **13690** |
| buy-and-hold (avg) | 48.00 | — | — | — | — | — |

## Regime-by-regime (hybrid total pnl)

- trend_up: n=3053 WR=39.9% PF=1.19 pnl=13545
- trend_down: n=3870 WR=39.6% PF=1.20 pnl=16792
- ranging: n=6471 WR=41.8% PF=1.33 pnl=49622
- high_vol: n=296 WR=50.0% PF=2.14 pnl=5763
- low_vol / neutral: n=0 (classifier emits these labels on <1% of bars; no component traded there)

## Robustness check

Positive expectancy in 4/4 traded regimes (trend_down fixed vs the 2-month
run: PF 1.20, pnl +16792 — the 4Y window's sustained downtrends gave the
harmonic/short legs what the 2-month window lacked). Worst-coin maxDD 12.6% <
30%. PF 1.25 > 1.2. Verdict: ROBUST.

Honest trade-off: the hybrid returns LESS than wolfe-waves (+177.5%) or abcd
(+129.7%) standalone. What it buys is risk compression (DD 12.6% vs 31–49%)
and regime coverage (4/4 positive vs wolfe-waves' concentration in
ranging/neutral). An investor maximizing return holds wolfe-waves; an investor
maximizing risk-adjusted robustness holds the hybrid.

## Why no original components

All 5 originals were evaluated for inclusion and rejected on the numbers:
orig-harmonic-pullback −95.5%, orig-range-fade −81.5%,
orig-squeeze-expansion −97.2%, orig-psar-chandelier −53.6%,
orig-adx-donchian −3.6% (546 stack-wide trades, WR 8.3% lottery profile —
excluded on thin-sample + negative expectancy). None meets the Robust bar, so
the hybrid stays all-LuxAlgo. Exclusion is performance-based, not pedigree-based.
