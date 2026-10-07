---
strategy_name: "all-time & 52-week extremes"
slug: "all-time-and-52-week-extremes"
family: "levels"
source_url: "https://www.luxalgo.com/library/concept/all-time-and-52-week-extremes/"
quality_tier: "Tier 1"
direction: "Long"
source_confidence: "explicit"
---

# all-time & 52-week extremes

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/all-time-and-52-week-extremes/
- **Family:** Levels (`levels`)
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | daily, weekly, monthly, intraday |
| Indicators | `all-time-high-ath-levels`, `ath-atl-tracker`, `52-week-high-low` |
| Parameters | Show Last ATH=50, ATH Minimum Duration=3, Minimum Distance Between ATH=3., Show SR%=true, Minimum %=0 |

## Entry Rules

**Long:** As breakout filters in trend systems: buying new 52-week highs is the long-lookback version of channel breakout logic, kin to Donchian-style rules, on the premise that fresh extremes mark an established trend.

**Short:** not specified

## Exit Rules

**Long:** For targets in discovery: with no history above the ATH, traders project references using measured moves and Fib geometry tools, and watch round numbers or option strike walls where hedging concentrates.

**Short:** Note whether the current 52-week high is also the ATH: a stock at trailing-year highs but far below its record still faces overhead supply, while one at record highs faces none.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** Note whether the current 52-week high is also the ATH: a stock at trailing-year highs but far below its record still faces overhead supply, while one at record highs faces none.
- **Position Sizing:** not specified

## Filters
- **Session:** H_t: high of bar t   L_t: low of bar t   C_t: latest close   t: bar index   ATH: all-time high   ATL: all-time low   HI52: 52-week high   LO52: 52-week low   Level: whichever extreme the distance is measured against   Dist: percent distance of the latest close from that level ``` Many vendors compute 52-week levels from daily closes rather than intraday highs and lows, so published figures differ slightly across sources. Trailing-year and all-time extremes update rarely and draw broad attention when they break; prior-period levels refresh on schedule and matter most intraday.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
```pine
// This Pine Script® code is subject to the terms of the Mozilla Public License 2.0 at https://mozilla.org/MPL/2.0/ MPL-2.0
// © LuxAlgo

//@version=6
indicator("All Time High (ATH) Levels", "All Time High (ATH) Levels", overlay = true, max_lines_count = 500, max_labels_count = 500)
//---------------------------------------------------------------------------------------------------------------------}
//Settings
//---------------------------------------------------------------------------------------------------------------------{
showLast = input.int(50, 'Show Last ATH', minval = 1)
duration = input.int(3, 'ATH Minimum Duration')
distMult = input.float(3., 'Minimum Distance Between ATH', step = .25)

//Interval Filter
showClassification = input.bool(true, 'Show SR%', group = 'SR% Classification')
minSr = input.float(0, 'Minimum %', minval = 0, maxval = 100, group = 'SR% Classification')

//Style
bullCss = input.color(#089981, 'Support Color', group = 'Style')
bearCss = input.color(#f23645, 'Resistance Color', group = 'Style')

trailCss1 = input.color(#0a0032, 'Trailing Gradient', inline = 'trail', group = 'Style')
trailCss2 = input.color(#ff5d00, '', inline = 'trail', group = 'Style')
trailCss3 = input.color(#2962ff, '', inline = 'trail', group = 'Style')

//---------------------------------------------------------------------------------------------------------------------}
//Functions
//---------------------------------------------------------------------------------------------------------------------{
n = bar_index

set_elements(x1, lvl, txt, css)=>
    line.new(x1, lvl, time, lvl, xloc.bar_time, color = css)
    line.new(n, lvl, n+100, lvl, color = css)

    if showClassification
        label.new(n+100, lvl, txt, color = color(na), style = label.style_label_left, textcolor = css, size = size.tiny)

//---------------------------------------------------------------------------------------------------------------------}
//Variables
//---------------------------------------------------------------------------------------------------------------------{
var aths = array.new<float>(0)
var aths_x1 = array.new<int>(0)
var price_dist = array.new<float>(0)
var total_price_dist = array.new<float>(0)

var x1 = 0
var time_x1 = 0
var max = high

max := math.max(high, max)
atr = nz(ta.atr(200), ta.cum(high - low) / (n+1)) * distMult

if max > max[1]
    x1 := n
    time_x1 := time

//Test for ATH recency
if n - x1 == duration
    aths.unshift(max)
    aths_x1.unshift(time_x1)

    //Relative Dist Calculation
    price_dist.unshift(0)
    total_price_dist.unshift(0)

//Set ATH's
for [index, element] in aths
    price_dist.set(index, price_dist.get(index) + math.max(close - element, 0))
    total_price_dist.set(index, total_price_dist.get(index) + math.abs(close - element))

//---------------------------------------------------------------------------------------------------------------------}
//Display ATH's
//---------------------------------------------------------------------------------------------------------------------{
//Delete existing graphical elements
for element in line.all
    element.delete()
for element in label.all
    element.delete()

if barstate.islast and aths.size() > 0
    //Recent ATH
    lvl = aths.get(0)

    //Set display elements
    set_elements(aths_x1.get(0), lvl, '[R] 100%', bearCss)
    
    //Display Historical ATH's
    if aths.size() > 1
        for i = 1 to math.min(showLast-1, aths.size()-1)
            dist = lvl - aths.get(i)

            //Display level if distance between currently evaluated level and previous level is greater than threshold
            if dist >= atr
                norm_dist = (1 - price_dist.get(i) / total_price_dist.get(i)) * 100
                sr = norm_dist < 50 ? '[S] ' : '[R] '
                css = color.from_gradient(norm_dist, 0, 100, bullCss, bearCss)
                
                norm_dist := math.abs(norm_dist - 50) * 2

                //Display level if percentage is higher than user set threshold
                if norm_dist >= minSr

                    //Set display elements
                    set_elements(aths_x1.get(i), aths.get(i), sr + str.tostring(norm_dist, format.percent), css)

                    lvl := aths.get(i)

//---------------------------------------------------------------------------------------------------------------------}
//Plots
//---------------------------------------------------------------------------------------------------------------------{
bg_css1 = color.from_gradient(n, 0, last_bar_index/2, trailCss1, trailCss2)
bg_css2 = color.from_gradient(n, last_bar_index/2, last_bar_index, bg_css1, trailCss3)

plot_price = plot(close, display = display.none, editable = false)
plot_max = plot(max, color = bg_css2)

fill(plot_price, plot_max, color = color.new(bg_css2, 90))

//---------------------------------------------------------------------------------------------------------------------}
```
