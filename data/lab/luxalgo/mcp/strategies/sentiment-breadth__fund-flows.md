---
strategy_name: "fund flows"
slug: "fund-flows"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/fund-flows/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "inferred"
---

# fund flows

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/fund-flows/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | daily, weekly |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Contrarian extremes: record inflows after a long advance, or capitulation-scale outflows into a low, mark one-sided crowd positioning, similar in spirit to the Fear & Greed Index.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** Volume and flow are therefore different things: an ETF can trade billions in a session with zero net creations, meaning existing shares simply changed owners.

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
- Library states there is no indicator implementation for this concept, so no Pine source exists.
- No indicator source available; spec derived from the concept page alone.
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
