---
strategy_name: "extended risk-adjusted ratios"
slug: "extended-risk-adjusted-ratios"
family: "validation"
source_url: "https://www.luxalgo.com/library/concept/extended-risk-adjusted-ratios/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "partial"
---

# extended risk-adjusted ratios

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/extended-risk-adjusted-ratios/
- **Family:** Validation (`validation`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** Asymmetry screening: Omega and the tail ratio reward right-skewed return profiles, making them popular for evaluating trend-following and option-selling styles where volatility-based ratios mislead in opposite directions.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** Asymmetry screening: Omega and the tail ratio reward right-skewed return profiles, making them popular for evaluating trend-following and option-selling styles where volatility-based ratios mislead in opposite directions.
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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
