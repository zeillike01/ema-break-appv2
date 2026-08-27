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
import {
  scanReversalSignals,
  checkEma3mFilter,
  isCurrentFilterAllowed,
} from "../lib/strategy";
import {
  PAIR_CONFIGS,
  getPairConfig,
  calculatePositionSize,
} from "../lib/pair-config";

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
const PENDING_TTL_MS = 30 * 60_000; // 30 min — stale signals lose their edge; setup is dead after 30 min
// Reversal variant: 20R hard cap (ratchet TP)
const MAX_TARGET_R = 20;
const LOCK_START_R = 3;
const LOCK_STEP_R = 1.5;

// ── SHADOW BOOK — sweep + reclaim A/B test ──
const SHADOW_TP_R = 4;              // fixed take-profit multiple
const SHADOW_STOP_BUFFER = 0.0005;  // 0.05% beyond the sweep wick
const SHADOW_COOLDOWN_MS = 12 * 900_000; // one sweep signal per pair per 3h
const SHADOW_STALE_MS = 2 * 900_000;     // signal must be ≤30 min old
const SHADOW_RISK_PCT = 0.025;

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
  AVAX: 10,       // large-cap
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
async function buildTradeEnrichment(
  coin: string,
  k15: Kline[],
  signalTime: number,
): Promise<{ session?: string; regime?: string; volPct?: number; spreadPct?: number }> {
  const session = sessionOf(signalTime);
  const volPct = atrPct(k15);
  let regime: string | undefined;
  let spreadPct: number | undefined;
  await Promise.all([
    fetchMexcKlines(coin, "4h", 80)
      .then((k4h) => { regime = classifyRegime4h(k4h); })
      .catch(() => {}),
    fetchSpreadPct(coin).then((s) => { spreadPct = s; }),
  ]);
  return { session, regime, volPct, spreadPct };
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
    // Other books' trades (shadow/retest/meanrev/volume-spike) live in the same
    // table but are managed by their own engines — never leak them into the
    // main book's dashboard, exit resolution, or scan logic.
    return all.filter((t) => t.book === "main" || t.book === undefined).sort((a, b) => b.entryTime - a.entryTime);
  },
});

/** Mining export: ALL trades across all books, unfiltered. */
export const getAllTradesRaw = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("paperTrades").collect();
  },
});

export const getShadowTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all.filter((t) => t.book === "shadow").sort((a, b) => b.entryTime - a.entryTime);
  },
});

export const getShadowAccount = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
  },
});

export const ensureShadowAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (existing) return existing;
    const id = await ctx.db.insert("paperAccount", {
      name: "shadow",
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

export const setShadowEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (acc) await ctx.db.patch(acc._id, { enabled: args.enabled });
  },
});

export const updateShadowSignals = mutation({
  args: {
    lastSignalTimes: v.record(v.string(), v.number()),
    lastScanTime: v.number(),
    lastScanResult: v.string(),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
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
      strategyVersion: "reversal-v1",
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
 * Refill the shadow book balance to $150, preserving trade history.
 */
export const refillShadowBalance = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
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
        const maxTargetR = MAX_TARGET_R;
        const lockStartR = LOCK_START_R;
        let peakR = trade.trailPeakR ?? 0;
        let lockPrice = trade.trailLockPrice ?? 0;
        let closed = false;
        // Breakeven stop: once price goes 1R favorable, move SL to entry.
        // Prevents winners from turning into losers.
        let breakevenHit = false;
        // Excursion tracking (recorded at close — retrace profile for tuning)
        let mfeR = 0, maeR = 0;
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
            // Breakeven trigger: once peakR >= 1R, activate BE stop
            if (fav >= 1.0) breakevenHit = true;
          }
          // Compute effective SL: if breakeven is active, use entry price
          const effectiveSl = breakevenHit ? trade.entryPrice : trade.slPrice;
          if (trade.type === "LONG") {
            const maxPrice = trade.entryPrice + riskDist * maxTargetR;
            if (bar.low <= effectiveSl) {
              await closePaperTrade(ctx, trade, effectiveSl, bar.closeTime, breakevenHit ? "Breakeven" : "Stop Loss", Math.max(0, mfeR), Math.max(0, maeR));
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            if (lockPrice > 0 && bar.low <= lockPrice) {
              await closePaperTrade(ctx, trade, lockPrice, bar.closeTime, "Trail Lock", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            if (bar.high >= maxPrice) {
              await closePaperTrade(ctx, trade, maxPrice, bar.closeTime, "Max Target 8R", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            const barPeakR = (bar.high - trade.entryPrice) / riskDist;
            if (barPeakR > peakR) peakR = barPeakR;
            if (peakR >= lockStartR) {
              const lockR = lockStartR + Math.floor((peakR - lockStartR) / LOCK_STEP_R) * LOCK_STEP_R;
              const newLock = trade.entryPrice + riskDist * lockR;
              if (newLock > lockPrice) lockPrice = newLock;
            }
          } else {
            const maxPrice = trade.entryPrice - riskDist * maxTargetR;
            if (bar.high >= effectiveSl) {
              await closePaperTrade(ctx, trade, effectiveSl, bar.closeTime, breakevenHit ? "Breakeven" : "Stop Loss", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            if (lockPrice > 0 && bar.high >= lockPrice) {
              await closePaperTrade(ctx, trade, lockPrice, bar.closeTime, "Trail Lock", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            if (bar.low <= maxPrice) {
              await closePaperTrade(ctx, trade, maxPrice, bar.closeTime, "Max Target 8R", Math.max(0, mfeR), Math.max(0, maeR));
              closed = true; break;
            }
            const barPeakR = (trade.entryPrice - bar.low) / riskDist;
            if (barPeakR > peakR) peakR = barPeakR;
            if (peakR >= lockStartR) {
              const lockR = lockStartR + Math.floor((peakR - lockStartR) / LOCK_STEP_R) * LOCK_STEP_R;
              const newLock = trade.entryPrice - riskDist * lockR;
              if (lockPrice === 0 || newLock < lockPrice) lockPrice = newLock;
            }
          }
        }
        if (closed) {
          results.push({ pair: trade.coin, action: "closed", detail: trade.reason ?? "" });
        } else if (peakR !== (trade.trailPeakR ?? 0) || lockPrice !== (trade.trailLockPrice ?? 0)) {
          await ctx.runMutation(api.paperTrading.updateTradeTrail, {
            id: trade._id,
            trailPeakR: peakR,
            trailLockPrice: lockPrice,
          });
          results.push({ pair: trade.coin, action: "trail-update", detail: `peak ${peakR.toFixed(1)}R lock ${lockPrice > 0 ? lockPrice.toPrecision(6) : "none"}` });
        }
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
      }
    }

    // 2. Refresh balance after closes
    const accAfter = await ctx.runQuery(api.paperTrading.getAccount);
    balance = accAfter?.balance ?? balance;

    // 3. Look for new signals on each pair
    const openCoins = new Set(open.map((t: any) => t.coin));
    // ACTION COMPUTE: prefetch every pair's 15m + 4h klines in one parallel
    // batch (16 concurrent fetches ≈ 1–2s) instead of sequential per-pair
    // fetches. Cuts scan wall-time (and billed GB-hours) ~5–8x. Processing
    // order and all entry logic below are unchanged.
    const klineCache = new Map<string, { k15raw: Kline[]; k4hraw: Kline[] }>();
    await Promise.all(pairs.map(async (pair: string) => {
      try {
        const [k15raw, k4hraw] = await Promise.all([
          fetchMexcKlines(pair, "15m", 400),
          fetchMexcKlines(pair, "4h", 200),
        ]);
        klineCache.set(pair, { k15raw, k4hraw });
      } catch { /* handled in loop */ }
    }));
    for (const pair of pairs) {
      try {
        const cfg = getPairConfig(pair);
        const cached = klineCache.get(pair);
        if (!cached) throw new Error("kline fetch failed");
        const { k15raw, k4hraw } = cached;
        // AUDIT FIX: only act on CLOSED candles. The raw feed includes the
        // forming bar; trading on it meant entering up to 15 min BEFORE the
        // signal bar closed (audit caught a −14m "delay" on NEAR). Every
        // other book's detector already filters to closed bars — main now does too.
        const k15 = k15raw.filter((k) => k.closeTime <= now);
        const k4h = k4hraw.filter((k) => k.closeTime <= now);
        if (k15.length < 60 || k4h.length < 30) {
          results.push({ pair, action: "skip", detail: "insufficient data" });
          continue;
        }

        const signals = scanReversalSignals(k15, k4h, cfg.pivotLookback, "macd", cfg.ema15m, 12);
        const latest = signals[signals.length - 1];

        const pendingTime = pendingSignals[pair];
        const seenUpTo = lastSignalTimes[pair] ?? 0;
        let activeTime: number | null = null;
        let activeType: "LONG" | "SHORT" | null = null;

        if (pendingTime && (!latest || latest.time !== pendingTime)) {
          delete pendingSignals[pair];
          delete pendingDirections[pair];
          lastSignalTimes[pair] = pendingTime;
          results.push({ pair, action: "expire-pending" });
        }

        if (latest) {
          if (latest.time === (pendingSignals[pair] ?? -1)) {
            activeTime = latest.time;
            activeType = latest.type;
          } else if (latest.time > seenUpTo) {
            activeTime = latest.time;
            activeType = latest.type;
          } else {
            results.push({ pair, action: "no-signal", detail: "already seen" });
            continue;
          }
        } else {
          results.push({ pair, action: "no-signal" });
          continue;
        }

        if (openCoins.has(pair)) {
          results.push({ pair, action: "skip", detail: "position open" });
          continue;
        }

        // 1. Staleness guard: signal older than the pending TTL is dead.
        if (now - activeTime! > PENDING_TTL_MS) {
          lastSignalTimes[pair] = activeTime!;
          delete pendingSignals[pair];
          delete pendingDirections[pair];
          results.push({ pair, action: "expired", detail: `signal ${Math.round((now - activeTime!) / 3_600_000)}h old (> ${PENDING_TTL_MS / 3_600_000}h)` });
          continue;
        }

        // 2. Re-check 4H filter with CURRENT data.
        if (!isCurrentFilterAllowed(k4h, latest.type!, "macd")) {
          lastSignalTimes[pair] = activeTime!;
          delete pendingSignals[pair];
          delete pendingDirections[pair];
          results.push({ pair, action: "filter-blocked", detail: `${latest.type} blocked by current 4H filter (MACD red)` });
          continue;
        }

        // 2b. Structure-break guard: if price has moved through the structure level, the setup is dead.
        const currentPrice = k15[k15.length - 1]?.close ?? 0;
        if (latest.structurePrice && currentPrice > 0) {
          const structBroken = (latest.type === "LONG" && currentPrice < latest.structurePrice) ||
                               (latest.type === "SHORT" && currentPrice > latest.structurePrice);
          if (structBroken) {
            lastSignalTimes[pair] = activeTime!;
            delete pendingSignals[pair];
            delete pendingDirections[pair];
            results.push({ pair, action: "struct-broken", detail: `${latest.type} structure ${latest.structurePrice.toFixed(6)} breached by price ${currentPrice.toFixed(6)}` });
            continue;
          }
        }

        // 3. 3m EMA 31 confirmation gate.
        if (cfg.confirmTf && cfg.confirmTf !== "") {
          try {
            const k1m = await fetchMexcKlines(pair, "1m", 500);
            const k3m = aggregate1mTo3m(k1m);
            if (k3m.length >= 40) {
              const confirmCheck = checkEma3mFilter(k3m, latest.type as "LONG" | "SHORT", cfg.confirmEma);
              if (!confirmCheck.confirmed) {
                pendingSignals[pair] = latest.time;
                pendingDirections[pair] = latest.type;
                fastScanUntil = now + 60_000;
                results.push({ pair, action: "pending-confirm", detail: confirmCheck.label });
                continue;
              }
            }
          } catch (e: any) {
            results.push({ pair, action: "confirm-error", detail: e.message });
            continue;
          }
        }

        const entryBar = k15[k15.length - 1];
        const entryPrice = applyEntrySlip(entryBar.close, latest.type, pair);
        const slPrice = latest.type === "LONG"
          ? ((latest.structurePrice ?? entryPrice) * (1 - cfg.slPct))
          : ((latest.structurePrice ?? entryPrice) * (1 + cfg.slPct));
        const actualStopPct = Math.abs(entryPrice - slPrice) / entryPrice;
        const sizeCoin = calculatePositionSize(
          balance,
          entryPrice,
          pair,
          SCAN_LEVERAGE,
          undefined,
          actualStopPct,
        );
        const tpPrice = latest.type === "LONG"
          ? entryPrice + Math.abs(entryPrice - slPrice) * MAX_TARGET_R
          : entryPrice - Math.abs(entryPrice - slPrice) * MAX_TARGET_R;

        // Regime/context tags for live-data tuning (best-effort, never blocks)
        const enrich = await buildTradeEnrichment(pair, k15, activeTime!);

        const inserted = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: latest.type,
          entryPrice,
          slPrice,
          tpPrice,
          sizeCoin,
          leverage: SCAN_LEVERAGE,
          entryTime: entryBar.closeTime,
          signalTime: activeTime!,
          variant: "reversal-v1",
          ...enrich,
        });
        if (!inserted) {
          results.push({ pair, action: "skip", detail: "duplicate open trade blocked" });
          continue;
        }
        lastSignalTimes[pair] = activeTime!;
        delete pendingSignals[pair];
        delete pendingDirections[pair];
        openCoins.add(pair);
        results.push({ pair, action: "paper-trade", detail: `${activeType} @ ${entryPrice}` });
      } catch (e: any) {
        results.push({ pair, action: "error", detail: e.message });
      }
    }

    await ctx.runMutation(api.paperTrading.recordScan, {
      lastSignalTimes,
      pendingSignals,
      pendingDirections,
      fastScanUntil,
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

// ── SHADOW BOOK: sweep + reclaim engine (sweep-v1) ──────────────────

function detectSweepSignal(
  k15: Kline[],
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number; signalTime: number; stopDist: number } | null {
  const now = Date.now();
  const closed = k15.filter((k) => k.isClosed !== false && k.closeTime <= now);
  const LB = 3, RIGHT = 3, MAX_AGE_BARS = 24;
  if (closed.length < LB + RIGHT + 10) return null;

  const lows: { idx: number; price: number }[] = [];
  const highs: { idx: number; price: number }[] = [];
  for (let i = LB; i < closed.length - RIGHT; i++) {
    let isL = true, isH = true;
    for (let j = i - LB; j <= i + RIGHT; j++) {
      if (j === i) continue;
      if (closed[j].low <= closed[i].low) isL = false;
      if (closed[j].high >= closed[i].high) isH = false;
    }
    if (isL) lows.push({ idx: i, price: closed[i].low });
    if (isH) highs.push({ idx: i, price: closed[i].high });
  }

  const i = closed.length - 1;
  const bar = closed[i];

  const recentLows = lows.filter((s) => s.idx < i && s.idx >= i - MAX_AGE_BARS - RIGHT);
  const l4 = recentLows.slice(-4);
  const sigLow = l4.length ? l4.reduce((m, s) => (s.price < m.price ? s : m), l4[0]) : null;
  if (sigLow && bar.low < sigLow.price && bar.close > sigLow.price) {
    const wick = Math.min(bar.low, sigLow.price);
    const slPrice = wick * (1 - SHADOW_STOP_BUFFER);
    const entryPrice = bar.close;
    const stopDist = entryPrice - slPrice;
    const rp = stopDist / entryPrice;
    if (rp > 0.0015 && rp < 0.03) {
      return { type: "LONG", entryPrice, slPrice, tpPrice: entryPrice + SHADOW_TP_R * stopDist, signalTime: bar.closeTime, stopDist };
    }
  }

  const recentHighs = highs.filter((s) => s.idx < i && s.idx >= i - MAX_AGE_BARS - RIGHT);
  const h4 = recentHighs.slice(-4);
  const sigHigh = h4.length ? h4.reduce((m, s) => (s.price > m.price ? s : m), h4[0]) : null;
  if (sigHigh && bar.high > sigHigh.price && bar.close < sigHigh.price) {
    const wick = Math.max(bar.high, sigHigh.price);
    const slPrice = wick * (1 + SHADOW_STOP_BUFFER);
    const entryPrice = bar.close;
    const stopDist = slPrice - entryPrice;
    const rp = stopDist / entryPrice;
    if (rp > 0.0015 && rp < 0.03) {
      return { type: "SHORT", entryPrice, slPrice, tpPrice: entryPrice - SHADOW_TP_R * stopDist, signalTime: bar.closeTime, stopDist };
    }
  }
  return null;
}

async function runShadowScan(ctx: any) {
  const acc = await ctx.runMutation(api.paperTrading.ensureShadowAccount);
    if (!acc?.enabled) return { status: "disabled" };
  // RACE FIX: skip if another scan ran within 90s — prevents duplicate entries
  if ((acc.lastScanTime ?? 0) > Date.now() - 90_000) return { status: "skip", detail: "cooldown" };

    const pairs = (acc.pairs ?? Object.keys(PAIR_CONFIGS)).filter((p: string) => p in PAIR_CONFIGS);
    const results: Array<{ pair: string; action: string; detail?: string }> = [];
    const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };

    // 1. Resolve open shadow trades: fixed SL / fixed TP, adverse first
    const allShadow = await ctx.runQuery(api.paperTrading.getShadowTrades);
    const open = allShadow.filter((t: any) => t.status === "open");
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
            if (bar.low <= trade.slPrice) { await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", mfeR, maeR); break; }
            if (bar.high >= trade.tpPrice) { await closePaperTrade(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit", mfeR, maeR); break; }
          } else {
            if (bar.high >= trade.slPrice) { await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss", mfeR, maeR); break; }
            if (bar.low <= trade.tpPrice) { await closePaperTrade(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit", mfeR, maeR); break; }
          }
        }
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
      }
    }

    // 2. One shadow position at a time
    const openAfter = (await ctx.runQuery(api.paperTrading.getShadowTrades)).filter((t: any) => t.status === "open");
    if (openAfter.length > 0) {
      await ctx.runMutation(api.paperTrading.updateShadowSignals, {
        lastSignalTimes,
        lastScanTime: Date.now(),
        lastScanResult: `holding ${openAfter.length} position(s)`,
      });
      return { status: "holding", results };
    }

    // 3. Fresh balance after any closes
    const accAfter = await ctx.runQuery(api.paperTrading.getShadowAccount);
    const balance = accAfter?.balance ?? acc.balance;

    // 4. Scan for fresh sweep signals
    // ACTION COMPUTE: parallel prefetch of all pairs (see paperScan).
    const klineCache = new Map<string, Kline[]>();
    await Promise.all(pairs.map(async (pair: string) => {
      try { klineCache.set(pair, await fetchMexcKlines(pair, "15m", 300)); } catch { /* handled in loop */ }
    }));
    for (const pair of pairs) {
      try {
        const k15 = klineCache.get(pair);
        if (!k15) throw new Error("kline fetch failed");
        if (k15.length < 60) { results.push({ pair, action: "skip", detail: "insufficient data" }); continue; }

        const sig = detectSweepSignal(k15);
        if (!sig) { results.push({ pair, action: "no-signal" }); continue; }

        const last = lastSignalTimes[pair];
        if (last && sig.signalTime - last < SHADOW_COOLDOWN_MS) { results.push({ pair, action: "cooldown" }); continue; }
        if (Date.now() - sig.signalTime > SHADOW_STALE_MS) { results.push({ pair, action: "stale" }); continue; }

        const entryPrice = applyEntrySlip(sig.entryPrice, sig.type, pair);
        const riskDist = Math.abs(entryPrice - sig.slPrice);
        if (riskDist <= 0) continue;
        let sizeCoin = (balance * SHADOW_RISK_PCT) / riskDist;
        const maxNotional = balance * MAX_MARGIN_FRACTION * SCAN_LEVERAGE;
        if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

        const enrich = await buildTradeEnrichment(pair, k15, sig.signalTime);

        const ok = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: sig.type,
          entryPrice,
          slPrice: sig.slPrice,
          tpPrice: sig.tpPrice,
          sizeCoin,
          leverage: SCAN_LEVERAGE,
          entryTime: sig.signalTime,
          signalTime: sig.signalTime,
          variant: "sweep-v1",
          book: "shadow",
          ...enrich,
        });
        if (ok) {
          lastSignalTimes[pair] = sig.signalTime;
          results.push({ pair, action: "entered", detail: `${sig.type} @ ${entryPrice.toPrecision(6)} tp ${sig.tpPrice.toPrecision(6)}` });
        }
      } catch (e: any) {
        results.push({ pair, action: "error", detail: e.message });
      }
    }

    const entered = results.filter((r) => r.action === "entered").length;
    await ctx.runMutation(api.paperTrading.updateShadowSignals, {
      lastSignalTimes,
      lastScanTime: Date.now(),
      lastScanResult: `${entered} entered · ${results.filter((r) => r.action === "no-signal").length} no-signal`,
    });
  return { status: "ok", results };
}

export const shadowScan = action({
  args: {},
  handler: async (ctx) => runShadowScan(ctx),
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
 * Live PnL for shadow book open positions.
 */
export const getShadowOpenPnl = action({
  args: {},
  handler: async (ctx): Promise<{ positions: Array<{
    id: string; coin: string; type: string;
    entryPrice: number; currentPrice: number;
    pnlUsd: number; pnlPct: number; winning: boolean;
    progressPct: number; distToSlPct: number; distToTpPct: number;
  }>; totalUnrealized: number; asOf: number }> => {
    const all = (await ctx.runQuery(api.paperTrading.getShadowTrades)) as any[];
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

  await ctx.runMutation(api.paperTrading.closeTrade, {
    id: trade._id,
    exitPrice,
    exitTime,
    reason,
    pnlUsd,
    pnlPercent: (pnlUsd / marginUsd) * 100,
    mfeR,
    maeR,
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
  for (let j = i - 19; j <= i; j++) volSum += vols[j];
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
  // RACE FIX: same cooldown as shadow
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

    // 2. One position at a time
    const openAfter = (
      await ctx.runQuery(api.paperTrading.getVolumeSpikeTrades)
    ).filter((t: any) => t.status === "open");
    if (openAfter.length > 0) {
      await ctx.runMutation(api.paperTrading.updateVolumeSpikeSignals, {
        lastSignalTimes,
        lastScanTime: Date.now(),
        lastScanResult: `holding ${openAfter.length} position(s)`,
      });
      return { status: "holding", results };
    }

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

        const entryPrice = applyEntrySlip(sig.entryPrice, sig.type, pair);
        const riskDist = Math.abs(entryPrice - sig.slPrice);
        if (riskDist <= 0) continue;
        let sizeCoin = (balance * VS_RISK_PCT) / riskDist;
        const maxNotional = balance * MAX_MARGIN_FRACTION * SCAN_LEVERAGE;
        if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

        const enrich = await buildTradeEnrichment(pair, k15, sig.signalTime);

        const ok = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: sig.type,
          entryPrice,
          slPrice: sig.slPrice,
          tpPrice: sig.tpPrice,
          sizeCoin,
          leverage: SCAN_LEVERAGE,
          entryTime: sig.signalTime,
          signalTime: sig.signalTime,
          variant: "vol-spike-v1",
          book: "volume-spike",
          ...enrich,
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
 * BUDGET: one cron tick runs BOTH 5-min data books (shadow sweep +
 * volume spike) inside a single action invocation — halves per-tick
 * overhead without touching either detector.
 */
export const dataBooksFastTick = action({
  args: {},
  handler: async (ctx) => {
    const shadow = await runShadowScan(ctx);
    const volumeSpike = await runVolumeSpikeScan(ctx);
    return { shadow, volumeSpike };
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
    variant: v.optional(v.string()),
    book: v.optional(v.string()),
    session: v.optional(v.string()),
    regime: v.optional(v.string()),
    volPct: v.optional(v.number()),
    spreadPct: v.optional(v.number()),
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
  },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.id);
    await ctx.db.patch(args.id, {
      status: "closed",
      exitPrice: args.exitPrice,
      exitTime: args.exitTime,
      reason: args.reason,
      pnlUsd: args.pnlUsd,
      pnlPercent: args.pnlPercent,
      mfeR: args.mfeR,
      maeR: args.maeR,
    });
    // BUGFIX: patch the trade's OWN book's balance — previously every close
    // (shadow/volume-spike included) patched the MAIN account, leaking all
    // books' P&L into the main balance.
    const bookName = trade?.book ?? "main";
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", bookName))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, { balance: acc.balance + args.pnlUsd });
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
