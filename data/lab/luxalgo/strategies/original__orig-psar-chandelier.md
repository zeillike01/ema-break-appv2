---
strategy_name: "PSAR Entry, Chandelier Trail"
slug: "orig-psar-chandelier"
family: "original"
source_url: "original (designed from 4Y findings; see MEGA_4Y_REPORT.md Bonus §1)"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# PSAR Entry, Chandelier Trail

## Source
- **Library URL:** original — no LuxAlgo source; designed from the 4Y failure mode that fixed-2R targets truncate trend profits (trend systems showed high trade counts but negative expectancy from being stopped out of the moves they caught).
- **Family:** original
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | crypto spot-proxy (MEXC 1H perpetuals history) |
| Timeframe | 1H |
| Indicators | Parabolic SAR (0.02/0.2), Chandelier exit (22, 3xATR) |
| Parameters | entry = PSAR flip on confirmed close; exit = Chandelier breach |

## Entry Rules

**Long:**
- Confirmed PSAR flip: prior close below prior SAR with current close above current SAR.

**Short:**
- Mirrored: prior close above prior SAR with current close below current SAR.

## Exit Rules

**Long:**
- Close below the Chandelier long line (22-bar high minus 3xATR) — structural trailing stop, or 2xATR(14) protective stop.

**Short:**
- Close above the Chandelier short line (22-bar low plus 3xATR), or 2xATR(14) protective stop. No fixed profit target (runner).

## Risk Management

- **Stop Loss:**
2.0 x ATR(14) protective stop; the Chandelier line is the effective trailing stop once the trade moves favorably.
- **Take Profit:**
Runner (99R placeholder — exits are structural, never fixed-target).
- **Trade Management:**
No pyramiding; one position at a time per asset.
- **Position Sizing:**
1% account risk per trade.

## Filters
- **Session:** not specified

## Data Requirements
OHLCV 1H bars; 250-bar warmup.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 2.0 x ATR(14) protective
- Take Profit: runner (no fixed target)
- Position Sizing: 1% account risk per trade
- Fees/Slippage: 0.05% per side

## Extraction Notes
- Original strategy (Bonus §1, design #5). Rationale: pairs the most responsive trend trigger (PSAR flip) with the most patient structural exit (Chandelier trail) to fix the "caught the trend, exited too early" pattern in the 4Y trend-system results.
- Expected strength in sustained trends (trend_up/trend_down), expected weakness in choppy ranges (PSAR whipsaw — the Chandelier gives it room, which helps trends but hurts ranges).

## Pine Script Source (if available)
None — original; executable definition is `orig-psar-chandelier` in src/lib/luxphase2/strategies4.ts.
