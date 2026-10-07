---
strategy_name: "Ultimate Oscillator"
slug: "ultimate-oscillator"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/ultimate-oscillator/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# Ultimate Oscillator

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/ultimate-oscillator/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | intraday |
| Indicators | `ultimate-oscillator` |
| Parameters | Fast Length=7, Middle Length=14, Slow Length=28, Overbought=70, Oversold=30 |

## Entry Rules

**Long:** Through Williams's original rule: a bullish divergence whose first low prints below 30, confirmed by a break above the interim high of the divergence (mirrored above 70 for sells). The confirmation step is integral to the method, not optional.

**Short:** Through Williams's original rule: a bullish divergence whose first low prints below 30, confirmed by a break above the interim high of the divergence (mirrored above 70 for sells). The confirmation step is integral to the method, not optional.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** It is bar-based, so the 7/14/28 structure applies unchanged to intraday charts; the proportions, not clock time, are what matter. Overnight gaps feed outsized true-range and buying-pressure values into the sums at the open, so intraday users often confirm extremes against session context before trusting them.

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
indicator("Ultimate Oscillator", "UO", overlay = false, format = format.price, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
FAST_WEIGHT   = 4
MIDDLE_WEIGHT = 2
SLOW_WEIGHT   = 1
WEIGHT_SUM    = FAST_WEIGHT + MIDDLE_WEIGHT + SLOW_WEIGHT
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
fastLengthInput   = input.int(7, "Fast Length", minval = 1, group = "Settings", tooltip = "Bars in the fastest averaging window. Weighted 4 in the final blend, so it dominates the oscillator.")
middleLengthInput = input.int(14, "Middle Length", minval = 1, group = "Settings", tooltip = "Bars in the intermediate averaging window. Weighted 2 in the final blend.")
slowLengthInput   = input.int(28, "Slow Length", minval = 1, group = "Settings", tooltip = "Bars in the slowest averaging window. Weighted 1 in the final blend.")

obLevelInput = input.float(70, "Overbought", minval = 0, maxval = 100, step = 1, group = "Settings", tooltip = "Level above which the oscillator is considered overbought.")
osLevelInput = input.float(30, "Oversold", minval = 0, maxval = 100, step = 1, group = "Settings", tooltip = "Level below which the oscillator is considered oversold.")

uoColorInput    = input.color(#787b86, "Oscillator", group = "Style", tooltip = "Color of the Ultimate Oscillator line midway between the levels. The line blends toward the oversold color as it nears the oversold level and toward the overbought color as it nears the overbought level.")
levelColorInput = input.color(#787b86, "Levels", group = "Style", tooltip = "Color of the overbought and oversold levels.")
osColorInput    = input.color(#089981, "Oversold", inline = "zones", group = "Style", tooltip = "Color of the line at the oversold level and of the oversold zone shading.")
obColorInput    = input.color(#f23645, "Overbought", inline = "zones", group = "Style", tooltip = "Color of the line at the overbought level and of the overbought zone shading.")
//----------------------------------------------------------------------------------------------------------------------}
// Functions
//----------------------------------------------------------------------------------------------------------------------{
uoAverage(bpSeries, trSeries, length) =>
    bpSum = math.sum(bpSeries, length)
    trSum = math.sum(trSeries, length)
    (na(trSum) or trSum == 0) ? float(na) : bpSum / trSum
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
trueLow        = math.min(low, close[1])
buyingPressure = close - trueLow
trueRange      = math.max(high, close[1]) - trueLow

avgFast   = uoAverage(buyingPressure, trueRange, fastLengthInput)
avgMiddle = uoAverage(buyingPressure, trueRange, middleLengthInput)
avgSlow   = uoAverage(buyingPressure, trueRange, slowLengthInput)

uo = 100 * (FAST_WEIGHT * avgFast + MIDDLE_WEIGHT * avgMiddle + SLOW_WEIGHT * avgSlow) / WEIGHT_SUM
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
// State coloring across the levels - oversold color below, neutral midway, overbought color above
midLevel = (obLevelInput + osLevelInput) / 2
uoColor  = na(uo) ? uoColorInput : uo <= midLevel ? color.from_gradient(uo, osLevelInput, midLevel, osColorInput, uoColorInput) : color.from_gradient(uo, midLevel, obLevelInput, uoColorInput, obColorInput)

plot(uo, "UO", uoColor, 1)

hline(obLevelInput, "Overbought", levelColorInput, hline.style_dashed)
hline(osLevelInput, "Oversold", levelColorInput, hline.style_dashed)

// Soft zone shading - overbought zone above, oversold zone below, anchored on hidden plots
obZoneId     = plot(obLevelInput, "Overbought Zone Anchor", color(na), editable = false, display = display.none)
osZoneId     = plot(osLevelInput, "Oversold Zone Anchor", color(na), editable = false, display = display.none)
topAnchorId  = plot(100, "Top Anchor", color(na), editable = false, display = display.none)
baseAnchorId = plot(0, "Bottom Anchor", color(na), editable = false, display = display.none)

fill(obZoneId, topAnchorId, color.new(obColorInput, 91), title = "Overbought Zone")
fill(osZoneId, baseAnchorId, color.new(osColorInput, 91), title = "Oversold Zone")
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
enterObCondition = ta.crossover(uo, obLevelInput)
exitObCondition  = ta.crossunder(uo, obLevelInput)
enterOsCondition = ta.crossunder(uo, osLevelInput)
exitOsCondition  = ta.crossover(uo, osLevelInput)

alertcondition(enterObCondition, "Overbought", "Ultimate Oscillator crossed above the overbought level")
alertcondition(exitObCondition, "Overbought Exit", "Ultimate Oscillator crossed back below the overbought level")
alertcondition(enterOsCondition, "Oversold", "Ultimate Oscillator crossed below the oversold level")
alertcondition(exitOsCondition, "Oversold Exit", "Ultimate Oscillator crossed back above the oversold level")
//----------------------------------------------------------------------------------------------------------------------}
```
