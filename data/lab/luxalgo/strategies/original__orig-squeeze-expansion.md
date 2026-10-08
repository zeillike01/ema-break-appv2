---
strategy_name: "Squeeze Expansion Breakout"
slug: "orig-squeeze-expansion"
family: "original"
source_url: "original (designed from 4Y findings; see MEGA_4Y_REPORT.md Bonus §1)"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# Squeeze Expansion Breakout

## Source
- **Library URL:** original — no LuxAlgo source; designed from the 4Y result that high_vol bars were thin but profit-factor-positive for several systems, while squeeze systems (ttm-squeeze, bollinger-squeeze) churned on proxied histogram rules.
- **Family:** original
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | crypto spot-proxy (MEXC 1H perpetuals history) |
| Timeframe | 1H |
| Indicators | Bollinger Bands (20, 2), Keltner Channels (20, 2), ROC(12), ATR(14) |
| Parameters | squeeze = BB inside KC on prior bar; expansion = ATR rising; direction = ROC sign |

## Entry Rules

**Long:**
- Bollinger width inside Keltner width on the prior confirmed bar (squeeze), with ROC(12) positive and ATR rising bar-over-bar (volatility expansion to the upside).

**Short:**
- Mirrored: prior-bar squeeze with ROC(12) negative and ATR rising.

## Exit Rules

**Long:**
- ROC(12) flips negative (momentum lost), or 3R target, or 1.5xATR(14) stop.

**Short:**
- ROC(12) flips positive, or 3R target, or 1.5xATR(14) stop.

## Risk Management

- **Stop Loss:**
1.5 x ATR(14) from entry.
- **Take Profit:**
3 x risk (wider than standard — expansion moves are allowed room).
- **Trade Management:**
No pyramiding; one position at a time per asset.
- **Position Sizing:**
1% account risk per trade.

## Filters
- **Session:** not specified
- **Volatility filter:** prior-bar squeeze + rising ATR (built into entry).

## Data Requirements
OHLCV 1H bars; 250-bar warmup.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14)
- Take Profit: 3 x risk
- Position Sizing: 1% account risk per trade
- Fees/Slippage: 0.05% per side

## Extraction Notes
- Original strategy (Bonus §1, design #4). Rationale: volatility-breakout complement to the range and trend specialists; compression-then-expansion is the one volatility pattern with a structural (non-proxied) definition available in the engine.
- Expected strength in high_vol and trend transitions; expected thin sample (squeezes are rare) — flagged if under 30 stack-wide trades.

## Pine Script Source (if available)
None — original; executable definition is `orig-squeeze-expansion` in src/lib/luxphase2/strategies4.ts.
