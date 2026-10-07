---
strategy_name: "magazine-cover indicator"
slug: "magazine-cover-indicator"
family: "sentiment-breadth"
source_url: "https://www.luxalgo.com/library/concept/magazine-cover-indicator/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# magazine-cover indicator

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/magazine-cover-indicator/
- **Family:** Sentiment & Breadth (`sentiment-breadth`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | Weekly |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** As a soft contrarian flag: an extreme cover on a crowded theme prompts a check of measurable positioning, such as COT reports in futures or the long/short account ratio and funding rate in crypto, to see whether the crowd really is all-in.

**Short:** As a soft contrarian flag: an extreme cover on a crowded theme prompts a check of measurable positioning, such as COT reports in futures or the long/short account ratio and funding rate in crypto, to see whether the crowd really is all-in.

## Exit Rules

**Long:** As a soft contrarian flag: an extreme cover on a crowded theme prompts a check of measurable positioning, such as COT reports in futures or the long/short account ratio and funding rate in crypto, to see whether the crowd really is all-in. Regime humility: an iconic cover reads as evidence a narrative is mature, arguing for tighter risk on trend positions rather than immediate reversal trades.

**Short:** As a soft contrarian flag: an extreme cover on a crowded theme prompts a check of measurable positioning, such as COT reports in futures or the long/short account ratio and funding rate in crypto, to see whether the crowd really is all-in. Regime humility: an iconic cover reads as evidence a narrative is mature, arguing for tighter risk on trend positions rather than immediate reversal trades.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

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
- Library states there is no indicator implementation for this concept, so no Pine source exists.
- No indicator source available; spec derived from the concept page alone.
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
