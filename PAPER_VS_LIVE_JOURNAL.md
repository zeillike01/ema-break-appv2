# PAPER vs LIVE — why is the paper book profitable and the live book bleeding?


**Pulled:** 2026-09-25T06:27:41.250Z
**Live window:** 2026-09-19T17:03 → 2026-09-25T00:18
**Multiplicity bar (k=3 arms):** |t| ≥ 1.482

## 1. Census — the two books as the ledgers record them

| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |
|---|---|---|---|---|---|---|---|---|---|---|
| paper (all) | 442 | 50.9% | +166.97 | +0.378 | 5.64 | 1.73 | -1.022 | 0.074 | 5.41 | 18.6 |
| live (all) | 115 | 36.5% | +0.87 | +0.008 | 0.06 | 1.80 | -1.024 | 0.069 | 2.33 | 22.6 |

Paper: 442 closed, 50.90497737556561% WR, **+166.97R**, 0.378R/t, t 5.64, maxDD 18.6R, fees $102.35 (0.074R/trade).
Live: 115 closed, 36.52173913043478% WR, **+0.87R** gross, 0.008R/t, t 0.06, maxDD 22.6R, fees $1.16 (0.069R/trade).

**The exit ladder is not the difference.** The books pay almost the same per win and per loss:

| | avg win | avg loss | payoff ratio | breakeven WR | actual WR | cushion |
|---|---|---|---|---|---|---|
| paper | 1.73R | -1.022R | 1.69 | 37.2% | 50.9% | 13.7 pts |
| live | 1.80R | -1.024R | 1.76 | 36.3% | 36.5% | 0.3 pts |

Holding time differs by 2.33x (paper 5.41h, live 2.33h) and the universes differ by 3.8x in count (31 coins vs 9).

Exit families:

| book | family | n | netR | mean R |
|---|---|---|---|---|
| paper | Stop Loss | 217 | -221.74 | -1.02 |
| paper | Take Profit | 105 | +183.00 | 1.74 |
| paper | Time Stop | 1 | +1.04 | 1.04 |
| paper | Trail Lock | 119 | +204.67 | 1.72 |
| live | Stop Loss | 71 | -72.68 | -1.02 |
| live | Take Profit | 6 | +11.96 | 1.99 |
| live | Trail Lock | 27 | +47.65 | 1.76 |
| live | Closed off-engine (fill matches no bracket) | 11 | +13.94 | 1.27 |

Live universe (9): APT, AVAX, DOGE, HYPE, INJ, PUMP, SUI, TAO, TIA

## 2. Like-for-like — paper restricted to the live window, side and universe

| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |
|---|---|---|---|---|---|---|---|---|---|---|
| paper LONG, live window | 263 | 48.7% | +85.02 | +0.323 | 3.66 | 1.74 | -1.020 | 0.079 | 3.66 | 17.6 |
| paper LONG, live window+universe | 133 | 50.4% | +52.51 | +0.395 | 3.13 | 1.79 | -1.020 | 0.079 | 2.76 | 13.8 |
| live (all long) | 115 | 36.5% | +0.87 | +0.008 | 0.06 | 1.80 | -1.024 | 0.069 | 2.33 | 22.6 |

Paper on the live book's own coins, in the live book's own window, on the live book's own side: **52.51R over 133 trades (0.395R/t)**. Live: **0.87R over 115 (0.008R/t)**. The universe explanation is refuted — the coins live trades are the ones paper made its money on, and the trade counts are within 16% of each other.

Per-coin, paper LONG inside the live window (live's coins marked *):

| coin | paper n | paper R/t | paper netR | live n | live R/t | live netR |
|---|---|---|---|---|---|---|
| ADA | 8 | 1.16 | +9.29 | — | — | — |
| APT * | 14 | 0.24 | +3.35 | 13 | -0.37 | -4.82 |
| ARB | 8 | 0.90 | +7.19 | — | — | — |
| AVAX * | 14 | 0.21 | +2.99 | 12 | -0.16 | -1.95 |
| DOGE * | 13 | 0.63 | +8.15 | 12 | 0.42 | +5.05 |
| DOT | 10 | -0.49 | -4.90 | — | — | — |
| HYPE * | 5 | 0.56 | +2.81 | 2 | 0.36 | +0.71 |
| INJ * | 16 | 0.02 | +0.30 | 10 | -0.18 | -1.83 |
| LINK | 6 | -0.20 | -1.21 | — | — | — |
| NVDA | 1 | -1.02 | -1.02 | — | — | — |
| ONDO | 7 | -0.31 | -2.14 | — | — | — |
| PENDLE | 8 | 0.31 | +2.50 | — | — | — |
| PONS | 2 | 0.30 | +0.59 | — | — | — |
| PUMP * | 13 | 0.77 | +10.07 | 13 | 0.55 | +7.15 |
| PYTH | 5 | 0.27 | +1.36 | — | — | — |
| RENDER | 12 | 0.35 | +4.24 | — | — | — |
| SEI | 10 | -0.42 | -4.23 | — | — | — |
| SOL | 7 | 0.42 | +2.92 | — | — | — |
| SPCX | 3 | -0.01 | -0.04 | — | — | — |
| SUI * | 20 | 0.77 | +15.37 | 18 | 0.43 | +7.82 |
| TAO * | 20 | 0.38 | +7.56 | 18 | -0.09 | -1.61 |
| TESLA | 1 | 1.28 | +1.28 | — | — | — |
| TIA * | 18 | 0.11 | +1.90 | 17 | -0.57 | -9.65 |
| WIF | 16 | 0.41 | +6.61 | — | — | — |
| WLD | 6 | 0.04 | +0.26 | — | — | — |
| XAG | 3 | -0.19 | -0.57 | — | — | — |
| XRP | 8 | 0.91 | +7.27 | — | — | — |
| ZEC | 9 | 0.34 | +3.08 | — | — | — |

## 3. Match and decomposition — where the R actually goes

Join key: same coin, same side, |entryTime delta| ≤ 120s.

| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |
|---|---|---|---|---|---|---|---|---|---|---|
| live matched | 56 | 35.7% | -2.83 | -0.051 | -0.27 | 1.70 | -1.022 | 0.065 | 2.44 | 15.7 |
| paper twin of those | 56 | 39.3% | +6.57 | +0.117 | 0.59 | 1.87 | -1.020 | 0.078 | 2.57 | 12.8 |
| live unmatched (no paper twin) | 59 | 37.3% | +3.70 | +0.063 | 0.32 | 1.89 | -1.026 | 0.072 | 2.22 | 15.6 |
| paper unmatched (no live twin) | 207 | 51.2% | +78.45 | +0.379 | 3.84 | 1.71 | -1.020 | 0.079 | 3.95 | 12.9 |

**56 of 115 live trades have a paper twin (48.7%).** On the twins live gives up **9.40R** (0.168R per trade): live WR 35.7% vs paper's 39.3% on identical signals and identical brackets. Paper's unmatched 207 trades are worth **+78.45R** (0.379R/t) — the live book never took them.

**Sensitivity — why the join key matters.** A loose ±15 min signal-time join would report 68 twins and 17.96R of give-up, and would put paper's twin stops at 0.35R/trade. It is wrong: on a pair that signals every 15m it pairs a live stop-out with whatever paper trade happened to be nearest, including paper WINNERS. The strict entry-time join is the one used everywhere below.


Matched-trade direction (a uniform execution cost would show one-sided, small deltas):

| | n | live R | paper R | delta |
|---|---|---|---|---|
| live better | 19 | 1.52 | -0.67 | 2.19 |
| live worse | 22 | 7.93 | 19.52 | -11.59 |
| tie | 15 | -12.28 | -12.28 | 0.00 |

Entry lag live−paper: mean -2.7s (median -3.0s) — the live book is not late.
Entry price gap: mean 0.12 bps in live's disfavour = 0.0008R/trade of entry drag (0.05R over the matched set).

Matched trades by exit family (live vs its own twin):

| live family | n | live netR | paper netR | delta |
|---|---|---|---|---|
| Stop Loss | 36 | -36.80 | -27.90 | -8.90 |
| Trail Lock | 12 | +21.06 | +22.27 | -1.21 |
| Take Profit | 4 | +7.97 | +8.00 | -0.03 |
| Closed off-engine (fill matches no bracket) | 4 | +4.94 | +4.19 | 0.74 |

**Decomposition of the gap** — three disjoint sets of trades, so the terms add:

| term | n | R | share of gap |
|---|---|---|---|
| paper netR, live window, LONG | 263 | 85.02 | — |
| live netR | 115 | 0.87 | — |
| **gap** | | **84.14** | **100%** |
| ↳ paper signals live NEVER took (P\L) | 207 | +78.45 | 93.2% |
| ↳ same signal, worse outcome (P∩L) | 56 | +9.40 | 11.2% |
| ↳ live signals paper never took (L\P) | 59 | -3.70 | -4.4% |
| **check (sums to the gap)** | | **84.14** | |

Cross-cut of the 207 never-taken paper signals (NOT additive — it is a slice of the row above):

| slice of P\L | n | netR | R/t |
|---|---|---|---|
| on coins live never trades | 130 | +32.50 | 0.250 |
| on live's OWN coins, live still skipped | 77 | +45.94 | 0.597 |

Memo, not a term: live fees are 0.069R/trade (-7.93R) and paper's are 0.079R/trade (-20.80R) — the paper book pays MORE fee per unit of risk, so costs cannot be the explanation.

## 4. Re-simulation — the live book's structural constraints, replayed with freed-slot refill

Each arm walks the paper signal stream in time order, admits a signal only if a slot is free, and lets a later signal take a slot as it frees. A blocked entry contributes no state.

| arm | kept | kept% | netR | R/t | WR | maxDD | vs paper base | random-control percentile (netR) |
|---|---|---|---|---|---|---|---|---|
| A0 paper LONG in-window (base) | 263 | 100.0% | +85.02 | +0.323 | 48.7% | 17.6 | +0.00 | — |
| A1 + 7-slot cap (live's maxOpenPositions) | 165 | 62.7% | +45.19 | +0.274 | 46.7% | 12.5 | -39.83 | 22.4% |
| ↳ blocked by this arm | 98 | 37.3% | +39.83 | 0.406 | 52.0% | 18.0 | +39.83 removed | random keeps a WORSE netR in 77.6% of draws |
| A2 + live 9-coin universe | 133 | 50.6% | +52.51 | +0.395 | 50.4% | 13.8 | -32.50 | 78.6% |
| ↳ blocked by this arm | 130 | 49.4% | +32.50 | 0.250 | 46.9% | 12.2 | +32.50 removed | random keeps a WORSE netR in 21.4% of draws |
| A3 + cap + universe | 131 | 49.8% | +49.50 | +0.378 | 49.6% | 13.8 | -35.52 | 74.2% |
| ↳ blocked by this arm | 130 | 49.4% | +32.50 | 0.250 | 46.9% | 12.2 | +32.50 removed | random keeps a WORSE netR in 25.8% of draws |

**Reading.** A constraint earns its place only if deleting the same number of trades at random does at least as well. Percentile is the arm's netR among 2000 volume-matched random deletions: a low percentile means the arm's own selection is worse than chance, a high one means it kept better-than-random trades.

**Cap sweep on live's own universe** — same replay, cap varied from the live default 3 to the UI ceiling 20:

| cap | kept | netR | R/t | WR | maxDD | blocked (n / netR / R/t) | random-control percentile |
|---|---|---|---|---|---|---|---|
| 3 | 82 | +31.32 | 0.382 | 50.0% | 9.8 | 51 / +21.19 / 0.416 | 45.5% |
| 5 | 116 | +39.36 | 0.339 | 49.1% | 14.5 | 17 / +13.15 / 0.774 | 13.7% |
| 7 ← live | 131 | +49.50 | 0.378 | 49.6% | 13.8 | 2 / +3.01 / 1.507 | 17.9% |
| 10 | 133 | +52.51 | 0.395 | 50.4% | 13.8 | 0 / +0.00 / — | — |
| 15 | 133 | +52.51 | 0.395 | 50.4% | 13.8 | 0 / +0.00 / — | — |
| 20 | 133 | +52.51 | 0.395 | 50.4% | 13.8 | 0 / +0.00 / — | — |

## 5. The number the question turns on

Holding the live book's own payoff (avg win 1.80R, avg loss -1.024R, breakeven WR 36.3%) and substituting the paper in-window LONG hit rate (48.7%):

> live at its own WR: **0.87R** · live at paper's WR: **37.17R** over 115 trades.

So 36.3R of the live book's shortfall is a **hit-rate** deficit, not a payoff, fee or sizing deficit: identical brackets, 12.1 points fewer winners.

