/**
 * Backtest: 1-Minute Scalp Spike Detector
 *
 * Fetches real 1m klines from MEXC, runs detectScalpSpikeBatch,
 * then simulates each trade bar-by-bar (SL/TP checked on every
 * subsequent 1m candle). Reports PnL, WR, PF, MAE/MFE, per-session
 * and per-pair breakdowns.
 */
import { detectScalpSpikeBatch, TP_R, FEE_PCT_PER_SIDE, COOLDOWN_BARS, MIN_STOP_PCT, MAX_STOP_PCT } from "../convex/scalpSpikeStrategy";
import type { Kline } from "./types";

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.005; // 0.5% risk per trade
const START_BALANCE = 150;

// ── MEXC 1m kline fetcher ──

async function fetch1mKlines(coin: string, bars: number): Promise<Kline[]> {
  const step = 60; // 1m = 60 seconds
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);

  while (collected.length < bars) {
    const start = end - 999 * step;
    const url = `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=Min1&start=${start}&end=${end}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status} for ${coin}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i],
        volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0,
        trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }

  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

// ── Trade simulator ──

interface TradeResult {
  coin: string;
  type: "LONG" | "SHORT";
  session: string;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  exitPrice: number;
  exitTime: number;
  reason: string;
  pnlUsd: number;
  pnlPercent: number;
  mfeR: number;
  maeR: number;
  holdBars: number;
  volRatio: number;
  signalTime: number;
}

function simulateTrade(
  coin: string,
  klines: Kline[],
  signalIdx: number,
  entryPrice: number,
  slPrice: number,
  tpPrice: number,
  type: "LONG" | "SHORT",
  session: string,
  volRatio: number,
  signalTime: number,
): TradeResult {
  const rd = Math.abs(entryPrice - slPrice);
  const sizeCoin = (START_BALANCE * RISK_PCT) / rd;
  const notional = entryPrice * sizeCoin;
  const margin = notional / LEV;

  let mfeR = 0;
  let maeR = 0;
  let exitPrice = entryPrice;
  let reason = "timeout";
  let holdBars = 0;

  // Walk forward from the bar AFTER signal
  for (let i = signalIdx + 1; i < klines.length; i++) {
    const bar = klines[i];
    holdBars++;

    // Check excursion first (adverse moves)
    if (rd > 0) {
      const fav = type === "LONG"
        ? (bar.high - entryPrice) / rd
        : (entryPrice - bar.low) / rd;
      const adv = type === "LONG"
        ? (entryPrice - bar.low) / rd
        : (bar.high - entryPrice) / rd;
      if (fav > mfeR) mfeR = fav;
      if (adv > maeR) maeR = adv;
    }

    // Check SL (adverse first — if both hit on same bar, SL takes priority)
    if (type === "LONG") {
      if (bar.low <= slPrice) {
        exitPrice = slPrice;
        reason = "Stop Loss";
        break;
      }
      if (bar.high >= tpPrice) {
        exitPrice = tpPrice;
        reason = "Take Profit";
        break;
      }
    } else {
      if (bar.high >= slPrice) {
        exitPrice = slPrice;
        reason = "Stop Loss";
        break;
      }
      if (bar.low <= tpPrice) {
        exitPrice = tpPrice;
        reason = "Take Profit";
        break;
      }
    }

    // Timeout: hold max 60 bars (1 hour on 1m)
    if (holdBars >= 60) {
      exitPrice = bar.close;
      reason = "timeout";
      break;
    }
  }

  // PnL calculation
  const side = type === "LONG" ? 1 : -1;
  const entryFee = notional * FEE_PCT_PER_SIDE;
  const exitFee = reason === "Take Profit" ? notional * FEE_PCT_PER_SIDE * 0.5 : notional * FEE_PCT_PER_SIDE; // maker exit on TP
  const fees = entryFee + exitFee;
  const pnl = (exitPrice - entryPrice) * sizeCoin * side - fees;
  const pnlPercent = (pnl / margin) * 100;

  return {
    coin, type, session, entryPrice, slPrice, tpPrice,
    exitPrice, exitTime: klines[Math.min(signalIdx + holdBars, klines.length - 1)]?.closeTime ?? 0,
    reason, pnlUsd: pnl, pnlPercent, mfeR, maeR,
    holdBars, volRatio, signalTime,
  };
}

// ── Main backtest ──

async function backtestPair(coin: string, bars: number): Promise<TradeResult[]> {
  console.error(`  Fetching ${bars} 1m bars for ${coin}...`);
  const klines = await fetch1mKlines(coin, bars);
  console.error(`  Got ${klines.length} bars (${((klines.length / 60) / 24).toFixed(1)} days)`);

  const signals = detectScalpSpikeBatch(klines);
  console.error(`  Found ${signals.length} signals`);

  const trades: TradeResult[] = [];
  for (const sig of signals) {
    trades.push(simulateTrade(
      coin, klines, sig.idx,
      sig.entryPrice, sig.slPrice, sig.tpPrice,
      sig.type, sig.session, sig.volRatio, sig.signalTime,
    ));
  }
  return trades;
}

function printMetrics(trades: TradeResult[], label: string) {
  if (trades.length === 0) {
    console.log(`\n=== ${label}: NO TRADES ===`);
    return;
  }

  const closed = trades.filter(t => t.reason !== "timeout");
  const timeouts = trades.filter(t => t.reason === "timeout");
  const wins = closed.filter(t => t.pnlUsd > 0);
  const losses = closed.filter(t => t.pnlUsd <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : Infinity;
  const avgMfe = closed.reduce((s, t) => s + t.mfeR, 0) / closed.length;
  const avgMae = closed.reduce((s, t) => s + t.maeR, 0) / closed.length;
  const avgHold = closed.reduce((s, t) => s + t.holdBars, 0) / closed.length;

  console.log(`\n=== ${label} ===`);
  console.log(`Total signals: ${trades.length} | Closed: ${closed.length} | Timeouts: ${timeouts.length}`);
  console.log(`PnL: $${totalPnl.toFixed(2)} | WR: ${((wins.length / closed.length) * 100).toFixed(1)}% (${wins.length}W / ${losses.length}L)`);
  console.log(`PF: ${pf.toFixed(2)} | Avg Win: $${wins.length ? (grossWin / wins.length).toFixed(2) : "N/A"} | Avg Loss: $${losses.length ? (-grossLoss / losses.length).toFixed(2) : "N/A"}`);
  console.log(`Avg MFE: ${avgMfe.toFixed(2)}R | Avg MAE: ${avgMae.toFixed(2)}R | Avg Hold: ${avgHold.toFixed(0)} bars (${avgHold.toFixed(0)}min)`);
  console.log(`Exit reasons: TP ${closed.filter(t => t.reason === "Take Profit").length} | SL ${closed.filter(t => t.reason === "Stop Loss").length} | Timeout ${timeouts.length}`);

  // By session
  const bySession: Record<string, TradeResult[]> = {};
  for (const t of closed) {
    if (!bySession[t.session]) bySession[t.session] = [];
    bySession[t.session].push(t);
  }
  console.log(`\n  By Session:`);
  for (const [s, ts] of Object.entries(bySession).sort((a, b) =>
    b[1].reduce((s, t) => s + t.pnlUsd, 0) - a[1].reduce((s, t) => s + t.pnlUsd, 0)
  )) {
    const w = ts.filter(t => t.pnlUsd > 0).length;
    const p = ts.reduce((s, t) => s + t.pnlUsd, 0);
    console.log(`    ${s.padEnd(8)} ${ts.length}T  WR:${((w / ts.length) * 100).toFixed(0)}%  PnL:$${p.toFixed(2)}  MFE:${(ts.reduce((s, t) => s + t.mfeR, 0) / ts.length).toFixed(2)}R  MAE:${(ts.reduce((s, t) => s + t.maeR, 0) / ts.length).toFixed(2)}R`);
  }

  // By pair
  const byPair: Record<string, TradeResult[]> = {};
  for (const t of closed) {
    if (!byPair[t.coin]) byPair[t.coin] = [];
    byPair[t.coin].push(t);
  }
  console.log(`\n  By Pair:`);
  for (const [p, ts] of Object.entries(byPair).sort((a, b) =>
    b[1].reduce((s, t) => s + t.pnlUsd, 0) - a[1].reduce((s, t) => s + t.pnlUsd, 0)
  )) {
    const w = ts.filter(t => t.pnlUsd > 0).length;
    const pnl = ts.reduce((s, t) => s + t.pnlUsd, 0);
    console.log(`    ${p.padEnd(10)} ${ts.length}T  WR:${((w / ts.length) * 100).toFixed(0)}%  PnL:$${pnl.toFixed(2)}`);
  }

  // By direction
  const longs = closed.filter(t => t.type === "LONG");
  const shorts = closed.filter(t => t.type === "SHORT");
  console.log(`\n  By Direction:`);
  if (longs.length) {
    const lw = longs.filter(t => t.pnlUsd > 0).length;
    console.log(`    LONG   ${longs.length}T  WR:${((lw / longs.length) * 100).toFixed(0)}%  PnL:$${longs.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  }
  if (shorts.length) {
    const sw = shorts.filter(t => t.pnlUsd > 0).length;
    console.log(`    SHORT  ${shorts.length}T  WR:${((sw / shorts.length) * 100).toFixed(0)}%  PnL:$${shorts.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  }

  // Individual trades (last 10)
  console.log(`\n  Last 10 trades (newest first):`);
  for (const t of trades.slice(-10).reverse()) {
    const d = new Date(t.signalTime).toISOString().slice(0, 16).replace("T", " ");
    console.log(`    ${d} ${t.coin.padEnd(6)} ${t.type.padEnd(5)} ${t.session.padEnd(8)} Entry:${t.entryPrice.toFixed(6)} PnL:$${t.pnlUsd.toFixed(2)} MFE:${t.mfeR.toFixed(2)}R MAE:${t.maeR.toFixed(2)}R ${t.reason} (${t.holdBars} bars) VR:${t.volRatio.toFixed(1)}x`);
  }
}

// ── Run ──

const PAIRS = ["SOL", "ADA", "NEAR", "INJ", "ARB", "PEPE", "OP", "FARTCOIN"];
const BARS = 10_000; // ~7 days of 1m data

async function main() {
  console.log(`\n1-Minute Scalp Spike Backtest`);
  console.log(`=============================`);
  console.log(`Pairs: ${PAIRS.join(", ")}`);
  console.log(`Bars: ${BARS} (~${(BARS / 60 / 24).toFixed(1)} days per pair)`);
  console.log(`Params: SMA=${30} Vol≥${2.5}x TP=${TP_R}R Stop=[${(MIN_STOP_PCT * 100).toFixed(2)}%-${(MAX_STOP_PCT * 100).toFixed(1)}%] Cooldown=${COOLDOWN_BARS}bars`);
  console.log(`Risk: ${RISK_PCT * 100}% | Leverage: ${LEV}x | Fee: ${FEE_PCT_PER_SIDE * 100 * 2}% round-trip`);

  const allTrades: TradeResult[] = [];

  for (const pair of PAIRS) {
    try {
      const trades = await backtestPair(pair, BARS);
      allTrades.push(...trades);
    } catch (e: any) {
      console.error(`  ERROR ${pair}: ${e.message}`);
    }
  }

  // Print per-pair results
  for (const pair of PAIRS) {
    const pairTrades = allTrades.filter(t => t.coin === pair);
    if (pairTrades.length > 0) {
      printMetrics(pairTrades, `${pair} (individual)`);
    }
  }

  // Print aggregate
  printMetrics(allTrades, `AGGREGATE (all pairs)`);
}

main().catch(console.error);
