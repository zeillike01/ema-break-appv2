/**
 * Bot state management — queries, mutations, and server-side scan action.
 *
 * The botScan action is called by the Convex cron every 60 seconds.
 * It reads all enabled bots, runs the strategy, and places trades.
 */
import { v } from "convex/values";
import { query, mutation, action } from "./_generated/server";
import { scanForSignals, checkEma3mFilter } from "../lib/strategy";
import { sendTelegramMessage, formatTradeAlert } from "./telegram";
import { getPairConfig, calculatePositionSize } from "../lib/pair-config";
import type { Kline } from "../lib/types";
import { api } from "./_generated/api";

// ── Queries & Mutations ───────────────────────────────────────

/** Get bot state — single shared record across all sessions */
export const getBotState = query({
  args: {},
  handler: async (ctx) => {
    const state = await ctx.db
      .query("botState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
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

    const BOT_NAME = "main";
    const existing = await ctx.db
      .query("botState")
      .withIndex("by_name", (q) => q.eq("name", BOT_NAME))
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
        name: BOT_NAME,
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

/** Record a completed bot scan cycle — targets the single shared "main" bot */
export const recordScan = mutation({
  args: {
    lastSignalTime: v.optional(v.number()),
    lastSignalType: v.optional(v.string()),
    lastScanResult: v.string(),
  },
  handler: async (ctx, args) => {
    const botDoc = await ctx.db
      .query("botState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();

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

/** Get the single shared bot (internal, no auth) */
export const _getMainBot = query({
  args: {},
  handler: async (ctx): Promise<any> => {
    return await ctx.db
      .query("botState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
  },
});

/** Record scan for the shared bot (internal, no auth required) */
export const botRecordScan = mutation({
  args: {
    lastSignalTime: v.optional(v.number()),
    lastSignalType: v.optional(v.string()),
    lastScanResult: v.string(),
    lastSignalTimes: v.optional(v.record(v.string(), v.number())),
    tradesPlaced: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const bot = await ctx.db
      .query("botState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!bot) return;

    const patch: Record<string, unknown> = {
      lastScanTime: Date.now(),
      lastScanResult: args.lastScanResult,
      totalScans: (bot.totalScans ?? 0) + 1,
    };
    if (args.lastSignalTime !== undefined) {
      patch.lastSignalTime = args.lastSignalTime;
      patch.lastSignalType = args.lastSignalType;
    }
    if (args.lastSignalTimes) {
      patch.lastSignalTimes = args.lastSignalTimes;
    }
    if (args.tradesPlaced && args.tradesPlaced > 0) {
      patch.totalTrades = (bot.totalTrades ?? 0) + args.tradesPlaced;
    }
    await ctx.db.patch(bot._id, patch);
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
  const msMap: Record<string, number> = { "3m": 3 * 60_000, "5m": 5 * 60_000, "10m": 10 * 60_000, "15m": 15 * 60_000, "4h": 4 * 3_600_000 };
  const ms = msMap[interval] ?? 15 * 60_000;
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

async function fetchKlines(exchange: string, pair: string, confirmTf = "3m") {
  if (exchange === "hyperliquid") {
    const [k15, k4h, kC] = await Promise.all([
      fetchHLCandles(pair, "15m", 400),
      fetchHLCandles(pair, "4h", 200),
      fetchHLCandles(pair, confirmTf, 200),
    ]);
    return { klines15m: k15, klines4h: k4h, klinesConfirm: kC };
  }
  if (exchange === "mexc") {
    const sym = getMexcSymbol(pair);
    const [k15, k4h, kC] = await Promise.all([
      fetchMEXCKlines(sym, "15m", 400),
      fetchMEXCKlines(sym, "4h", 200),
      fetchMEXCKlines(sym, confirmTf, 200),
    ]);
    return { klines15m: k15, klines4h: k4h, klinesConfirm: kC };
  }
  const inst = getOKXInstId(pair);
  const okxTf = confirmTf === "3m" ? "3m" : confirmTf;
  const [k15, k4h, kC] = await Promise.all([
    fetchOKXKlines(inst, "15m", 400),
    fetchOKXKlines(inst, "4H", 200),
    fetchOKXKlines(inst, okxTf, 200),
  ]);
  return { klines15m: k15, klines4h: k4h, klinesConfirm: kC };
}

// ── Exchange order placement ──────────────────────────────────

/** Max open positions the bot allows across all pairs at once */
const MAX_CONCURRENT_TRADES = 3;

/** Fetch currently open Hyperliquid positions (coin list) */
async function hlGetOpenPositions(): Promise<Array<{ coin: string; szi: number }>> {
  const pk = process.env.HYPERLIQUID_PRIVATE_KEY;
  if (!pk) return [];
  const { privateKeyToAccount } = await import("viem/accounts");
  const wallet = privateKeyToAccount(pk as `0x${string}`);

  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "clearinghouseState", user: wallet.address }),
  });
  const state = (await res.json()) as any;
  return (state?.assetPositions ?? [])
    .filter((p: any) => parseFloat(p.position.szi) !== 0)
    .map((p: any) => ({ coin: p.position.coin as string, szi: parseFloat(p.position.szi) }));
}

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

/** Round price to the correct tick size for each coin on Hyperliquid */
function roundToTickSize(price: number, coin: string): number {
  const tickSizes: Record<string, number> = { BTC: 0.5, ETH: 0.1, HYPE: 0.01, SOL: 0.01, DOGE: 0.00001 };
  const tick = tickSizes[coin] ?? 0.01;
  return Math.round(price / tick) * tick;
}

/** Fetch Hyperliquid account value (USDC balance) */
async function hlGetBalance(): Promise<number> {
  const pk = process.env.HYPERLIQUID_PRIVATE_KEY;
  if (!pk) throw new Error("HYPERLIQUID_PRIVATE_KEY not set");
  const { privateKeyToAccount } = await import("viem/accounts");
  const wallet = privateKeyToAccount(pk as `0x${string}`);

  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "clearinghouseState", user: wallet.address }),
  });
  const state = (await res.json()) as any;
  return parseFloat(state?.crossMarginSummary?.accountValue ?? "0");
}

async function placeHLOrder(side: "buy" | "sell", size: string, coin: string = "BTC", leverage: number = 20) {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { keccak256, toBytes, toHex } = await import("viem");
  const { encode: msgpackEncode } = await import("@msgpack/msgpack");
  const pk = process.env.HYPERLIQUID_PRIVATE_KEY;
  if (!pk) throw new Error("HYPERLIQUID_PRIVATE_KEY not set");
  const wallet = privateKeyToAccount(pk as `0x${string}`);

  const assetId = await hlGetAssetId(coin);

  // Set leverage before placing order
  const maxLev: Record<string, number> = { BTC: 40, ETH: 25, HYPE: 10, SOL: 20, DOGE: 20 };
  const lev = Math.min(leverage, maxLev[coin] ?? 40);
  const levAction = { type: "updateLeverage", asset: assetId, isCross: true, leverage: lev };
  const levBytes = msgpackEncode(levAction);
  const levNonce = Date.now();
  const levNonceBytes = new Uint8Array(8);
  new DataView(levNonceBytes.buffer).setBigUint64(0, BigInt(levNonce));
  const levHashInput = new Uint8Array(levBytes.length + 9);
  levHashInput.set(new Uint8Array(levBytes), 0);
  levHashInput.set(levNonceBytes, levBytes.length);
  levHashInput[levBytes.length + 8] = 0x00;
  const levHash = keccak256(levHashInput);
  const levSig = await wallet.signTypedData({
    domain: { chainId: 1337, name: "Exchange", verifyingContract: "0x0000000000000000000000000000000000000000", version: "1" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: "b", connectionId: levHash },
  });
  const levSigBytes = toBytes(levSig);
  try {
    const levRes = await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: levAction, nonce: levNonce, signature: { r: toHex(levSigBytes.slice(0, 32)), s: toHex(levSigBytes.slice(32, 64)), v: levSigBytes[64] }, vaultAddress: null, expiresAfter: null }),
    });
    const levText = await levRes.text();
    try { JSON.parse(levText); } catch { /* non-JSON response, leverage may have failed */ }
  } catch { /* leverage update failed, continue with order anyway */ }

  // Get mid price
  const midsRes = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
  });
  const midsText = await midsRes.text();
  let mids: Record<string, string>;
  try { mids = JSON.parse(midsText); } catch { throw new Error(`Failed to fetch ${coin} price: ${midsText.substring(0, 200)}`); }
  const mid = parseFloat(mids[coin] ?? "0");
  if (mid === 0) throw new Error(`No ${coin} mid price`);
  const price = roundToTickSize(side === "buy" ? mid * 1.05 : mid * 0.95, coin);
  console.log(`[placeHLOrder] ${coin} ${side}: mid=$${mid}, price=$${price}, size=${size}, assetId=${assetId}, lev=${leverage}`);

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
  const text = await res.text();
  let result: any;
  try { result = JSON.parse(text); } catch { throw new Error(`Hyperliquid API returned non-JSON: ${text.substring(0, 200)}`); }
  if (result.status === "err") throw new Error("HL order: " + JSON.stringify(result));

  // Verify the order actually filled
  const status = result?.response?.data?.statuses?.[0];
  const isFilled = status?.filled !== undefined;
  if (!isFilled) {
    const errorMsg = status?.error ?? JSON.stringify(result);
    throw new Error(`Order rejected by Hyperliquid: ${errorMsg}`);
  }

  // Place SL/TP trigger orders using per-pair config
  const filledPrice = parseFloat(status?.filled?.avgPx ?? String(mid));
  const filledSz = status?.filled?.sz ?? size;
  const isLong = side === "buy";
  const pcfg = getPairConfig(coin);
  const slPrice = roundToTickSize(isLong ? filledPrice * (1 - pcfg.slPct) : filledPrice * (1 + pcfg.slPct), coin);
  const tpPrice = roundToTickSize(isLong ? filledPrice * (1 + pcfg.tpPct) : filledPrice * (1 - pcfg.tpPct), coin);
  console.log(`[placeHLOrder] SL/TP: entry=$${filledPrice}, sl=$${slPrice}, tp=$${tpPrice}, sz=${filledSz}`);

  const slTpAction = {
    type: "order",
    orders: [
      { a: assetId, b: !isLong, p: String(slPrice), s: filledSz, r: true,
        t: { trigger: { isMarket: true, triggerPx: String(slPrice), tpsl: "sl" } } },
      { a: assetId, b: !isLong, p: String(tpPrice), s: filledSz, r: true,
        t: { trigger: { isMarket: true, triggerPx: String(tpPrice), tpsl: "tp" } } },
    ],
    grouping: "na",
  };
  const slTpBytes = msgpackEncode(slTpAction);
  const slTpNonce = Date.now();
  const slTpNonceBytes = new Uint8Array(8);
  new DataView(slTpNonceBytes.buffer).setBigUint64(0, BigInt(slTpNonce));
  const slTpHashInput = new Uint8Array(slTpBytes.length + 9);
  slTpHashInput.set(new Uint8Array(slTpBytes), 0);
  slTpHashInput.set(slTpNonceBytes, slTpBytes.length);
  slTpHashInput[slTpBytes.length + 8] = 0x00;
  const slTpHash = keccak256(slTpHashInput);
  const slTpSig = await wallet.signTypedData({
    domain: { chainId: 1337, name: "Exchange", verifyingContract: "0x0000000000000000000000000000000000000000", version: "1" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: "b", connectionId: slTpHash },
  });
  const slTpSigBytes = toBytes(slTpSig);
  await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: slTpAction, nonce: slTpNonce, signature: { r: toHex(slTpSigBytes.slice(0, 32)), s: toHex(slTpSigBytes.slice(32, 64)), v: slTpSigBytes[64] }, vaultAddress: null, expiresAfter: null }),
  });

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
    const bot = await ctx.runQuery(api.bot._getMainBot) as any;
    if (!bot || !bot.enabled) {
      return { scanned: 0, message: "No active bot" };
    }

    const exchange = bot.exchange ?? "okx";
    const pairs: string[] = bot.pairs ?? ["BTC"];
    const lastSignalTimes: Record<string, number> = bot.lastSignalTimes ?? {};
    const results: any[] = [];

    // Check open positions once per scan cycle (Hyperliquid only)
    let openPositions: Array<{ coin: string; szi: number }> = [];
    if (exchange === "hyperliquid") {
      try {
        openPositions = await hlGetOpenPositions();
      } catch (err: any) {
        console.error("[botScan] Failed to fetch open positions:", err.message);
      }
    }
    let tradesPlaced = 0;

    for (const pair of pairs) {
      try {
        const cfg = getPairConfig(pair);
        const hasConfirm = !!cfg.confirmTf;
        const { klines15m, klines4h, klinesConfirm } = await fetchKlines(exchange, pair, hasConfirm ? cfg.confirmTf : "3m");

        if (klines15m.length < 60 || klines4h.length < 30 || (hasConfirm && klinesConfirm.length < 40)) {
          results.push({ pair, action: "skip", reason: "Insufficient data" });
          continue;
        }

        const signals = scanForSignals(klines15m, klines4h, 5, "macd", cfg.ema15m);
        const currentPrice = klines15m[klines15m.length - 1].close;

        if (signals.length === 0) {
          results.push({ pair, action: "scan", reason: "No signals" });
          continue;
        }

        const latest = signals[signals.length - 1];
        const pairLastTime = lastSignalTimes[pair] ?? 0;
        const isNew = latest.time > pairLastTime;

        if (!isNew) {
          results.push({ pair, action: "scan", reason: "Signal already executed" });
          continue;
        }

        // ── Confirmation EMA filter (skip if confirmTf is empty) ──────
        if (hasConfirm) {
          const confirmCheck = checkEma3mFilter(klinesConfirm, latest.type, cfg.confirmEma);
          if (!confirmCheck.confirmed) {
            results.push({ pair, action: "wait", reason: confirmCheck.label });
            continue;
          }
          console.log(`[botScan] ${pair} ${latest.type} confirmed by ${cfg.confirmTf} EMA ${cfg.confirmEma}: ${confirmCheck.label}`);
        }

        // Position guards: never stack on the same pair, cap total open trades
        if (exchange === "hyperliquid") {
          if (openPositions.some((p) => p.coin === pair)) {
            results.push({ pair, action: "skip", reason: "Position already open on this pair" });
            continue;
          }
          if (openPositions.length >= MAX_CONCURRENT_TRADES) {
            results.push({ pair, action: "skip", reason: `Max concurrent trades (${MAX_CONCURRENT_TRADES}) reached` });
            continue;
          }
        }

        // Calculate position size
        let size = bot.orderSize;
        if (exchange === "hyperliquid") {
          // Dynamic risk-based sizing for Hyperliquid
          const balance = await hlGetBalance();
          const pcfg = getPairConfig(pair);
          const sizeCalc = calculatePositionSize(balance, currentPrice, pair, Math.min(parseInt(bot.leverage), pcfg.maxLev));
          size = sizeCalc.toFixed(pair === "HYPE" ? 0 : pair === "ETH" ? 2 : 3);
        }

        // Place the trade
        if (exchange === "hyperliquid") {
          await placeHLOrder(latest.type === "LONG" ? "buy" : "sell", size, pair, parseInt(bot.leverage));
        } else if (exchange === "mexc") {
          await placeMEXCOrder(latest.type === "LONG" ? "BUY" : "SELL", size, pair);
        } else {
          await placeOKXOrder(latest.type === "LONG" ? "buy" : "sell", size, bot.leverage, pair);
        }

        lastSignalTimes[pair] = latest.time;
        tradesPlaced++;
        // Track the new position locally so later pairs in this same scan respect the caps
        if (exchange === "hyperliquid") {
          openPositions.push({ coin: pair, szi: latest.type === "LONG" ? 1 : -1 });
        }
        results.push({ pair, action: "trade", signal: latest.type, price: currentPrice, exchange });

        // Send Telegram alert
        try {
          const pcfg = getPairConfig(pair);
          const slPrice = latest.type === "LONG"
            ? currentPrice * (1 - pcfg.slPct)
            : currentPrice * (1 + pcfg.slPct);
          const tpPrice = latest.type === "LONG"
            ? currentPrice * (1 + pcfg.tpPct)
            : currentPrice * (1 - pcfg.tpPct);
          const alertMsg = formatTradeAlert("OPENED", pair, latest.type, currentPrice, {
            sl: slPrice,
            tp: tpPrice,
            leverage: Math.min(parseInt(bot.leverage), pcfg.maxLev),
            size,
          });
          await sendTelegramMessage(alertMsg);
        } catch { /* don't fail the scan if telegram is down */ }
      } catch (err: any) {
        results.push({ pair, action: "error", reason: err.message });
      }
    }

    // Send scan summary if trades were placed
    if (tradesPlaced > 0) {
      try {
        const summaryParts = results.map((r) => ({
          pair: r.pair,
          action: r.action,
        }));
        const { formatScanSummary } = await import("./telegram");
        await sendTelegramMessage(formatScanSummary(summaryParts));
      } catch { /* ignore */ }
    }

    // Record scan results
    await ctx.runMutation(api.bot.botRecordScan, {
      lastScanResult: results.map((r) => r.pair + ":" + r.action).join(", "),
      lastSignalTimes,
      tradesPlaced,
    });

    return { scanned: 1, results };
  },
});
