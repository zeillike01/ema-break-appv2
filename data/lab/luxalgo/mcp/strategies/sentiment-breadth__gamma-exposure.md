---
strategy_name: "gamma exposure"
slug: "gamma-exposure"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/gamma-exposure/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# gamma exposure

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/gamma-exposure/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | daily, monthly, intraday |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** As a positioning cross-check: a net number built from heavy put buying tells a different story than the same number built from call overwriting, which is why GEX is often read next to put/call ratios.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** Gamma is the rate at which an option's delta changes as the underlying moves; aggregate exposure is estimated by multiplying each listed option's gamma by its [open interest](https://www.luxalgo.com/library/concept/open-interest/) and contract multiplier, then summing across strikes and expirations. The aggregated metric spread in the late 2010s through options-analytics services, with SqueezeMetrics' GEX white paper widely credited for popularizing the approach and the acronym; it entered mainstream commentary as index option volume and short-dated contracts boomed after 2020.

## Filters
- **Session:** That mechanical flow can amplify moves in both directions and is associated with wider intraday ranges. Because it comes from open interest plus a dealer-side convention, vendors publish different flip points, and the level shifts with positions and expirations, sometimes intraday.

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
