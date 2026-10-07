---
strategy_name: "poor high/poor low"
slug: "poor-high-poor-low"
family: "volume-orderflow"
source_url: "https://www.luxalgo.com/library/concept/poor-high-poor-low/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "inferred"
---

# poor high/poor low

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/poor-high-poor-low/
- **Family:** Volume & Flow (`volume-orderflow`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | weekly |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** In boundary confluence: a poor extreme forming at a value area edge doubles the interest, an unfinished auction sitting exactly on the acceptance boundary, and such marks rank above poor extremes in open space.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** The alternatives are structural, placing invalidation beyond levels whose breach genuinely changes the trade's thesis, or accepting the poor extreme's revisit as scenario and sizing so the probe is survivable.

## Filters
- **Session:** Build the session's TPO profile and go straight to its extremes, where the quality judgment lives. Retire the mark on repair: a later session trading through the flat price or re-auctioning it properly closes the unfinished business.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Trade Management: none beyond the stop and target above (source does not document management)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
