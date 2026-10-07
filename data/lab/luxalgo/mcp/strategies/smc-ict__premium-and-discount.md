---
strategy_name: "premium & discount"
slug: "premium-and-discount"
family: "smc-ict"
source_url: "https://www.luxalgo.com/library/concept/premium-and-discount/"
quality_tier: "Tier 1"
direction: "Short"
source_confidence: "inferred"
---

# premium & discount

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/premium-and-discount/
- **Family:** SMC / ICT (`smc-ict`)
- **Quality Tier:** Tier 1
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Short |
| Asset Class | not specified |
| Timeframe | intraday, weekly, higher-timeframe, daily |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** not specified

**Short:** Label the halves: above 50% is premium, below is discount. Bullish read: longs only in discount. Bearish read: shorts only in premium.

## Exit Rules

**Long:** As a target ladder: from a discount entry the first objective is typically equilibrium, then premium-side liquidity such as the old high, with the mirror for shorts. Typically, not always: trending markets can spend a long time on the 'wrong' side of 50% without ever rebalancing. Grade what sits inside the half you trade from: order blocks, gaps, unmitigated levels. The deeper an array sits in discount, the more room toward premium targets.

**Short:** As a target ladder: from a discount entry the first objective is typically equilibrium, then premium-side liquidity such as the old high, with the mirror for shorts. Typically, not always: trending markets can spend a long time on the 'wrong' side of 50% without ever rebalancing. Grade what sits inside the half you trade from: order blocks, gaps, unmitigated levels. The deeper an array sits in discount, the more room toward premium targets.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** It is 'buy low, sell high' made mechanical: longs are only hunted in the lower half of the range and shorts in the upper half, because that is where a trade back toward and beyond equilibrium offers acceptable risk-reward.
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** As a time-and-place confluence: ICT models rank a discount entry higher when it forms inside the London or New York killzones, where the day's real displacement tends to originate. On intraday structure: the same 50% split prices ICT session ranges, showing whether the afternoon trades at a premium to the morning and where untapped session liquidity sits.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Trade Management: none beyond the stop and target above (source does not document management)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- No indicator source available; spec derived from the concept page alone.
- Entry rule comes from the concept's "how to identify" trigger step rather than a trading-section rule.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
