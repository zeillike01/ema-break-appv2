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
