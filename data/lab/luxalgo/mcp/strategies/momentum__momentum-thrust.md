---
strategy_name: "momentum thrust"
slug: "momentum-thrust"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/momentum-thrust/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "partial"
---

# momentum thrust

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/momentum-thrust/
- **Family:** Momentum (`momentum`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | intraday, Intraday |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** With a short holding clock: burst-style traders enter on the ignition and exit into strength within a few days, on the premise that the move being traded is by definition brief; overstaying converts a thrust trade into an ordinary trend trade with a worse entry.

## Exit Rules

**Long:** not specified

**Short:** With a short holding clock: burst-style traders enter on the ignition and exit into strength within a few days, on the premise that the move being traded is by definition brief; overstaying converts a thrust trade into an ordinary trend trade with a worse entry.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** ### Do momentum thrusts work intraday? Intraday, session effects add noise, since opens and news prints produce thrust-shaped bars routinely, so intraday practitioners weight time of day and the quality of the preceding base more heavily than the bar itself.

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
