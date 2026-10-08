---
strategy_name: "ADX-Gated Donchian Breakout"
slug: "orig-adx-donchian"
family: "original"
source_url: "original (designed from 4Y findings; see MEGA_4Y_REPORT.md Bonus §1)"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# ADX-Gated Donchian Breakout

## Source
- **Library URL:** original — no LuxAlgo source; designed from the 4Y result that donchian-trend-rules and moving-average-crossovers were top trend winners but bled in ranges.
- **Family:** original
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | crypto spot-proxy (MEXC 1H perpetuals history) |
| Timeframe | 1H |
| Indicators | Donchian 20/10, ADX14, EMA200 |
| Parameters | entry channel 20, exit channel 10, ADX > 25, EMA200 side |

## Entry Rules

**Long:**
- Close above the prior 20-bar Donchian upper band with ADX14 above 25 and price above EMA200 (breakout with confirmed trend strength).

**Short:**
- Mirrored: close below the prior 20-bar lower band with ADX14 above 25 and price below EMA200.

## Exit Rules

**Long:**
- Close below the 10-bar Donchian lower band (trend-exhaustion exit), or 2xATR(14) stop.

**Short:**
- Close above the 10-bar Donchian upper band, or 2xATR(14) stop.

## Risk Management

- **Stop Loss:**
2.0 x ATR(14) from entry.
- **Take Profit:**
Runner (99R placeholder — exits are structural, never fixed-target).
- **Trade Management:**
No pyramiding; one position at a time per asset.
- **Position Sizing:**
1% account risk per trade.

## Filters
- **Session:** not specified
- **Regime gate:** ADX > 25 + EMA200 side (built into entry — the strategy is flat outside trending regimes by construction).

## Data Requirements
OHLCV 1H bars; 250-bar warmup for EMA200/ADX.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 2.0 x ATR(14)
- Take Profit: runner (no fixed target)
- Position Sizing: 1% account risk per trade
- Fees/Slippage: 0.05% per side

## Extraction Notes
- Original strategy (Bonus §1, design #2). Rationale: the ungated Donchian/moving-average trend systems won overall but their losses concentrated in ranging bars; gating entries to ADX-confirmed trends keeps the strategy in its winning regime.
- Complements orig-range-fade (which only trades when ADX < 20 — mutually exclusive by construction): expected strength in trend_up/trend_down, expected thin sample in ranges.

## Pine Script Source (if available)
None — original; executable definition is `orig-adx-donchian` in src/lib/luxphase2/strategies4.ts.
