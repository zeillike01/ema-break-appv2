/**
 * MEXC exchange integration.
 *
 * API keys are read from environment variables (set via Freebuff Keys tab):
 *   MEXC_API_KEY, MEXC_SECRET_KEY
 *
 * All actions execute server-side — keys never reach the client.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import type { Kline } from "../lib/types";
import { scanForSignals } from "../lib/strategy";

const MEXC_SPOT_BASE = "https://api.mexc.com";

// ── Helpers ───────────────────────────────────────────────────

function getCredentials() {
  const apiKey = process.env.MEXC_API_KEY;
  const secretKey = process.env.MEXC_SECRET_KEY;

  if (!apiKey || !secretKey) {
    throw new Error(
      "MEXC credentials not configured. Add MEXC_API_KEY and MEXC_SECRET_KEY in the project's Keys/API keys tab.",
    );
  }
  return { apiKey, secretKey };
}

/**
 * Sign a request per MEXC's HMAC-SHA256 spec.
 * Signature = HMAC-SHA256(apiKey + timestamp + queryString, secretKey)
 */
async function sign(
  apiKey: string,
  secretKey: string,
  timestamp: string,
  queryString: string = "",
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secretKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = apiKey + timestamp + queryString;
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Make an authenticated MEXC API request.
 */
async function mexcRequest(
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const { apiKey, secretKey } = getCredentials();
  const timestamp = Date.now().toString();

  let url = MEXC_SPOT_BASE + path;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-MEXC-APIKEY": apiKey,
  };

  if (method === "GET") {
    const qs = body
      ? Object.entries(body)
          .map(([k, val]) => k + "=" + encodeURIComponent(String(val)))
          .join("&")
      : "";
    const sig = await sign(apiKey, secretKey, timestamp, qs);
    const sep = qs ? "&" : "?";
    url += (qs ? "?" + qs : "") + sep + "timestamp=" + timestamp + "&signature=" + sig;
  } else {
    const bodyStr = body ? JSON.stringify(body) : "";
    const sig = await sign(apiKey, secretKey, timestamp, bodyStr);
    url += "?timestamp=" + timestamp + "&signature=" + sig;
  }

  const res = await fetch(url, { method, headers });
  const data = await res.json();

  if (data.code && data.code !== 0) {
    throw new Error("MEXC API error " + data.code + ": " + data.msg);
  }
  return data;
}

/**
 * Make a public (no auth) MEXC API request.
 */
async function mexcPublic(path: string, params?: Record<string, string>): Promise<unknown> {
  const qs = params ? "?" + new URLSearchParams(params).toString() : "";
  const res = await fetch(MEXC_SPOT_BASE + path + qs);
  if (!res.ok) throw new Error("MEXC API error: " + res.status);
  return res.json();
}

// ── Public Klines ─────────────────────────────────────────────

/**
 * Fetch paginated klines from MEXC spot API.
 */
async function fetchMEXCKlinesHistory(
  symbol: string,
  interval: string,
  totalBars: number,
): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let endTime: number | undefined;

  while (remaining > 0) {
    const batchSize = Math.min(remaining, 1000);
    const params: Record<string, string> = {
      symbol,
      interval,
      limit: String(batchSize),
    };
    if (endTime) params["endTime"] = String(endTime);

    const data = (await mexcPublic("/api/v3/klines", params)) as any[][];
    if (!data || data.length === 0) break;

    const batch: Kline[] = data.map((r) => ({
      openTime: r[0] as number,
      open: parseFloat(r[1]),
      high: parseFloat(r[2]),
      low: parseFloat(r[3]),
      close: parseFloat(r[4]),
      volume: parseFloat(r[5]),
      closeTime: r[6] as number,
      quoteVolume: parseFloat(r[7]),
      trades: 0,
      isClosed: true,
    }));

    all.unshift(...batch);
    remaining -= batch.length;

    if (batch.length < batchSize) break;
    endTime = batch[0].openTime - 1;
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

// ── Actions ───────────────────────────────────────────────────

/** Get current BTC price from MEXC */
export const getPrice = action({
  args: {},
  handler: async () => {
    const data = (await mexcPublic("/api/v3/ticker/24hr", {
      symbol: "BTCUSDT",
    })) as any;
    return {
      last: data?.lastPrice ?? "0",
      bid: data?.bidPx ?? "0",
      ask: data?.askPx ?? "0",
    };
  },
});

/** Get account balance */
export const getBalance = action({
  args: {},
  handler: async () => {
    const data = (await mexcRequest("GET", "/api/v3/account")) as any;
    const balances = data?.balances ?? [];
    const usdt = balances.find((b: any) => b.asset === "USDT");
    return {
      totalEq: usdt?.free ?? "0",
      availableEq: usdt?.free ?? "0",
      frozenBal: usdt?.locked ?? "0",
    };
  },
});

/** Place a market order on MEXC spot */
export const placeOrder = action({
  args: {
    side: v.union(v.literal("BUY"), v.literal("SELL")),
    quantity: v.string(),
  },
  handler: async (_, args) => {
    const data = (await mexcRequest("POST", "/api/v3/order", {
      symbol: "BTCUSDT",
      side: args.side,
      type: "MARKET",
      quantity: args.quantity,
    })) as any;

    return {
      orderId: data?.orderId,
      status: data?.status,
      msg: data?.msg,
    };
  },
});

/** Get recent trades */
export const getTradeHistory = action({
  args: {},
  handler: async () => {
    const data = (await mexcRequest("GET", "/api/v3/myTrades", {
      symbol: "BTCUSDT",
      limit: "50",
    })) as any;
    return (data ?? []).map((t: any) => ({
      fillId: String(t.id),
      orderId: String(t.orderId),
      side: t.isBuyer ? "buy" : "sell",
      price: t.price,
      size: t.qty,
      fee: t.commission,
      feeCcy: t.commissionAsset,
      ts: String(t.time),
    }));
  },
});

/**
 * Fetch live 15m and 4h klines from MEXC (public, no auth).
 */
export const getKlines = action({
  args: {},
  handler: async () => {
    const [klines15m, klines4h] = await Promise.all([
      fetchMEXCKlinesHistory("BTCUSDT", "15m", 400),
      fetchMEXCKlinesHistory("BTCUSDT", "4h", 200),
    ]);
    return { klines15m, klines4h };
  },
});

/**
 * Run a full bot cycle on MEXC:
 * 1. Fetch live klines
 * 2. Run strategy (MACD filter)
 * 3. Check for new signals
 * 4. Place trade if signal found
 */
export const scanAndTrade = action({
  args: {
    lastSignalTime: v.optional(v.number()),
    orderSize: v.string(),
  },
  handler: async (_, args) => {
    // 1. Fetch live data
    const [klines15m, klines4h] = await Promise.all([
      fetchMEXCKlinesHistory("BTCUSDT", "15m", 400),
      fetchMEXCKlinesHistory("BTCUSDT", "4h", 200),
    ]);

    if (klines15m.length < 60 || klines4h.length < 30) {
      return {
        action: "skip",
        reason: "Insufficient data: " + klines15m.length + " x 15m, " + klines4h.length + " x 4h",
        signals: [],
        newSignal: null,
      };
    }

    // 2. Run strategy with MACD filter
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

    // 3. Check latest signal
    const latestSignal = signals[signals.length - 1];
    const isNewSignal = !args.lastSignalTime || latestSignal.time > args.lastSignalTime;

    if (!isNewSignal) {
      return {
        action: "scan",
        reason: "Latest signal already executed",
        signals: signals.slice(-5),
        newSignal: null,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 4. Place the trade
    const side = latestSignal.type === "LONG" ? "BUY" : "SELL";

    try {
      const orderData = (await mexcRequest("POST", "/api/v3/order", {
        symbol: "BTCUSDT",
        side,
        type: "MARKET",
        quantity: args.orderSize,
      })) as any;

      return {
        action: "trade",
        reason: latestSignal.type + " signal executed",
        newSignal: latestSignal,
        order: {
          orderId: orderData?.orderId,
          status: orderData?.status,
          msg: orderData?.msg,
        },
        currentPrice: klines15m[klines15m.length - 1].close,
        signals: signals.slice(-5),
      };
    } catch (err: any) {
      return {
        action: "error",
        reason: "Order failed: " + err.message,
        newSignal: latestSignal,
        currentPrice: klines15m[klines15m.length - 1].close,
        signals: signals.slice(-5),
      };
    }
  },
});
