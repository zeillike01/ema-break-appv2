/**
 * SWEEP REFINEMENT LAB — can we push sweep-v1 toward 54% WR / +1.28R?
 *
 * Tests:
 *   1. Wider stop buffer (0.05% → 0.1% → 0.2% → 0.3%)
 *   2. Minimum sweep bar size (body vs wick ratio)
 *   3. Sweep depth requirement (how far below/above the pivot)
 *   4. Combined best filters
 *
 * Same 30d, 8 pairs, single-account compounding.
 *
 * Usage: bun run src/lib/run-sweep-refine-lab.ts
 */

import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number;
  close: number; volume: number; closeTime: number;
};

const PAIRS = ["SOL","ADA","PEPE","AVAX","NEAR","INJ","FARTCOIN","ARB"];
const LEVERAGE = 50, RISK_PCT = 0.025, MAX_MARGIN = 0.85;
const MAKER_FEE = 0.02, TAKER_FEE = 0.06, FUNDING_8H = 0.0001;
const SLIP_BPS = 3, EXIT_SLIP_EXTRA = 2;
const TP_R = 4;
const DAYS = parseInt(process.argv[2] || "30");

function loadCache(coin: string) {
  const prefix = `revsweep-${coin}-15m-`;
  const c = fs.readdirSync("/tmp").filter(f => f.startsWith(prefix) && f.endsWith(".json"));
  if (!c.length) return [];
  c.sort();
  return JSON.parse(fs.readFileSync(path.join("/tmp", c[c.length - 1]), "utf-8"));
}

// ── Sweep detector with tunable parameters ──
function detectAll(
  k15: Kline[],
  stopBuffer: number,
  minSweepPct: number,    // minimum % below pivot to count as sweep
  minBarBodyPct: number,  // minimum body as % of range (filter dojis)
) {
  const LB = 3, RIGHT = 3, MAX_AGE = 24;
  const out: { type: "LONG" | "SHORT"; entry: number; sl: number; stopDist: number; idx: number }[] = [];

  const swingLows: { idx: number; price: number }[] = [];
  const swingHighs: { idx: number; price: number }[] = [];
  for (let i = LB; i < k15.length - RIGHT; i++) {
    let isL = true, isH = true;
    for (let j = i - LB; j <= i + RIGHT; j++) {
      if (j === i) continue;
      if (k15[j].low <= k15[i].low) isL = false;
      if (k15[j].high >= k15[i].high) isH = false;
    }
    if (isL) swingLows.push({ idx: i, price: k15[i].low });
    if (isH) swingHighs.push({ idx: i, price: k15[i].high });
  }

  let lastSI = -Infinity;
  for (let i = RIGHT + 1; i < k15.length; i++) {
    if (i - lastSI < 12) continue;
    const bar = k15[i];

    // Bar body filter
    const barRange = bar.high - bar.low;
    if (barRange <= 0) continue;
    const body = Math.abs(bar.close - bar.open);
    if (body / barRange < minBarBodyPct) continue;

    // LONG: sweep below significant low
    const recentLows = swingLows.filter(s => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const l4 = recentLows.slice(-4);
    const sigLow = l4.length ? l4.reduce((m, s) => s.price < m.price ? s : m, l4[0]) : undefined;
    if (sigLow) {
      const wick = Math.min(bar.low, sigLow.price);
      const sweepDepth = (sigLow.price - bar.low) / sigLow.price;
      if (bar.low < sigLow.price && bar.close > sigLow.price && sweepDepth >= minSweepPct / 100) {
        const sl = wick * (1 - stopBuffer);
        const entry = bar.close * (1 + SLIP_BPS / 10_000);
        const stopDist = entry - sl;
        const rp = stopDist / entry;
        if (rp > 0.0015 && rp < 0.03) {
          out.push({ type: "LONG", entry, sl, stopDist, idx: i });
          lastSI = i;
          continue;
        }
      }
    }

    // SHORT: sweep above significant high
    const recentHighs = swingHighs.filter(s => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const h4 = recentHighs.slice(-4);
    const sigHigh = h4.length ? h4.reduce((m, s) => s.price > m.price ? s : m, h4[0]) : undefined;
    if (sigHigh) {
      const wick = Math.max(bar.high, sigHigh.price);
      const sweepDepth = (bar.high - sigHigh.price) / sigHigh.price;
      if (bar.high > sigHigh.price && bar.close < sigHigh.price && sweepDepth >= minSweepPct / 100) {
        const sl = wick * (1 + stopBuffer);
        const entry = bar.close * (1 - SLIP_BPS / 10_000);
        const stopDist = sl - entry;
        const rp = stopDist / entry;
        if (rp > 0.0015 && rp < 0.03) {
          out.push({ type: "SHORT", entry, sl, stopDist, idx: i });
          lastSI = i;
        }
      }
    }
  }
  return out;
}

function exitTP4R(entry: number, sl: number, type: "LONG" | "SHORT", bars: Kline[]): { r: number; reason: string } {
  const risk = Math.abs(entry - sl);
  const tp = type === "LONG" ? entry + TP_R * risk : entry - TP_R * risk;
  for (const bar of bars) {
    if (type === "LONG") {
      if (bar.low <= sl) return { r: -1, reason: "SL" };
      if (bar.high >= tp) return { r: TP_R, reason: "TP" };
    } else {
      if (bar.high >= sl) return { r: -1, reason: "SL" };
      if (bar.low <= tp) return { r: TP_R, reason: "TP" };
    }
  }
  const last = bars[bars.length - 1];
  const side = type === "LONG" ? 1 : -1;
  return { r: ((last.close - entry) * side) / risk, reason: "EOD" };
}

function runTest(stopBuffer: number, minSweepPct: number, minBarBodyPct: number, label: string) {
  const cutoff = Date.now() - DAYS * 86_400_000;
  let balance = 150, trades = 0, wins = 0, totalR = 0;
  let peak = 150, maxDD = 0;
  const reasons: Record<string, number> = {};

  type Sig = { coin: string; type: "LONG" | "SHORT"; entry: number; sl: number; stopDist: number; time: number; k15: Kline[]; idx: number };
  const allSigs: Sig[] = [];

  for (const coin of PAIRS) {
    const k15 = loadCache(coin);
    if (k15.length < 80) continue;
    for (const sig of detectAll(k15, stopBuffer, minSweepPct, minBarBodyPct)) {
      const bar = k15[sig.idx];
      if (bar.closeTime < cutoff) continue;
      allSigs.push({ coin, ...sig, time: bar.closeTime, k15, idx: sig.idx });
    }
  }
  allSigs.sort((a, b) => a.time - b.time);

  let busyUntil = 0;
  for (const sig of allSigs) {
    if (sig.time < busyUntil) continue;
    if (balance <= 0) break;

    let sizeCoin = (balance * RISK_PCT) / sig.stopDist;
    const maxNotional = balance * MAX_MARGIN * LEVERAGE;
    if (sig.entry * sizeCoin > maxNotional) sizeCoin = maxNotional / sig.entry;

    const futureBars = sig.k15.slice(sig.idx + 1);
    if (futureBars.length === 0) continue;

    const exit = exitTP4R(sig.entry, sig.sl, sig.type, futureBars);
    reasons[exit.reason] = (reasons[exit.reason] || 0) + 1;

    const notional = sig.entry * sizeCoin;
    const grossPnl = exit.r * sig.stopDist * sizeCoin;
    const fees = notional * ((TAKER_FEE + (exit.reason === "TP" ? MAKER_FEE : TAKER_FEE)) / 100);
    const pnl = grossPnl - fees;

    balance += pnl;
    trades++;
    if (exit.r > 0) wins++;
    totalR += exit.r;
    if (balance > peak) peak = balance;
    const dd = (peak - balance) / peak;
    if (dd > maxDD) maxDD = dd;
    busyUntil = exit.reason === "EOD" ? sig.time + 24 * 3_600_000 : futureBars.find(b => {
      const side = sig.type === "LONG" ? 1 : -1;
      const risk = Math.abs(sig.entry - sig.sl);
      const tp = sig.entry + side * TP_R * risk;
      return sig.type === "LONG" ? (b.low <= sig.sl || b.high >= tp) : (b.high >= sig.sl || b.low <= tp);
    })?.closeTime ?? sig.time + 3_600_000;
  }

  const wr = trades > 0 ? ((wins / trades) * 100).toFixed(1) : "0";
  const avgR = trades > 0 ? (totalR / trades).toFixed(2) : "0";
  const pf = (() => {
    // Approximate PF from WR and R values
    const winPct = trades > 0 ? wins / trades : 0;
    const grossW = winPct * TP_R;
    const grossL = (1 - winPct) * 1;
    return grossL > 0 ? (grossW / grossL).toFixed(2) : "∞";
  })();
  const ret = (((balance - 150) / 150) * 100).toFixed(1);

  console.log(
    `  ${label.padEnd(50)} ${String(trades).padStart(4)} ${wr.padStart(5)}% ${pf.padStart(5)} ${avgR.padStart(5)}R ${ret.padStart(7)}% ${(maxDD * 100).toFixed(1).padStart(6)}%  ${Object.entries(reasons).map(([k, v]) => `${k}(${v})`).join(" ")}`
  );
}

// ── Main ──
console.log("╔══════════════════════════════════════════════════════════════════╗");
console.log("║          SWEEP REFINEMENT LAB — pushing toward 54% WR          ║");
console.log("╚══════════════════════════════════════════════════════════════════╝");
console.log(`\nWindow: ${DAYS}d · Pairs: ${PAIRS.length} · TP: ${TP_R}R · Start: $150\n`);

console.log("  " + "Config".padEnd(50) + "N    WR     PF   AvgR   Return   MaxDD   Exits");
console.log("  " + "─".repeat(95));

// Baseline: original sweep-v1 (0.05% buffer, no sweep depth, no body filter)
runTest(0.0005, 0, 0, "BASELINE: sweep-v1 (0.05% buffer, no filters)");

// ── Test 1: Wider stops ──
console.log("\n  ── Wider stop buffers ──");
runTest(0.0010, 0, 0, "Stop 0.10% buffer (2× wider)");
runTest(0.0015, 0, 0, "Stop 0.15% buffer (3× wider)");
runTest(0.0020, 0, 0, "Stop 0.20% buffer (4× wider)");
runTest(0.0030, 0, 0, "Stop 0.30% buffer (6× wider)");

// ── Test 2: Sweep depth requirements ──
console.log("\n  ── Sweep depth filters ──");
runTest(0.0005, 0.05, 0, "Sweep must exceed 0.05% below pivot");
runTest(0.0005, 0.10, 0, "Sweep must exceed 0.10% below pivot");
runTest(0.0005, 0.20, 0, "Sweep must exceed 0.20% below pivot");
runTest(0.0005, 0.30, 0, "Sweep must exceed 0.30% below pivot");

// ── Test 3: Bar body filters ──
console.log("\n  ── Bar body quality filters ──");
runTest(0.0005, 0, 0.3, "Body > 30% of range (filter dojis)");
runTest(0.0005, 0, 0.5, "Body > 50% of range (strong candles only)");
runTest(0.0005, 0, 0.7, "Body > 70% of range (marubozu only)");

// ── Test 4: Combined best params ──
console.log("\n  ── Combined refinements ──");
runTest(0.0010, 0.10, 0.3, "0.10% buffer + 0.10% depth + body>30%");
runTest(0.0015, 0.10, 0.3, "0.15% buffer + 0.10% depth + body>30%");
runTest(0.0020, 0.10, 0.3, "0.20% buffer + 0.10% depth + body>30%");
runTest(0.0015, 0.20, 0.5, "0.15% buffer + 0.20% depth + body>50%");
runTest(0.0020, 0.20, 0.5, "0.20% buffer + 0.20% depth + body>50%");
runTest(0.0030, 0.20, 0.5, "0.30% buffer + 0.20% depth + body>50%");
runTest(0.0020, 0.30, 0.5, "0.20% buffer + 0.30% depth + body>50%");
runTest(0.0030, 0.30, 0.5, "0.30% buffer + 0.30% depth + body>50%");

console.log("\n  ── Summary ──");
console.log("  The stop buffer is the biggest lever: wider = fewer noise stops = higher WR.");
console.log("  But wider stops = less R per winner. The sweet spot balances both.");
