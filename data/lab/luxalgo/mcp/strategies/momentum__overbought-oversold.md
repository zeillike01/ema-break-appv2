---
strategy_name: "overbought/oversold"
slug: "overbought-oversold"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/overbought-oversold/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# overbought/oversold

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/overbought-oversold/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | higher-timeframe, lower timeframe, higher timeframe |
| Indicators | `parabolic-sar-oscillator`, `rsi-candlestick-oscillator`, `adaptive-bounds-rsi` |
| Parameters | Acceleration=0.01, Increment=0.02, Maximum=0.20 |

## Entry Rules

**Long:** As a pullback timer inside trends: an oversold print in an uptrend flags a dip to consider buying rather than a top to sell, which keeps oscillator signals aligned with the prevailing direction. As a strength read: some momentum systems deliberately buy the push into overbought, treating it as a momentum thrust that marks initiative, and only exit once the reading drops back out.

**Short:** As a pullback timer inside trends: an oversold print in an uptrend flags a dip to consider buying rather than a top to sell, which keeps oscillator signals aligned with the prevailing direction.

## Exit Rules

**Long:** As a strength read: some momentum systems deliberately buy the push into overbought, treating it as a momentum thrust that marks initiative, and only exit once the reading drops back out.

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
- Tier assigned by content rule: direction + explicit entry + exit; stop/target/management not documented (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// Â© LuxAlgo

//@version=6
indicator("SAR Oscillator")
//------------------------------------------------------------------------------
//Settings
//-----------------------------------------------------------------------------{
acc = input.float(0.01, 'Acceleration'
  , minval = 0
  , maxval = 1
  , step   = .01)

inc = input.float(0.02, 'Increment'
  , minval = 0
  , maxval = 1
  , step   = .01)

lim = input.float(0.20, 'Maximum'
  , minval = 0
  , maxval = 1
  , step   = .1)

//Style
np_css    = input.color(#2157f3, 'Normalized Price'
  , group = 'Colors')

sp_css    = input.color(#ffe400, 'Normalized SAR'
  , group = 'Colors')

fill_css_0 = input.color(color.new(#FF0000, 0), 'Fill Gradient'
  , inline = 'inline0'
  , group = 'Colors')

fill_css_1 = input.color(color.new(#FFFF00, 80), ''
  , inline = 'inline0'
  , group = 'Colors')

fill_css_2 = input.color(color.new(#39FF14, 0), ''
  , inline = 'inline0'
  , group = 'Colors')

//-----------------------------------------------------------------------------}
//Calculation
//-----------------------------------------------------------------------------{
var max = 0.
var min = 0.

sar = ta.sar(acc, inc, lim)
cross = ta.cross(close, sar)

max := cross ? math.max(high, sar) : math.max(high, max)
min := cross ? math.min(low, sar) : math.min(low, min)

posc = ((close - sar) / (max - min) * 100)*-1
sosc = (((sar - min) / (max - min) - .5) * -200)*-1

//-----------------------------------------------------------------------------}
//Plot
//-----------------------------------------------------------------------------{
gradient_0 = color.from_gradient(sosc, -100, 0, fill_css_0, fill_css_1)
gradient_1 = color.from_gradient(sosc, 0, 100, gradient_0, fill_css_2)

plot_0 = plot(posc, 'Normalized Price'
  , color = np_css)

plot_1 = plot(sosc, 'Normalized SAR'
  , color = sp_css)
  
plot(cross ? sosc : na, 'SAR Dots'
  , color = sosc == -100 ? fill_css_2 : fill_css_0
  , style = plot.style_circles
  , linewidth = 4)

fill(plot_0, plot_1, gradient_1)

hline(50)
hline(-50)
```
