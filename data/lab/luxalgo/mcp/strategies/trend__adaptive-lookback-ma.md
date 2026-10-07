---
strategy_name: "adaptive-lookback MA"
slug: "adaptive-lookback-ma"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/adaptive-lookback-ma/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# adaptive-lookback MA

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/adaptive-lookback-ma/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `moving-average-converging`, `machine-learning-moving-average` |
| Parameters | 100, Increment=10, 10, close |

## Entry Rules

**Long:** As a self-throttling trend filter: take longs only above the line and shorts only below it, and let the slow, flat stretches in ranges suppress the signals a fixed-length filter would keep generating. The filter is quieter in chop, not silent; ranges still produce some crossings.

**Short:** As a self-throttling trend filter: take longs only above the line and shorts only below it, and let the slow, flat stretches in ranges suppress the signals a fixed-length filter would keep generating. The filter is quieter in chop, not silent; ranges still produce some crossings.

## Exit Rules

**Long:** As the smoothing engine inside other tools: the same adapt-then-smooth recursion is routinely applied to oscillator inputs, trailing stops, and band midlines, so the downstream tool inherits the fast-in-trend, slow-in-chop behavior.

**Short:** As the smoothing engine inside other tools: the same adapt-then-smooth recursion is routinely applied to oscillator inputs, trailing stops, and band midlines, so the downstream tool inherits the fast-in-trend, slow-in-chop behavior.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** As the smoothing engine inside other tools: the same adapt-then-smooth recursion is routinely applied to oscillator inputs, trailing stops, and band midlines, so the downstream tool inherits the fast-in-trend, slow-in-chop behavior.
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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Moving Average Converging", overlay = true)
//------------------------------------------------------------------------------
//Settings
//-----------------------------------------------------------------------------{
length = input.int(100)

incr   = input.int(10, "Increment")

fast   = input.int(10)

src    = input.source(close)

//-----------------------------------------------------------------------------}
//Calculations
//-----------------------------------------------------------------------------{
var ma    = 0.
var fma   = 0.
var alpha = 0.
var k     = 1. / incr

upper = ta.highest(length)
lower = ta.lowest(length)
init_ma = ta.sma(src, length)

cross = ta.cross(src,ma)

alpha := cross ? 2. / (length + 1)
  : src > ma and upper > upper[1] ? alpha + k
  : src < ma and lower < lower[1] ? alpha + k
  : alpha

ma := nz(ma[1] + alpha[1] * (src - ma[1]), init_ma)
  
fma := nz(cross ? math.avg(src, fma[1])
  : src > ma ? math.max(src, fma[1]) + (src - fma[1]) / fast
  : math.min(src, fma[1]) + (src - fma[1]) / fast,src)

//-----------------------------------------------------------------------------}
//Plots
//-----------------------------------------------------------------------------{
css = fma > ma ? color.teal : color.red

plot0 = plot(fma, "Fast MA" 
  , color = color.new(#ff5d00, 100))

plot1 = plot(ma, "Converging MA"
  , color = css)

fill(plot0, plot1, color.new(css, 80)
  , "Fill")
  
//-----------------------------------------------------------------------------}
```
