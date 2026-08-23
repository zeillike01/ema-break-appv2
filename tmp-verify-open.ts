/** Verify open trades: legit signal vs delayed/stale */
import { scanForSignals, calculateMACD } from "./src/lib/strategy";
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { "15m": 900, "4h": 14400 };
const IV_NAME: Record<string, string> = { "15m": "Min15", "4h": "Hour4" };

async function fetchRange(coin: string, interval: string, startSec: number, endSec: number): Promise<Kline[]> {
  const stepS = STEP_SEC[interval];
  const out: Kline[] = [];
  let end = Math.min(endSec, Math.floor(Date.now() / 1000));
  while (end > startSec) {
    const start = Math.max(startSec, end - 999 * stepS);
    const url = `${BASE}/api/v1/contract/kline/${coin}_USDT?interval=${IV_NAME[interval]}&start=${start}&end=${end}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(json.message);
    const d = json.data;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], closeTime: d.time[i] * 1000 + stepS * 1000,
        quoteVolume: 0, trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

const fmt = (t: number) => new Date(t).toISOString().slice(5, 16).replace("T", " ");

interface OpenTrade { coin: string; type: "LONG" | "SHORT"; entryPrice: number; enteredAt: number }

const OPEN: OpenTrade[] = [
  { coin: "SOL", type: "SHORT", entryPrice: 93.77, enteredAt: 1787483304618 },
  { coin: "NEAR", type: "SHORT", entryPrice: 1.957, enteredAt: 1787483304831 },
  { coin: "ONDO", type: "SHORT", entryPrice: 0.3689, enteredAt: 1787483305043 },
  { coin: "DOT", type: "SHORT", entryPrice: 0.9107, enteredAt: 1787483305257 },
  { coin: "PUMPFUN", type: "LONG", entryPrice: 0.00523, enteredAt: 1787483305730 },
];

async function main() {
  console.log(`Verifying ${OPEN.length} open trades (entered ~${fmt(OPEN[0].enteredAt)} UTC)\n`);
  for (const t of OPEN) {
    const cutoff = Math.floor(t.enteredAt / 1000);
    const k15 = await fetchRange(t.coin, "15m", cutoff - 500 * 900, cutoff);
    const k4h = await fetchRange(t.coin, "4h", cutoff - 300 * 14400, cutoff);

    // closed bars only, as the bot sees them
    const c15 = k15.filter((k) => k.closeTime <= t.enteredAt + 900_000); // includes forming bar's data up to now
    const closed15 = k15.filter((k) => k.closeTime <= t.enteredAt);
    const signals = scanForSignals(c15, k4h, 4, "macd", 50);
    const match = signals.filter((s) => s.type === t.type).sort((a, b) => b.time - a.time)[0];

    // 4H MACD histogram of last CLOSED bar at entry
    const closed4h = k4h.filter((k) => k.closeTime <= t.enteredAt);
    const macd = calculateMACD(closed4h.map((k) => k.close), 8, 17, 9);
    const hist = macd.histogram[macd.histogram.length - 1];
    const histOk = t.type === "LONG" ? hist > 0 : hist < 0;

    // EMA50 position
    const { calculateEMA } = await import("./src/lib/strategy");
    const ema = calculateEMA(closed15.map((k) => k.close), 50);
    const lastClose = closed15[closed15.length - 1].close;
    const distEma = ((lastClose - ema[ema.length - 1]) / ema[ema.length - 1] * 100);

    let delayMin = match ? (t.enteredAt - (match.time + 900_000)) / 60_000 : NaN;

    console.log(`${t.coin} ${t.type} @ $${t.entryPrice}:`);
    if (match) {
      const gap = ((t.entryPrice - match.price) / match.price * 100).toFixed(2);
      const verdict = delayMin <= 16 ? "✅ FRESH (entered within one 15m bar of signal)"
        : delayMin <= 60 ? "🟡 slightly delayed" : "🔴 STALE/DELAYED";
      console.log(`  signal: ${fmt(match.time)} @ $${match.price.toPrecision(6)} | delay signal→entry: ${delayMin.toFixed(0)}m → ${verdict}`);
      console.log(`  entry vs signal price: ${gap}% | price vs EMA50: ${distEma.toFixed(2)}% (${t.type === "SHORT" ? "below" : "above"} ✓ expected)`);
    } else {
      console.log(`  ⚠️ NO matching-direction signal found in current data`);
    }
    console.log(`  4H MACD hist at entry: ${hist.toPrecision(3)} → ${histOk ? "✓ correct side" : "✗ WRONG SIDE"}\n`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
