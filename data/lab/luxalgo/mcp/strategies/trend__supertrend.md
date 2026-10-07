---
strategy_name: "Supertrend"
slug: "supertrend"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/supertrend/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Supertrend

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/supertrend/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | higher-timeframe, 3D |
| Indicators | `supertrend-channels`, `supertrend-oscillator`, `supertrend-recovery`, `supertrend-ai-clustering`, `supertrend-polyfactor-oscillator`, `supertrend-parameter-sensitivity-3d`, `evasive-supertrend`, `knn-supertrend-horizon`, `ai-supertrend-clustering-oscillator`, `superichi`, `supertrend` |
| Parameters | 14, 2 |

## Entry Rules

**Long:** As a regime filter: take or hold longs only in the up state and shorts only in the down state, often delegating actual entries to pullbacks or breakouts that occur inside that regime.

**Short:** As a regime filter: take or hold longs only in the up state and shorts only in the down state, often delegating actual entries to pullbacks or breakouts that occur inside that regime.

## Exit Rules

**Long:** As a trailing stop: the line is a ready-made volatility stop that tightens in quiet tape and widens in fast tape, so many traders exit on the flip rather than at a fixed target. The broader trailing method taxonomy shows where it sits among the alternatives.

**Short:** As a trailing stop: the line is a ready-made volatility stop that tightens in quiet tape and widens in fast tape, so many traders exit on the flip rather than at a fixed target. The broader trailing method taxonomy shows where it sits among the alternatives.

## Risk Management

- **Stop Loss:** As a trailing stop: the line is a ready-made volatility stop that tightens in quiet tape and widens in fast tape, so many traders exit on the flip rather than at a fixed target. The broader trailing method taxonomy shows where it sits among the alternatives.
- **Take Profit:** not specified
- **Trade Management:** As a trailing stop: the line is a ready-made volatility stop that tightens in quiet tape and widens in fast tape, so many traders exit on the flip rather than at a fixed target. The broader trailing method taxonomy shows where it sits among the alternatives.
- **Position Sizing:** Two caveats: after volatile bars the line can sit far from price, making the implied risk per trade large, and a flip is only confirmed at the close, so a resting stop at the line may fill before the signal does.

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Take Profit: 2 x risk (source does not document a target)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Supertrend Channels",overlay=true,max_lines_count=500)
length = input.int(14)
mult   = input.int(2)
//------------------------------------------------------------------------------
upper = 0.,lower = 0.,os = 0,max = 0.,min = 0.

src = close
atr = ta.atr(length)*mult
up = hl2 + atr
dn = hl2 - atr
upper := src[1] < upper[1] ? math.min(up,upper[1]) : up
lower := src[1] > lower[1] ? math.max(dn,lower[1]) : dn

os := src > upper ? 1 : src < lower ? 0 : os[1]
spt = os == 1 ? lower : upper

max := ta.cross(src,spt) ? nz(math.max(max[1],src),src) : 
  os == 1 ? math.max(src,max[1]) : 
  math.min(spt,max[1])

min := ta.cross(src,spt) ? nz(math.min(min[1],src),src) : 
  os == 0 ? math.min(src,min[1]) : 
  math.max(spt,min[1])

avg = math.avg(max,min)
//------------------------------------------------------------------------------
var area_up_col  = color.new(#0cb51a,80)
var area_dn_col = color.new(#ff1100,80)

plot0 = plot(max,'Upper Channel'
  ,max != max[1] and os == 1 ? na : #0cb51a)
plot1 = plot(avg,'Average'
  ,#ff5d00)
plot2 = plot(min,'Lower Channel'
  ,min != min[1] and os == 0 ? na : #ff1100)

fill(plot0,plot1,area_up_col,'Upper Area')
fill(plot1,plot2,area_dn_col,'Lower Area')
```
