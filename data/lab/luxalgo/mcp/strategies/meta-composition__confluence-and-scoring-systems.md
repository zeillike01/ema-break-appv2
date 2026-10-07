---
strategy_name: "confluence & scoring systems"
slug: "confluence-and-scoring-systems"
family: "meta-composition"
source_url: "https://www.luxalgo.com/library/concept/confluence-and-scoring-systems/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# confluence & scoring systems

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/confluence-and-scoring-systems/
- **Family:** Meta & Composition (`meta-composition`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | higher-timeframe |
| Indicators | `luxalgo-signals-overlays`, `luxalgo-oscillator-matrix`, `signal-forge`, `market-sentiment-technicals`, `omni-flow-consensus`, `luxalgo-screener-s-o` |
| Parameters | not specified |

## Entry Rules

**Long:** As a trade filter: entries are only taken when the score clears a threshold, converting a stream of raw signals into a shorter list of higher-agreement candidates.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** As setup grading: A+, B, and C setups defined by criteria met, with position size scaled to grade rather than treating every signal identically.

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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
