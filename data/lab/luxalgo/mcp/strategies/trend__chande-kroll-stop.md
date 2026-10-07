---
strategy_name: "Chande Kroll stop"
slug: "chande-kroll-stop"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/chande-kroll-stop/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Chande Kroll stop

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/chande-kroll-stop/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `chande-kroll-stop` |
| Parameters | 10, 1.0, 9 |

## Entry Rules

**Long:** As an entry filter: many users only take longs when price is above both lines and shorts when below both, treating the corridor between the lines as no-trade territory.

**Short:** As an entry filter: many users only take longs when price is above both lines and shorts when below both, treating the corridor between the lines as no-trade territory.

## Exit Rules

**Long:** As a trailing exit: longs are held while price stays above the long stop and closed when it closes below; shorts mirror this against the upper line. The second-pass smoothing means the stop ratchets rather than fluttering with every ATR change. Its limitations are those of every volatility stop: in tight congestion the two lines converge and produce alternating exits, and a single expansion bar can push the stop far from price, giving back open profit before the exit triggers. Position sizing should account for the stop distance actually plotted, not a fixed percentage.

**Short:** As a trailing exit: longs are held while price stays above the long stop and closed when it closes below; shorts mirror this against the upper line. The second-pass smoothing means the stop ratchets rather than fluttering with every ATR change. Its limitations are those of every volatility stop: in tight congestion the two lines converge and produce alternating exits, and a single expansion bar can push the stop far from price, giving back open profit before the exit triggers. Position sizing should account for the stop distance actually plotted, not a fixed percentage.

## Risk Management

- **Stop Loss:** Its limitations are those of every volatility stop: in tight congestion the two lines converge and produce alternating exits, and a single expansion bar can push the stop far from price, giving back open profit before the exit triggers. Position sizing should account for the stop distance actually plotted, not a fixed percentage.
- **Take Profit:** not specified
- **Trade Management:** As a trailing exit: longs are held while price stays above the long stop and closed when it closes below; shorts mirror this against the upper line. The second-pass smoothing means the stop ratchets rather than fluttering with every ATR change.
- **Position Sizing:** Its limitations are those of every volatility stop: in tight congestion the two lines converge and produce alternating exits, and a single expansion bar can push the stop far from price, giving back open profit before the exit triggers. Position sizing should account for the stop distance actually plotted, not a fixed percentage.

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Take Profit: 2 x risk (source does not document a target)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
```pine
//@version=6
indicator("Chande Kroll Stop", "CKS", overlay = true, format = format.price)
//----------------------------------------------------------------------------------------------------------------------}
// Settings
//----------------------------------------------------------------------------------------------------------------------{
pInput = input.int(10, "ATR Length (P)", minval = 1, group = "Settings"
  , tooltip = "Lookback used for both the ATR and the highest high / lowest low price extremes")

xInput = input.float(1.0, "ATR Multiplier (X)", minval = 0, step = 0.1, group = "Settings"
  , tooltip = "Multiplier applied to the ATR to offset the preliminary stops from the price extremes")

qInput = input.int(9, "Stop Length (Q)", minval = 1, group = "Settings"
  , tooltip = "Lookback over which the preliminary stops are extended into the final stop levels")

stopShortColorInput = input.color(#f23645, "Stop Short", group = "Style"
  , tooltip = "Color of the protective stop line for short positions")

stopLongColorInput = input.color(#089981, "Stop Long", group = "Style"
  , tooltip = "Color of the protective stop line for long positions")
//----------------------------------------------------------------------------------------------------------------------}
// Calculations
//----------------------------------------------------------------------------------------------------------------------{
atrValue = ta.atr(pInput)

firstHighStop = ta.highest(high, pInput) - xInput * atrValue
firstLowStop = ta.lowest(low, pInput) + xInput * atrValue

stopShort = ta.highest(firstHighStop, qInput)
stopLong = ta.lowest(firstLowStop, qInput)
//----------------------------------------------------------------------------------------------------------------------}
// Plots
//----------------------------------------------------------------------------------------------------------------------{
plot(stopShort, "Stop Short", stopShortColorInput)

plot(stopLong, "Stop Long", stopLongColorInput)
//----------------------------------------------------------------------------------------------------------------------}
// Alerts
//----------------------------------------------------------------------------------------------------------------------{
closeUnderLong = ta.crossunder(close, stopLong)
closeOverShort = ta.crossover(close, stopShort)

alertcondition(closeUnderLong, "Long Stop Hit", "Close crossed under the Chande Kroll long stop")

alertcondition(closeOverShort, "Short Stop Hit", "Close crossed over the Chande Kroll short stop")
//----------------------------------------------------------------------------------------------------------------------}
```
