---
strategy_name: "three white soldiers"
slug: "three-white-soldiers"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/three-white-soldiers/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# three white soldiers

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/three-white-soldiers/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** As a delayed entry setup: because the third soldier frequently leaves price extended, many traders wait for a pullback toward the pattern's midpoint or the first candle's close rather than buying the third close.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** The stop below the pattern is far away by then, and short-term mean reversion is common after three long candles.
- **Take Profit:** Waiting for a partial retracement usually improves the reward-to-risk, at the cost of missing runaway cases.
- **Trade Management:** Waiting for a partial retracement usually improves the reward-to-risk, at the cost of missing runaway cases.
- **Position Sizing:** not specified

## Filters
- **Session:** The staircase of strong closes shows demand being renewed on every small dip: buyers accept slightly worse prices session after session and still finish each one in control. Opens inside the prior body mean each session began with a modest pullback that failed, evidence of buyers waiting below rather than chasing.

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).

## Pine Script Source (if available)
_No Pine source available for this concept._
