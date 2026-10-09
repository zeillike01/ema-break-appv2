/**
 * Wolfe book scan universe — pure, so it can be unit-tested without Convex.
 *
 * = Layer-1 tracked pairs minus BTC (user request 2026-10-08), plus the
 * WOLFE_EXTRA_COINS cohort (2026-10-08, user request). The extra cohort is
 * Wolfe-only: it is NOT added to LAYER1_PAIRS, so Layer 1 scans, UBI/LSI
 * breadth and the other books are unaffected.
 *
 * Selection (MEXC USDT perps, live ticker + contract detail, 2026-10-08):
 * active, API-enabled, established listings (>= 90 days), 24h turnover
 * >= $10m, and a 1H ATR% in the normal crypto range. Each has 400 closed 1H
 * bars on MEXC. These coins are NOT in the 4Y backtest, so the forward record
 * is their only evidence (see WOLFE_BOOK_JOURNAL.md).
 */
export const WOLFE_BTC_EXCLUDED = "BTC";

export const WOLFE_EXTRA_COINS: readonly string[] = [
  "BNB", "QNT", "JUP", "UNI", "HBAR",
  "AAVE", "XLM", "LTC", "CRV", "ALGO",
];

/** Layer-1 list minus BTC, then the Wolfe extras; de-duplicated, order kept. */
export function wolfeUniverse(
  layer1: readonly string[],
  extras: readonly string[] = WOLFE_EXTRA_COINS,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of [...layer1, ...extras]) {
    if (c === WOLFE_BTC_EXCLUDED || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}
