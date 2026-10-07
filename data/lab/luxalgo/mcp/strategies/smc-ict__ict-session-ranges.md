---
strategy_name: "ICT session ranges"
slug: "ict-session-ranges"
family: "smc-ict"
source_url: "https://www.luxalgo.com/library/concept/ict-session-ranges/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# ICT session ranges

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/ict-session-ranges/
- **Family:** SMC / ICT (`smc-ict`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** To frame the next day's extremes: the projected deviations act as candidate zones for the daily high or low, watched most closely in the hours around the London open after a quiet overnight consolidation.

**Short:** To frame the next day's extremes: the projected deviations act as candidate zones for the daily high or low, watched most closely in the hours around the London open after a quiet overnight consolidation.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** To frame the next day's extremes: the projected deviations act as candidate zones for the daily high or low, watched most closely in the hours around the London open after a quiet overnight consolidation. As a manipulation reference: an early London run through one side of the Asian range is a classic candidate for the Judas swing, the false leg of the day's accumulation–manipulation–distribution sequence, with the true expansion expected the other way.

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
- No indicator source available; spec derived from the concept page alone.
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- Rule is stated for the move's own direction (pole/impulse) or as a mirror image, so it applies to both sides; the source does not pin a single side.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
