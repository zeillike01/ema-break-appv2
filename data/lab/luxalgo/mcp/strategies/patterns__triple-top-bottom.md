---
strategy_name: "triple top/bottom"
slug: "triple-top-bottom"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/triple-top-bottom/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# triple top/bottom

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/triple-top-bottom/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Fading the third test: traders who read the level as strong resistance or support sometimes fade the third touch directly, with a tight stop beyond the extremes, accepting that a clean break through would stop them out.

**Short:** Fading the third test: traders who read the level as strong resistance or support sometimes fade the third touch directly, with a tight stop beyond the extremes, accepting that a clean break through would stop them out.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** Breakout trading: enter on the confirming break, stop beyond the nearest reaction swing, and project the pattern height via the measure rule; waiting for a retest of the broken level is the common conservative variant.
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Trade Management: none beyond the stop and target above (source does not document management)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- Rule is stated for the move's own direction (pole/impulse) or as a mirror image, so it applies to both sides; the source does not pin a single side.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
