/**
 * Client-side MEXC live futures kline fetching (public contract API, no keys).
 *
 * Uses the SAME data source as the MEXC paper trader, so backtest results
 * match paper-trading conditions exactly. MEXC has no native 3m candles,
 * so "3m" is aggregated from 1m (same as the live scanner).
 */
import type { Kline } from "./types";

const BASE = "https://contract.mexc.com";

const INTERVALS: Record<string, { mexc: string; sec: number }> = {
  "1m": { mexc: "Min1", sec: 60 },
  "5m": { mexc: "Min5", sec: 300 },
  "15m": { mexc: "Min15", sec: 900 },
  "30m": { mexc: "Min30", sec: 1800 },
  "1h": { mexc: "Min60", sec: 3600 },
  "4h": { mexc: "Hour4", sec: 14400 },
  "1d": { mexc: "Day1", sec: 86400 },
};

async function fetchRaw(
  coin: string,
  intervalKey: string,
  bars: number,
): Promise<Kline[]> {
  const iv = INTERVALS[intervalKey];
  if (!iv) throw new Error(`Unsupported MEXC interval: ${intervalKey}`);
  const symbol = `${coin}_USDT`;

  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);

  while (collected.length < bars) {
    const start = end - 999 * iv.sec;
    const url = `${BASE}/api/v1/contract/kline/${symbol}?interval=${iv.mexc}&start=${start}&end=${end}`;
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
        closeTime: d.time[i] * 1000 + iv.sec * 1000,
        quoteVolume: d.amount?.[i] ?? 0,
        trades: 0,
        isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break; // reached listing date
  }

  collected.sort((a, b) => a.openTime - b.openTime);
  // Only fully-closed candles — drop the still-forming last bar
  const nowMs = Date.now();
  const closed = collected.filter((k) => k.closeTime <= nowMs);
  return closed.slice(-bars);
}

/** Aggregate fully-closed 1m candles into 3m candles */
function aggregate1mTo3m(klines1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < klines1m.length; i += 3) {
    const chunk = klines1m.slice(i, i + 3);
    if (chunk.length < 3) break;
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

/**
 * Fetch up to `bars` closed candles for a coin (e.g. "BTC") at the given
 * interval ("3m" | "15m" | "4h" ...). Paginates automatically.
 */
export async function fetchMexcLiveKlines(
  coin: string,
  interval: string,
  bars: number,
): Promise<Kline[]> {
  if (interval === "3m") {
    const raw = await fetchRaw(coin, "1m", bars * 3 + 3);
    return aggregate1mTo3m(raw).slice(-bars);
  }
  return fetchRaw(coin, interval, bars);
}
