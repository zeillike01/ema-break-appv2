---
strategy_name: "ADX / DMI system"
slug: "adx-dmi-system"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/adx-dmi-system/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# ADX / DMI system

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/adx-dmi-system/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `average-directional-index` |
| Parameters | DI Length=14, ADX Smoothing=14, Key Level=25 |

## Entry Rules

**Long:** As Wilder's original signal system: long when +DI crosses above −DI, short on the reverse, with his extreme point rule (enter only when price passes the crossover bar's high or low) filtering some of the whipsaw.

**Short:** As Wilder's original signal system: long when +DI crosses above −DI, short on the reverse, with his extreme point rule (enter only when price passes the crossover bar's high or low) filtering some of the whipsaw.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** Wilder's Commodity Selection Index ranks markets by combining ADXR with ATR and contract cost terms.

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
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Average Directional Index", "ADX", overlay = false, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
BULL_COLOR    = #089981 // +DI, and the ADX while trending with +DI in charge
BEAR_COLOR    = #f23645 // -DI, and the ADX while trending with -DI in charge
NEUTRAL_COLOR = #787b86 // key level, and the ADX below it - no trend to trade
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
diLengthInput  = input.int(14, "DI Length", minval = 1, group = "Settings", tooltip = "Wilder RMA smoothing length applied to directional movement and true range when computing +DI and -DI")
adxLengthInput = input.int(14, "ADX Smoothing", minval = 1, group = "Settings", tooltip = "Wilder RMA smoothing length applied to DX to obtain the ADX line")
keyLevelInput  = input.float(25, "Key Level", minval = 0, maxval = 100, step = 1, group = "Settings", tooltip = "Trend strength reference level, ADX above this level is commonly read as a trending market")

plusDiColorInput  = input.color(BULL_COLOR, "+DI Color", group = "Style", tooltip = "Color of the plus directional indicator line, and of the ADX line while it sits above the key level with +DI above -DI")
minusDiColorInput = input.color(BEAR_COLOR, "-DI Color", group = "Style", tooltip = "Color of the minus directional indicator line, and of the ADX line while it sits above the key level with -DI above +DI")
adxColorInput     = input.color(NEUTRAL_COLOR, "ADX Color", group = "Style", tooltip = "Color of the average directional index line while it sits below the key level - no trend strong enough to trade")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
[plusDi, minusDi, adx] = ta.dmi(diLengthInput, adxLengthInput)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
// State coloring - the ADX takes the dominant DI's color once it clears the key level, neutral below it
adxColor = adx > keyLevelInput ? (plusDi > minusDi ? plusDiColorInput : minusDiColorInput) : adxColorInput

plot(plusDi, "+DI", color.new(plusDiColorInput, 30))
plot(minusDi, "-DI", color.new(minusDiColorInput, 30))
plot(adx, "ADX", adxColor, 2)

hline(keyLevelInput, "Key Level", NEUTRAL_COLOR, hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
diCrossUp   = ta.crossover(plusDi, minusDi)
diCrossDown = ta.crossunder(plusDi, minusDi)
adxKeyCross = ta.crossover(adx, keyLevelInput)

alertcondition(diCrossUp, "Bullish DI Cross", "+DI crossed above -DI")
alertcondition(diCrossDown, "Bearish DI Cross", "+DI crossed below -DI")
alertcondition(adxKeyCross, "ADX Above Key Level", "ADX crossed above the key level")
//----------------------------------------------------------------------------------------------------------------------}
```
