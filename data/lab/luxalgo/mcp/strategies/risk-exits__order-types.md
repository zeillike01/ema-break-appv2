---
strategy_name: "order types"
slug: "order-types"
family: "risk-exits"
source_url: "https://www.luxalgo.com/library/concept/order-types/"
quality_tier: "Tier 1"
direction: "Long"
source_confidence: "partial"
---

# order types

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/order-types/
- **Family:** Risk & Exits (`risk-exits`)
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

**Long:** Matching entry style to type: stop orders above resistance for breakout entries, limit orders at support or a retracement level for pullback entries, market orders when immediacy matters more than the spread.

**Short:** not specified

## Exit Rules

**Long:** Structuring exits: scaling out rests limit targets at several levels against a single protective stop, usually OCO-linked so the stop quantity shrinks as targets fill, while trailing exits amend the stop along the chosen trailing method.

**Short:** Structuring exits: scaling out rests limit targets at several levels against a single protective stop, usually OCO-linked so the stop quantity shrinks as targets fill, while trailing exits amend the stop along the chosen trailing method.

## Risk Management

- **Stop Loss:** Protecting positions: stop-market for the hard stop, since a fill with slippage beats no fill in a runaway move, with stop-limit reserved for thin instruments where a momentary wick would otherwise eject the position at a distorted price. Structuring exits: scaling out rests limit targets at several levels against a single protective stop, usually OCO-linked so the stop quantity shrinks as targets fill, while trailing exits amend the stop along the chosen trailing method.
- **Take Profit:** Structuring exits: scaling out rests limit targets at several levels against a single protective stop, usually OCO-linked so the stop quantity shrinks as targets fill, while trailing exits amend the stop along the chosen trailing method.
- **Trade Management:** Working scale-ins: DCA plans and deliberate averaging down rest a ladder of limit orders at staged prices, while pyramiding adds with stop orders so each addition requires the move to keep proving itself. Structuring exits: scaling out rests limit targets at several levels against a single protective stop, usually OCO-linked so the stop quantity shrinks as targets fill, while trailing exits amend the stop along the chosen trailing method.
- **Position Sizing:** A Risk, Sizing & Exits reference entry (Orders & execution) in the LuxAlgo Library: explained, not implemented as a chart indicator. A strategy that trades often can see its edge consumed by spreads and slippage, so order-type selection belongs in the plan alongside [sizing bases](https://www.luxalgo.com/library/concept/sizing-bases/) and [loss-control rules](https://www.luxalgo.com/library/concept/loss-control-rules/) rather than being an afterthought.

## Filters
- **Session:** Day orders die at the session close, good-till-canceled (GTC) orders persist until filled or removed, immediate-or-cancel (IOC) fills what it can instantly and cancels the rest, and fill-or-kill (FOK) executes in full immediately or not at all.

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
_No Pine source available for this concept._
