---
strategy_name: "Know Sure Thing"
slug: "know-sure-thing"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/know-sure-thing/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# Know Sure Thing

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/know-sure-thing/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily, weekly, monthly, Intraday |
| Indicators | `know-sure-thing` |
| Parameters | ROC Length #1=10, ROC Length #2=15, ROC Length #3=20, ROC Length #4=30, SMA Length #1=10, SMA Length #2=10, SMA Length #3=10, SMA Length #4=15, Signal Length=9 |

## Entry Rules

**Long:** Signal-line crossovers as the primary trigger: KST crossing above its signal after a sustained decline is the classic buy-side read, mirrored on the sell side; on monthly parameters these are infrequent, cycle-scale events.

**Short:** Signal-line crossovers as the primary trigger: KST crossing above its signal after a sustained decline is the classic buy-side read, mirrored on the sell side; on monthly parameters these are infrequent, cycle-scale events.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** Intraday use requires re-deriving parameters and accepting that the business-cycle logic behind the weighting has no clear analogue at minute scale.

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
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Know Sure Thing", "KST", overlay = false, precision = 2)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
SETTINGS_GROUP = "Settings"
STYLE_GROUP    = "Style"

BULL_COLOR    = #089981 // KST above zero
BEAR_COLOR    = #f23645 // KST below zero
NEUTRAL_COLOR = #787b86 // zero line
ACCENT_COLOR  = #ff9800 // signal line - the one accent

FILL_LINE_TRANSP = 60  // gradient transparency at the KST line
FILL_ZERO_TRANSP = 100 // gradient transparency at the zero line
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
rocLength1Input = input.int(10, "ROC Length #1", minval = 1, group = SETTINGS_GROUP, tooltip = "Lookback of the first (shortest) rate of change.")
rocLength2Input = input.int(15, "ROC Length #2", minval = 1, group = SETTINGS_GROUP, tooltip = "Lookback of the second rate of change.")
rocLength3Input = input.int(20, "ROC Length #3", minval = 1, group = SETTINGS_GROUP, tooltip = "Lookback of the third rate of change.")
rocLength4Input = input.int(30, "ROC Length #4", minval = 1, group = SETTINGS_GROUP, tooltip = "Lookback of the fourth (longest) rate of change.")

smaLength1Input = input.int(10, "SMA Length #1", minval = 1, group = SETTINGS_GROUP, tooltip = "Smoothing length applied to the first rate of change (RCMA #1).")
smaLength2Input = input.int(10, "SMA Length #2", minval = 1, group = SETTINGS_GROUP, tooltip = "Smoothing length applied to the second rate of change (RCMA #2).")
smaLength3Input = input.int(10, "SMA Length #3", minval = 1, group = SETTINGS_GROUP, tooltip = "Smoothing length applied to the third rate of change (RCMA #3).")
smaLength4Input = input.int(15, "SMA Length #4", minval = 1, group = SETTINGS_GROUP, tooltip = "Smoothing length applied to the fourth rate of change (RCMA #4).")

signalLengthInput = input.int(9, "Signal Length", minval = 1, group = SETTINGS_GROUP, tooltip = "Simple moving average length of the signal line.")

bullColorInput   = input.color(BULL_COLOR, "Bullish", inline = "kst", group = STYLE_GROUP, tooltip = "Color of the KST line while above zero.")
bearColorInput   = input.color(BEAR_COLOR, "Bearish", inline = "kst", group = STYLE_GROUP, tooltip = "Color of the KST line while below zero.")
signalColorInput = input.color(ACCENT_COLOR, "Signal", group = STYLE_GROUP, tooltip = "Color of the signal line.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
rcma1 = ta.sma(ta.roc(close, rocLength1Input), smaLength1Input)
rcma2 = ta.sma(ta.roc(close, rocLength2Input), smaLength2Input)
rcma3 = ta.sma(ta.roc(close, rocLength3Input), smaLength3Input)
rcma4 = ta.sma(ta.roc(close, rocLength4Input), smaLength4Input)

kst        = rcma1 + 2 * rcma2 + 3 * rcma3 + 4 * rcma4
signalLine = ta.sma(kst, signalLengthInput)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
kstColor = kst >= 0 ? bullColorInput : bearColorInput

kstPlotId  = plot(kst, "KST", kstColor)
zeroPlotId = plot(0, "Zero Anchor", color(na), editable = false, display = display.none)
plot(signalLine, "Signal", signalColorInput)

fill(kstPlotId, zeroPlotId, top_value = kst >= 0 ? kst : 0, bottom_value = kst >= 0 ? 0 : kst, top_color = color.new(kstColor, kst >= 0 ? FILL_LINE_TRANSP : FILL_ZERO_TRANSP), bottom_color = color.new(kstColor, kst >= 0 ? FILL_ZERO_TRANSP : FILL_LINE_TRANSP), title = "KST Gradient")

hline(0, "Zero", color = NEUTRAL_COLOR, linestyle = hline.style_dashed)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
bullishCross     = ta.crossover(kst, signalLine)
bearishCross     = ta.crossunder(kst, signalLine)
bullishZeroCross = ta.crossover(kst, 0)
bearishZeroCross = ta.crossunder(kst, 0)

alertcondition(bullishCross, "Bullish Cross", "KST crossed above its signal line")
alertcondition(bearishCross, "Bearish Cross", "KST crossed below its signal line")
alertcondition(bullishZeroCross, "Bullish Zero Cross", "KST crossed above zero")
alertcondition(bearishZeroCross, "Bearish Zero Cross", "KST crossed below zero")
//----------------------------------------------------------------------------------------------------------------------}
```
