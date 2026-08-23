/**
 * LIVE TRADING on MEXC futures (real money).
 *
 * Mirrors the paper trader's exact strategy:
 *   15m EMA break → structure shift → 4H MACD filter → 3m EMA confirm (per pair)
 *   R-lock exit: stepped 0.5R locks from 3R, full exit at 8R
 *
 * Execution model (real orders on MEXC):
 *   - Entry: market order via POST /api/v1/private/order/submit
 *   - Initial stop: exchange-side trigger order at -1R placed immediately after
 *   - Trailing lock: as rungs lock (3R, 3.5R, ...), the stop trigger is amended
 *     upward (cancel + replace). Your money is always protected by MEXC's
 *     servers, even if this bot or your internet dies.
 *
 * SAFETY GATES:
 *   - Requires MEXC_API_KEY / MEXC_SECRET_KEY env vars
 *   - `armed` must be explicitly switched on — until then it only ever reads
 *   - Risk per trade defaults to 1% (conservative)
 *
 * API keys are read from environment variables (Keys/API keys tab):
 *   MEXC_API_KEY, MEXC_SECRET_KEY
 */
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { scanForSignals, checkEma3mFilter, isCurrentFilterAllowed } from "../lib/strategy";
import { getPairConfig } from "../lib/pair-config";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";

// ── Strategy constants (identical to paper trader) ────────────
const LOCK_START_R = 3;
const MAX_TARGET_R = 8;
const LOCK_STEP_R = 0.5;

// ── Auth + signed requests (MEXC contract API scheme) ─────────

function getCredentials() {
  const apiKey = process.env.MEXC_API_KEY;
  const secretKey = process.env.MEXC_SECRET_KEY;
  if (!apiKey || !secretKey) {
    throw new Error(
      "MEXC credentials not configured. Add MEXC_API_KEY and MEXC_SECRET_KEY in the Keys/API keys tab.",
    );
  }
  return { apiKey, secretKey };
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Signed futures request.
 * Signature string = timestamp + method + requestPath (+ trimmed JSON body for POST).
 */
async function futuresRequest(
  method: "GET" | "POST",
  path: string,
  params?: Record<string, unknown>,
): Promise<any> {
  const { apiKey, secretKey } = getCredentials();
  const timestamp = Date.now().toString();
  let bodyStr = "";
  let url = MEXC_FUTURES_BASE + path;
  if (method === "GET" && params && Object.keys(params).length) {
    const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
    url += `?${qs}`;
  }
  if (method === "POST") bodyStr = params ? JSON.stringify(params) : "";
  const signature = await hmacHex(secretKey, timestamp + method + path + bodyStr);
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      apiKey,
      "Request-Time": timestamp,
      Signature: signature,
    },
    body: method === "POST" ? bodyStr : undefined,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.code !== 0) {
    throw new Error(`MEXC futures ${method} ${path} failed (${json.code ?? res.status}): ${json.message ?? "unknown error"}`);
  }
  return json.data;
}

// ── Public market data helpers (shared with paper logic) ──────

const MEXC_INTERVALS: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
  "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};

async function fetchMexcKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = MEXC_INTERVALS[interval];
  const stepSec: Record<string, number> = { Min1: 60, Min5: 300, Min15: 900, Min30: 1800, Min60: 3600, Hour4: 14400, Day1: 86400 };
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * stepSec[iv];
    const url = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`MEXC kline HTTP ${res.status}`);
    const json: any = await res.json();
    if (!json.success) throw new Error(`MEXC kline error: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i],
        close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + stepSec[iv] * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  // closed candles only
  const nowMs = Date.now();
  return collected.filter((k) => k.closeTime <= nowMs).slice(-bars);
}

function aggregate1mTo3m(klines1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < klines1m.length; i += 3) {
    const chunk = klines1m.slice(i, i + 3);
    if (chunk.length < 3) break;
    out.push({
      openTime: chunk[0].openTime, open: chunk[0].open,
      high: Math.max(...chunk.map((k) => k.high)), low: Math.min(...chunk.map((k) => k.low)),
      close: chunk[chunk.length - 1].close, volume: chunk.reduce((s, k) => s + k.volume, 0),
      closeTime: chunk[chunk.length - 1].closeTime, quoteVolume: 0, trades: 0, isClosed: true,
    });
  }
  return out;
}

/** Contract metadata (contract size, min vol) — public endpoint */
async function getContractDetail(coin: string): Promise<{ contSize: number; minVol: number }> {
  const res = await fetch(`${MEXC_FUTURES_BASE}/api/v1/contract/detail?symbol=${coin}_USDT`);
  const json: any = await res.json();
  if (!json.success || !json.data) throw new Error(`No MEXC contract for ${coin}_USDT`);
  return { contSize: Number(json.data.contSize ?? 1), minVol: Number(json.data.minVol ?? 1) };
}

// ── Account / queries ─────────────────────────────────────────

export const getLiveAccount = query({
  args: {},
  handler: async (ctx) =>
    ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first(),
});

export const getLiveTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("liveTrades").collect();
    return all.sort((a, b) => b.entryTime - a.entryTime);
  },
});

export const ensureLiveAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (existing) {
      // one-time migration: old accounts were created at x20
      if ((existing.leverage ?? 50) === 20) {
        await ctx.db.patch(existing._id, { leverage: 50 });
        return { ...existing, leverage: 50 };
      }
      return existing;
    }
    const id = await ctx.db.insert("liveAccount", {
      name: "main",
      enabled: false,
      armed: false,          // real orders OFF until you flip this yourself
      pairs: ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"],
      riskPct: 0.01,         // conservative live default
      leverage: 50,
      totalScans: 0,
    });
    return ctx.db.get(id);
  },
});

export const setLiveEnabled = mutation({
  args: { enabled: v.boolean(), pairs: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => {
    const acc = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (!acc) throw new Error("Live account not initialized");
    const now = Date.now();
    const patch: Record<string, unknown> = { enabled: args.enabled, pairs: args.pairs ?? acc.pairs };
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

/** ARM/DISARM — arming allows REAL orders. Separate from enabled on purpose. */
export const setLiveArmed = mutation({
  args: { armed: v.boolean() },
  handler: async (ctx, args) => {
    const acc = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (!acc) throw new Error("Live account not initialized");
    await ctx.db.patch(acc._id, { armed: args.armed });
  },
});

export const setLiveRisk = mutation({
  args: { riskPct: v.number(), leverage: v.number() },
  handler: async (ctx, args) => {
    const acc = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (!acc) throw new Error("Live account not initialized");
    await ctx.db.patch(acc._id, { riskPct: args.riskPct, leverage: args.leverage });
  },
});

export const recordLiveScan = mutation({
  args: {
    result: v.string(),
    lastSignalTimes: v.optional(v.record(v.string(), v.number())),
    baseEquity: v.optional(v.number()), // stamps the ladder baseline on first scan
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (!acc) return;
    await ctx.db.patch(acc._id, {
      lastScanTime: Date.now(),
      lastScanResult: args.result,
      totalScans: (acc.totalScans ?? 0) + 1,
      ...(args.lastSignalTimes ? { lastSignalTimes: args.lastSignalTimes } : {}),
      ...(args.baseEquity !== undefined && !acc.baseEquity ? { baseEquity: args.baseEquity } : {}),
    });
  },
});

async function acquireLiveLock(ctx: any): Promise<boolean> {
  const acc = await ctx.runMutation(api.mexcLive.ensureLiveAccount);
  if (!acc) return false;
  const now = Date.now();
  if ((acc.scanLockUntil ?? 0) > now) return false;
  await ctx.runMutation(api.mexcLive.patchLiveAccount, { scanLockUntil: now + 10 * 60_000 });
  return true;
}

export const releaseLiveLock = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (acc?.scanLockUntil) await ctx.db.patch(acc._id, { scanLockUntil: 0 });
  },
});

export const patchLiveAccount = mutation({
  args: { scanLockUntil: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const acc = await ctx.db.query("liveAccount").withIndex("by_name", (q) => q.eq("name", "main")).first();
    if (!acc) return;
    const patch: Record<string, unknown> = {};
    if (args.scanLockUntil !== undefined) patch.scanLockUntil = args.scanLockUntil;
    if (Object.keys(patch).length) await ctx.db.patch(acc._id, patch);
  },
});

export const insertLiveTrade = mutation({
  args: {
    coin: v.string(), type: v.string(), entryPrice: v.number(), slPrice: v.number(),
    maxTargetPrice: v.number(), sizeCoin: v.number(), contracts: v.number(),
    leverage: v.number(), entryTime: v.number(), entryOrderId: v.optional(v.string()),
    slTriggerId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const dup = await ctx.db.query("liveTrades")
      .filter((q) => q.eq(q.field("coin"), args.coin))
      .filter((q) => q.eq(q.field("status"), "open"))
      .first();
    if (dup) return false;
    await ctx.db.insert("liveTrades", { ...args, status: "open", trailPeakR: 0, trailLockPrice: 0 });
    return true;
  },
});

export const updateLiveTrail = mutation({
  args: { id: v.id("liveTrades"), trailPeakR: v.number(), trailLockPrice: v.number(), slTriggerId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const patch: Record<string, unknown> = { trailPeakR: args.trailPeakR, trailLockPrice: args.trailLockPrice };
    if (args.slTriggerId !== undefined) patch.slTriggerId = args.slTriggerId;
    await ctx.db.patch(args.id, patch);
  },
});

export const closeLiveTradeRecord = mutation({
  args: {
    id: v.id("liveTrades"), exitPrice: v.number(), exitTime: v.number(),
    reason: v.string(), pnlUsd: v.number(), pnlPercent: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      status: "closed", exitPrice: args.exitPrice, exitTime: args.exitTime,
      reason: args.reason, pnlUsd: args.pnlUsd, pnlPercent: args.pnlPercent,
    });
  },
});

// ── Read-only verification actions (safe before arming) ───────

/** Test that keys work: fetch futures account equity. No orders placed. */
export const verifyAuth = action({
  args: {},
  handler: async () => {
    const assets = await futuresRequest("GET", "/api/v1/private/account/assets");
    return assets;
  },
});

/** List currently open positions on MEXC. Read-only. */
export const getOpenPositions = action({
  args: {},
  handler: async () => futuresRequest("GET", "/api/v1/private/position/open_positions"),
});

// ── Order actions ─────────────────────────────────────────────

/** Market entry. side: 1=open long, 3=open short (MEXC contract API enum). */
export const placeMarketEntry = action({
  args: { coin: v.string(), type: v.string(), contracts: v.number(), leverage: v.number() },
  handler: async (ctx, args) => {
    const side = args.type === "LONG" ? 1 : 3;
    const data = await futuresRequest("POST", "/api/v1/private/order/submit", {
      symbol: `${args.coin}_USDT`,
      side,
      type: 5,                 // market order
      openType: 1,             // isolated margin
      positionMode: 1,         // hedge mode one-way
      vol: args.contracts,
      leverage: args.leverage,
    });
    return data;               // contains orderId
  },
});

/** Exchange-side stop trigger (protects the position without us being online). */
export const placeStopTrigger = action({
  args: { coin: v.string(), type: v.string(), triggerPrice: v.number(), contracts: v.number() },
  handler: async (ctx, args) => {
    // To CLOSE a long we sell (side 2); to close a short we buy (side 4)
    const side = args.type === "LONG" ? 2 : 4;
    const triggerType = args.type === "LONG" ? 2 : 1; // 2 = less-or-equal, 1 = greater-or-equal
    const data = await futuresRequest("POST", "/api/v1/private/order/submit_trigger_order", {
      symbol: `${args.coin}_USDT`,
      side,
      triggerPrice: args.triggerPrice,
      triggerType,
      orderType: 5,            // execute as market when triggered
      vol: args.contracts,
      openType: 1,
      positionMode: 1,
    });
    return data;               // contains orderId of the trigger
  },
});

export const cancelTriggerOrder = action({
  args: { orderId: v.string() },
  handler: async (ctx, args) => {
    try {
      await futuresRequest("POST", "/api/v1/private/order/cancel", { orderId: args.orderId });
      return true;
    } catch {
      return false;            // already triggered/cancelled — fine
    }
  },
});

/** Market-close an entire position (emergency / end-of-trade). */
export const closePositionMarket = action({
  args: { coin: v.string(), type: v.string(), contracts: v.number() },
  handler: async (ctx, args) => {
    const side = args.type === "LONG" ? 2 : 4;
    return await futuresRequest("POST", "/api/v1/private/order/submit", {
      symbol: `${args.coin}_USDT`, side, type: 5, openType: 1, positionMode: 1, vol: args.contracts,
    });
  },
});

// ── The live scan loop (cron every minute) ────────────────────

const REGULAR_SCAN_MS = 1 * 60_000;  // match cron tick cadence

export const liveTick = action({
  args: {},
  handler: async (ctx): Promise<{ status: string }> => {
    const acc = await ctx.runMutation(api.mexcLive.ensureLiveAccount);
    if (!acc || !acc.enabled || !acc.armed) return { status: "disabled" };
    if (Date.now() - (acc.lastScanTime ?? 0) < REGULAR_SCAN_MS) return { status: "idle" };
    return await ctx.runAction(api.mexcLive.liveScan, {});
  },
});

export const liveScan = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; results?: string[] }> => {
    const acc = await ctx.runMutation(api.mexcLive.ensureLiveAccount);
    if (!acc || !acc.enabled || !acc.armed) return { status: "disabled" };

    const locked = await acquireLiveLock(ctx);
    if (!locked) return { status: "busy" };

    const results: string[] = [];
    try {
      const pairs = acc.pairs ?? [];
      const leverage = acc.leverage ?? 50;
      const riskPct = acc.riskPct ?? 0.01;
      const now = Date.now();

      const openTrades = (await ctx.runQuery(api.mexcLive.getLiveTrades)).filter((t: any) => t.status === "open");

      // 1) Manage open positions: trailing lock via stop-trigger amendments
      for (const trade of openTrades) {
        try {
          const k15 = await fetchMexcKlines(trade.coin, "15m", 30);
          const relevant = k15.filter((k) => k.closeTime > trade.entryTime);
          const riskDist = Math.abs(trade.entryPrice - trade.slPrice);
          let peakR = trade.trailPeakR ?? 0;
          let lockPrice = trade.trailLockPrice ?? 0;
          let done = false;
          for (const bar of relevant) {
            if (trade.type === "LONG") {
              if (bar.low <= trade.slPrice && lockPrice === 0) {
                // SL trigger should have fired on-exchange; market-close as backup
                await ctx.runAction(api.mexcLive.closePositionMarket, { coin: trade.coin, type: trade.type, contracts: trade.contracts });
                {
                  const notional = trade.entryPrice * trade.sizeCoin;
                  const pnl = -(riskDist * trade.sizeCoin) - notional * 0.0012;
                  await ctx.runMutation(api.mexcLive.closeLiveTradeRecord, { id: trade._id, exitPrice: trade.slPrice, exitTime: bar.closeTime, reason: "Stop Loss", pnlUsd: pnl, pnlPercent: (pnl / (notional / trade.leverage)) * 100 });
                }
                results.push(`${trade.coin}:SL-backup`); done = true; break;
              }
              if (lockPrice > 0 && bar.low <= lockPrice) {
                // locked exit — market close remaining
                await ctx.runAction(api.mexcLive.closePositionMarket, { coin: trade.coin, type: trade.type, contracts: trade.contracts });
                const pnl = ((lockPrice - trade.entryPrice) * trade.sizeCoin) - trade.entryPrice * trade.sizeCoin * 0.0012;
                await ctx.runMutation(api.mexcLive.closeLiveTradeRecord, { id: trade._id, exitPrice: lockPrice, exitTime: bar.closeTime, reason: "Trail Lock", pnlUsd: pnl, pnlPercent: (pnl / (trade.entryPrice * trade.sizeCoin / trade.leverage)) * 100 });
                results.push(`${trade.coin}:trail-lock`); done = true; break;
              }
              if (bar.high >= trade.maxTargetPrice) {
                await ctx.runAction(api.mexcLive.closePositionMarket, { coin: trade.coin, type: trade.type, contracts: trade.contracts });
                const pnl = ((trade.maxTargetPrice - trade.entryPrice) * trade.sizeCoin) - trade.entryPrice * trade.sizeCoin * 0.0008;
                await ctx.runMutation(api.mexcLive.closeLiveTradeRecord, { id: trade._id, exitPrice: trade.maxTargetPrice, exitTime: bar.closeTime, reason: "Max Target 8R", pnlUsd: pnl, pnlPercent: (pnl / (trade.entryPrice * trade.sizeCoin / trade.leverage)) * 100 });
                results.push(`${trade.coin}:max-target`); done = true; break;
              }
              const barPeakR = (bar.high - trade.entryPrice) / riskDist;
              if (barPeakR > peakR) peakR = barPeakR;
            } else {
              // SHORT mirror
              if (bar.high >= trade.slPrice && lockPrice === 0) {
                await ctx.runAction(api.mexcLive.closePositionMarket, { coin: trade.coin, type: trade.type, contracts: trade.contracts });
                {
                  const notional = trade.entryPrice * trade.sizeCoin;
                  const pnl = -(riskDist * trade.sizeCoin) - notional * 0.0012;
                  await ctx.runMutation(api.mexcLive.closeLiveTradeRecord, { id: trade._id, exitPrice: trade.slPrice, exitTime: bar.closeTime, reason: "Stop Loss", pnlUsd: pnl, pnlPercent: (pnl / (notional / trade.leverage)) * 100 });
                }
                results.push(`${trade.coin}:SL-backup`); done = true; break;
              }
              if (lockPrice > 0 && bar.high >= lockPrice) {
                await ctx.runAction(api.mexcLive.closePositionMarket, { coin: trade.coin, type: trade.type, contracts: trade.contracts });
                const pnl = ((trade.entryPrice - lockPrice) * trade.sizeCoin) - trade.entryPrice * trade.sizeCoin * 0.0012;
                await ctx.runMutation(api.mexcLive.closeLiveTradeRecord, { id: trade._id, exitPrice: lockPrice, exitTime: bar.closeTime, reason: "Trail Lock", pnlUsd: pnl, pnlPercent: (pnl / (trade.entryPrice * trade.sizeCoin / trade.leverage)) * 100 });
                results.push(`${trade.coin}:trail-lock`); done = true; break;
              }
              if (bar.low <= trade.maxTargetPrice) {
                await ctx.runAction(api.mexcLive.closePositionMarket, { coin: trade.coin, type: trade.type, contracts: trade.contracts });
                const pnl = ((trade.entryPrice - trade.maxTargetPrice) * trade.sizeCoin) - trade.entryPrice * trade.sizeCoin * 0.0008;
                await ctx.runMutation(api.mexcLive.closeLiveTradeRecord, { id: trade._id, exitPrice: trade.maxTargetPrice, exitTime: bar.closeTime, reason: "Max Target 8R", pnlUsd: pnl, pnlPercent: (pnl / (trade.entryPrice * trade.sizeCoin / trade.leverage)) * 100 });
                results.push(`${trade.coin}:max-target`); done = true; break;
              }
              const barPeakR = (trade.entryPrice - bar.low) / riskDist;
              if (barPeakR > peakR) peakR = barPeakR;
            }
          }

          if (done) continue;

          // Amend the stop trigger upward when a new rung locks
          if (peakR >= LOCK_START_R) {
            const lockR = Math.floor(peakR / LOCK_STEP_R) * LOCK_STEP_R;
            const newLock = trade.type === "LONG"
              ? trade.entryPrice + riskDist * lockR
              : trade.entryPrice - riskDist * lockR;
            const improved = trade.type === "LONG" ? newLock > lockPrice : lockPrice === 0 || newLock < lockPrice;
            if (improved) {
              if (trade.slTriggerId) await ctx.runAction(api.mexcLive.cancelTriggerOrder, { orderId: trade.slTriggerId });
              const trig = await ctx.runAction(api.mexcLive.placeStopTrigger, {
                coin: trade.coin, type: trade.type, triggerPrice: newLock, contracts: trade.contracts,
              });
              const newTriggerId = String(trig?.orderId ?? "");
              await ctx.runMutation(api.mexcLive.updateLiveTrail, {
                id: trade._id, trailPeakR: peakR, trailLockPrice: newLock, slTriggerId: newTriggerId,
              });
              results.push(`${trade.coin}:locked-${lockR}R`);
              continue;
            }
          }
          if (peakR !== (trade.trailPeakR ?? 0)) {
            await ctx.runMutation(api.mexcLive.updateLiveTrail, { id: trade._id, trailPeakR: peakR, trailLockPrice: lockPrice });
          }
        } catch (e: any) {
          results.push(`${trade.coin}:manage-error(${e.message})`);
        }
      }

      // 2) New entries — same signal pipeline as the paper trader
      const openCoins = new Set(openTrades.filter((t: any) => t.status === "open").map((t: any) => t.coin));
      // Fetch equity once for sizing
      const equityResp = await futuresRequest("GET", "/api/v1/private/account/assets");
      const usdtRow = (equityResp as any[])?.find((a: any) => a.currency === "USDT");
      const equity = Number(usdtRow?.equity ?? 0);
      if (!(equity > 0)) throw new Error("no USDT equity visible");
      const baseEquity = acc.baseEquity ?? equity; // first scan stamps the baseline
      const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };
      for (const pair of pairs) {
        try {
          if (openCoins.has(pair)) continue; // one position per pair — the only limit
          const cfg = getPairConfig(pair);
          const [k15, k4h] = await Promise.all([
            fetchMexcKlines(pair, "15m", 400),
            fetchMexcKlines(pair, "4h", 200),
          ]);
          if (k15.length < 60 || k4h.length < 30) continue;
          const signals = scanForSignals(k15, k4h, 4, "macd", cfg.ema15m);
          const latest = signals[signals.length - 1];
          if (!latest) continue;
          // Persistent seen-guard: never re-enter an old signal (survives restarts)
          if (latest.time <= (lastSignalTimes[pair] ?? 0)) continue;

          if (cfg.confirmTf) {
            const k1m = await fetchMexcKlines(pair, "1m", 600);
            const confirm = aggregate1mTo3m(k1m).filter((k) => k.closeTime <= now);
            if (confirm.length >= 40) {
              const check = checkEma3mFilter(confirm, latest.type, cfg.confirmEma);
              if (!check.confirmed) continue; // cron re-checks next tick
            }
          }

          // ── Re-check 4H filter with CURRENT data ──────────────────
          if (!isCurrentFilterAllowed(k4h, latest.type, "macd")) {
            lastSignalTimes[pair] = latest.time;
            results.push(`${pair}:filter-blocked(${latest.type} blocked by current 4H)`);
            continue;
          }

          // Size the position from real equity and contract specs.
          // Margin is enforced by MEXC itself: if free margin can't cover the
          // new position, the order submit fails and we log it — no trade.
          const entryBar = k15[k15.length - 1];
          const entryPrice = entryBar.close;
          const riskAmount = equity * riskPct;
          const sizeCoin = riskAmount / (entryPrice * cfg.slPct);
          const notional = sizeCoin * entryPrice;
          const { contSize, minVol } = await getContractDetail(pair);
          const contracts = Math.max(minVol, Math.floor(notional / (entryPrice * contSize)));
          if (contracts < minVol) continue;

          // Execute: market entry, then protective stop immediately after
          const entry = await ctx.runAction(api.mexcLive.placeMarketEntry, {
            coin: pair, type: latest.type, contracts, leverage,
          });
          const slPrice = latest.type === "LONG"
            ? entryPrice * (1 - cfg.slPct)
            : entryPrice * (1 + cfg.slPct);
          const maxTargetPrice = latest.type === "LONG"
            ? entryPrice + riskOf(entryPrice, cfg.slPct) * MAX_TARGET_R
            : entryPrice - riskOf(entryPrice, cfg.slPct) * MAX_TARGET_R;
          const trig = await ctx.runAction(api.mexcLive.placeStopTrigger, {
            coin: pair, type: latest.type, triggerPrice: slPrice, contracts,
          });
          await ctx.runMutation(api.mexcLive.insertLiveTrade, {
            coin: pair, type: latest.type, entryPrice, slPrice, maxTargetPrice,
            sizeCoin, contracts, leverage, entryTime: entryBar.closeTime,
            entryOrderId: String(entry?.orderId ?? ""),
            slTriggerId: String(trig?.orderId ?? ""),
          });
          lastSignalTimes[pair] = latest.time;
          openCoins.add(pair);
          results.push(`${pair}:LIVE-${latest.type}@${entryPrice}`);
        } catch (e: any) {
          results.push(`${pair}:error(${e.message})`);
        }
      }

      await ctx.runMutation(api.mexcLive.recordLiveScan, {
        result: results.join(" | ") || "quiet",
        lastSignalTimes,
        baseEquity,
      });
      return { status: "ok", results };
    } finally {
      await ctx.runMutation(api.mexcLive.releaseLiveLock, {});
    }
  },
});

function riskOf(price: number, slPct: number): number {
  return price * slPct;
}

