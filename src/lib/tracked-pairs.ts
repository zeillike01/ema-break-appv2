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
 */
export const LAYER1_PAIRS: string[] = [
  "SOL", "ADA", "INJ", "JTO", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "DOGE", "LINK", "SUI", "HYPE", "XRP",
  "RENDER", "TIA", "APT", "SEI", "WLD",
];
