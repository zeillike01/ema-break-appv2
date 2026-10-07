# Strengths & Weaknesses (Phase 2, 1H)

Window 2026-07-15 -> 2026-09-12, 28 coins, fees+slippage 0.05%/side, 1% risk/trade.

## 5a. Per-strategy profiles

### macd (momentum) — Fragile
- Avg return/coin: -7.98% · trades: 1700 · worst-coin DD: 22.0% · avg Sharpe: -2.56
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: trend_up (ret -332.2%, WR 29.2%, n=322)
- Best coin: HYPE (Sharpe 2.439) · Worst: BTC (Sharpe -8.361)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility

### rsi-range-rules (momentum) — Regime-dependent
- Avg return/coin: -2.12% · trades: 547 · worst-coin DD: 12.6% · avg Sharpe: -0.98
- Best regime: neutral (ret 60.4%, WR 38.1%, n=333) · Worst: trend_up (ret -12.0%, WR 21.1%, n=19)
- Best coin: TIA (Sharpe 2.844) · Worst: INJ (Sharpe -5.881)
- Strengths: holds up while ranging; contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in high volatility

### overbought-oversold (momentum) — Fragile
- Avg return/coin: 0.23% · trades: 84 · worst-coin DD: 4.6% · avg Sharpe: -0.34
- Best regime: neutral (ret 17.6%, WR 55.0%, n=40) · Worst: ranging (ret -11.6%, WR 40.5%, n=42)
- Best coin: WIF (Sharpe 5.067) · Worst: ARB (Sharpe -5.476)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (84 trades stack-wide)

### inverse-head-and-shoulders (patterns) — Robust
- Avg return/coin: 0.17% · trades: 133 · worst-coin DD: 4.3% · avg Sharpe: -0.41
- Best regime: ranging (ret 44.1%, WR 35.5%, n=62) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: TIA (Sharpe 3.975) · Worst: WIF (Sharpe -5.824)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility

### butterfly (elliott-harmonics) — Regime-dependent
- Avg return/coin: -0.38% · trades: 66 · worst-coin DD: 4.6% · avg Sharpe: -0.71
- Best regime: ranging (ret 5.1%, WR 37.9%, n=29) · Worst: neutral (ret -3.5%, WR 36.8%, n=19)
- Best coin: SUI (Sharpe 3.99) · Worst: WLD (Sharpe -5.48)
- Strengths: earns in trending-up markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility; thin sample (66 trades stack-wide)

### rsi-failure-swing (momentum) — Fragile
- Avg return/coin: -4.16% · trades: 302 · worst-coin DD: 14.7% · avg Sharpe: -2.98
- Best regime: ranging (ret 0.0%, WR —%, n=0) · Worst: trend_up (ret -129.6%, WR 25.7%, n=148)
- Best coin: AVAX (Sharpe 2.58) · Worst: INJ (Sharpe -7.312)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility

### wave-trend-oscillator (momentum) — Fragile
- Avg return/coin: -7.45% · trades: 711 · worst-coin DD: 17.4% · avg Sharpe: -3.65
- Best regime: neutral (ret 33.4%, WR 46.5%, n=99) · Worst: trend_up (ret -279.3%, WR 30.7%, n=290)
- Best coin: PENDLE (Sharpe 1.346) · Worst: XRP (Sharpe -7.816)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility

### bullish-bearish-order-block (smc-ict) — Regime-dependent
- Avg return/coin: -6.24% · trades: 1031 · worst-coin DD: 21.5% · avg Sharpe: -2.13
- Best regime: trend_up (ret 74.3%, WR 40.5%, n=247) · Worst: neutral (ret -52.8%, WR 29.3%, n=259)
- Best coin: ZEC (Sharpe 4.019) · Worst: SEI (Sharpe -5.76)
- Strengths: earns in trending-up markets; holds up while ranging
- Weaknesses: bleeds in high volatility

### band-walk (volatility) — Robust
- Avg return/coin: 7.40% · trades: 406 · worst-coin DD: 11.7% · avg Sharpe: 0.18
- Best regime: trend_up (ret 218.1%, WR 25.2%, n=119) · Worst: trend_down (ret -76.1%, WR 15.7%, n=83)
- Best coin: ZEC (Sharpe 4.398) · Worst: PENDLE (Sharpe -8.181)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### fvg-behavior-rules (smc-ict) — Regime-dependent
- Avg return/coin: -4.27% · trades: 795 · worst-coin DD: 20.6% · avg Sharpe: -1.64
- Best regime: trend_up (ret 108.6%, WR 41.7%, n=266) · Worst: trend_down (ret -43.2%, WR 26.1%, n=188)
- Best coin: ZEC (Sharpe 4.622) · Worst: PYTH (Sharpe -6.747)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### break-of-structure (market-structure) — Regime-dependent
- Avg return/coin: -10.88% · trades: 2624 · worst-coin DD: 34.6% · avg Sharpe: -2.57
- Best regime: trend_up (ret 508.0%, WR 42.9%, n=541) · Worst: neutral (ret -220.2%, WR 27.7%, n=746)
- Best coin: PONS (Sharpe 4.383) · Worst: SEI (Sharpe -8.407)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 35%)

### wolfe-waves (patterns) — Robust
- Avg return/coin: 1.96% · trades: 414 · worst-coin DD: 7.3% · avg Sharpe: 0.86
- Best regime: ranging (ret 118.9%, WR 46.4%, n=168) · Worst: high_vol (ret -7.7%, WR 66.7%, n=3)
- Best coin: RENDER (Sharpe 4.328) · Worst: SEI (Sharpe -4.671)
- Strengths: earns in trending-up markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility

### breaker-block (smc-ict) — Fragile
- Avg return/coin: -25.47% · trades: 4637 · worst-coin DD: 50.4% · avg Sharpe: -5.43
- Best regime: trend_up (ret 414.8%, WR 41.8%, n=862) · Worst: trend_down (ret -129.5%, WR 23.7%, n=834)
- Best coin: ZEC (Sharpe 2.866) · Worst: RENDER (Sharpe -11.65)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 50%)

### wyckoff-accumulation-schematic (wyckoff) — Fragile
- Avg return/coin: -0.81% · trades: 41 · worst-coin DD: 3.6% · avg Sharpe: -1.44
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: ranging (ret -13.9%, WR 30.6%, n=36)
- Best coin: RENDER (Sharpe 3.557) · Worst: WIF (Sharpe -4.743)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (41 trades stack-wide)

### supply-and-demand-zones (levels) — Fragile
- Avg return/coin: -8.24% · trades: 994 · worst-coin DD: 24.4% · avg Sharpe: -3.44
- Best regime: trend_up (ret 14.2%, WR 24.4%, n=168) · Worst: ranging (ret -19.5%, WR 28.4%, n=486)
- Best coin: PONS (Sharpe 1.484) · Worst: BTC (Sharpe -10.656)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility

### donchian-channels (volatility) — Regime-dependent
- Avg return/coin: -21.54% · trades: 2387 · worst-coin DD: 46.3% · avg Sharpe: -4.61
- Best regime: ranging (ret 96.7%, WR 25.2%, n=576) · Worst: trend_up (ret -282.8%, WR 19.0%, n=553)
- Best coin: HYPE (Sharpe 0.332) · Worst: APT (Sharpe -10.691)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility; deep drawdowns (worst 46%)

### elder-impulse-system (momentum) — Fragile
- Avg return/coin: -37.41% · trades: 7495 · worst-coin DD: 54.8% · avg Sharpe: -9.65
- Best regime: trend_up (ret 42.9%, WR 26.3%, n=1183) · Worst: ranging (ret -275.2%, WR 22.5%, n=3082)
- Best coin: PONS (Sharpe -2.352) · Worst: SEI (Sharpe -17.284)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 55%)

### pin-bar (patterns) — Fragile
- Avg return/coin: -18.10% · trades: 1898 · worst-coin DD: 34.4% · avg Sharpe: -5.46
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: ranging (ret -107.1%, WR 27.0%, n=673)
- Best coin: TIA (Sharpe -0.218) · Worst: DOT (Sharpe -11.894)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 34%)

### elder-safezone-stop (risk-exits) — Robust
- Avg return/coin: 4.09% · trades: 988 · worst-coin DD: 19.9% · avg Sharpe: 0.05
- Best regime: ranging (ret 319.8%, WR 28.6%, n=409) · Worst: trend_down (ret -62.0%, WR 19.0%, n=79)
- Best coin: PUMP (Sharpe 3.473) · Worst: AVAX (Sharpe -4.447)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### optimal-trade-entry (smc-ict) — Regime-dependent
- Avg return/coin: -13.50% · trades: 1484 · worst-coin DD: 32.7% · avg Sharpe: -4.72
- Best regime: trend_up (ret 14.5%, WR 33.9%, n=62) · Worst: neutral (ret -93.2%, WR 28.2%, n=478)
- Best coin: INJ (Sharpe 2.688) · Worst: DOT (Sharpe -11.327)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 33%)

### gap-and-go (patterns) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: XRP (Sharpe 0) · Worst: HYPE (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### inside-bar (patterns) — Fragile
- Avg return/coin: -18.30% · trades: 2147 · worst-coin DD: 37.6% · avg Sharpe: -5.22
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: trend_up (ret -70.9%, WR 30.1%, n=396)
- Best coin: TIA (Sharpe 0.589) · Worst: BTC (Sharpe -12.438)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 38%)

### spring (wyckoff) — Fragile
- Avg return/coin: -0.43% · trades: 41 · worst-coin DD: 4.5% · avg Sharpe: -0.66
- Best regime: ranging (ret 5.9%, WR 32.1%, n=28) · Worst: neutral (ret -0.6%, WR 40.0%, n=10)
- Best coin: SOL (Sharpe 2.737) · Worst: WIF (Sharpe -4.281)
- Strengths: holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: loses in both trend directions; thin sample (41 trades stack-wide)

### cup-and-handle (patterns) — Robust
- Avg return/coin: 0.91% · trades: 207 · worst-coin DD: 7.0% · avg Sharpe: -0.12
- Best regime: trend_up (ret 86.4%, WR 39.3%, n=122) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: ARB (Sharpe 4.673) · Worst: HYPE (Sharpe -7.489)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### supertrend (trend) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: SUI (Sharpe 0) · Worst: DOGE (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### stochastic-pop (momentum) — Regime-dependent
- Avg return/coin: -9.37% · trades: 2175 · worst-coin DD: 26.9% · avg Sharpe: -4.17
- Best regime: trend_up (ret 206.4%, WR 35.2%, n=662) · Worst: neutral (ret -192.2%, WR 19.9%, n=873)
- Best coin: DOGE (Sharpe 2.073) · Worst: ONDO (Sharpe -14.546)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### stochastic-rsi (momentum) — Regime-dependent
- Avg return/coin: -1.61% · trades: 1029 · worst-coin DD: 13.7% · avg Sharpe: -0.61
- Best regime: trend_up (ret 219.4%, WR 51.7%, n=259) · Worst: neutral (ret -20.8%, WR 47.0%, n=362)
- Best coin: FARTCOIN (Sharpe 4.311) · Worst: AVAX (Sharpe -4.083)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility

### gann-hilo-activator (trend) — Fragile
- Avg return/coin: -26.19% · trades: 5354 · worst-coin DD: 51.7% · avg Sharpe: -4.42
- Best regime: trend_up (ret 27.5%, WR 20.8%, n=797) · Worst: trend_down (ret -264.8%, WR 15.6%, n=825)
- Best coin: ZEC (Sharpe 1.808) · Worst: RENDER (Sharpe -12.718)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 52%)

### moving-average-crossovers (trend) — Robust
- Avg return/coin: 12.19% · trades: 652 · worst-coin DD: 29.3% · avg Sharpe: 0.55
- Best regime: ranging (ret 1166.0%, WR 23.2%, n=327) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: ADA (Sharpe 4.547) · Worst: ETH (Sharpe -15.006)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### double-top-bottom (patterns) — Regime-dependent
- Avg return/coin: -21.47% · trades: 1999 · worst-coin DD: 43.0% · avg Sharpe: -6.02
- Best regime: trend_up (ret 49.1%, WR 36.7%, n=281) · Worst: ranging (ret -214.3%, WR 23.7%, n=773)
- Best coin: ZEC (Sharpe -0.09) · Worst: RENDER (Sharpe -11.98)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 43%)

### potential-reversal-zone (elliott-harmonics) — Regime-dependent
- Avg return/coin: -11.33% · trades: 1459 · worst-coin DD: 22.7% · avg Sharpe: -3.80
- Best regime: ranging (ret 36.1%, WR 29.8%, n=584) · Worst: trend_up (ret -135.1%, WR 21.9%, n=215)
- Best coin: TIA (Sharpe 1.768) · Worst: BTC (Sharpe -9.666)
- Strengths: holds up while ranging
- Weaknesses: loses in both trend directions; bleeds in high volatility

### pullback (trend) — Regime-dependent
- Avg return/coin: -6.08% · trades: 1728 · worst-coin DD: 21.6% · avg Sharpe: -2.12
- Best regime: trend_up (ret 229.5%, WR 37.2%, n=387) · Worst: neutral (ret -83.1%, WR 22.4%, n=424)
- Best coin: PUMP (Sharpe 2.207) · Worst: SEI (Sharpe -8.108)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### central-pivot-range (levels) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: BTC (Sharpe 0) · Worst: TAO (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### waddah-attar-explosion (volatility) — Regime-dependent
- Avg return/coin: -1.29% · trades: 132 · worst-coin DD: 25.8% · avg Sharpe: -0.49
- Best regime: trend_up (ret 8.9%, WR 47.1%, n=17) · Worst: neutral (ret -22.6%, WR 23.1%, n=39)
- Best coin: TIA (Sharpe 0) · Worst: ETH (Sharpe -9.355)
- Strengths: earns in trending-up markets; earns in trending-down markets
- Weaknesses: bleeds in ranges; bleeds in high volatility

### morning-star (patterns) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: AVAX (Sharpe 0) · Worst: RENDER (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### shark (elliott-harmonics) — Regime-dependent
- Avg return/coin: -0.69% · trades: 393 · worst-coin DD: 18.0% · avg Sharpe: -0.55
- Best regime: trend_up (ret 63.4%, WR 47.7%, n=44) · Worst: high_vol (ret -5.2%, WR 33.3%, n=6)
- Best coin: PONS (Sharpe 5.278) · Worst: ETH (Sharpe -9.264)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging
- Weaknesses: bleeds in high volatility

### bull-bear-flag (patterns) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: SEI (Sharpe 0) · Worst: ONDO (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### volatility-stop (risk-exits) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: JASMY (Sharpe 0) · Worst: AVAX (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### connors-rsi (momentum) — Fragile
- Avg return/coin: -0.68% · trades: 64 · worst-coin DD: 5.6% · avg Sharpe: -1.30
- Best regime: trend_up (ret 1.5%, WR 33.3%, n=3) · Worst: ranging (ret -21.8%, WR 26.1%, n=23)
- Best coin: TIA (Sharpe 3.332) · Worst: ARB (Sharpe -5.478)
- Strengths: earns in trending-up markets; contained drawdowns
- Weaknesses: bleeds in ranges; bleeds in high volatility; thin sample (64 trades stack-wide)

### vwap-mean-reversion-vs-trend-regimes (volume-orderflow) — Regime-dependent
- Avg return/coin: -10.76% · trades: 1589 · worst-coin DD: 32.2% · avg Sharpe: -3.32
- Best regime: trend_up (ret 226.1%, WR 40.8%, n=392) · Worst: neutral (ret -64.3%, WR 38.4%, n=555)
- Best coin: PONS (Sharpe 3.366) · Worst: BTC (Sharpe -11.762)
- Strengths: earns in trending-up markets; holds up while ranging
- Weaknesses: bleeds in high volatility; deep drawdowns (worst 32%)

### rising-falling-wedge (patterns) — Regime-dependent
- Avg return/coin: -2.87% · trades: 190 · worst-coin DD: 8.2% · avg Sharpe: -2.70
- Best regime: trend_up (ret 4.9%, WR 36.0%, n=25) · Worst: ranging (ret -56.2%, WR 17.2%, n=87)
- Best coin: PYTH (Sharpe 2.933) · Worst: SUI (Sharpe -7.054)
- Strengths: earns in trending-up markets; contained drawdowns
- Weaknesses: bleeds in ranges; bleeds in high volatility

### abcd (elliott-harmonics) — Robust
- Avg return/coin: 0.52% · trades: 537 · worst-coin DD: 12.6% · avg Sharpe: 0.02
- Best regime: ranging (ret 76.3%, WR 42.0%, n=226) · Worst: trend_down (ret -2.9%, WR 45.0%, n=60)
- Best coin: ONDO (Sharpe 4.363) · Worst: SOL (Sharpe -9.285)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars; contained drawdowns
- Weaknesses: none identified

### opening-range-and-orb (time-seasonality) — Fragile
- Avg return/coin: -10.06% · trades: 1013 · worst-coin DD: 24.6% · avg Sharpe: -3.92
- Best regime: high_vol (ret 2.3%, WR 43.5%, n=23) · Worst: ranging (ret -58.6%, WR 28.0%, n=346)
- Best coin: LINK (Sharpe 1.543) · Worst: SEI (Sharpe -9.77)
- Strengths: survives high-volatility bars
- Weaknesses: loses in both trend directions; bleeds in ranges

### change-of-character (market-structure) — Regime-dependent
- Avg return/coin: -6.64% · trades: 1350 · worst-coin DD: 36.4% · avg Sharpe: -2.16
- Best regime: trend_up (ret 79.5%, WR 37.5%, n=200) · Worst: neutral (ret -97.5%, WR 28.6%, n=468)
- Best coin: INJ (Sharpe 3.455) · Worst: SEI (Sharpe -12.423)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars
- Weaknesses: deep drawdowns (worst 36%)

### chandelier-stop (trend) — Fragile
- Avg return/coin: -0.65% · trades: 784 · worst-coin DD: 12.7% · avg Sharpe: -1.96
- Best regime: high_vol (ret 32.8%, WR 63.6%, n=22) · Worst: ranging (ret -78.2%, WR 28.5%, n=365)
- Best coin: DOT (Sharpe 3.037) · Worst: PENDLE (Sharpe -9.199)
- Strengths: survives high-volatility bars; contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges

### role-reversal (levels) — Fragile
- Avg return/coin: -12.50% · trades: 1801 · worst-coin DD: 29.2% · avg Sharpe: -3.38
- Best regime: trend_up (ret 182.8%, WR 37.7%, n=504) · Worst: neutral (ret -145.7%, WR 28.0%, n=522)
- Best coin: LINK (Sharpe 2.181) · Worst: BTC (Sharpe -7.404)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility

### swing-failure-pattern (market-structure) — Regime-dependent
- Avg return/coin: -3.89% · trades: 438 · worst-coin DD: 12.1% · avg Sharpe: -2.50
- Best regime: trend_up (ret 26.4%, WR 31.5%, n=54) · Worst: ranging (ret -44.7%, WR 21.6%, n=204)
- Best coin: TAO (Sharpe 3.436) · Worst: ETH (Sharpe -7.336)
- Strengths: earns in trending-up markets; survives high-volatility bars; contained drawdowns
- Weaknesses: bleeds in ranges

### retest (trend) — Fragile
- Avg return/coin: -10.52% · trades: 1404 · worst-coin DD: 26.4% · avg Sharpe: -3.17
- Best regime: trend_up (ret 149.2%, WR 39.4%, n=383) · Worst: neutral (ret -133.1%, WR 27.4%, n=452)
- Best coin: ZEC (Sharpe 2.868) · Worst: BTC (Sharpe -8.598)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility

### pattern-invalidation-stop (risk-exits) — Fragile
- Avg return/coin: -12.97% · trades: 1764 · worst-coin DD: 28.8% · avg Sharpe: -3.51
- Best regime: trend_up (ret 120.5%, WR 39.2%, n=390) · Worst: neutral (ret -145.6%, WR 28.4%, n=532)
- Best coin: WLD (Sharpe 3.312) · Worst: AVAX (Sharpe -8.575)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility

### ttm-squeeze (volatility) — Regime-dependent
- Avg return/coin: -5.93% · trades: 1069 · worst-coin DD: 18.6% · avg Sharpe: -2.44
- Best regime: trend_up (ret 51.8%, WR 37.6%, n=157) · Worst: ranging (ret -58.0%, WR 27.8%, n=334)
- Best coin: APT (Sharpe 2.45) · Worst: BTC (Sharpe -7.345)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### fair-value-gap (smc-ict) — Regime-dependent
- Avg return/coin: -5.71% · trades: 1411 · worst-coin DD: 26.0% · avg Sharpe: -1.64
- Best regime: trend_up (ret 122.2%, WR 40.9%, n=347) · Worst: neutral (ret -22.2%, WR 34.0%, n=312)
- Best coin: WLD (Sharpe 3.401) · Worst: ETH (Sharpe -7.789)
- Strengths: earns in trending-up markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### keltner-channels (volatility) — Regime-dependent
- Avg return/coin: 9.74% · trades: 537 · worst-coin DD: 15.1% · avg Sharpe: 0.87
- Best regime: trend_up (ret 549.3%, WR 36.4%, n=151) · Worst: trend_down (ret -53.8%, WR 24.4%, n=127)
- Best coin: DOT (Sharpe 3.336) · Worst: ONDO (Sharpe -4.25)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### hikkake (patterns) — Regime-dependent
- Avg return/coin: -4.92% · trades: 622 · worst-coin DD: 15.8% · avg Sharpe: -2.49
- Best regime: trend_up (ret 6.4%, WR 33.6%, n=113) · Worst: neutral (ret -15.7%, WR 24.4%, n=176)
- Best coin: SUI (Sharpe 2.541) · Worst: APT (Sharpe -7.468)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### bat (elliott-harmonics) — Fragile
- Avg return/coin: -0.21% · trades: 36 · worst-coin DD: 3.3% · avg Sharpe: -0.37
- Best regime: trend_up (ret 5.1%, WR 100.0%, n=3) · Worst: neutral (ret -2.1%, WR 36.4%, n=11)
- Best coin: BTC (Sharpe 4.626) · Worst: TAO (Sharpe -4.744)
- Strengths: earns in trending-up markets; contained drawdowns
- Weaknesses: bleeds in ranges; bleeds in high volatility; thin sample (36 trades stack-wide)

### session-vwap (volume-orderflow) — Fragile
- Avg return/coin: -47.30% · trades: 6867 · worst-coin DD: 63.4% · avg Sharpe: -11.00
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: ranging (ret -226.4%, WR 22.5%, n=2675)
- Best coin: PONS (Sharpe -0.47) · Worst: BTC (Sharpe -17.792)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 63%)

### donchian-trend-rules (trend) — Robust
- Avg return/coin: 8.32% · trades: 226 · worst-coin DD: 14.9% · avg Sharpe: -1.04
- Best regime: trend_up (ret 1239.9%, WR 19.6%, n=46) · Worst: ranging (ret -102.3%, WR 5.0%, n=60)
- Best coin: PUMP (Sharpe 2.737) · Worst: ONDO (Sharpe -9.88)
- Strengths: earns in trending-up markets; survives high-volatility bars; contained drawdowns
- Weaknesses: bleeds in ranges

### cypher (elliott-harmonics) — Fragile
- Avg return/coin: 0.34% · trades: 31 · worst-coin DD: 1.9% · avg Sharpe: 0.01
- Best regime: trend_up (ret 13.1%, WR 80.0%, n=5) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: WLD (Sharpe 4.745) · Worst: TAO (Sharpe -3.698)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility; thin sample (31 trades stack-wide)

### regular-bullish-bearish-divergence (momentum) — Regime-dependent
- Avg return/coin: -10.42% · trades: 1815 · worst-coin DD: 29.4% · avg Sharpe: -2.72
- Best regime: neutral (ret 114.6%, WR 37.1%, n=429) · Worst: trend_up (ret -577.4%, WR 23.6%, n=538)
- Best coin: TAO (Sharpe 2.809) · Worst: BTC (Sharpe -7.048)
- Strengths: earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### nr4-nr7-narrow-range-bars (volatility) — Fragile
- Avg return/coin: -18.02% · trades: 2376 · worst-coin DD: 41.1% · avg Sharpe: -4.83
- Best regime: trend_up (ret 15.1%, WR 32.7%, n=428) · Worst: ranging (ret -132.0%, WR 24.8%, n=859)
- Best coin: FARTCOIN (Sharpe 0.732) · Worst: HYPE (Sharpe -11.226)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 41%)

### parabolic-sar (trend) — Fragile
- Avg return/coin: -17.25% · trades: 2842 · worst-coin DD: 36.1% · avg Sharpe: -3.48
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: ranging (ret -240.4%, WR 28.0%, n=1000)
- Best coin: ZEC (Sharpe 2.577) · Worst: PYTH (Sharpe -7.656)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 36%)

### breakout-pullback-continuation (market-structure) — Fragile
- Avg return/coin: -11.31% · trades: 1627 · worst-coin DD: 25.9% · avg Sharpe: -3.14
- Best regime: trend_up (ret 127.0%, WR 37.6%, n=471) · Worst: neutral (ret -130.3%, WR 28.3%, n=506)
- Best coin: RENDER (Sharpe -0.144) · Worst: AVAX (Sharpe -7.655)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility

### head-and-shoulders (patterns) — Fragile
- Avg return/coin: -0.05% · trades: 2 · worst-coin DD: 1.1% · avg Sharpe: -0.20
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: ranging (ret -0.8%, WR 0.0%, n=2)
- Best coin: PONS (Sharpe 0) · Worst: JASMY (Sharpe -2.737)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (2 trades stack-wide)

### breakout (trend) — Regime-dependent
- Avg return/coin: -6.85% · trades: 1648 · worst-coin DD: 26.4% · avg Sharpe: -1.99
- Best regime: trend_up (ret 261.2%, WR 43.0%, n=351) · Worst: neutral (ret -151.2%, WR 28.0%, n=493)
- Best coin: INJ (Sharpe 2.35) · Worst: PENDLE (Sharpe -7.791)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### anchored-vwap (volume-orderflow) — Fragile
- Avg return/coin: -22.82% · trades: 3400 · worst-coin DD: 49.1% · avg Sharpe: -5.02
- Best regime: trend_up (ret 319.8%, WR 39.2%, n=748) · Worst: neutral (ret -123.8%, WR 27.3%, n=746)
- Best coin: PONS (Sharpe 3.663) · Worst: ETH (Sharpe -11.444)
- Strengths: earns in trending-up markets
- Weaknesses: bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 49%)

### pivot-points (levels) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: SUI (Sharpe 0) · Worst: XRP (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

### turtle-soup (market-structure) — Fragile
- Avg return/coin: -24.04% · trades: 2808 · worst-coin DD: 44.9% · avg Sharpe: -5.74
- Best regime: neutral (ret 71.5%, WR 35.1%, n=843) · Worst: trend_up (ret -326.0%, WR 23.9%, n=556)
- Best coin: TIA (Sharpe -0.564) · Worst: SOL (Sharpe -12.545)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 45%)

### upthrust (wyckoff) — Fragile
- Avg return/coin: -0.94% · trades: 70 · worst-coin DD: 3.7% · avg Sharpe: -1.43
- Best regime: trend_down (ret 0.0%, WR —%, n=0) · Worst: neutral (ret -8.1%, WR 25.0%, n=24)
- Best coin: WLD (Sharpe 3.873) · Worst: JASMY (Sharpe -4.951)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (70 trades stack-wide)

### gartley (elliott-harmonics) — Regime-dependent
- Avg return/coin: 0.44% · trades: 42 · worst-coin DD: 2.3% · avg Sharpe: 0.46
- Best regime: trend_down (ret 13.8%, WR 36.4%, n=11) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: AVAX (Sharpe 4.744) · Worst: ARB (Sharpe -3.873)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility; thin sample (42 trades stack-wide)

### halftrend (trend) — Fragile
- Avg return/coin: -14.76% · trades: 3609 · worst-coin DD: 32.5% · avg Sharpe: -3.47
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: trend_down (ret -256.1%, WR 22.6%, n=611)
- Best coin: ZEC (Sharpe 3.482) · Worst: FARTCOIN (Sharpe -8.29)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 32%)

### killzones (smc-ict) — Regime-dependent
- Avg return/coin: -5.47% · trades: 957 · worst-coin DD: 18.5% · avg Sharpe: -2.18
- Best regime: trend_up (ret 120.2%, WR 40.5%, n=163) · Worst: neutral (ret -89.9%, WR 22.8%, n=268)
- Best coin: LINK (Sharpe 2.231) · Worst: PYTH (Sharpe -9.151)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### fib-retracement (levels) — Fragile
- Avg return/coin: -24.50% · trades: 3658 · worst-coin DD: 51.2% · avg Sharpe: -5.45
- Best regime: trend_up (ret 332.3%, WR 39.6%, n=705) · Worst: neutral (ret -251.9%, WR 24.7%, n=974)
- Best coin: PONS (Sharpe 1.556) · Worst: ETH (Sharpe -13.879)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 51%)

### false-breakout (market-structure) — Fragile
- Avg return/coin: -5.67% · trades: 391 · worst-coin DD: 14.3% · avg Sharpe: -3.79
- Best regime: trend_up (ret 18.2%, WR 34.3%, n=35) · Worst: ranging (ret -37.0%, WR 35.0%, n=163)
- Best coin: PONS (Sharpe 4.426) · Worst: WIF (Sharpe -8.849)
- Strengths: earns in trending-up markets; contained drawdowns
- Weaknesses: bleeds in ranges; bleeds in high volatility

### mitigation-block (smc-ict) — Regime-dependent
- Avg return/coin: -6.31% · trades: 823 · worst-coin DD: 17.9% · avg Sharpe: -2.93
- Best regime: trend_up (ret 74.1%, WR 29.5%, n=61) · Worst: neutral (ret -141.3%, WR 21.7%, n=300)
- Best coin: ARB (Sharpe 1.721) · Worst: LINK (Sharpe -7.559)
- Strengths: earns in trending-up markets; earns in trending-down markets; survives high-volatility bars
- Weaknesses: bleeds in ranges

### rsi-2 (momentum) — Regime-dependent
- Avg return/coin: -3.67% · trades: 1645 · worst-coin DD: 19.9% · avg Sharpe: -1.83
- Best regime: neutral (ret 148.4%, WR 58.2%, n=644) · Worst: low_vol (ret 0.0%, WR —%, n=0)
- Best coin: RENDER (Sharpe 5.308) · Worst: BTC (Sharpe -10.775)
- Strengths: earns in trending-up markets; earns in trending-down markets; holds up while ranging; survives high-volatility bars
- Weaknesses: none identified

### squeeze-release-direction (volatility) — Regime-dependent
- Avg return/coin: -3.67% · trades: 793 · worst-coin DD: 13.7% · avg Sharpe: -1.70
- Best regime: trend_up (ret 69.5%, WR 40.4%, n=104) · Worst: ranging (ret -29.2%, WR 25.0%, n=268)
- Best coin: PUMP (Sharpe 3.405) · Worst: BTC (Sharpe -5.7)
- Strengths: earns in trending-up markets; survives high-volatility bars; contained drawdowns
- Weaknesses: bleeds in ranges

### golden-pocket (levels) — Regime-dependent
- Avg return/coin: -24.03% · trades: 3652 · worst-coin DD: 48.8% · avg Sharpe: -5.47
- Best regime: trend_up (ret 105.8%, WR 34.1%, n=672) · Worst: ranging (ret -141.3%, WR 26.4%, n=1333)
- Best coin: PUMP (Sharpe -0.051) · Worst: BTC (Sharpe -13.944)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 49%)

### crab (elliott-harmonics) — Fragile
- Avg return/coin: 0.16% · trades: 10 · worst-coin DD: 2.4% · avg Sharpe: 0.13
- Best regime: trend_down (ret 2.9%, WR 50.0%, n=2) · Worst: trend_up (ret -3.7%, WR 50.0%, n=4)
- Best coin: DOT (Sharpe 2.737) · Worst: ARB (Sharpe -3.873)
- Strengths: earns in trending-down markets; survives high-volatility bars; contained drawdowns
- Weaknesses: bleeds in ranges; thin sample (10 trades stack-wide)

### bollinger-band-tag-reversion (volatility) — Fragile
- Avg return/coin: -25.39% · trades: 3381 · worst-coin DD: 47.3% · avg Sharpe: -6.75
- Best regime: neutral (ret 25.6%, WR 43.1%, n=1061) · Worst: trend_up (ret -258.9%, WR 29.9%, n=569)
- Best coin: FARTCOIN (Sharpe 2.972) · Worst: SOL (Sharpe -14.432)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 47%)

### bullish-bearish-engulfing (patterns) — Fragile
- Avg return/coin: -33.19% · trades: 4370 · worst-coin DD: 53.7% · avg Sharpe: -7.26
- Best regime: low_vol (ret 0.0%, WR —%, n=0) · Worst: neutral (ret -191.7%, WR 28.0%, n=1209)
- Best coin: ARB (Sharpe -1.429) · Worst: DOGE (Sharpe -13.504)
- Strengths: none identified
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; deep drawdowns (worst 54%)

### bollinger-squeeze (volatility) — Fragile
- Avg return/coin: -0.23% · trades: 8 · worst-coin DD: 1.1% · avg Sharpe: -0.78
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: trend_down (ret -4.6%, WR 0.0%, n=3)
- Best coin: WIF (Sharpe 0) · Worst: ARB (Sharpe -2.737)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (8 trades stack-wide)

### 1-2-3-reversal (market-structure) — Regime-dependent
- Avg return/coin: -0.53% · trades: 389 · worst-coin DD: 11.0% · avg Sharpe: -0.46
- Best regime: trend_up (ret 142.1%, WR 43.8%, n=105) · Worst: neutral (ret -51.2%, WR 20.0%, n=105)
- Best coin: INJ (Sharpe 4.032) · Worst: PENDLE (Sharpe -6.499)
- Strengths: earns in trending-up markets; holds up while ranging; contained drawdowns
- Weaknesses: bleeds in high volatility

### liquidity-sweep (smc-ict) — Fragile
- Avg return/coin: -1.10% · trades: 84 · worst-coin DD: 7.0% · avg Sharpe: -1.35
- Best regime: ranging (ret 0.7%, WR 33.3%, n=27) · Worst: high_vol (ret -18.6%, WR 15.8%, n=19)
- Best coin: TAO (Sharpe 3.873) · Worst: WIF (Sharpe -7.052)
- Strengths: holds up while ranging; contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in high volatility; thin sample (84 trades stack-wide)

### silver-bullet (smc-ict) — Fragile
- Avg return/coin: -2.59% · trades: 210 · worst-coin DD: 13.6% · avg Sharpe: -2.28
- Best regime: neutral (ret 4.4%, WR 44.9%, n=69) · Worst: ranging (ret -11.6%, WR 18.2%, n=66)
- Best coin: AVAX (Sharpe 2.64) · Worst: SOL (Sharpe -8.416)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility

### stop-and-reverse (risk-exits) — Regime-dependent
- Avg return/coin: -10.49% · trades: 4132 · worst-coin DD: 42.6% · avg Sharpe: -1.98
- Best regime: neutral (ret 84.1%, WR 18.4%, n=1062) · Worst: trend_down (ret -85.3%, WR 14.9%, n=498)
- Best coin: PONS (Sharpe 1.675) · Worst: RENDER (Sharpe -11.426)
- Strengths: earns in trending-up markets; survives high-volatility bars
- Weaknesses: bleeds in ranges; deep drawdowns (worst 43%)

### evening-star (patterns) — Fragile
- Avg return/coin: 0.00% · trades: 0 · worst-coin DD: 0.0% · avg Sharpe: 0.00
- Best regime: trend_up (ret 0.0%, WR —%, n=0) · Worst: neutral (ret 0.0%, WR —%, n=0)
- Best coin: WIF (Sharpe 0) · Worst: LINK (Sharpe 0)
- Strengths: contained drawdowns
- Weaknesses: loses in both trend directions; bleeds in ranges; bleeds in high volatility; thin sample (0 trades stack-wide)

