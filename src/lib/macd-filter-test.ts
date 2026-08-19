/**
 * Test MACD-based filters for the 4H confirmation.
 * 
 * MACD = EMA(12) - EMA(26), Signal = EMA(9) of MACD, Histogram = MACD - Signal
 * 
 * Tests:
 *  - Histogram direction (positive/negative)
 *  - MACD line vs signal line (above/below)
 *  - Histogram growing (momentum accelerating)
 *  - MACD crossover (recent shift)
 *  - Combined: histogram + growing
 */
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";
import { runBacktest } from "./backtest";

const SYMBOL = "BTC-USDT";

// ── Fetching helpers ──────────────────────────────────────────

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

// ── MACD calculation ─────────────────────────────────────────

interface MACDResult {
  macdLine: number[];
  signalLine: number[];
  histogram: number[];
}

function calculateMACD(
  closes: number[],
  fastPeriod: number = 12,
  slowPeriod: number = 26,
  signalPeriod: number = 9,
): MACDResult {
  const emaFast = calculateEMA(closes, fastPeriod);
  const emaSlow = calculateEMA(closes, slowPeriod);

  // MACD line = fast EMA - slow EMA
  const macdLine = closes.map((_, i) => {
    if (isNaN(emaFast[i]) || isNaN(emaSlow[i])) return NaN;
    return emaFast[i] - emaSlow[i];
  });

  // Signal line = EMA(9) of MACD line
  const validMacd = macdLine.filter(v => !isNaN(v));
  const signalOfValid = calculateEMA(validMacd, signalPeriod);

  // Map signal back to full array
  const signalLine = new Array(closes.length).fill(NaN);
  let validIdx = 0;
  for (let i = 0; i < closes.length; i++) {
    if (!isNaN(macdLine[i])) {
      if (validIdx < signalOfValid.length) {
        signalLine[i] = signalOfValid[validIdx];
      }
      validIdx++;
    }
  }

  // Histogram = MACD - Signal
  const histogram = closes.map((_, i) => {
    if (isNaN(macdLine[i]) || isNaN(signalLine[i])) return NaN;
    return macdLine[i] - signalLine[i];
  });

  return { macdLine, signalLine, histogram };
}

// ── Trade simulation ─────────────────────────────────────────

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

// ── Print helper ─────────────────────────────────────────────

interface FilterResult {
  name: string;
  passCount: number;
  blockCount: number;
  passWins: number;
  passLosses: number;
  blockWins: number;
  blockLosses: number;
  passPnl: number;
  blockPnl: number;
}

function printRow(r: FilterResult) {
  const passWR = r.passCount > 0 ? (r.passWins / r.passCount * 100) : 0;
  const blockWR = r.blockCount > 0 ? (r.blockWins / r.blockCount * 100) : 0;
  const diff = passWR - blockWR;
  let quality = "USELESS";
  if (diff > 15) quality = "★★★ GREAT";
  else if (diff > 8) quality = "★★  GOOD";
  else if (diff > 3) quality = "★   OK";
  else if (diff > 0) quality = "~   WEAK";
  else quality = "✗   BAD";

  const net = r.passPnl > 0;
  console.log(
    `  ${r.name.padEnd(50)} ` +
    `${String(r.passCount).padStart(3)} │ ${String(r.blockCount).padStart(3)} │ ` +
    `${passWR.toFixed(0).padStart(2)}% │ ${blockWR.toFixed(0).padStart(2)}% │ ` +
    `${r.passPnl >= 0 ? "+" : ""}${r.passPnl.toFixed(1).padStart(6)} │ ` +
    `${r.blockPnl >= 0 ? "+" : ""}${r.blockPnl.toFixed(1).padStart(6)} │ ` +
    `Δ${diff >= 0 ? "+" : ""}${diff.toFixed(1).padStart(4)} │ ` +
    `${quality.padEnd(10)} ${net ? "✅" : "❌"}`
  );
}

// ── Main ─────────────────────────────────────────────────────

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

  // ── Compute all indicators ──────────────────────────────────
  const closes15m = klines15m.map(k => k.close);
  const ema50 = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map(k => k.close);

  // Multiple MACD configs
  const macdConfigs = [
    { name: "Standard (12,26,9)", fast: 12, slow: 26, signal: 9 },
    { name: "Fast (8,17,9)", fast: 8, slow: 17, signal: 9 },
    { name: "Slow (19,39,9)", fast: 19, slow: 39, signal: 9 },
    { name: "Trend (12,26,5)", fast: 12, slow: 26, signal: 5 },
  ];

  const macdResults: Record<string, MACDResult> = {};
  for (const cfg of macdConfigs) {
    macdResults[cfg.name] = calculateMACD(closes4h, cfg.fast, cfg.slow, cfg.signal);
  }

  // Build 4H bar lookup with MACD values
  interface H4Bar {
    closeTime: number;
    openTime: number;
    price: number;
    macd: Record<string, { line: number; signal: number; histogram: number }>;
  }

  const h4Bars: H4Bar[] = [];
  for (let i = 0; i < klines4h.length; i++) {
    const macd: H4Bar["macd"] = {};
    for (const cfg of macdConfigs) {
      const r = macdResults[cfg.name];
      macd[cfg.name] = { line: r.macdLine[i], signal: r.signalLine[i], histogram: r.histogram[i] };
    }
    h4Bars.push({ closeTime: klines4h[i].closeTime, openTime: klines4h[i].openTime, price: klines4h[i].close, macd });
  }

  function get4hData(openTime15m: number): H4Bar | null {
    let best: H4Bar | null = null;
    for (const bar of h4Bars) {
      if (bar.openTime <= openTime15m) best = bar;
      else break;
    }
    if (best && best.closeTime < openTime15m) return best;
    return null;
  }

  function get4hDataPrev(openTime15m: number): H4Bar | null {
    const current = get4hData(openTime15m);
    if (!current) return null;
    const idx = h4Bars.indexOf(current);
    return idx >= 1 ? h4Bars[idx - 1] : null;
  }

  // ── Collect all signal candidates ───────────────────────────
  const pivots = detectPivots(klines15m, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  interface Candidate {
    direction: "LONG" | "SHORT";
    index: number;
    time: number;
    entryPrice: number;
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

    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
      candidates.push({ direction: "LONG", index: i, time: bar.closeTime, entryPrice: bar.close });
    }
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
      candidates.push({ direction: "SHORT", index: i, time: bar.closeTime, entryPrice: bar.close });
    }
  }

  const SL = 2, TP = 4;

  const allTrades = candidates.map(c => {
    const sim = simulateTrade(klines15m, c.index, c.direction, SL, TP);
    return { ...c, result: sim.result, pnl: sim.pnl };
  });

  console.log(`  Total signal candidates: ${allTrades.length}\n`);

  // ── BASELINE ────────────────────────────────────────────────
  const base = runBacktest(klines15m, klines4h, { stopLossPercent: SL, takeProfitPercent: TP });
  console.log(`  BASELINE (no filter): ${base.totalTrades} trades, ${base.winRate.toFixed(0)}% WR, PnL: ${base.totalPnl >= 0 ? "+" : ""}${base.totalPnl.toFixed(1)}%\n`);

  // ── Test all MACD filters ───────────────────────────────────
  console.log("  ┌──────────────────────────────────────────────────────────┬──────┬──────┬───────┬───────┬────────┬────────┬───────┬───────────┬─────┐");
  console.log("  │ Filter                                                   │ Pass │ Block│ Pass% │ Block%│ PassPnL│ BlkPnL │   Δ   │ Quality   │ Net │");
  console.log("  ├──────────────────────────────────────────────────────────┼──────┼──────┼───────┼───────┼────────┼────────┼───────┼───────────┼─────┤");

  for (const cfg of macdConfigs) {
    const macd = macdResults[cfg.name];

    // Filter 1: Histogram direction
    {
      const pass = allTrades.filter(t => {
        const d = get4hData(t.time);
        if (!d || isNaN(d.macd[cfg.name].histogram)) return false;
        const hist = d.macd[cfg.name].histogram;
        return t.direction === "LONG" ? hist > 0 : hist < 0;
      });
      const blocked = allTrades.filter(t => !pass.includes(t));
      const r = evalAndPrint(`Histogram dir: ${cfg.name}`, pass, blocked);
      printRow(r);
    }

    // Filter 2: MACD line vs signal
    {
      const pass = allTrades.filter(t => {
        const d = get4hData(t.time);
        if (!d) return false;
        const { line, signal } = d.macd[cfg.name];
        if (isNaN(line) || isNaN(signal)) return false;
        return t.direction === "LONG" ? line > signal : line < signal;
      });
      const blocked = allTrades.filter(t => !pass.includes(t));
      const r = evalAndPrint(`MACD > Signal: ${cfg.name}`, pass, blocked);
      printRow(r);
    }

    // Filter 3: Histogram growing (acceleration)
    {
      const pass = allTrades.filter(t => {
        const d = get4hData(t.time);
        const dPrev = get4hDataPrev(t.time);
        if (!d || !dPrev) return false;
        const hist = d.macd[cfg.name].histogram;
        const histPrev = dPrev.macd[cfg.name].histogram;
        if (isNaN(hist) || isNaN(histPrev)) return false;
        if (t.direction === "LONG") return hist > histPrev && hist > 0;
        return hist < histPrev && hist < 0;
      });
      const blocked = allTrades.filter(t => !pass.includes(t));
      const r = evalAndPrint(`Histogram growing: ${cfg.name}`, pass, blocked);
      printRow(r);
    }

    // Filter 4: MACD bullish crossover (line just crossed signal)
    {
      const pass = allTrades.filter(t => {
        const d = get4hData(t.time);
        const dPrev = get4hDataPrev(t.time);
        if (!d || !dPrev) return false;
        const { line, signal } = d.macd[cfg.name];
        const { line: linePrev, signal: signalPrev } = dPrev.macd[cfg.name];
        if (isNaN(line) || isNaN(signal) || isNaN(linePrev) || isNaN(signalPrev)) return false;
        if (t.direction === "LONG") return line > signal && linePrev <= signalPrev;
        return line < signal && linePrev >= signalPrev;
      });
      const blocked = allTrades.filter(t => !pass.includes(t));
      const r = evalAndPrint(`MACD crossover: ${cfg.name}`, pass, blocked);
      printRow(r);
    }

    // Filter 5: Histogram + growing (both must be true)
    {
      const pass = allTrades.filter(t => {
        const d = get4hData(t.time);
        const dPrev = get4hDataPrev(t.time);
        if (!d || !dPrev) return false;
        const hist = d.macd[cfg.name].histogram;
        const histPrev = dPrev.macd[cfg.name].histogram;
        if (isNaN(hist) || isNaN(histPrev)) return false;
        if (t.direction === "LONG") return hist > 0 && hist > histPrev;
        return hist < 0 && hist < histPrev;
      });
      const blocked = allTrades.filter(t => !pass.includes(t));
      const r = evalAndPrint(`Hist dir + growing: ${cfg.name}`, pass, blocked);
      printRow(r);
    }

    // Filter 6: Line > 0 (absolute bullish/bearish)
    {
      const pass = allTrades.filter(t => {
        const d = get4hData(t.time);
        if (!d) return false;
        const line = d.macd[cfg.name].line;
        if (isNaN(line)) return false;
        return t.direction === "LONG" ? line > 0 : line < 0;
      });
      const blocked = allTrades.filter(t => !pass.includes(t));
      const r = evalAndPrint(`Line > 0: ${cfg.name}`, pass, blocked);
      printRow(r);
    }
  }

  console.log("  └──────────────────────────────────────────────────────────┴──────┴──────┴───────┴───────┴────────┴────────┴───────┴───────────┴─────┘");

  // ── Winner summary ──────────────────────────────────────────
  console.log("\n  ── Top filters (by win-rate differential) ────────────────\n");

  // Re-collect all results
  const allResults: FilterResult[] = [];
  for (const cfg of macdConfigs) {
    const tests = [
      { fn: (t: any, d: any) => { const h = d?.macd[cfg.name]?.histogram; return !isNaN(h) && (t.direction === "LONG" ? h > 0 : h < 0); }, label: `Histogram dir: ${cfg.name}` },
      { fn: (t: any, d: any) => { const l = d?.macd[cfg.name]?.line; const s = d?.macd[cfg.name]?.signal; return !isNaN(l) && !isNaN(s) && (t.direction === "LONG" ? l > s : l < s); }, label: `MACD > Signal: ${cfg.name}` },
    ];
    for (const test of tests) {
      const pass = allTrades.filter(t => test.fn(t, get4hData(t.time)));
      const blocked = allTrades.filter(t => !pass.includes(t));
      const pw = pass.filter(t => t.result === "win").length;
      const bw = blocked.filter(t => t.result === "win").length;
      const pp = pass.reduce((s, t) => s + t.pnl, 0);
      const bp = blocked.reduce((s, t) => s + t.pnl, 0);
      const pwr = pass.length > 0 ? pw / pass.length * 100 : 0;
      const bwr = blocked.length > 0 ? bw / blocked.length * 100 : 0;
      allResults.push({ name: test.label, passCount: pass.length, blockCount: blocked.length, passWins: pw, passLosses: pass.length - pw, blockWins: bw, blockLosses: blocked.length - bw, passPnl: pp, blockPnl: bp });
    }
  }

  allResults.sort((a, b) => {
    const diffA = (a.passCount > 0 ? a.passWins / a.passCount : 0) - (a.blockCount > 0 ? a.blockWins / a.blockCount : 0);
    const diffB = (b.passCount > 0 ? b.passWins / b.passCount : 0) - (b.blockCount > 0 ? b.blockWins / b.blockCount : 0);
    return diffB - diffA;
  });

  for (const r of allResults.slice(0, 5)) {
    const pwr = r.passCount > 0 ? (r.passWins / r.passCount * 100) : 0;
    const bwr = r.blockCount > 0 ? (r.blockWins / r.blockCount * 100) : 0;
    const diff = pwr - bwr;
    console.log(`  ${diff >= 0 ? "+" : ""}${diff.toFixed(1)}% Δ  ${r.passPnl >= 0 ? "+" : ""}${r.passPnl.toFixed(1)}% PnL  ${r.name} (${r.passCount} pass / ${r.blockCount} block)`);
  }

  // ── Best filter at wider TP ─────────────────────────────────
  console.log("\n  ── Best filter at 3% SL / 6% TP ────────────────────────\n");

  const bestCfg = macdConfigs[0]; // Standard MACD
  const pass = allTrades.filter(t => {
    const d = get4hData(t.time);
    if (!d) return false;
    const { line, signal } = d.macd[bestCfg.name];
    if (isNaN(line) || isNaN(signal)) return false;
    return t.direction === "LONG" ? line > signal : line < signal;
  });
  const blocked = allTrades.filter(t => !pass.includes(t));

  let pw6 = 0, pl6 = 0, pp6 = 0;
  let bw6 = 0, bl6 = 0, bp6 = 0;
  for (const s of pass) {
    const trade = simulateTrade(klines15m, s.index, s.direction, 3, 6);
    if (trade.result === "win") pw6++; else if (trade.result === "loss") pl6++;
    pp6 += trade.pnl;
  }
  for (const s of blocked) {
    const trade = simulateTrade(klines15m, s.index, s.direction, 3, 6);
    if (trade.result === "win") bw6++; else if (trade.result === "loss") bl6++;
    bp6 += trade.pnl;
  }

  console.log(`  Standard MACD > Signal at 3% SL / 6% TP:`);
  console.log(`    Passed:  ${pass.length} trades, ${pw6}W / ${pl6}L, ${pass.length > 0 ? (pw6/pass.length*100).toFixed(0) : 0}% WR, PnL: ${pp6 >= 0 ? "+" : ""}${pp6.toFixed(1)}%`);
  console.log(`    Blocked: ${blocked.length} trades, ${bw6}W / ${bl6}L, ${blocked.length > 0 ? (bw6/blocked.length*100).toFixed(0) : 0}% WR, PnL: ${bp6 >= 0 ? "+" : ""}${bp6.toFixed(1)}%\n`);
}

function evalAndPrint(name: string, pass: any[], blocked: any[]): FilterResult {
  const pw = pass.filter(t => t.result === "win").length;
  const bw = blocked.filter(t => t.result === "win").length;
  const pp = pass.reduce((s: number, t: any) => s + t.pnl, 0);
  const bp = blocked.reduce((s: number, t: any) => s + t.pnl, 0);
  return { name, passCount: pass.length, blockCount: blocked.length, passWins: pw, passLosses: pass.length - pw, blockWins: bw, blockLosses: blocked.length - bw, passPnl: pp, blockPnl: bp };
}

main().catch(console.error);
