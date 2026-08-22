/** Why no SHORT on NEAR? Run the exact bot pipeline gate-by-gate. */
import { getCurrentState, scanForSignals } from "./src/lib/strategy";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Hour4: 14400 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchK(symbol: string, interval: string, bars: number): Promise<Kline[]> {
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  const step = STEP_SEC[interval];
  while (out.length < bars) {
    const start = end - 999 * step;
    let json: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await fetch(`${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`);
        json = await res.json();
        if (json.success) break;
      } catch { /* retry */ }
      await sleep(1200 * (attempt + 1));
    }
    if (!json?.success || !json.data?.time?.length) break;
    const d = json.data;
    for (let i = 0; i < d.time.length; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000, quoteVolume: 0, trades: 0, isClosed: true });
    }
    end = start - 1;
    if (d.time.length < 900) break;
    await sleep(250);
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
}

async function main() {
  const coin = "NEAR";
  const cfg = getPairConfig(coin);
  const [k15, k4h] = await Promise.all([
    fetchK(`${coin}_USDT`, "Min15", 400),
    fetchK(`${coin}_USDT`, "Hour4", 200),
  ]);
  const st = getCurrentState(k15, k4h, 5, cfg.ema15m, "macd");

  console.log(`=== ${coin} — live pipeline check ===`);
  console.log(`Last 15m close:   ${k15[k15.length - 1].close}`);
  console.log(`15m EMA${cfg.ema15m}:        ${st.ema50_15m.toFixed(4)}`);
  console.log(`Broke BELOW EMA:  ${st.brokeBelowEma}`);
  console.log(`Broke ABOVE EMA:  ${st.brokeAboveEma}`);
  console.log(`Lower High formed:${st.lowerHighFormed}  (last swing high ${st.lastSwingHigh?.price?.toFixed(4) ?? "-"} @ ${st.lastSwingHigh ? new Date(st.lastSwingHigh.time).toISOString().slice(5, 16) : "-"}, prev ${st.prevSwingHigh?.price?.toFixed(4) ?? "-"})`);
  console.log(`Higher Low formed:${st.higherLowFormed}  (last swing low ${st.lastSwingLow?.price?.toFixed(4) ?? "-"}, prev ${st.prevSwingLow?.price?.toFixed(4) ?? "-"})`);
  console.log(`4H filter LONG:   ${st.fourHourFilterLong}   (hist ${st.macdHistogram4h?.toFixed(5)})`);
  console.log(`4H filter SHORT:  ${st.fourHourFilterShort}`);
  const sigs = scanForSignals(k15, k4h, 5, "macd", cfg.ema15m);
  console.log(`Signals in last 400 bars: ${sigs.length}`);
  for (const s of sigs.slice(-6)) {
    console.log(`  ${new Date(s.time).toISOString().slice(5, 16)} ${s.type} @ ${s.price.toFixed(4)} — ${s.reason}`);
  }
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
