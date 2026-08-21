/**
 * Client-side Hyperliquid kline fetching (candleSnapshot).
 *
 * Uses the SAME data source as the live bot (Hyperliquid testnet info API),
 * so backtest results match live trading conditions.
 */
import type { Kline } from "./types";

const HL_INFO_URL = "https://api.hyperliquid-testnet.xyz/info";

/** Max candles per candleSnapshot request (Hyperliquid limit = 5000) */
const MAX_PER_REQ = 5000;

const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000,
  "3m": 3 * 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 3_600_000,
  "4h": 4 * 3_600_000,
};

interface RawCandle {
  t: number;
  T?: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
  n?: number;
}

/**
 * Fetch up to `bars` closed candles for a coin (e.g. "BTC") at the given
 * interval ("3m" | "15m" | "4h" ...). Paginates automatically for requests
 * larger than 5000 bars.
 */
export async function fetchHLKlines(
  coin: string,
  interval: string,
  bars: number,
): Promise<Kline[]> {
  const ms = INTERVAL_MS[interval];
  if (!ms) throw new Error(`Unsupported Hyperliquid interval: ${interval}`);

  const endTime = Date.now();
  const startTime = endTime - bars * ms;

  const raw: RawCandle[] = [];
  let cursor = startTime;

  while (cursor < endTime) {
    const res = await fetch(HL_INFO_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "candleSnapshot",
        req: { coin, interval, startTime: cursor, endTime },
      }),
    });
    if (!res.ok) throw new Error(`HL candles HTTP ${res.status}`);
    const chunk = (await res.json()) as RawCandle[];
    if (!Array.isArray(chunk) || chunk.length === 0) break;

    raw.push(...chunk);

    // Advance past the last candle received
    const lastT = chunk[chunk.length - 1].t;
    cursor = lastT + ms;

    // Fewer than the cap means we've reached the present
    if (chunk.length < MAX_PER_REQ) break;
  }

  return raw.slice(-bars).map((r) => ({
    openTime: r.t,
    open: parseFloat(r.o),
    high: parseFloat(r.h),
    low: parseFloat(r.l),
    close: parseFloat(r.c),
    volume: parseFloat(r.v),
    closeTime: r.T ?? r.t + ms,
    quoteVolume: 0,
    trades: r.n ?? 0,
    isClosed: true,
  }));
}
