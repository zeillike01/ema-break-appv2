/**
 * Test tight SL/TP configs for 50x leverage on BTC.
 * At 50x, each 1% price move = 50% margin move.
 * We need SL small enough to survive, TP large enough to profit.
 */
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma, calculateMACD } from "./strategy";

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

function simulate(klines: Kline[], idx: number, dir: "LONG" | "SHORT", sl: number, tp: number) {
  const entry = klines[idx].close;
  for (let i = idx + 1; i < klines.length; i++) {
    const b = klines[i];
    if (dir === "LONG") {
      if (b.low <= entry * (1 - sl / 100)) return { result: "loss" as const, pnl: -sl };
      if (b.high >= entry * (1 + tp / 100)) return { result: "win" as const, pnl: tp };
    } else {
      if (b.high >= entry * (1 + sl / 100)) return { result: "loss" as const, pnl: -sl };
      if (b.low <= entry * (1 - tp / 100)) return { result: "win" as const, pnl: tp };
    }
  }
  const last = klines[klines.length - 1].close;
  const pnl = dir === "LONG" ? ((last - entry) / entry) * 100 : ((entry - last) / entry) * 100;
  const result: "win" | "loss" = pnl > 0 ? "win" : "loss";
  return { result, pnl };
}

async function main() {
  console.log("\n  Fetching data...");
  const [k15m, k4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),
    fetchHistory(SYMBOL, "4H", 540),
  ]);
  console.log(`  Loaded: ${k15m.length} × 15m, ${k4h.length} × 4h`);
  const start = new Date(k15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(k15m[k15m.length - 1].closeTime).toISOString().slice(0, 10);
  console.log(`  Period: ${start} → ${end}\n`);

  // ── Compute MACD filter ────────────────────────────────────
  const closes4h = k4h.map(k => k.close);
  const macd4h = calculateMACD(closes4h, 8, 17, 9);
  const h4Bars = k4h.map((k, i) => ({ closeTime: k.closeTime, openTime: k.openTime, hist: macd4h.histogram[i] }));
  function get4hHist(t: number) {
    let best: typeof h4Bars[number] | null = null;
    for (const b of h4Bars) { if (b.openTime <= t) best = b; else break; }
    if (best && best.closeTime < t) return isNaN(best.hist) ? null : best.hist;
    return null;
  }

  // ── Collect signals ────────────────────────────────────────
  const c15m = k15m.map(k => k.close);
  const ema50 = calculateEMA(c15m, 50);
  const pivots = detectPivots(k15m, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);
  let lb = false, li = -1, sb = false, si = -1, rhl: any = null, rlh: any = null, hi = 0, lhi = 0;
  const candidates: { dir: "LONG" | "SHORT"; idx: number }[] = [];

  for (let i = 1; i < k15m.length; i++) {
    if (!lb && hasBrokenAboveEma(c15m, ema50, i)) { lb = true; li = i; }
    if (!sb && hasBrokenBelowEma(c15m, ema50, i)) { sb = true; si = i; }
    if (lb && c15m[i] < ema50[i]) lb = false;
    if (sb && c15m[i] > ema50[i]) sb = false;
    while (hi < higherLows.length && higherLows[hi].index <= i) { if (higherLows[hi].index > li && lb) rhl = higherLows[hi]; hi++; }
    while (lhi < lowerHighs.length && lowerHighs[lhi].index <= i) { if (lowerHighs[lhi].index > si && sb) rlh = lowerHighs[lhi]; lhi++; }
    if (lb && rhl && rhl.index === i) { const h = get4hHist(k15m[i].openTime); if (h !== null && h > 0) candidates.push({ dir: "LONG", idx: i }); }
    if (sb && rlh && rlh.index === i) { const h = get4hHist(k15m[i].openTime); if (h !== null && h < 0) candidates.push({ dir: "SHORT", idx: i }); }
  }

  console.log(`  MACD-filtered signals: ${candidates.length}\n`);

  // ── Test configs ───────────────────────────────────────────
  const LEVERAGE = 50;
  const START_CAP = 300;

  const configs = [
    { name: "0.3/0.9 (1:3)", sl: 0.3, tp: 0.9 },
    { name: "0.3/1.2 (1:4)", sl: 0.3, tp: 1.2 },
    { name: "0.5/1.0 (1:2)", sl: 0.5, tp: 1.0 },
    { name: "0.5/1.5 (1:3)", sl: 0.5, tp: 1.5 },
    { name: "0.5/2.0 (1:4)", sl: 0.5, tp: 2.0 },
    { name: "0.8/1.6 (1:2)", sl: 0.8, tp: 1.6 },
    { name: "0.8/2.4 (1:3)", sl: 0.8, tp: 2.4 },
    { name: "1.0/2.0 (1:2)", sl: 1.0, tp: 2.0 },
    { name: "1.0/3.0 (1:3)", sl: 1.0, tp: 3.0 },
  ];

  console.log(`  ┌────────────────┬──────┬──────┬───────┬────────┬────────┬────────┬────────┬──────────┬────────┐`);
  console.log(`  │ Config         │Trades│ Wins │  WR%  │ AvgWin │AvgLoss │  R:R   │ PnL%   │  Equity  │ Liq?   │`);
  console.log(`  ├────────────────┼──────┼──────┼───────┼────────┼────────┼────────┼────────┼──────────┼────────┤`);

  for (const cfg of configs) {
    let wins = 0, losses = 0, sumWin = 0, sumLoss = 0;
    let equity = START_CAP;
    let peak = START_CAP;
    let maxDD = 0;
    let liquidated = false;
    let liqTrade = 0;

    for (let t = 0; t < candidates.length; t++) {
      if (equity <= 0) { liquidated = true; liqTrade = t; break; }
      const { dir, idx } = candidates[t];
      const sim = simulate(k15m, idx, dir, cfg.sl, cfg.tp);

      // Apply leverage to PnL, then to equity
      const leveragedPnl = sim.pnl * LEVERAGE;
      const dollarPnl = equity * (leveragedPnl / 100);
      equity += dollarPnl;

      if (equity <= 0) { equity = 0; liquidated = true; liqTrade = t + 1; break; }

      if (sim.result === "win") { wins++; sumWin += sim.pnl * LEVERAGE; }
      else { losses++; sumLoss += Math.abs(sim.pnl * LEVERAGE); }
      peak = Math.max(peak, equity);
      const dd = ((peak - equity) / peak) * 100;
      maxDD = Math.max(maxDD, dd);
    }

    const total = wins + losses;
    const wr = total > 0 ? (wins / total * 100) : 0;
    const avgW = wins > 0 ? sumWin / wins : 0;
    const avgL = losses > 0 ? sumLoss / losses : 0;
    const rr = avgL > 0 ? (avgW / avgL).toFixed(2) : "∞";
    const totalPnl = sumWin - sumLoss;
    const liqLabel = liquidated ? `💀T${liqTrade}` : "  NO    ";

    console.log(
      `  │ ${cfg.name.padEnd(14)} │ ${String(total).padStart(4)} │ ${String(wins).padStart(4)} │ ${wr.toFixed(0).padStart(5)}% │ ${avgW.toFixed(1).padStart(6)}% │ ${avgL.toFixed(1).padStart(6)}% │ 1:${rr.padStart(4)} │ ${(totalPnl >= 0 ? "+" : "") + totalPnl.toFixed(1).padStart(6)}% │ $${String(equity.toFixed(0)).padStart(8)} │ ${liqLabel} │`
    );
  }

  console.log(`  └────────────────┴──────┴──────┴───────┴────────┴────────┴────────┴────────┴──────────┴────────┘`);
  console.log(`\n  Leverage: ${LEVERAGE}x | Starting capital: $${START_CAP} | Fees: 0.04% per side\n`);

  // ── Detailed trades for the best non-liquidated config ──────
  console.log(`  ── Best config trade-by-trade ───────────────────────────\n`);
  // Find best by equity
  let bestCfg = configs[0];
  let bestEquity = 0;
  for (const cfg of configs) {
    let eq = START_CAP;
    let liq = false;
    for (const c of candidates) {
      if (eq <= 0) { liq = true; break; }
      const sim = simulate(k15m, c.idx, c.dir, cfg.sl, cfg.tp);
      eq += eq * (sim.pnl * LEVERAGE / 100);
      if (eq <= 0) { eq = 0; liq = true; break; }
    }
    if (!liq && eq > bestEquity) { bestEquity = eq; bestCfg = cfg; }
  }

  console.log(`  Best: ${bestCfg.name} → Final equity: $${bestEquity.toFixed(2)}\n`);
  let eq = START_CAP;
  for (let t = 0; t < candidates.length; t++) {
    if (eq <= 0) break;
    const { dir, idx } = candidates[t];
    const sim = simulate(k15m, idx, dir, bestCfg.sl, bestCfg.tp);
    const leveragedPnl = sim.pnl * LEVERAGE;
    const dollarPnl = eq * (leveragedPnl / 100);
    const prevEq = eq;
    eq += dollarPnl;
    if (eq <= 0) eq = 0;
    const date = new Date(k15m[idx].closeTime).toISOString().slice(0, 16);
    const emoji = sim.result === "win" ? "🟢" : "🔴";
    console.log(
      `    ${emoji} ${dir.padEnd(5)} ${date}  PnL: ${(sim.pnl >= 0 ? "+" : "") + sim.pnl.toFixed(2)}% → leveraged: ${(leveragedPnl >= 0 ? "+" : "") + leveragedPnl.toFixed(1)}%  $${prevEq.toFixed(0)} → $${eq.toFixed(0)}`
    );
  }
}

main().catch(console.error);
