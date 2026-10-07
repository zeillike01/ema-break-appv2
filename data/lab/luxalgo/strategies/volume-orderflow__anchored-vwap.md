---
strategy_name: "anchored VWAP"
slug: "anchored-vwap"
family: "volume-orderflow"
source_url: "https://www.luxalgo.com/library/concept/anchored-vwap/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# anchored VWAP

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/anchored-vwap/
- **Family:** volume-orderflow
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | intraday (as referenced; default to 1H for backtest) |
| Indicators | VWAP Bands - Event Based |
| Parameters | not specified |

## Entry Rules

**Long:**
- As event-based support and resistance: a pullback to an AVWAP taken from a breakout bar or a major low gives a defined area to trade against, with invalidation if price accepts beyond the line.

**Short:**
- As a bias frame around scheduled events: an AVWAP from an earnings bar shows whether the average post-earnings participant is in profit, which frames continuation versus fade scenarios in the weeks after the report.

## Exit Rules

**Long:**
- As event-based support and resistance: a pullback to an AVWAP taken from a breakout bar or a major low gives a defined area to trade against, with invalidation if price accepts beyond the line.

**Short:**
- As event-based support and resistance: a pullback to an AVWAP taken from a breakout bar or a major low gives a defined area to trade against, with invalidation if price accepts beyond the line.

## Risk Management

- **Stop Loss:**
- As event-based support and resistance: a pullback to an AVWAP taken from a breakout bar or a major low gives a defined area to trade against, with invalidation if price accepts beyond the line.
- **Take Profit:**
not specified
- **Trade Management:**
not specified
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
- Direction not stated in source; spec defaults to Both for backtestability.
- Fields marked "not specified" (asset class, indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: vwap-bands-event-based

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Event Based VWAP Bands","EB-VWAP",overlay=true)
start     = input.time(0,confirm=true)
from_bar0 = input.bool(false, 'Start At First Bar')

length    = input.int(14, group='VWAP')
mult      = input.float(2., group='VWAP')
source    = input.string('close',
  options=['open','high','low','close','hl2','hlc3','ohlc4'],group='VWAP')
//----
event = input.string('Periodic',
  options=['Periodic','Higher High','Lower Low','Trend Change','Start','External Cross','External Event'],
  group='Event')
ext_src = input.source(open,'External Cross/Event')
//----
var t = 0
var csum_num = 0.
var csum_den = 0.
var var_num = 0.
var var_den = 0.
//----
src = switch source
    'open'  => open
    'high'  => high
    'low'   => low
    'close' => close
    'hl2'   => hl2
    'hlc3'  => hlc3
    'ohlc4' => ohlc4
//----
upper = ta.highest(length)
lower = ta.lowest(length)
os = math.round(ta.stoch(src,src,src,length)/100)
//----
start_time = from_bar0 ? true : time >= start

event_condition = switch event
    'Periodic'       => t%length == 0
    'Higher High'    => upper > upper[1]
    'Lower Low'      => lower < lower[1]
    'Trend Change'   => os != os[1]
    'Start'          => false
    'External Cross' => ta.cross(src,ext_src)
    'External Event' => ext_src != 0

if start_time
    csum_num += src*volume
    csum_den += volume
    
    var_num += src*src*volume
    t += 1
    
    if event_condition
        csum_num := src*volume
        csum_den := volume
        var_num := src*src*volume
//----
pvwap = csum_num/csum_den
dev = math.sqrt(var_num/csum_den - pvwap*pvwap)*mult      
//----
up = plot(event_condition ? na : pvwap + dev,'Upper',color=#2157f3,style=plot.style_linebr)
plot(event_condition ? na : pvwap,'Basis',color=#ff5d00,style=plot.style_linebr)
dn = plot(event_condition ? na : pvwap - dev,'Lower',color=#ff1100,style=plot.style_linebr)
fill(up,dn,color=color.new(#2157f3,80))

```
