---
strategy_name: "Accumulation/Distribution line"
slug: "accumulation-distribution-line"
family: "volume-orderflow"
source_url: "https://www.luxalgo.com/library/concept/accumulation-distribution-line/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# Accumulation/Distribution line

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/accumulation-distribution-line/
- **Family:** Volume & Flow (`volume-orderflow`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | intraday |
| Indicators | `accumulation-distribution` |
| Parameters | Slope Coloring=true |

## Entry Rules

**Long:** On intraday charts, compare the line against volume delta, which measures aggressive buying and selling directly instead of inferring it from close location.

**Short:** On intraday charts, compare the line against volume delta, which measures aggressive buying and selling directly instead of inferring it from close location.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** On intraday charts, compare the line against volume delta, which measures aggressive buying and selling directly instead of inferring it from close location.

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
- Entry rule comes from the concept's "how to identify" trigger step rather than a trading-section rule.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Accumulation/Distribution", "A/D", overlay = false, format = format.volume)
//----------------------------------------------------------------------------------------------------------------------}
// Constants
//----------------------------------------------------------------------------------------------------------------------{
BULL_COLOR    = #089981 // line rising - money flowing in (accumulation)
BEAR_COLOR    = #f23645 // line falling - money flowing out (distribution)
NEUTRAL_COLOR = #787b86 // flat bar, or slope coloring disabled
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
slopeColorInput = input.bool(true, "Slope Coloring", group = "Style", tooltip = "Color the line by its slope - bullish while rising (accumulation), bearish while falling (distribution).")
adColorInput    = input.color(NEUTRAL_COLOR, "A/D Line", group = "Style", tooltip = "Color of the Accumulation/Distribution Line when slope coloring is disabled or the line is flat.")
bullColorInput  = input.color(BULL_COLOR, "Rising", inline = "slope", group = "Style", tooltip = "Line color while the A/D Line rises.")
bearColorInput  = input.color(BEAR_COLOR, "Falling", inline = "slope", group = "Style", tooltip = "Line color while the A/D Line falls.")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
// Money flow volume = close location value * volume; per spec a flat bar (high == low) contributes 0
mfv = high == low ? 0.0 : (2 * close - low - high) / (high - low) * volume

var float adl = na
adl := nz(adl[1]) + mfv
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
adColor = slopeColorInput ? (adl > adl[1] ? bullColorInput : adl < adl[1] ? bearColorInput : adColorInput) : adColorInput

plot(adl, "A/D", color = adColor)
//----------------------------------------------------------------------------------------------------------------------}
```
