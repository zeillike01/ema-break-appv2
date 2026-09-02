/**
 * EMA Momentum Strategy — MEXC Snapshot Fetcher
 *
 * Builds a full Snapshot from MEXC REST API endpoints:
 *   - Klines (1m candles for the pair + BTC)
 *   - Order book depth (20 levels)
 *   - Recent trades (last 500)
 *   - Ticker (last price, 24h volume, open interest)
 *   - Funding rate
 *
 * All functions are async and hit live MEXC endpoints.
 * No caching — fresh data on every call.
 */

import type { DepthLevel, DepthSnapshot, Kline, RecentTrade, Snapshot, Ticker } from "./types";

const MEXC_BASE = "https://api.mexc.com";
const DEPTH_LEVELS = 20;
const RECENT_TRADES_COUNT = 500;

// ── Klines ──

export async function fetchKlines(symbol: string, interval: string, limit: number): Promise<Kline[]> {
  const url = `${MEXC_BASE}/api/v3/klines?symbol=${symbol}USDT&interval=${interval}&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Kline fetch failed: ${res.status} ${symbol}`);
  const raw: any[][] = await res.json();
  return raw.map((k) => ({
    openTime: k[0],
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    closeTime: k[6],
  }));
}

// ── Order Book ──

export async function fetchDepth(symbol: string, limit: number = DEPTH_LEVELS): Promise<DepthSnapshot> {
  const url = `${MEXC_BASE}/api/v3/depth?symbol=${symbol}USDT&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Depth fetch failed: ${res.status} ${symbol}`);
  const raw = await res.json();
  return {
    bids: (raw.bids || []).map((l: any[]) => ({ price: parseFloat(l[0]), size: parseFloat(l[1]) })),
    asks: (raw.asks || []).map((l: any[]) => ({ price: parseFloat(l[0]), size: parseFloat(l[1]) })),
  };
}

// ── Recent Trades ──

export async function fetchRecentTrades(symbol: string, limit: number = RECENT_TRADES_COUNT): Promise<RecentTrade[]> {
  const url = `${MEXC_BASE}/api/v3/trades?symbol=${symbol}USDT&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Trades fetch failed: ${res.status} ${symbol}`);
  const raw = await res.json();
  return raw.map((t: any) => ({
    price: parseFloat(t.price),
    size: parseFloat(t.qty),
    time: t.time,
    isBuyerMaker: t.isBuyerMaker,
  }));
}

// ── Ticker ──

export async function fetchTicker(symbol: string): Promise<Ticker> {
  const url = `${MEXC_BASE}/api/v3/ticker/24hr?symbol=${symbol}USDT`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ticker fetch failed: ${res.status} ${symbol}`);
  const raw = await res.json();
  const depthUrl = `${MEXC_BASE}/api/v3/ticker/bookTicker?symbol=${symbol}USDT`;
  const depthRes = await fetch(depthUrl);
  const depthRaw = depthRes.ok ? await depthRes.json() : { bidPrice: "0", askPrice: "0" };

  return {
    symbol,
    last: parseFloat(raw.lastPrice || "0"),
    bid: parseFloat(depthRaw.bidPrice || "0"),
    ask: parseFloat(depthRaw.askPrice || "0"),
    volume24: parseFloat(raw.quoteVolume || "0"),
    holdVol: 0, // MEXC v3 doesn't expose OI in ticker; set 0
  };
}

// ── Funding Rate ──

export async function fetchFundingRate(symbol: string): Promise<number> {
  try {
    const url = `${MEXC_BASE}/api/v3/funding/fundingRate?symbol=${symbol}USDT`;
    const res = await fetch(url);
    if (!res.ok) return 0;
    const raw = await res.json();
    const rates = Array.isArray(raw) ? raw : [raw];
    if (rates.length === 0) return 0;
    return parseFloat(rates[0].fundingRate || "0");
  } catch {
    return 0;
  }
}

// ── Build Full Snapshot ──

export async function buildSnapshot(
  symbol: string,
  contractSize: number = 1,
): Promise<Snapshot> {
  const [candles, depth, recentTrades, ticker, fundingRate, btcCandles] = await Promise.all([
    fetchKlines(symbol, "1m", 100),      // 1m candles for EMA 8/21
    fetchDepth(symbol, DEPTH_LEVELS),
    fetchRecentTrades(symbol, RECENT_TRADES_COUNT),
    fetchTicker(symbol),
    fetchFundingRate(symbol),
    fetchKlines("BTC", "1m", 30),        // BTC 1m for correlation
  ]);

  const btcLast = btcCandles.length > 0 ? btcCandles[btcCandles.length - 1].close : 0;

  return {
    symbol,
    candles,
    depth,
    recentTrades,
    ticker,
    fundingRate,
    btcCandles,
    btcLast,
    meta: {
      contractSize,
      fetchedAt: Date.now(),
    },
  };
}
