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
 *
 * On 2026-09-15 USOIL + XAU + TESLA added (28 total) — user request: MEXC's
 * NON-CRYPTO perpetuals (WTI crude oil, spot gold, Tesla stock), all listed
 * and trading on MEXC futures. API symbols verified against contract/ticker
 * (the authoritative list): USOIL_USDT (display "OIL(WTI)"), XAU_USDT
 * (display "GOLD(XAU)"), TESLA_USDT (app display "TSLAUSDT" — the contract
 * symbol is TESLA, not TSLA; "TSLA_USDT" does NOT exist on the API).
 * Coin ids adopt the API base symbols so the naive `${coin}_USDT` resolution
 * works with NO alias entries. Kline depth (measured 2026-09-15, NOT the
 * listing dates the app shows): USOIL 15m from 2026-01-30 (~30k bars),
 * XAU from 2026-05-27, TESLA 15m from 2025-09-20 — deep enough to pass era
 * warmups, which is exactly why SEP11_25_SNAPSHOT exists below: era labs
 * must never re-derive their universe from this mutable list (the live-list
 * alias silently added the three coins to the 2026-03→09 era and shifted
 * the layer2 parity anchor 6450→6451t before the fix).
 * Liquidity caveat while the listings mature (TESLA flagged "Low Liquidity
 * Period" in-app): tune slippage overrides only from measured spreadPct,
 * not preemptively.
 * ↳ 2026-09-26: ALL SIX non-crypto pairs removed (user request). See the
 *   LAYER1_PAIRS note below and PAPER_WEEKLY_2026_W39.md §7 for the measured
 *   UBI shift (median 0.076/bucket, gate flips 3.5%) that motivated it.
 *
 * On 2026-09-16 SPCX + NVDA + XAG added (31 total) — user request: MEXC's
 * tokenized STOCK/SILVER perpetuals (SpaceX, NVIDIA, silver). ⚠ NAMING: MEXC
 * stock perps are `{TICKER}STOCK_USDT`, and two of these do NOT follow their
 * display name — verified against the ticker list (1,205 symbols):
 *   SPCX -> SPCXSTOCK_USDT   ("SPCX_USDT" does not exist)
 *   NVDA -> NVIDIA_USDT      (NOT "NVDASTOCK_USDT" — NVIDIA is the odd one)
 *   XAG  -> SILVER_USDT      ("XAG_USDT" does not exist)
 * Coin ids adopt the SHORT advertised tickers (SPCX/NVDA/XAG, as the user
 * named them and as the app displays) — the first tracked pairs that need
 * aliases beyond PUMP, because here the API base is the ungainly one.
 * Kline depth (measured 2026-09-16 from the SEEDED CACHE — a single capped
 * MEXC kline request reports only its own window and understates depth; do
 * not trust it): SPCX 15m from 2026-05-21 (11.2k bars), NVDA + XAG from
 * 2026-05-15 (11.8k). All three clear every live warmup (layer2 200-bar,
 * proxy 400-bar) AND would clear the 210-bar era warmup inside the
 * 2026-03→09 tail — which is precisely why era labs must stay on
 * SEP11_25_SNAPSHOT (a live-list alias would rewrite every parity anchor).
 * Expect wide spreads while these listings mature.
 *
 * On 2026-10-21 TEN PUMP/VIRTUAL-twins added (30 → 40 total) — user request: pairs
 * whose chart movement character matches PUMP + VIRTUAL, all with MEXC
 * maxLeverage ≥ 50 (so 30x is available with headroom) and ≥ $7M 24h flow:
 *   NEAR, QNT, UNI, HBAR, MUU, FIL, DASH, FET, LIT, PENGU.
 * Measured from the live MEXC contract list + 500 closed 15m bars per symbol
 * (2026-10-16 → 10-21). PUMP reference: ATR% 0.961, ER10 0.338, tail 7.08.
 * VIRTUAL reference: ATR% 0.493, ER10 0.312, tail 5.66. Every addition lands
 * inside that band (ATR% 0.51–0.89, ER10 0.30–0.35, tail 5.2–6.9) with 15m
 * return correlation 0.55–0.86 to at least one of the two. Full table and the
 * VERIFICATION block: TRACKED_PAIRS_JOURNAL.md (2026-10-21 section).
 * FIL is tracked under its advertised ticker, so it needs an alias
 * (FILECOIN_USDT) — everything else resolves as `${coin}_USDT`.
 */
export const LAYER1_PAIRS: string[] = [
  "BTC", "ETH",
  "SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP",
  "RENDER", "TIA", "APT", "SEI", "WLD",
  "ONDO", "ZEC",
  "ARB", "TAO", "SUI",
  "PONS", "PUMP",
  // SUI-twin trio (2026-09-26, user request): the three untracked perps that
  // best matched SUI — the week's top performer (+15.97R / +0.614 R/t) — on
  // 30d return-correlation (≥0.62), trend persistence (ER10 in SUI's band)
  // and ATR% in SUI's band, each with ≥$6M 24h flow. Measured from the live
  // MEXC ticker list; see the probe note in the header.
  "VIRTUAL", "SHIB", "FARTCOIN",
  // PUMP/VIRTUAL-twins (2026-10-21, user request) — see the header note for the
  // measured band. Ordered by 24h flow at the time of the probe.
  "NEAR", "QNT", "UNI", "HBAR", "MUU", "FIL", "DASH", "FET", "LIT", "PENGU",
  // 2026-09-26: the non-crypto bloc (USOIL/XAU/TESLA added 09-15; SPCX/NVDA/XAG
  // added 09-16) was REMOVED at the user's request. It measurably shifted UBI
  // (median 0.076/bucket, gate-state flips in 3.5% of buckets) and SPCX bled
  // in the book (−2.64R); see PAPER_WEEKLY_2026_W39.md §7.
];

/**
 * ERA UNIVERSE FREEZE — the 25 tracked pairs exactly as of the 2026-09-11
 * boundary (SEP03_20 + ARB/TAO/SUI re-add + PONS/PUMP). Era labs must import
 * THIS, never LAYER1_PAIRS: the live list is mutable (user adds like the
 * 2026-09-15 non-crypto trio), and a live-list alias retroactively rewrites
 * every era cohort and parity anchor. Add new pairs ONLY to LAYER1_PAIRS.
 */
export const SEP11_25_SNAPSHOT: readonly string[] = [
  "SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP",
  "RENDER", "TIA", "APT", "SEI", "WLD",
  "ONDO", "ZEC",
  "ARB", "TAO", "SUI",
  "PONS", "PUMP",
];

/** Coin -> MEXC futures symbol when it differs from `${coin}_USDT`. */
export const MEXC_SYMBOL_ALIASES: Record<string, string> = {
  PUMP: "PUMPFUN_USDT",
  // 2026-10-21: MEXC lists Filecoin's perp as FILECOIN_USDT, not FIL_USDT.
  FIL: "FILECOIN_USDT",
  // Tokenized stock/metal perps REMOVED 2026-09-26 (their aliases stayed
  // accurate while listed; the pairs are no longer tracked).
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
