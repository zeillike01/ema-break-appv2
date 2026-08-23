import { scanForSignals } from "./src/lib/strategy";

const MEXC_BASE = "https://contract.mexc.com";
const IV: Record<string, string> = { "15m": "Min15", "4h": "Hour4" };

async function fetchKlines(symbol: string, interval: string, bars: number): Promise<any[]> {
  const iv = IV[interval];
  const stepSec = interval === "4h" ? 14400 : 900;
  const end = Math.floor(Date.now() / 1000);
  let collected: any[] = [];
  let cursor = end;
  while (collected.length < bars) {
    const s = cursor - 999 * stepSec;
    const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${s}&end=${cursor}`;
    const res = await fetch(url);
    const json: any = await res.json();
    const d = json.data;
    if (!d?.time?.length) break;
    const batch = d.time.map((t: number, i: number) => ({
      openTime: t * 1000,
      closeTime: (t + stepSec) * 1000 - 1,
      open: d.open[i],
      high: d.high[i],
      low: d.low[i],
      close: d.close[i],
      volume: d.vol ? Number(d.vol[i]) || 0 : 0,
      closed: true,
    }));
    collected = [...batch, ...collected];
    if (batch.length < 2) break;
    cursor = batch[0].openTime / 1000 - 1;
  }
  return collected.slice(-bars);
}

async function main() {
  const k15 = await fetchKlines("SOL_USDT", "15m", 400);
  const k4h = await fetchKlines("SOL_USDT", "4h", 200);

  console.log("=== SOL Signal Scan ===");
  console.log(`15m bars: ${k15.length}, 4h bars: ${k4h.length}`);
  console.log(`Current time: ${new Date().toISOString()}`);
  console.log(`Last 15m bar: ${new Date(k15[k15.length - 1].closeTime).toISOString()} close=$${k15[k15.length - 1].close}`);
  console.log(`Last 4h bar: ${new Date(k4h[k4h.length - 1].closeTime).toISOString()} close=$${k4h[k4h.length - 1].close}`);

  const signals = scanForSignals(k15, k4h, 4, "macd", 50);
  console.log(`\nSignals found: ${signals.length}`);
  for (const s of signals) {
    const time = new Date(s.time).toISOString();
    console.log(`  ${s.type} @ ${time} price=$${s.price.toFixed(2)}`);
    console.log(`    reason: ${s.reason}`);
  }

  // Check lastSignalTimes
  const LAST_SOL = 1787438700000;
  console.log(`\nlastSignalTimes["SOL"] = ${LAST_SOL} = ${new Date(LAST_SOL).toISOString()}`);
  if (signals.length > 0) {
    const latest = signals[signals.length - 1];
    console.log(`Latest signal time = ${latest.time} = ${new Date(latest.time).toISOString()}`);
    console.log(`latest.time > lastSignalTimes? ${latest.time > LAST_SOL}`);
    console.log(`latest.time <= lastSignalTimes? ${latest.time <= LAST_SOL}`);
  }

  // Check 15m EMA50 state
  const closes15 = k15.map((k: any) => k.close);
  const { calculateEMA } = await import("./src/lib/strategy");
  const ema50 = calculateEMA(closes15, 50);
  const last = k15[k15.length - 1];
  const lastEma = ema50[ema50.length - 1];
  console.log(`\n15m current: price=$${last.close} EMA50=$${lastEma.toFixed(2)} ${last.close > lastEma ? "ABOVE" : "BELOW"}`);

  // Check 4H MACD
  const closes4h = k4h.map((k: any) => k.close);
  const { calculateMACD } = await import("./src/lib/strategy");
  const macd = calculateMACD(closes4h, 8, 17, 9);
  const lastHist = macd.histogram[macd.histogram.length - 2]; // last closed bar
  console.log(`4H MACD histogram (last closed): ${lastHist.toFixed(4)} → longs ${lastHist > 0 ? "allowed" : "blocked"}, shorts ${lastHist < 0 ? "allowed" : "blocked"}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
