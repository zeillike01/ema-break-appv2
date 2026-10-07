---
strategy_name: "Chaikin Volatility"
slug: "chaikin-volatility"
family: "volatility"
source_url: "https://www.luxalgo.com/library/concept/chaikin-volatility/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "partial"
---

# Chaikin Volatility

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/chaikin-volatility/
- **Family:** Volatility (`volatility`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `chaikin-volatility` |
| Parameters | EMA Length=10, ROC Length=10 |

## Entry Rules

**Long:** not specified

**Short:** As an expansion alarm: a fast spike in Chaikin Volatility flags that bar ranges are blowing out, which in downtrends often coincides with capitulation-style selling and, in Chaikin's reading, can precede a bottom. It marks the environment, not the turn itself.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** A stock that gaps 3 percent overnight and then trades a tight session registers as quiet.

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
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
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Chaikin Volatility", "CHV", overlay = false, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
ACCENT_COLOR  = #ff9800 // range expansion - readings above zero, the "look here" state
NEUTRAL_COLOR = #787b86 // range contraction - readings at or below zero, and the zero line

FILL_LINE_TRANSP = 50  // gradient transparency at the line end of the fill
FILL_ZERO_TRANSP = 100 // gradient transparency at the zero end of the fill
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
emaLengthInput = input.int(10, "EMA Length", minval = 1, group = "Settings", tooltip = "Length of the exponential moving average applied to the bar high-low range")
rocLengthInput = input.int(10, "ROC Length", minval = 1, group = "Settings", tooltip = "Number of bars used for the rate of change of the smoothed high-low range")

chvColorInput       = input.color(NEUTRAL_COLOR, "CHV Color", group = "Style", tooltip = "Color of the Chaikin Volatility line")
expansionColorInput = input.color(ACCENT_COLOR, "Expansion", group = "Style", tooltip = "Line and fill color while the reading is above zero - the smoothed range is wider than it was ROC Length bars ago")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
smoothedRange = ta.ema(high - low, emaLengthInput)
priorRange = smoothedRange[rocLengthInput]

chv = priorRange == 0 ? float(na) : 100 * (smoothedRange - priorRange) / priorRange

crossUp = ta.crossover(chv, 0)
crossDown = ta.crossunder(chv, 0)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
// State coloring - expanding range lights up, contracting range stays structural grey
chvColor = chv > 0 ? expansionColorInput : chvColorInput

chvPlotId  = plot(chv, "Chaikin Volatility", chvColor)
zeroPlotId = plot(0, "Zero Anchor", color(na), editable = false, display = display.none)

// Vertical gradient fill toward the zero line, following the line color
fill(chvPlotId, zeroPlotId, math.max(chv, 0), math.min(chv, 0), chv > 0 ? color.new(chvColor, FILL_LINE_TRANSP) : color.new(chvColor, FILL_ZERO_TRANSP), chv > 0 ? color.new(chvColor, FILL_ZERO_TRANSP) : color.new(chvColor, FILL_LINE_TRANSP), title = "CHV Gradient")

hline(0, "Zero Line", color = NEUTRAL_COLOR, linestyle = hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
alertcondition(crossUp, "Zero Cross Up", "Chaikin Volatility crossed above zero")
alertcondition(crossDown, "Zero Cross Down", "Chaikin Volatility crossed below zero")
//----------------------------------------------------------------------------------------------------------------------}
```
