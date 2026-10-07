---
strategy_name: "mitigation block"
slug: "mitigation-block"
family: "smc-ict"
source_url: "https://www.luxalgo.com/library/concept/mitigation-block/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "partial"
---

# mitigation block

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/mitigation-block/
- **Family:** smc-ict
- **Quality Tier:** Tier 1
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | mitigation block |
| Parameters | not specified |

## Entry Rules

**Long:**
- As a continuation entry after a trend change: once structure shifts, the retracement into the mitigation block offers an entry in the new direction with a stop beyond the zone or beyond the failed swing.
- As part of a reversal checklist: a failed swing, a displacement break, and a return to the block is a complete sequence some traders require in full before acting, rather than trading the zone in isolation.
- As a confluence layer: mitigation blocks that overlap a fair value gap or a higher-timeframe level are generally weighted more heavily than a lone zone.

**Short:**
not specified (mirror of long rules; source describes long side explicitly)

## Exit Rules

**Long:**
- As a continuation entry after a trend change: once structure shifts, the retracement into the mitigation block offers an entry in the new direction with a stop beyond the zone or beyond the failed swing.
- As part of a reversal checklist: a failed swing, a displacement break, and a return to the block is a complete sequence some traders require in full before acting, rather than trading the zone in isolation.
- With honest expectations: zones fail regularly, first tests are treated as more reliable than repeat visits in most order-block frameworks, and acceptance through the block is the signal to stand down rather than argue.

**Short:**
- As a continuation entry after a trend change: once structure shifts, the retracement into the mitigation block offers an entry in the new direction with a stop beyond the zone or beyond the failed swing.
- As part of a reversal checklist: a failed swing, a displacement break, and a return to the block is a complete sequence some traders require in full before acting, rather than trading the zone in isolation.
- With honest expectations: zones fail regularly, first tests are treated as more reliable than repeat visits in most order-block frameworks, and acceptance through the block is the signal to stand down rather than argue.

## Risk Management

- **Stop Loss:**
- As a continuation entry after a trend change: once structure shifts, the retracement into the mitigation block offers an entry in the new direction with a stop beyond the zone or beyond the failed swing.
- **Take Profit:**
not specified
- **Trade Management:**
not specified
- **Position Sizing:**
not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the traded timeframe; volume where referenced.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14) (fallback where source silent)
- Take Profit: 2 x risk (assumed)
- Position Sizing: 1% account risk per trade (assumed)
- Fees/Slippage: 0.05% per side (assumed)

## Extraction Notes
- Direction not stated in source; spec defaults to Both for backtestability.
- Fields marked "not specified" (asset class, timeframe, indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- Short rules mirrored from long description; source details long side.
- No Pine source available; rules from concept page alone.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No timeframe stated; Backtest Assumptions default to 1H.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Not available for this concept (confidence: partial).
