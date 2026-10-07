---
strategy_name: "candlestick patterns"
slug: "candlestick-patterns"
family: "patterns"
source_url: "https://www.luxalgo.com/library/concept/candlestick-patterns/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "inferred"
---

# candlestick patterns

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/candlestick-patterns/
- **Family:** Patterns (`patterns`)
- **Quality Tier:** Tier 2
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | daily, higher-timeframe |
| Indicators | not specified |
| Parameters | not specified |

## Entry Rules

**Long:** For stop placement and invalidation. Pattern extremes give objective lines in the sand: below the hammer's wick, above a shooting star's high, beyond the engulfing pattern's own extreme. If price trades back through the level that created the signal, the signal has failed and the trade is closed.

**Short:** For stop placement and invalidation. Pattern extremes give objective lines in the sand: below the hammer's wick, above a shooting star's high, beyond the engulfing pattern's own extreme. If price trades back through the level that created the signal, the signal has failed and the trade is closed.

## Exit Rules

**Long:** For stop placement and invalidation. Pattern extremes give objective lines in the sand: below the hammer's wick, above a shooting star's high, beyond the engulfing pattern's own extreme. If price trades back through the level that created the signal, the signal has failed and the trade is closed. As confluence inside larger structures. Candle signals are commonly nested in bigger setups: a dark cloud cover at the second peak of a double top, or an evening star on the retest of a broken neckline, ties short-term rejection to a larger reversal thesis.

**Short:** For stop placement and invalidation. Pattern extremes give objective lines in the sand: below the hammer's wick, above a shooting star's high, beyond the engulfing pattern's own extreme. If price trades back through the level that created the signal, the signal has failed and the trade is closed. As confluence inside larger structures. Candle signals are commonly nested in bigger setups: a dark cloud cover at the second peak of a double top, or an evening star on the retest of a broken neckline, ties short-term rejection to a larger reversal thesis.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** not specified
- **Position Sizing:** not specified

## Filters
- **Session:** Recognition is anatomy plus context: the candle's shape records what happened inside that session, and the surrounding chart decides whether it means anything. Read each candle's anatomy. The body (open to close) shows who won the session, while the wicks show what was rejected. A small body with a long lower shadow is the hammer template; its mirror image after a rally is the shooting star.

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
- The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + reconstructed entry from a documented usage condition (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
_No Pine source available for this concept._
