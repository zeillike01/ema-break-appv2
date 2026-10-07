---
strategy_name: "swing failure pattern"
slug: "swing-failure-pattern"
family: "market-structure"
source_url: "https://www.luxalgo.com/library/concept/swing-failure-pattern/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# swing failure pattern

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/swing-failure-pattern/
- **Family:** market-structure
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | HTF Sweep Signals; Swing Failure Pattern (SFP) |
| Parameters | not specified |

## Entry Rules

**Long:**
- As the seed of codified setups: Sperandeo's 2B and the turtle soup play both wrap SFP logic, a failed marginal new extreme, in explicit entry and stop rules.

**Short:**
- As a reversal entry at extremes: short a bearish SFP of a swing high (or buy the bullish mirror) with the stop just beyond the sweep wick, targeting a rotation back through the trading range. The wick gives the trade an unusually well-defined invalidation.

## Exit Rules

**Long:**
- As a reversal entry at extremes: short a bearish SFP of a swing high (or buy the bullish mirror) with the stop just beyond the sweep wick, targeting a rotation back through the trading range. The wick gives the trade an unusually well-defined invalidation.
- As sweep-plus-proof in Smart Money workflows: the SFP is the visible candlestick print of a stop run, and many traders treat it as the moment a suspected raid becomes tradeable rather than hypothetical.
- As an exit prompt for trend riders: an SFP against the position at a major level is a common cue to take profit or tighten stops, since the fuel beyond the level has just been spent.

**Short:**
- As a reversal entry at extremes: short a bearish SFP of a swing high (or buy the bullish mirror) with the stop just beyond the sweep wick, targeting a rotation back through the trading range. The wick gives the trade an unusually well-defined invalidation.

## Risk Management

- **Stop Loss:**
- As a reversal entry at extremes: short a bearish SFP of a swing high (or buy the bullish mirror) with the stop just beyond the sweep wick, targeting a rotation back through the trading range. The wick gives the trade an unusually well-defined invalidation.
- As sweep-plus-proof in Smart Money workflows: the SFP is the visible candlestick print of a stop run, and many traders treat it as the moment a suspected raid becomes tradeable rather than hypothetical.
- **Take Profit:**
not specified
- **Trade Management:**
not specified
- **Position Sizing:**
not specified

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
- Fields marked "not specified" (asset class, timeframe, indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No timeframe stated; Backtest Assumptions default to 1H.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: htf-sweep-signals

```pine
//@version=6
indicator("HTF Sweep Signals", overlay = true, max_boxes_count = 500, max_lines_count = 500, max_labels_count = 500)

// --- Group Name ---
// Inputs
tfInput = input.timeframe("240", title = "Higher Timeframe", tooltip = "The timeframe to calculate the sweep signals on.")
trendSignalsInput = input.bool(false, title = "Trend Signals", tooltip = "If enabled, bullish signals only print if the previous HTF candle was bullish (close > open), and bearish signals only print if the previous HTF candle was bearish (close < open).")

// --- Group Name ---
// Style Settings
bullColorInput = input.color(#089981, "Bullish Color", group = "Style")
bearColorInput = input.color(#f23645, "Bearish Color", group = "Style")

// --- Group Name ---
// Core Logic

// @function Formats a timeframe string to display in Hours (H) if applicable
f_format_tf(tf) =>
    tf_num = str.tonumber(tf)
    if not na(tf_num)
        if tf_num >= 60 and tf_num % 60 == 0
            str.tostring(tf_num / 60) + "H"
        else
            str.tostring(tf_num) + "m"
    else
        tf

// @function Calculates the sweep signals and returns the HTF bar data needed for the box
// @returns A tuple with boolean values for bullish/bearish signals, and bar bounds (time, time_close, high, low, open)
f_data(trendSignals) =>
    prevBull = close[1] > open[1]
    prevBear = close[1] < open[1]
    
    bull = low < low[1] and close > close[1] and (not trendSignals or prevBull)
    bear = high > high[1] and close < close[1] and (not trendSignals or prevBear)
    
    // Return the previous closed bar's data to be used safely with lookahead
    [bull[1], bear[1], time[1], time_close[1], high[1], low[1], open[1]]

// Fetch the signals and data from the higher timeframe using the standard non-repainting lookahead approach
[bullHTF, bearHTF, t_open, t_close, hHTF, lHTF, oHTF] = request.security(syminfo.tickerid, tfInput, f_data(trendSignalsInput), lookahead = barmerge.lookahead_on)

// Check if a new higher timeframe bar has started
isNewHTF = ta.change(time(tfInput)) != 0

// --- Visual Elements ---
// Calculate if the current chart timeframe is lower than the input HTF
isLTF = timeframe.in_seconds(timeframe.period) < timeframe.in_seconds(tfInput)

// For HTF chart plotting, calculate signals directly to avoid 1-bar delay
[localBull, localBear, _, _, _, _, _] = f_data(trendSignalsInput)
bullPlot = isLTF ? (bullHTF and isNewHTF) : localBull
bearPlot = isLTF ? (bearHTF and isNewHTF) : localBear

// Arrows for signals
plotshape(bullPlot, "Bullish Sweep", shape.triangleup, location.belowbar, color.new(bullColorInput, 0), size = size.small)
plotshape(bearPlot, "Bearish Sweep", shape.triangledown, location.abovebar, color.new(bearColorInput, 0), size = size.small)

if isNewHTF and isLTF
    labelText = f_format_tf(tfInput) + " Open"
    
    if bullHTF
        box.new(t_open, hHTF, t_close, lHTF, xloc = xloc.bar_time, border_color = color.new(bullColorInput, 0), border_style = line.style_dashed, bgcolor = color.new(bullColorInput, 90))
        line.new(t_open, oHTF, t_close, oHTF, xloc = xloc.bar_time, color = color.new(bullColorInput, 0), style = line.style_solid, width = 2)
        label.new(t_close, oHTF, labelText, xloc = xloc.bar_time, color = #00000000, style = label.style_label_left, textcolor = bullColorInput, size = size.small)
        
    if bearHTF
        box.new(t_open, hHTF, t_close, lHTF, xloc = xloc.bar_time, border_color = color.new(bearColorInput, 0), border_style = line.style_dashed, bgcolor = color.new(bearColorInput, 90))
        line.new(t_open, oHTF, t_close, oHTF, xloc = xloc.bar_time, color = color.new(bearColorInput, 0), style = line.style_solid, width = 2)
        label.new(t_close, oHTF, labelText, xloc = xloc.bar_time, color = #00000000, style = label.style_label_left, textcolor = bearColorInput, size = size.small)

```
