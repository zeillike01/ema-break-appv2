import type { Kline } from "./types";

const BINANCE_FUTURES_BASE = "https://fapi.binance.com";

/** Interval strings for Binance API */
export type Interval = "15m" | "4h" | "1h" | "5m" | "3m" | "10m" | "1d";

/**
 * Fetch klines from Binance USDT-M Futures API.
 * This endpoint is public and requires no API key.
 *
 * @param symbol - Trading pair, e.g. "BTCUSDT"
 * @param interval - Candle interval
 * @param limit - Number of candles (max 1500)
 * @param startTime - Optional start time in ms
 * @param endTime - Optional end time in ms
 */
export async function fetchKlines(
  symbol: string,
  interval: Interval,
  limit: number = 500,
  startTime?: number,
  endTime?: number,
): Promise<Kline[]> {
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    interval,
    limit: String(Math.min(limit, 1500)),
  });
  if (startTime) params.set("startTime", String(startTime));
  if (endTime) params.set("endTime", String(endTime));

  const url = `${BINANCE_FUTURES_BASE}/fapi/v1/klines?${params}`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Binance API error: ${res.status} ${res.statusText}`);
  }

  const raw: unknown[][] = await res.json();

  return raw.map((r) => ({
    openTime: r[0] as number,
    open: parseFloat(r[1] as string),
    high: parseFloat(r[2] as string),
    low: parseFloat(r[3] as string),
    close: parseFloat(r[4] as string),
    volume: parseFloat(r[5] as string),
    closeTime: r[6] as number,
    quoteVolume: parseFloat(r[7] as string),
    trades: r[8] as number,
    isClosed: true,
  }));
}

/**
 * Deduplicate an array of Klines by openTime, keeping the first occurrence.
 */
function dedupKlines(klines: Kline[]): Kline[] {
  const seen = new Set<number>();
  const result: Kline[] = [];
  for (const k of klines) {
    if (!seen.has(k.openTime)) {
      seen.add(k.openTime);
      result.push(k);
    }
  }
  return result;
}

/**
 * Fetch historical klines in chunks to handle limits > 1500.
 * Works backwards from `endTime` or current time.
 * Results are deduplicated by openTime.
 */
export async function fetchHistoricalKlines(
  symbol: string,
  interval: Interval,
  totalBars: number,
  endTime?: number,
): Promise<Kline[]> {
  const allKlines: Kline[] = [];
  let remaining = totalBars;
  let end = endTime || Date.now();

  // 15m bars: 15min = 900_000ms
  // 4h bars: 4h = 14_400_000ms
  const intervalMs =
    interval === "5m" ? 300_000
    : interval === "15m" ? 900_000
    : interval === "4h" ? 14_400_000
    : 3_600_000;

  while (remaining > 0) {
    const batchSize = Math.min(remaining, 1500);
    const startTime = end - batchSize * intervalMs;

    const batch = await fetchKlines(symbol, interval, batchSize, startTime, end);
    allKlines.unshift(...batch);

    remaining -= batch.length;
    end = startTime;

    if (batch.length < batchSize) break; // No more data

    // Small delay to be respectful to the API
    await new Promise((r) => setTimeout(r, 100));
  }

  return dedupKlines(allKlines);
}

/**
 * Get current price for a symbol.
 */
export async function fetchPrice(symbol: string): Promise<number> {
  const url = `${BINANCE_FUTURES_BASE}/fapi/v1/ticker/price?symbol=${symbol.toUpperCase()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Price fetch failed: ${res.status}`);
  const data = await res.json();
  return parseFloat(data.price);
}

/**
 * Popular USDT perpetual futures pairs.
 */
export const POPULAR_SYMBOLS = [
  // Bot-traded pairs first (MEXC paper + live book)
  { symbol: "SOLUSDT", base: "SOL" },
  { symbol: "NEARUSDT", base: "NEAR" },
  { symbol: "INJUSDT", base: "INJ" },
  { symbol: "ENAUSDT", base: "ENA" },
  { symbol: "DOTUSDT", base: "DOT" },
  { symbol: "PUMPFUNUSDT", base: "PUMPFUN" },
  { symbol: "FARTCOINUSDT", base: "FARTCOIN" },
  { symbol: "AAVEUSDT", base: "AAVE" },
  { symbol: "HYPEUSDT", base: "HYPE" },
  { symbol: "ARBUSDT", base: "ARB" },
  // Reference pairs
  { symbol: "BTCUSDT", base: "BTC" },
  { symbol: "ETHUSDT", base: "ETH" },
  { symbol: "HYPEUSDT", base: "HYPE" },
  { symbol: "BNBUSDT", base: "BNB" },
  { symbol: "XRPUSDT", base: "XRP" },
  { symbol: "ADAUSDT", base: "ADA" },
  { symbol: "AVAXUSDT", base: "AVAX" },
  { symbol: "LINKUSDT", base: "LINK" },
  { symbol: "UNIUSDT", base: "UNI" },
] as const;
