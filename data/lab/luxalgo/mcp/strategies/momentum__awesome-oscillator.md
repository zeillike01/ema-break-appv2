---
strategy_name: "Awesome Oscillator"
slug: "awesome-oscillator"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/awesome-oscillator/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# Awesome Oscillator

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/awesome-oscillator/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `awesome-oscillator` |
| Parameters | not specified |

## Entry Rules

**Long:** As a blunt regime filter: longs only while the histogram is above zero, shorts only below, keeping faster signals pointed with medium-term momentum.

**Short:** As a blunt regime filter: longs only while the histogram is above zero, shorts only below, keeping faster signals pointed with medium-term momentum.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Awesome Oscillator", "AO", overlay = false, format = format.price, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
FAST_LENGTH = 5
SLOW_LENGTH = 34
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
risingColorInput   = input.color(#089981, "Rising", tooltip = "Histogram color when the oscillator is higher than on the previous bar", group = "Style")
fallingColorInput  = input.color(#f23645, "Falling", tooltip = "Histogram color when the oscillator is lower than or equal to the previous bar", group = "Style")
zeroLineColorInput = input.color(#787b86, "Zero Line", tooltip = "Color of the zero reference line", group = "Style")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
ao = ta.sma(hl2, FAST_LENGTH) - ta.sma(hl2, SLOW_LENGTH)

aoColor = ao > ao[1] ? risingColorInput : fallingColorInput
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(ao, "AO", aoColor, style = plot.style_columns)

hline(0, "Zero Line", zeroLineColorInput, hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
crossUp   = ta.crossover(ao, 0)
crossDown = ta.crossunder(ao, 0)

alertcondition(crossUp, "Zero Cross Up", "Awesome Oscillator crossed above zero")
alertcondition(crossDown, "Zero Cross Down", "Awesome Oscillator crossed below zero")
//----------------------------------------------------------------------------------------------------------------------}
```
