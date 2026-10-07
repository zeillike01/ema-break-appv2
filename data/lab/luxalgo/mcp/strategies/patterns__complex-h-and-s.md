---
strategy_name: "complex H&S"
slug: "complex-h-and-s"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/complex-h-and-s/"
quality_tier: "Tier 1"
direction: "Long"
source_confidence: "partial"
---

# complex H&S

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/complex-h-and-s/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 1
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

**Long:** Reversal entry on the neckline break, identical to the simple pattern: enter on a decisive close through the line, stop above the nearest right shoulder, and project the head-to-neckline height via the measure rule.

**Short:** not specified

## Exit Rules

**Long:** Reversal entry on the neckline break, identical to the simple pattern: enter on a decisive close through the line, stop above the nearest right shoulder, and project the head-to-neckline height via the measure rule.

**Short:** not specified

## Risk Management

- **Stop Loss:** Reversal entry on the neckline break, identical to the simple pattern: enter on a decisive close through the line, stop above the nearest right shoulder, and project the head-to-neckline height via the measure rule.
- **Take Profit:** Reversal entry on the neckline break, identical to the simple pattern: enter on a decisive close through the line, stop above the nearest right shoulder, and project the head-to-neckline height via the measure rule.
- **Trade Management:** not specified
- **Position Sizing:** Anticipatory positioning: once several left shoulders and a head are in place, some traders sell rallies into the projected right-shoulder zone, accepting that the pattern is unconfirmed and sizing accordingly.

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Trade Management: none beyond the stop and target above (source does not document management)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
