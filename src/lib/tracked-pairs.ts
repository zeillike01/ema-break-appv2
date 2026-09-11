/**
 * The bot's tracked universe — ONE shared source of truth.
 *
 * Imported by BOTH the Convex backend (marketData.ts, the Layer 1 scanner)
 * and the frontend (Layer2Panel's Manual Entry coin picker). A single shared
 * constant means the dropdown can never drift from what the crons actually
 * scan, and the client never needs a Convex round-trip to learn the list.
 *
 * Layer 1 scans 20 pairs (trimmed from 29 on 2026-09-03 — I/O + pair review).
 * Removed: ARB, ENA (blocklisted — entries banned, scanning was pure I/O
 * cost), PEPE, NEAR, FET, FLOKI (0-for-3 closed), OP (-1.39R/6, PF 0.66),
 * GRASS (-0.69R/3), FARTCOIN (breakeven). Kept every positive-R pair from the
 * Sep 2-3 closed-trade review. The blocklist config still works for any pair
 * you want displayed-but-untradeable; these are gone from the universe.
 *
 * On 2026-09-07 the book swapped in two behavior matches for the two worst
 * pair-review coins (kept 20 total):
 *   Removed JTO (-3.18R, 18% WR over 11 closed) and SUI (-1.08R over 8
 *   closed, shorts -3.0R). * Added ONDO and ZEC — INJ/TIA-like movers (6.8-9.4% daily range, 26-29%
 *   trend-days) that cleared the 90d book-config check (+104.6R / +102.0R).
 *
 * On 2026-09-11 ARB (+TAO, SUI) were re-added (23 total) — user request.
 *   ARB re-add includes removing it from the config blocklist.
 */
export const LAYER1_PAIRS: string[] = [
  "SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP",
  "RENDER", "TIA", "APT", "SEI", "WLD",
  "ONDO", "ZEC",
  "ARB", "TAO", "SUI",
];
