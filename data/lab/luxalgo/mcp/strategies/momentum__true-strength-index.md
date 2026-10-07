---
strategy_name: "True Strength Index"
slug: "true-strength-index"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/true-strength-index/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# True Strength Index

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/true-strength-index/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | intraday |
| Indicators | `true-strength-index` |
| Parameters | Long Length=25, Short Length=13, Signal Length=13 |

## Entry Rules

**Long:** As a zero-line regime filter: TSI above zero means smoothed up momentum exceeds down momentum over the lookbacks, and many systems only take longs on the positive side and shorts on the negative side.

**Short:** As a zero-line regime filter: TSI above zero means smoothed up momentum exceeds down momentum over the lookbacks, and many systems only take longs on the positive side and shorts on the negative side.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** The formula runs anywhere, but the standard 25/13 smoothing spans a lot of clock time on high timeframes and very little on fast intraday charts, where noise dominates the one-bar changes that feed it.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Trade Management: none beyond the stop and target above (source does not document management)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("True Strength Index", "TSI", overlay = false, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
longInput   = input.int(25, "Long Length",   minval = 1, group = "Settings", tooltip = "Length of the first (long) EMA applied to the 1-bar price change.")
shortInput  = input.int(13, "Short Length",  minval = 1, group = "Settings", tooltip = "Length of the second (short) EMA applied to the long-smoothed price change.")
signalInput = input.int(13, "Signal Length", minval = 1, group = "Settings", tooltip = "Length of the EMA of TSI used as the signal line.")

tsiColorInput    = input.color(#787b86, "TSI",    group = "Style", tooltip = "Color of the TSI line.")
signalColorInput = input.color(#ff9800, "Signal", group = "Style", tooltip = "Color of the signal line.")
bullColorInput   = input.color(#089981, "Bullish", inline = "state", group = "Style", tooltip = "Color of the TSI line and its gradient fill while TSI holds above zero.")
bearColorInput   = input.color(#f23645, "Bearish", inline = "state", group = "Style", tooltip = "Color of the TSI line and its gradient fill while TSI holds below zero.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
tsi        = 100 * ta.tsi(close, shortInput, longInput)
signalLine = ta.ema(tsi, signalInput)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
// State coloring - bullish above zero, bearish below, the neutral color exactly on zero
tsiColor = tsi > 0 ? bullColorInput : tsi < 0 ? bearColorInput : tsiColorInput

tsiPlotId  = plot(tsi,        "TSI",    tsiColor)
zeroPlotId = plot(0, "Zero Anchor", color(na), editable = false, display = display.none)
plot(signalLine, "Signal", signalColorInput)

// Centered gradient - fully transparent at zero, stronger toward the reading
fill(tsiPlotId, zeroPlotId, math.max(tsi, 0), math.min(tsi, 0), tsi > 0 ? color.new(tsiColor, 50) : color.new(tsiColor, 100), tsi > 0 ? color.new(tsiColor, 100) : color.new(tsiColor, 50), title = "TSI Gradient")

hline(0, "Zero Line", #787b86, hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
signalCrossUp   = ta.crossover(tsi, signalLine)
signalCrossDown = ta.crossunder(tsi, signalLine)
zeroCrossUp     = ta.crossover(tsi, 0)
zeroCrossDown   = ta.crossunder(tsi, 0)

alertcondition(signalCrossUp,   "Signal Line Cross Up",   "TSI crossed above its signal line")
alertcondition(signalCrossDown, "Signal Line Cross Down", "TSI crossed below its signal line")
alertcondition(zeroCrossUp,     "Zero Line Cross Up",     "TSI crossed above the zero line")
alertcondition(zeroCrossDown,   "Zero Line Cross Down",   "TSI crossed below the zero line")
//----------------------------------------------------------------------------------------------------------------------}
```
