---
strategy_name: "Force Index"
slug: "force-index"
family: "volume-orderflow"
source_url: "https://www.luxalgo.com/library/concept/force-index/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# Force Index

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/force-index/
- **Family:** Volume & Flow (`volume-orderflow`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | higher timeframe, higher-timeframe |
| Indicators | `force-index` |
| Parameters | Length=13 |

## Entry Rules

**Long:** Pullback entries within a trend: Elder's classic tactic buys when the 2-period Force Index dips below zero in an uptrend (a brief pause in buying pressure) and shorts pops above zero in a downtrend, with a separate trend filter deciding direction. Divergence: price printing a lower low while the 13-period Force Index makes a higher low signals fading selling force, a standard bullish divergence read that Elder emphasized.

**Short:** Pullback entries within a trend: Elder's classic tactic buys when the 2-period Force Index dips below zero in an uptrend (a brief pause in buying pressure) and shorts pops above zero in a downtrend, with a separate trend filter deciding direction. Divergence: price printing a lower low while the 13-period Force Index makes a higher low signals fading selling force, a standard bullish divergence read that Elder emphasized.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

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
indicator("Force Index", "FI", overlay = false, format = format.volume, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
BULL_COLOR    = #089981
BEAR_COLOR    = #f23645
NEUTRAL_COLOR = #787b86
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(13, "Length", minval = 1, group = "Settings", tooltip = "EMA length applied to the raw 1 bar force index, (close - close[1]) * volume. Elder used 13 for the intermediate trend and 2 for short term timing.")

fiColorInput = input.color(BULL_COLOR, "Force Index", inline = "colors", group = "Style", tooltip = "Color of the force index line while above zero (buying pressure).")
bearColorInput = input.color(BEAR_COLOR, "", inline = "colors", group = "Style", tooltip = "Color of the force index line while below zero (selling pressure).")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
rawForceIndex = ta.change(close) * volume
forceIndex    = ta.ema(rawForceIndex, lengthInput)

crossUp   = ta.crossover(forceIndex, 0)
crossDown = ta.crossunder(forceIndex, 0)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
fiColor = forceIndex >= 0 ? fiColorInput : bearColorInput

fiPlot   = plot(forceIndex, "Force Index", fiColor, 2)
zeroPlot = plot(0, "Zero Anchor", display = display.none, editable = false)
fill(fiPlot, zeroPlot, forceIndex, 0, color.new(fiColor, 60), color.new(fiColor, 100))

hline(0, "Zero Line", NEUTRAL_COLOR, hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
alertcondition(crossUp, "Bullish Zero Cross", "Force Index crossed above 0")
alertcondition(crossDown, "Bearish Zero Cross", "Force Index crossed below 0")
//----------------------------------------------------------------------------------------------------------------------}
```
