---
strategy_name: "centerline regime"
slug: "centerline-regime"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/centerline-regime/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# centerline regime

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/centerline-regime/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | intraday, Intraday, higher timeframe |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** As a trade filter: longs only while the oscillator holds above its midline (RSI above 50, MACD above zero), shorts only below, a cheap regime gate layered onto other entries.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** ### Does the centerline regime work intraday? The mechanics carry to any timeframe, but shorter timeframes spend more time ranging, so midline whipsaw increases and session opens or news cause flips that mean little.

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
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
