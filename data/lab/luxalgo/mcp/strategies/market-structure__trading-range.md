---
strategy_name: "trading range"
slug: "trading-range"
family: "market-structure"
source_url: "https://www.luxalgo.com/library/concept/trading-range/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# trading range

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/trading-range/
- **Family:** Structure (`market-structure`)
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `range-detector`, `wave-consolidation`, `bart-pattern`, `range-sentiment-profile`, `range-intelligence-suite`, `range-average-retest-model`, `range-breakout-signals-intrabar`, `fibonacci-ranges-real-time` |
| Parameters | Minimum Range Length=20, Range Width=1., ATR Length=500 |

## Entry Rules

**Long:** Edge fading: selling tests of the range high and buying tests of the range low, targeting the midpoint or the opposite edge, with invalidation on acceptance beyond the boundary. This mean-reversion approach can win repeatedly inside the box but loses on the eventual break, so stop discipline carries the strategy.

**Short:** Edge fading: selling tests of the range high and buying tests of the range low, targeting the midpoint or the opposite edge, with invalidation on acceptance beyond the boundary. This mean-reversion approach can win repeatedly inside the box but loses on the eventual break, so stop discipline carries the strategy.

## Exit Rules

**Long:** Edge fading: selling tests of the range high and buying tests of the range low, targeting the midpoint or the opposite edge, with invalidation on acceptance beyond the boundary. This mean-reversion approach can win repeatedly inside the box but loses on the eventual break, so stop discipline carries the strategy.

**Short:** Edge fading: selling tests of the range high and buying tests of the range low, targeting the midpoint or the opposite edge, with invalidation on acceptance beyond the boundary. This mean-reversion approach can win repeatedly inside the box but loses on the eventual break, so stop discipline carries the strategy.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** Breakout trading: waiting for the range to resolve, then trading the escape or its pullback, often projecting the range height beyond the broken edge as an initial objective under the classical measure rule.
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** - **Opening Range & ORB** (https://www.luxalgo.com/library/concept/opening-range-and-orb/): The opening range is bounded by time, the first minutes of a session, so it exists every day whether or not price is balanced.

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Trade Management: none beyond the stop and target above (source does not document management)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- Rule is stated for the move's own direction (pole/impulse) or as a mirror image, so it applies to both sides; the source does not pin a single side.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Range Detector", "Range Detector", overlay = true, max_boxes_count = 500, max_lines_count = 500)
//------------------------------------------------------------------------------
//Settings
//-----------------------------------------------------------------------------{
length = input.int(20, 'Minimum Range Length', minval = 2)
mult   = input.float(1., 'Range Width', minval = 0, step = 0.1)
atrLen = input.int(500, 'ATR Length', minval = 1)

//Style
upCss = input.color(#089981, 'Broken Upward', group = 'Style')
dnCss = input.color(#f23645, 'Broken Downward', group = 'Style')
unbrokenCss = input.color(#2157f3, 'Unbroken', group = 'Style')

//-----------------------------------------------------------------------------}
//Detect and highlight ranges
//-----------------------------------------------------------------------------{
//Ranges drawings
var box bx = na
var line lvl = na

//Extensions
var float max = na
var float min = na

var os = 0
color detect_css = na

n = bar_index
atr = ta.atr(atrLen) * mult
ma = ta.sma(close, length)

count = 0
for i = 0 to length-1
    count += math.abs(close[i] - ma) > atr ? 1 : 0

if count == 0 and count[1] != count
    //Test for overlap and change coordinates
    if n[length] <= bx.get_right()
        max := math.max(ma + atr, bx.get_top())
        min := math.min(ma - atr, bx.get_bottom())
        
        //Box new coordinates
        bx.set_top(max)
        bx.set_rightbottom(n, min)
        bx.set_bgcolor(color.new(unbrokenCss, 80))

        //Line new coordinates
        avg = math.avg(max, min)
        lvl.set_y1(avg)
        lvl.set_xy2(n, avg)
        lvl.set_color(unbrokenCss)
    else
        max := ma + atr
        min := ma - atr

        //Set new box and level
        bx := box.new(n[length], ma + atr, n, ma - atr, na
          , bgcolor = color.new(unbrokenCss, 80))
        
        lvl := line.new(n[length], ma, n, ma
          , color = unbrokenCss
          , style = line.style_dotted)

        detect_css := color.new(color.gray, 80)
        os := 0

else if count == 0
    bx.set_right(n)
    lvl.set_x2(n)

//Set color
if close > bx.get_top()
    bx.set_bgcolor(color.new(upCss, 80))
    lvl.set_color(upCss)
    os := 1
else if close < bx.get_bottom()
    bx.set_bgcolor(color.new(dnCss, 80))
    lvl.set_color(dnCss)
    os := -1

//-----------------------------------------------------------------------------}
//Plots
//-----------------------------------------------------------------------------{
//Range detection bgcolor
bgcolor(detect_css)

plot(max, 'Range Top'
  , max != max[1] ? na : os == 0 ? unbrokenCss : os == 1 ? upCss : dnCss)

plot(min, 'Range Bottom'
  , min != min[1] ? na : os == 0 ? unbrokenCss : os == 1 ? upCss : dnCss)

//-----------------------------------------------------------------------------}
```
