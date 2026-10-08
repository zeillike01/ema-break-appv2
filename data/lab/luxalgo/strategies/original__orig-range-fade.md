---
strategy_name: "Ranging Bollinger Fade"
slug: "orig-range-fade"
family: "original"
source_url: "original (designed from 4Y findings; see MEGA_4Y_REPORT.md Bonus §1)"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Ranging Bollinger Fade

## Source
- **Library URL:** original — no LuxAlgo source; designed from the 4Y result that most strategies bleed in ranging bars while trend systems sit out, leaving a dedicated range-earner niche.
- **Family:** original
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | crypto spot-proxy (MEXC 1H perpetuals history) |
| Timeframe | 1H |
| Indicators | Bollinger Bands (20, 2), ADX14 |
| Parameters | tag = close beyond band; range gate ADX < 20; exit at mid-band |

## Entry Rules

**Long:**
- Close below the lower Bollinger band while ADX14 is below 20 (oversold tag inside a confirmed range).

**Short:**
- Mirrored: close above the upper band while ADX14 is below 20.

## Exit Rules

**Long:**
- Close back above the Bollinger mid-band (mean reversion complete), or 2R target, or 1.5xATR(14) stop.

**Short:**
- Close back below the mid-band, or 2R target, or 1.5xATR(14) stop.

## Risk Management

- **Stop Loss:**
1.5 x ATR(14) from entry (range-break protection).
- **Take Profit:**
2 x risk (fixed).
- **Trade Management:**
No pyramiding; one position at a time per asset.
- **Position Sizing:**
1% account risk per trade.

## Filters
- **Session:** not specified
- **Regime gate:** ADX < 20 (built into entry — flat in trends by construction).

## Data Requirements
OHLCV 1H bars; 250-bar warmup.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14)
- Take Profit: 2 x risk
- Position Sizing: 1% account risk per trade
- Fees/Slippage: 0.05% per side

## Extraction Notes
- Original strategy (Bonus §1, design #3). Rationale: explicit ranging specialist; mutually exclusive with orig-adx-donchian (ADX > 25) so the pair covers both sides of the trend/range split that dominated the 4Y regime breakdowns.
- Expected strength in ranging/low-vol, expected weakness on range breaks (stop is the range-break exit — consecutive stop-outs possible when a trend ignites).

## Pine Script Source (if available)
None — original; executable definition is `orig-range-fade` in src/lib/luxphase2/strategies4.ts.
