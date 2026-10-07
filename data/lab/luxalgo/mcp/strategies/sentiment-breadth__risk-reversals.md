---
strategy_name: "risk reversals"
slug: "risk-reversals"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/risk-reversals/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# risk reversals

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/risk-reversals/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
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

**Long:** By volatility traders trading skew itself, buying or selling risk reversals when the premium looks rich or cheap against realized asymmetry and prevailing implied volatility.

**Short:** By volatility traders trading skew itself, buying or selling risk reversals when the premium looks rich or cheap against realized asymmetry and prevailing implied volatility.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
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
- Take Profit: 2 x risk (source does not document a target)
- Trade Management: none beyond the stop and target above (source does not document management)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- Library states there is no indicator implementation for this concept, so no Pine source exists.
- No indicator source available; spec derived from the concept page alone.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
