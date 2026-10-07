---
strategy_name: "Stochastic RSI"
slug: "stochastic-rsi"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/stochastic-rsi/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "explicit"
---

# Stochastic RSI

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/stochastic-rsi/
- **Family:** momentum
- **Quality Tier:** Tier 2
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | higher timeframe (as referenced; default to 1H for backtest) |
| Indicators | Stochastic RSI |
| Parameters | 14 periods |

## Entry Rules

**Long:**
- As a pullback timer inside trends: with a higher-timeframe trend filter defining direction, an oversold Stochastic RSI hooking back up times entries with the trend while skipping counter-trend fades.
- As a crossover trigger: %K crossing %D inherits the stochastic's grammar, and many workflows only honor crosses that occur inside the extreme zones to filter mid-scale noise.
- As a normalized component in composites: because it maps RSI onto a fixed 0 to 1 range, it slots cleanly into scoring systems and dashboards that need comparable scales across inputs.

**Short:**
- As a pullback timer inside trends: with a higher-timeframe trend filter defining direction, an oversold Stochastic RSI hooking back up times entries with the trend while skipping counter-trend fades.

## Exit Rules

**Long:**
not specified

**Short:**
not specified

## Risk Management

- **Stop Loss:**
not specified
- **Take Profit:**
not specified
- **Trade Management:**
- As a crossover trigger: %K crossing %D inherits the stochastic's grammar, and many workflows only honor crosses that occur inside the extreme zones to filter mid-scale noise.
- As a normalized component in composites: because it maps RSI onto a fixed 0 to 1 range, it slots cleanly into scoring systems and dashboards that need comparable scales across inputs.
- **Position Sizing:**
not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the traded timeframe; volume where referenced.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14) (assumed)
- Take Profit: 2 x risk (assumed)
- Position Sizing: 1% account risk per trade (assumed)
- Fees/Slippage: 0.05% per side (assumed)

## Extraction Notes
- Direction not stated in source; spec defaults to Both for backtestability.
- Fields marked "not specified" (asset class, session filter, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- Pine source via catalog search (stochastic-rsi); concept page remains the primary rule source.
- No explicit stop-loss; Backtest Assumptions supply 1.5xATR(14).
- No explicit take-profit; Backtest Assumptions supply 2R.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: stochastic-rsi (via catalog search; concept has no directly linked implementation)

```pine
//@version=6
indicator("Stochastic RSI", "Stoch RSI", overlay = false, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
SETTINGS_GROUP = "Settings"
STYLE_GROUP    = "Style"
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
srcInput         = input.source(close, "RSI Source", group = SETTINGS_GROUP, tooltip = "Price series the RSI is computed on")
rsiLengthInput   = input.int(14, "RSI Length", minval = 1, group = SETTINGS_GROUP, tooltip = "Lookback length of the Wilder RSI")
stochLengthInput = input.int(14, "Stochastic Length", minval = 1, group = SETTINGS_GROUP, tooltip = "Lookback over which the highest and lowest RSI values are taken")
kSmoothInput     = input.int(3, "%K Smoothing", minval = 1, group = SETTINGS_GROUP, tooltip = "Simple moving average length applied to the stochastic of RSI to form %K")
dSmoothInput     = input.int(3, "%D Smoothing", minval = 1, group = SETTINGS_GROUP, tooltip = "Simple moving average length applied to %K to form the %D signal line")
obLevelInput     = input.float(80, "Overbought Level", minval = 0, maxval = 100, step = 1, group = SETTINGS_GROUP, tooltip = "Level above which the oscillator is considered overbought")
osLevelInput     = input.float(20, "Oversold Level", minval = 0, maxval = 100, step = 1, group = SETTINGS_GROUP, tooltip = "Level below which the oscillator is considered oversold")

kColorInput    = input.color(#5b9cf6, "%K Color", group = STYLE_GROUP, tooltip = "Color of the %K line")
dColorInput    = input.color(#ff9800, "%D Color", group = STYLE_GROUP, tooltip = "Color of the %D signal line")
fillColorInput = input.color(color.new(#5b9cf6, 90), "Zone Fill", group = STYLE_GROUP, tooltip = "Fill color of the area between the overbought and oversold levels")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
rsiValue   = ta.rsi(srcInput, rsiLengthInput)
lowestRsi  = ta.lowest(rsiValue, stochLengthInput)
highestRsi = ta.highest(rsiValue, stochLengthInput)
rsiRange   = highestRsi - lowestRsi

// Flat RSI window (highest == lowest) outputs 0 by convention
stochRsi = na(rsiValue) or na(rsiRange) ? float(na) : rsiRange == 0 ? 0 : 100 * (rsiValue - lowestRsi) / rsiRange

kLine = ta.sma(stochRsi, kSmoothInput)
dLine = ta.sma(kLine, dSmoothInput)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(kLine, "%K", kColorInput)
plot(dLine, "%D", dColorInput)

obHlineId = hline(obLevelInput, "Overbought Level", color = #787b86, linestyle = hline.style_dashed)
osHlineId = hline(osLevelInput, "Oversold Level", color = #787b86, linestyle = hline.style_dashed)

fill(obHlineId, osHlineId, color = fillColorInput, title = "Overbought/Oversold Zone Fill")
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
bullCross = ta.crossover(kLine, dLine)
bearCross = ta.crossunder(kLine, dLine)
obEnter   = ta.crossover(kLine, obLevelInput)
obExit    = ta.crossunder(kLine, obLevelInput)
osEnter   = ta.crossunder(kLine, osLevelInput)
osExit    = ta.crossover(kLine, osLevelInput)

alertcondition(bullCross, "Bullish %K/%D Cross", "Stochastic RSI %K crossed above %D")
alertcondition(bearCross, "Bearish %K/%D Cross", "Stochastic RSI %K crossed below %D")
alertcondition(obEnter, "Overbought Zone Entered", "Stochastic RSI %K crossed above the overbought level")
alertcondition(obExit, "Overbought Zone Exited", "Stochastic RSI %K crossed below the overbought level")
alertcondition(osEnter, "Oversold Zone Entered", "Stochastic RSI %K crossed below the oversold level")
alertcondition(osExit, "Oversold Zone Exited", "Stochastic RSI %K crossed above the oversold level")
//----------------------------------------------------------------------------------------------------------------------}

```
