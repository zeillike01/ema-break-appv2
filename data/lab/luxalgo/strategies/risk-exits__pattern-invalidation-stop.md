---
strategy_name: "pattern-invalidation stop"
slug: "pattern-invalidation-stop"
family: "risk-exits"
source_url: "https://www.luxalgo.com/library/concept/pattern-invalidation-stop/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "partial"
---

# pattern-invalidation stop

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/pattern-invalidation-stop/
- **Family:** risk-exits
- **Quality Tier:** Tier 1
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | pattern-invalidation stop |
| Parameters | not specified |

## Entry Rules

**Long:**
- As the default stop for pattern-based entries: breakouts, reversal structures, and harmonic completions all carry built-in invalidation geometry, and the stop simply enforces it.
- As a risk-reward filter before entry: comparing the invalidation distance against the pattern's measured objective (via the measure rule) rejects setups whose stop is too far relative to the target, before any money is at risk.

**Short:**
not specified (mirror of long rules; source describes long side explicitly)

## Exit Rules

**Long:**
- As the default stop for pattern-based entries: breakouts, reversal structures, and harmonic completions all carry built-in invalidation geometry, and the stop simply enforces it.
- As a risk-reward filter before entry: comparing the invalidation distance against the pattern's measured objective (via the measure rule) rejects setups whose stop is too far relative to the target, before any money is at risk.
- Combined with failure statistics: how often a pattern fails, and how far failed instances typically travel beyond the boundary, informs both the buffer size and whether the pattern is worth trading at all; pattern failure statistics make this concrete.

**Short:**
- As the default stop for pattern-based entries: breakouts, reversal structures, and harmonic completions all carry built-in invalidation geometry, and the stop simply enforces it.
- As a risk-reward filter before entry: comparing the invalidation distance against the pattern's measured objective (via the measure rule) rejects setups whose stop is too far relative to the target, before any money is at risk.
- Combined with failure statistics: how often a pattern fails, and how far failed instances typically travel beyond the boundary, informs both the buffer size and whether the pattern is worth trading at all; pattern failure statistics make this concrete.

## Risk Management

- **Stop Loss:**
- As the default stop for pattern-based entries: breakouts, reversal structures, and harmonic completions all carry built-in invalidation geometry, and the stop simply enforces it.
- As a risk-reward filter before entry: comparing the invalidation distance against the pattern's measured objective (via the measure rule) rejects setups whose stop is too far relative to the target, before any money is at risk.
- **Take Profit:**
not specified
- **Trade Management:**
- In many implementations the invalidation stop is only the initial stop: once the trade works, management hands over to a trailing method, since the original pattern's boundary becomes irrelevant as new structure forms.
- **Position Sizing:**
position sizing honest: the stop distance is dictated by the pattern's geometry, and size is solved backwards from it so the loss at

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
- Fields marked "not specified" (asset class, timeframe, indicator parameters, session filter, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- Short rules mirrored from long description; source details long side.
- No Pine source available; rules from concept page alone.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No timeframe stated; Backtest Assumptions default to 1H.

## Pine Script Source (if available)
Not available for this concept (confidence: partial).
