# Hybrid vs components (iteration 1, Method A regime-switching)

| System | Avg ret/coin % | MaxDD % | Sharpe | PF | WR % | Trades |
|---|---|---|---|---|---|---|
| moving-average-crossovers | 12.19 | 29.3 | 0.55 | 2.28 | 27.4 | 652 |
| donchian-trend-rules | 8.32 | 14.9 | -1.04 | 5.85 | 17.8 | 226 |
| band-walk | 7.40 | 11.7 | 0.18 | 2.01 | 27.1 | 406 |
| elder-safezone-stop | 4.09 | 19.9 | 0.05 | 1.29 | 27.4 | 988 |
| wolfe-waves | 1.96 | 7.3 | 0.86 | 1.74 | 41.4 | 414 |
| **hybrid** | **10.77** | **8.4** | **1.53** | **2.24** | **29.6** | **1371** |
| buy-and-hold (avg) | 78.19 | — | — | — | — | — |

## Regime-by-regime (hybrid total pnl)

- trend_up: n=240 WR=26.7% PF=3.48 pnl=13911
- trend_down: n=148 WR=25.0% PF=0.49 pnl=-1638
- ranging: n=904 WR=30.0% PF=1.53 pnl=9799
- high_vol: n=79 WR=35.4% PF=5.69 pnl=8087

## Robustness check

Positive-expectancy regimes: 3/4 (trend_down negative: PF 0.49, pnl -1638). MaxDD 8.412% < 30%. PF 2.24 > 1.2. Verdict: ROBUST (caveat: short-trend coverage is the known gap).
