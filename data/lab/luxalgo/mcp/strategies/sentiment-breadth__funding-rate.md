---
strategy_name: "funding rate"
slug: "funding-rate"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/funding-rate/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "partial"
---

# funding rate

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/funding-rate/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | hourly, 1h, 4h, 8h |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** As a carry input: delta-neutral desks short the perpetual against spot holdings when funding is persistently positive, harvesting the payments; the strategy carries basis, execution, and venue risk, not free yield.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** A funding rate is the periodic payment that keeps a perpetual futures contract tracking its underlying spot index. The rate is derived mainly from that premium, on many venues plus a small fixed interest component, and the payment equals the rate times position notional.

## Filters
- **Session:** not specified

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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
