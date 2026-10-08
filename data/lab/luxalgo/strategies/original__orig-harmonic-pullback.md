---
strategy_name: "Harmonic Pullback + RSI-2 Stretch"
slug: "orig-harmonic-pullback"
family: "original"
source_url: "original (designed from 4Y findings; see MEGA_4Y_REPORT.md Bonus §1)"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Harmonic Pullback + RSI-2 Stretch

## Source
- **Library URL:** original — no LuxAlgo source; designed from the 4Y result that harmonics (abcd, shark, wolfe-waves) were the only robust family while RSI-2 dip entries bled without a trend filter.
- **Family:** original
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | crypto spot-proxy (MEXC 1H perpetuals history) |
| Timeframe | 1H |
| Indicators | fractal swing markers (3/3, 3-bar confirmation lag), RSI-2, EMA200 |
| Parameters | confirmed swing within bars i-8..i-3; RSI-2 < 30 long / > 70 short; EMA200 trend side |

## Entry Rules

**Long:**
- A fractal swing low confirmed within bars i-8..i-3 (3-bar confirmation lag — no peeking), RSI-2 closes below 30, and price closes above EMA200 (pullback inside an uptrend, not a falling knife).

**Short:**
- Mirrored: fractal swing high confirmed within bars i-8..i-3, RSI-2 above 70, price below EMA200.

## Exit Rules

**Long:**
- RSI-2 closes back above 60 (stretch resolved), or 2R target, or 1.5xATR(14) stop, whichever prints first intrabar (stop takes priority).

**Short:**
- RSI-2 closes back below 40, or 2R target, or 1.5xATR(14) stop.

## Risk Management

- **Stop Loss:**
1.5 x ATR(14) from entry.
- **Take Profit:**
2 x risk (fixed).
- **Trade Management:**
No pyramiding; one position at a time per asset.
- **Position Sizing:**
1% account risk per trade.

## Filters
- **Session:** not specified
- **Regime gate:** EMA200 side + RSI-2 stretch (built into entry).

## Data Requirements
OHLCV 1H bars; 250-bar warmup for EMA200/ATR.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14)
- Take Profit: 2 x risk
- Position Sizing: 1% account risk per trade
- Fees/Slippage: 0.05% per side

## Extraction Notes
- Original strategy (Bonus §1, design #1). Rationale: keep the robust harmonic edge (structure at D) but refuse entries that chase — RSI-2 stretch plus EMA200 side restricts trades to pullbacks in the dominant direction.
- CAUSALITY AUDIT 2026-10-08: first implementation read unconfirmed swing markers (fractal needs 3 bars to confirm) — a look-ahead leak that printed a phantom +3138% avg. Fixed to confirmed swings only (bars i-8..i-3); unbiased 4Y result is -95.5% avg. The design FAILS and is reported as such.
- Complements orig-adx-donchian (trend-breakout) and orig-range-fade (range specialist): expected strength in ranging/neutral and early-trend bars, weakness in vertical V-reversals where no swing+stretch setup prints.

## Pine Script Source (if available)
None — original; executable definition is `orig-harmonic-pullback` in src/lib/luxphase2/strategies4.ts.
