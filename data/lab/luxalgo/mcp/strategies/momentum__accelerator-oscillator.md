---
strategy_name: "Accelerator Oscillator"
slug: "accelerator-oscillator"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/accelerator-oscillator/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# Accelerator Oscillator

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/accelerator-oscillator/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `accelerator-oscillator` |
| Parameters | not specified |

## Entry Rules

**Long:** As a permission filter over directional entries: Williams' rules require consecutive rising bars before a buy and consecutive falling bars before a sell, and demand an extra confirming bar when the trade is taken from the wrong side of the zero line. As a throttle over other systems: some traders only take longs while AC is rising or above zero, letting the acceleration read veto entries from structure, MACD, or moving-average setups.

**Short:** As a permission filter over directional entries: Williams' rules require consecutive rising bars before a buy and consecutive falling bars before a sell, and demand an extra confirming bar when the trade is taken from the wrong side of the zero line.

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
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Accelerator Oscillator", "AC", overlay = false, format = format.price, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
// Bill Williams' definition fixes the averaging lengths, so they are not exposed as inputs
AO_FAST_LENGTH   = 5
AO_SLOW_LENGTH   = 34
AC_SIGNAL_LENGTH = 5
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
risingColorInput   = input.color(#089981, "Rising", group = "Style", tooltip = "Histogram color when AC is above its previous value")
fallingColorInput  = input.color(#f23645, "Falling", group = "Style", tooltip = "Histogram color when AC is at or below its previous value")
zeroLineColorInput = input.color(color.new(#787b86, 50), "Zero Line", group = "Style", tooltip = "Color of the zero reference line")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
ao = ta.sma(hl2, AO_FAST_LENGTH) - ta.sma(hl2, AO_SLOW_LENGTH)
ac = ao - ta.sma(ao, AC_SIGNAL_LENGTH)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(ac, "AC", ac > ac[1] ? risingColorInput : fallingColorInput, style = plot.style_columns)
hline(0, "Zero Line", zeroLineColorInput, hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
alertcondition(ta.crossover(ac, 0), "Zero Cross Up", "Accelerator Oscillator crossed above zero")
alertcondition(ta.crossunder(ac, 0), "Zero Cross Down", "Accelerator Oscillator crossed below zero")
//----------------------------------------------------------------------------------------------------------------------}
```
