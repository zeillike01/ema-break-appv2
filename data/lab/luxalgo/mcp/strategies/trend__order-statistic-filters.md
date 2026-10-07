---
strategy_name: "order-statistic filters"
slug: "order-statistic-filters"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/order-statistic-filters/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "inferred"
---

# order-statistic filters

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/order-statistic-filters/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `percentile-nearest-rank-using-arrays` |
| Parameters | 15, Percentage=50, close |

## Entry Rules

**Long:** As a regime condition: price holding above a rising moving median, or the median's own slope, provides a robust trend regime label, the same role an MA slope filter plays but harder for one news bar to flip.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** It suits data where values genuinely repeat, such as the most-traded price of a session, and behaves erratically on continuous data without binning, which keeps it the least used member of the family.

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
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo
 
//@version=6
indicator("Percentile Nearest Rank Using Arrays",overlay=true)
length = input.int(15)
p      = input.int(50, "Percentage", minval=0, maxval=100)
src    = input.source(close)
//----
win = array.new_float(0)
for i = 0 to length-1
    array.push(win,src[i])
array.sort(win)
//----
index = math.round(p/100*length) - 1
pnr = array.remove(win,index)
//----
plot(pnr,"Plot",#ff1100,2)
```
