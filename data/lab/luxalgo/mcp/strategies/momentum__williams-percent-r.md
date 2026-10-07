---
strategy_name: "Williams %R"
slug: "williams-percent-r"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/williams-percent-r/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "inferred"
---

# Williams %R

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/williams-percent-r/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | higher-timeframe |
| Indicators | `williams-percent-r` |
| Parameters | Length=14, Source=close, Overbought Level=-20, Oversold Level=-80 |

## Entry Rules

**Long:** As a timing trigger inside a higher-timeframe trend filter: wait for %R to reach the oversold zone during an uptrend, then act on the hook back above -80 or a price trigger rather than the extreme reading alone.

**Short:** not specified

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
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Williams %R", "%R", overlay = false, format = format.price, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
BULL_COLOR    = #089981 // oversold side - readings at or below the oversold level
BEAR_COLOR    = #f23645 // overbought side - readings at or above the overbought level
NEUTRAL_COLOR = #787b86 // readings between the levels, and the levels themselves
LEVEL_COLOR   = NEUTRAL_COLOR

ZONE_TRANSP = 92 // transparency of the soft overbought / oversold zone shading

SCALE_TOP    = 0
SCALE_BOTTOM = -100

//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(14, "Length", minval = 1, group = "Settings", tooltip = "Lookback length of the highest high / lowest low range. 14 is the classic setting.")
srcInput = input.source(close, "Source", group = "Settings", tooltip = "Series located within the lookback range. Close is the classic choice.")
obLevelInput = input.float(-20, "Overbought Level", minval = -100, maxval = 0, step = 1, group = "Settings", tooltip = "Readings above this level are treated as overbought. Classic value is -20.")
osLevelInput = input.float(-80, "Oversold Level", minval = -100, maxval = 0, step = 1, group = "Settings", tooltip = "Readings below this level are treated as oversold. Classic value is -80.")

percentRColorInput = input.color(NEUTRAL_COLOR, "%R Line", group = "Style", tooltip = "Color of the %R line while it sits between the overbought and oversold levels. Toward either level the color blends into the overbought or oversold color.")
overboughtColorInput = input.color(BEAR_COLOR, "Overbought", inline = "zones", group = "Style", tooltip = "Color of the line and zone shading at and above the overbought level.")
oversoldColorInput = input.color(BULL_COLOR, "Oversold", inline = "zones", group = "Style", tooltip = "Color of the line and zone shading at and below the oversold level.")

//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
highestHigh = ta.highest(high, lengthInput)
lowestLow = ta.lowest(low, lengthInput)
rangeWidth = highestHigh - lowestLow

// A flat lookback range (highest high == lowest low) leaves %R undefined -> na, matching ta.wpr()
percentR = rangeWidth > 0 ? -100 * (highestHigh - srcInput) / rangeWidth : float(na)

//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
// State coloring across the levels - oversold color below the oversold level, neutral midway, overbought color above the overbought level
midLevel = (obLevelInput + osLevelInput) / 2
percentRColor = na(percentR) ? percentRColorInput : percentR <= midLevel ? color.from_gradient(percentR, osLevelInput, midLevel, oversoldColorInput, percentRColorInput) : color.from_gradient(percentR, midLevel, obLevelInput, percentRColorInput, overboughtColorInput)

plot(percentR, "%R", percentRColor, style = plot.style_linebr)

hline(obLevelInput, "Overbought Level", LEVEL_COLOR, hline.style_dashed)
hline(osLevelInput, "Oversold Level", LEVEL_COLOR, hline.style_dashed)

// Soft zone shading anchored on hidden plots - overbought zone above the overbought level, oversold zone below the oversold level
obZoneId     = plot(obLevelInput, "Overbought Zone Anchor", color(na), editable = false, display = display.none)
osZoneId     = plot(osLevelInput, "Oversold Zone Anchor", color(na), editable = false, display = display.none)
topAnchorId  = plot(SCALE_TOP, "Top Anchor", color(na), editable = false, display = display.none)
botAnchorId  = plot(SCALE_BOTTOM, "Bottom Anchor", color(na), editable = false, display = display.none)

fill(obZoneId, topAnchorId, color.new(overboughtColorInput, ZONE_TRANSP), "Overbought Zone")
fill(osZoneId, botAnchorId, color.new(oversoldColorInput, ZONE_TRANSP), "Oversold Zone")

//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
obEnter = ta.crossover(percentR, obLevelInput)
obExit = ta.crossunder(percentR, obLevelInput)
osEnter = ta.crossunder(percentR, osLevelInput)
osExit = ta.crossover(percentR, osLevelInput)

alertcondition(obEnter, "Overbought Enter", "Williams %R crossed above -20 (entered overbought)")
alertcondition(obExit, "Overbought Exit", "Williams %R crossed below -20 (exited overbought)")
alertcondition(osEnter, "Oversold Enter", "Williams %R crossed below -80 (entered oversold)")
alertcondition(osExit, "Oversold Exit", "Williams %R crossed above -80 (exited oversold)")
//----------------------------------------------------------------------------------------------------------------------}
```
