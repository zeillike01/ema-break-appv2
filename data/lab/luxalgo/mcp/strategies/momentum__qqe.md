---
strategy_name: "QQE"
slug: "qqe"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/qqe/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# QQE

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/qqe/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | intraday |
| Indicators | `qqe-weighted-oscillator` |
| Parameters | 14, 4.236, 5, 2, close, Trailing Stop=color.red, , group ==color.teal |

## Entry Rules

**Long:** As a stop-and-reverse on momentum: bullish bias while the smoothed RSI holds above its trailing level, bearish once it crosses below, typically with fewer flips than raw RSI threshold rules produce.

**Short:** As a stop-and-reverse on momentum: bullish bias while the smoothed RSI holds above its trailing level, bearish once it crosses below, typically with fewer flips than raw RSI threshold rules produce.

## Exit Rules

**Long:** As a stop-and-reverse on momentum: bullish bias while the smoothed RSI holds above its trailing level, bearish once it crosses below, typically with fewer flips than raw RSI threshold rules produce. With the 50 midline as a second gate: many variants only honor trailing-level crosses that agree with which side of 50 the smoothed RSI occupies.

**Short:** As a stop-and-reverse on momentum: bullish bias while the smoothed RSI holds above its trailing level, bearish once it crosses below, typically with fewer flips than raw RSI threshold rules produce. With the 50 midline as a second gate: many variants only honor trailing-level crosses that agree with which side of 50 the smoothed RSI occupies.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** As a stop-and-reverse on momentum: bullish bias while the smoothed RSI holds above its trailing level, bearish once it crosses below, typically with fewer flips than raw RSI threshold rules produce. With the 50 midline as a second gate: many variants only honor trailing-level crosses that agree with which side of 50 the smoothed RSI occupies.
- **Position Sizing:** not specified

## Filters
- **Session:** It was popularized on intraday forex, though, and regime matters more than venue: trending phases flatter its ratcheting logic while tight ranges still produce alternating crosses.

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
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("QQE Weighted Oscillator", "QQE Weighted Oscillator")
//------------------------------------------------------------------------------
//Settings
//-----------------------------------------------------------------------------{
length = input.int(14, minval = 1)
factor = input.float(4.236, minval = 0)
smooth = input.int(5, minval = 1)
weight = input.float(2)

src    = input.source(close)

//Style
rsiCss = input.color(#3179f5, 'RSI', group = 'Style')

tsBearCss = input.color(color.red, 'Trailing Stop', group = 'Style', inline = 'inline1')
tsBullCss = input.color(color.teal, '', group = 'Style', inline = 'inline1')

//-----------------------------------------------------------------------------}
//Weighted QQE
//-----------------------------------------------------------------------------{
var ts = 0.
var rsi = 0.

delta = src - src[1]
w = nz(delta * (rsi - ts) > 0 ? weight : 1, 1)

//Rsi
num = ta.rma(delta * w, length)
den = ta.rma(math.abs(delta * w), length)
rsi := 50 * ta.ema(num / den, smooth) + 50

//Trailing stop
diff = ta.rma(math.abs(rsi - rsi[1]), length)

crossover = ta.crossover(rsi, ts)
crossunder = ta.crossunder(rsi, ts)

ts := nz(crossover ? rsi - diff * factor
  : crossunder ? rsi + diff * factor
  : rsi > ts ? math.max(rsi - diff * factor, ts)
  : math.min(rsi + diff * factor, ts), rsi)

//-----------------------------------------------------------------------------}
//Plots
//-----------------------------------------------------------------------------{
css = rsi > ts ? tsBullCss : tsBearCss

plot_rsi = plot(rsi, 'RSI', rsiCss)
plot_ts  = plot(ts, 'Traling Stop', css)

fill(plot_rsi, plot_ts, rsi, ts, color.new(rsiCss, 50), color.new(css, 50))

hline(70)
hline(30)

//-----------------------------------------------------------------------------}
```
