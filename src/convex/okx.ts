/**
 * OKX Demo Trading API integration.
 *
 * API keys are read from environment variables (set via Freebuff Keys tab):
 *   OKX_API_KEY, OKX_SECRET_KEY, OKX_PASSPHRASE
 *
 * The x-simulated-trading: 1 header routes all orders to OKX's demo environment.
 * All actions execute server-side — keys never reach the client.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import type { Kline } from "../lib/types";
import { scanForSignals } from "../lib/strategy";

const OKX_BASE = "https://www.okx.com";

// ── Helpers ───────────────────────────────────────────────────

function getCredentials() {
  const apiKey = process.env.OKX_API_KEY;
  const secretKey = process.env.OKX_SECRET_KEY;
  const passphrase = process.env.OKX_PASSPHRASE;

  if (!apiKey || !secretKey || !passphrase) {
    throw new Error(
      "OKX credentials not configured. Add OKX_API_KEY, OKX_SECRET_KEY, and OKX_PASSPHRASE in the project's Keys/API keys tab.",
    );
  }
  return { apiKey, secretKey, passphrase };
}

/**
 * Sign a request per OKX's HMAC-SHA256 + Base64 spec.
 */
async function sign(
  timestamp: string,
  method: string,
  path: string,
  body: string,
  secretKey: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secretKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = timestamp + method.toUpperCase() + path + body;
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

/**
 * Make an authenticated OKX API request (demo mode).
 */
async function okxRequest(
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const { apiKey, secretKey, passphrase } = getCredentials();
  const timestamp = new Date().toISOString();
  const bodyStr = body ? JSON.stringify(body) : "";
  const sig = await sign(timestamp, method, path, bodyStr, secretKey);

  const headers: Record<string, string> = {
    "OK-ACCESS-KEY": apiKey,
    "OK-ACCESS-SIGN": sig,
    "OK-ACCESS-TIMESTAMP": timestamp,
    "OK-ACCESS-PASSPHRASE": passphrase,
    "x-simulated-trading": "1", // ← routes to demo environment
    "Content-Type": "application/json",
  };

  const res = await fetch(`${OKX_BASE}${path}`, {
    method,
    headers,
    body: bodyStr || undefined,
  });

  const data = await res.json();
  if (data.code !== "0") {
    throw new Error(`OKX API error ${data.code}: ${data.msg}`);
  }
  return data.data;
}

// ── Actions ───────────────────────────────────────────────────

/** Get demo account balance */
export const getBalance = action({
  args: {},
  handler: async () => {
    const data = await okxRequest("GET", "/api/v5/account/balance");
    const details = (data as any[])?.[0]?.details ?? [];
    const usdt = details.find((d: any) => d.ccy === "USDT");
    return {
      totalEq: (data as any[])?.[0]?.totalEq ?? "0",
      availableEq: usdt?.availEq ?? "0",
      frozenBal: usdt?.frozenBal ?? "0",
    };
  },
});

/** Get current BTC-USDT price */
export const getPrice = action({
  args: {},
  handler: async () => {
    const data = await okxRequest("GET", "/api/v5/market/ticker?instId=BTC-USDT-SWAP");
    const ticker = (data as any[])?.[0];
    return {
      last: ticker?.last ?? "0",
      bid: ticker?.bidPx ?? "0",
      ask: ticker?.askPx ?? "0",
    };
  },
});

/** Place a market order on BTC-USDT perpetual futures (demo) */
export const placeOrder = action({
  args: {
    side: v.union(v.literal("buy"), v.literal("sell")),
    size: v.string(), // number of contracts (e.g. "1")
    leverage: v.string(), // e.g. "50"
  },
  handler: async (_, args) => {
    // Set leverage first
    await okxRequest("POST", "/api/v5/account/set-leverage", {
      instId: "BTC-USDT-SWAP",
      lever: args.leverage,
      mgnMode: "cross",
    });

    // Place market order
    const data = await okxRequest("POST", "/api/v5/trade/order", {
      instId: "BTC-USDT-SWAP",
      tdMode: "cross",
      side: args.side,
      ordType: "market",
      sz: args.size,
    });

    const order = (data as any[])?.[0];
    return {
      ordId: order?.ordId,
      sCode: order?.sCode,
      sMsg: order?.sMsg,
    };
  },
});

/** Close an open position on BTC-USDT perpetual futures (demo) */
export const closePosition = action({
  args: {},
  handler: async () => {
    const data = await okxRequest("POST", "/api/v5/trade/close-position", {
      instId: "BTC-USDT-SWAP",
      mgnMode: "cross",
    });
    return data;
  },
});

/** Get open positions */
export const getPositions = action({
  args: {},
  handler: async () => {
    const data = await okxRequest("GET", "/api/v5/account/positions?instId=BTC-USDT-SWAP");
    return (data as any[])?.map((p: any) => ({
      posId: p.posId,
      posSide: p.posSide,
      pos: p.pos,
      avgPx: p.avgPx,
      upl: p.upl,
      uplRatio: p.uplRatio,
      lever: p.lever,
      liqPx: p.liqPx,
    })) ?? [];
  },
});

/** Get recent trade history */
export const getTradeHistory = action({
  args: {},
  handler: async () => {
    const data = await okxRequest("GET", "/api/v5/trade/fills-history?instType=SWAP&instId=BTC-USDT-SWAP&limit=50");
    return (data as any[])?.map((t: any) => ({
      fillId: t.fillId,
      orderId: t.orderId,
      side: t.side,
      price: t.fillPx,
      size: t.fillSz,
      fee: t.fee,
      feeCcy: t.feeCcy,
      ts: t.ts,
    })) ?? [];
  },
});

/** Set up demo account with initial leverage */
export const setupDemo = action({
  args: {
    leverage: v.string(),
  },
  handler: async (_, args) => {
    await okxRequest("POST", "/api/v5/account/set-leverage", {
      instId: "BTC-USDT-SWAP",
      lever: args.leverage,
      mgnMode: "cross",
    });
    return { ok: true };
  },
});

// ── Public API helpers (no auth) ───────────────────────────────

/**
 * Fetch klines from OKX public API (no auth needed).
 * Returns oldest-first order (reverses OKX's newest-first response).
 */
async function fetchOKXCandles(
  instId: string,
  bar: string,
  limit: number,
  after?: string,
): Promise<Kline[]> {
  const params = new URLSearchParams({
    instId,
    bar,
    limit: String(Math.min(limit, 300)),
  });
  if (after) params.set("after", after);

  const url = `${OKX_BASE}/api/v5/market/candles?${params}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OKX candles error: ${res.status}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);

  // OKX format: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
  return (data.data as string[][]).map((r) => ({
    openTime: parseInt(r[0]),
    open: parseFloat(r[1]),
    high: parseFloat(r[2]),
    low: parseFloat(r[3]),
    close: parseFloat(r[4]),
    volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899_999,
    quoteVolume: parseFloat(r[7]),
    trades: 0,
    isClosed: r[8] === "1",
  })).reverse(); // OKX returns newest-first → we need oldest-first
}

/**
 * Fetch klines in paginated chunks from OKX.
 */
async function fetchKlines(
  instId: string,
  bar: string,
  totalBars: number,
): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let after: string | undefined;

  while (remaining > 0) {
    const batchSize = Math.min(remaining, 300);
    const batch = await fetchOKXCandles(instId, bar, batchSize, after);
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    after = String(batch[0].openTime - 1);
    await new Promise((r) => setTimeout(r, 100));
  }

  // Dedup by openTime
  const seen = new Set<number>();
  return all.filter((k) => {
    if (seen.has(k.openTime)) return false;
    seen.add(k.openTime);
    return true;
  });
}

// ── Bot Actions ────────────────────────────────────────────────

/**
 * Fetch live 15m and 4h klines from OKX (public, no auth needed).
 * Returns enough data for the strategy engine to compute EMAs,
 * detect pivots, and scan for signals.
 */
export const getKlines = action({
  args: {},
  handler: async () => {
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines("BTC-USDT", "15m", 400), // ~4 days of 15m data
      fetchKlines("BTC-USDT", "4H", 200),  // ~33 days of 4h data
    ]);
    return { klines15m, klines4h };
  },
});

/**
 * Run a full bot cycle:
 * 1. Fetch live klines from OKX
 * 2. Run the strategy engine (MACD-filtered scan)
 * 3. Check for new signals since last execution
 * 4. Check current positions
 * 5. If signal found and no open position, place the trade
 *
 * Returns what happened so the frontend can display it.
 */
export const scanAndTrade = action({
  args: {
    lastSignalTime: v.optional(v.number()), // timestamp of last executed signal
    leverage: v.string(),
    orderSize: v.string(),
  },
  handler: async (_, args) => {
    // 1. Fetch live data
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines("BTC-USDT", "15m", 400),
      fetchKlines("BTC-USDT", "4H", 200),
    ]);

    if (klines15m.length < 60 || klines4h.length < 30) {
      return {
        action: "skip",
        reason: `Insufficient data: ${klines15m.length} × 15m, ${klines4h.length} × 4h`,
        signals: [],
        newSignal: null,
      };
    }

    // 2. Run strategy engine with MACD filter
    const signals = scanForSignals(klines15m, klines4h, 5, "macd");

    if (signals.length === 0) {
      return {
        action: "scan",
        reason: "No signals in current data window",
        signals: [],
        newSignal: null,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 3. Find the latest signal
    const latestSignal = signals[signals.length - 1];

    // Check if this is a new signal (newer than last executed)
    const isNewSignal = !args.lastSignalTime || latestSignal.time > args.lastSignalTime;

    if (!isNewSignal) {
      return {
        action: "scan",
        reason: `Latest signal (${new Date(latestSignal.time).toISOString()}) already executed`,
        signals: signals.slice(-5),
        newSignal: null,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 4. Check existing positions
    const positions = await okxRequest(
      "GET",
      "/api/v5/account/positions?instId=BTC-USDT-SWAP",
    );
    const activePositions = (positions as any[]).filter(
      (p) => parseFloat(p.pos) !== 0,
    );

    if (activePositions.length > 0) {
      return {
        action: "hold",
        reason: `Already in position (${activePositions[0].pos} ${activePositions[0].posSide}) — skipping new signal`,
        signals: signals.slice(-5),
        newSignal: latestSignal,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 5. Place the trade
    const side = latestSignal.type === "LONG" ? "buy" : "sell";

    try {
      // Set leverage
      await okxRequest("POST", "/api/v5/account/set-leverage", {
        instId: "BTC-USDT-SWAP",
        lever: args.leverage,
        mgnMode: "cross",
      });

      // Place market order
      const orderData = await okxRequest("POST", "/api/v5/trade/order", {
        instId: "BTC-USDT-SWAP",
        tdMode: "cross",
        side,
        ordType: "market",
        sz: args.orderSize,
      });

      const order = (orderData as any[])?.[0];

      return {
        action: "trade",
        reason: `${latestSignal.type} signal executed — ${latestSignal.reason}`,
        newSignal: latestSignal,
        order: {
          ordId: order?.ordId,
          sCode: order?.sCode,
          sMsg: order?.sMsg,
        },
        currentPrice: klines15m[klines15m.length - 1].close,
        signals: signals.slice(-5),
      };
    } catch (err: any) {
      return {
        action: "error",
        reason: `Order failed: ${err.message}`,
        newSignal: latestSignal,
        currentPrice: klines15m[klines15m.length - 1].close,
        signals: signals.slice(-5),
      };
    }
  },
});
