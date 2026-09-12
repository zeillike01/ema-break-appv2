/**
 * BOOK B — live state of the STRUCTURE book (read-only, research).
 *
 * Book B is defined and documented in src/lib/book-b-signal.ts: a 15m close
 * beyond the EMA 50, then a CONFIRMED pivot Higher Low (long) / Lower High
 * (short), gated by the 4H EMA 75, with a limit entry at a 50% retrace and a
 * stop beyond the pivot. This module exists so that book can be SEEN while the
 * market moves, instead of only inside a bun lab script:
 *
 *   scanBookB(coins) → per coin: the 15m EMA 50, the 4H close vs its EMA 75,
 *   whether a break happened and how long ago, whether the structure shifted,
 *   and the entry/stop/target when a setup is live — plus the reasons and the
 *   blockers, verbatim from the pure module, so "nothing fired" is inspectable.
 *
 * IT PLACES NO ORDERS AND WRITES NOTHING. There is no cron, no schema, no
 * engine integration: Book B measured NET NEGATIVE on every variant in its own
 * lab (best: limit + trail, +31.7R gross / -14.2R net over 34 coins, 10 days),
 * so wiring it to a broker or to the paper book would be a way to lose money
 * faster, not a feature. The panel that calls this states that verdict next to
 * the data for the same reason.
 *
 * WHY AN ON-DEMAND ACTION RATHER THAN A TICK DOC: the state that matters here is
 * per-bar and only worth reading when a human is looking, so there is nothing to
 * persist and no reason to pay for 24 crons a day. The 20s cache below only
 * dedupes a React double-mount / rapid chip toggling; it is best-effort
 * (module state is ephemeral in Convex) and never treated as a data store.
 *
 * CLOSED CANDLES ONLY: fetchKlines already drops the live (incomplete) candle,
 * so every number here comes from closed bars — the same rule the spec sets.
 */

import { v } from "convex/values";
import { action } from "./_generated/server";
import { BOOK_B_DEFAULT_COINS } from "../lib/tracked-pairs";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { DEFAULT_BOOK_B, computeBookBSignal } from "../lib/book-b-signal";

/** ~4 days of 15m bars: the EMA 50 needs a fraction of this and the lab uses 1500. */
const BARS_15M = 400;
/** ~66 days of 4H bars: the filter reads the last CLOSED 4H bar (needs 76+). */
const BARS_4H = 400;
/** Cap per scan — each coin is two paginated MEXC reads; six keeps a scan cheap. */
const MAX_COINS = 6;
const CACHE_TTL_MS = 20_000;

export type BookBRow = {
  coin: string;
  /** Non-null when the scan could not be completed for this coin. */
  error: string | null;
  /** Last CLOSED 15m close. */
  price: number | null;
  /** 15m EMA 50 at that bar. */
  ema50: number | null;
  /** Index/time of the EMA 50 break inside the fetched window, null if none. */
  breakIdx: number | null;
  breakTime: number | null;
  breakAgeBars: number | null;
  /** Last closed 4H bar that was readable at the signal bar's open. */
  htfClose: number | null;
  htfEma75: number | null;
  htfTime: number | null;
  /** Non-null only when every rule lined up on the signal bar. */
  side: "LONG" | "SHORT" | null;
  pivotPrice: number | null;
  priorPivotPrice: number | null;
  limitPrice: number | null;
  stopPrice: number | null;
  tpPrice: number | null;
  riskPct: number | null;
  riskFloored: boolean;
  reasons: string[];
  blockers: string[];
};

export type BookBScan = {
  asOf: number;
  coins: BookBRow[];
  cfg: {
    emaPeriod: number;
    htfEmaPeriod: number;
    pivot: string;
    setupMaxAgeBars: number;
    limitRetracePct: number;
    limitValidBars: number;
    rewardRisk: number;
    minRiskPct: number;
    allowShort: boolean;
  };
};

let cache: { key: string; at: number; data: BookBScan } | null = null;

const cfgSummary = (): BookBScan["cfg"] => ({
  emaPeriod: DEFAULT_BOOK_B.emaPeriod,
  htfEmaPeriod: DEFAULT_BOOK_B.htfEmaPeriod,
  pivot: `${DEFAULT_BOOK_B.pivotLeft}/${DEFAULT_BOOK_B.pivotRight}`,
  setupMaxAgeBars: DEFAULT_BOOK_B.setupMaxAgeBars,
  limitRetracePct: DEFAULT_BOOK_B.limitRetracePct,
  limitValidBars: DEFAULT_BOOK_B.limitValidBars,
  rewardRisk: DEFAULT_BOOK_B.rewardRisk,
  minRiskPct: DEFAULT_BOOK_B.minRiskPct,
  allowShort: DEFAULT_BOOK_B.allowShort,
});

const emptyRow = (coin: string, error: string | null): BookBRow => ({
  coin,
  error,
  price: null,
  ema50: null,
  breakIdx: null,
  breakTime: null,
  breakAgeBars: null,
  htfClose: null,
  htfEma75: null,
  htfTime: null,
  side: null,
  pivotPrice: null,
  priorPivotPrice: null,
  limitPrice: null,
  stopPrice: null,
  tpPrice: null,
  riskPct: null,
  riskFloored: false,
  reasons: [],
  blockers: [],
});

async function scanCoin(coin: string): Promise<BookBRow> {
  try {
    const [k15, k4h] = await Promise.all([
      fetchKlines(coin, "15m", BARS_15M),
      fetchKlines(coin, "4h", BARS_4H),
    ]);
    // Enough bars for the EMA to have converged AND for a pivot to be
    // confirmable inside the setup window; below this the blockers would be
    // about history rather than about the market.
    const need = DEFAULT_BOOK_B.emaPeriod + DEFAULT_BOOK_B.setupMaxAgeBars + 2 * DEFAULT_BOOK_B.pivotRight + 2;
    if (!k15 || k15.length < need) {
      return emptyRow(coin, `only ${k15?.length ?? 0} closed 15m bars (need ${need})`);
    }

    const sig = computeBookBSignal(k15, k4h ?? [], DEFAULT_BOOK_B);
    const signalIdx = k15.length - 1;
    return {
      coin,
      error: null,
      price: k15[signalIdx].close,
      ema50: sig.ema,
      breakIdx: sig.breakIdx,
      breakTime: sig.breakTime,
      breakAgeBars: sig.breakIdx == null ? null : signalIdx - sig.breakIdx,
      htfClose: sig.htfClose,
      htfEma75: sig.htfEma,
      htfTime: sig.htfTime,
      side: sig.side,
      pivotPrice: sig.pivotPrice,
      priorPivotPrice: sig.priorPivotPrice,
      limitPrice: sig.limitPrice,
      stopPrice: sig.stopPrice,
      tpPrice: sig.tpPrice,
      riskPct: sig.riskPct,
      riskFloored: sig.riskFloored,
      reasons: sig.reasons,
      blockers: sig.blockers,
    };
  } catch (e) {
    return emptyRow(coin, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Evaluate Book B on the last closed 15m bar of each requested coin. The panel
 * calls this on mount and on every coin change; it is read-only and safe to
 * hammer (the 20s cache absorbs repeats, and each coin is one 15m + one 4H read).
 *
 * Only Convex functions may be exported from this module, so the default coin
 * list and the picker's universe live in src/lib/tracked-pairs.ts.
 */
export const scanBookB = action({
  args: { coins: v.optional(v.array(v.string())) },
  handler: async (_ctx, args): Promise<BookBScan> => {
    const requested = (args.coins ?? BOOK_B_DEFAULT_COINS)
      .map((c) => c.toUpperCase().replace(/_USDT$/i, ""))
      .filter((c, i, all) => /^[A-Z0-9]{2,20}$/.test(c) && all.indexOf(c) === i)
      .slice(0, MAX_COINS);
    const coins = requested.length ? requested : BOOK_B_DEFAULT_COINS;

    const key = coins.join(",");
    const now = Date.now();
    if (cache && cache.key === key && now - cache.at < CACHE_TTL_MS) return cache.data;

    const rows: BookBRow[] = [];
    for (const coin of coins) rows.push(await scanCoin(coin));

    const data: BookBScan = { asOf: Date.now(), coins: rows, cfg: cfgSummary() };
    cache = { key, at: Date.now(), data };
    return data;
  },
});
