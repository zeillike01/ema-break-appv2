import { calculateMACD } from "./src/lib/strategy";
import type { Kline } from "./src/lib/strategy";

const MEXC_BASE = "https://contract.mexc.com";

const IV: Record<string, string> = { "15m": "Min15", "4h": "Hour4" };

async function fetchKlines(symbol: string, interval: string, limit: number): Promise<Kline[]> {
  const stepSec = interval === "4h" ? 14400 : 900;
  const iv = IV[interval];
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - limit * stepSec;
  const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${startSec}&end=${endSec}`;
  const res = await fetch(url);
  const json: any = await res.json();
  if (!json.data || !json.data.time) throw new Error(`MEXC kline error: ${JSON.stringify(json).slice(0, 200)}`);
  const d = json.data;
  return d.time.map((t: number, i: number) => ({
    openTime: t * 1000,
    closeTime: (t + stepSec) * 1000 - 1,
    open: d.open[i],
    high: d.high[i],
    low: d.low[i],
    close: d.close[i],
    volume: d.vol ? Number(d.vol[i]) || 0 : 0,
    closed: true,
  }));
}

async function main() {
  // 4H filter check
  const k4h = await fetchKlines("DOT_USDT", "4h", 300);
  const closes4h = k4h.map((k) => k.close);
  const macd = calculateMACD(closes4h, 8, 17, 9);
  const n = macd.histogram.length;
  console.log("=== DOT 4H MACD(8,17,9) — last closed bars ===");
  for (let i = n - 5; i < n; i++) {
    const hist = macd.histogram[i];
    const dif = macd.macdLine[i];
    const dea = macd.signalLine[i];
    console.log(
      new Date(k4h[i].openTime).toISOString(),
      `close=${closes4h[i]}`,
      `DIF=${dif.toFixed(6)} DEA=${dea.toFixed(6)} HIST=${hist.toFixed(6)}`,
      `→ allowedLong=${hist > 0} allowedShort=${hist < 0}`,
      `(zero-line: DIF${dif >= 0 ? "+" : "-"} DEA${dea >= 0 ? "+" : "-"})`,
    );
  }

  // Find the recent long signal context on 15m
  const k15 = await fetchKlines("DOT_USDT", "15m", 600);
  console.log("\n=== DOT 15m last few closes vs EMA50 ===");
  const { calculateEMA } = await import("./src/lib/strategy");
  const ema = calculateEMA(k15.map((k) => k.close), 50);
  for (let i = k15.length - 6; i < k15.length; i++) {
    console.log(
      new Date(k15[i].closeTime).toISOString(),
      `close=${k15[i].close}`,
      `EMA50=${ema[i].toFixed(5)}`,
      k15[i].close > ema[i] ? "ABOVE" : "below",
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
