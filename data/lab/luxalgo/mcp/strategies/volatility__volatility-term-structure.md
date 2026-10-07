---
strategy_name: "volatility term structure"
slug: "volatility-term-structure"
family: "volatility"
source_url: "https://www.luxalgo.com/library/concept/volatility-term-structure/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# volatility term structure

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/volatility-term-structure/
- **Family:** Volatility (`volatility`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Read the ordering on the latest bar: short below long is the upward-sloping norm; short above long is inversion.

**Short:** Read the ordering on the latest bar: short below long is the upward-sloping norm; short above long is inversion.

## Exit Rules

**Long:** As a regime dashboard: stacking short and long lookback volatility on one panel shows whether current conditions are a fresh spike, a settling aftermath, or an established calm, which feeds stop widths, target distances, and position sizing. As a settings guide: a short end far below the long end means exits sized from long-window measures such as ATR bands are generous for current conditions and can be tightened; a flattening or inverting curve is the cue to widen them again.

**Short:** As a regime dashboard: stacking short and long lookback volatility on one panel shows whether current conditions are a fresh spike, a settling aftermath, or an established calm, which feeds stop widths, target distances, and position sizing. As a settings guide: a short end far below the long end means exits sized from long-window measures such as ATR bands are generous for current conditions and can be tightened; a flattening or inverting curve is the cue to widen them again.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** As a regime dashboard: stacking short and long lookback volatility on one panel shows whether current conditions are a fresh spike, a settling aftermath, or an established calm, which feeds stop widths, target distances, and position sizing.

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Trade Management: none beyond the stop and target above (source does not document management)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- Entry rule comes from the concept's "how to identify" trigger step rather than a trading-section rule.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + exit; stop/target/management not documented (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
