---
strategy_name: "moving average crossovers"
slug: "moving-average-crossovers"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/moving-average-crossovers/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# moving average crossovers

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/moving-average-crossovers/
- **Family:** trend
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily (as referenced; default to 1H for backtest) |
| Indicators | Signal Forge; LuxAlgo® - Screener (S&O); Signal Moving Average |
| Parameters | not specified |

## Entry Rules

**Long:**
- As a regime filter rather than a trigger: many strategies only take longs while the fast average holds above the slow one, delegating actual entries to pullbacks or breakouts. A higher-timeframe trend filter is often this exact rule computed on a larger timeframe.
- As the raw material of derived indicators: MACD plots the distance between two EMAs, so its zero-line cross is a dual-MA crossover restated as an oscillator, with the spread's slope available before the cross completes.
- As a stacked read: plotting many lengths at once turns discrete crosses into a continuous alignment picture, the idea behind the MA ribbon and Guppy GMMA, where compression and fanning matter more than any single cross.

**Short:**
not specified (mirror of long rules; source describes long side explicitly)

## Exit Rules

**Long:**
- As a regime filter rather than a trigger: many strategies only take longs while the fast average holds above the slow one, delegating actual entries to pullbacks or breakouts. A higher-timeframe trend filter is often this exact rule computed on a larger timeframe.

**Short:**
- As a regime filter rather than a trigger: many strategies only take longs while the fast average holds above the slow one, delegating actual entries to pullbacks or breakouts. A higher-timeframe trend filter is often this exact rule computed on a larger timeframe.

## Risk Management

- **Stop Loss:**
- As a stacked read: plotting many lengths at once turns discrete crosses into a continuous alignment picture, the idea behind the MA ribbon and Guppy GMMA, where compression and fanning matter more than any single cross.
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
- Fields marked "not specified" (asset class, indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- Short rules mirrored from long description; source details long side.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: signal-forge

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Signal Forge", "Signal Forge", overlay=true, max_labels_count=500, max_lines_count=500)

//---------------------------------------------------------------------------------------------------------------------}
// Constants
//---------------------------------------------------------------------------------------------------------------------{
DATA                    = #DBDBDB
HEADERS                 = #808080
BACKGROUND              = #161616
BORDERS                 = #2E2E2E

TOP_RIGHT               = 'Top Right'
BOTTOM_RIGHT            = 'Bottom Right'
BOTTOM_LEFT             = 'Bottom Left'

TINY                    = 'Tiny'
SMALL                   = 'Small'
NORMAL                  = 'Normal'
LARGE                   = 'Large'
HUGE                    = 'Huge'

DASHBOARD_GROUP         = 'Dashboard'

dashboardTooltip        = 'Enable or disable the dashboards.'
dashboardSizeTooltip    = 'Select the dashboard size.'

//---------------------------------------------------------------------------------------------------------------------}
// Inputs
//---------------------------------------------------------------------------------------------------------------------{
grpLogic = 'Signal Logic'
requireAllInput = input.bool(true, 'Require All Enabled Indicators to Align', group = grpLogic, tooltip = 'If enabled, ALL checked indicators must agree to generate a signal. If disabled, ANY checked indicator can generate a signal.')

grpRisk = 'Risk Management (ATR)'
atrLenInput     = input.int(14, 'ATR Length', group = grpRisk)

enableTpInput   = input.bool(false, 'Take Profit', inline='tp', group = grpRisk)
tpMultInput     = input.float(2.0, 'Multiplier', inline='tp', step=0.1, group = grpRisk)

enableSlInput   = input.bool(false, 'Stop Loss', inline='sl', group = grpRisk)
slMultInput     = input.float(1.5, 'Multiplier', inline='sl', step=0.1, group = grpRisk)

enableTsInput   = input.bool(false, 'Trailing Stop', inline='ts', group = grpRisk)
tsMultInput     = input.float(1.0, 'Multiplier', inline='ts', step=0.1, group = grpRisk)

grpVisuals = 'Visuals'
orbDistInput    = input.float(1.5, 'Orb Distance (ATR)', group = grpVisuals, step=0.1)
orbSizeInput    = input.int(10, 'Orb Base Size', group = grpVisuals, minval=3, maxval=20)

grpSma = 'SMA Crossover'
enableSmaInput      = input.bool(true, 'Enable SMA Crossover', group = grpSma)
smaFastLenInput     = input.int(10, 'Fast Length', minval = 1, group = grpSma)
smaSlowLenInput     = input.int(20, 'Slow Length', minval = 1, group = grpSma)

grpRsi = 'RSI Filter'
enableRsiInput      = input.bool(false, 'Enable RSI Filter', group = grpRsi)
rsiLenInput         = input.int(14, 'RSI Length', minval = 1, group = grpRsi)
rsiLongLevelInput   = input.float(50, 'Long Above', group = grpRsi)
rsiShortLevelInput  = input.float(50, 'Short Below', group = grpRsi)

grpMacd = 'MACD Crossover'
enableMacdInput     = input.bool(false, 'Enable MACD Crossover', group = grpMacd)
macdFastLenInput    = input.int(12, 'Fast Length', minval = 1, group = grpMacd)
macdSlowLenInput    = input.int(26, 'Slow Length', minval = 1, group = grpMacd)
macdSignalLenInput  = input.int(9, 'Signal Length', minval = 1, group = grpMacd)

grpSt = 'Supertrend'
enableStInput       = input.bool(false, 'Enable Supertrend', group = grpSt)
stFactorInput       = input.float(3.0, 'Factor', minval = 0.1, step = 0.1, group = grpSt)
stLenInput          = input.int(10, 'Length', minval = 1, group = grpSt)

grpStoch = 'Stochastic'
enableStochInput    = input.bool(false, 'Enable Stochastic', group = grpStoch)
stochKInput         = input.int(14, 'K Length', minval = 1, group = grpStoch)
stochDInput         = input.int(3, 'D Length', minval = 1, group = grpStoch)
stochSmoothInput    = input.int(3, 'Smooth', minval = 1, group = grpStoch)

grpBb = 'Bollinger Bands'
enableBbInput       = input.bool(false, 'Enable BB Trend', group = grpBb, tooltip = 'Looks for price trading in the upper/lower half of the bands.')
bbLenInput          = input.int(20, 'Length', minval = 1, group = grpBb)
bbMultInput         = input.float(2.0, 'Multiplier', minval = 0.1, step = 0.1, group = grpBb)

grpEma = 'EMA Crossover'
enableEmaInput      = input.bool(false, 'Enable EMA Crossover', group = grpEma)
emaFastLenInput     = input.int(10, 'Fast Length', minval = 1, group = grpEma)
emaSlowLenInput     = input.int(20, 'Slow Length', minval = 1, group = grpEma)

grpAo = 'Awesome Oscillator'
enableAoInput       = input.bool(false, 'Enable AO', group = grpAo)

grpSar = 'Parabolic SAR'
enableSarInput      = input.bool(false, 'Enable Parabolic SAR', group = grpSar)
sarStartInput       = input.float(0.02, 'Start', step=0.01, group = grpSar)
sarIncInput         = input.float(0.02, 'Increment', step=0.01, group = grpSar)
sarMaxInput         = input.float(0.2, 'Max Value', step=0.1, group = grpSar)

grpCci = 'CCI Filter'
enableCciInput      = input.bool(false, 'Enable CCI Filter', group = grpCci)
cciLenInput         = input.int(20, 'Length', minval = 1, group = grpCci)
cciLongLevelInput   = input.float(0, 'Long Above', group = grpCci)
cciShortLevelInput  = input.float(0, 'Short Below', group = grpCci)

grpAdx = 'ADX Filter'
enableAdxInput      = input.bool(false, 'Enable ADX Filter', group = grpAdx)
adxLenInput         = input.int(14, 'ADX Smoothing', minval=1, group=grpAdx)
diLenInput          = input.int(14, 'DI Length', minval=1, group=grpAdx)
adxThresholdInput   = input.float(20, 'ADX Threshold', group=grpAdx)

dashboardInput          = input.bool(   true,       'Dashboards',   group = DASHBOARD_GROUP, tooltip = dashboardTooltip)
dashboardPositionInput  = input.string( TOP_RIGHT,  'Indicator Dashboard Position', group = DASHBOARD_GROUP, options = [TOP_RIGHT,BOTTOM_RIGHT,BOTTOM_LEFT])
perfDashboardPositionIn = input.string( BOTTOM_RIGHT, 'Performance Dashboard Position', group = DASHBOARD_GROUP, options = [TOP_RIGHT,BOTTOM_RIGHT,BOTTOM_LEFT])
dashboardSizeInput      = input.string( NORMAL,     'Size',         group = DASHBOARD_GROUP, tooltip = dashboardSizeTooltip,      options = [TINY,SMALL,NORMAL,LARGE,HUGE])

//---------------------------------------------------------------------------------------------------------------------}
// Calculations
//---------------------------------------------------------------------------------------------------------------------{
// SMA
smaFast = ta.sma(close, smaFastLenInput)
smaSlow = ta.sma(close, smaSlowLenInput)
smaBullish = smaFast > smaSlow
smaBearish = smaFast < smaSlow

// RSI
rsi = ta.rsi(close, rsiLenInput)
rsiBullish = rsi > rsiLongLevelInput
rsiBearish = rsi < rsiShortLevelInput

// MACD
[macdLine, signalLine, _] = ta.macd(close, macdFastLenInput, macdSlowLenInput, macdSignalLenInput)
macdBullish = macdLine > signalLine
macdBearish = macdLine < signalLine

// Supertrend
[stLine, stDir] = ta.supertrend(stFactorInput, stLenInput)
stBullish = stDir == -1
stBearish = stDir == 1

// Stochastic
k = ta.sma(ta.stoch(close, high, low, stochKInput), stochSmoothInput)
d = ta.sma(k, stochDInput)
stochBullish = k > 50 // Bullish in upper half
stochBearish = k < 50 // Bearish in lower half

// Bollinger Bands (Trend)
[bbMiddle, bbUpper, bbLower] = ta.bb(close, bbLenInput, bbMultInput)
bbBullish = close > bbMiddle
bbBearish = close < bbMiddle

// EMA
emaFast = ta.ema(close, emaFastLenInput)
emaSlow = ta.ema(close, emaSlowLenInput)
emaBullish = emaFast > emaSlow
emaBearish = emaFast < emaSlow

// Awesome Oscillator
ao = ta.sma(hl2, 5) - ta.sma(hl2, 34)
aoBullish = ao > 0
aoBearish = ao < 0

// Parabolic SAR
sar = ta.sar(sarStartInput, sarIncInput, sarMaxInput)
sarBullish = close > sar
sarBearish = close < sar

// CCI
cci = ta.cci(close, cciLenInput)
cciBullish = cci > cciLongLevelInput
cciBearish = cci < cciShortLevelInput

// ADX
[diPlus, diMinus, adx] = ta.dmi(diLenInput, adxLenInput)
adxBullish = adx > adxThresholdInput and diPlus > diMinus
adxBearish = adx > adxThresholdInput and diMinus > diPlus

atr = ta.atr(atrLenInput)

//---------------------------------------------------------------------------------------------------------------------}
// Standalone Performance Tracking
//---------------------------------------------------------------------------------------------------------------------{
bool[] bullArr = array.from(smaBullish, rsiBullish, macdBullish, stBullish, stochBullish, bbBullish, emaBullish, aoBullish, sarBullish, cciBullish, adxBullish)
bool[] bearArr = array.from(smaBearish, rsiBearish, macdBearish, stBearish, stochBearish, bbBearish, emaBearish, aoBearish, sarBearish, cciBearish, adxBearish)

var int[] indStates = array.new_int(11, 0)
var float[] indEntries = array.new_float(11, na)
var float[] indSlLevels = array.new_float(11, na)
var float[] indTpLevels = array.new_float(11, na)
var float[] indTsLevels = array.new_float(11, na)
var int[] indTotalTrades = array.new_int(11, 0)
var int[] indWinTrades = array.new_int(11, 0)
var bool[] prevBullArr = array.new_bool(11, false)
var bool[] prevBearArr = array.new_bool(11, false)

for i = 0 to 10
    bull = bullArr.get(i)
    bear = bearArr.get(i)
    state = indStates.get(i)
    entry = indEntries.get(i)
    sl = indSlLevels.get(i)
    tp = indTpLevels.get(i)
    ts = indTsLevels.get(i)
    
    prevBull = prevBullArr.get(i)
    prevBear = prevBearArr.get(i)
    
    bool indExitLong = false
    bool indExitShort = false
    float indLongExitPrice = na
    float indShortExitPrice = na

    if state == 1
        if enableSlInput and low <= sl
            indExitLong := true
            indLongExitPrice := sl
        else if enableTpInput and high >= tp
            indExitLong := true
            indLongExitPrice := tp
        else if enableTsInput and low <= ts
            indExitLong := true
            indLongExitPrice := ts
        else if bear
            indExitLong := true
            indLongExitPrice := close

    if state == -1
        if enableSlInput and high >= sl
            indExitShort := true
            indShortExitPrice := sl
        else if enableTpInput and low <= tp
            indExitShort := true
            indShortExitPrice := tp
        else if enableTsInput and high >= ts
            indExitShort := true
            indShortExitPrice := ts
        else if bull
            indExitShort := true
            indShortExitPrice := close

    if indExitLong
        ret = ((indLongExitPrice - entry) / entry) * 100
        indTotalTrades.set(i, indTotalTrades.get(i) + 1)
        if ret > 0
            indWinTrades.set(i, indWinTrades.get(i) + 1)
        indStates.set(i, 0)
        indSlLevels.set(i, na)
        indTpLevels.set(i, na)
        indTsLevels.set(i, na)
        state := 0

    if indExitShort
        ret = ((entry - indShortExitPrice) / entry) * 100
        indTotalTrades.set(i, indTotalTrades.get(i) + 1)
        if ret > 0
            indWinTrades.set(i, indWinTrades.get(i) + 1)
        indStates.set(i, 0)
        indSlLevels.set(i, na)
        indTpLevels.set(i, na)
        indTsLevels.set(i, na)
        state := 0

    enterLong = bull and not prevBull and state != 1
    enterShort = bear and not prevBear and state != -1
    
    if enterLong
        indStates.set(i, 1)
        indEntries.set(i, close)
        if enableSlInput
            indSlLevels.set(i, close - (atr * slMultInput))
        if enableTpInput
            indTpLevels.set(i, close + (atr * tpMultInput))
        if enableTsInput
            indTsLevels.set(i, close - (atr * tsMultInput))
        
    if enterShort
        indStates.set(i, -1)
        indEntries.set(i, close)
        if enableSlInput
            indSlLevels.set(i, close + (atr * slMultInput))
        if enableTpInput
            indTpLevels.set(i, close - (atr * tpMultInput))
        if enableTsInput
            indTsLevels.set(i, close + (atr * tsMultInput))

    if state == 1 and not enterLong and enableTsInput
        indTsLevels.set(i, math.max(indTsLevels.get(i), close - (atr * tsMultInput)))
        
    if state == -1 and not enterShort and enableTsInput
        indTsLevels.set(i, math.min(indTsLevels.get(i), close + (atr * tsMultInput)))

    prevBullArr.set(i, bull)
    prevBearArr.set(i, bear)

//---------------------------------------------------------------------------------------------------------------------}
// Signal Logic
//---------------------------------------------------------------------------------------------------------------------{
bool longCond = requireAllInput ? true : false
bool shortCond = requireAllInput ? true : false
bool anyEnabled = false

if enableSmaInput
    longCond := requireAllInput ? (longCond and smaBullish) : (longCond or smaBullish)
    shortCond := requireAllInput ? (shortCond and smaBearish) : (shortCond or smaBearish)
    anyEnabled := true

if enableRsiInput
    longCond := requireAllInput ? (longCond and rsiBullish) : (longCond or rsiBullish)
    shortCond := requireAllInput ? (shortCond and rsiBearish) : (shortCond or rsiBearish)
    anyEnabled := true

if enableMacdInput
    longCond := requireAllInput ? (longCond and macdBullish) : (longCond or macdBullish)
    shortCond := requireAllInput ? (shortCond and macdBearish) : (shortCond or macdBearish)
    anyEnabled := true

if enableStInput
    longCond := requireAllInput ? (longCond and stBullish) : (longCond or stBullish)
    shortCond := requireAllInput ? (shortCond and stBearish) : (shortCond or stBearish)
    anyEnabled := true

if enableStochInput
    longCond := requireAllInput ? (longCond and stochBullish) : (longCond or stochBullish)
    shortCond := requireAllInput ? (shortCond and stochBearish) : (shortCond or stochBearish)
    anyEnabled := true

if enableBbInput
    longCond := requireAllInput ? (longCond and bbBullish) : (longCond or bbBullish)
    shortCond := requireAllInput ? (shortCond and bbBearish) : (shortCond or bbBearish)
    anyEnabled := true

if enableEmaInput
    longCond := requireAllInput ? (longCond and emaBullish) : (longCond or emaBullish)
    shortCond := requireAllInput ? (shortCond and emaBearish) : (shortCond or emaBearish)
    anyEnabled := true

if enableAoInput
    longCond := requireAllInput ? (longCond and aoBullish) : (longCond or aoBullish)
    shortCond := requireAllInput ? (shortCond and aoBearish) : (shortCond or aoBearish)
    anyEnabled := true

if enableSarInput
    longCond := requireAllInput ? (longCond and sarBullish) : (longCond or sarBullish)
    shortCond := requireAllInput ? (shortCond and sarBearish) : (shortCond or sarBearish)
    anyEnabled := true

if enableCciInput
    longCond := requireAllInput ? (longCond and cciBullish) : (longCond or cciBullish)
    shortCond := requireAllInput ? (shortCond and cciBearish) : (shortCond or cciBearish)
    anyEnabled := true

if enableAdxInput
    longCond := requireAllInput ? (longCond and adxBullish) : (longCond or adxBullish)
    shortCond := requireAllInput ? (shortCond and adxBearish) : (shortCond or adxBearish)
    anyEnabled := true

if not anyEnabled
    longCond := false
    shortCond := false

//---------------------------------------------------------------------------------------------------------------------}
// Internal Backtester with Risk Management
//---------------------------------------------------------------------------------------------------------------------{
var int tradeState = 0 // 1 for long, -1 for short
var float entryPrice = na
var float slLevel = na
var float tpLevel = na
var float tsLevel = na

var int totalTrades = 0
var int winTrades = 0
var float netProfitPct = 0.0
var float grossProfit = 0.0
var float grossLoss = 0.0

bool exitLong = false
bool exitShort = false
float longExitPrice = na
float shortExitPrice = na

// 1. Evaluate Exits (Only if currently in a trade)
if tradeState == 1
    if enableSlInput and low <= slLevel
        exitLong := true
        longExitPrice := slLevel
    else if enableTpInput and high >= tpLevel
        exitLong := true
        longExitPrice := tpLevel
    else if enableTsInput and low <= tsLevel
        exitLong := true
        longExitPrice := tsLevel
    else if shortCond
        exitLong := true
        longExitPrice := close

if tradeState == -1
    if enableSlInput and high >= slLevel
        exitShort := true
        shortExitPrice := slLevel
    else if enableTpInput and low <= tpLevel
        exitShort := true
        shortExitPrice := tpLevel
    else if enableTsInput and high >= tsLevel
        exitShort := true
        shortExitPrice := tsLevel
    else if longCond
        exitShort := true
        shortExitPrice := close

// 2. Process Exits & Update Metrics
if exitLong
    float tradeRet = ((longExitPrice - entryPrice) / entryPrice) * 100
    netProfitPct += tradeRet
    totalTrades += 1
    if tradeRet > 0
        winTrades += 1
        grossProfit += tradeRet
    else
        grossLoss += math.abs(tradeRet)
    tradeState := 0
    slLevel := na
    tpLevel := na
    tsLevel := na

if exitShort
    float tradeRet = ((entryPrice - shortExitPrice) / entryPrice) * 100
    netProfitPct += tradeRet
    totalTrades += 1
    if tradeRet > 0
        winTrades += 1
        grossProfit += tradeRet
    else
        grossLoss += math.abs(tradeRet)
    tradeState := 0
    slLevel := na
    tpLevel := na
    tsLevel := na

// 3. Evaluate New Entries
bool enterLong = longCond and not (longCond[1] == true) and tradeState != 1
bool enterShort = shortCond and not (shortCond[1] == true) and tradeState != -1

if enterLong
    tradeState := 1
    entryPrice := close
    if enableSlInput
        slLevel := close - (atr * slMultInput)
    if enableTpInput
        tpLevel := close + (atr * tpMultInput)
    if enableTsInput
        tsLevel := close - (atr * tsMultInput)

if enterShort
    tradeState := -1
    entryPrice := close
    if enableSlInput
        slLevel := close + (atr * slMultInput)
    if enableTpInput
        tpLevel := close - (atr * tpMultInput)
    if enableTsInput
        tsLevel := close + (atr * tsMultInput)

// 4. Update Trailing Stop for Ongoing Trades
if tradeState == 1 and not enterLong and enableTsInput
    tsLevel := math.max(tsLevel, close - (atr * tsMultInput))
    
if tradeState == -1 and not enterShort and enableTsInput
    tsLevel := math.min(tsLevel, close + (atr * tsMultInput))

// 5. Visuals
float longGlowY = enterLong ? low - (atr * orbDistInput) : na
float shortGlowY = enterShort ? high + (atr * orbDistInput) : na

float currentWR = totalTrades > 0 ? (winTrades / totalTrades * 100) : 0
string wrText = str.tostring(currentWR, '#.#') + '%'

if enterLong
    line.new(bar_index, low, bar_index, longGlowY, color=color.new(#089981, 80), width=2)
    line.new(bar_index, low, bar_index, longGlowY, color=color.new(#089981, 40), width=1)
    label.new(bar_index, longGlowY, text=wrText, color=color.new(#000000, 100), textcolor=chart.fg_color, style=label.style_label_up, size=size.tiny)

if enterShort
    line.new(bar_index, high, bar_index, shortGlowY, color=color.new(#f23645, 80), width=2)
    line.new(bar_index, high, bar_index, shortGlowY, color=color.new(#f23645, 40), width=1)
    label.new(bar_index, shortGlowY, text=wrText, color=color.new(#000000, 100), textcolor=chart.fg_color, style=label.style_label_down, size=size.tiny)

plot(longGlowY, title="Long Glow 1", style=plot.style_circles, linewidth=orbSizeInput, color=color.new(#089981, 80))
plot(longGlowY, title="Long 
// ... [truncated at 20000 chars; full source via library_get_source_code]
```
