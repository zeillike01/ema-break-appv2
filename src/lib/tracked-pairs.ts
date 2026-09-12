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
 *
 * On 2026-09-11 PONS + PUMP added (25 total) — user request. MEXC symbols are
 * PONS_USDT and PUMPFUN_USDT ("PUMP_USDT" does not exist on MEXC futures).
 * Both verified serving continuous 15m klines (400+ bar requirement ok).
 */
export const LAYER1_PAIRS: string[] = [
  "SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP",
  "RENDER", "TIA", "APT", "SEI", "WLD",
  "ONDO", "ZEC",
  "ARB", "TAO", "SUI",
  "PONS", "PUMP",
];

/**
 * Book B's default scan set (src/convex/bookB.ts + the Book B panel).
 *
 * Book B is RESEARCH, not a traded book, and each coin costs two paginated MEXC
 * reads per scan, so the default is deliberately small: INJ/TIA/ZEC/ONDO are the
 * wide-range movers the 90d checks liked, PENDLE is where the fixed
 * break-before-pivot search first fired in the lab, and SOL is the pass-through
 * liquid name. All six are in LAYER1_PAIRS — the picker offers the whole
 * tracked universe.
 */
export const BOOK_B_DEFAULT_COINS: string[] = ["INJ", "TIA", "ZEC", "PENDLE", "SOL", "ONDO"];

/** Coin -> MEXC futures symbol when it differs from `${coin}_USDT`. */
export const MEXC_SYMBOL_ALIASES: Record<string, string> = {
  PUMP: "PUMPFUN_USDT",
};

/** Coin -> MEXC futures symbol (alias-aware). */
export function toMexcSymbol(coin: string): string {
  return MEXC_SYMBOL_ALIASES[coin] ?? `${coin}_USDT`;
}

/** MEXC futures symbol -> internal coin id (reverse alias). Unknown symbols
 *  get the naive base ("FOO_USDT" -> "FOO"); aliased ones map back
 *  ("PUMPFUN_USDT" -> "PUMP"). Used by the batch ticker, which returns
 *  exchange symbols, to key results by the coin ids the rest of the app uses. */
export function fromMexcSymbol(symbol: string): string {
  for (const [coin, mexc] of Object.entries(MEXC_SYMBOL_ALIASES)) {
    if (mexc === symbol) return coin;
  }
  return symbol.replace(/_USDT$/, "");
}
