/**
 * Paper trading on LIVE MEXC futures data.
 *
 * - Market data: public MEXC contract API (no keys, read-only, no orders possible)
 * - Strategy: EXACT same logic as the live bot
 *     15m EMA break → market structure shift → 4H MACD filter → 3m EMA 31 confirm
 * - Trades: simulated records only. Starting balance $300.
 */
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { detectVwapSignal } from "./vwapStrategy";
import {
  PAIR_CONFIGS,
  getPairConfig,
  calculatePositionSize,
} from "../lib/pair-config";
import {
  detectFibSignal,
  get4hMacdDirection,
  computeNearestFibLevel,
  FIB_RISK_PCT,
  FIB_LEVERAGE,
  FIB_STOP_BUFFER,
  FIB_COOLDOWN_MS,
  FIB_STALE_MS,
} from "./fibonacciStrategy";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";
// Real MEXC futures fees (standard tier):
//   maker 0.02% (TP limit exits) · taker 0.06% (market entry + SL trigger exits)
// Worst-case round trip: 0.12% of notional · TP round trip: 0.08%
const MEXC_MAKER_FEE_PCT = 0.02;
const MEXC_TAKER_FEE_PCT = 0.06;
const MAX_MARGIN_FRACTION = 0.85; // never commit more than 85% of balance as margin
const START_BALANCE = 150;
const SCAN_LEVERAGE = 50; // paper leverage — uniform x50 for all pairs
// BUDGET: the main cron ticks every minute, but full scans only run when a
// fresh 15m bar has closed (see paperTick) — between closes a tick is a
// 2-call no-op. `staleDue` below recovers from a missed cron tick.
const STALE_FALLBACK_MS = 10 * 60_000;
// A reversal signal decays in ~3h (12 × 15m bars = the freshness window
// scanReversalSignals uses). If the 3m EMA gate doesn't confirm within
// that window, the structure pattern is stale and the trade should be
// rejected — not entered 5 hours later. Previously set to 8h, which let
// NEAR and INJ enter at 21:45 PHT on signals that fired at 16:15 PHT.
const PENDING_TTL_MS = 4 * 3_600_000; // 4h — covers one full 4H bar cycle; the 3m EMA 31 gate still enforces entry freshness
// VWAP Pullback v2: fixed 2R take-profit
const VWAP_TP_R = 2;
const VWAP_RISK_PCT = 0.025;
const VWAP_LEVERAGE = 50;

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
}

/** MEXC has no native 3m interval — aggregate 1m candles into 3m */
function aggregate1mTo3m(klines1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < klines1m.length; i += 3) {
    const chunk = klines1m.slice(i, i + 3);
    if (chunk.length < 3) break; // only fully-closed 3m candles
    out.push({
      openTime: chunk[0].openTime,
      open: chunk[0].open,
      high: Math.max(...chunk.map((k) => k.high)),
      low: Math.min(...chunk.map((k) => k.low)),
      close: chunk[chunk.length - 1].close,
      volume: chunk.reduce((s, k) => s + k.volume, 0),
      closeTime: chunk[chunk.length - 1].closeTime,
      quoteVolume: 0,
      trades: 0,
      isClosed: true,
    });
  }
  return out;
}

// ── Account management ────────────────────────────────────────

export const getAccount = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
  },
});

export const getTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    // Other books' trades (fibonacci/retest/meanrev/volume-spike) live in the same
    // table but are managed by their own engines — never leak them into the
    // main book's dashboard, exit resolution, or scan logic.
    return all.filter((t) => t.book === "main" || t.book === undefined).sort((a, b) => b.entryTime - a.entryTime);
  },
});

/** Layer 2 book: trades entered by the EMA momentum strategy engine. */
export const getLayer2Trades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all
      .filter((t) => t.book === "layer2")
      .sort((a, b) => b.entryTime - a.entryTime);
  },
});

/** Mining export: ALL trades across all books, unfiltered. */
export const getAllTradesRaw = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("paperTrades").collect();
  },
});

export const getLegacyShadowTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all.filter((t) => t.book === "shadow").sort((a, b) => b.entryTime - a.entryTime);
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
    const all = await ctx.db.query("paperTrades").collect();
    return all.filter((t) => t.book === "fibonacci").sort((a, b) => b.entryTime - a.entryTime);
  },
});

export const getLegacyShadowAccount = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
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

export const ensureAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (existing) return existing;
    const id = await ctx.db.insert("paperAccount", {
      name: "main",
      balance: START_BALANCE,
      startBalance: START_BALANCE,
      enabled: false,
      pairs: ["SOL", "NEAR", "INJ", "ENA", "DOT", "FARTCOIN", "ARB"],
      strategyVersion: "vwap-v2",
      lastSignalTimes: {},
      totalScans: 0,
    });
    return await ctx.db.get(id);
  },
});

export const setEnabled = mutation({
  args: { enabled: v.boolean(), pairs: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!acc) throw new Error("Paper account not initialized");
    const now = Date.now();
    const patch: Record<string, unknown> = {
      enabled: args.enabled,
      pairs: args.pairs ?? acc.pairs,
    };
    if (args.enabled) {
      if (!acc.enabled) {
        patch.enabledSince = now;
        if (!acc.firstEnabledAt) patch.firstEnabledAt = now;
      }
    } else if (acc.enabledSince) {
      patch.totalEnabledMs = (acc.totalEnabledMs ?? 0) + (now - acc.enabledSince);
      patch.enabledSince = undefined;
    }
    await ctx.db.patch(acc._id, patch);
  },
});

export const resetAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    // Only delete MAIN book trades — never touch other books' data
    const trades = await ctx.db
      .query("paperTrades")
      .filter((q) => q.eq(q.field("book"), "main"))
      .collect();
    for (const t of trades) await ctx.db.delete(t._id);
    if (acc) {
      await ctx.db.patch(acc._id, {
        balance: START_BALANCE,
        startBalance: START_BALANCE,
        enabled: false,
        lastSignalTimes: {},
        pendingSignals: {},
        lastScanResult: `Account reset to $${START_BALANCE}`,
      });
    }
  },
});

/**
 * Refill: reset the main book's balance to $150 while keeping all trade
 * history for audit.
 */
export const refillBalance = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!acc) throw new Error("Paper account not found");
    await ctx.db.patch(acc._id, {
      balance: START_BALANCE,
      startBalance: START_BALANCE,
      lastSignalTimes: {},
      pendingSignals: {},
      lastScanResult: `Refilled to $${START_BALANCE} — trade history preserved`,
    });
    return { balance: START_BALANCE };
  },
});

/**
 * Refill the fibonacci book balance to $150, preserving trade history.
 */
export const refillFibonacciBalance = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) throw new Error("Shadow account not found");
    await ctx.db.patch(acc._id, {
      balance: START_BALANCE,
      startBalance: START_BALANCE,
      lastSignalTimes: {},
      lastScanResult: `Refilled to $${START_BALANCE} — trade history preserved`,
    });
    return { balance: START_BALANCE };
  },
});

// ── Adaptive scan: tick gating + full scan ───────────────────

export const paperTick = action({
  args: {},
  handler: async (ctx): Promise<{ status: string }> => {
    const acc = await ctx.runMutation(api.paperTrading.ensureAccount);
    if (!acc || !acc.enabled) return { status: "disabled" };
    const now = Date.now();
    const fastDue = (acc.fastScanUntil ?? 0) > now;
    // BUDGET: signals and trade resolution are 15m-bar-based, so a full scan
    // between bar closes is wasted work. Scan only when a fresh 15m bar has
    // closed (or fast-confirm is active, or the last scan is stale).
    const barClose = Math.floor(now / 900_000) * 900_000; // closeTime of the newest closed 15m bar
    const newBarClosed = barClose > (acc.lastScanBarClose ?? 0);
    const staleDue = now - (acc.lastScanTime ?? 0) >= STALE_FALLBACK_MS;
    if (!fastDue && !newBarClosed && !staleDue) return { status: "idle" };
    return await ctx.runAction(api.paperTrading.paperScan, {});
  },
});

export const paperScan = action({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.runMutation(api.paperTrading.ensureAccount);
    if (!acc) throw new Error("Paper account could not be created");
    if (!acc.enabled) return { status: "disabled" };

    const locked = await ctx.runMutation(api.paperTrading.acquireScanLock, {});
    if (!locked) return { status: "busy", detail: "another scan in progress" };

    const pairs = (acc.pairs ?? Object.keys(PAIR_CONFIGS)).filter(
      (p: string) => p in PAIR_CONFIGS,
    );
    const results: Array<{ pair: string; action: string; detail?: string }> = [];
    let balance = acc.balance;
    const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };
    const pendingSignals: Record<string, number> = { ...(acc.pendingSignals ?? {}) };
    const pendingDirections: Record<string, string> = { ...((acc as any).pendingDirections ?? {}) };
    let fastScanUntil = acc.fastScanUntil ?? 0;
    const now = Date.now();

    // 1. Resolve open paper trades against the latest live candles
    const openTrades = await ctx.runQuery(api.paperTrading.getTrades);
    const open = openTrades.filter((t: any) => t.status === "open");

    // ACTION COMPUTE: prefetch all open-trade klines in ONE parallel batch.
    // The resolver below stays sequential — only the network wait overlaps.
    const resolveK = new Map<string, Kline[]>();
    await Promise.all(open.map(async (t: any) => {
      try { resolveK.set(t.coin, await fetchMexcKlines(t.coin, "15m", 30)); } catch { /* handled in loop */ }
    }));
    for (const trade of open) {
      try {
        const k15 = resolveK.get(trade.coin);
        if (!k15) throw new Error("kline fetch failed");
        const relevant = k15.filter((k) => k.closeTime > trade.entryTime);
        const riskDist = Math.abs(trade.entryPrice - trade.slPrice);
        let closed = false;
        let mfeR = 0, maeR = 0;
        // Fixed 2R take-profit (no ratchet)
        const tpR = VWAP_TP_R;
        for (const bar of relevant) {
          if (riskDist > 0) {
            const fav = trade.type === "LONG"
              ? (bar.high - trade.entryPrice) / riskDist
              : (trade.entryPrice - bar.low) / riskDist;
            const adv = trade.type === "LONG"
              ? (trade.entryPrice - bar.low) / riskDist
              : (bar.high - trade.entryPrice) / riskDist;
            if (fav > mfeR) mfeR = fav;
            if (adv > maeR) maeR = adv;
          }
          if (trade.type === "LONG") {
            if (bar.low <= trade.slPrice) {
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            const tpPrice = trade.entryPrice + riskDist * tpR;
            if (bar.high >= tpPrice) {
              await closePaperTrade(ctx, trade, tpPrice, bar.closeTime, "Take Profit", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
          } else {
            if (bar.high >= trade.slPrice) {
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            const tpPrice = trade.entryPrice - riskDist * tpR;
            if (bar.low <= tpPrice) {
              await closePaperTrade(ctx, trade, tpPrice, bar.closeTime, "Take Profit", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
          }
        }
        if (closed) {
          results.push({ pair: trade.coin, action: "closed", detail: trade.reason ?? "" });
        }
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
      }
    }

    // 2. Refresh balance after closes
    const accAfter = await ctx.runQuery(api.paperTrading.getAccount);
    balance = accAfter?.balance ?? balance;

    // 3. Look for new signals on each pair — VWAP Pullback v2
    const openCoins = new Set(open.map((t: any) => t.coin));
    // Only need 15m data now (1H EMA 200 is derived from 15m internally)
    const klineCache = new Map<string, Kline[]>();
    await Promise.all(pairs.map(async (pair: string) => {
      try {
        klineCache.set(pair, await fetchMexcKlines(pair, "15m", 900)); // ~9 days for EMA200 warmup
      } catch { /* handled in loop */ }
    }));
    for (const pair of pairs) {
      try {
        const k15raw = klineCache.get(pair);
        if (!k15raw) throw new Error("kline fetch failed");
        // Only act on CLOSED candles
        const k15 = k15raw.filter((k) => k.closeTime <= now);
        if (k15.length < 820) {
          results.push({ pair, action: "skip", detail: "insufficient data (need 820+ bars)" });
          continue;
        }

        const lastSeen = lastSignalTimes[pair] ?? 0;
        const sig = detectVwapSignal(k15, lastSeen);
        if (!sig) {
          results.push({ pair, action: "no-signal" });
          continue;
        }

        if (openCoins.has(pair)) {
          results.push({ pair, action: "skip", detail: "position open" });
          continue;
        }

        // Staleness guard: signal older than 4h is dead
        if (now - sig.signalTime > PENDING_TTL_MS) {
          lastSignalTimes[pair] = sig.signalTime;
          results.push({ pair, action: "expired", detail: `signal ${Math.round((now - sig.signalTime) / 3_600_000)}h old` });
          continue;
        }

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
        // Recalculate SL/TP from new entry
        const stopDist = Math.abs(sig.entryPrice - sig.slPrice);
        const slPrice = sig.type === "LONG"
          ? entryPrice - stopDist
          : entryPrice + stopDist;
        const riskDist = Math.abs(entryPrice - slPrice);
        if (riskDist <= 0 || riskDist / entryPrice > 0.03) {
          results.push({ pair, action: "skip", detail: "invalid risk distance" });
          continue;
        }
        const actualStopPct = riskDist / entryPrice;
        const sizeCoin = calculatePositionSize(
          balance,
          entryPrice,
          pair,
          VWAP_LEVERAGE,
          VWAP_RISK_PCT,
          actualStopPct,
        );
        const tpPrice = sig.type === "LONG"
          ? entryPrice + riskDist * VWAP_TP_R
          : entryPrice - riskDist * VWAP_TP_R;

        const enrich = await buildTradeEnrichment(pair, k15, sig.signalTime);

        const inserted = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: sig.type,
          entryPrice,
          slPrice,
          tpPrice,
          sizeCoin,
          leverage: VWAP_LEVERAGE,
                    entryTime: Date.now(), signalTime: sig.signalTime,
          variant: "vwap-v2",
          ...enrich,
          fibLevel: computeNearestFibLevel(entryPrice, k15) ?? undefined,
        });
        if (!inserted) {
          results.push({ pair, action: "skip", detail: "duplicate open trade blocked" });
          continue;
        }
        lastSignalTimes[pair] = sig.signalTime;
        openCoins.add(pair);
        results.push({ pair, action: "paper-trade", detail: `${sig.type} @ ${entryPrice} (vwap-v2)` });
      } catch (e: any) {
        results.push({ pair, action: "error", detail: e.message });
      }
    }

    await ctx.runMutation(api.paperTrading.recordScan, {
      lastSignalTimes,
      pendingSignals: {},
      pendingDirections: {},
      fastScanUntil: 0,
      result: results.map((r) => `${r.pair}:${r.action}${r.detail ? `(${r.detail})` : ""}`).join(" | "),
    });
    await ctx.runMutation(api.paperTrading.releaseScanLock, {});

    return { status: "ok", results };
  },
});

/**
 * Manual close: market-out ALL open trades at the latest live price.
 */
export const manualCloseAll = action({
  args: {},
  handler: async (ctx) => {
    const openTrades = await ctx.runQuery(api.paperTrading.getTrades);
    const open = openTrades.filter((t: any) => t.status === "open");
    const results: { pair: string; action: string; detail: string }[] = [];
    for (const trade of open) {
      try {
        const k15 = await fetchMexcKlines(trade.coin, "15m", 30);
        const last = k15[k15.length - 1];
        if (!last) throw new Error("no live price data");
        const held = k15.filter((k) => k.closeTime > trade.entryTime);
        const exc = excursionR(trade.type as "LONG" | "SHORT", trade.entryPrice, trade.slPrice, held);
        await closePaperTrade(ctx, trade, last.close, Date.now(), "Manual Close", exc.mfeR, exc.maeR);
        results.push({ pair: trade.coin, action: "closed", detail: `@ ${last.close}` });
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "error", detail: e.message });
      }
    }
    return { closed: results.filter((r) => r.action === "closed").length, results };
  },
});

// ── FIBONACCI BOOK: Fibonacci retracement pullback engine (fib-v1) ──

// Internal: runFibScanInternal runs the Fibonacci strategy
const runFibScanInternal = async (ctx: any) => {
  return runFibScan(ctx);
};

async function runFibScan(ctx: any) {
  const acc = await ctx.runMutation(api.paperTrading.ensureFibonacciAccount);
    if (!acc?.enabled) return { status: "disabled" };
  // RACE FIX: skip if another scan ran within 90s — prevents duplicate entries
  if ((acc.lastScanTime ?? 0) > Date.now() - 90_000) return { status: "skip", detail: "cooldown" };

    const pairs = (acc.pairs ?? Object.keys(PAIR_CONFIGS)).filter((p: string) => p in PAIR_CONFIGS);
    const results: Array<{ pair: string; action: string; detail?: string }> = [];
    const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };

    // 1. Resolve open Fibonacci trades: ratchet TP, adverse first
    const allFib = await ctx.runQuery(api.paperTrading.getFibonacciTrades);
    const open = allFib.filter((t: any) => t.status === "open");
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
 * Server-side MEXC kline proxy for the dashboard/backtest.
 */
export const getKlinesForPair = action({
  args: { coin: v.string(), interval: v.string(), bars: v.number() },
  handler: async (ctx, args): Promise<Kline[]> => {
    if (args.interval === "3m") {
      const raw = await fetchMexcKlines(args.coin, "1m", args.bars * 3 + 3);
      return aggregate1mTo3m(raw).slice(-args.bars);
    }
    return await fetchMexcKlines(args.coin, args.interval, args.bars);
  },
});

/**
 * Live view of open trades: unrealized PnL for the main book.
 */
export const getOpenPnl = action({
  args: {},
  handler: async (ctx): Promise<{ positions: Array<{
    id: string; coin: string; type: string;
    entryPrice: number; currentPrice: number;
    pnlUsd: number; pnlPct: number; winning: boolean;
    progressPct: number; distToSlPct: number; distToTpPct: number;
  }>; totalUnrealized: number; asOf: number }> => {
    const all = (await ctx.runQuery(api.paperTrading.getTrades)) as any[];
    const open = all.filter((t) => t.status === "open");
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
    const all = (await ctx.runQuery(api.paperTrading.getLayer2Trades)) as any[];
    const open = all.filter((t) => t.status === "open");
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
    const all = (await ctx.runQuery(api.paperTrading.getFibonacciTrades)) as any[];
    const open = all.filter((t) => t.status === "open");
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

// ── VOLUME SPIKE BOOK — volume spike + direction strategy ──────────────

const VS_RISK_PCT = 0.025;
const VS_TP_R = 1.5;              // fixed take-profit multiple
const VS_STOP_BUFFER = 0.001;     // 0.1% beyond the bar high/low
const VS_COOLDOWN_MS = 12 * 900_000; // 3h cooldown per pair
const VS_STALE_MS = 2 * 900_000;      // 30 min max signal age

function detectVolumeSpike(k15: Kline[]): {
  type: "LONG" | "SHORT"; entryPrice: number; slPrice: number;
  tpPrice: number; signalTime: number; stopDist: number;
} | null {
  if (k15.length < 30) return null;
  const now = Date.now();
  const closed = k15.filter((k) => k.isClosed !== false && k.closeTime <= now);
  if (closed.length < 25) return null;

  const vols = closed.map((k) => k.volume);
  const i = closed.length - 1;
  if (i < 20) return null;
  let volSum = 0;
  for (let j = i - 20; j < i; j++) volSum += vols[j];
  const volSma = volSum / 20;
  if (volSma <= 0) return null;

  const bar = closed[i];
  const volRatio = bar.volume / volSma;
  if (volRatio < 2) return null; // need ≥ 2× volume

  const range = bar.high - bar.low;
  if (range <= 0) return null;
  const body = Math.abs(bar.close - bar.open);
  if (body / range > 0.7) return null; // filter marubozu (already moved too much)
  if (body / range < 0.3) return null; // FIXED: filter indecisive bars (tiny body = ambiguous direction)

  const midpoint = (bar.high + bar.low) / 2;

  if (bar.close > bar.open && bar.close > midpoint) {
    const wick = bar.low;
    const slPrice = wick * (1 - VS_STOP_BUFFER);
    const entryPrice = bar.close;
    const stopDist = entryPrice - slPrice;
    const rp = stopDist / entryPrice;
    if (rp > 0.001 && rp < 0.03) {
      return {
        type: "LONG", entryPrice, slPrice,
        tpPrice: entryPrice + VS_TP_R * stopDist,
        signalTime: bar.closeTime, stopDist,
      };
    }
  }

  if (bar.close < bar.open && bar.close < midpoint) {
    const wick = bar.high;
    const slPrice = wick * (1 + VS_STOP_BUFFER);
    const entryPrice = bar.close;
    const stopDist = slPrice - entryPrice;
    const rp = stopDist / entryPrice;
    if (rp > 0.001 && rp < 0.03) {
      return {
        type: "SHORT", entryPrice, slPrice,
        tpPrice: entryPrice - VS_TP_R * stopDist,
        signalTime: bar.closeTime, stopDist,
      };
    }
  }
  return null;
}

export const getVolumeSpikeAccount = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "volume-spike"))
      .first();
  },
});

export const getVolumeSpikeTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all
      .filter((t) => t.book === "volume-spike")
      .sort((a, b) => b.entryTime - a.entryTime);
  },
});

export const ensureVolumeSpikeAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "volume-spike"))
      .first();
    if (existing) return existing;
    const id = await ctx.db.insert("paperAccount", {
      name: "volume-spike",
      balance: START_BALANCE,
      startBalance: START_BALANCE,
      enabled: true,
      pairs: Object.keys(PAIR_CONFIGS),
      strategyVersion: "vol-spike-v1",
      lastSignalTimes: {},
      totalScans: 0,
    });
    return await ctx.db.get(id);
  },
});

/** Update the pairs list for volume-spike book */
export const updateVolumeSpikePairs = mutation({
  args: { pairs: v.array(v.string()) },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "volume-spike"))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, { pairs: args.pairs });
      return { updated: true, pairs: args.pairs };
    }
    return { updated: false };
  },
});

export const setVolumeSpikeEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "volume-spike"))
      .first();
    if (acc) await ctx.db.patch(acc._id, { enabled: args.enabled });
  },
});

export const updateVolumeSpikeSignals = mutation({
  args: {
    lastSignalTimes: v.record(v.string(), v.number()),
    lastScanTime: v.number(),
    lastScanResult: v.string(),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "volume-spike"))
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

export const refillVolumeSpikeBalance = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "volume-spike"))
      .first();
    if (!acc) throw new Error("Volume-spike account not found");
    await ctx.db.patch(acc._id, {
      balance: START_BALANCE,
      startBalance: START_BALANCE,
      lastSignalTimes: {},
      lastScanResult: `Refilled to $${START_BALANCE} — trade history preserved`,
    });
    return { balance: START_BALANCE };
  },
});

/**
 * Live PnL for volume-spike book open positions.
 */
export const getVolumeSpikeOpenPnl = action({
  args: {},
  handler: async (ctx): Promise<{ positions: Array<{
    id: string; coin: string; type: string;
    entryPrice: number; currentPrice: number;
    pnlUsd: number; pnlPct: number; winning: boolean;
    progressPct: number; distToSlPct: number; distToTpPct: number;
  }>; totalUnrealized: number; asOf: number }> => {
    const all = (await ctx.runQuery(api.paperTrading.getVolumeSpikeTrades)) as any[];
    const open = all.filter((t) => t.status === "open");
    if (open.length === 0) return { positions: [], totalUnrealized: 0, asOf: Date.now() };

    const positions = await Promise.all(
      open.map(async (t: any): Promise<{
        id: string; coin: string; type: string;
        entryPrice: number; currentPrice: number;
        pnlUsd: number; pnlPct: number; winning: boolean;
        progressPct: number; distToSlPct: number; distToTpPct: number;
      }> => {
        try {
          const res = await fetch(`${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${t.coin}_USDT`);
          const json = (await res.json()) as any;
          const price = Number(json?.data?.lastPrice ?? 0);
          if (!(price > 0)) throw new Error("no ticker");
          const side = t.type === "LONG" ? 1 : -1;
          const notional = t.entryPrice * t.sizeCoin;
          const grossUsd = (price - t.entryPrice) * t.sizeCoin * side;
          const estFees = notional * ((MEXC_TAKER_FEE_PCT * 2) / 100);
          const pnlUsd = grossUsd - estFees;
          const marginUsd = notional / t.leverage;
          return {
            id: t._id as string, coin: t.coin as string, type: t.type as string,
            entryPrice: t.entryPrice as number, currentPrice: price,
            pnlUsd, pnlPct: (pnlUsd / marginUsd) * 100, winning: pnlUsd > 0,
            progressPct: Math.max(0, Math.min(100,
              t.type === "LONG" ? ((price - t.entryPrice) / (t.tpPrice - t.entryPrice)) * 100
                : ((t.entryPrice - price) / (t.entryPrice - t.tpPrice)) * 100)),
            distToSlPct: Math.abs((price - t.slPrice) / price) * 100,
            distToTpPct: Math.abs((t.tpPrice - price) / price) * 100,
          };
        } catch {
          return {
            id: t._id as string, coin: t.coin as string, type: t.type as string,
            entryPrice: t.entryPrice as number, currentPrice: 0,
            pnlUsd: 0, pnlPct: 0, winning: false,
            progressPct: 0, distToSlPct: 0, distToTpPct: 0,
          };
        }
      }),
    );
    const totalUnrealized: number = positions.reduce((s: number, p) => s + p.pnlUsd, 0);
    return { positions, totalUnrealized, asOf: Date.now() };
  },
});

async function runVolumeSpikeScan(ctx: any) {
  const acc = await ctx.runMutation(api.paperTrading.ensureVolumeSpikeAccount);
    if (!acc?.enabled) return { status: "disabled" };
  // RACE FIX: same cooldown as fibonacci
  if ((acc.lastScanTime ?? 0) > Date.now() - 90_000) return { status: "skip", detail: "cooldown" };

    const pairs = (acc.pairs ?? Object.keys(PAIR_CONFIGS)).filter(
      (p: string) => p in PAIR_CONFIGS,
    );
    const results: Array<{ pair: string; action: string; detail?: string }> = [];
    const lastSignalTimes: Record<string, number> = {
      ...(acc.lastSignalTimes ?? {}),
    };

    // 1. Resolve open volume-spike trades: fixed SL / fixed TP, adverse first
    const allTrades = await ctx.runQuery(api.paperTrading.getVolumeSpikeTrades);
    const open = allTrades.filter((t: any) => t.status === "open");
    const resolveK = new Map<string, Kline[]>();
    await Promise.all(open.map(async (t: any) => {
      try { resolveK.set(t.coin, await fetchMexcKlines(t.coin, "15m", 30)); } catch { /* handled in loop */ }
    }));
    for (const trade of open) {
      try {
        const k15 = resolveK.get(trade.coin);
        if (!k15) throw new Error("kline fetch failed");
        const relevant = k15.filter((k) => k.closeTime > trade.entryTime);
        const riskDist = Math.abs(trade.entryPrice - trade.slPrice);
        let mfeR = 0, maeR = 0;
        for (const bar of relevant) {
          if (riskDist > 0) {
            const fav = trade.type === "LONG" ? (bar.high - trade.entryPrice) / riskDist : (trade.entryPrice - bar.low) / riskDist;
            const adv = trade.type === "LONG" ? (trade.entryPrice - bar.low) / riskDist : (bar.high - trade.entryPrice) / riskDist;
            if (fav > mfeR) mfeR = fav;
            if (adv > maeR) maeR = adv;
          }
          if (trade.type === "LONG") {
            if (bar.low <= trade.slPrice) {
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", mfeR, maeR);
              break;
            }
            if (bar.high >= trade.tpPrice) {
              await closePaperTrade(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit", mfeR, maeR);
              break;
            }
          } else {
            if (bar.high >= trade.slPrice) {
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", mfeR, maeR);
              break;
            }
            if (bar.low <= trade.tpPrice) {
              await closePaperTrade(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit", mfeR, maeR);
              break;
            }
          }
        }
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
      }
    }

    // 2. One position at a time (guard prevents multi-entry)
    const openAfter = (
      await ctx.runQuery(api.paperTrading.getVolumeSpikeTrades)
    ).filter((t: any) => t.status === "open");

    // 3. Fresh balance
    const accAfter = await ctx.runQuery(api.paperTrading.getVolumeSpikeAccount);
    const balance = accAfter?.balance ?? acc.balance;

    // 4. Scan for fresh volume spike signals
    // ACTION COMPUTE: parallel prefetch of all pairs (see paperScan).
    const klineCache = new Map<string, Kline[]>();
    await Promise.all(pairs.map(async (pair: string) => {
      try { klineCache.set(pair, await fetchMexcKlines(pair, "15m", 100)); } catch { /* handled in loop */ }
    }));
    for (const pair of pairs) {
      try {
        const k15 = klineCache.get(pair);
        if (!k15) throw new Error("kline fetch failed");
        if (k15.length < 30) {
          results.push({ pair, action: "skip", detail: "insufficient data" });
          continue;
        }

        const sig = detectVolumeSpike(k15);
        if (!sig) {
          results.push({ pair, action: "no-signal" });
          continue;
        }

        const last = lastSignalTimes[pair];
        if (last && sig.signalTime - last < VS_COOLDOWN_MS) {
          results.push({ pair, action: "cooldown" });
          continue;
        }
        if (Date.now() - sig.signalTime > VS_STALE_MS) {
          results.push({ pair, action: "stale" });
          continue;
        }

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
        // Recalculate SL/TP from new entry (keep same stop distance from structure)
        const stopDist = Math.abs(sig.entryPrice - sig.slPrice);
        const slPrice = sig.type === "LONG"
          ? entryPrice - stopDist
          : entryPrice + stopDist;
        const tpPrice = sig.type === "LONG"
          ? entryPrice + VS_TP_R * stopDist
          : entryPrice - VS_TP_R * stopDist;

        const riskDist = Math.abs(entryPrice - slPrice);
        if (riskDist <= 0) continue;
        let sizeCoin = (balance * VS_RISK_PCT) / riskDist;
        const maxNotional = balance * MAX_MARGIN_FRACTION * SCAN_LEVERAGE;
        if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

        const enrich = await buildTradeEnrichment(pair, k15, sig.signalTime);

        const ok = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: sig.type,
          entryPrice,
          slPrice,
          tpPrice,
          sizeCoin,
          leverage: SCAN_LEVERAGE,
          entryTime: Date.now(),
          signalTime: sig.signalTime,
          variant: "vol-spike-v1",
          book: "volume-spike",
          ...enrich,
          fibLevel: computeNearestFibLevel(entryPrice, k15) ?? undefined,
          volRatioAtEntry: (() => {
            // Compute volRatio from klines at signal time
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
          results.push({
            pair, action: "entered",
            detail: `${sig.type} @ ${entryPrice.toPrecision(6)} tp ${sig.tpPrice.toPrecision(6)}`,
          });
        }
      } catch (e: any) {
        results.push({ pair, action: "error", detail: e.message });
      }
    }

    const entered = results.filter((r) => r.action === "entered").length;
    await ctx.runMutation(api.paperTrading.updateVolumeSpikeSignals, {
      lastSignalTimes,
      lastScanTime: Date.now(),
      lastScanResult: `${entered} entered · ${results.filter((r) => r.action === "no-signal").length} no-signal`,
    });
  return { status: "ok", results };
}

export const volumeSpikeScan = action({
  args: {},
  handler: async (ctx) => runVolumeSpikeScan(ctx),
});


/**
 * BUDGET: one cron tick runs BOTH 5-min data books (fibonacci +
 * volume spike) inside a single action invocation — halves per-tick
 * overhead without touching either detector.
 */
export const dataBooksFastTick = action({
  args: {},
  handler: async (ctx) => {
    const fib = await runFibScanInternal(ctx);
    const volumeSpike = await runVolumeSpikeScan(ctx);
    return { fib, volumeSpike };
  },
});

/**
 * Acquire the scan lock. Returns false if another scan is still running.
 */
export const acquireScanLock = mutation({
  args: { ttlMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!acc) return false;
    const now = Date.now();
    if ((acc.scanLockUntil ?? 0) > now) return false;
    await ctx.db.patch(acc._id, { scanLockUntil: now + (args.ttlMs ?? 10 * 60_000) });
    return true;
  },
});

export const releaseScanLock = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (acc?.scanLockUntil) await ctx.db.patch(acc._id, { scanLockUntil: 0 });
  },
});

/** Persist trailing-lock state between scans. */
export const updateTradeTrail = mutation({
  args: {
    id: v.id("paperTrades"),
    trailPeakR: v.number(),
    trailLockPrice: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      trailPeakR: args.trailPeakR,
      trailLockPrice: args.trailLockPrice,
    });
  },
});

/** Permanently delete closed trades that were race-bug cleanup artifacts ($0 dups). */
export const purgeDuplicateTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const closed = await ctx.db
      .query("paperTrades")
      .filter((q) => q.eq(q.field("status"), "closed"))
      .collect();
    let deleted = 0;
    for (const t of closed) {
      if ((t.reason ?? "").includes("duplicate removed")) {
        await ctx.db.delete(t._id);
        deleted++;
      }
    }
    return deleted;
  },
});

export const resetSignalLock = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!acc) throw new Error("Paper account not initialized");
    await ctx.db.patch(acc._id, {
      lastSignalTimes: {},
      pendingSignals: {},
    });
    return true;
  },
});

export const dedupeOpenTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const open = await ctx.db
      .query("paperTrades")
      .filter((q) => q.eq(q.field("status"), "open"))
      .collect();
    const seen = new Set<string>();
    let closed = 0;
    for (const t of open) {
      if (seen.has(t.coin)) {
        await ctx.db.patch(t._id, {
          status: "closed",
          exitPrice: t.entryPrice,
          exitTime: Date.now(),
          reason: "duplicate removed (scan race fix)",
          pnlUsd: 0,
          pnlPercent: 0,
        });
        closed++;
      } else {
        seen.add(t.coin);
      }
    }
    return closed;
  },
});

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
    const dup = await ctx.db
      .query("paperTrades")
      .filter((q) => q.eq(q.field("coin"), args.coin))
      .filter((q) => q.eq(q.field("status"), "open"))
      .filter((q) => q.eq(q.field("book"), book))
      .first();
    if (dup) return false;
    await ctx.db.insert("paperTrades", {
      ...args,
      book,
      status: "open",
      trailPeakR: 0,
      trailLockPrice: 0,
      confirmedAt: Date.now(),
      dayOfWeek: args.dayOfWeek ?? new Date(args.entryTime).getUTCDay(),
    });
    return true;
  },
});

export const deleteTrade = mutation({
  args: { id: v.id("paperTrades") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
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
  },
});

export const recordScan = mutation({
  args: {
    lastSignalTimes: v.record(v.string(), v.number()),
    pendingSignals: v.record(v.string(), v.number()),
    pendingDirections: v.record(v.string(), v.string()),
    fastScanUntil: v.number(),
    result: v.string(),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!acc) return;
    let enabledSince = acc.enabledSince;
    let firstEnabledAt = acc.firstEnabledAt;
    if (acc.enabled && !enabledSince) {
      enabledSince = Date.now();
      if (!firstEnabledAt) firstEnabledAt = enabledSince;
    }
    const dayKey = new Date().toISOString().slice(0, 10);
    await ctx.db.patch(acc._id, {
      lastSignalTimes: args.lastSignalTimes,
      pendingSignals: args.pendingSignals,
      pendingDirections: args.pendingDirections,
      fastScanUntil: args.fastScanUntil,
      lastScanTime: Date.now(),
      lastScanResult: args.result,
      totalScans: (acc.totalScans ?? 0) + 1,
      lastScanBarClose: Math.floor(Date.now() / 900_000) * 900_000,
      scansToday: acc.scansDate === dayKey ? (acc.scansToday ?? 0) + 1 : 1,
      scansDate: dayKey,
      enabledSince,
      firstEnabledAt,
    });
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

/** One-time backfill: compute session/hour/dayOfWeek for volume-spike trades missing them. */
export const backfillVolumeSpikeSession = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const targets = all.filter((t: any) =>
      t.book === "volume-spike" && (t.session == null || t.session === undefined)
    );
    let patched = 0;
    for (const trade of targets) {
      const entryTime = trade.entryTime;
      if (!entryTime) continue;
      const h = new Date(entryTime).getUTCHours();
      let session: string;
      if (h < 7) session = "asia";
      else if (h < 13) session = "london";
      else if (h < 17) session = "ldn-ny";
      else if (h < 22) session = "ny";
      else session = "late";
      const dayOfWeek = new Date(entryTime).getUTCDay();
      await ctx.db.patch(trade._id, { session, dayOfWeek });
      patched++;
    }
    return { patched, total: targets.length };
  },
});
