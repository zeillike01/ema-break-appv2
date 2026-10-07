---
strategy_name: "Money Flow Index"
slug: "money-flow-index"
family: "volume-orderflow"
source_url: "https://www.luxalgo.com/library/concept/money-flow-index/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# Money Flow Index

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/money-flow-index/
- **Family:** Volume & Flow (`volume-orderflow`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | `luxalgo-oscillator-matrix`, `luxalgo-screener-osc`, `money-flow-index` |
| Parameters | not specified |

## Entry Rules

**Long:** For failure swings borrowed from Wilder's RSI playbook: an MFI that exceeds 80, pulls back, fails to regain the prior peak, and then breaks its interim low completes a bearish failure swing, mirrored on the buy side below 20.

**Short:** For failure swings borrowed from Wilder's RSI playbook: an MFI that exceeds 80, pulls back, fails to regain the prior peak, and then breaks its interim low completes a bearish failure swing, mirrored on the buy side below 20.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** Bars with an unchanged typical price add to neither sum.
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe (assumed 1H). The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Timeframe: 1H (source does not specify a timeframe)
- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- `timeframe` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).

## Pine Script Source (if available)
_No Pine source available for this concept._
