---
strategy_name: "Elder Impulse system"
slug: "elder-impulse-system"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/elder-impulse-system/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Elder Impulse system

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/elder-impulse-system/
- **Family:** momentum
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | higher timeframe (as referenced; default to 1H for backtest) |
| Indicators | Elder Impulse system |
| Parameters | not specified |

## Entry Rules

**Long:**
- As a trade censor: long entries are considered only while the impulse is green and shorts only while it is red, with blue treated as unrestricted or as a stand-aside state depending on the plan.
- As a timing cue: the color flip out of red or blue into green after a pullback is a common continuation prompt, still requiring its own entry trigger and exit rules.
- Combined with divergence work: community scripts overlay regular bullish/bearish divergence detection on the MACD histogram, so the divergence sets up the idea and the impulse color flip times the entry.

**Short:**
- As a trade censor: long entries are considered only while the impulse is green and shorts only while it is red, with blue treated as unrestricted or as a stand-aside state depending on the plan.
- Combined with divergence work: community scripts overlay regular bullish/bearish divergence detection on the MACD histogram, so the divergence sets up the idea and the impulse color flip times the entry.

## Exit Rules

**Long:**
- As a timing cue: the color flip out of red or blue into green after a pullback is a common continuation prompt, still requiring its own entry trigger and exit rules.
- Combined with divergence work: community scripts overlay regular bullish/bearish divergence detection on the MACD histogram, so the divergence sets up the idea and the impulse color flip times the entry.
- As an exit manager: a long held through green bars is tightened or partially closed when the color degrades to blue, and many plans treat a full flip to red as a hard exit.

**Short:**
- Combined with divergence work: community scripts overlay regular bullish/bearish divergence detection on the MACD histogram, so the divergence sets up the idea and the impulse color flip times the entry.

## Risk Management

- **Stop Loss:**
not specified
- **Take Profit:**
not specified
- **Trade Management:**
- As an exit manager: a long held through green bars is tightened or partially closed when the color degrades to blue, and many plans treat a full flip to red as a hard exit.
- **Position Sizing:**
risk to other tools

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
- Fields marked "not specified" (asset class, indicator parameters, session filter, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- Pine source via catalog search (elder-impulse-system); concept page remains the primary rule source.
- No explicit stop-loss; Backtest Assumptions supply 1.5xATR(14).
- No explicit take-profit; Backtest Assumptions supply 2R.

## Pine Script Source (if available)
Source indicator: elder-impulse-system (via catalog search; concept has no directly linked implementation)

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Elder Impulse System", "Elder Impulse", overlay = true, format = format.price)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
STATE_GREEN =  1
STATE_RED   = -1
STATE_BLUE  =  0

BULL_COLOR    = #089981 // trend EMA and histogram both rising
BEAR_COLOR    = #f23645 // trend EMA and histogram both falling
NEUTRAL_COLOR = #787b86 // the two components disagree
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
emaLengthInput    = input.int(13, "EMA Length",         minval = 1, group = "Settings", tooltip = "Length of the trend EMA applied to close, whose bar-to-bar slope gives the trend component of the impulse.")
fastLengthInput   = input.int(12, "MACD Fast Length",   minval = 1, group = "Settings", tooltip = "Length of the fast EMA of the MACD line.")
slowLengthInput   = input.int(26, "MACD Slow Length",   minval = 1, group = "Settings", tooltip = "Length of the slow EMA of the MACD line.")
signalLengthInput = input.int(9,  "MACD Signal Length", minval = 1, group = "Settings", tooltip = "Length of the EMA applied to the MACD line to build the signal line, the histogram being MACD minus signal.")

bullishColorInput = input.color(BULL_COLOR, "Bullish Bars", group = "Style", tooltip = "Bar color when both the trend EMA and the MACD histogram are rising.")
bearishColorInput = input.color(BEAR_COLOR, "Bearish Bars", group = "Style", tooltip = "Bar color when both the trend EMA and the MACD histogram are falling.")
neutralColorInput = input.color(NEUTRAL_COLOR, "Neutral Bars", group = "Style", tooltip = "Bar color when the trend EMA slope and the MACD histogram slope do not agree.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
trendEma   = ta.ema(close, emaLengthInput)
macdLine   = ta.ema(close, fastLengthInput) - ta.ema(close, slowLengthInput)
signalLine = ta.ema(macdLine, signalLengthInput)
histogram  = macdLine - signalLine

emaRising   = trendEma > trendEma[1]
emaFalling  = trendEma < trendEma[1]
histRising  = histogram > histogram[1]
histFalling = histogram < histogram[1]

impulseState = emaRising and histRising ? STATE_GREEN : emaFalling and histFalling ? STATE_RED : STATE_BLUE

impulseColor = switch impulseState
    STATE_GREEN => bullishColorInput
    STATE_RED   => bearishColorInput
    => neutralColorInput
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
barcolor(impulseColor, title = "Impulse Bars")
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
prevImpulseState = nz(impulseState[1], STATE_BLUE)

turnedGreen = impulseState == STATE_GREEN and prevImpulseState != STATE_GREEN
turnedRed   = impulseState == STATE_RED   and prevImpulseState != STATE_RED
turnedBlue  = impulseState == STATE_BLUE  and prevImpulseState != STATE_BLUE

alertcondition(turnedGreen, "Impulse Turned Green", "Elder Impulse System turned green: trend EMA and MACD histogram both rising")
alertcondition(turnedRed,   "Impulse Turned Red",   "Elder Impulse System turned red: trend EMA and MACD histogram both falling")
alertcondition(turnedBlue,  "Impulse Turned Blue",  "Elder Impulse System turned blue: trend EMA and MACD histogram no longer aligned")
//----------------------------------------------------------------------------------------------------------------------}

```
