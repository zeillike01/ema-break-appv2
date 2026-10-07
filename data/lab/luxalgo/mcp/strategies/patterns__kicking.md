---
strategy_name: "kicking"
slug: "kicking"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/kicking/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "partial"
---

# kicking

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/kicking/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 1
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily, intraday, lower timeframe |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** As a scan-level filter: because strict kickers are rare, many traders run them as watchlist generators on daily equity charts and then manage entries on lower timeframes rather than buying the close of the second candle.

**Short:** As a scan-level filter: because strict kickers are rare, many traders run them as watchlist generators on daily equity charts and then manage entries on lower timeframes rather than buying the close of the second candle.

## Exit Rules

**Long:** For risk definition: the gap between the two bodies is the line in the sand; a close back inside it, filling the gap, is the standard invalidation, since the repricing thesis depends on the gap holding.

**Short:** For risk definition: the gap between the two bodies is the line in the sand; a close back inside it, filling the gap, is the standard invalidation, since the repricing thesis depends on the gap holding.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** The cost of that strength is scarcity, and looser real-world versions, with small shadows or partial gaps, dilute the signal in proportion.
- **Position Sizing:** With honest limits: post-gap chasing carries slippage and gap-risk of its own, the pattern is nearly absent in forex and crypto, and even textbook kickers can exhaust quickly when the gap itself consumed the news. Position sizing has to respect the enlarged range.

## Filters
- **Session:** Verify the gap survives the session: an intraday probe that fills the gap and recovers weakens the strict reading.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
_No Pine source available for this concept._
