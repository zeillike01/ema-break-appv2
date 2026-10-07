---
strategy_name: "accumulation-manipulation-distribution"
slug: "accumulation-manipulation-distribution"
family: "smc-ict"
source_url: "https://www.luxalgo.com/library/concept/accumulation-manipulation-distribution/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# accumulation-manipulation-distribution

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/accumulation-manipulation-distribution/
- **Family:** SMC / ICT (`smc-ict`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | daily, intraday, weekly |
| Indicators | `amd-fvg-trade-setup`, `htf-po3`, `ultimate-amd-indicator` |
| Parameters | Accumulation Length=30, Accumulation Range Max %=0.2, Max Search Window=10, 0.1, ATR Length=14, ATR SL Multiplier=2.0, Reward-to-Risk Ratio=2.0, false, true, Highlight Active Session Time=true |

## Entry Rules

**Long:** As entry timing: rather than buying inside the accumulation range, PO3 traders wait for the manipulation sweep and the displacement back through the range, then join the distribution leg on a retracement.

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
- **Session:** As a session map, one common intraday reading assigns the phases to sessions: Asia accumulates, the London open manipulates, and London into New York distributes, with killzones supplying the timing windows for each phase. Anchor the open. Choose the period you are framing and mark its opening price: commonly the midnight New York open for the day, Monday's open for the week, or a session open for intraday work.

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
indicator("AMD FVG Trade Setup", shorttitle="AMD FVG Trade", overlay=true, max_boxes_count=500)

// --- Settings ---
accLen   = input.int(30, "Accumulation Length", minval=5, group="AMD Logic")
accWidth = input.float(0.2, "Accumulation Range Max %", minval=0.1, step=0.1, group="AMD Logic")
manLook  = input.int(10, "Max Search Window", minval=1, group="AMD Logic")
fvgThreshold = input.float(0.1, "Min FVG Gap (ATR Multiplier)", minval=0.0, step=0.05, group="AMD Logic", tooltip="Minimum size of the FVG gap relative to ATR. Higher values require 'stronger' (larger) gaps.")

// Trade Settings
atrLen   = input.int(14, "ATR Length", group="Trade Settings")
atrMult  = input.float(2.0, "ATR SL Multiplier", step=0.1, group="Trade Settings")
rrr      = input.float(2.0, "Reward-to-Risk Ratio", step=0.1, group="Trade Settings")

// Session Settings
useSydney = input.bool(false, "🌏 Sydney Session (17:00-02:00 EST)", group="Sessions")
useTokyo  = input.bool(false, "🌏 Tokyo Session (19:00-04:00 EST)", group="Sessions")
useLondon = input.bool(false, "🌍 London Session (03:00-12:00 EST)", group="Sessions")
useNY     = input.bool(true, "🌎 New York Session (08:00-17:00 EST)", group="Sessions")
showSess  = input.bool(true, "Highlight Active Session Time", group="Sessions")

// Colors
accColor  = input.color(color.new(color.gray, 80), "Accumulation", group="Colors")
manColor  = input.color(color.new(#f23645, 75), "Manipulation (Bear)", group="Colors")
manColorB = input.color(color.new(#089981, 75), "Manipulation (Bull)", group="Colors")
tpColor   = input.color(color.new(#089981, 75), "Take Profit Box", group="Colors")
slColor   = input.color(color.new(#f23645, 75), "Stop Loss Box", group="Colors")
fvgColor  = input.color(color.new(color.white, 60), "FVG Color", group="Colors")
labelOffset = input.float(1.0, "Label Offset (ATR Multiplier)", group="Colors")

// --- Logic ---
inSession(sess) => not na(time(timeframe.period, sess, "America/New_York"))

isInAnySession = (useSydney and inSession("1700-0200")) or 
                 (useTokyo  and inSession("1900-0400")) or 
                 (useLondon and inSession("0300-1200")) or 
                 (useNY     and inSession("0800-1700"))

bgcolor(showSess and isInAnySession ? color.new(color.blue, 96) : na)

var float accHigh = na
var float accLow  = na
var int   accStartBar = na
var int   accEndBar = na
var bool  manipOccurredHigh = false
var bool  manipOccurredLow  = false
var float manipExtremum = na

// Trade State Management
var box tpBox = na
var box slBox = na
var float tpLevel = na
var float slLevel = na
var bool isTradeActive = false
var bool isBullishTrade = false

// Detect Accumulation
highs = ta.highest(high, accLen)
lows  = ta.lowest(low, accLen)
rangePct = (highs - lows) / lows * 100
isAccumulating = rangePct <= accWidth and isInAnySession

if isAccumulating
    accHigh := highs
    accLow  := lows
    accStartBar := bar_index - accLen + 1
    accEndBar := bar_index
    manipOccurredHigh := false
    manipOccurredLow  := false
    manipExtremum := na

// ATR Calculation
atr = ta.atr(atrLen)

// Update Active Trade Boxes
if isTradeActive
    tpBox.set_right(bar_index)
    slBox.set_right(bar_index)
    
    // Check Exit Conditions
    if isBullishTrade
        if low <= slLevel or high >= tpLevel
            isTradeActive := false
    else
        if high >= slLevel or low <= tpLevel
            isTradeActive := false

// Search for Manipulation and FVG
if not isAccumulating and not na(accHigh) and bar_index <= accEndBar + manLook and isInAnySession
    // Bearish Case
    if not manipOccurredHigh and not manipOccurredLow and high > accHigh
        manipOccurredHigh := true
        manipExtremum := high
    
    if manipOccurredHigh
        manipExtremum := math.max(manipExtremum, high)
        fvgGap = low[2] - high
        bearFVG = fvgGap > (atr * fvgThreshold) and close < accHigh
        
        if bearFVG and not isTradeActive
            // Pattern Visuals
            box.new(accStartBar, accHigh, accEndBar, accLow, bgcolor=accColor, border_color=na)
            box.new(accEndBar, manipExtremum, bar_index - 2, accHigh, bgcolor=manColor, border_color=na)
            box.new(bar_index - 2, low[2], bar_index, high, bgcolor=fvgColor, border_color=fvgColor, border_style=line.style_dotted)
            
            // Trade Setup
            slDist = atr * atrMult
            slLevel := close + slDist
            tpLevel := close - (slDist * rrr)
            isTradeActive  := true
            isBullishTrade := false
            
            tpBox := box.new(bar_index, close, bar_index, tpLevel, bgcolor=tpColor, border_color=na)
            slBox := box.new(bar_index, close, bar_index, slLevel, bgcolor=slColor, border_color=na)
            
            label.new(bar_index, high + (atr * labelOffset), "AMD Bearish", color=color.red, style=label.style_label_down, textcolor=color.white, size=size.tiny)
            alert("Bearish AMD Signal", alert.freq_once_per_bar)
            accHigh := na
            manipOccurredHigh := false

    // Bullish Case
    if not manipOccurredLow and not manipOccurredHigh and low < accLow
        manipOccurredLow := true
        manipExtremum := low
    
    if manipOccurredLow
        manipExtremum := math.min(manipExtremum, low)
        fvgGap = low - high[2]
        bullFVG = fvgGap > (atr * fvgThreshold) and close > accLow
        
        if bullFVG and not isTradeActive
            // Pattern Visuals
            box.new(accStartBar, accHigh, accEndBar, accLow, bgcolor=accColor, border_color=na)
            box.new(accEndBar, accLow, bar_index - 2, manipExtremum, bgcolor=manColorB, border_color=na)
            box.new(bar_index - 2, high[2], bar_index, low, bgcolor=fvgColor, border_color=fvgColor, border_style=line.style_dotted)
            
            // Trade Setup
            slDist = atr * atrMult
            slLevel := close - slDist
            tpLevel := close + (slDist * rrr)
            isTradeActive  := true
            isBullishTrade := true
            
            tpBox := box.new(bar_index, close, bar_index, tpLevel, bgcolor=tpColor, border_color=na)
            slBox := box.new(bar_index, close, bar_index, slLevel, bgcolor=slColor, border_color=na)
            
            label.new(bar_index, low - (atr * labelOffset), "AMD Bullish", color=color.green, style=label.style_label_up, textcolor=color.white, size=size.tiny)
            alert("Bullish AMD Signal", alert.freq_once_per_bar)
            accHigh := na
            manipOccurredLow := false
```
