/**
 * Paper trading on LIVE MEXC futures data.
 *
 * Two active books, both simulated (no orders ever placed):
 *   - fibonacci book: fib retracement pullback + 4H MACD (fib-v1)
 *   - layer2 book:    EMA momentum + order flow (layer2-v1)
 * Shared: trade lifecycle mutations, kline fetches, enrichment logging.
 *
 * The former main book (VWAP pullback v2) and the live MEXC engine were
 * removed 2026-09; book="main" / liveAccount / liveTrades data was purged.
 */
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { PAIR_CONFIGS } from "../lib/pair-config";
import { latestTradeTimeByCoin, bookSeedBalance } from "../lib/trade-utils";
import { duplicateRejection } from "../lib/strategy-utils";
import {
  detectFibSignal,
  FIB_RISK_PCT,
  FIB_LEVERAGE,
  FIB_COOLDOWN_MS,
} from "./fibonacciStrategy";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";
// Real MEXC futures fees (standard tier):
//   maker 0.02% (TP limit exits) · taker 0.06% (market entry + SL trigger exits)
// Worst-case round trip: 0.12% of notional · TP round trip: 0.08%
const MEXC_MAKER_FEE_PCT = 0.02;
const MEXC_TAKER_FEE_PCT = 0.06;
const MAX_MARGIN_FRACTION = 0.85; // never commit more than 85% of balance as margin
const START_BALANCE = 150;

// ── Fibonacci constants imported from ./fibonacciStrategy ──

// ── Simulated frictions (PAPER BOT ONLY — live fills carry the real costs) ──
const DEFAULT_SLIPPAGE_BPS = 3;            // 0.03% — typical MEXC perp fill at these sizes
const SLIPPAGE_BPS_OVERRIDES: Record<string, number> = {
  PUMPFUN: 8,     // thin book
  PEPE: 50,       // micro-cap, wide spread
  FARTCOIN: 80,   // micro-cap, very thin book
  NEAR: 30,       // mid-cap, moderate spread
  INJ: 15,        // mid-cap
  ARB: 10,        // mid-cap
  ADA: 8,         // large-cap
  SOL: 5,         // large-cap, tightest spread
  OP: 10,       // large-cap
  DOT: 10,        // large-cap
};
const EXIT_SLIP_EXTRA_BPS = 2;             // stops can gap through in fast moves
const FUNDING_COST_PER_8H = 0.0001;

function slipBps(coin: string): number {
  return SLIPPAGE_BPS_OVERRIDES[coin] ?? DEFAULT_SLIPPAGE_BPS;
}

/** Adverse entry fill for a taker market order */
function applyEntrySlip(price: number, type: "LONG" | "SHORT", coin: string): number {
  const s = slipBps(coin) / 10_000;
  return type === "LONG" ? price * (1 + s) : price * (1 - s);
}

// ── MEXC live data helpers (public, key-free) ─────────────────

const MEXC_INTERVALS: Record<string, string> = {
  "1m": "Min1",
  "5m": "Min5",
  "15m": "Min15",
  "30m": "Min30",
  "1h": "Min60",
  "4h": "Hour4",
  "1d": "Day1",
};

/** Fetch live MEXC futures klines (returns oldest→newest) */
async function fetchMexcKlines(
  coin: string,
  interval: string,
  bars: number,
): Promise<Kline[]> {
  const iv = MEXC_INTERVALS[interval];
  if (!iv) throw new Error(`Unsupported MEXC interval: ${interval}`);
  const symbol = `${coin}_USDT`;

  // MEXC caps kline requests; page backwards from now
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  const stepSec = intervalSec(interval);

  while (collected.length < bars) {
    const start = end - 999 * stepSec;
    const url = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${start}&end=${end}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`MEXC kline HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC kline error: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000,
        open: d.open[i],
        high: d.high[i],
        low: d.low[i],
        close: d.close[i],
        volume: d.vol[i],
        closeTime: d.time[i] * 1000 + stepSec * 1000,
        quoteVolume: d.amount?.[i] ?? 0,
        trades: 0,
        isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break; // reached listing date
  }

  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

function intervalSec(interval: string): number {
  const map: Record<string, number> = {
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "4h": 14400, "1d": 86400,
  };
  return map[interval] ?? 900;
}

// ── Trade enrichment: regime/session context for live-data tuning ──

/** Trading session from UTC hour (PHT = UTC+8). */
function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

/** ATR(14) as a % of the latest close — volatility at signal time. */
function atrPct(k15: Kline[]): number | undefined {
  if (k15.length < 15) return undefined;
  let sum = 0;
  for (let i = k15.length - 14; i < k15.length; i++) {
    sum += Math.max(
      k15[i].high - k15[i].low,
      Math.abs(k15[i].high - k15[i - 1].close),
      Math.abs(k15[i].low - k15[i - 1].close),
    );
  }
  const atr = sum / 14;
  const last = k15[k15.length - 1].close;
  return last > 0 ? (atr / last) * 100 : undefined;
}

/** 4H EMA50 slope regime: trend-up / trend-down / chop over the last 24h. */
function classifyRegime4h(k4h: Kline[]): string {
  if (k4h.length < 60) return "unknown";
  const period = 50;
  const k = 2 / (period + 1);
  let ema = k4h[0].close;
  const emas: number[] = [];
  for (let i = 1; i < k4h.length; i++) {
    ema = k4h[i].close * k + ema * (1 - k);
    emas.push(ema);
  }
  const now = emas[emas.length - 1];
  const ago = emas[emas.length - 7]; // 6 × 4h bars = 24h ago
  const slopePct = ((now - ago) / ago) * 100;
  if (slopePct > 0.3) return "trend-up";
  if (slopePct < -0.3) return "trend-down";
  return "chop";
}

/** MEXC futures bid/ask spread % from the ticker endpoint. */
async function fetchSpreadPct(coin: string): Promise<number | undefined> {
  try {
    const res = await fetch(`${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${coin}_USDT`);
    if (!res.ok) return undefined;
    const json = (await res.json()) as any;
    if (!json.success) return undefined;
    const bid = json.data?.bid1, ask = json.data?.ask1;
    if (!bid || !ask) return undefined;
    const mid = (bid + ask) / 2;
    return mid > 0 ? ((ask - bid) / mid) * 100 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the enrichment record for a new trade. Best-effort: any failure
 * returns undefined fields — enrichment must NEVER block an entry.
 */
export async function buildTradeEnrichment(
  coin: string,
  k15: Kline[],
  signalTime: number,
): Promise<Record<string, any>> {
  const session = sessionOf(signalTime);
  const volPct = atrPct(k15);
  let regime: string | undefined;
  let spreadPct: number | undefined;
  let btcTrendAtEntry: string | undefined;
  let btcChange1h: number | undefined;
  await Promise.all([
    fetchMexcKlines(coin, "4h", 80)
      .then((k4h) => { regime = classifyRegime4h(k4h); })
      .catch(() => {}),
    fetchSpreadPct(coin).then((s) => { spreadPct = s; }),
    // BTC trend: 1h klines → percentile-based EMA20 slope classification
    fetchMexcKlines("BTC", "1h", 720)
      .then((k1h) => {
        if (k1h.length < 20) return;
        const closes = k1h.map((k) => k.close);
        const k_factor = 2 / 21;
        // Compute EMA and per-bar slopes
        let ema = closes[0];
        const slopes: number[] = [];
        for (let i = 1; i < closes.length; i++) {
          const prevEma = ema;
          ema = closes[i] * k_factor + ema * (1 - k_factor);
          if (prevEma > 0) slopes.push((ema - prevEma) / prevEma);
        }
        if (slopes.length >= 5) {
          const sorted = [...slopes].sort((a, b) => a - b);
          const p33 = sorted[Math.floor(sorted.length * 0.33)];
          const p67 = sorted[Math.floor(sorted.length * 0.67)];
          const currentSlope = slopes[slopes.length - 1];
          btcTrendAtEntry = currentSlope > p67 ? "up" : currentSlope < p33 ? "down" : "chop";
          (globalThis as any).__btcSlopeRaw = currentSlope;
        }
        if (closes.length >= 2) btcChange1h = ((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2]) * 100;
      })
      .catch(() => {}),
  ]);
    // Tier 2: Multi-TF confluence
  let htfEma20_4h: number | undefined;
  let htfEma50_4h: number | undefined;
  let htfTrend1h: string | undefined;
  let htfVol4h: number | undefined;
  let htfVol4hAvg: number | undefined;
  let distToSwingSr: number | undefined;
  try {
    const k4h = await fetchMexcKlines(coin, '4h', 80);
    if (k4h.length >= 50) {
      const closes4h = k4h.map((k) => k.close);
      let ema20 = closes4h[0]; const k20 = 2 / 21;
      for (let i = 1; i < closes4h.length; i++) ema20 = closes4h[i] * k20 + ema20 * (1 - k20);
      htfEma20_4h = +ema20.toFixed(8);
      let ema50 = closes4h[0]; const k50 = 2 / 51;
      for (let i = 1; i < closes4h.length; i++) ema50 = closes4h[i] * k50 + ema50 * (1 - k50);
      htfEma50_4h = +ema50.toFixed(8);
      const vols4h = k4h.map((k) => k.volume);
      htfVol4h = vols4h[vols4h.length - 1];
      htfVol4hAvg = vols4h.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, vols4h.length);
      const recent = k4h.slice(-20);
      let swingHigh = Math.max(...recent.map((k) => k.high));
      let swingLow = Math.min(...recent.map((k) => k.low));
      const currentPrice = closes4h[closes4h.length - 1];
      distToSwingSr = +(Math.min(Math.abs(currentPrice - swingHigh) / currentPrice * 100, Math.abs(currentPrice - swingLow) / currentPrice * 100)).toFixed(4);
    }
  } catch { /* optional */ }
  try {
    const k1h = await fetchMexcKlines(coin, '1h', 60);
    if (k1h.length >= 20) {
      const c1h = k1h.map((k) => k.close);
      let ema1h = c1h[0]; const k1 = 2 / 21;
      for (let i = 1; i < c1h.length; i++) ema1h = c1h[i] * k1 + ema1h * (1 - k1);
      htfTrend1h = ema1h > (c1h[c1h.length - 2] ?? ema1h) ? 'up' : ema1h < (c1h[c1h.length - 2] ?? ema1h) ? 'down' : 'flat';
    }
  } catch { /* optional */ }

  // Tier 3: Microstructure
  let fundingRate: number | undefined;
  let openInterestDelta: number | undefined;
  let bidAskImbalance: number | undefined;
  try {
    const tickerRes = await fetch(MEXC_FUTURES_BASE + '/api/v1/contract/ticker?symbol=' + coin + '_USDT');
    const tickerJson = (await tickerRes.json()) as any;
    const td = tickerJson?.data;
    if (td) {
      fundingRate = td.fundingRate != null ? +Number(td.fundingRate).toFixed(6) : undefined;
      if (td.openInterest != null) openInterestDelta = +Number(td.openInterest).toFixed(2);
    }
  } catch { /* optional */ }
  try {
    const depthRes = await fetch(MEXC_FUTURES_BASE + '/api/v1/contract/depth/' + coin + '_USDT?limit=20');
    const depthJson = (await depthRes.json()) as any;
    const bids: [number, number][] = depthJson?.data?.bids ?? [];
    const asks: [number, number][] = depthJson?.data?.asks ?? [];
    const bidVol = bids.reduce((s: number, b: [number, number]) => s + b[1], 0);
    const askVol = asks.reduce((s: number, a: [number, number]) => s + a[1], 0);
    if (bidVol + askVol > 0) bidAskImbalance = +(bidVol / (bidVol + askVol)).toFixed(4);
  } catch { /* optional */ }

  // Tier 6: pair vs BTC relative strength
  let pairVsBtc1h: number | undefined;
  try {
    const [pairK1h, btcK1h] = await Promise.all([
      fetchMexcKlines(coin, '1h', 2),
      fetchMexcKlines('BTC', '1h', 2),
    ]);
    if (pairK1h.length >= 2 && btcK1h.length >= 2) {
      const pairRet = (pairK1h[pairK1h.length - 1].close - pairK1h[0].close) / pairK1h[0].close;
      const btcRet = (btcK1h[btcK1h.length - 1].close - btcK1h[0].close) / btcK1h[0].close;
      pairVsBtc1h = +((pairRet - btcRet) * 100).toFixed(4);
    }
  } catch { /* optional */ }

  return {
    session, regime, volPct, spreadPct, btcTrendAtEntry, btcChange1h, atrPctAtEntry: volPct,
    htfEma20_4h, htfEma50_4h, htfTrend1h, htfVol4h, htfVol4hAvg, distToSwingSr,
    fundingRate, openInterestDelta, bidAskImbalance,
    pairVsBtc1h,
  };
}// ── Account management ────────────────────────────────────────


/** Layer 2 book: trades entered by the EMA momentum strategy engine. */
export const getLayer2Trades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db
      .query("paperTrades")
      .withIndex("by_book", (q) => q.eq("book", "layer2"))
      .collect();
    return all.sort((a, b) => b.entryTime - a.entryTime);
  },
});

/** Layer 2 book: only OPEN trades (used by the 5-min exit cron — near-zero I/O). */
export const getOpenLayer2Trades = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) =>
        q.eq("book", "layer2").eq("status", "open"),
      )
      .collect();
  },
});

// ── Layer 2 closed-book summary (I/O optimization, 2026-09) ──
// The trades tab's header stats (Balance / Closed / Win Rate) used to be
// computed from a live subscription to the WHOLE layer2 book — a 239+ row
// collect re-run on every layer2 write while the dashboard was open. Now the
// close path maintains ONE `bookStats` doc and the tab reads that doc.
//
// Cost: the closed subset is re-scanned only when a layer2 trade actually
// closes (a few times a day), and deep analytics still reads full history on
// demand from the Advanced Data tab.
async function recomputeLayer2Stats(ctx: MutationCtx) {
  const closed = await ctx.db
    .query("paperTrades")
    .withIndex("by_book_status", (q) =>
      q.eq("book", "layer2").eq("status", "closed"),
    )
    .collect();
  let wins = 0;
  let realizedPnl = 0;
  let totalFeesUsd = 0;
  for (const t of closed) {
    const pnl = t.pnlUsd ?? 0;
    if (pnl > 0) wins++;
    realizedPnl += pnl;
    totalFeesUsd += t.totalFeesUsd ?? 0;
  }
  const payload = {
    book: "layer2" as const,
    closedCount: closed.length,
    wins,
    realizedPnl,
    totalFeesUsd,
    updatedAt: Date.now(),
  };
  const doc = await ctx.db
    .query("bookStats")
    .withIndex("by_book", (q) => q.eq("book", "layer2"))
    .first();
  if (doc) await ctx.db.patch(doc._id, payload);
  else await ctx.db.insert("bookStats", payload);
}

/** Layer 2 header stats (Balance / Closed / Win Rate) — one doc, not the book. */
export const getLayer2Stats = query({
  args: {},
  handler: async (ctx) =>
    await ctx.db
      .query("bookStats")
      .withIndex("by_book", (q) => q.eq("book", "layer2"))
      .first(),
});

/** Seed/refresh the layer2 stats doc (idempotent). The dashboard fires this
 *  once per open if the doc is missing; the close path keeps it fresh after. */
export const ensureLayer2Stats = mutation({
  args: {},
  handler: async (ctx) => {
    await recomputeLayer2Stats(ctx);
    return true;
  },
});

/**
 * Closed-trades list, newest first, keyset-paginated.
 *
 * Returns one page of CLOSED layer2 trades via Convex's built-in cursor
 * pagination over the (book, status, entryTime) index (desc). Cursors are
 * opaque and stay valid as newer trades land on page 1, so "Next page" never
 * skips or duplicates rows even when multiple trades share the same bar time.
 */
export const getLayer2ClosedPage = query({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
    const base = ctx.db
      .query("paperTrades")
      .withIndex("by_book_status_entryTime", (q) =>
        q.eq("book", "layer2").eq("status", "closed"),
      );
    const result = await base
      .order("desc")
      .paginate({ numItems: limit, cursor: args.cursor ?? null });
    return {
      page: result.page,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

// ── Cooldown tracker — I/O optimization (2026-09) ──
// Replaces the getLayer2Cooldowns history re-scan: all 20 symbols' last
// signal times live in ONE `cooldowns` document. Read cost per strategy tick
// is now one doc read, flat forever — it no longer scales with trade count.
//
// Trade-off (deliberate, per the optimization brief): every pair's entry/exit
// writes to this same shared document, so Convex serializes conflicting writes
// via optimistic concurrency — simultaneous writes from different pairs cause
// one to retry. At current trade volume this is negligible. If trade frequency
// scales up significantly, revisit with a per-symbol indexed table instead
// (better for high write concurrency, worse for this cron's "read all 20 at
// once" access pattern).

/**
 * Internal: build the cooldown seed map from layer2 history rows.
 */
function cooldownSeedData(
  trades: Array<{ coin: string; type: string; exitTime?: number; entryTime?: number }>,
): Record<string, { lastSignalTime: number; lastSide: string }> {
  const data: Record<string, { lastSignalTime: number; lastSide: string }> = {};
  for (const t of trades) {
    const time = t.exitTime ?? t.entryTime ?? 0;
    const prev = data[t.coin]?.lastSignalTime ?? 0;
    if (time > prev) data[t.coin] = { lastSignalTime: time, lastSide: t.type };
  }
  return data;
}

/**
 * Internal: fetch the single cooldowns document, creating + seeding it if
 * missing (mutation context only — queries cannot write). Seeding reads the
 * layer2 book's recent history via indexes, never a full-table scan.
 */
async function ensureCooldownData(ctx: MutationCtx): Promise<Record<string, { lastSignalTime: number; lastSide: string }>> {
  const doc = await ctx.db.query("cooldowns").first();
  if (doc) return doc.data;
  const open = await ctx.db
    .query("paperTrades")
    .withIndex("by_book_status", (q) => q.eq("book", "layer2").eq("status", "open"))
    .collect();
  const closed = await ctx.db
    .query("paperTrades")
    .withIndex("by_book_entryTime", (q) =>
      q.eq("book", "layer2").gte("entryTime", Date.now() - 7 * 24 * 3_600_000),
    )
    .collect();
  const data = cooldownSeedData([...open, ...closed]);
  await ctx.db.insert("cooldowns", { data });
  return data;
}

/**
 * Internal: stamp one symbol's last signal into the cooldowns document.
 * Self-heals (creates + seeds) if the doc is missing. Reads the doc once and
 * patches the merged map — Convex records cannot be patched per-field.
 */
async function noteCooldown(ctx: MutationCtx, symbol: string, time: number, side: string) {
  const doc = await ctx.db.query("cooldowns").first();
  if (!doc) {
    await ensureCooldownData(ctx);
    const fresh = await ctx.db.query("cooldowns").first();
    if (!fresh) return;
    await ctx.db.patch(fresh._id, {
      data: { ...fresh.data, [symbol]: { lastSignalTime: Math.max(time, fresh.data[symbol]?.lastSignalTime ?? 0), lastSide: side } },
    });
    return;
  }
  await ctx.db.patch(doc._id, {
    data: { ...doc.data, [symbol]: { lastSignalTime: Math.max(time, doc.data[symbol]?.lastSignalTime ?? 0), lastSide: side } },
  });
}

/**
 * Layer 2 cooldowns for the strategy tick — ONE document read, flat forever.
 * Shape matches the old getLayer2Cooldowns rows: { coin, time }.
 * Read-only: if the doc has not been seeded yet this returns empty; the tick
 * seeds it via ensureLayer2Account before consulting cooldowns.
 */
export const getLayer2Cooldowns = query({
  args: {},
  handler: async (ctx) => {
    const doc = await ctx.db.query("cooldowns").first();
    if (!doc) return [];
    return Object.entries(doc.data).map(([coin, v]) => ({ coin, time: v.lastSignalTime }));
  },
});

/**
 * Internal: find or create the Layer 2 book account.
 *
 * The layer2 account was missing entirely — layer2 closes used to call
 * closeTrade, find no account named "layer2", and vanish without crediting
 * or debiting any balance (position sizing read the static main balance).
 * On first creation the balance is seeded with the book's own accumulated
 * closed P&L so the account reflects history, mirroring reconcileBalances.
 */
async function ensureLayer2AccountRecord(ctx: MutationCtx) {
  const existing = await ctx.db
    .query("paperAccount")
    .withIndex("by_name", (q) => q.eq("name", "layer2"))
    .first();
  if (existing) return existing;
  const closed = await ctx.db
    .query("paperTrades")
    .withIndex("by_book", (q) => q.eq("book", "layer2"))
    .collect();
  const id = await ctx.db.insert("paperAccount", {
    name: "layer2",
    balance: bookSeedBalance(START_BALANCE, closed.filter((t) => t.status === "closed")),
    startBalance: START_BALANCE,
    enabled: true,
    pairs: Object.keys(PAIR_CONFIGS),
    strategyVersion: "layer2-v1",
    lastSignalTimes: {},
    totalScans: 0,
  });
  // Ensure the cooldowns doc exists too (seeded from history on first run) —
  // the strategy tick calls this mutation before reading cooldowns, so the
  // first tick after deploy bootstraps both the account and the cooldown doc.
  await ensureCooldownData(ctx);
  return await ctx.db.get(id);
}

/** Ensure the Layer 2 book's own paperAccount exists (created once, seeded with its closed P&L). */
export const ensureLayer2Account = mutation({
  args: {},
  handler: async (ctx) => ensureLayer2AccountRecord(ctx),
});

/** The Layer 2 book's own account (balance = start + its own closed P&L). */
export const getLayer2Account = query({
  args: {},
  handler: async (ctx) =>
    ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "layer2"))
      .first(),
});

/** Mining export: ALL trades across all books, unfiltered. */
export const getAllTradesRaw = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("paperTrades").collect();
  },
});

export const getFibonacciAccount = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
  },
});

export const getFibonacciTrades = query({
  args: {},
  handler: async (ctx) => {
    // History cap (I/O fix 2): index-ordered, most-recent 50 rows only.
    // Fib history no longer re-reads (or grows) unbounded — a daily prune
    // (cleanup:pruneFibHistory) deletes rows older than 7 days.
    const recent = await ctx.db
      .query("paperTrades")
      .withIndex("by_book_entryTime", (q) => q.eq("book", "fibonacci"))
      .order("desc")
      .take(50);
    return recent.sort((a, b) => b.entryTime - a.entryTime);
  },
});

/** Fibonacci book: only OPEN trades (index-scoped — used by fibScan resolution). */
export const getOpenFibTrades = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) => q.eq("book", "fibonacci").eq("status", "open"))
      .collect();
  },
});

export const ensureFibonacciAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (existing) return existing;
    const id = await ctx.db.insert("paperAccount", {
      name: "fibonacci",
      balance: START_BALANCE,
      startBalance: START_BALANCE,
      enabled: true,
      pairs: Object.keys(PAIR_CONFIGS),
      strategyVersion: "sweep-v1",
      lastSignalTimes: {},
      totalScans: 0,
    });
    return await ctx.db.get(id);
  },
});

export const setFibonacciEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (acc) await ctx.db.patch(acc._id, { enabled: args.enabled });
  },
});

export const updateFibonacciSignals = mutation({
  args: {
    lastSignalTimes: v.record(v.string(), v.number()),
    lastScanTime: v.number(),
    lastScanResult: v.string(),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) return;
    const dayKey = new Date().toISOString().slice(0, 10);
    await ctx.db.patch(acc._id, {
      lastSignalTimes: args.lastSignalTimes,
      lastScanTime: args.lastScanTime,
      lastScanResult: args.lastScanResult,
      totalScans: (acc.totalScans ?? 0) + 1,
      scansToday: acc.scansDate === dayKey ? (acc.scansToday ?? 0) + 1 : 1,
      scansDate: dayKey,
    });
  },
});



// ── FIBONACCI BOOK: Fibonacci retracement pullback engine (fib-v1) ──

async function runFibScan(ctx: any) {
  const acc = await ctx.runMutation(api.paperTrading.ensureFibonacciAccount);
    if (!acc?.enabled) return { status: "disabled" };
  // RACE FIX: skip if another scan ran within 90s — prevents duplicate entries
  if ((acc.lastScanTime ?? 0) > Date.now() - 90_000) return { status: "skip", detail: "cooldown" };

    const pairs = (acc.pairs ?? Object.keys(PAIR_CONFIGS)).filter((p: string) => p in PAIR_CONFIGS);
    const results: Array<{ pair: string; action: string; detail?: string }> = [];
    const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };

    // 1. Resolve open Fibonacci trades: ratchet TP, adverse first.
    // Reads only OPEN fib rows via the (book, status) index — the old
    // full-history read re-fetched every closed trade each scan.
    const open = await ctx.runQuery(api.paperTrading.getOpenFibTrades);
    const resolveK = new Map<string, Kline[]>();
    const resolveK4h = new Map<string, Kline[]>();
    await Promise.all(open.map(async (t: any) => {
      try {
        resolveK.set(t.coin, await fetchMexcKlines(t.coin, "15m", 300));
        resolveK4h.set(t.coin, await fetchMexcKlines(t.coin, "4h", 100));
      } catch { /* handled in loop */ }
    }));
    for (const trade of open) {
      try {
        const k15 = resolveK.get(trade.coin);
        const k4h = resolveK4h.get(trade.coin);
        if (!k15 || !k4h) throw new Error("kline fetch failed");
        const relevant = k15.filter((k) => k.closeTime > trade.entryTime);
        const riskDist = Math.abs(trade.entryPrice - trade.slPrice);
        let mfeR = 0, maeR = 0;
        let peakR = trade.peakR ?? 0;
        let lockPrice = trade.lockPrice ?? 0;
        for (const bar of relevant) {
          if (riskDist > 0) {
            const fav = trade.type === "LONG" ? (bar.high - trade.entryPrice) / riskDist : (trade.entryPrice - bar.low) / riskDist;
            const adv = trade.type === "LONG" ? (trade.entryPrice - bar.low) / riskDist : (bar.high - trade.entryPrice) / riskDist;
            if (fav > mfeR) mfeR = fav;
            if (adv > maeR) maeR = adv;
            if (fav > peakR) peakR = fav;
          }
          const isLong = trade.type === "LONG";
          // Check SL FIRST (adverse-first: if both SL and ratchet hit on same bar, SL wins)
          if (isLong && bar.low <= trade.slPrice) {
            await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", mfeR, maeR);
            break;
          } else if (!isLong && bar.high >= trade.slPrice) {
            await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", mfeR, maeR);
            break;
          }
          // Check ratchet exit
          if (peakR >= 2) {
            const lockR = 2 + Math.floor((peakR - 2) / 1) * 1;
            const newLock = isLong
              ? trade.entryPrice + lockR * riskDist
              : trade.entryPrice - lockR * riskDist;
            if (newLock > lockPrice) lockPrice = newLock;
          }
          // Exit on lock price
          if (lockPrice > 0) {
            if (isLong && bar.low <= lockPrice) {
              await closePaperTrade(ctx, trade, lockPrice, bar.closeTime, "Ratchet Lock", mfeR, maeR);
              break;
            } else if (!isLong && bar.high >= lockPrice) {
              await closePaperTrade(ctx, trade, lockPrice, bar.closeTime, "Ratchet Lock", mfeR, maeR);
              break;
            }
          }
        }
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
      }
    }

    // 2. No position limit — scan all pairs, valid signals fire freely
    const openAfter = (await ctx.runQuery(api.paperTrading.getFibonacciTrades)).filter((t: any) => t.status === "open");

    // 3. Fresh balance after any closes
    const accAfter = await ctx.runQuery(api.paperTrading.getFibonacciAccount);
    const balance = accAfter?.balance ?? acc.balance;

    // 4. Scan for fresh Fibonacci signals
    // Batch kline fetches to avoid MEXC rate limits (29 pairs × 2 TFs = 58 calls)
    const klineCache = new Map<string, Kline[]>();
    const klineCache4h = new Map<string, Kline[]>();
    const BATCH = 4;
    for (let b = 0; b < pairs.length; b += BATCH) {
      const batch = pairs.slice(b, b + BATCH);
      await Promise.all(batch.map(async (pair: string) => {
        try {
          klineCache.set(pair, await fetchMexcKlines(pair, "15m", 300));
          klineCache4h.set(pair, await fetchMexcKlines(pair, "4h", 100));
        } catch { /* handled in loop */ }
      }));
      if (b + BATCH < pairs.length) await new Promise(r => setTimeout(r, 300));
    }
    for (const pair of pairs) {
      try {
        const k15 = klineCache.get(pair);
        const k4h = klineCache4h.get(pair);
        if (!k15 || !k4h) throw new Error("kline fetch failed");
        if (k15.length < 60) { results.push({ pair, action: "skip", detail: "insufficient data" }); continue; }

        const sig = detectFibSignal(k15, k4h);
        if (!sig) { results.push({ pair, action: "no-signal" }); continue; }

        const last = lastSignalTimes[pair];
        if (last && sig.signalTime - last < FIB_COOLDOWN_MS) { results.push({ pair, action: "cooldown" }); continue; }
        // Only enter fresh signals — max 15 min delay to avoid poisoned data
        if (Date.now() - sig.signalTime > 15 * 60_000) { results.push({ pair, action: "stale", detail: `signal age ${(Date.now() - sig.signalTime) / 60_000}min` }); continue; }

        // NEXT-BAR: fetch current market price as entry (skip initial pullback)
        let entryPrice: number;
        try {
          const tickerRes = await fetch(`${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${pair}_USDT`);
          const tickerJson = (await tickerRes.json()) as any;
          entryPrice = Number(tickerJson?.data?.lastPrice ?? 0);
          if (!(entryPrice > 0)) throw new Error("no ticker");
        } catch {
          results.push({ pair, action: "skip", detail: "next-bar ticker failed" });
          continue;
        }
        const stopDist = Math.abs(sig.entryPrice - sig.slPrice);
        const slPrice = sig.type === "LONG"
          ? entryPrice - stopDist
          : entryPrice + stopDist;
        const FIB_MAX_R = 8; // max target R for fib strategy
        const tpPrice = sig.type === "LONG"
          ? entryPrice + FIB_MAX_R * stopDist
          : entryPrice - FIB_MAX_R * stopDist;

        const riskDist = Math.abs(entryPrice - slPrice);
        if (riskDist <= 0) continue;
        // Size from available balance (account for margin locked by open positions)
        const usedMargin = openAfter.reduce((sum: number, t: any) => sum + (t.entryPrice * t.sizeCoin / t.leverage), 0);
        const availableBalance = Math.max(0, balance - usedMargin);
        let sizeCoin = (availableBalance * FIB_RISK_PCT) / riskDist;
        const maxNotional = availableBalance * MAX_MARGIN_FRACTION * FIB_LEVERAGE;
        if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

        const enrich = await buildTradeEnrichment(pair, k15, sig.signalTime);

        // Tier 4: portfolio risk metrics
        const allFibTrades = (await ctx.runQuery(api.paperTrading.getFibonacciTrades)) as any[];
        const closedFib = allFibTrades.filter((t: any) => t.status === 'closed').slice(-30);
        let consecutiveStreak = 0;
        if (closedFib.length > 0) {
          const lastResult = (closedFib[closedFib.length - 1].pnlUsd ?? 0) > 0;
          let count = 0;
          for (let i = closedFib.length - 1; i >= 0; i--) {
            const w = (closedFib[i].pnlUsd ?? 0) > 0;
            if (w === lastResult) count++; else break;
          }
          consecutiveStreak = lastResult ? count : -count;
        }
        const last20Fib = closedFib.slice(-20);
        const rollingWr20 = last20Fib.length > 0
          ? +(last20Fib.filter((t: any) => (t.pnlUsd ?? 0) > 0).length / last20Fib.length * 100).toFixed(1)
          : undefined;
        let peak = 150, equity = 150, maxDd = 0;
        for (const t of closedFib) {
          equity += (t.pnlUsd ?? 0);
          if (equity > peak) peak = equity;
          const dd = (peak - equity) / peak * 100;
          if (dd > maxDd) maxDd = dd;
        }
        const openCount = allFibTrades.filter((t: any) => t.status === 'open').length;

        const ok = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: sig.type,
          entryPrice,
          slPrice,
          tpPrice,
          sizeCoin,
          leverage: FIB_LEVERAGE,
          entryTime: Date.now(),
          signalTime: sig.signalTime,
          signalPrice: sig.entryPrice,
          variant: "fib-v1",
          book: "fibonacci",
          ...enrich,
          fibLevel: sig.fibLevel,
          volRatioAtEntry: (() => {
            // Compute volRatio from klines at signal time (same as volume-spike)
            const closed = k15.filter((k: any) => k.isClosed !== false && k.closeTime <= sig.signalTime);
            if (closed.length < 21) return undefined;
            let volSum = 0;
            for (let j = closed.length - 21; j < closed.length - 1; j++) volSum += closed[j].volume;
            const volSma = volSum / 20;
            return volSma > 0 ? closed[closed.length - 1].volume / volSma : undefined;
          })(),
        });
        if (ok) {
          lastSignalTimes[pair] = sig.signalTime;
          results.push({ pair, action: "entered", detail: `${sig.type} @ ${entryPrice.toPrecision(6)} tp ${sig.tpPrice.toPrecision(6)} fib ${sig.fibLevel}` });
        }
      } catch (e: any) {
        results.push({ pair, action: "error", detail: e.message });
      }
    }

    const entered = results.filter((r) => r.action === "entered").length;
    await ctx.runMutation(api.paperTrading.updateFibonacciSignals, {
      lastSignalTimes,
      lastScanTime: Date.now(),
      lastScanResult: `${entered} entered · ${results.filter((r) => r.action === "no-signal").length} no-signal`,
    });
  return { status: "ok", results };
}

export const fibScan = action({
  args: {},
  handler: async (ctx) => runFibScan(ctx),
});



/**
 * Live PnL for Layer 2 book open positions.
 */
export const getLayer2OpenPnl = action({
  args: {},

  handler: async (ctx): Promise<{ positions: Array<{
    id: string; coin: string; type: string;
    entryPrice: number; currentPrice: number;
    pnlUsd: number; pnlPct: number; winning: boolean;
    progressPct: number; distToSlPct: number; distToTpPct: number;
  }>; totalUnrealized: number; asOf: number }> => {
    // Open-only, index-scoped read: the old getLayer2Trades collect() re-read
    // all ~148 layer-2 docs (open + closed) on every 2-min UI poll — roughly
    // 5 MB/hour of Database I/O while the app tab is visible. Only open
    // trades are needed for unrealized PnL, and closed docs never change.
    const open = (await ctx.runQuery(api.paperTrading.getOpenLayer2Trades)) as any[];
    if (open.length === 0) return { positions: [], totalUnrealized: 0, asOf: Date.now() };

    const positions = await Promise.all(
      open.map(async (t: any): Promise<{
        id: string; coin: string; type: string;
        entryPrice: number; currentPrice: number;
        pnlUsd: number; pnlPct: number; winning: boolean;
        progressPct: number; distToSlPct: number; distToTpPct: number;
      }> => {
        try {
          const res = await fetch(
            `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${t.coin}_USDT`,
          );
          const json = (await res.json()) as any;
          const price = Number(json?.data?.lastPrice ?? 0);
          if (!(price > 0)) throw new Error("no ticker price");
          const side = t.type === "LONG" ? 1 : -1;
          const notional = t.entryPrice * t.sizeCoin;
          const grossUsd = (price - t.entryPrice) * t.sizeCoin * side;
          const estFees = notional * ((MEXC_TAKER_FEE_PCT * 2) / 100);
          const pnlUsd = grossUsd - estFees;
          const marginUsd = notional / t.leverage;
          const distToSl = Math.abs((price - t.slPrice) / price) * 100;
          const distToTp = Math.abs((t.tpPrice - price) / price) * 100;
          return {
            id: t._id as string,
            coin: t.coin as string,
            type: t.type as string,
            entryPrice: t.entryPrice as number,
            currentPrice: price,
            pnlUsd,
            pnlPct: (pnlUsd / marginUsd) * 100,
            winning: pnlUsd > 0,
            progressPct: Math.max(0, Math.min(100,
              t.type === "LONG"
                ? ((price - t.entryPrice) / (t.tpPrice - t.entryPrice)) * 100
                : ((t.entryPrice - price) / (t.entryPrice - t.tpPrice)) * 100,
            )),
            distToSlPct: distToSl,
            distToTpPct: distToTp,
          };
        } catch {
          return {
            id: t._id as string,
            coin: t.coin as string,
            type: t.type as string,
            entryPrice: t.entryPrice as number,
            currentPrice: 0,
            pnlUsd: 0,
            pnlPct: 0,
            winning: false,
            progressPct: 0,
            distToSlPct: 0,
            distToTpPct: 0,
          };
        }
      }),
    );

    const totalUnrealized: number = positions.reduce((s: number, p) => s + p.pnlUsd, 0);
    return { positions, totalUnrealized, asOf: Date.now() };
  },
});

/**
 * Live PnL for fibonacci book open positions.
 */
export const getFibonacciOpenPnl = action({
  args: {},

  handler: async (ctx): Promise<{ positions: Array<{
    id: string; coin: string; type: string;
    entryPrice: number; currentPrice: number;
    pnlUsd: number; pnlPct: number; winning: boolean;
    progressPct: number; distToSlPct: number; distToTpPct: number;
  }>; totalUnrealized: number; asOf: number }> => {
    const open = (await ctx.runQuery(api.paperTrading.getOpenFibTrades)) as any[];
    if (open.length === 0) return { positions: [], totalUnrealized: 0, asOf: Date.now() };

    const positions = await Promise.all(
      open.map(async (t: any): Promise<{
        id: string; coin: string; type: string;
        entryPrice: number; currentPrice: number;
        pnlUsd: number; pnlPct: number; winning: boolean;
        progressPct: number; distToSlPct: number; distToTpPct: number;
      }> => {
        try {
          const res = await fetch(
            `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${t.coin}_USDT`,
          );
          const json = (await res.json()) as any;
          const price = Number(json?.data?.lastPrice ?? 0);
          if (!(price > 0)) throw new Error("no ticker price");
          const side = t.type === "LONG" ? 1 : -1;
          const notional = t.entryPrice * t.sizeCoin;
          const grossUsd = (price - t.entryPrice) * t.sizeCoin * side;
          const estFees = notional * ((MEXC_TAKER_FEE_PCT * 2) / 100);
          const pnlUsd = grossUsd - estFees;
          const marginUsd = notional / t.leverage;
          const distToSl = Math.abs((price - t.slPrice) / price) * 100;
          const distToTp = Math.abs((t.tpPrice - price) / price) * 100;
          return {
            id: t._id as string,
            coin: t.coin as string,
            type: t.type as string,
            entryPrice: t.entryPrice as number,
            currentPrice: price,
            pnlUsd,
            pnlPct: (pnlUsd / marginUsd) * 100,
            winning: pnlUsd > 0,
            progressPct: Math.max(0, Math.min(100,
              t.type === "LONG"
                ? ((price - t.entryPrice) / (t.tpPrice - t.entryPrice)) * 100
                : ((t.entryPrice - price) / (t.entryPrice - t.tpPrice)) * 100,
            )),
            distToSlPct: distToSl,
            distToTpPct: distToTp,
          };
        } catch {
          return {
            id: t._id as string,
            coin: t.coin as string,
            type: t.type as string,
            entryPrice: t.entryPrice as number,
            currentPrice: 0,
            pnlUsd: 0,
            pnlPct: 0,
            winning: false,
            progressPct: 0,
            distToSlPct: 0,
            distToTpPct: 0,
          };
        }
      }),
    );

    const totalUnrealized: number = positions.reduce((s: number, p) => s + p.pnlUsd, 0);
    return { positions, totalUnrealized, asOf: Date.now() };
  },
});

/**
 * Max favorable / adverse excursion in R across a trade's life.
 * This is the retrace-profile data used for ratchet tuning:
 * "at which R did price pull back before continuing?"
 */
function excursionR(
  type: "LONG" | "SHORT",
  entryPrice: number,
  slPrice: number,
  bars: Kline[],
): { mfeR: number; maeR: number } {
  const riskDist = Math.abs(entryPrice - slPrice);
  if (!(riskDist > 0)) return { mfeR: 0, maeR: 0 };
  let mfe = 0, mae = 0;
  for (const bar of bars) {
    if (type === "LONG") {
      mfe = Math.max(mfe, (bar.high - entryPrice) / riskDist);
      mae = Math.max(mae, (entryPrice - bar.low) / riskDist);
    } else {
      mfe = Math.max(mfe, (entryPrice - bar.low) / riskDist);
      mae = Math.max(mae, (bar.high - entryPrice) / riskDist);
    }
  }
  return { mfeR: Math.max(0, mfe), maeR: Math.max(0, mae) };
}

async function closePaperTrade(ctx: any, trade: any, rawExitPrice: number, exitTime: number, reason: string, mfeR?: number, maeR?: number) {
  const side = trade.type === "LONG" ? 1 : -1;
  const notional = trade.entryPrice * trade.sizeCoin;
  const exitFeePct = reason === "Take Profit" ? MEXC_MAKER_FEE_PCT : MEXC_TAKER_FEE_PCT;
  const feesUsd = notional * ((MEXC_TAKER_FEE_PCT + exitFeePct) / 100);

  let exitPrice = rawExitPrice;
  if (reason !== "Take Profit") {
    const s = (slipBps(trade.coin) + EXIT_SLIP_EXTRA_BPS) / 10_000;
    exitPrice = trade.type === "LONG" ? rawExitPrice * (1 - s) : rawExitPrice * (1 + s);
  }

  const held8hWindows = Math.floor((exitTime - trade.entryTime) / (8 * 3_600_000));
  const fundingUsd = held8hWindows * FUNDING_COST_PER_8H * notional;

  const pnlUsd = ((exitPrice - trade.entryPrice) * trade.sizeCoin * side) - feesUsd - fundingUsd;
  const marginUsd = notional / trade.leverage;

  // Tier 1: entry slippage
  const entrySlippageBps = trade.signalPrice && trade.signalPrice > 0
    ? Math.abs(trade.entryPrice - trade.signalPrice) / trade.entryPrice * 10000
    : 0;
  // Tier 5: duration bucket
  const barsHeld = Math.round((exitTime - trade.entryTime) / 900000);
  const durationBucket = barsHeld <= 4 ? 'fast' : barsHeld <= 16 ? 'medium' : 'slow';
  // Tier 5: MFE capture ratio
  const risk = Math.abs(trade.entryPrice - trade.slPrice);
  const move = side > 0 ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
  const realizedR = risk > 0 ? move / risk : 0;
  const mfeCaptureRatio = mfeR && mfeR !== 0 ? +(realizedR / mfeR).toFixed(4) : undefined;
  // Tier 5: vol at exit
  let volAtExit: number | undefined;
  try {
    const kExit = await fetchMexcKlines(trade.coin, '15m', 20);
    if (kExit.length >= 14) {
      let atrSum = 0;
      for (let i = kExit.length - 14; i < kExit.length; i++) {
        atrSum += Math.max(kExit[i].high - kExit[i].low, Math.abs(kExit[i].high - kExit[i-1].close), Math.abs(kExit[i].low - kExit[i-1].close));
      }
      volAtExit = +(atrSum / 14 / (kExit[kExit.length - 1]?.close || 1) * 100).toFixed(4);
    }
  } catch { /* optional */ }
  const volAtEntry = trade.volPct ?? trade.tags?.volPct ?? undefined;
  const volDelta = volAtEntry != null && volAtExit != null ? +(volAtExit - volAtEntry).toFixed(4) : undefined;
  // Tier 6: BTC/ETH move during trade (full trade duration, not just last hour)
  let btcMoveDuringTrade: number | undefined;
  let ethMoveDuringTrade: number | undefined;
  try {
    const tradeHours = Math.max(2, Math.ceil((exitTime - trade.entryTime) / 3_600_000));
    const btcBars = Math.min(tradeHours + 2, 100);
    const btcK = await fetchMexcKlines('BTC', '1h', btcBars);
    if (btcK.length >= 2) btcMoveDuringTrade = +((btcK[btcK.length - 1].close - btcK[0].close) / btcK[0].close * 100).toFixed(4);
  } catch { /* optional */ }
  try {
    const tradeHours = Math.max(2, Math.ceil((exitTime - trade.entryTime) / 3_600_000));
    const ethBars = Math.min(tradeHours + 2, 100);
    const ethK = await fetchMexcKlines('ETH', '1h', ethBars);
    if (ethK.length >= 2) ethMoveDuringTrade = +((ethK[ethK.length - 1].close - ethK[0].close) / ethK[0].close * 100).toFixed(4);
  } catch { /* optional */ }

  await ctx.runMutation(api.paperTrading.closeTrade, {
    id: trade._id,
    exitPrice,
    exitTime,
    reason,
    pnlUsd,
    pnlPercent: (pnlUsd / marginUsd) * 100,
    mfeR,
    maeR,
    entrySlippageBps,
    totalFeesUsd: +feesUsd.toFixed(6),
    fundingCostUsd: +fundingUsd.toFixed(6),
    durationBucket,
    mfeCaptureRatio,
    volAtEntry,
    volAtExit,
    volDelta,
    btcMoveDuringTrade,
    ethMoveDuringTrade,
  });
}

export const insertTrade = mutation({
  args: {
    coin: v.string(),
    type: v.string(),
    entryPrice: v.number(),
    slPrice: v.number(),
    tpPrice: v.number(),
    sizeCoin: v.number(),
    leverage: v.number(),
    entryTime: v.number(),
    signalTime: v.optional(v.number()),
    signalPrice: v.optional(v.number()),
    confirmedAt: v.optional(v.number()),
    variant: v.optional(v.string()),
    book: v.optional(v.string()),
    session: v.optional(v.string()),
    regime: v.optional(v.string()),
    volPct: v.optional(v.number()),
    spreadPct: v.optional(v.number()),
    fibLevel: v.optional(v.number()),
    volRatioAtEntry: v.optional(v.number()),
    atrPctAtEntry: v.optional(v.number()),
    btcTrendAtEntry: v.optional(v.string()),
    btcChange1h: v.optional(v.number()),
    btcSlopeRaw: v.optional(v.number()),
    dayOfWeek: v.optional(v.number()),
    htfEma20_4h: v.optional(v.number()),
    htfEma50_4h: v.optional(v.number()),
    htfTrend1h: v.optional(v.string()),
    htfVol4h: v.optional(v.number()),
    htfVol4hAvg: v.optional(v.number()),
    distToSwingSr: v.optional(v.number()),
    fundingRate: v.optional(v.number()),
    openInterestDelta: v.optional(v.number()),
    bidAskImbalance: v.optional(v.number()),
    consecutiveStreak: v.optional(v.number()),
    rollingWr20: v.optional(v.number()),
    drawdownPct: v.optional(v.number()),
    portfolioHeat: v.optional(v.number()),
    pairVsBtc1h: v.optional(v.number()),
    longScore: v.optional(v.number()),
    shortScore: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const book = args.book ?? "main";
    // ── Idempotency-key dedupe (2026-09) ──
    // A strategy signal's natural key is (book, coin, signalTime) — the close
    // of the 15m bar the signal was computed on, which callers anchor to a
    // deterministic closed-bar timestamp (strategyEngine.processPair does this
    // explicitly; fibScan already passes its bar-close signalTime). The key is
    // checked across ALL statuses (open or already closed) so re-firing the
    // same signal — an overlapping tick, a manual re-run, or a fib signal
    // re-scanned after its first entry closed — can never open a second
    // trade. Convex indexes can't enforce uniqueness, so this is a guarded
    // check + insert: if two identical calls race, both read empty, one
    // commits and the other is OCC-retried, then finds the key row here and
    // returns false. Exactly one row ever exists per key. The precedence rule
    // (duplicate-signal before open-position) is unit-tested in
    // src/lib/__tests__/strategy-utils.test.ts.
    const sameSignal =
      args.signalTime != null
        ? await ctx.db
            .query("paperTrades")
            .withIndex("by_book_coin_signalTime", (q) =>
              q.eq("book", book).eq("coin", args.coin).eq("signalTime", args.signalTime),
            )
            .first()
        : undefined;
    const openDup = await ctx.db
      .query("paperTrades")
      .withIndex("by_book_status_coin", (q) =>
        q.eq("book", book).eq("status", "open").eq("coin", args.coin),
      )
      .first();
    if (duplicateRejection(args.signalTime, sameSignal != null, openDup != null)) {
      return false;
    }
    await ctx.db.insert("paperTrades", {
      ...args,
      book,
      status: "open",
      trailPeakR: 0,
      trailLockPrice: 0,
      confirmedAt: Date.now(),
      dayOfWeek: args.dayOfWeek ?? new Date(args.entryTime).getUTCDay(),
    });
    // Cooldown tracker: stamp this entry into the single cooldowns document
    // (layer2 book only) so the strategy tick never re-scans trade history.
    if (book === "layer2") {
      await noteCooldown(ctx, args.coin, args.entryTime, args.type);
    }
    return true;
  },
});

export const deleteTrade = mutation({
  args: { id: v.id("paperTrades") },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.id);
    await ctx.db.delete(args.id);
    // Deleted closed layer2 rows would silently skew the summary doc.
    if (trade?.book === "layer2" && trade.status === "closed") {
      try {
        await recomputeLayer2Stats(ctx);
      } catch (e) {
        console.error("[paperTrading] stats refresh failed after delete:", e);
      }
    }
    return true;
  },
});

export const closeTrade = mutation({
  args: {
    id: v.id("paperTrades"),
    exitPrice: v.number(),
    exitTime: v.number(),
    reason: v.string(),
    pnlUsd: v.number(),
    pnlPercent: v.number(),
    mfeR: v.optional(v.number()),
    maeR: v.optional(v.number()),
    realizedR: v.optional(v.number()),
    barsHeld: v.optional(v.number()),
    entrySlippageBps: v.optional(v.number()),
    timeToMfe: v.optional(v.number()),
    timeToMae: v.optional(v.number()),
    totalFeesUsd: v.optional(v.number()),
    fundingCostUsd: v.optional(v.number()),
    durationBucket: v.optional(v.string()),
    mfeCaptureRatio: v.optional(v.number()),
    volAtEntry: v.optional(v.number()),
    volAtExit: v.optional(v.number()),
    volDelta: v.optional(v.number()),
    btcMoveDuringTrade: v.optional(v.number()),
    ethMoveDuringTrade: v.optional(v.number()),
    pairVsBtc1h: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.id);
    // Idempotency guard (2026-09): never close a trade twice. The 5-min exit
    // cron, the manual Close button, closeAllFibTrades and the fib ratchet
    // resolver can all target the same OPEN trade within the same window — two
    // concurrent closeTrade calls both read status="open", both patch the doc
    // and both credit the book balance → the P&L is applied twice. The loser
    // of the write race is retried by Convex, re-reads status="closed" here
    // and no-ops. This also removes a whole class of "Retried due to write
    // conflicts in table paperTrades" retries.
    if (!trade || trade.status !== "open") return;
    // Compute realized R if not provided
    let realizedR = args.realizedR;
    if (realizedR == null && trade) {
      const risk = Math.abs(trade.entryPrice - trade.slPrice);
      if (risk > 0) {
        const isLong = trade.type === "LONG";
        const move = isLong ? args.exitPrice - trade.entryPrice : trade.entryPrice - args.exitPrice;
        realizedR = move / risk;
      }
    }
    // Compute bars held if not provided
    let barsHeld = args.barsHeld;
    if (barsHeld == null && trade) {
      barsHeld = Math.round((args.exitTime - trade.entryTime) / 900_000); // 15m bars
    }
    await ctx.db.patch(args.id, {
      status: "closed",
      exitPrice: args.exitPrice,
      exitTime: args.exitTime,
      reason: args.reason,
      pnlUsd: args.pnlUsd,
      pnlPercent: args.pnlPercent,
      mfeR: args.mfeR,
      maeR: args.maeR,
      realizedR,
      barsHeld,
      entrySlippageBps: args.entrySlippageBps,
      timeToMfe: args.timeToMfe,
      timeToMae: args.timeToMae,
      totalFeesUsd: args.totalFeesUsd,
      fundingCostUsd: args.fundingCostUsd,
      durationBucket: args.durationBucket,
      mfeCaptureRatio: args.mfeCaptureRatio,
      volAtEntry: args.volAtEntry,
      volAtExit: args.volAtExit,
      volDelta: args.volDelta,
      btcMoveDuringTrade: args.btcMoveDuringTrade,
      ethMoveDuringTrade: args.ethMoveDuringTrade,
      pairVsBtc1h: args.pairVsBtc1h,
    });
    // BUGFIX: patch the trade's OWN book's balance — previously every close
    // (fibonacci/volume-spike included) patched the MAIN account, leaking all
    // books' P&L into the main balance.
    const bookName = trade?.book ?? "main";
    let acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", bookName))
      .first();
    // Fallback: legacy trades use account name "shadow" (pre-migration)
    if (!acc && bookName === "fibonacci") {
      acc = await ctx.db
        .query("paperAccount")
        .withIndex("by_name", (q) => q.eq("name", "shadow"))
        .first();
    }
    if (acc) {
      await ctx.db.patch(acc._id, { balance: Math.max(0, acc.balance + args.pnlUsd) });
    }
    // Cooldown tracker: stamp this exit into the single cooldowns document
    // (layer2 book only) so the strategy tick never re-scans trade history.
    if (bookName === "layer2" && trade) {
      await noteCooldown(ctx, trade.coin, args.exitTime, trade.type);
    }
    // Keep the closed-book summary doc in sync. Guarded: a stats failure must
    // never block the close itself — this mutation is on the bot's exit path.
    if (bookName === "layer2") {
      try {
        await recomputeLayer2Stats(ctx);
      } catch (e) {
        console.error("[paperTrading] stats refresh failed after close:", e);
      }
    }
  },
});

/** Get a single trade by ID (any book). */
export const getTradeById = query({
  args: { id: v.id("paperTrades") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.id);
  },
});

/**
 * MANUAL ENTRY — panel LONG/SHORT buttons (2026-09). Opens a paper trade on
 * the layer2 book with the same entry recipe as strategyEngine.processPair:
 * current MEXC price, SL/TP % from the live config, size = risk 2.5% of the
 * layer2 balance / SL distance, 50x leverage. Deliberate overrides (the tap
 * IS the intent): no momentum scoring, auto side kill-switches bypassed.
 * Deliberate guards (same as the bot): one open trade per (book, coin)
 * (inside insertTrade) + the 1h per-pair cooldown below, so a manual entry
 * can never double the book's exposure on a coin.
 *
 * Tap-latency note: the bot's full enrichment (regime, HTF EMAs, BTC
 * context, order-book depth) is skipped here. Core fields are stamped; the
 * 2-min exit cron enriches closes exactly as for bot entries.
 */
// Mirrors strategyEngine's LEVERAGE 50x / RISK_PCT 2.5% / COOLDOWN_MS 1h
// without importing that module (it imports buildTradeEnrichment from here —
// importing back would be a module cycle). Keep in sync if the engine's change.
const MANUAL_LEVERAGE = 50;
const MANUAL_RISK_PCT = 0.025;
const MANUAL_COOLDOWN_MS = 60 * 60_000;

export const openLayer2Manual = action({
  args: {
    coin: v.string(),
    type: v.union(v.literal("LONG"), v.literal("SHORT")),
  },
  handler: async (ctx, args) => {
    const coin = args.coin.toUpperCase().replace(/_USDT$/i, "");
    if (!/^[A-Z0-9]{2,20}$/.test(coin)) {
      throw new Error(`Invalid coin: ${args.coin}`);
    }
    const now = Date.now();

    // Current entry fill from MEXC (same relay the bot entry + manual close use).
    let price = 0;
    try {
      const res = await fetch(
        `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${coin}_USDT`,
      );
      const json = (await res.json()) as any;
      price = Number(json?.data?.lastPrice ?? 0);
    } catch { /* price stays 0 → thrown below */ }
    if (!(price > 0)) {
      throw new Error(`No live MEXC price for ${coin} — check the symbol and retry`);
    }

    // SL/TP % from the live Layer 2 config (what the bot is using right now).
    const cfg: any = await ctx.runQuery(api.strategyEngine.getConfig, {});
    const slPct = Number(cfg?.stopLossPct ?? 1.5) / 100;
    const tpPct = Number(cfg?.takeProfitPct ?? 2.0) / 100;

    // 1h per-pair cooldown, same rule as the bot. Enforced here (not just in
    // the UI): double-taps race through the panel.
    const cooldowns: Array<{ coin: string; time: number }> =
      await ctx.runQuery(api.paperTrading.getLayer2Cooldowns, {});
    const lastTime = cooldowns.find((c) => c.coin === coin)?.time ?? 0;
    if (lastTime && now - lastTime < MANUAL_COOLDOWN_MS) {
      const left = Math.round((MANUAL_COOLDOWN_MS - (now - lastTime)) / 60_000);
      throw new Error(`${coin}: 1h book cooldown (${left}m left) — last entry/exit was recent`);
    }

    // Size off the layer2 account balance — the same balance the bot sizes off.
    const account: any = await ctx.runMutation(api.paperTrading.ensureLayer2Account, {});
    const balance = Number(account?.balance ?? START_BALANCE);
    const slPrice = args.type === "LONG" ? price * (1 - slPct) : price * (1 + slPct);
    const tpPrice = args.type === "LONG" ? price * (1 + tpPct) : price * (1 - tpPct);
    const riskAmount = balance * MANUAL_RISK_PCT;
    const sizeCoin = (price * slPct) > 0 ? riskAmount / (price * slPct) : 0;
    if (!(sizeCoin > 0)) throw new Error("Sizing failed — balance/SL misconfigured");

    const inserted = await ctx.runMutation(api.paperTrading.insertTrade, {
      coin,
      type: args.type,
      entryPrice: price,
      slPrice,
      tpPrice,
      sizeCoin,
      leverage: MANUAL_LEVERAGE,
      entryTime: now,
      // Manual taps have no 15m signal bar; anchor to entryTime (a double-tap
      // still hits the open-dup guard in insertTrade, so exactly one opens).
      signalTime: now,
      signalPrice: price,
      variant: "manual",
      book: "layer2",
      session: sessionOf(now),
      dayOfWeek: new Date(now).getUTCDay(),
      confirmedAt: now,
    });
    if (!inserted) {
      throw new Error(`${coin}: blocked — a position on ${coin} is already open (one per coin)`);
    }
    return {
      ok: true as const,
      coin,
      type: args.type,
      entryPrice: price,
      slPrice,
      tpPrice,
      sizeCoin,
      leverage: MANUAL_LEVERAGE,
    };
  },
});

/**
 * Close a single open trade at current market price.
 * Used by the frontend "Close" button on each open position.
 */
export const closeTradeManual = action({
  args: { tradeId: v.id("paperTrades") },
  handler: async (ctx: any, args: { tradeId: any }) => {
    const found: any = await ctx.runQuery(api.paperTrading.getTradeById, { id: args.tradeId });
    if (!found) throw new Error("Trade not found");
    if (found.status !== "open") throw new Error("Trade is not open");

    // Fetch current price from MEXC
    const res = await fetch(
      `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${found.coin}_USDT`,
    );
    const json = (await res.json()) as any;
    const price = Number(json?.data?.lastPrice ?? 0);
    if (!(price > 0)) throw new Error("Failed to fetch current price");

    // Compute excursion from entry to now
    const k15 = await fetchMexcKlines(found.coin, "15m", 30);
    const held = k15.filter((k: any) => k.closeTime > found.entryTime);
    const exc = excursionR(found.type as "LONG" | "SHORT", found.entryPrice, found.slPrice, held);

    await closePaperTrade(ctx, found, price, Date.now(), "Manual Close", exc.mfeR, exc.maeR);
    return { closed: true, exitPrice: price, coin: found.coin };
  },
});

/** Query: return trades missing fibLevel (for backfill action). */
export const getMissingFibTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all
      .filter((t: any) => t.fibLevel == null)
      .map((t: any) => ({
        _id: t._id,
        coin: t.coin,
        entryTime: t.entryTime ?? t._creationTime,
        entryPrice: t.entryPrice,
        book: t.book,
      }));
  },
});

/** Patch a single trade's fibLevel (called from the backfill action). */
export const patchTradeFibLevel = mutation({
  args: { tradeId: v.id("paperTrades"), fibLevel: v.number() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.tradeId, { fibLevel: args.fibLevel });
    return { ok: true };
  },
});

/** Backfill action: add fibLevel to all trades missing it using fetch() + ctx.runMutation(). */
export const backfillFibLevel = action({
  args: {},
  handler: async (ctx): Promise<{ patched: number; skipped: number; total: number }> => {
    const missing = await ctx.runQuery(api.paperTrading.getMissingFibTrades);
    let patched = 0;
    let skipped = 0;
    const STEP_SEC = 900;
    const SWING_LOOKBACK = 12;
    const FIB_LEVELS = [0.382, 0.5, 0.618];
    const LOOKBACK_DAYS = 30;

    for (const trade of missing) {
      try {
        const entrySec = Math.floor(trade.entryTime / 1000);
        const allKlines: any[] = [];
        let end = entrySec + STEP_SEC;
        const cutoff = entrySec - LOOKBACK_DAYS * 86_400;
        let fetchCount = 0;
        while (allKlines.length < LOOKBACK_DAYS * 96 + 100 && fetchCount < 8) {
          const start = end - 999 * STEP_SEC;
          const url = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${trade.coin}_USDT?interval=Min15&start=${Math.max(start, cutoff)}&end=${end}`;
          const res = await fetch(url);
          if (!res.ok) break;
          const json = (await res.json()) as any;
          if (!json.success || !json.data) break;
          const d = json.data;
          const n = d.time?.length ?? 0;
          if (n === 0) break;
          for (let i = 0; i < n; i++) {
            allKlines.push({
              openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
              low: d.low[i], close: d.close[i], volume: d.vol[i],
              closeTime: d.time[i] * 1000 + STEP_SEC * 1000,
              quoteVolume: 0, trades: 0, isClosed: true,
            });
          }
          end = start - 1;
          fetchCount++;
          if (n < 900) break;
          await new Promise(r => setTimeout(r, 150));
        }
        if (allKlines.length < SWING_LOOKBACK * 2 + 2) { skipped++; continue; }

        allKlines.sort((a: any, b: any) => a.openTime - b.openTime);
        const deduped: any[] = [];
        const seen = new Set<number>();
        for (const k of allKlines) {
          if (!seen.has(k.openTime)) { seen.add(k.openTime); deduped.push(k); }
        }
        const entryMs = trade.entryTime;
        const klines = deduped.filter((k: any) => k.openTime <= entryMs + STEP_SEC * 1000);
        if (klines.length < SWING_LOOKBACK * 2 + 2) { skipped++; continue; }

        const highs: { idx: number; price: number }[] = [];
        const lows: { idx: number; price: number }[] = [];
        for (let i = SWING_LOOKBACK; i < klines.length - SWING_LOOKBACK; i++) {
          let isHigh = true, isLow = true;
          for (let j = i - SWING_LOOKBACK; j <= i + SWING_LOOKBACK; j++) {
            if (j === i) continue;
            if (klines[j].high >= klines[i].high) isHigh = false;
            if (klines[j].low <= klines[i].low) isLow = false;
          }
          if (isHigh) highs.push({ idx: i, price: klines[i].high });
          if (isLow) lows.push({ idx: i, price: klines[i].low });
        }

        let bestLevel: number | null = null;
        let bestDist = Infinity;
        const recentHighs = highs.slice(-5);
        const recentLows = lows.slice(-5);
        for (const h of recentHighs) {
          for (const l of recentLows) {
            if (h.price <= l.price) continue;
            const range = h.price - l.price;
            if (range / l.price < 0.003) continue;
            if (trade.entryPrice < l.price * 0.97 || trade.entryPrice > h.price * 1.02) continue;
            for (const fib of FIB_LEVELS) {
              const fibPrice = h.price - range * fib;
              const distPct = Math.abs(trade.entryPrice - fibPrice) / fibPrice;
              if (distPct < bestDist) { bestDist = distPct; bestLevel = fib; }
            }
          }
        }
        for (const h of recentHighs) {
          for (const l of recentLows) {
            if (h.price <= l.price) continue;
            const range = h.price - l.price;
            if (range / l.price < 0.003) continue;
            if (trade.entryPrice < l.price * 0.97 || trade.entryPrice > h.price * 1.02) continue;
            for (const fib of FIB_LEVELS) {
              const fibPrice = l.price + range * fib;
              const distPct = Math.abs(trade.entryPrice - fibPrice) / fibPrice;
              if (distPct < bestDist) { bestDist = distPct; bestLevel = fib; }
            }
          }
        }

        if (bestLevel != null && bestDist <= 0.03) {
          await ctx.runMutation(api.paperTrading.patchTradeFibLevel, {
            tradeId: trade._id,
            fibLevel: bestLevel,
          });
          patched++;
        } else {
          skipped++;
        }
      } catch { skipped++; }
    }
    return { patched, skipped, total: missing.length };
  },
});


/** Clear BTC trend fields for re-backfill with percentile thresholds. */
export const clearBtcFields = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    let patched = 0;
    for (const trade of all) {
      if (trade.btcTrendAtEntry != null || trade.btcChange1h != null) {
        await ctx.db.patch(trade._id, { btcTrendAtEntry: undefined, btcChange1h: undefined });
        patched++;
      }
    }
    return { patched, total: all.length };
  },
});

/** One-time backfill: compute dayOfWeek, barsHeld, realizedR from existing trade data (no klines needed). */
export const backfillBasicFields = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    let patched = 0;
    for (const trade of all) {
      const updates: Record<string, any> = {};
      if (trade.dayOfWeek == null && trade.entryTime) {
        updates.dayOfWeek = new Date(trade.entryTime).getUTCDay();
      }
      if (trade.barsHeld == null && trade.exitTime && trade.entryTime) {
        updates.barsHeld = Math.round((trade.exitTime - trade.entryTime) / 900_000);
      }
      if (trade.realizedR == null && trade.exitPrice != null && trade.entryPrice && trade.slPrice) {
        const risk = Math.abs(trade.entryPrice - trade.slPrice);
        if (risk > 0) {
          const isLong = trade.type === "LONG";
          const move = isLong ? trade.exitPrice - trade.entryPrice : trade.entryPrice - trade.exitPrice;
          updates.realizedR = +(move / risk).toFixed(4);
        }
      }
      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(trade._id, updates);
        patched++;
      }
    }
    return { patched, total: all.length };
  },
});

/** Helper: patch arbitrary fields on a trade (used by backfill actions). */
export const patchTradeFields = mutation({
  args: {
    tradeId: v.id("paperTrades"),
    volRatioAtEntry: v.optional(v.number()),
    atrPctAtEntry: v.optional(v.number()),
    btcTrendAtEntry: v.optional(v.string()),
    btcChange1h: v.optional(v.number()),
    btcSlopeRaw: v.optional(v.number()),
    dayOfWeek: v.optional(v.number()),
    realizedR: v.optional(v.number()),
    barsHeld: v.optional(v.number()),
    entrySlippageBps: v.optional(v.number()),
    timeToMfe: v.optional(v.number()),
    timeToMae: v.optional(v.number()),
    totalFeesUsd: v.optional(v.number()),
    fundingCostUsd: v.optional(v.number()),
    htfEma20_4h: v.optional(v.number()),
    htfEma50_4h: v.optional(v.number()),
    htfTrend1h: v.optional(v.string()),
    htfVol4h: v.optional(v.number()),
    htfVol4hAvg: v.optional(v.number()),
    distToSwingSr: v.optional(v.number()),
    fundingRate: v.optional(v.number()),
    openInterestDelta: v.optional(v.number()),
    bidAskImbalance: v.optional(v.number()),
    liquidationProx: v.optional(v.number()),
    consecutiveStreak: v.optional(v.number()),
    drawdownPct: v.optional(v.number()),
    portfolioHeat: v.optional(v.number()),
    rollingWr20: v.optional(v.number()),
    // Schema migration fields
    type: v.optional(v.string()),
    slPrice: v.optional(v.number()),
    tpPrice: v.optional(v.number()),
    session: v.optional(v.string()),
    regime: v.optional(v.string()),
    volPct: v.optional(v.number()),
    spreadPct: v.optional(v.number()),
    fibLevel: v.optional(v.number()),
    durationBucket: v.optional(v.string()),
    mfeCaptureRatio: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const updates: Record<string, any> = {};
    for (const [key, val] of Object.entries(args)) {
      if (key === "tradeId") continue;
      if (val != null) updates[key] = val;
    }
    if (Object.keys(updates).length > 0) await ctx.db.patch(args.tradeId, updates);
  },
});

/** One-time backfill: fetch klines to compute volRatio, ATR, BTC trend. */
export const backfillKlineFields = action({
  args: {},
  handler: async (ctx): Promise<{ patched: number; skipped: number; total: number }> => {
    const all = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
    const missing = all.filter((t: any) =>
      t.volRatioAtEntry == null || t.btcTrendAtEntry == null || t.btcChange1h == null
    );
    const byCoin = new Map<string, any[]>();
    for (const t of missing) {
      if (!byCoin.has(t.coin)) byCoin.set(t.coin, []);
      byCoin.get(t.coin)!.push(t);
    }
    let patched = 0, skipped = 0;
    for (const [coin, trades] of byCoin) {
      try {
        const k15 = await fetchKlinesForBackfill(coin, "15m", 500);
        const k1hBTC = await fetchKlinesForBackfill("BTC", "1h", 720);
        for (const trade of trades) {
          try {
            const entryTime = trade.entryTime;
            const updates: Record<string, any> = {};
            if (trade.volRatioAtEntry == null && k15.length > 20) {
              const closed = k15.filter((k: any) => k.closeTime <= entryTime);
              if (closed.length >= 21) {
                let volSum = 0;
                for (let j = closed.length - 21; j < closed.length - 1; j++) volSum += closed[j].volume;
                const volSma = volSum / 20;
                if (volSma > 0) updates.volRatioAtEntry = +(closed[closed.length - 1].volume / volSma).toFixed(3);
              }
            }
            if (trade.atrPctAtEntry == null && k15.length > 15) {
              const closed = k15.filter((k: any) => k.closeTime <= entryTime);
              if (closed.length >= 15) {
                let atrSum = 0;
                for (let i = closed.length - 14; i < closed.length; i++) {
                  const tr = Math.max(closed[i].high - closed[i].low, Math.abs(closed[i].high - closed[i - 1].close), Math.abs(closed[i].low - closed[i - 1].close));
                  atrSum += tr;
                }
                const price = closed[closed.length - 1].close;
                if (price > 0) updates.atrPctAtEntry = +((atrSum / 14 / price) * 100).toFixed(4);
              }
            }
            if ((trade.btcTrendAtEntry == null || trade.btcChange1h == null) && k1hBTC.length >= 20) {
              const closed = k1hBTC.filter((k: any) => k.closeTime <= entryTime);
              if (closed.length >= 20) {
                const closes = closed.map((k: any) => k.close);
                const kf = 2 / 21;
                let ema = closes[0];
                const slopes: number[] = [];
                for (let i = 1; i < closes.length; i++) {
                  const prev = ema;
                  ema = closes[i] * kf + ema * (1 - kf);
                  if (prev > 0) slopes.push((ema - prev) / prev);
                }
                if (trade.btcTrendAtEntry == null && slopes.length >= 5) {
                  const sorted = [...slopes].sort((a: number, b: number) => a - b);
                  const p33 = sorted[Math.floor(sorted.length * 0.33)];
                  const p67 = sorted[Math.floor(sorted.length * 0.67)];
                  const current = slopes[slopes.length - 1];
                  updates.btcTrendAtEntry = current > p67 ? "up" : current < p33 ? "down" : "chop";
                  (updates as any).btcSlopeRaw = +current.toFixed(8);
                }
                if (trade.btcChange1h == null && closes.length >= 2) updates.btcChange1h = +((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2] * 100).toFixed(4);
              }
            }
            if (Object.keys(updates).length > 0) {
              await ctx.runMutation(api.paperTrading.patchTradeFields, { tradeId: trade._id, ...updates });
              patched++;
            } else { skipped++; }
          } catch { skipped++; }
        }
      } catch { skipped += trades.length; }
    }
    return { patched, skipped, total: missing.length };
  },
});

async function fetchKlinesForBackfill(coin: string, interval: string, bars: number): Promise<any[]> {
  const IV: Record<string, string> = { "1m": "Min1", "5m": "Min5", "15m": "Min15", "1h": "Min60", "4h": "Hour4" };
  const IV_SEC: Record<string, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400 };
  const iv = IV[interval], step = IV_SEC[interval];
  if (!iv) return [];
  const out: any[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (out.length < bars) {
    const start = end - 999 * step;
    try {
      const res = await fetch(`https://contract.mexc.com/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`);
      const json = await res.json() as any;
      if (!json.success || !json.data?.time?.length) break;
      const d = json.data;
      for (let i = 0; i < d.time.length; i++) {
        out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000 });
      }
      end = start - 1;
      if (d.time.length < 900) break;
    } catch { break; }
    await new Promise(r => setTimeout(r, 300));
  }
  out.sort((a: any, b: any) => a.openTime - b.openTime);
  return out.slice(-bars);
}

/** One-time migration: rename shadow account + trades to fibonacci. */
export const migrateShadowToFibonacci = mutation({
  args: {},
  handler: async (ctx) => {
    let accountsRenamed = 0;
    let tradesRetagged = 0;

    // 1. Rename account from "shadow" to "fibonacci"
    const shadowAcc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (shadowAcc) {
      // Check if a "fibonacci" account already exists
      const fibAcc = await ctx.db
        .query("paperAccount")
        .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
        .first();
      if (!fibAcc) {
        await ctx.db.patch(shadowAcc._id, { name: "fibonacci" });
        accountsRenamed = 1;
      } else {
        // Both exist — merge shadow balance into fibonacci, then delete shadow
        await ctx.db.patch(fibAcc._id, {
          balance: fibAcc.balance + (shadowAcc.balance ?? 0) - (fibAcc.startBalance ?? 150),
        });
        await ctx.db.delete(shadowAcc._id);
        accountsRenamed = 1;
      }
    }

    // 2. Re-tag all trades with book="shadow" to book="fibonacci"
    const allTrades = await ctx.db.query("paperTrades").collect();
    for (const t of allTrades) {
      if (t.book === "shadow") {
        await ctx.db.patch(t._id, { book: "fibonacci" });
        tradesRetagged++;
      }
    }

    return { accountsRenamed, tradesRetagged };
  },
});

/** One-time cleanup: delete all sweep-v1 trades and reconcile fibonacci balance. */
export const deleteSweepTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const allTrades = await ctx.db.query("paperTrades").collect();
    let deleted = 0;
    for (const t of allTrades) {
      if (t.variant === "sweep-v1") {
        await ctx.db.delete(t._id);
        deleted++;
      }
    }

    // Reconcile fibonacci account balance to start fresh with $150
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, { balance: 150, startBalance: 150 });
    }

    return { deleted, accountReset: acc ? true : false };
  },
});

