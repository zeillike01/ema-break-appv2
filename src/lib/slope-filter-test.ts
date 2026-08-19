/**
 * Test 4H EMA slope-based filter instead of position-based.
 * 
 * Position-based (current): price > EMA = allow long
 * Slope-based (better): EMA is rising = allow long, EMA is falling = allow short
 * 
 * Also tests: slope + position combined, slope over N bars, etc.
 */
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";
import { runBacktest } from "./backtest";

const SYMBOL = "BTC-USDT";

async function fetchOKXCandles(instId: string, bar: string, limit: number, after?: string): Promise<Kline[]> {
  const params = new URLSearchParams({ instId, bar, limit: String(Math.min(limit, 300)) });
  if (after) params.set("after", after);
  const url = `https://www.okx.com/api/v5/market/history-candles?${params}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OKX API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);
  return data.data.map((r: string[]) => ({
    openTime: parseInt(r[0]), open: parseFloat(r[1]), high: parseFloat(r[2]),
    low: parseFloat(r[3]), close: parseFloat(r[4]), volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899999, quoteVolume: parseFloat(r[7]),
    trades: 0, isClosed: r[8] === "1",
  })).reverse();
}

async function fetchHistory(instId: string, bar: string, totalBars: number): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let after: string | undefined;
  while (remaining > 0) {
    const batchSize = Math.min(remaining, 300);
    const batch = await fetchOKXCandles(instId, bar, batchSize, after);
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    after = String(batch[0].openTime - 1);
    await new Promise(r => setTimeout(r, 100));
  }
  const seen = new Set<number>();
  return all.filter(k => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

interface TradeInfo {
  direction: "LONG" | "SHORT";
  index: number;
  time: number;
  entryPrice: number;
  result: "win" | "loss" | "end";
  pnl: number;
  reason: string;
}

function simulateTrade(
  klines15m: Kline[],
  signalIndex: number,
  direction: "LONG" | "SHORT",
  slPct: number,
  tpPct: number,
): { result: "win" | "loss" | "end"; pnl: number } {
  for (let i = signalIndex + 1; i < klines15m.length; i++) {
    const bar = klines15m[i];
    const entry = klines15m[signalIndex].close;
    if (direction === "LONG") {
      const sl = entry * (1 - slPct / 100);
      const tp = entry * (1 + tpPct / 100);
      if (bar.low <= sl) return { result: "loss", pnl: -slPct - 0.08 };
      if (bar.high >= tp) return { result: "win", pnl: tpPct - 0.08 };
    } else {
      const sl = entry * (1 + slPct / 100);
      const tp = entry * (1 - tpPct / 100);
      if (bar.high >= sl) return { result: "loss", pnl: -slPct - 0.08 };
      if (bar.low <= tp) return { result: "win", pnl: tpPct - 0.08 };
    }
  }
  const last = klines15m[klines15m.length - 1].close;
  const entry = klines15m[signalIndex].close;
  const pnl = direction === "LONG"
    ? ((last - entry) / entry) * 100 - 0.08
    : ((entry - last) / entry) * 100 - 0.08;
  return { result: "end", pnl };
}

function evalFilter(
  name: string,
  trades: { direction: string; index: number; time: number; entryPrice: number; result: string; pnl: number }[],
  blocked: { direction: string; index: number; time: number; entryPrice: number; result: string; pnl: number }[],
) {
  const passWins = trades.filter(t => t.result === "win").length;
  const passLosses = trades.filter(t => t.result === "loss").length;
  const blockWins = blocked.filter(t => t.result === "win").length;
  const blockLosses = blocked.filter(t => t.result === "loss").length;
  const passPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const blockPnl = blocked.reduce((s, t) => s + t.pnl, 0);
  const passWR = trades.length > 0 ? (passWins / trades.length * 100) : 0;
  const blockWR = blocked.length > 0 ? (blockWins / blocked.length * 100) : 0;
  const diff = passWR - blockWR;
  const filterSaves = diff > 0;
  let quality = "USELESS";
  if (diff > 15) quality = "★★★ GREAT";
  else if (diff > 8) quality = "★★  GOOD";
  else if (diff > 3) quality = "★   OK";
  else if (diff > 0) quality = "~   WEAK";
  else quality = "✗   BAD";

  const profitable = passPnl > 0;

  console.log(
    `  ${name.padEnd(45)} ` +
    `${String(trades.length).padStart(3)} pass / ${String(blocked.length).padStart(3)} block │ ` +
    `Pass: ${passWR.toFixed(0).padStart(2)}% WR ${passPnl >= 0 ? "+" : ""}${passPnl.toFixed(1).padStart(5)}% │ ` +
    `Block: ${blockWR.toFixed(0).padStart(2)}% WR ${blockPnl >= 0 ? "+" : ""}${blockPnl.toFixed(1).padStart(5)}% │ ` +
    `Δ${diff >= 0 ? "+" : ""}${diff.toFixed(1).padStart(4)}% │ ` +
    `${quality.padEnd(10)} │ ${profitable ? "✅ PROFITABLE" : "❌ LOSING"}`
  );

  return { name, passWR, blockWR, passPnl, blockPnl, diff, quality, profitable };
}

async function main() {
  console.log("\n  Fetching data...");
  const [klines15m, klines4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),
    fetchHistory(SYMBOL, "4H", 540),
  ]);
  console.log(`  Loaded: ${klines15m.length} × 15m, ${klines4h.length} × 4h`);
  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].closeTime).toISOString().slice(0, 10);
  console.log(`  Period: ${start} → ${end}\n`);

  const closes15m = klines15m.map(k => k.close);
  const ema50 = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map(k => k.close);

  // ── Pre-compute all 4H EMAs ─────────────────────────────────
  const emaPeriods = [75, 100, 125, 150, 200];
  const emaArrays: Record<number, number[]> = {};
  for (const p of emaPeriods) {
    emaArrays[p] = calculateEMA(closes4h, p);
  }

  // Build 4H bar lookup for each EMA period
  const h4BarsByPeriod: Record<number, Array<{
    closeTime: number; openTime: number; price: number; ema: number;
    emaPrev: number; emaPrev2: number;
  }>> = {};
  for (const p of emaPeriods) {
    const arr = emaArrays[p];
    h4BarsByPeriod[p] = [];
    for (let i = 2; i < klines4h.length; i++) {
      if (!isNaN(arr[i]) && !isNaN(arr[i - 1]) && !isNaN(arr[i - 2])) {
        h4BarsByPeriod[p].push({
          closeTime: klines4h[i].closeTime,
          openTime: klines4h[i].openTime,
          price: klines4h[i].close,
          ema: arr[i],
          emaPrev: arr[i - 1],
          emaPrev2: arr[i - 2],
        });
      }
    }
  }

  // ── Get 4H data at a 15m bar's time ────────────────────────
  function get4hData(period: number, openTime15m: number) {
    const bars = h4BarsByPeriod[period];
    let best: (typeof bars)[number] | null = null;
    for (const bar of bars) {
      if (bar.openTime <= openTime15m) best = bar;
      else break;
    }
    if (best && best.closeTime < openTime15m) return best;
    return null;
  }

  // ── Pivot / swing detection ────────────────────────────────
  const pivots = detectPivots(klines15m, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  // ── Walk 15m bars, detect signals ──────────────────────────
  // Collect ALL candidates (unfiltered) with their 4H context
  interface Candidate {
    direction: "LONG" | "SHORT";
    index: number;
    time: number;
    entryPrice: number;
    ema75: number | null;
    ema100: number | null;
    ema125: number | null;
    ema150: number | null;
    ema200: number | null;
    ema75Slope: number | null;   // current - previous
    ema100Slope: number | null;
    ema125Slope: number | null;
    ema150Slope: number | null;
    ema200Slope: number | null;
  }

  const candidates: Candidate[] = [];
  let longBreakActive = false, longBreakIndex = -1;
  let shortBreakActive = false, shortBreakIndex = -1;
  let recentHigherLow: any = null, recentLowerHigh: any = null;
  let hlIndex = 0, lhIndex = 0;

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];

    if (!longBreakActive && hasBrokenAboveEma(closes15m, ema50, i)) { longBreakActive = true; longBreakIndex = i; }
    if (!shortBreakActive && hasBrokenBelowEma(closes15m, ema50, i)) { shortBreakActive = true; shortBreakIndex = i; }
    if (longBreakActive && closes15m[i] < ema50[i]) longBreakActive = false;
    if (shortBreakActive && closes15m[i] > ema50[i]) shortBreakActive = false;

    while (hlIndex < higherLows.length && higherLows[hlIndex].index <= i) {
      if (higherLows[hlIndex].index > longBreakIndex && longBreakActive) recentHigherLow = higherLows[hlIndex];
      hlIndex++;
    }
    while (lhIndex < lowerHighs.length && lowerHighs[lhIndex].index <= i) {
      if (lowerHighs[lhIndex].index > shortBreakIndex && shortBreakActive) recentLowerHigh = lowerHighs[lhIndex];
      lhIndex++;
    }

    const dir: "LONG" | "SHORT" | null =
      (longBreakActive && recentHigherLow && recentHigherLow.index === i) ? "LONG" :
      (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) ? "SHORT" : null;

    if (dir) {
      const c: Candidate = {
        direction: dir, index: i, time: bar.closeTime, entryPrice: bar.close,
        ema75: null, ema100: null, ema125: null, ema150: null, ema200: null,
        ema75Slope: null, ema100Slope: null, ema125Slope: null, ema150Slope: null, ema200Slope: null,
      };
      for (const p of emaPeriods as number[]) {
        const d = get4hData(p, bar.openTime);
        if (d) {
          (c as any)[`ema${p}`] = d.price;
          (c as any)[`ema${p}Slope`] = d.ema - d.emaPrev;
        }
      }
      candidates.push(c);
    }
  }

  const SL = 2, TP = 4;

  // Simulate every candidate
  const allTrades = candidates.map(c => {
    const sim = simulateTrade(klines15m, c.index, c.direction, SL, TP);
    return { ...c, result: sim.result, pnl: sim.pnl };
  });

  console.log(`  Total candidates: ${allTrades.length}\n`);

  // ── BASELINE ───────────────────────────────────────────────
  const base = runBacktest(klines15m, klines4h, { stopLossPercent: SL, takeProfitPercent: TP });
  const baseWR = base.totalTrades > 0 ? base.winRate : 0;
  console.log(`  BASELINE (no filter): ${base.totalTrades} trades, ${baseWR.toFixed(0)}% WR, PnL: ${base.totalPnl >= 0 ? "+" : ""}${base.totalPnl.toFixed(1)}%\n`);

  // ── FILTER COLUMNS ─────────────────────────────────────────
  console.log("  ┌─────────────────────────────────────────────────────┬──────┬──────┬──────────┬──────────┬───────┬───────────┬──────────┐");
  console.log("  │ Filter                                              │ Pass │ Block│ Pass WR% │ Pass PnL │   Δ   │ Quality   │ Net P    │");
  console.log("  ├─────────────────────────────────────────────────────┼──────┼──────┼──────────┼──────────┼───────┼───────────┼──────────┤");

  // 1. Baseline
  const baseC = { name: "No filter (baseline)", pass: allTrades, blocked: [] as typeof allTrades };
  const baseEval = evalFilterNoPrint(baseC.pass, baseC.blocked);

  // 2. POSITION filters (current approach)
  for (const p of emaPeriods) {
    const emaKey = `ema${p}` as keyof Candidate;
    const pass = allTrades.filter(t => {
      if (t.direction === "LONG") return t[emaKey] !== null && t.entryPrice > (t[emaKey] as number);
      return t[emaKey] !== null && t.entryPrice < (t[emaKey] as number);
    });
    const blocked = allTrades.filter(t => !pass.includes(t));
    evalFilter(`Position: price vs EMA ${p}`, pass, blocked);
  }

  // 3. SLOPE filters (new approach)
  for (const p of emaPeriods) {
    const slopeKey = `ema${p}Slope` as keyof Candidate;
    const pass = allTrades.filter(t => {
      const slope = t[slopeKey] as number | null;
      if (slope === null) return false;
      if (t.direction === "LONG") return slope > 0;   // EMA rising
      return slope < 0;                                 // EMA falling
    });
    const blocked = allTrades.filter(t => !pass.includes(t));
    evalFilter(`Slope: EMA ${p} direction`, pass, blocked);
  }

  // 4. SLOPE > threshold filters
  for (const p of [100, 125, 150]) {
    const slopeKey = `ema${p}Slope` as keyof Candidate;
    const pass = allTrades.filter(t => {
      const slope = t[slopeKey] as number | null;
      if (slope === null) return false;
      const pricePct = t.entryPrice;
      const slopePct = (slope / pricePct) * 100;
      if (t.direction === "LONG") return slopePct > 0.05;  // EMA rising > 0.05%
      return slopePct < -0.05;                              // EMA falling < -0.05%
    });
    const blocked = allTrades.filter(t => !pass.includes(t));
    evalFilter(`Slope > 0.05%: EMA ${p} momentum`, pass, blocked);
  }

  // 5. SLOPE + POSITION combined
  for (const p of [100, 125]) {
    const slopeKey = `ema${p}Slope` as keyof Candidate;
    const emaKey = `ema${p}` as keyof Candidate;
    const pass = allTrades.filter(t => {
      const slope = t[slopeKey] as number | null;
      const emaVal = t[emaKey] as number | null;
      if (slope === null || emaVal === null) return false;
      if (t.direction === "LONG") return slope > 0 && t.entryPrice > emaVal;
      return slope < 0 && t.entryPrice < emaVal;
    });
    const blocked = allTrades.filter(t => !pass.includes(t));
    evalFilter(`Position + Slope: EMA ${p}`, pass, blocked);
  }

  // 6. SLOPE sustained (EMA was rising for 2+ consecutive bars)
  for (const p of [100, 125]) {
    const pass = allTrades.filter(t => {
      const d75 = get4hData(p, t.time);
      const dPrev = (() => {
        const bars = h4BarsByPeriod[p];
        let best: typeof bars[number] | null = null;
        for (const bar of bars) {
          if (bar.openTime <= t.time) best = bar;
          else break;
        }
        // Go back one more bar
        if (best) {
          const idx = bars.indexOf(best);
          if (idx >= 2) return bars[idx - 1];
        }
        return null;
      })();
      if (!d75 || !dPrev) return false;
      const currentSlope = d75.ema - d75.emaPrev;
      const prevSlope = dPrev.ema - dPrev.emaPrev;
      if (t.direction === "LONG") return currentSlope > 0 && prevSlope > 0;
      return currentSlope < 0 && prevSlope < 0;
    });
    const blocked = allTrades.filter(t => !pass.includes(t));
    evalFilter(`Sustained slope (2 bars): EMA ${p}`, pass, blocked);
  }

  console.log("  └─────────────────────────────────────────────────────┴──────┴──────┴──────────┴──────────┴───────┴───────────┴──────────┘");

  // ── WIDER TP TEST ──────────────────────────────────────────
  console.log("\n  ── Top 3 filters at 3% SL / 6% TP ────────────────────\n");
  // Re-run top 3 with wider TP
  const topFilters = ["Slope: EMA 100 direction", "Slope: EMA 125 direction", "Slope > 0.05%: EMA 100 momentum"];

  for (const filterName of topFilters) {
    const slopeKey = filterName.includes("100") ? "ema100Slope" : "ema125Slope";
    const threshold = filterName.includes("0.05%") ? 0.05 : 0;

    const pass = allTrades.filter(t => {
      const slope = t[slopeKey] as number | null;
      if (slope === null) return false;
      const slopePct = (slope / t.entryPrice) * 100;
      const ok = threshold > 0 ? Math.abs(slopePct) > threshold : true;
      if (t.direction === "LONG") return ok && slope > 0;
      return ok && slope < 0;
    });
    const blocked = allTrades.filter(t => !pass.includes(t));

    const passWR36 = pass.filter(t => t.result === "win").length / Math.max(pass.length, 1) * 100;
    const blockWR36 = blocked.filter(t => t.result === "win").length / Math.max(blocked.length, 1) * 100;

    // Recalc with wider TP
    let passWins = 0, passLosses = 0, passPnlSum = 0;
    let blockWins = 0, blockLosses = 0, blockPnlSum = 0;
    for (const s of pass) {
      const trade = simulateTrade(klines15m, s.index, s.direction, 3, 6);
      if (trade.result === "win") passWins++;
      else if (trade.result === "loss") passLosses++;
      passPnlSum += trade.pnl;
    }
    for (const s of blocked) {
      const trade = simulateTrade(klines15m, s.index, s.direction, 3, 6);
      if (trade.result === "win") blockWins++;
      else if (trade.result === "loss") blockLosses++;
      blockPnlSum += trade.pnl;
    }

    const passWR = pass.length > 0 ? (passWins / pass.length * 100) : 0;
    console.log(`  ${filterName}`);
    console.log(`    Passed:  ${pass.length} trades, ${passWins}W / ${passLosses}L, ${passWR.toFixed(0)}% WR, PnL: ${passPnlSum >= 0 ? "+" : ""}${passPnlSum.toFixed(1)}%`);
    console.log(`    Blocked: ${blocked.length} trades, ${blockWins}W / ${blockLosses}L, PnL: ${blockPnlSum >= 0 ? "+" : ""}${blockPnlSum.toFixed(1)}%\n`);
  }
}

function evalFilterNoPrint(pass: { direction: string; index: number; time: number; entryPrice: number; result: string; pnl: number }[], blocked: { direction: string; index: number; time: number; entryPrice: number; result: string; pnl: number }[]) { return { pass, blocked }; }

main().catch(console.error);
