/** INJ delay audit: when did the signal confirm vs when did the bot enter? */
import { scanForSignals } from "./src/lib/strategy";
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";
const STEP: Record<string, number> = { "15m": 900, "4h": 14400 };
const IV: Record<string, string> = { "15m": "Min15", "4h": "Hour4" };

async function fetchRange(sym: string, interval: string, startSec: number, endSec: number): Promise<Kline[]> {
  const step = STEP[interval];
  const out: Kline[] = [];
  let e = endSec;
  for (;;) {
    const s = Math.max(startSec, e - 999 * step);
    const r = await fetch(`${BASE}/api/v1/contract/kline/${sym}?interval=${IV[interval]}&start=${s}&end=${e}`);
    const j = await r.json();
    if (!j.success) throw new Error(j.message);
    const d = j.data;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    if (s <= startSec || n < 999) break;
    e = s - 1;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

const nowSec = Math.floor(Date.now() / 1000);
const [k15, k4h] = await Promise.all([
  fetchRange("INJ_USDT", "15m", nowSec - 3 * 86400, nowSec),
  fetchRange("INJ_USDT", "4h", nowSec - 8 * 86400, nowSec),
]);
// drop the still-forming last bar on each TF
const c15 = k15.filter((k) => k.closeTime <= Date.now());
const c4h = k4h.filter((k) => k.closeTime <= Date.now());

const signals = scanForSignals(c15, c4h, 4, "macd", 50);
console.log(`closed 15m bars: ${c15.length}, closed 4h bars: ${c4h.length}`);
for (const s of signals.slice(-5)) {
  console.log(`${s.type} @ ${s.price} | signal.time=${new Date(s.time).toISOString()} | index=${s.index} | bar close=${new Date(c15[s.index].closeTime).toISOString()}`);
}

const ENTRY_MS = 1787494500000;
const ENTRY_PX = 5.138458;
console.log(`\nbot entry recorded: ${new Date(ENTRY_MS).toISOString()} @ ${ENTRY_PX}`);
const shorts = signals.filter((s) => s.type === "SHORT" && Math.abs(s.time - ENTRY_MS) < 6 * 3600_000);
if (!shorts.length) { console.log("no matching short signal found in window"); process.exit(0); }
const sig = shorts[shorts.length - 1];
const delayMin = (ENTRY_MS - sig.time) / 60000;
const slipPct = ((sig.price - ENTRY_PX) / sig.price * 100).toFixed(3); // short: entering lower than signal = worse
console.log(`matching signal:   ${new Date(sig.time).toISOString()} @ ${sig.price}`);
console.log(`delay: ${delayMin.toFixed(1)} min | entry vs signal price for SHORT: ${slipPct}% (negative = worse fill)`);
