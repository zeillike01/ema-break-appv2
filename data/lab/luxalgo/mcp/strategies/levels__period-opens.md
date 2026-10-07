---
strategy_name: "period opens"
slug: "period-opens"
family: "levels"
source_url: "https://www.luxalgo.com/library/concept/period-opens/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# period opens

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/period-opens/
- **Family:** Levels (`levels`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | weekly, monthly, lower-timeframe, daily |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** As a bias filter: above the weekly or monthly open, longs are favored and dips read as pullbacks within a positive period; below it the lean flips. Some intraday models trade only in the direction implied by the daily and weekly opens.

**Short:** As a bias filter: above the weekly or monthly open, longs are favored and dips read as pullbacks within a positive period; below it the lean flips. Some intraday models trade only in the direction implied by the daily and weekly opens.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** As a bias filter: above the weekly or monthly open, longs are favored and dips read as pullbacks within a positive period; below it the lean flips. Some intraday models trade only in the direction implied by the daily and weekly opens. In day-map construction: intraday traders layer the daily and weekly opens with session formula levels such as the central pivot range or floor pivots, trading the confluences and ignoring lone lines.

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
- No indicator source available; spec derived from the concept page alone.
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
