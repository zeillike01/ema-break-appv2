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
  scanForSignals,
  checkEma3mFilter,
} from "../lib/strategy";
import { getPairConfig, calculatePositionSize } from "../lib/pair-config";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";
const TAKER_FEE_PCT = 0.04; // 0.04% per side (matches backtest assumption)
const MAX_CONCURRENT_TRADES = 3;
const START_BALANCE = 300;
const SCAN_LEVERAGE = 20; // paper leverage cap per trade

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
    return all.sort((a, b) => b.entryTime - a.entryTime);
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
      pairs: ["BTC", "ETH", "HYPE", "SOL", "DOGE"],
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
    await ctx.db.patch(acc._id, {
      enabled: args.enabled,
      pairs: args.pairs ?? acc.pairs,
    });
  },
});

export const resetAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    const trades = await ctx.db.query("paperTrades").collect();
    for (const t of trades) await ctx.db.delete(t._id);
    if (acc) {
      await ctx.db.patch(acc._id, {
        balance: START_BALANCE,
        startBalance: START_BALANCE,
        enabled: false,
        lastSignalTimes: {},
        lastScanResult: "Account reset to $300",
      });
    }
  },
});

// ── Scan: resolve open trades, then look for new signals ──────

export const paperScan = action({
  args: {},
  handler: async (ctx) => {
    // Auto-create the account so server-side cron ticks never fail
    const acc = await ctx.runMutation(api.paperTrading.ensureAccount);
    if (!acc) throw new Error("Paper account could not be created");
    if (!acc.enabled) return { status: "disabled" };

    const pairs = acc.pairs ?? ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
    const results: Array<{ pair: string; action: string; detail?: string }> = [];
    let balance = acc.balance;
    const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };

    // 1. Resolve open paper trades against the latest live candles
    const openTrades = await ctx.runQuery(api.paperTrading.getTrades);
    const open = openTrades.filter((t: any) => t.status === "open");

    for (const trade of open) {
      try {
        const k15 = await fetchMexcKlines(trade.coin, "15m", 30);
        // candles that closed after entry
        const relevant = k15.filter((k) => k.closeTime > trade.entryTime);
        let closed = false;
        for (const bar of relevant) {
          // conservative: check SL before TP within the same candle
          if (trade.type === "LONG") {
            if (bar.low <= trade.slPrice) {
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss");
              closed = true; break;
            }
            if (bar.high >= trade.tpPrice) {
              await closePaperTrade(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit");
              closed = true; break;
            }
          } else {
            if (bar.high >= trade.slPrice) {
              await closePaperTrade(ctx, trade, trade.slPrice, bar.closeTime, "Stop Loss");
              closed = true; break;
            }
            if (bar.low <= trade.tpPrice) {
              await closePaperTrade(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit");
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

    // 3. Look for new signals on each pair
    const openCoins = new Set(open.map((t: any) => t.coin));
    for (const pair of pairs) {
      try {
        const cfg = getPairConfig(pair);
        const [k15, k4h] = await Promise.all([
          fetchMexcKlines(pair, "15m", 400),
          fetchMexcKlines(pair, "4h", 200),
        ]);
        if (k15.length < 60 || k4h.length < 30) {
          results.push({ pair, action: "skip", detail: "insufficient data" });
          continue;
        }

        const signals = scanForSignals(k15, k4h, 5, "macd", cfg.ema15m);
        const latest = signals[signals.length - 1];
        if (!latest) { results.push({ pair, action: "no-signal" }); continue; }
        if (lastSignalTimes[pair] && latest.time <= lastSignalTimes[pair]) {
          results.push({ pair, action: "no-signal", detail: "already seen" });
          continue;
        }

        if (openCoins.has(pair)) {
          results.push({ pair, action: "skip", detail: "position open" });
          continue;
        }
        if (openCoins.size >= MAX_CONCURRENT_TRADES) {
          results.push({ pair, action: "skip", detail: "max concurrent trades" });
          continue;
        }

        // 3m confirmation filter (aggregated from live 1m candles)
        if (cfg.confirmTf) {
          const k1m = await fetchMexcKlines(pair, "1m", 600);
          const k3m = aggregate1mTo3m(k1m);
          const confirm = k3m.filter((k) => k.openTime <= latest.time);
          if (confirm.length >= 40) {
            const check = checkEma3mFilter(confirm, latest.type, cfg.confirmEma);
            if (!check.confirmed) {
              lastSignalTimes[pair] = latest.time;
              results.push({ pair, action: "wait-confirm", detail: `3m EMA ${cfg.confirmEma} not broken` });
              continue;
            }
          }
        }

        // Risk-based sizing (same formula as the live bot)
        const entryBar = k15[k15.length - 1];
        const entryPrice = entryBar.close;
        const sizeCoin = calculatePositionSize(
          balance,
          entryPrice,
          pair,
          Math.min(SCAN_LEVERAGE, cfg.maxLev),
        );
        const slPrice = latest.type === "LONG"
          ? entryPrice * (1 - cfg.slPct)
          : entryPrice * (1 + cfg.slPct);
        const tpPrice = latest.type === "LONG"
          ? entryPrice * (1 + cfg.tpPct)
          : entryPrice * (1 - cfg.tpPct);

        await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: latest.type,
          entryPrice,
          slPrice,
          tpPrice,
          sizeCoin,
          leverage: Math.min(SCAN_LEVERAGE, cfg.maxLev),
          entryTime: entryBar.closeTime,
        });
        lastSignalTimes[pair] = latest.time;
        openCoins.add(pair);
        results.push({ pair, action: "paper-trade", detail: `${latest.type} @ ${entryPrice}` });
      } catch (e: any) {
        results.push({ pair, action: "error", detail: e.message });
      }
    }

    await ctx.runMutation(api.paperTrading.recordScan, {
      lastSignalTimes,
      result: results.map((r) => `${r.pair}:${r.action}${r.detail ? `(${r.detail})` : ""}`).join(" | "),
    });

    return { status: "ok", results };
  },
});

async function closePaperTrade(ctx: any, trade: any, exitPrice: number, exitTime: number, reason: string) {
  const side = trade.type === "LONG" ? 1 : -1;
  const rawPct = ((exitPrice - trade.entryPrice) / trade.entryPrice) * 100 * side;
  const feesUsd = trade.entryPrice * trade.sizeCoin * (TAKER_FEE_PCT / 100) * 2;
  const pnlUsd = ((exitPrice - trade.entryPrice) * trade.sizeCoin * side) - feesUsd;

  await ctx.runMutation(api.paperTrading.closeTrade, {
    id: trade._id,
    exitPrice,
    exitTime,
    reason,
    pnlUsd,
    pnlPercent: rawPct * trade.leverage,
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
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("paperTrades", { ...args, status: "open" });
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
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      status: "closed",
      exitPrice: args.exitPrice,
      exitTime: args.exitTime,
      reason: args.reason,
      pnlUsd: args.pnlUsd,
      pnlPercent: args.pnlPercent,
    });
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, { balance: acc.balance + args.pnlUsd });
    }
  },
});

export const recordScan = mutation({
  args: {
    lastSignalTimes: v.record(v.string(), v.number()),
    result: v.string(),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!acc) return;
    await ctx.db.patch(acc._id, {
      lastSignalTimes: args.lastSignalTimes,
      lastScanTime: Date.now(),
      lastScanResult: args.result,
      totalScans: (acc.totalScans ?? 0) + 1,
    });
  },
});
