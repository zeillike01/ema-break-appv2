---
strategy_name: "Woodies CCI conventions"
slug: "woodies-cci-conventions"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/woodies-cci-conventions/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# Woodies CCI conventions

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/woodies-cci-conventions/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | intraday |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** The Zero-Line Reject is the workhorse trade, functioning like a momentum pullback entry: it buys resumption of an established trend rather than picking tops or bottoms.

**Short:** not specified

## Exit Rules

**Long:** As a complete intraday futures method: trend definition, entry patterns, and exits are all specified on the CCI panel, which appeals to traders who want mechanical structure.

**Short:** As a complete intraday futures method: trend definition, entry patterns, and exits are all specified on the CCI panel, which appeals to traders who want mechanical structure.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** As a complete intraday futures method: trend definition, entry patterns, and exits are all specified on the CCI panel, which appeals to traders who want mechanical structure.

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
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + exit; stop/target/management not documented (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
