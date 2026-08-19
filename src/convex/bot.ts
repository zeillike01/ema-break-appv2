/**
 * Bot state management — queries, mutations, and server-side scan action.
 *
 * The botScan action is called by the Convex cron every 60 seconds.
 * It reads all enabled bots, runs the strategy, and places trades.
 */
import { v } from "convex/values";
import { query, mutation, action } from "./_generated/server";
import { scanForSignals } from "../lib/strategy";
import type { Kline } from "../lib/types";
import { api } from "./_generated/api";

// ── Queries & Mutations ───────────────────────────────────────

/** Get bot state for the current user */
export const getBotState = query({
  args: {},
  handler: async (ctx) => {
    const userId = (await ctx.auth.getUserIdentity())?.subject;
    if (!userId) return null;

    const state = await ctx.db
      .query("botState")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    return state ?? null;
  },
});

/** Upsert bot state (enable/disable, update config) */
export const upsertBotState = mutation({
  args: {
    enabled: v.boolean(),
    exchange: v.optional(v.string()),
    pairs: v.optional(v.array(v.string())),
    leverage: v.string(),
    orderSize: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = (await ctx.auth.getUserIdentity())?.subject;
    if (!userId) throw new Error("Not authenticated");

    const existing = await ctx.db
      .query("botState")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    const patchData: Record<string, unknown> = {
      enabled: args.enabled,
      exchange: args.exchange,
      leverage: args.leverage,
      orderSize: args.orderSize,
    };
    if (args.pairs) patchData.pairs = args.pairs;
    // Track uptime: set startTime when enabling (only if not already set)
    if (args.enabled && (!existing || !existing.enabled)) {
      patchData.startTime = existing?.startTime ?? Date.now();
      // Only initialize counters if they don't exist yet — never reset them
      if (!existing) {
        patchData.totalScans = 0;
        patchData.totalTrades = 0;
      }
    } else if (!args.enabled) {
      patchData.startTime = undefined;
    }

    if (existing) {
      await ctx.db.patch(existing._id, patchData);
    } else {
      await ctx.db.insert("botState", {
        userId,
        enabled: args.enabled,
        exchange: args.exchange ?? "okx",
        pairs: args.pairs ?? ["BTC"],
        leverage: args.leverage,
        orderSize: args.orderSize,
      });
    }
  },
});

/** Record a completed bot scan cycle */
export const recordScan = mutation({
  args: {
    botId: v.optional(v.id("botState")),
    lastSignalTime: v.optional(v.number()),
    lastSignalType: v.optional(v.string()),
    lastScanResult: v.string(),
  },
  handler: async (ctx, args) => {
    // If botId is provided, use it directly; otherwise fall back to user lookup
    let botDoc;
    if (args.botId) {
      botDoc = await ctx.db.get(args.botId);
    } else {
      const userId = (await ctx.auth.getUserIdentity())?.subject;
      if (!userId) return;
      botDoc = await ctx.db
        .query("botState")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .first();
    }

    if (botDoc) {
      await ctx.db.patch(botDoc._id, {
        lastScanTime: Date.now(),
        lastScanResult: args.lastScanResult,
        totalScans: (botDoc.totalScans ?? 0) + 1,
        ...(args.lastSignalTime !== undefined && {
          lastSignalTime: args.lastSignalTime,
          lastSignalType: args.lastSignalType,
        }),
      });
    }
  },
});

// ── Internal helpers for cron ────────────────────────────────

/** Get all bot states (internal, no auth) */
export const _getAllBots = query({
  args: {},
  handler: async (ctx): Promise<any[]> => {
    return await ctx.db.query("botState").collect();
  },
});

/** Record scan for a specific bot (internal, no auth required) */
export const botRecordScan = mutation({
  args: {
    botId: v.id("botState"),
    lastSignalTime: v.optional(v.number()),
    lastSignalType: v.optional(v.string()),
    lastScanResult: v.string(),
    lastSignalTimes: v.optional(v.record(v.string(), v.number())),
  },
  handler: async (ctx, args) => {
    const bot = await ctx.db.get(args.botId);
    if (!bot) return;

    const patch: Record<string, unknown> = {
      lastScanTime: Date.now(),
      lastScanResult: args.lastScanResult,
      totalScans: (bot.totalScans ?? 0) + 1,
    };
    // Legacy single-pair fields for backward compat
    if (args.lastSignalTime !== undefined) {
      patch.lastSignalTime = args.lastSignalTime;
      patch.lastSignalType = args.lastSignalType;
    }
    // New per-pair tracking
    if (args.lastSignalTimes) {
      patch.lastSignalTimes = args.lastSignalTimes;
    }
    await ctx.db.patch(args.botId, patch);
  },
});

// ── Kline fetchers ────────────────────────────────────────────

async function fetchOKXKlines(instId: string, bar: string, totalBars: number): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let after: string | undefined;
  while (remaining > 0) {
    const batchSize = Math.min(remaining, 300);
    const params = new URLSearchParams({ instId, bar, limit: String(batchSize) });
    if (after) params.set("after", after);
    const res = await fetch("https://www.okx.com/api/v5/market/candles?" + params);
    if (!res.ok) throw new Error("OKX candles: " + res.status);
    const data = await res.json();
    if (data.code !== "0") throw new Error("OKX: " + data.msg);
    const batch: Kline[] = (data.data as string[][]).map((r) => ({
      openTime: parseInt(r[0]), open: parseFloat(r[1]), high: parseFloat(r[2]),
      low: parseFloat(r[3]), close: parseFloat(r[4]), volume: parseFloat(r[5]),
      closeTime: parseInt(r[0]) + 899_999, quoteVolume: parseFloat(r[7]),
      trades: 0, isClosed: r[8] === "1",
    })).reverse();
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    after = String(batch[0].openTime - 1);
    await new Promise((r) => setTimeout(r, 100));
  }
  const seen = new Set<number>();
  return all.filter((k) => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

async function fetchHLCandles(coin: string, interval: string, totalBars: number): Promise<Kline[]> {
  const now = Date.now();
  const ms = interval === "15m" ? 15 * 60_000 : 4 * 3_600_000;
  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: now - totalBars * ms, endTime: now } }),
  });
  if (!res.ok) throw new Error("HL candles: " + res.status);
  const data = (await res.json()) as any[];
  return data.map((r) => ({
    openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h), low: parseFloat(r.l),
    close: parseFloat(r.c), volume: parseFloat(r.v), closeTime: r.T,
    quoteVolume: 0, trades: r.n, isClosed: true,
  }));
}

async function fetchHLKlines(coin: string) {
  const [k15, k4h] = await Promise.all([fetchHLCandles(coin, "15m", 400), fetchHLCandles(coin, "4h", 200)]);
  return { klines15m: k15, klines4h: k4h };
}

function getMexcSymbol(pair: string) {
  return pair + "USDT";
}

function getOKXInstId(pair: string) {
  return pair + "-USDT";
}

async function fetchMEXCKlines(symbol: string, interval: string, totalBars: number): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let endTime: number | undefined;
  while (remaining > 0) {
    const batchSize = Math.min(remaining, 1000);
    const params: Record<string, string> = { symbol, interval, limit: String(batchSize) };
    if (endTime) params["endTime"] = String(endTime);
    const res = await fetch("https://api.mexc.com/api/v3/klines?" + new URLSearchParams(params));
    if (!res.ok) throw new Error("MEXC candles: " + res.status);
    const data = (await res.json()) as any[][];
    if (!data || data.length === 0) break;
    const batch: Kline[] = data.map((r) => ({
      openTime: r[0], open: parseFloat(r[1]), high: parseFloat(r[2]),
      low: parseFloat(r[3]), close: parseFloat(r[4]), volume: parseFloat(r[5]),
      closeTime: r[6], quoteVolume: parseFloat(r[7]), trades: 0, isClosed: true,
    }));
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    endTime = batch[0].openTime - 1;
    await new Promise((r) => setTimeout(r, 100));
  }
  const seen = new Set<number>();
  return all.filter((k) => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

async function fetchKlines(exchange: string, pair: string) {
  if (exchange === "hyperliquid") {
    return fetchHLKlines(pair);
  }
  if (exchange === "mexc") {
    const sym = getMexcSymbol(pair);
    const [k15, k4h] = await Promise.all([fetchMEXCKlines(sym, "15m", 400), fetchMEXCKlines(sym, "4h", 200)]);
    return { klines15m: k15, klines4h: k4h };
  }
  const inst = getOKXInstId(pair);
  const [k15, k4h] = await Promise.all([fetchOKXKlines(inst, "15m", 400), fetchOKXKlines(inst, "4H", 200)]);
  return { klines15m: k15, klines4h: k4h };
}

// ── Exchange order placement ──────────────────────────────────

async function hlGetAssetId(coin: string): Promise<number> {
  const metaRes = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });
  const [meta] = (await metaRes.json()) as [any, any[]];
  const idx = meta.universe.findIndex((a: any) => a.name === coin);
  if (idx === -1) throw new Error("Coin not found: " + coin);
  return idx;
}

async function placeHLOrder(side: "buy" | "sell", size: string, coin: string = "BTC") {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { keccak256, toBytes, toHex } = await import("viem");
  const { encode: msgpackEncode } = await import("@msgpack/msgpack");
  const pk = process.env.HYPERLIQUID_PRIVATE_KEY;
  if (!pk) throw new Error("HYPERLIQUID_PRIVATE_KEY not set");
  const wallet = privateKeyToAccount(pk as `0x${string}`);

  const assetId = await hlGetAssetId(coin);

  // Get mid price
  const midsRes = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
  });
  const mids = (await midsRes.json()) as Record<string, string>;
  const mid = parseFloat(mids[coin] ?? "0");
  if (mid === 0) throw new Error("No BTC mid price");
  const price = Math.round((side === "buy" ? mid * 1.05 : mid * 0.95) * 10) / 10;

  const action = {
    type: "order",
    orders: [{ a: assetId, b: side === "buy", p: String(price), s: size, r: false, t: { limit: { tif: "Ioc" } } }],
    grouping: "na",
  };

  // Sign
  const actionBytes = msgpackEncode(action);
  const nonce = Date.now();
  const nonceBytes = new Uint8Array(8);
  new DataView(nonceBytes.buffer).setBigUint64(0, BigInt(nonce));
  const hashInput = new Uint8Array(actionBytes.length + 9);
  hashInput.set(new Uint8Array(actionBytes), 0);
  hashInput.set(nonceBytes, actionBytes.length);
  hashInput[actionBytes.length + 8] = 0x00;
  const hash = keccak256(hashInput);

  const sig = await wallet.signTypedData({
    domain: { chainId: 1337, name: "Exchange", verifyingContract: "0x0000000000000000000000000000000000000000", version: "1" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: "b", connectionId: hash },
  });

  const sigBytes = toBytes(sig);
  const body = {
    action, nonce,
    signature: { r: toHex(sigBytes.slice(0, 32)), s: toHex(sigBytes.slice(32, 64)), v: sigBytes[64] },
    vaultAddress: null, expiresAfter: null,
  };

  const res = await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await res.json();
  if (result.status === "err") throw new Error("HL order: " + JSON.stringify(result));
  return result;
}

async function placeOKXOrder(side: "buy" | "sell", size: string, leverage: string, pair: string = "BTC") {
  const apiKey = process.env.OKX_API_KEY;
  const secret = process.env.OKX_SECRET_KEY;
  const pass = process.env.OKX_PASSPHRASE;
  if (!apiKey || !secret || !pass) throw new Error("OKX not configured");

  const sign = async (ts: string, method: string, path: string, body: string) => {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(ts + method.toUpperCase() + path + body));
    return btoa(String.fromCharCode(...new Uint8Array(sig)));
  };

  const ts = new Date().toISOString();
  const hdrs: Record<string, string> = { "OK-ACCESS-KEY": apiKey, "OK-ACCESS-TIMESTAMP": ts, "OK-ACCESS-PASSPHRASE": pass, "x-simulated-trading": "1", "Content-Type": "application/json" };

  // Set leverage
  const instId = pair + "-USDT-SWAP";
  const levBody = JSON.stringify({ instId, lever: leverage, mgnMode: "cross" });
  await fetch("https://www.okx.com/api/v5/account/set-leverage", { method: "POST", headers: { ...hdrs, "OK-ACCESS-SIGN": await sign(ts, "POST", "/api/v5/account/set-leverage", levBody) }, body: levBody });

  // Place order
  const orderBody = JSON.stringify({ instId, tdMode: "cross", side, ordType: "market", sz: size });
  const res = await fetch("https://www.okx.com/api/v5/trade/order", { method: "POST", headers: { ...hdrs, "OK-ACCESS-SIGN": await sign(ts, "POST", "/api/v5/trade/order", orderBody) }, body: orderBody });
  const data = await res.json();
  if (data.code !== "0") throw new Error("OKX order: " + data.msg);
  return data.data?.[0];
}

async function placeMEXCOrder(side: "BUY" | "SELL", quantity: string, pair: string = "BTC") {
  const apiKey = process.env.MEXC_API_KEY;
  const secret = process.env.MEXC_SECRET_KEY;
  if (!apiKey || !secret) throw new Error("MEXC not configured");

  const ts = Date.now().toString();
  const bodyStr = JSON.stringify({ symbol: pair + "USDT", side, type: "MARKET", quantity });
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBytes = await crypto.subtle.sign("HMAC", key, enc.encode(apiKey + ts + bodyStr));
  const sig = Array.from(new Uint8Array(sigBytes)).map((b) => b.toString(16).padStart(2, "0")).join("");

  const res = await fetch("https://api.mexc.com/api/v3/order?timestamp=" + ts + "&signature=" + sig, {
    method: "POST", headers: { "Content-Type": "application/json", "X-MEXC-APIKEY": apiKey }, body: bodyStr,
  });
  const data = await res.json();
  if (data.code && data.code !== 0) throw new Error("MEXC: " + data.msg);
  return data;
}

// ── Cron entry point ──────────────────────────────────────────

/**
 * Server-side bot scan — called by Convex cron every 60 seconds.
 * Reads all enabled bots from the database, runs the strategy,
 * and places trades when signals fire.
 */
export const botScan = action({
  args: {},
  handler: async (ctx): Promise<any> => {
    // Read all bot states from DB
    const allBots = await ctx.runQuery(api.bot._getAllBots);
    const activeBots = (allBots as any[]).filter((b) => b.enabled);

    if (activeBots.length === 0) {
      return { scanned: 0, message: "No active bots" };
    }

    const results: any[] = [];

    for (const bot of activeBots) {
      const exchange = bot.exchange ?? "okx";
      const pairs: string[] = bot.pairs ?? ["BTC"];
      const lastSignalTimes: Record<string, number> = bot.lastSignalTimes ?? {};

      for (const pair of pairs) {
        try {
          const { klines15m, klines4h } = await fetchKlines(exchange, pair);

          if (klines15m.length < 60 || klines4h.length < 30) {
            results.push({ userId: bot.userId, pair, action: "skip", reason: "Insufficient data" });
            continue;
          }

          const signals = scanForSignals(klines15m, klines4h, 5, "macd");
          const currentPrice = klines15m[klines15m.length - 1].close;

          if (signals.length === 0) {
            results.push({ userId: bot.userId, pair, action: "scan", reason: "No signals" });
            continue;
          }

          const latest = signals[signals.length - 1];
          const pairLastTime = lastSignalTimes[pair] ?? 0;
          const isNew = latest.time > pairLastTime;

          if (!isNew) {
            results.push({ userId: bot.userId, pair, action: "scan", reason: "Signal already executed" });
            continue;
          }

          // Place the trade
          if (exchange === "hyperliquid") {
            await placeHLOrder(latest.type === "LONG" ? "buy" : "sell", bot.orderSize, pair);
          } else if (exchange === "mexc") {
            await placeMEXCOrder(latest.type === "LONG" ? "BUY" : "SELL", bot.orderSize, pair);
          } else {
            await placeOKXOrder(latest.type === "LONG" ? "buy" : "sell", bot.orderSize, bot.leverage, pair);
          }

          // Update per-pair signal time
          lastSignalTimes[pair] = latest.time;

          results.push({ userId: bot.userId, pair, action: "trade", signal: latest.type, price: currentPrice, exchange });
        } catch (err: any) {
          results.push({ userId: bot.userId, pair, action: "error", reason: err.message });
        }
      }

      // Record all results for this bot
      await ctx.runMutation(api.bot.botRecordScan, {
        botId: bot._id,
        lastScanResult: results.filter((r) => r.userId === bot.userId).map((r) => r.pair + ":" + r.action).join(", "),
        lastSignalTimes,
      });
    }

    return { scanned: activeBots.length, results };
  },
});
