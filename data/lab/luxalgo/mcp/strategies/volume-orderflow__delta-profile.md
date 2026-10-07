---
strategy_name: "delta profile"
slug: "delta-profile"
family: "volume-orderflow"
source_url: "https://www.luxalgo.com/library/concept/delta-profile/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# delta profile

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/delta-profile/
- **Family:** Volume & Flow (`volume-orderflow`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | lower-timeframe |
| Indicators | `volume-footprint`, `delta-flow-profile`, `liquidity-delta-profiler`, `liquidity-sentiment-profile`, `range-sentiment-profile`, `money-flow-profile`, `liquidity-sentiment-profile-auto-anchored` |
| Parameters | ,inline==14, As Percentage=false |

## Entry Rules

**Long:** To spot absorption at extremes: heavy negative delta concentrated at lows that refuse to break suggests sellers are being soaked up, a common precondition in reversal playbooks, with the mirror case at highs.

**Short:** To spot absorption at extremes: heavy negative delta concentrated at lows that refuse to break suggests sellers are being soaked up, a common precondition in reversal playbooks, with the mirror case at highs.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** Anchor the window deliberately: a session for day trading, a swing anchor for a specific leg, or the visible range for quick reconnaissance; the story changes with the window.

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
- Rule is stated for the move's own direction (pole/impulse) or as a mirror image, so it applies to both sides; the source does not pin a single side.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Volume Footprint",overlay=true,max_boxes_count=500,max_lines_count=500)
method  = input.string('Atr','Interval Size Method',options=['Atr','Manual'],inline='a',confirm=true)
length  = input.float(14,'',inline='a',confirm=true)
percent = input.bool(false,'As Percentage',confirm=true)

look = input.string('Candle','Display Type', options=['Candle','Regular','Gradient'],group='Style',confirm=true)
bull = input.color(#089981,'Trend Color',inline='b',confirm=true)
bear = input.color(#f23645,'',inline='b',confirm=true)

col_a = input.color(#bbd9fb,'Gradient Box Color',inline='c',confirm=true)
col_b = input.color(#0c3299,'',inline='c',confirm=true)

reg_col = input.color(#bbd9fb,'Regular Box Color',confirm=true)
//----
varip prices = ''
varip deltas = ''
varip delta = 0. 
varip prev = 0. 
//----
r = high-low
atr = ta.atr(math.round(length))
size = method == 'Atr' ? atr : length
k = math.round(r/size) + 1

split_prices = str.split(prices,',')
split_deltas = str.split(deltas,',')
//----
n = bar_index
if barstate.isconfirmed
    if array.size(split_prices) > 0
        for i = 1 to k
            top = low + i/k*r
            btm = low + (i-1)/k*r
            
            sum = 0.
            for j = 0 to array.size(split_prices)-1
                value = str.tonumber(array.get(split_prices,j))
                d = str.tonumber(array.get(split_deltas,j))
                sum := value < top and value >= btm ? sum + d : sum
            
            color bgcolor = na
            color border_color = na
            color text_color = na
            
            if look == 'Candle'
                bgcolor := color.new(close > open ? bull : bear,50)
                border_color := close > open ? bull : bear
                text_color := close > open ? bull : bear
            else if look == 'Gradient'
                bgcolor := color.from_gradient(sum,0,volume,col_a,col_b)
                border_color := bgcolor
            else
                bgcolor := reg_col
                border_color := color.gray
            
            txt = percent ? str.tostring(sum/volume*100,format.percent) : str.tostring(sum,'#.#####')
            if look != 'Candle'
                line.new(n,high,n,low,color=close > open ? bull : bear,width=3)
            box.new(n,top,n+1,btm,text = txt,text_color=color.gray,
              bgcolor=bgcolor,border_color=border_color)

array.clear(split_prices)
array.clear(split_deltas)
//----
if barstate.isnew
    delta := 0
    prev := 0
    deltas := ''
    prices := ''
else if barstate.islast
    delta := volume - prev
    prev := volume
    deltas += str.tostring(delta) + ','
    prices += str.tostring(close) + ','
```
