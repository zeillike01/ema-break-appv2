---
strategy_name: "gap-and-go"
slug: "gap-and-go"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/gap-and-go/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "partial"
---

# gap-and-go

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/gap-and-go/
- **Family:** patterns
- **Quality Tier:** Tier 1
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | stock |
| Timeframe | day-trading (as referenced; default to 1H for backtest) |
| Indicators | gap-and-go |
| Parameters | not specified |

## Entry Rules

**Long:**
- As a long momentum entry: an up gap that holds above the open, then breaks the premarket or opening-range high, with the stop under the low of the consolidation that preceded the break.

**Short:**
- As a filter in reverse: if price starts filling the gap in the first minutes, the go scenario is off, and many traders flip to the fade playbook or stand aside.
- On the short side: gap-downs that hold below the open and break the premarket low mirror the long playbook, with borrow availability and halt risk as added practical constraints.

## Exit Rules

**Long:**
- As a long momentum entry: an up gap that holds above the open, then breaks the premarket or opening-range high, with the stop under the low of the consolidation that preceded the break.
- As a filter in reverse: if price starts filling the gap in the first minutes, the go scenario is off, and many traders flip to the fade playbook or stand aside.
- For exit management: into a parabolic first-hour extension, exhaustion prints such as a doji at the highs or a two-bar reversal are common cues to take profit or tighten stops rather than round-trip the move.

**Short:**
- On the short side: gap-downs that hold below the open and break the premarket low mirror the long playbook, with borrow availability and halt risk as added practical constraints.

## Risk Management

- **Stop Loss:**
- As a long momentum entry: an up gap that holds above the open, then breaks the premarket or opening-range high, with the stop under the low of the consolidation that preceded the break.
- As a scan: gappers beyond a minimum percentage with elevated relative volume and a fresh catalyst form the morning watchlist from which individual setups are picked.
- **Take Profit:**
not specified
- **Trade Management:**
not specified
- **Position Sizing:**
risk as added practical constraints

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
- Fields marked "not specified" (indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- No Pine source available; rules from concept page alone.
- No explicit take-profit; Backtest Assumptions supply 2R.

## Pine Script Source (if available)
Not available for this concept (confidence: partial).
