---
strategy_name: "Elder Impulse system"
slug: "elder-impulse-system"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/elder-impulse-system/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# Elder Impulse system

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/elder-impulse-system/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | higher timeframe, weekly, daily, intraday |
| Indicators | `elder-impulse-system` |
| Parameters | EMA Length=13, MACD Fast Length=12, MACD Slow Length=26, MACD Signal Length=9 |

## Entry Rules

**Long:** As a trade censor: long entries are considered only while the impulse is green and shorts only while it is red, with blue treated as unrestricted or as a stand-aside state depending on the plan.

**Short:** not specified

## Exit Rules

**Long:** As a timing cue: the color flip out of red or blue into green after a pullback is a common continuation prompt, still requiring its own entry trigger and exit rules. As an exit manager: a long held through green bars is tightened or partially closed when the color degrades to blue, and many plans treat a full flip to red as a hard exit.

**Short:** As a timing cue: the color flip out of red or blue into green after a pullback is a common continuation prompt, still requiring its own entry trigger and exit rules.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** As a multi-timeframe gate: weekly impulse color restricts daily trades, or daily restricts intraday, following Elder's original triple-screen usage.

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
- Tier assigned by content rule: direction + explicit entry + exit; stop/target/management not documented (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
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
