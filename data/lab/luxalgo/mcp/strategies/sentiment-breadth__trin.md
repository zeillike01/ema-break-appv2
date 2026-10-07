---
strategy_name: "TRIN"
slug: "trin"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/trin/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# TRIN

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/trin/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | Intraday, daily |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Flag extremes: spikes above roughly 2.0 have historically accompanied indiscriminate selling, while readings near 0.5 have marked one-sided buying.

**Short:** Flag extremes: spikes above roughly 2.0 have historically accompanied indiscriminate selling, while readings near 0.5 have marked one-sided buying.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** Intraday confirmation: index futures traders check whether a sell-off comes with a rising TRIN; falling prices with a flat TRIN suggest the move lacks broad volume participation.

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
- Entry rule comes from the concept's "how to identify" trigger step rather than a trading-section rule.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
