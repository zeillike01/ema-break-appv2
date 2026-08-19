/**
 * Direction breakdown: Long vs Short performance with MACD filter
 */
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";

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

function simulateDetailed(
  klines: Kline[],
  signalIndex: number,
  direction: "LONG" | "SHORT",
  slPct: number,
  tpPct: number,
) {
  const entry = klines[signalIndex].close;
  for (let i = signalIndex + 1; i < klines.length; i++) {
    const bar = klines[i];
    if (direction === "LONG") {
      const sl = entry * (1 - slPct / 100);
      const tp = entry * (1 + tpPct / 100);
      if (bar.low <= sl) return { result: "loss" as const, pnl: -slPct - 0.08, exitType: "Stop Loss", barsHeld: i - signalIndex };
      if (bar.high >= tp) return { result: "win" as const, pnl: tpPct - 0.08, exitType: "Take Profit", barsHeld: i - signalIndex };
    } else {
      const sl = entry * (1 + slPct / 100);
      const tp = entry * (1 - tpPct / 100);
      if (bar.high >= sl) return { result: "loss" as const, pnl: -slPct - 0.08, exitType: "Stop Loss", barsHeld: i - signalIndex };
      if (bar.low <= tp) return { result: "win" as const, pnl: tpPct - 0.08, exitType: "Take Profit", barsHeld: i - signalIndex };
    }
  }
  const last = klines[klines.length - 1].close;
  const pnl = direction === "LONG"
    ? ((last - entry) / entry) * 100 - 0.08
    : ((entry - last) / entry) * 100 - 0.08;
  const result: "win" | "loss" = pnl > 0 ? "win" : "loss";
  return { result, pnl, exitType: "End of data", barsHeld: klines.length - 1 - signalIndex };
}

async function main() {
  console.log("\n  Fetching data...");
  const [klines15m, klines4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),
    fetchHistory(SYMBOL, "4H", 540),
  ]);
  console.log(`  Loaded: ${klines15m.length} × 15m, ${klines4h.length} × 4h\n`);

  const closes15m = klines15m.map(k => k.close);
  const ema50 = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map(k => k.close);

  // Fast MACD (8,17,9)
  const ema8 = calculateEMA(closes4h, 8);
  const ema17 = calculateEMA(closes4h, 17);
  const macdLine = closes4h.map((_, i) => isNaN(ema8[i]) || isNaN(ema17[i]) ? NaN : ema8[i] - ema17[i]);
  const validMacd = macdLine.filter(v => !isNaN(v));
  const signalOfValid = calculateEMA(validMacd, 9);
  const signalLine = new Array(closes4h.length).fill(NaN);
  let vi = 0;
  for (let i = 0; i < closes4h.length; i++) {
    if (!isNaN(macdLine[i])) { if (vi < signalOfValid.length) signalLine[i] = signalOfValid[vi]; vi++; }
  }
  const histogram = closes4h.map((_, i) => isNaN(macdLine[i]) || isNaN(signalLine[i]) ? NaN : macdLine[i] - signalLine[i]);

  const h4Bars = klines4h.map((k, i) => ({ closeTime: k.closeTime, openTime: k.openTime, histogram: histogram[i] }));
  function get4hHist(openTime15m: number): number | null {
    let best: typeof h4Bars[number] | null = null;
    for (const bar of h4Bars) { if (bar.openTime <= openTime15m) best = bar; else break; }
    if (best && best.closeTime < openTime15m) return isNaN(best.histogram) ? null : best.histogram;
    return null;
  }

  // Collect candidates
  const pivots = detectPivots(klines15m, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);
  let longBreakActive = false, longBreakIndex = -1, shortBreakActive = false, shortBreakIndex = -1;
  let recentHigherLow: any = null, recentLowerHigh: any = null, hlIndex = 0, lhIndex = 0;
  const candidates: { direction: "LONG" | "SHORT"; index: number; time: number; entryPrice: number }[] = [];

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];
    if (!longBreakActive && hasBrokenAboveEma(closes15m, ema50, i)) { longBreakActive = true; longBreakIndex = i; }
    if (!shortBreakActive && hasBrokenBelowEma(closes15m, ema50, i)) { shortBreakActive = true; shortBreakIndex = i; }
    if (longBreakActive && closes15m[i] < ema50[i]) longBreakActive = false;
    if (shortBreakActive && closes15m[i] > ema50[i]) shortBreakActive = false;
    while (hlIndex < higherLows.length && higherLows[hlIndex].index <= i) {
      if (higherLows[hlIndex].index > longBreakIndex && longBreakActive) recentHigherLow = higherLows[hlIndex]; hlIndex++;
    }
    while (lhIndex < lowerHighs.length && lowerHighs[lhIndex].index <= i) {
      if (lowerHighs[lhIndex].index > shortBreakIndex && shortBreakActive) recentLowerHigh = lowerHighs[lhIndex]; lhIndex++;
    }
    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) candidates.push({ direction: "LONG", index: i, time: bar.closeTime, entryPrice: bar.close });
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) candidates.push({ direction: "SHORT", index: i, time: bar.closeTime, entryPrice: bar.close });
  }

  const SL = 2, TP = 4;

  // Simulate all
  const allTrades = candidates.map(c => {
    const sim = simulateDetailed(klines15m, c.index, c.direction, SL, TP);
    const hist = get4hHist(klines15m[c.index].openTime);
    const macdPass = hist !== null && (c.direction === "LONG" ? hist > 0 : hist < 0);
    return { ...c, ...sim, macdFiltered: macdPass, time: new Date(klines15m[c.index].closeTime).toISOString().slice(0, 16) };
  });

  // ── Helper to print a direction table ───────────────────────
  function printDirection(label: string, trades: typeof allTrades) {
    const winners = trades.filter(t => t.result === "win");
    const losers = trades.filter(t => t.result === "loss");
    const wr = trades.length > 0 ? (winners.length / trades.length * 100) : 0;
    const avgWin = winners.length > 0 ? winners.reduce((s, t) => s + t.pnl, 0) / winners.length : 0;
    const avgLoss = losers.length > 0 ? losers.reduce((s, t) => s + t.pnl, 0) / losers.length : 0;
    const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
    const tpHits = winners.filter(t => t.exitType === "Take Profit").length;
    const avgWinBars = winners.length > 0 ? winners.reduce((s, t) => s + t.barsHeld, 0) / winners.length : 0;
    const avgLossBars = losers.length > 0 ? losers.reduce((s, t) => s + t.barsHeld, 0) / losers.length : 0;
    const rr = avgLoss !== 0 ? (Math.abs(avgWin) / Math.abs(avgLoss)).toFixed(2) : "∞";

    console.log(`  ── ${label} ─────────────────────────────────────`);
    console.log(`  Total:       ${trades.length}`);
    console.log(`  Winners:     ${winners.length}  (${wr.toFixed(1)}% win rate)`);
    console.log(`  Losers:      ${losers.length}`);
    console.log(`  Avg win:     +${avgWin.toFixed(2)}%`);
    console.log(`  Avg loss:    ${avgLoss.toFixed(2)}%`);
    console.log(`  R:R:         1 : ${rr}`);
    console.log(`  Total PnL:   ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(2)}%`);
    console.log(`  Hit full TP: ${tpHits}/${winners.length} (${winners.length > 0 ? (tpHits/winners.length*100).toFixed(0) : 0}%)`);
    console.log(`  Avg bars:    ${avgWinBars.toFixed(0)} (win) / ${avgLossBars.toFixed(0)} (loss)`);
    console.log();
  }

  // ── UNFILTERED ──────────────────────────────────────────────
  console.log("  ═══════════════════════════════════════════════════════");
  console.log("  ║  UNFILTERED (no MACD)                               ║");
  console.log("  ═══════════════════════════════════════════════════════\n");

  const allLongs = allTrades.filter(t => t.direction === "LONG");
  const allShorts = allTrades.filter(t => t.direction === "SHORT");
  printDirection("ALL LONGS (unfiltered)", allLongs);
  printDirection("ALL SHORTS (unfiltered)", allShorts);

  // ── MACD FILTERED ───────────────────────────────────────────
  console.log("  ═══════════════════════════════════════════════════════");
  console.log("  ║  WITH FAST MACD (8,17,9) HISTOGRAM FILTER           ║");
  console.log("  ═══════════════════════════════════════════════════════\n");

  const filteredLongs = allTrades.filter(t => t.direction === "LONG" && t.macdFiltered);
  const filteredShorts = allTrades.filter(t => t.direction === "SHORT" && t.macdFiltered);
  printDirection("LONGS + MACD filter", filteredLongs);
  printDirection("SHORTS + MACD filter", filteredShorts);

  // ── BLOCKED trades ──────────────────────────────────────────
  console.log("  ═══════════════════════════════════════════════════════");
  console.log("  ║  BLOCKED by MACD filter                              ║");
  console.log("  ═══════════════════════════════════════════════════════\n");

  const blockedLongs = allTrades.filter(t => t.direction === "LONG" && !t.macdFiltered);
  const blockedShorts = allTrades.filter(t => t.direction === "SHORT" && !t.macdFiltered);
  printDirection("BLOCKED LONGS", blockedLongs);
  printDirection("BLOCKED SHORTS", blockedShorts);

  // ── SIDE-BY-SIDE ────────────────────────────────────────────
  console.log("  ═══════════════════════════════════════════════════════════════════════════════");
  console.log("  ║  SIDE-BY-SIDE COMPARISON                                                  ║");
  console.log("  ═══════════════════════════════════════════════════════════════════════════════\n");

  const header = `  ${"Configuration".padEnd(35)} ${"Trades".padStart(7)} ${"Wins".padStart(5)} ${"Losses".padStart(6)} ${"WR%".padStart(6)} ${"Avg Win".padStart(9)} ${"Avg Loss".padStart(9)} ${"R:R".padStart(8)} ${"Total PnL".padStart(11)}`;
  console.log(header);
  console.log("  " + "─".repeat(105));

  function row(label: string, trades: typeof allTrades) {
    const w = trades.filter(t => t.result === "win");
    const l = trades.filter(t => t.result === "loss");
    const wr = trades.length > 0 ? (w.length / trades.length * 100) : 0;
    const aw = w.length > 0 ? w.reduce((s, t) => s + t.pnl, 0) / w.length : 0;
    const al = l.length > 0 ? l.reduce((s, t) => s + t.pnl, 0) / l.length : 0;
    const rr = al !== 0 ? (Math.abs(aw) / Math.abs(al)).toFixed(2) : "∞";
    const tp = trades.reduce((s, t) => s + t.pnl, 0);
    console.log(`  ${label.padEnd(35)} ${String(trades.length).padStart(7)} ${String(w.length).padStart(5)} ${String(l.length).padStart(6)} ${wr.toFixed(1).padStart(5)}% ${("+" + aw.toFixed(2) + "%").padStart(9)} ${(al.toFixed(2) + "%").padStart(9)} ${("1:" + rr).padStart(8)} ${(tp >= 0 ? "+" : "") + tp.toFixed(2) + "%".padStart(9)} ${tp >= 0 ? "✅" : "❌"}`);
  }

  row("Unfiltered LONG", allLongs);
  row("Unfiltered SHORT", allShorts);
  row("Unfiltered ALL", allTrades);
  console.log();
  row("MACD LONG", filteredLongs);
  row("MACD SHORT", filteredShorts);
  row("MACD ALL", [...filteredLongs, ...filteredShorts]);
  console.log();
  row("Blocked LONG", blockedLongs);
  row("Blocked SHORT", blockedShorts);

  // ── Winner by time of day ───────────────────────────────────
  console.log("\n\n  ═══════════════════════════════════════════════════════");
  console.log("  ║  SESSION ANALYSIS (filtered trades)                  ║");
  console.log("  ═══════════════════════════════════════════════════════\n");

  const filtered = [...filteredLongs, ...filteredShorts];
  const sessions: Record<string, typeof filtered> = { "Asia (00-08 UTC)": [], "EU (08-14 UTC)": [], "US (14-21 UTC)": [], "Night (21-00 UTC)": [] };

  for (const t of filtered) {
    const hour = new Date(klines15m[t.index].closeTime).getUTCHours();
    if (hour < 8) sessions["Asia (00-08 UTC)"].push(t);
    else if (hour < 14) sessions["EU (08-14 UTC)"].push(t);
    else if (hour < 21) sessions["US (14-21 UTC)"].push(t);
    else sessions["Night (21-00 UTC)"].push(t);
  }

  for (const [session, trades] of Object.entries(sessions)) {
    if (trades.length === 0) continue;
    const w = trades.filter(t => t.result === "win").length;
    const wr = (w / trades.length * 100).toFixed(0);
    const tpnl = trades.reduce((s, t) => s + t.pnl, 0);
    console.log(`  ${session.padEnd(20)} ${trades.length} trades, ${wr}% WR, PnL: ${tpnl >= 0 ? "+" : ""}${tpnl.toFixed(1)}%`);
  }
}

main().catch(console.error);
