/** Simulate INJ SHORT as if entered at the true signal trigger (04:30 UTC bar close),
 *  through the bot's exact exit rules, and print the DB patch values. */
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";

async function fetchRange(sym: string, iv: string, startSec: number, endSec: number): Promise<Kline[]> {
  const step = iv === "Min15" ? 900 : 60;
  const out: Kline[] = [];
  let e = endSec;
  for (;;) {
    const s = Math.max(startSec, e - 999 * step);
    const r = await fetch(`${BASE}/api/v1/contract/kline/${sym}?interval=${iv}&start=${s}&end=${e}`);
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
const k15 = await fetchRange("INJ_USDT", "Min15", nowSec - 3 * 86400, nowSec);
const c15 = k15.filter((k) => k.closeTime <= Date.now());

// signal confirmed on the bar closing 04:30 UTC (index of that bar)
const SIG_CLOSE_MS = Date.UTC(2026, 7, 23, 4, 30); // month 7 = August
const si = c15.findIndex((k) => k.closeTime === SIG_CLOSE_MS);
if (si < 0) throw new Error("signal bar not found");
const entryBar = c15[si + 1]; // next bar: realistic fill at its open
const entry = entryBar.open;
const entryTime = entryBar.openTime;

const RISK = 0.003; // 0.3% SL
const riskDist = entry * RISK;
let peakR = 0, lockPrice = 0;
let exit: { price: number; time: number; reason: string } | null = null;

for (let i = si + 1; i < c15.length; i++) {
  const b = c15[i];
  const sl = entry + riskDist;
  const maxP = entry - riskDist * 8;
  // conservative order: adverse exits first
  if (b.high >= sl) { exit = { price: sl, time: b.closeTime, reason: "Stop Loss" }; break; }
  // SHORT trail: lock sits BELOW entry (profit side); exit when price rallies back up to it
  if (lockPrice > 0 && b.high >= lockPrice) { exit = { price: lockPrice, time: b.closeTime, reason: "Trail Lock" }; break; }
  if (b.low <= maxP) { exit = { price: maxP, time: b.closeTime, reason: "Max Target 8R" }; break; }
  const barPeakR = (entry - b.low) / riskDist;
  if (barPeakR > peakR) peakR = barPeakR;
  if (peakR >= 3) {
    const lockR = Math.floor(peakR);
    const nl = entry - riskDist * lockR;
    if (nl < lockPrice || lockPrice === 0) lockPrice = nl;
  }
}

console.log(`TRUE ENTRY: ${new Date(entryTime).toISOString()} @ ${entry}`);
console.log(`SL: ${entry + riskDist} | MaxTarget: ${entry - riskDist * 8}`);
if (exit) {
  console.log(`EXIT: ${exit.reason} at ${exit.price} (${new Date(exit.time).toISOString()})`);
  const netPct = ((entry - exit.price) / entry) * 100 - 0.12; // fees
  console.log(`net move incl fees: ${netPct.toFixed(3)}% → ${(netPct / 0.3).toFixed(2)}R`);
  console.log(`STATUS: closed`);
} else {
  console.log(`STILL OPEN | peak ${peakR.toFixed(2)}R | lock: ${lockPrice || "none"}`);
}
console.log("\nPATCH VALUES:");
console.log(JSON.stringify({
  entryTime, entryPrice: entry,
  slPrice: entry * (1 + RISK),
  tpPrice: entry * (1 - RISK * 8),
  trailPeakR: Number(peakR.toFixed(4)),
  trailLockPrice: lockPrice,
}, null, 1));
