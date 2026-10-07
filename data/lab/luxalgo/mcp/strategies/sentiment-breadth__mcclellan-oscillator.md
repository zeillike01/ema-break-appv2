---
strategy_name: "McClellan Oscillator"
slug: "mcclellan-oscillator"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/mcclellan-oscillator/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "partial"
---

# McClellan Oscillator

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/mcclellan-oscillator/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | daily, intraday, Daily |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** Extremes are read two ways: unusually deep negative readings flag washed-out selling that sometimes precedes rebounds, while extreme positives can mark either short-term overbought conditions or the kind of initiation surge studied under breadth thrusts.

## Exit Rules

**Long:** Confirm the calculation first: which universe it covers (NYSE, Nasdaq, or a custom basket) and whether it is raw or ratio-adjusted, because typical levels differ between versions.

**Short:** Confirm the calculation first: which universe it covers (NYSE, Nasdaq, or a custom basket) and whether it is raw or ratio-adjusted, because typical levels differ between versions.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** Level-based tools such as the [% of stocks above the 20/50/200-day MA](https://www.luxalgo.com/library/concept/percent-stocks-above-20-50-200-day-ma/) and intraday reads such as the [TICK index](https://www.luxalgo.com/library/concept/tick-index/) show where participation stands, while the McClellan Oscillator shows how fast participation is changing. - **TICK Index** (https://www.luxalgo.com/library/concept/tick-index/): The TICK index counts upticking minus downticking stocks moment to moment, an intraday execution tool.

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
