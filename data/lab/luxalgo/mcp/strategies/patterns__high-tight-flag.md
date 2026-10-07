---
strategy_name: "high tight flag"
slug: "high-tight-flag"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/high-tight-flag/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# high tight flag

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/high-tight-flag/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | weekly |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Breakout entry within a growth framework: buy the move through the flag high on expanding volume, with a stop under the flag low or a fixed percentage below entry, the standard treatment in O'Neil-style base analysis.

**Short:** not specified

## Exit Rules

**Long:** Position management leans on the pattern's asymmetry: historical examples that worked often produced outsized continuation, so practitioners typically hold a core through normal shakeouts rather than exiting at the first target.

**Short:** Position management leans on the pattern's asymmetry: historical examples that worked often produced outsized continuation, so practitioners typically hold a core through normal shakeouts rather than exiting at the first target.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** The honest limitation is sample size: valid patterns are so rare that no trader accumulates a large personal sample, so risk per trade must assume the individual outcome is uncertain regardless of the pattern's aggregate record.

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
- Tier assigned by content rule: direction + explicit entry + exit; stop/target/management not documented (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
