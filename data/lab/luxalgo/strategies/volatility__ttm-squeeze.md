---
strategy_name: "TTM Squeeze"
slug: "ttm-squeeze"
family: "volatility"
source_url: "https://www.luxalgo.com/library/concept/ttm-squeeze/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# TTM Squeeze

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/ttm-squeeze/
- **Family:** volatility
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily (as referenced; default to 1H for backtest) |
| Indicators | TTM Squeeze |
| Parameters | multiplier (default 2; multiplier in atr units (default 1.5 |

## Entry Rules

**Long:**
- As breakout preparation: a squeeze flags compression before a possible range expansion, so traders build watchlists from symbols in multi-bar squeezes instead of chasing moves already underway.
- Stacked across timeframes: squeezes forming simultaneously on, say, the hourly and daily charts are read as deeper compression, on the logic that nested coils release harder; that is a working assumption, not a guarantee.
- As a regime filter for other systems: squeeze-on periods mark quiet conditions where trend signals tend to whipsaw, so some strategies simply stand down until the squeeze releases.

**Short:**
- As a trigger: the classic entry acts on the first squeeze-off bar in the direction of the momentum histogram, then uses the histogram's fade toward zero to scale out or exit.

## Exit Rules

**Long:**
- As a trigger: the classic entry acts on the first squeeze-off bar in the direction of the momentum histogram, then uses the histogram's fade toward zero to scale out or exit.

**Short:**
- As a trigger: the classic entry acts on the first squeeze-off bar in the direction of the momentum histogram, then uses the histogram's fade toward zero to scale out or exit.

## Risk Management

- **Stop Loss:**
not specified
- **Take Profit:**
not specified
- **Trade Management:**
- As a trigger: the classic entry acts on the first squeeze-off bar in the direction of the momentum histogram, then uses the histogram's fade toward zero to scale out or exit.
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
- Pine source via catalog search (ttm-squeeze); concept page remains the primary rule source.
- No explicit stop-loss; Backtest Assumptions supply 1.5xATR(14).
- No explicit take-profit; Backtest Assumptions supply 2R.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: ttm-squeeze (via catalog search; concept has no directly linked implementation)

```pine
//@version=6
indicator("TTM Squeeze", shorttitle = "TTM Squeeze", overlay = false, format = format.price)

//---------------------------------------------------------------------------------------------------------------------}
// Constants
//---------------------------------------------------------------------------------------------------------------------{
BULL_COLOR        = #089981 // momentum histogram, positive side
BEAR_COLOR        = #f23645 // momentum histogram, negative side
SQUEEZE_ON_COLOR  = #ff9800 // zero-line dots while the Bollinger Bands sit inside the Keltner Channels
SQUEEZE_OFF_COLOR = #787b86 // zero-line dots while the Bollinger Bands sit outside the Keltner Channels
FADE_TRANSP       = 60      // transparency of histogram bars fading back toward zero
BG_TRANSP         = 90      // transparency of the optional squeeze-period background

//---------------------------------------------------------------------------------------------------------------------}
// Settings
//---------------------------------------------------------------------------------------------------------------------{
lengthInput = input.int(20, "Length", minval = 2
  , group   = "Settings"
  , tooltip = "Shared lookback, in bars, for the Bollinger Bands, the Keltner Channels, and the momentum regression. John Carter's original setting is 20.")

srcInput = input.source(close, "Source"
  , group   = "Settings"
  , tooltip = "Price series used for the shared moving average basis, the standard deviation, and the momentum displacement. Carter's original construction uses the close.")

bbMultInput = input.float(2.0, "Bollinger Bands Multiplier", minval = 0.1, step = 0.1
  , group   = "Settings"
  , tooltip = "Standard deviation multiplier for the Bollinger Bands. Default 2 standard deviations above and below the basis.")

kcMultInput = input.float(1.5, "Keltner Channels Multiplier", minval = 0.1, step = 0.1
  , group   = "Settings"
  , tooltip = "ATR multiplier for the Keltner Channels. Default 1.5 x ATR above and below the basis. A smaller multiplier narrows the channels and demands a tighter compression before the squeeze turns on.")

bullColorInput = input.color(BULL_COLOR, "Momentum Up", inline = "momentum"
  , group   = "Style"
  , tooltip = "Histogram color while momentum is positive. Bars building away from zero print solid, bars fading back toward zero print dimmed.")

bearColorInput = input.color(BEAR_COLOR, "Down", inline = "momentum"
  , group   = "Style"
  , tooltip = "Histogram color while momentum is negative. Bars building away from zero print solid, bars fading back toward zero print dimmed.")

sqzOnColorInput = input.color(SQUEEZE_ON_COLOR, "Squeeze On", inline = "state"
  , group   = "Style"
  , tooltip = "Zero-line dot color while the squeeze is on, i.e. while both Bollinger Bands sit fully inside the Keltner Channels.")

sqzOffColorInput = input.color(SQUEEZE_OFF_COLOR, "Off", inline = "state"
  , group   = "Style"
  , tooltip = "Zero-line dot color while the squeeze is off, i.e. while the Bollinger Bands trade outside the Keltner Channels.")

markFiresInput = input.bool(true, "Mark Squeeze Fires"
  , group   = "Style"
  , tooltip = "Draws a cross on the zero line on the fire bar - the first bar where the bands re-emerge outside the channels - colored by the side of the momentum histogram, the traditional directional lean of the release.")

highlightInput = input.bool(false, "Highlight Squeeze Periods"
  , group   = "Style"
  , tooltip = "Shades the pane background while the squeeze is on, making compressed regimes easy to spot when using the squeeze as a stand-down filter for other systems.")

//---------------------------------------------------------------------------------------------------------------------}
// Calculations
//---------------------------------------------------------------------------------------------------------------------{
// Both band systems are centered on the same simple moving average basis, per Carter's construction
basis    = ta.sma(srcInput, lengthInput)
dev      = bbMultInput * ta.stdev(srcInput, lengthInput)
atrValue = ta.atr(lengthInput)

bbUpper = basis + dev
bbLower = basis - dev
kcUpper = basis + kcMultInput * atrValue
kcLower = basis - kcMultInput * atrValue

bandsReady = not na(bbUpper) and not na(kcUpper)

// Squeeze state - on while both Bollinger Bands sit strictly inside the Keltner Channels, off otherwise.
// The squeeze fires on the first bar of the flip from on to off
squeezeOn    = bandsReady and bbUpper < kcUpper and bbLower > kcLower
squeezeStart = squeezeOn and not squeezeOn[1]
squeezeFire  = not squeezeOn and squeezeOn[1]

// Momentum - least-squares regression of the source's displacement from an anchor midway between
// the recent range midpoint and the moving average
rangeMid = math.avg(ta.highest(high, lengthInput), ta.lowest(low, lengthInput))
anchor   = math.avg(rangeMid, basis)
momentum = ta.linreg(srcInput - anchor, lengthInput, 0)

momPrev   = nz(momentum[1], momentum)
momPrev2  = nz(momentum[2], momPrev)
momRising = momentum > momPrev

// First bar where a momentum build turns back toward zero - the classic scale-out / stand-aside cue
positiveFade = momentum > 0 and momentum < momPrev and momPrev >= momPrev2
negativeFade = momentum < 0 and momentum > momPrev and momPrev <= momPrev2

//---------------------------------------------------------------------------------------------------------------------}
// Visuals
//---------------------------------------------------------------------------------------------------------------------{
bullMomColor = momRising ? bullColorInput : color.new(bullColorInput, FADE_TRANSP)
bearMomColor = momRising ? color.new(bearColorInput, FADE_TRANSP) : bearColorInput
momColor     = momentum >= 0 ? bullMomColor : bearMomColor
fireColor    = na(momentum) ? sqzOffColorInput : momentum >= 0 ? bullColorInput : bearColorInput

plot(momentum, "Momentum", color = momColor, linewidth = 1, style = plot.style_columns)
plot(bandsReady ? 0 : na, "Squeeze State", color = squeezeOn ? sqzOnColorInput : sqzOffColorInput, linewidth = 2, style = plot.style_circles)
plot(markFiresInput and squeezeFire ? 0 : na, "Squeeze Fire", color = fireColor, linewidth = 3, style = plot.style_cross)

bgcolor(highlightInput and squeezeOn ? color.new(sqzOnColorInput, BG_TRANSP) : na, title = "Squeeze Period Background")

//---------------------------------------------------------------------------------------------------------------------}
// Alerts
//---------------------------------------------------------------------------------------------------------------------{
alertcondition(squeezeStart, "Squeeze On", "TTM Squeeze on {{ticker}}: Bollinger Bands compressed inside the Keltner Channels - squeeze is on ({{interval}})")
alertcondition(squeezeFire, "Squeeze Fire", "TTM Squeeze fired on {{ticker}}: Bollinger Bands released outside the Keltner Channels ({{interval}})")
alertcondition(squeezeFire and momentum > 0, "Bullish Squeeze Fire", "TTM Squeeze fired on {{ticker}} with positive momentum - upside lean ({{interval}})")
alertcondition(squeezeFire and momentum < 0, "Bearish Squeeze Fire", "TTM Squeeze fired on {{ticker}} with negative momentum - downside lean ({{interval}})")
alertcondition(positiveFade, "Positive Momentum Fade", "TTM Squeeze on {{ticker}}: positive momentum began fading toward zero - common exit or stand-aside cue ({{interval}})")
alertcondition(negativeFade, "Negative Momentum Fade", "TTM Squeeze on {{ticker}}: negative momentum began fading toward zero - common exit or stand-aside cue ({{interval}})")

//---------------------------------------------------------------------------------------------------------------------}

```
