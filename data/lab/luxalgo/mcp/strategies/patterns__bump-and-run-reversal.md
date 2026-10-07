---
strategy_name: "bump-and-run reversal"
slug: "bump-and-run-reversal"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/bump-and-run-reversal/"
quality_tier: "Tier 1"
direction: "Short"
source_confidence: "partial"
---

# bump-and-run reversal

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/bump-and-run-reversal/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 1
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

**Short:** Filtering: because steep advances sometimes keep going, many traders demand additional evidence such as climactic volume at the top or a clear lower high before acting; an early short into the bump itself is the pattern's most expensive misuse.

## Exit Rules

**Long:** Reversal entry on the trendline break: the standard tactic is to short (or exit longs) when price closes below the lead-in trendline after a mature bump, with a stop above the retest high. Profit protection in runaway longs: holders of a position that has gone parabolic can trail risk beneath the lead-in trendline, staying with the move while the acceleration lasts but exiting mechanically when it fails.

**Short:** Reversal entry on the trendline break: the standard tactic is to short (or exit longs) when price closes below the lead-in trendline after a mature bump, with a stop above the retest high. Downside objectives: a common approach projects the bump height below the trendline break, in the spirit of the measure rule, though outcomes vary widely and partial retracements are common.

## Risk Management

- **Stop Loss:** Reversal entry on the trendline break: the standard tactic is to short (or exit longs) when price closes below the lead-in trendline after a mature bump, with a stop above the retest high.
- **Take Profit:** Downside objectives: a common approach projects the bump height below the trendline break, in the spirit of the measure rule, though outcomes vary widely and partial retracements are common.
- **Trade Management:** Profit protection in runaway longs: holders of a position that has gone parabolic can trail risk beneath the lead-in trendline, staying with the move while the acceleration lasts but exiting mechanically when it fails. Downside objectives: a common approach projects the bump height below the trendline break, in the spirit of the measure rule, though outcomes vary widely and partial retracements are common.
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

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
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
_No Pine source available for this concept._
