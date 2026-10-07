---
strategy_name: "Aroon"
slug: "aroon"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/aroon/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "inferred"
---

# Aroon

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/aroon/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `aroon` |
| Parameters | Length=14 |

## Entry Rules

**Long:** As a trend-onset signal: Aroon Up crossing above Aroon Down (or the oscillator crossing zero) says highs are now fresher than lows, often used as breakout confirmation.

**Short:** not specified

## Exit Rules

**Long:** As an exit tell: a line decaying from 100 while price drifts sideways says records have stopped printing, an early hint that the trend is stalling even before any reversal structure forms.

**Short:** As an exit tell: a line decaying from 100 while price drifts sideways says records have stopped printing, an early hint that the trend is stalling even before any reversal structure forms.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** - **Supertrend** (https://www.luxalgo.com/library/concept/supertrend/): Supertrend is a volatility-banded trailing state that flips on price crossing an ATR offset, built for following.
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).

## Pine Script Source (if available)
```pine
//@version=6
indicator("Aroon", "Aroon", overlay = false, format = format.percent, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
AROON_SCALE = 100.0
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(14, "Length", minval = 1, group = "Settings", tooltip = "Lookback length used to locate the highest high and lowest low.")

upColorInput   = input.color(#089981, "Aroon Up", group = "Style", tooltip = "Color of the Aroon Up line.")
downColorInput = input.color(#f23645, "Aroon Down", group = "Style", tooltip = "Color of the Aroon Down line.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
aroonUp   = AROON_SCALE * (ta.highestbars(high, lengthInput) + lengthInput) / lengthInput
aroonDown = AROON_SCALE * (ta.lowestbars(low, lengthInput) + lengthInput) / lengthInput
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(aroonUp, "Aroon Up", upColorInput)
plot(aroonDown, "Aroon Down", downColorInput)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
alertcondition(ta.crossover(aroonUp, aroonDown), "Bullish Cross", "Aroon Up crossed above Aroon Down")
alertcondition(ta.crossunder(aroonUp, aroonDown), "Bearish Cross", "Aroon Up crossed below Aroon Down")
//----------------------------------------------------------------------------------------------------------------------}
```
