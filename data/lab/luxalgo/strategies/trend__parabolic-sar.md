---
strategy_name: "Parabolic SAR"
slug: "parabolic-sar"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/parabolic-sar/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Parabolic SAR

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/parabolic-sar/
- **Family:** trend
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | Parabolic SAR Oscillator |
| Parameters | not specified |

## Entry Rules

**Long:**
- As an always-in stop-and-reverse system, flipping long and short on every touch; usually only viable with a regime filter screening out ranges.

**Short:**
- As an always-in stop-and-reverse system, flipping long and short on every touch; usually only viable with a regime filter screening out ranges.

## Exit Rules

**Long:**
- As a trailing stop for open positions, its original job: the dot is the exit level, and it only ratchets in the trade's favor. The broader trailing method taxonomy shows where it sits among alternatives.
- As an always-in stop-and-reverse system, flipping long and short on every touch; usually only viable with a regime filter screening out ranges.
- As a time-based tightening template: the SAR keeps stepping toward price every bar even when no new extreme prints, so it closes out stalls sooner than fixed-distance volatility stops, which suits traders who want stagnant trades closed.

**Short:**
- As an always-in stop-and-reverse system, flipping long and short on every touch; usually only viable with a regime filter screening out ranges.

## Risk Management

- **Stop Loss:**
- As a trailing stop for open positions, its original job: the dot is the exit level, and it only ratchets in the trade's favor. The broader trailing method taxonomy shows where it sits among alternatives.
- As an always-in stop-and-reverse system, flipping long and short on every touch; usually only viable with a regime filter screening out ranges.
- **Take Profit:**
not specified
- **Trade Management:**
- As a trailing stop for open positions, its original job: the dot is the exit level, and it only ratchets in the trade's favor. The broader trailing method taxonomy shows where it sits among alternatives.
- As a time-based tightening template: the SAR keeps stepping toward price every bar even when no new extreme prints, so it closes out stalls sooner than fixed-distance volatility stops, which suits traders who want stagnant trades closed.
- **Position Sizing:**
not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the traded timeframe; volume where referenced.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14) (fallback where source silent)
- Take Profit: 2 x risk (assumed)
- Position Sizing: 1% account risk per trade (assumed)
- Fees/Slippage: 0.05% per side (assumed)

## Extraction Notes
- Fields marked "not specified" (asset class, timeframe, indicator parameters, session filter, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No timeframe stated; Backtest Assumptions default to 1H.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: parabolic-sar-oscillator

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
