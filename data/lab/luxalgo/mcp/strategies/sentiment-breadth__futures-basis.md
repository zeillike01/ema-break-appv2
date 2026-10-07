---
strategy_name: "futures basis"
slug: "futures-basis"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/futures-basis/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# futures basis

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/futures-basis/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | weekly |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Carry harvesting: cash-and-carry desks buy spot and short futures when the annualized basis is rich against stablecoin or T-bill yields, the very force that fades extreme premiums.

**Short:** Carry harvesting: cash-and-carry desks buy spot and short futures when the annualized basis is rich against stablecoin or T-bill yields, the very force that fades extreme premiums.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** Annualize dated contracts by time to expiry so a weekly and a quarterly premium are comparable.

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
- Library states there is no indicator implementation for this concept, so no Pine source exists.
- No indicator source available; spec derived from the concept page alone.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
