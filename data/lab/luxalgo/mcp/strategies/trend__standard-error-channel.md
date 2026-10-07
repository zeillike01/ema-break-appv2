---
strategy_name: "standard-error channel"
slug: "standard-error-channel"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/standard-error-channel/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# standard-error channel

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/standard-error-channel/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `standard-error-bands` |
| Parameters | Length=21, SE Multiplier=2.0, Smoothing=3, Source=close |

## Entry Rules

**Long:** As a pullback map: in a rising channel, entries are hunted near the lower band or centerline rather than at the upper band, a sloped analogue of buying dips at dynamic support.

**Short:** As a pullback map: in a rising channel, entries are hunted near the lower band or centerline rather than at the upper band, a sloped analogue of buying dips at dynamic support.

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
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Standard Error Bands", "SEB", overlay = true, format = format.price)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
BULL_COLOR    = #089981 // lower band - support side of the regression channel
BEAR_COLOR    = #f23645 // upper band - resistance side of the regression channel
NEUTRAL_COLOR = #787b86 // regression midline - structure
FILL_TRANSP   = 90      // transparency of the band fills
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(21, "Length", minval = 3, group = "Settings",
  tooltip = "Number of bars used to fit the linear regression and compute its standard error")

multInput = input.float(2.0, "SE Multiplier", minval = 0, step = 0.1, group = "Settings",
  tooltip = "Multiple of the regression standard error used to offset the bands from the regression line")

smoothInput = input.int(3, "Smoothing", minval = 1, group = "Settings",
  tooltip = "Simple moving average length applied to the regression line and both bands before plotting")

srcInput = input.source(close, "Source", group = "Settings",
  tooltip = "Price series the regression is fitted to")

midColorInput = input.color(NEUTRAL_COLOR, "Regression Line", group = "Style",
  tooltip = "Color of the smoothed linear regression midline")

upperColorInput = input.color(BEAR_COLOR, "Upper Band", inline = "bands", group = "Style",
  tooltip = "Color of the upper standard error band and its fill - the resistance side of the channel")

lowerColorInput = input.color(BULL_COLOR, "Lower Band", inline = "bands", group = "Style",
  tooltip = "Color of the lower standard error band and its fill - the support side of the channel")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
mid = ta.linreg(srcInput, lengthInput, 0)

// stdev * sqrt((1 - r^2) * n / (n - 2)) is algebraically the regression standard error sqrt(SSE / (n - 2))
r = nz(ta.correlation(bar_index, srcInput, lengthInput))
se = ta.stdev(srcInput, lengthInput) * math.sqrt(math.max(1 - r * r, 0) * lengthInput / (lengthInput - 2))

upperBand = ta.sma(mid + multInput * se, smoothInput)
lowerBand = ta.sma(mid - multInput * se, smoothInput)
basis = ta.sma(mid, smoothInput)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
upperPlotId = plot(upperBand, "Upper Band", upperColorInput)
basisPlotId = plot(basis, "Basis", midColorInput)
lowerPlotId = plot(lowerBand, "Lower Band", lowerColorInput)

fill(upperPlotId, basisPlotId, color.new(upperColorInput, FILL_TRANSP), "Upper Band Fill")
fill(basisPlotId, lowerPlotId, color.new(lowerColorInput, FILL_TRANSP), "Lower Band Fill")
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
alertcondition(ta.crossover(close, upperBand), "Cross Above Upper Band", "Close crossed above the upper standard error band")
alertcondition(ta.crossunder(close, lowerBand), "Cross Below Lower Band", "Close crossed below the lower standard error band")
//----------------------------------------------------------------------------------------------------------------------}
```
