---
strategy_name: "Relative Vigor Index"
slug: "relative-vigor-index"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/relative-vigor-index/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# Relative Vigor Index

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/relative-vigor-index/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | 6
D, daily, higher timeframe |
| Indicators | `relative-vigor-index` |
| Parameters | Length=10 |

## Entry Rules

**Long:** As a crossover timing tool inside an established trend, buying RVI/signal upcrosses during pullbacks and ignoring the counter-trend crosses that any oscillator produces.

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
- **Session:** With its session caveat in mind: on markets without a meaningful daily open, many practitioners either extend the smoothing or prefer other tools outright.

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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Relative Vigor Index", "RVGI", overlay = false, format = format.price, precision = 4)
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(10, "Length", minval = 1, group = "Settings", tooltip = "Number of bars summed for the smoothed numerator (close - open) and denominator (high - low).")

rvgiColorInput   = input.color(#089981, "RVGI", group = "Style", tooltip = "Color of the RVGI line.")
signalColorInput = input.color(#f23645, "Signal", group = "Style", tooltip = "Color of the signal line.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
numerator   = math.sum(ta.swma(close - open), lengthInput)
denominator = math.sum(ta.swma(high - low), lengthInput)

rvgi   = denominator == 0 ? 0. : numerator / denominator
signal = ta.swma(rvgi) // fixed 4-bar symmetrically weighted signal line
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(rvgi, "RVGI", rvgiColorInput)
plot(signal, "Signal", signalColorInput)

hline(0, "Zero", color.new(#787b86, 50), hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
crossUp   = ta.crossover(rvgi, signal)
crossDown = ta.crossunder(rvgi, signal)

alertcondition(crossUp, "Bullish Cross", "RVGI crossed above its signal line")
alertcondition(crossDown, "Bearish Cross", "RVGI crossed below its signal line")
//----------------------------------------------------------------------------------------------------------------------}
```
