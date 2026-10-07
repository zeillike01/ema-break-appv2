---
strategy_name: "Keltner Channels"
slug: "keltner-channels"
family: "volatility"
source_url: "https://www.luxalgo.com/library/concept/keltner-channels/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Keltner Channels

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/keltner-channels/
- **Family:** volatility
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily (as referenced; default to 1H for backtest) |
| Indicators | Keltner Channels |
| Parameters | multiplier (commonly 1.5; 20 periods, so the offset reflects recent true range including any ga |

## Entry Rules

**Long:**
- As a trend channel: in a healthy trend price tends to travel between the midline and the outer band, with pullbacks to the midline acting as dynamic support or resistance for continuation entries.
- As a regime dial: tracking channel width against its own history, the Keltner analog of Bollinger BandWidth, flags whether the market is compressing toward a break or already extended, before any directional read is attempted.

**Short:**
- As a breakout trigger: a close beyond a band marks movement beyond recent average range, which trend traders read as strength to join rather than fade; in ranges, the same close more often flags overextension.

## Exit Rules

**Long:**
- As a breakout trigger: a close beyond a band marks movement beyond recent average range, which trend traders read as strength to join rather than fade; in ranges, the same close more often flags overextension.
- As a stop or exit rail: the midline or the opposite band serves as a trailing reference that adapts to volatility, similar in spirit to other ATR-based trailing methods.

**Short:**
- As a breakout trigger: a close beyond a band marks movement beyond recent average range, which trend traders read as strength to join rather than fade; in ranges, the same close more often flags overextension.
- As a stop or exit rail: the midline or the opposite band serves as a trailing reference that adapts to volatility, similar in spirit to other ATR-based trailing methods.

## Risk Management

- **Stop Loss:**
- As a breakout trigger: a close beyond a band marks movement beyond recent average range, which trend traders read as strength to join rather than fade; in ranges, the same close more often flags overextension.
- As the container in squeeze logic: Bollinger Bands trading inside the Keltner Channel defines compression, the condition behind the TTM Squeeze family of setups.
- **Take Profit:**
not specified
- **Trade Management:**
- As a stop or exit rail: the midline or the opposite band serves as a trailing reference that adapts to volatility, similar in spirit to other ATR-based trailing methods.
- **Position Sizing:**
risk in through true range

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
- Fields marked "not specified" (asset class, session filter, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- Pine source via catalog search (keltner-channels); concept page remains the primary rule source.
- No explicit take-profit; Backtest Assumptions supply 2R.

## Pine Script Source (if available)
Source indicator: keltner-channels (via catalog search; concept has no directly linked implementation)

```pine
//@version=6
indicator("Keltner Channels", "KC", overlay = true, format = format.price)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
BULL_COLOR    = #089981 // lower band (support) and the basis while price holds above it
BEAR_COLOR    = #f23645 // upper band (resistance) and the basis while price sits below it
NEUTRAL_COLOR = #787b86

BAND_TRANSP = 30 // band line transparency
FILL_TRANSP = 90 // channel interior transparency
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
emaLengthInput  = input.int(20, "EMA Length", minval = 1, group = "Settings", tooltip = "Number of bars used to compute the exponential moving average basis line")
atrLengthInput  = input.int(10, "ATR Length", minval = 1, group = "Settings", tooltip = "Number of bars used to compute the Average True Range (Wilder smoothing)")
multiplierInput = input.float(2.0, "Multiplier", minval = 0, step = 0.1, group = "Settings", tooltip = "ATR multiple used to offset the upper and lower bands from the basis line")
sourceInput     = input.source(close, "Source", group = "Settings", tooltip = "Price series used to compute the basis line")

bullColorInput  = input.color(BULL_COLOR, "Bullish", inline = "colors", group = "Style", tooltip = "Color of the lower band and of the basis while price holds above it")
bearColorInput  = input.color(BEAR_COLOR, "Bearish", inline = "colors", group = "Style", tooltip = "Color of the upper band and of the basis while price sits below it")
basisColorInput = input.color(NEUTRAL_COLOR, "Basis Color", group = "Style", tooltip = "Color of the channel basis line while price sits exactly on it")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
basis    = ta.ema(sourceInput, emaLengthInput)
atrValue = ta.atr(atrLengthInput)

upper = basis + multiplierInput * atrValue
lower = basis - multiplierInput * atrValue
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
basisColor = close > basis ? bullColorInput : close < basis ? bearColorInput : basisColorInput

basisPlotId = plot(basis, "Basis", basisColor)
upperPlotId = plot(upper, "Upper", color.new(bearColorInput, BAND_TRANSP))
lowerPlotId = plot(lower, "Lower", color.new(bullColorInput, BAND_TRANSP))

fill(upperPlotId, lowerPlotId, top_value = upper, bottom_value = lower, top_color = color.new(bearColorInput, FILL_TRANSP), bottom_color = color.new(bullColorInput, FILL_TRANSP), title = "Channel Fill")
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
upperCross = ta.crossover(close, upper)
lowerCross = ta.crossunder(close, lower)

alertcondition(upperCross, "Upper Band Crossover", "Close crossed above the Keltner Channel upper band")
alertcondition(lowerCross, "Lower Band Crossunder", "Close crossed below the Keltner Channel lower band")
//----------------------------------------------------------------------------------------------------------------------}

```
