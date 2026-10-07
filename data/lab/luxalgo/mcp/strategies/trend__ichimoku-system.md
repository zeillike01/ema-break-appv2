---
strategy_name: "Ichimoku system"
slug: "ichimoku-system"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/ichimoku-system/"
quality_tier: "Tier 1"
direction: "Long"
source_confidence: "explicit"
---

# Ichimoku system

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/ichimoku-system/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | higher-timeframe |
| Indicators | `superichi`, `ichimoku-theories` |
| Parameters | Tenkan=9, , inline==2., Kijun=26, , inline==4., Senkou Span B=52, , inline==6., Displacement=26 |

## Entry Rules

**Long:** As a regime filter: entries come from faster tools but are taken only in the direction of price versus the cloud, effectively using Ichimoku as a higher-timeframe trend filter even on a single chart.

**Short:** not specified

## Exit Rules

**Long:** As forward support and resistance: because the cloud is projected, its edges exist before price arrives, giving pre-drawn levels for targets, stops placed behind the far span, and timing windows around twists.

**Short:** As forward support and resistance: because the cloud is projected, its edges exist before price arrives, giving pre-drawn levels for targets, stops placed behind the far span, and timing windows around twists.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** Yes, and many do: Kijun-only trailing, cloud-only regime filters, and TK crosses without the rest are all common.
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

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
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("SuperIchi",'SuperIchi',overlay=true,max_lines_count=500)
tenkan_len  = input.int(9, 'Tenkan          ', inline='tenkan')
tenkan_mult = input.float(2., '', inline='tenkan')

kijun_len   = input.int(26, 'Kijun             ', inline='kijun')
kijun_mult  = input.float(4., '', inline='kijun')

spanB_len   = input.int(52, 'Senkou Span B ', inline='span')
spanB_mult  = input.float(6., '', inline='span')

offset      = input.int(26, 'Displacement')
//------------------------------------------------------------------------------
avg(src,length,mult)=>
    atr = ta.atr(length)*mult
    up = hl2 + atr
    dn = hl2 - atr
    upper = 0.,lower = 0.
    upper := src[1] < upper[1] ? math.min(up,upper[1]) : up
    lower := src[1] > lower[1] ? math.max(dn,lower[1]) : dn
    
    os = 0,max = 0.,min = 0.
    os := src > upper ? 1 : src < lower ? 0 : os[1]
    spt = os == 1 ? lower : upper
    max := ta.cross(src,spt) ? math.max(src,max[1]) : os == 1 ? math.max(src,max[1]) : spt
    min := ta.cross(src,spt) ? math.min(src,min[1]) : os == 0 ? math.min(src,min[1]) : spt
    math.avg(max,min)
//------------------------------------------------------------------------------
tenkan = avg(close,tenkan_len,tenkan_mult)
kijun = avg(close,kijun_len,kijun_mult)

senkouA = math.avg(kijun,tenkan)
senkouB = avg(close,spanB_len,spanB_mult)
//------------------------------------------------------------------------------
tenkan_css = #2157f3
kijun_css = #ff5d00

cloud_a = color.new(color.teal,80)
cloud_b = color.new(color.red,80)

chikou_css = #7b1fa2

plot(tenkan,'Tenkan-Sen',tenkan_css)
plot(kijun,'Kijun-Sen',kijun_css)

plot(ta.crossover(tenkan,kijun) ? kijun : na,'Crossover',#2157f3,3,plot.style_circles)
plot(ta.crossunder(tenkan,kijun) ? kijun : na,'Crossunder',#ff5d00,3,plot.style_circles)

A = plot(senkouA,'Senkou Span A',na,offset=offset-1)
B = plot(senkouB,'Senkou Span B',na,offset=offset-1)
fill(A,B,senkouA > senkouB ? cloud_a : cloud_b)

plot(close,'Chikou',chikou_css,offset=-offset+1,display=display.none)
```
