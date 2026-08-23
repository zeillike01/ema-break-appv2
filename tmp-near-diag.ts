/** Diagnose why the bot didn't fire a SHORT signal for NEAR.
 *  Fetches real MEXC data, runs the exact same logic as the paper/live bot,
 *  and prints every decision point.
 */
import { scanForSignals, checkEma3mFilter } from "./src/lib/strategy";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";

async function fetchK(symbol: string, interval: string, bars: number): Promise<Kline[]> {
  const STEP: Record<string, number> = { Min15: 900, Hour4: 14400, Min1: 60 };
  const step = STEP[interval];
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (out.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`);
    const json = await res.json();
    if (!json.success || !json.data?.time?.length) break;
    const d = json.data;
    for (let i = 0; i < d.time.length; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000, quoteVolume: 0, trades: 0, isClosed: true });
    }
    end = start - 1;
    if (d.time.length < 900) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
}

function aggregate1mTo3m(k1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < k1m.length; i += 3) {
    const c = k1m.slice(i, i + 3);
    if (c.length < 3) break;
    out.push({ openTime: c[0].openTime, open: c[0].open, high: Math.max(...c.map((x) => x.high)), low: Math.min(...c.map((x) => x.low)), close: c[2].close, volume: c.reduce((s, x) => s + x.volume, 0), closeTime: c[2].closeTime, quoteVolume: 0, trades: 0, isClosed: true });
  }
  return out;
}

async function main() {
  const pair = "NEAR";
  const cfg = getPairConfig(pair);
  console.log(`=== DIAGNOSING ${pair} SHORT SIGNAL ===`);
  console.log(`Pair config: ema15m=${cfg.ema15m}, confirmTf=${cfg.confirmTf}, confirmEma=${cfg.confirmEma}\n`);

  // Fetch all timeframes
  const [k15, k4h, k1m] = await Promise.all([
    fetchK(`${pair}_USDT`, "Min15", 400),
    fetchK(`${pair}_USDT`, "Hour4", 200),
    fetchK(`${pair}_USDT`, "Min1", 600),
  ]);
  console.log(`Data: 15m=${k15.length} bars, 4h=${k4h.length} bars, 1m=${k1m.length} bars`);

  // Latest 15m bar
  const last15 = k15[k15.length - 1];
  console.log(`\n--- Latest 15m bar ---`);
  console.log(`Time:  ${new Date(last15.openTime).toISOString()} → ${new Date(last15.closeTime).toISOString()}`);
  console.log(`O/H/L/C: ${last15.open}/${last15.high}/${last15.low}/${last15.close}`);

  // Latest 4h bar
  const last4h = k4h[k4h.length - 1];
  console.log(`\n--- Latest 4h bar ---`);
  console.log(`Time:  ${new Date(last4h.openTime).toISOString()}`);
  console.log(`O/H/L/C: ${last4h.open}/${last4h.high}/${last4h.low}/${last4h.close}`);

  // 15m EMA 50
  const closes15 = k15.map((k) => k.close);
  const ema50vals: number[] = [];
  let ema50 = closes15[0];
  const k50 = 2 / (50 + 1);
  for (let i = 0; i < closes15.length; i++) { ema50 = closes15[i] * k50 + ema50 * (1 - k50); ema50vals.push(ema50); }
  const curEma50 = ema50vals[ema50vals.length - 1];
  console.log(`\n--- EMA values ---`);
  console.log(`15m EMA 50: ${curEma50.toFixed(4)}`);
  console.log(`15m close:  ${last15.close}`);
  console.log(`Price ${last15.close < curEma50 ? "BELOW" : "ABOVE"} EMA 50 → ${last15.close < curEma50 ? "SHORT bias ✓" : "LONG bias — no short"}`);

  // 4h MACD filter
  const closes4h = k4h.map((k) => k.close);
  // MACD(8,17,9) as used in strategy
  function ema(data: number[], period: number): number[] {
    const k = 2 / (period + 1);
    let e = data[0];
    return data.map((v) => { e = v * k + e * (1 - k); return e; });
  }
  const ema8 = ema(closes4h, 8);
  const ema17 = ema(closes4h, 17);
  const dif = ema8.map((v, i) => v - ema17[i]);
  const dea = ema(dif, 9);
  const hist = dif[dif.length - 1] - dea[dea.length - 1];
  console.log(`\n--- 4h MACD filter ---`);
  console.log(`MACD(8,17,9) DIF=${dif[dif.length - 1].toFixed(4)}, DEA=${dea[dea.length - 1].toFixed(4)}, Hist=${hist.toFixed(4)}`);
  console.log(`Histogram ${hist < 0 ? "< 0 → SHORTS ALLOWED ✓" : ">= 0 → shorts blocked ✗"}`);

  // Scan for signals
  const signals = scanForSignals(k15, k4h, 5, "macd", cfg.ema15m);
  console.log(`\n--- scanForSignals results ---`);
  console.log(`Total signals: ${signals.length}`);
  for (const s of signals.slice(-5)) {
    console.log(`  ${s.type} @ ${new Date(s.time).toISOString()} | price=${s.price.toFixed(4)} | reason=${s.reason ?? ""}`);
  }
  const latest = signals[signals.length - 1];
  if (!latest) {
    console.log(`\nNO SIGNALS DETECTED — strategy did not find any entry`);
    return;
  }
  console.log(`\nLatest signal: ${latest.type} @ ${new Date(latest.time).toISOString()}, price=${latest.price}`);

  // Check: is this signal newer than what the bot already saw?
  const now = Date.now();
  console.log(`\n--- Timing ---`);
  console.log(`Signal age: ${((now - latest.time) / 60000).toFixed(1)} minutes ago`);
  console.log(`Signal time: ${new Date(latest.time).toISOString()}`);
  console.log(`Current time: ${new Date(now).toISOString()}`);

  // 3m EMA 31 confirmation
  const k3m = aggregate1mTo3m(k1m);
  const confirm = k3m.filter((k) => k.closeTime <= now);
  const last3m = confirm[confirm.length - 1];
  console.log(`\n--- 3m EMA 31 confirmation ---`);
  console.log(`3m bars: ${confirm.length}, last bar at ${new Date(last3m.openTime).toISOString()}`);
  console.log(`Last 3m close: ${last3m.close}`);

  // Calculate 3m EMA 31
  const closes3m = confirm.map((k) => k.close);
  let ema31 = closes3m[0];
  const k31 = 2 / (31 + 1);
  for (let i = 1; i < closes3m.length; i++) ema31 = closes3m[i] * k31 + ema31 * (1 - k31);
  console.log(`3m EMA 31: ${ema31.toFixed(4)}`);
  console.log(`3m price ${last3m.close < ema31 ? "BELOW" : "ABOVE"} EMA 31 → ${last3m.close < ema31 ? "SHORT confirm ✓" : "not confirmed ✗"}`);

  const check = checkEma3mFilter(confirm, latest.type, cfg.confirmEma);
  console.log(`checkEma3mFilter(type=${latest.type}, ema=${cfg.confirmEma}): confirmed=${check.confirmed}`);
  if (check.detail) console.log(`  detail: ${check.detail}`);

  // Decision tree
  console.log(`\n=== DECISION TREE ===`);
  if (latest.type === "SHORT") {
    if (last15.close >= curEma50) {
      console.log(`BLOCKED: Price is above 15m EMA 50`);
    } else if (hist >= 0) {
      console.log(`BLOCKED: 4h MACD histogram >= 0`);
    } else if (!check.confirmed) {
      console.log(`BLOCKED: 3m EMA ${cfg.confirmEma} not confirmed yet — waiting`);
    } else {
      console.log(`ALL CONDITIONS MET — bot should fire SHORT`);
    }
  } else if (latest.type === "LONG") {
    console.log(`Latest signal is LONG, not SHORT — this is why no short fires`);
    console.log(`The SHORT may not have been detected as a separate signal yet`);
  }
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
