# Strengths & Weaknesses (1H)

Window 2022-08-22T07:00:00.000Z -> 2026-10-07T19:00:00.000Z, 13 coins (BTC, ETH, SOL, ADA, INJ, JASMY, AVAX, DOT, DOGE, LINK, XRP, ZEC, SHIB), fees+slippage 0.05%/side, 1% risk/trade.

## 5a. Per-strategy profiles

### macd (momentum) — Fragile
- Avg return/coin: -80.78% · trades: 25281 · worst-coin DD: 97.7% · avg Sharpe: -1.31
- Best regime: ranging (ret 975.8%, WR 31.0%, n=8639) · Worst: trend_up (ret -762.2%, WR 33.3%, n=4460)
- Best coin: XRP (Sharpe -0.576) · Worst: BTC (Sharpe -2.855)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 98%)

### rsi-range-rules (momentum) — Fragile
- Avg return/coin: -49.68% · trades: 8127 · worst-coin DD: 81.2% · avg Sharpe: -0.93
- Best regime: neutral (ret 530.8%, WR 35.3%, n=5046) · Worst: trend_down (ret -216.6%, WR 23.4%, n=406)
- Best coin: LINK (Sharpe -0.233) · Worst: ETH (Sharpe -1.959)
- Strengths: survives high-volatility bars
- Weaknesses: loses in both trend directions; bleeds in ranges; deep drawdowns (worst 81%)

### overbought-oversold (momentum) — Fragile
- Avg return/coin: -23.44% · trades: 1596 · worst-coin DD: 54.4% · avg Sharpe: -0.90
- Best regime: ranging (ret 32.8%, WR 39.2%, n=825) · Worst: neutral (ret -226.0%, WR 32.0%, n=696)
- Best coin: DOGE (Sharpe 0.235) · Worst: BTC (Sharpe -2.127)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 54%)

### rsi-failure-swing (momentum) — Fragile
- Avg return/coin: -51.40% · trades: 4743 · worst-coin DD: 76.0% · avg Sharpe: -1.35
- Best regime: high_vol (ret 147.0%, WR 35.5%, n=468) · Worst: trend_down (ret -477.0%, WR 28.7%, n=2019)
- Best coin: SHIB (Sharpe 0.177) · Worst: LINK (Sharpe -2.282)
- Strengths: survives high-volatility bars
- Weaknesses: loses in both trend directions; bleeds in ranges; deep drawdowns (worst 76%)

### orig-squeeze-expansion (original) — Fragile
- Avg return/coin: -97.20% · trades: 46599 · worst-coin DD: 99.9% · avg Sharpe: -2.47
- Best regime: ranging (ret 1254.8%, WR 27.3%, n=20463) · Worst: neutral (ret -232.5%, WR 28.0%, n=12717)
- Best coin: SOL (Sharpe -1.565) · Worst: BTC (Sharpe -4.555)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 100%)

### wave-trend-oscillator (momentum) — Fragile
- Avg return/coin: -75.79% · trades: 10836 · worst-coin DD: 92.7% · avg Sharpe: -1.98
- Best regime: neutral (ret 389.3%, WR 48.5%, n=1531) · Worst: trend_down (ret -829.6%, WR 39.9%, n=4441)
- Best coin: ZEC (Sharpe -1.168) · Worst: BTC (Sharpe -3.465)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 93%)

### band-walk (volatility) — Fragile
- Avg return/coin: -23.78% · trades: 6607 · worst-coin DD: 72.4% · avg Sharpe: -0.33
- Best regime: trend_up (ret 586.9%, WR 30.7%, n=1732) · Worst: neutral (ret -493.8%, WR 27.4%, n=2482)
- Best coin: ETH (Sharpe 0.492) · Worst: DOT (Sharpe -1.342)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 72%)

### donchian-channels (volatility) — Fragile
- Avg return/coin: -99.26% · trades: 36771 · worst-coin DD: 100.0% · avg Sharpe: -2.43
- Best regime: neutral (ret 1225.2%, WR 28.1%, n=11273) · Worst: trend_down (ret -503.9%, WR 26.2%, n=8527)
- Best coin: ADA (Sharpe -1.763) · Worst: BTC (Sharpe -3.917)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 100%)

### pin-bar (patterns) — Fragile
- Avg return/coin: -99.36% · trades: 30474 · worst-coin DD: 100.0% · avg Sharpe: -4.25
- Best regime: high_vol (ret 0.4%, WR 35.9%, n=632) · Worst: trend_up (ret -588.1%, WR 30.1%, n=5258)
- Best coin: ZEC (Sharpe -2.654) · Worst: BTC (Sharpe -7.04)
- Strengths: survives high-volatility bars
- Weaknesses: loses in both trend directions; bleeds in ranges; deep drawdowns (worst 100%)

### gap-and-go (patterns) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: XRP (Sharpe 0) · Worst: DOT (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### orig-adx-donchian (original) — Fragile
- Avg return/coin: -3.59% · trades: 546 · worst-coin DD: 59.2% · avg Sharpe: -0.66
- Best regime: trend_up (ret 492.6%, WR 1.7%, n=240) · Worst: high_vol (ret -309.8%, WR 0.0%, n=57)
- Best coin: AVAX (Sharpe 0.454) · Worst: SOL (Sharpe -3.895)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 59%)

### spring (wyckoff) — Regime-dependent
- Avg return/coin: -9.61% · trades: 666 · worst-coin DD: 20.8% · avg Sharpe: -0.53
- Best regime: high_vol (ret 10.9%, WR 44.0%, n=25) · Worst: neutral (ret -25.1%, WR 40.4%, n=193)
- Best coin: SOL (Sharpe 0.141) · Worst: JASMY (Sharpe -1.295)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### cup-and-handle (patterns) — Regime-dependent
- Avg return/coin: -9.96% · trades: 2414 · worst-coin DD: 42.1% · avg Sharpe: -0.32
- Best regime: trend_up (ret 150.7%, WR 34.3%, n=1159) · Worst: high_vol (ret -59.8%, WR 32.1%, n=296)
- Best coin: ADA (Sharpe 0.525) · Worst: DOT (Sharpe -1.079)
- Strengths: earns in trending-up markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 42%)

### bullish-bearish-order-block (smc-ict) — Fragile
- Avg return/coin: -78.47% · trades: 15388 · worst-coin DD: 96.7% · avg Sharpe: -1.65
- Best regime: high_vol (ret 394.8%, WR 41.8%, n=838) · Worst: neutral (ret -266.3%, WR 31.1%, n=4250)
- Best coin: AVAX (Sharpe -0.499) · Worst: BTC (Sharpe -2.916)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 97%)

### stochastic-pop (momentum) — Fragile
- Avg return/coin: -94.98% · trades: 33971 · worst-coin DD: 99.4% · avg Sharpe: -3.78
- Best regime: high_vol (ret 687.1%, WR 39.7%, n=1075) · Worst: neutral (ret -1706.6%, WR 23.6%, n=13405)
- Best coin: DOGE (Sharpe -2.742) · Worst: BTC (Sharpe -5.795)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 99%)

### potential-reversal-zone (elliott-harmonics) — Fragile
- Avg return/coin: -96.55% · trades: 22850 · worst-coin DD: 99.8% · avg Sharpe: -3.42
- Best regime: neutral (ret 314.5%, WR 31.3%, n=6633) · Worst: trend_down (ret -471.7%, WR 27.1%, n=4454)
- Best coin: INJ (Sharpe -2.063) · Worst: BTC (Sharpe -5.653)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 100%)

### stochastic-rsi (momentum) — Fragile
- Avg return/coin: -78.53% · trades: 16159 · worst-coin DD: 95.2% · avg Sharpe: -1.99
- Best regime: trend_up (ret 202.0%, WR 45.2%, n=3197) · Worst: neutral (ret -783.7%, WR 45.8%, n=5534)
- Best coin: ZEC (Sharpe -1.086) · Worst: BTC (Sharpe -3.63)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 95%)

### pullback (trend) — Fragile
- Avg return/coin: -88.34% · trades: 28122 · worst-coin DD: 99.2% · avg Sharpe: -2.16
- Best regime: trend_down (ret 558.3%, WR 28.9%, n=6843) · Worst: neutral (ret -691.0%, WR 25.7%, n=6885)
- Best coin: AVAX (Sharpe -1.044) · Worst: BTC (Sharpe -4.261)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 99%)

### central-pivot-range (levels) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: BTC (Sharpe 0) · Worst: AVAX (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### upthrust (wyckoff) — Regime-dependent
- Avg return/coin: -3.51% · trades: 879 · worst-coin DD: 25.5% · avg Sharpe: -0.19
- Best regime: ranging (ret 69.8%, WR 44.5%, n=623) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: ADA (Sharpe 0.901) · Worst: ETH (Sharpe -1.032)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### morning-star (patterns) — Fragile
- Avg return/coin: -0.09% · trades: 1 · worst-coin DD: 1.2% · avg Sharpe: -0.04
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: trend_down (ret -1.2%, WR 0.0%, n=1)
- Best coin: AVAX (Sharpe 0) · Worst: JASMY (Sharpe -0.469)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (1 trades stack-wide)

### false-breakout (market-structure) — Fragile
- Avg return/coin: -51.16% · trades: 5262 · worst-coin DD: 68.6% · avg Sharpe: -1.31
- Best regime: ranging (ret 78.5%, WR 42.8%, n=2315) · Worst: neutral (ret -79.2%, WR 41.8%, n=1459)
- Best coin: ZEC (Sharpe -0.503) · Worst: XRP (Sharpe -2.011)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 69%)

### elder-safezone-stop (risk-exits) — Fragile
- Avg return/coin: -56.72% · trades: 15728 · worst-coin DD: 85.4% · avg Sharpe: -0.48
- Best regime: ranging (ret 585.7%, WR 30.6%, n=6130) · Worst: neutral (ret -1548.5%, WR 27.2%, n=6132)
- Best coin: AVAX (Sharpe 0.059) · Worst: ADA (Sharpe -0.951)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 85%)

### volatility-stop (risk-exits) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: JASMY (Sharpe 0) · Worst: AVAX (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### vwap-mean-reversion-vs-trend-regimes (volume-orderflow) — Fragile
- Avg return/coin: -96.50% · trades: 24709 · worst-coin DD: 99.7% · avg Sharpe: -2.94
- Best regime: trend_down (ret 748.6%, WR 37.9%, n=6303) · Worst: neutral (ret -1126.9%, WR 36.4%, n=8554)
- Best coin: INJ (Sharpe -2.298) · Worst: BTC (Sharpe -4.896)
- Strengths: earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 100%)

### optimal-trade-entry (smc-ict) — Fragile
- Avg return/coin: -96.09% · trades: 22307 · worst-coin DD: 99.7% · avg Sharpe: -3.24
- Best regime: trend_down (ret 94.4%, WR 32.0%, n=1773) · Worst: neutral (ret -460.6%, WR 29.2%, n=8524)
- Best coin: INJ (Sharpe -2.119) · Worst: BTC (Sharpe -5.599)
- Strengths: earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### supply-and-demand-zones (levels) — Fragile
- Avg return/coin: -78.89% · trades: 12708 · worst-coin DD: 96.7% · avg Sharpe: -2.09
- Best regime: trend_down (ret 325.7%, WR 31.3%, n=2199) · Worst: neutral (ret -87.3%, WR 29.6%, n=3353)
- Best coin: DOT (Sharpe -0.882) · Worst: BTC (Sharpe -4.522)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 97%)

### orig-range-fade (original) — Fragile
- Avg return/coin: -81.46% · trades: 11532 · worst-coin DD: 97.2% · avg Sharpe: -2.60
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret -643.4%, WR 36.0%, n=1998)
- Best coin: INJ (Sharpe -1.253) · Worst: BTC (Sharpe -4.836)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 97%)

### opening-range-and-orb (time-seasonality) — Fragile
- Avg return/coin: -87.59% · trades: 16778 · worst-coin DD: 98.3% · avg Sharpe: -2.21
- Best regime: trend_down (ret 253.7%, WR 34.0%, n=3518) · Worst: neutral (ret -43.0%, WR 34.5%, n=5023)
- Best coin: LINK (Sharpe -1.442) · Worst: BTC (Sharpe -4.216)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 98%)

### change-of-character (market-structure) — Fragile
- Avg return/coin: -75.49% · trades: 21441 · worst-coin DD: 97.6% · avg Sharpe: -1.37
- Best regime: ranging (ret 570.6%, WR 34.1%, n=6210) · Worst: neutral (ret -838.1%, WR 30.6%, n=6996)
- Best coin: DOT (Sharpe -0.364) · Worst: ETH (Sharpe -2.801)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 98%)

### role-reversal (levels) — Fragile
- Avg return/coin: -96.96% · trades: 27384 · worst-coin DD: 99.9% · avg Sharpe: -2.81
- Best regime: trend_down (ret 549.7%, WR 33.9%, n=6646) · Worst: neutral (ret -1014.7%, WR 29.3%, n=7788)
- Best coin: INJ (Sharpe -1.601) · Worst: BTC (Sharpe -5.114)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### swing-failure-pattern (market-structure) — Fragile
- Avg return/coin: -52.38% · trades: 6421 · worst-coin DD: 74.2% · avg Sharpe: -1.33
- Best regime: ranging (ret 219.7%, WR 28.2%, n=2812) · Worst: trend_up (ret -3.0%, WR 26.7%, n=801)
- Best coin: JASMY (Sharpe -0.54) · Worst: BTC (Sharpe -2.352)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 74%)

### rising-falling-wedge (patterns) — Robust
- Avg return/coin: 10.31% · trades: 3628 · worst-coin DD: 37.9% · avg Sharpe: 0.20
- Best regime: ranging (ret 247.8%, WR 37.4%, n=1282) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: INJ (Sharpe 1.214) · Worst: JASMY (Sharpe -0.325)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 38%)

### ttm-squeeze (volatility) — Fragile
- Avg return/coin: -75.24% · trades: 17067 · worst-coin DD: 91.1% · avg Sharpe: -1.57
- Best regime: trend_down (ret 483.0%, WR 34.7%, n=2722) · Worst: neutral (ret -717.8%, WR 30.7%, n=6470)
- Best coin: AVAX (Sharpe -0.844) · Worst: BTC (Sharpe -2.662)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 91%)

### keltner-channels (volatility) — Fragile
- Avg return/coin: -31.10% · trades: 9073 · worst-coin DD: 78.9% · avg Sharpe: -0.25
- Best regime: trend_up (ret 735.2%, WR 28.7%, n=2466) · Worst: neutral (ret -836.3%, WR 24.8%, n=3236)
- Best coin: ETH (Sharpe 0.506) · Worst: SHIB (Sharpe -1.037)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 79%)

### wyckoff-accumulation-schematic (wyckoff) — Regime-dependent
- Avg return/coin: -7.04% · trades: 688 · worst-coin DD: 21.2% · avg Sharpe: -0.43
- Best regime: high_vol (ret 19.6%, WR 38.9%, n=36) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: ZEC (Sharpe 0.633) · Worst: INJ (Sharpe -0.926)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions

### hikkake (patterns) — Fragile
- Avg return/coin: -80.28% · trades: 9879 · worst-coin DD: 94.5% · avg Sharpe: -2.21
- Best regime: high_vol (ret 98.7%, WR 45.8%, n=203) · Worst: ranging (ret -232.9%, WR 27.0%, n=3009)
- Best coin: DOT (Sharpe -1.44) · Worst: BTC (Sharpe -3.849)
- Strengths: survives high-volatility bars
- Weaknesses: loses in both trend directions; bleeds in ranges; deep drawdowns (worst 94%)

### elder-impulse-system (momentum) — Fragile
- Avg return/coin: -100.00% · trades: 113593 · worst-coin DD: 100.0% · avg Sharpe: -6.86
- Best regime: high_vol (ret 493.7%, WR 37.1%, n=1643) · Worst: neutral (ret -954.3%, WR 25.3%, n=30860)
- Best coin: SOL (Sharpe -5.381) · Worst: BTC (Sharpe -10.937)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### cypher (elliott-harmonics) — Robust
- Avg return/coin: 6.32% · trades: 479 · worst-coin DD: 12.0% · avg Sharpe: 0.34
- Best regime: neutral (ret 85.4%, WR 53.4%, n=133) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: AVAX (Sharpe 1.094) · Worst: ZEC (Sharpe -0.18)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### regular-bullish-bearish-divergence (momentum) — Fragile
- Avg return/coin: -93.69% · trades: 26775 · worst-coin DD: 98.9% · avg Sharpe: -2.02
- Best regime: neutral (ret 897.1%, WR 36.3%, n=6547) · Worst: trend_down (ret -601.5%, WR 31.3%, n=7867)
- Best coin: DOT (Sharpe -1.381) · Worst: BTC (Sharpe -3.128)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 99%)

### bull-bear-flag (patterns) — Fragile
- Avg return/coin: 0.05% · trades: 2 · worst-coin DD: 1.2% · avg Sharpe: 0.01
- Best regime: neutral (ret 2.0%, WR 50.0%, n=2) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: AVAX (Sharpe 0.149) · Worst: SHIB (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (2 trades stack-wide)

### session-vwap (volume-orderflow) — Fragile
- Avg return/coin: -100.00% · trades: 104580 · worst-coin DD: 100.0% · avg Sharpe: -7.36
- Best regime: ranging (ret 1011.9%, WR 25.4%, n=37359) · Worst: trend_up (ret -387.3%, WR 24.2%, n=16257)
- Best coin: JASMY (Sharpe -5.792) · Worst: BTC (Sharpe -13.117)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### breakout (trend) — Fragile
- Avg return/coin: -87.05% · trades: 25484 · worst-coin DD: 98.1% · avg Sharpe: -1.71
- Best regime: trend_up (ret 450.3%, WR 35.2%, n=4497) · Worst: neutral (ret -1539.3%, WR 30.0%, n=7528)
- Best coin: AVAX (Sharpe -0.811) · Worst: BTC (Sharpe -3.119)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 98%)

### anchored-vwap (volume-orderflow) — Fragile
- Avg return/coin: -99.56% · trades: 49002 · worst-coin DD: 100.0% · avg Sharpe: -3.55
- Best regime: trend_down (ret 745.2%, WR 33.6%, n=9419) · Worst: neutral (ret -765.4%, WR 29.7%, n=11662)
- Best coin: SOL (Sharpe -2.288) · Worst: BTC (Sharpe -6.311)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### turtle-soup (market-structure) — Fragile
- Avg return/coin: -99.87% · trades: 44717 · worst-coin DD: 100.0% · avg Sharpe: -3.87
- Best regime: ranging (ret 384.1%, WR 38.0%, n=11965) · Worst: trend_down (ret -735.5%, WR 33.7%, n=9507)
- Best coin: DOGE (Sharpe -2.916) · Worst: BTC (Sharpe -6.298)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### gartley (elliott-harmonics) — Robust
- Avg return/coin: 8.69% · trades: 679 · worst-coin DD: 14.0% · avg Sharpe: 0.38
- Best regime: neutral (ret 98.0%, WR 48.1%, n=189) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: AVAX (Sharpe 1.213) · Worst: BTC (Sharpe -0.343)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### parabolic-sar (trend) — Fragile
- Avg return/coin: -96.24% · trades: 43568 · worst-coin DD: 99.8% · avg Sharpe: -1.66
- Best regime: ranging (ret 1079.6%, WR 33.0%, n=14411) · Worst: trend_up (ret -607.7%, WR 31.1%, n=7484)
- Best coin: AVAX (Sharpe -0.93) · Worst: BTC (Sharpe -2.874)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### donchian-trend-rules (trend) — Fragile
- Avg return/coin: -4.53% · trades: 500 · worst-coin DD: 54.1% · avg Sharpe: -0.41
- Best regime: trend_up (ret 673.5%, WR 4.8%, n=83) · Worst: neutral (ret -589.1%, WR 0.0%, n=167)
- Best coin: DOT (Sharpe 0.407) · Worst: SOL (Sharpe -2.627)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 54%)

### breakout-pullback-continuation (market-structure) — Fragile
- Avg return/coin: -96.38% · trades: 24862 · worst-coin DD: 99.8% · avg Sharpe: -2.75
- Best regime: high_vol (ret 408.1%, WR 40.3%, n=1152) · Worst: neutral (ret -1044.8%, WR 29.5%, n=7263)
- Best coin: INJ (Sharpe -1.435) · Worst: BTC (Sharpe -4.795)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### breaker-block (smc-ict) — Fragile
- Avg return/coin: -99.99% · trades: 68976 · worst-coin DD: 100.0% · avg Sharpe: -6.05
- Best regime: trend_up (ret 521.0%, WR 34.2%, n=11392) · Worst: trend_down (ret -1523.1%, WR 26.6%, n=16725)
- Best coin: INJ (Sharpe -3.754) · Worst: BTC (Sharpe -9.366)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### bollinger-squeeze (volatility) — Regime-dependent
- Avg return/coin: -2.58% · trades: 157 · worst-coin DD: 8.9% · avg Sharpe: -0.35
- Best regime: ranging (ret 10.2%, WR 30.7%, n=88) · Worst: trend_up (ret -14.8%, WR 15.0%, n=20)
- Best coin: ADA (Sharpe 0.419) · Worst: LINK (Sharpe -0.966)
- Strengths: earns in trending-down markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility

### halftrend (trend) — Fragile
- Avg return/coin: -95.98% · trades: 55401 · worst-coin DD: 99.9% · avg Sharpe: -2.12
- Best regime: ranging (ret 1020.0%, WR 33.0%, n=18714) · Worst: trend_down (ret -478.9%, WR 32.9%, n=11644)
- Best coin: AVAX (Sharpe -1.065) · Worst: BTC (Sharpe -3.78)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### abcd (elliott-harmonics) — Robust
- Avg return/coin: 129.73% · trades: 8321 · worst-coin DD: 49.1% · avg Sharpe: 0.99
- Best regime: ranging (ret 1238.6%, WR 44.6%, n=3168) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: INJ (Sharpe 2.917) · Worst: BTC (Sharpe -0.437)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 49%)

### wolfe-waves (patterns) — Robust
- Avg return/coin: 177.45% · trades: 6818 · worst-coin DD: 31.3% · avg Sharpe: 1.55
- Best regime: ranging (ret 1315.9%, WR 42.7%, n=2644) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: DOGE (Sharpe 2.594) · Worst: BTC (Sharpe -0.18)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 31%)

### orig-psar-chandelier (original) — Fragile
- Avg return/coin: -53.57% · trades: 21684 · worst-coin DD: 92.8% · avg Sharpe: -0.59
- Best regime: ranging (ret 859.5%, WR 29.3%, n=7462) · Worst: trend_down (ret -85.2%, WR 29.2%, n=3949)
- Best coin: ETH (Sharpe 0.173) · Worst: BTC (Sharpe -1.645)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 93%)

### connors-rsi (momentum) — Regime-dependent
- Avg return/coin: -8.53% · trades: 1075 · worst-coin DD: 27.8% · avg Sharpe: -0.35
- Best regime: neutral (ret 150.2%, WR 44.2%, n=509) · Worst: trend_down (ret -39.2%, WR 28.4%, n=88)
- Best coin: DOGE (Sharpe 0.222) · Worst: BTC (Sharpe -1.18)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### golden-pocket (levels) — Fragile
- Avg return/coin: -99.95% · trades: 55842 · worst-coin DD: 100.0% · avg Sharpe: -4.74
- Best regime: trend_down (ret 207.7%, WR 30.2%, n=11191) · Worst: neutral (ret -389.5%, WR 29.4%, n=15519)
- Best coin: LINK (Sharpe -3.782) · Worst: BTC (Sharpe -8.575)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 100%)

### inside-bar (patterns) — Fragile
- Avg return/coin: -99.09% · trades: 34313 · worst-coin DD: 100.0% · avg Sharpe: -3.86
- Best regime: ranging (ret 134.7%, WR 29.7%, n=10229) · Worst: neutral (ret -685.0%, WR 30.3%, n=9842)
- Best coin: DOT (Sharpe -2.641) · Worst: BTC (Sharpe -7.33)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### orig-harmonic-pullback (original) — Fragile
- Avg return/coin: -95.46% · trades: 37545 · worst-coin DD: 99.8% · avg Sharpe: -4.61
- Best regime: trend_down (ret 388.1%, WR 56.9%, n=6641) · Worst: ranging (ret -68.3%, WR 54.7%, n=13895)
- Best coin: JASMY (Sharpe -2.398) · Worst: BTC (Sharpe -7.866)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### supertrend (trend) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: JASMY (Sharpe 0) · Worst: DOGE (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### crab (elliott-harmonics) — Robust
- Avg return/coin: 3.08% · trades: 188 · worst-coin DD: 8.9% · avg Sharpe: 0.26
- Best regime: trend_up (ret 53.7%, WR 59.6%, n=47) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: INJ (Sharpe 0.886) · Worst: SHIB (Sharpe -0.322)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### inverse-head-and-shoulders (patterns) — Robust
- Avg return/coin: 6.99% · trades: 1674 · worst-coin DD: 24.3% · avg Sharpe: 0.21
- Best regime: ranging (ret 233.3%, WR 36.2%, n=683) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: SOL (Sharpe 1.029) · Worst: XRP (Sharpe -0.737)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### nr4-nr7-narrow-range-bars (volatility) — Fragile
- Avg return/coin: -99.53% · trades: 36197 · worst-coin DD: 100.0% · avg Sharpe: -4.07
- Best regime: high_vol (ret 164.1%, WR 39.9%, n=577) · Worst: neutral (ret -486.8%, WR 29.9%, n=10473)
- Best coin: AVAX (Sharpe -2.994) · Worst: BTC (Sharpe -6.885)
- Strengths: survives high-volatility bars
- Weaknesses: loses in both trend directions; bleeds in ranges; deep drawdowns (worst 100%)

### double-top-bottom (patterns) — Fragile
- Avg return/coin: -98.28% · trades: 30545 · worst-coin DD: 100.0% · avg Sharpe: -3.23
- Best regime: trend_down (ret 290.2%, WR 33.3%, n=5851) · Worst: neutral (ret -297.7%, WR 30.7%, n=8767)
- Best coin: INJ (Sharpe -2.227) · Worst: BTC (Sharpe -5.907)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 100%)

### head-and-shoulders (patterns) — Regime-dependent
- Avg return/coin: 1.32% · trades: 40 · worst-coin DD: 4.9% · avg Sharpe: 0.12
- Best regime: neutral (ret 12.0%, WR 52.9%, n=17) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: DOGE (Sharpe 0.831) · Worst: JASMY (Sharpe -1.067)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: thin sample (40 trades stack-wide)

### moving-average-crossovers (trend) — Fragile
- Avg return/coin: 41.63% · trades: 9906 · worst-coin DD: 81.7% · avg Sharpe: 0.25
- Best regime: ranging (ret 1280.4%, WR 23.5%, n=4566) · Worst: trend_up (ret -115.1%, WR 24.0%, n=687)
- Best coin: SOL (Sharpe 0.81) · Worst: XRP (Sharpe -0.578)
- Strengths: earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 82%)

### 1-2-3-reversal (market-structure) — Robust
- Avg return/coin: 8.02% · trades: 5979 · worst-coin DD: 39.9% · avg Sharpe: 0.12
- Best regime: trend_down (ret 654.8%, WR 34.2%, n=1662) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: XRP (Sharpe 0.939) · Worst: JASMY (Sharpe -0.909)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 40%)

### waddah-attar-explosion (volatility) — Fragile
- Avg return/coin: -14.45% · trades: 3287 · worst-coin DD: 95.2% · avg Sharpe: -0.34
- Best regime: trend_down (ret 99.1%, WR 34.7%, n=424) · Worst: neutral (ret -27.4%, WR 30.4%, n=825)
- Best coin: SOL (Sharpe 0.664) · Worst: BTC (Sharpe -2.893)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 95%)

### shark (elliott-harmonics) — Robust
- Avg return/coin: 88.28% · trades: 5503 · worst-coin DD: 39.4% · avg Sharpe: 1.01
- Best regime: ranging (ret 938.8%, WR 43.2%, n=2595) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: INJ (Sharpe 2.518) · Worst: BTC (Sharpe -0.815)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 39%)

### gann-hilo-activator (trend) — Fragile
- Avg return/coin: -99.93% · trades: 81865 · worst-coin DD: 100.0% · avg Sharpe: -3.47
- Best regime: ranging (ret 1149.9%, WR 21.4%, n=32414) · Worst: trend_down (ret -901.1%, WR 21.0%, n=15991)
- Best coin: XRP (Sharpe -2.498) · Worst: BTC (Sharpe -5.401)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### silver-bullet (smc-ict) — Fragile
- Avg return/coin: -36.04% · trades: 2989 · worst-coin DD: 58.8% · avg Sharpe: -1.09
- Best regime: ranging (ret 79.3%, WR 32.8%, n=906) · Worst: trend_down (ret -140.3%, WR 27.0%, n=570)
- Best coin: XRP (Sharpe -0.335) · Worst: SOL (Sharpe -1.935)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 59%)

### fib-retracement (levels) — Fragile
- Avg return/coin: -99.90% · trades: 53712 · worst-coin DD: 100.0% · avg Sharpe: -4.14
- Best regime: trend_down (ret 833.3%, WR 33.1%, n=10186) · Worst: neutral (ret -1247.4%, WR 28.5%, n=14187)
- Best coin: SOL (Sharpe -3.014) · Worst: BTC (Sharpe -6.805)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 100%)

### rsi-2 (momentum) — Fragile
- Avg return/coin: -84.46% · trades: 25371 · worst-coin DD: 98.7% · avg Sharpe: -3.11
- Best regime: neutral (ret 581.9%, WR 55.6%, n=9850) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: INJ (Sharpe -1.473) · Worst: BTC (Sharpe -6.13)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 99%)

### retest (trend) — Fragile
- Avg return/coin: -94.78% · trades: 21386 · worst-coin DD: 99.3% · avg Sharpe: -2.54
- Best regime: trend_down (ret 337.2%, WR 34.5%, n=4953) · Worst: neutral (ret -989.7%, WR 29.3%, n=6384)
- Best coin: INJ (Sharpe -1.568) · Worst: BTC (Sharpe -4.323)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 99%)

### squeeze-release-direction (volatility) — Fragile
- Avg return/coin: -56.41% · trades: 12729 · worst-coin DD: 88.0% · avg Sharpe: -1.08
- Best regime: trend_down (ret 490.5%, WR 34.7%, n=1997) · Worst: neutral (ret -349.4%, WR 30.9%, n=4800)
- Best coin: JASMY (Sharpe -0.208) · Worst: BTC (Sharpe -2.508)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 88%)

### pattern-invalidation-stop (risk-exits) — Fragile
- Avg return/coin: -96.89% · trades: 27324 · worst-coin DD: 99.9% · avg Sharpe: -2.73
- Best regime: high_vol (ret 304.7%, WR 40.2%, n=1281) · Worst: neutral (ret -1125.1%, WR 30.7%, n=8197)
- Best coin: AVAX (Sharpe -1.245) · Worst: BTC (Sharpe -4.836)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 100%)

### bollinger-band-tag-reversion (volatility) — Fragile
- Avg return/coin: -99.92% · trades: 52369 · worst-coin DD: 100.0% · avg Sharpe: -5.29
- Best regime: ranging (ret 617.3%, WR 45.1%, n=15746) · Worst: trend_down (ret -1185.4%, WR 39.2%, n=10726)
- Best coin: INJ (Sharpe -3.305) · Worst: BTC (Sharpe -8.373)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### liquidity-sweep (smc-ict) — Regime-dependent
- Avg return/coin: -11.09% · trades: 823 · worst-coin DD: 27.1% · avg Sharpe: -0.52
- Best regime: ranging (ret 30.2%, WR 35.7%, n=308) · Worst: high_vol (ret -49.6%, WR 24.7%, n=93)
- Best coin: ADA (Sharpe 0.163) · Worst: INJ (Sharpe -1)
- Strengths: earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility

### killzones (smc-ict) — Fragile
- Avg return/coin: -79.87% · trades: 14661 · worst-coin DD: 94.2% · avg Sharpe: -1.85
- Best regime: ranging (ret 122.3%, WR 31.4%, n=4977) · Worst: neutral (ret -573.0%, WR 30.2%, n=4521)
- Best coin: DOGE (Sharpe -1.13) · Worst: ADA (Sharpe -3.136)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 94%)

### stop-and-reverse (risk-exits) — Fragile
- Avg return/coin: -97.22% · trades: 62647 · worst-coin DD: 99.9% · avg Sharpe: -2.05
- Best regime: ranging (ret 1925.5%, WR 20.4%, n=27978) · Worst: trend_up (ret -453.4%, WR 20.2%, n=7438)
- Best coin: XRP (Sharpe -1.158) · Worst: BTC (Sharpe -3.484)
- Strengths: holds up while ranging; survives high-volatility bars
- Weaknesses: loses in both trend directions; deep drawdowns (worst 100%)

### chandelier-stop (trend) — Fragile
- Avg return/coin: -38.68% · trades: 12288 · worst-coin DD: 68.4% · avg Sharpe: -0.60
- Best regime: ranging (ret 726.0%, WR 34.2%, n=5203) · Worst: neutral (ret -929.0%, WR 31.8%, n=5619)
- Best coin: AVAX (Sharpe 0.124) · Worst: DOGE (Sharpe -1.219)
- Strengths: earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 68%)

### break-of-structure (market-structure) — Fragile
- Avg return/coin: -94.80% · trades: 39746 · worst-coin DD: 99.7% · avg Sharpe: -1.93
- Best regime: ranging (ret 810.1%, WR 33.7%, n=11361) · Worst: neutral (ret -1259.6%, WR 30.6%, n=11251)
- Best coin: SOL (Sharpe -1.111) · Worst: BTC (Sharpe -3.455)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 100%)

### fvg-behavior-rules (smc-ict) — Fragile
- Avg return/coin: -76.37% · trades: 11665 · worst-coin DD: 90.8% · avg Sharpe: -1.65
- Best regime: trend_down (ret 243.5%, WR 34.8%, n=3551) · Worst: ranging (ret -141.3%, WR 31.1%, n=2093)
- Best coin: AVAX (Sharpe -0.517) · Worst: ZEC (Sharpe -2.516)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 91%)

### evening-star (patterns) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: AVAX (Sharpe 0) · Worst: LINK (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### pivot-points (levels) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: ADA (Sharpe 0) · Worst: SHIB (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### bat (elliott-harmonics) — Robust
- Avg return/coin: 3.72% · trades: 440 · worst-coin DD: 12.2% · avg Sharpe: 0.22
- Best regime: neutral (ret 82.3%, WR 48.1%, n=158) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: XRP (Sharpe 1.159) · Worst: ADA (Sharpe -0.619)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### fair-value-gap (smc-ict) — Fragile
- Avg return/coin: -91.73% · trades: 21078 · worst-coin DD: 99.1% · avg Sharpe: -2.30
- Best regime: trend_up (ret 273.6%, WR 34.1%, n=4325) · Worst: ranging (ret -77.3%, WR 31.0%, n=5909)
- Best coin: AVAX (Sharpe -1.269) · Worst: BTC (Sharpe -4.09)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 99%)

### butterfly (elliott-harmonics) — Robust
- Avg return/coin: 10.64% · trades: 815 · worst-coin DD: 21.7% · avg Sharpe: 0.39
- Best regime: ranging (ret 139.6%, WR 48.8%, n=295) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: JASMY (Sharpe 1.739) · Worst: SOL (Sharpe -0.555)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### bullish-bearish-engulfing (patterns) — Fragile
- Avg return/coin: -99.97% · trades: 66929 · worst-coin DD: 100.0% · avg Sharpe: -4.79
- Best regime: ranging (ret 563.7%, WR 29.7%, n=21460) · Worst: neutral (ret -179.2%, WR 31.1%, n=18886)
- Best coin: JASMY (Sharpe -3.26) · Worst: BTC (Sharpe -8.494)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 100%)

### mitigation-block (smc-ict) — Fragile
- Avg return/coin: -69.40% · trades: 12633 · worst-coin DD: 92.9% · avg Sharpe: -1.51
- Best regime: trend_down (ret 422.7%, WR 34.6%, n=1548) · Worst: neutral (ret -608.6%, WR 27.1%, n=4686)
- Best coin: SHIB (Sharpe -0.921) · Worst: BTC (Sharpe -3.128)
- Strengths: earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 93%)

