---
strategy_name: "Elder Ray"
slug: "elder-ray"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/elder-ray/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# Elder Ray

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/elder-ray/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | intraday, daily, weekly |
| Indicators | `elder-ray` |
| Parameters | EMA Length=13 |

## Entry Rules

**Long:** Buying pullbacks in uptrends: with the EMA rising, a negative Bear Power that stops deepening and ticks up flags sellers weakening; a bullish divergence in Bear Power against a lower price low is the stronger version of the signal.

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
- **Session:** ### Does Elder Ray work on intraday charts and crypto?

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
indicator("Elder Ray", "Elder Ray", overlay = false, format = format.price)
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
emaLengthInput = input.int(13, "EMA Length", minval = 1, group = "Settings", tooltip = "Number of bars in the exponential moving average of closing prices used as the reference level for Bull Power and Bear Power. Alexander Elder's classic setting is 13.")

bullColorInput = input.color(#089981, "Bull Power", group = "Style", tooltip = "Color of the Bull Power columns.")
bearColorInput = input.color(#f23645, "Bear Power", group = "Style", tooltip = "Color of the Bear Power columns.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
emaValue = ta.ema(close, emaLengthInput)

bullPower = high - emaValue
bearPower = low - emaValue
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(bullPower, "Bull Power", bullColorInput, style = plot.style_columns)
plot(bearPower, "Bear Power", bearColorInput, style = plot.style_columns)

hline(0, "Zero Line", color.new(chart.fg_color, 30), hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
alertcondition(ta.cross(bullPower, 0), "Bull Power Zero Cross", "Bull Power crossed the zero line")
alertcondition(ta.cross(bearPower, 0), "Bear Power Zero Cross", "Bear Power crossed the zero line")
//----------------------------------------------------------------------------------------------------------------------}
```
