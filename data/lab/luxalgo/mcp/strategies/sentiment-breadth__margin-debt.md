---
strategy_name: "margin debt"
slug: "margin-debt"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/margin-debt/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "partial"
---

# margin debt

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/margin-debt/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | monthly, intraday |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** Deleveraging context: when prices fall fast, the margin debt trend helps judge whether forced selling has run its course, the equity-market version of the cascades familiar from crypto liquidations.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** Because credit and confidence expand together, margin debt rises through bull markets and contracts during deleveraging. ## Margin debt vs derivatives leverage gauges - **Open Interest** (https://www.luxalgo.com/library/concept/open-interest/): Counts outstanding futures and options contracts from exchange feeds in near real time; margin debt is brokerage borrowing reported once a month.

## Filters
- **Session:** It is one number per month for the entire market: no intraday values, no per-symbol breakdown, and nothing in any price or volume series from which a chart engine could derive it.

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
