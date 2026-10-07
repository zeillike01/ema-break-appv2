---
strategy_name: "option strike walls"
slug: "option-strike-walls"
family: "levels"
source_url: "https://www.luxalgo.com/library/concept/option-strike-walls/"
quality_tier: "Tier 2"
direction: "Short"
source_confidence: "inferred"
---

# option strike walls

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/option-strike-walls/
- **Family:** Levels (`levels`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | weekly, monthly, intraday |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** For regime context: when spot trades below the level where dealer gamma is estimated to flip negative, hedging flow amplifies moves instead of damping them, so traders expect wider, faster swings and size accordingly.

## Exit Rules

**Long:** For target and stop placement: a heavily loaded strike just past a profit objective argues for taking profit in front of the wall rather than beyond it, the same level interaction logic applied to any strong level.

**Short:** For target and stop placement: a heavily loaded strike just past a profit objective argues for taking profit in front of the wall rather than beyond it, the same level interaction logic applied to any strong level.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** Open interest shows where contracts sit, not who is long or short them, so every wall calculation embeds assumptions about dealer positioning, and different providers draw different walls from the same chain. From the options chain: open interest and volume aggregated by strike, often weighted by each contract's gamma to estimate dealer exposure.

## Filters
- **Session:** As a session-level map: the call wall and put wall frame an expected range for index products, with the zone between them treated as the likely rotation area while dealer gamma is presumed positive. Refresh after each session: open interest updates overnight, so walls migrate and a level that mattered last week may no longer be loaded.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Trade Management: none beyond the stop and target above (source does not document management)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
