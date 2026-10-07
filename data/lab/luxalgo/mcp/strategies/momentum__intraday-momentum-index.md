---
strategy_name: "Intraday Momentum Index"
slug: "intraday-momentum-index"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/intraday-momentum-index/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# Intraday Momentum Index

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/intraday-momentum-index/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | Intraday, intraday, daily, weekly |
| Indicators | `intraday-momentum-index` |
| Parameters | Length=14, Overbought=70, Oversold=30, Gradient Fill=true |

## Entry Rules

**Long:** As a bias filter: the 50 midline separates buying-dominant from selling-dominant stretches, a simpler read than band touches and useful when pairing IMI with trend tools such as MACD.

**Short:** As a bias filter: the 50 midline separates buying-dominant from selling-dominant stretches, a simpler read than band touches and useful when pairing IMI with trend tools such as MACD.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** As a gap filter on RSI: when RSI is elevated mainly because of overnight gaps while IMI stays modest, the intrabar auction is not confirming the strength, and the reverse when IMI leads.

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
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Intraday Momentum Index"
  , shorttitle = "Intraday Momentum Index"
  , overlay    = false
  , format     = format.price
  , precision  = 2)
//---------------------------------------------------------------------------------------------------------------------}
// Constants
//---------------------------------------------------------------------------------------------------------------------{
MIDLINE = 50.

//---------------------------------------------------------------------------------------------------------------------}
// Settings
//---------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(14, "Length", minval = 1, group = "Settings"
  , tooltip = "Lookback window used to sum bullish and bearish candle bodies. 14 is the common default borrowed from RSI convention; shorter lookbacks produce more signals and more noise. The open-to-close bodies are measured on whatever timeframe the chart uses, so the indicator works on daily or weekly charts as well as intraday ones.")

obInput = input.float(70, "Overbought", minval = 0, maxval = 100, step = 1, group = "Settings"
  , tooltip = "Level above which sessions have persistently closed above their opens. 70 is the common default; some traders widen it to 80 on volatile symbols. Band entries are conditions rather than triggers - many practitioners wait for the reading to curl back through the band before fading it.")

osInput = input.float(30, "Oversold", minval = 0, maxval = 100, step = 1, group = "Settings"
  , tooltip = "Level below which sessions have persistently closed below their opens. 30 is the common default; some traders widen it to 20 on volatile symbols. Band entries are conditions rather than triggers - many practitioners wait for the reading to curl back through the band before fading it.")

//Style
bullColorInput = input.color(#089981, "Bullish Color", group = "Style"
  , tooltip = "Color of the oscillator line and gradient fill when the IMI is above the 50 midline, marking buyer-controlled sessions.")

bearColorInput = input.color(#f23645, "Bearish Color", group = "Style"
  , tooltip = "Color of the oscillator line and gradient fill when the IMI is at or below the 50 midline, marking seller-controlled sessions.")

levelColorInput = input.color(#787b86, "Levels Color", group = "Style"
  , tooltip = "Color of the dashed overbought/oversold levels and the dotted 50 midline.")

fillInput = input.bool(true, "Gradient Fill", group = "Style"
  , tooltip = "Fill the area between the oscillator and the 50 midline with a vertical gradient, bullish above the midline and bearish below it.")

//---------------------------------------------------------------------------------------------------------------------}
// Calculations
//---------------------------------------------------------------------------------------------------------------------{
//Intrabar open-to-close movement (candle body) - gaps do not contribute
body = close - open

//RSI template on bodies: up-bar bodies play the role of gains, down-bar bodies the role of losses
upSum = math.sum(body > 0 ? body : 0., lengthInput)
dnSum = math.sum(body < 0 ? -body : 0., lengthInput)

totalSum = upSum + dnSum

//Up-body total as a percentage of all body movement over the window, 0-100 scale
//A reading of 50 means bullish and bearish bodies balanced (also used when no body movement occurred)
imi = na(totalSum) ? na : totalSum > 0 ? 100 * upSum / totalSum : MIDLINE

//Band and midline events
obEntry = ta.crossover(imi, obInput)
obExit  = ta.crossunder(imi, obInput)
osEntry = ta.crossunder(imi, osInput)
osExit  = ta.crossover(imi, osInput)

midCrossUp = ta.crossover(imi, MIDLINE)
midCrossDn = ta.crossunder(imi, MIDLINE)

//---------------------------------------------------------------------------------------------------------------------}
// Plots
//---------------------------------------------------------------------------------------------------------------------{
imiColor = imi > MIDLINE ? bullColorInput : bearColorInput

imiPlotId = plot(imi, "IMI", imiColor)
midPlotId = plot(MIDLINE, "Midline Anchor", na, editable = false, display = display.none)

//Dashed overbought/oversold levels, dotted midline
hline(obInput, "Overbought", levelColorInput, hline.style_dashed)
hline(MIDLINE, "Midline", color.new(levelColorInput, 50), hline.style_dotted)
hline(osInput, "Oversold", levelColorInput, hline.style_dashed)

//Vertical gradient fill from the 50 midline to the oscillator value
fill(imiPlotId, midPlotId
  , top_value    = math.max(imi, MIDLINE)
  , bottom_value = math.min(imi, MIDLINE)
  , top_color    = fillInput ? (imi > MIDLINE ? color.new(bullColorInput, 50) : color.new(bearColorInput, 100)) : na
  , bottom_color = fillInput ? (imi > MIDLINE ? color.new(bullColorInput, 100) : color.new(bearColorInput, 50)) : na)

//---------------------------------------------------------------------------------------------------------------------}
// Alerts
//---------------------------------------------------------------------------------------------------------------------{
alertcondition(obEntry, "Overbought Entry", "Intraday Momentum Index crossed above its overbought level")
alertcondition(obExit, "Overbought Exit", "Intraday Momentum Index crossed back below its overbought level")
alertcondition(osEntry, "Oversold Entry", "Intraday Momentum Index crossed below its oversold level")
alertcondition(osExit, "Oversold Exit", "Intraday Momentum Index crossed back above its oversold level")
alertcondition(midCrossUp, "Bullish Midline Cross", "Intraday Momentum Index crossed above its 50 midline")
alertcondition(midCrossDn, "Bearish Midline Cross", "Intraday Momentum Index crossed below its 50 midline")

//---------------------------------------------------------------------------------------------------------------------}
```
