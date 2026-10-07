---
strategy_name: "averaging down"
slug: "averaging-down"
family: "risk-exits"
source_url: "https://www.luxalgo.com/library/concept/averaging-down/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# averaging down

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/averaging-down/
- **Family:** Risk & Exits (`risk-exits`)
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

**Long:** As the engine of grid trading: a grid places layered limit buys below price across a defined trading range, intentionally averaging down inside the range and taking profit on each rung as price oscillates back.

**Short:** As the engine of grid trading: a grid places layered limit buys below price across a defined trading range, intentionally averaging down inside the range and taking profit on each rung as price oscillates back.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** As a diagnostic in trade review: repeated unplanned averaging down flags a process problem. Many risk plans ban it outright, or convert it into rules with fixed-fractional tranche sizing and a single hard stop for the combined position.
- **Take Profit:** In R-multiple accounting: pricing the whole ladder as one trade, total risk to the combined stop as 1R, keeps averaging systems inside the same R-multiple framework as everything else and exposes the true risk that per-tranche bookkeeping hides.
- **Trade Management:** Averaging down is adding to a losing position at better prices: buying more as price falls (or selling more as it rises against a short) so the average entry improves. Each add pulls the break-even price closer to the current market, which is the appeal, since a smaller bounce now recovers the whole position.
- **Position Sizing:** As a diagnostic in trade review: repeated unplanned averaging down flags a process problem. Many risk plans ban it outright, or convert it into rules with fixed-fractional tranche sizing and a single hard stop for the combined position.

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).

## Pine Script Source (if available)
_No Pine source available for this concept._
