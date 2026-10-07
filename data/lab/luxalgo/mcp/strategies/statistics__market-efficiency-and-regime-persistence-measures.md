---
strategy_name: "market efficiency & regime persistence measures"
slug: "market-efficiency-and-regime-persistence-measures"
family: "statistics"
source_url: "https://www.luxalgo.com/library/concept/market-efficiency-and-regime-persistence-measures/"
quality_tier: "Tier 1"
direction: "Long"
source_confidence: "partial"
---

# market efficiency & regime persistence measures

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/market-efficiency-and-regime-persistence-measures/
- **Family:** Statistics (`statistics`)
- **Quality Tier:** Tier 1
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | daily |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** Gating entries: trend and breakout logic enabled only above an efficiency threshold, with range tactics such as fades and band reversion taking over below it.

**Short:** not specified

## Exit Rules

**Long:** Setting expectations: the historical distribution of trend durations gives base rates for how long regimes have lasted, informing holding periods and trailing decisions without pretending to forecast the next one; probability cones extend the same base-rate thinking to price levels.

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** Setting expectations: the historical distribution of trend durations gives base rates for how long regimes have lasted, informing holding periods and trailing decisions without pretending to forecast the next one; probability cones extend the same base-rate thinking to price levels.
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
_No Pine source available for this concept._
