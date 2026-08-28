/**
 * VOLUME SPIKE v2 BACKTEST — 30 days, all 8 pairs, compounding capital.
 *
 * Changes from v1:
 *   - TP: 1.5R → 2R
 *   - Session filter: London + NY only
 *   - Vol filter: mid only (0.4–0.8% ATR)
 *   - Variant tag: vol-spike-v2
 *
 * Usage: bun run src/lib/vol-spike-v2-backtest.ts
 */

import * as fs from "fs";

const pairs = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB"];

type Kline = {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
  quoteVolume: number;
  trades: number;
};

// ── Config ──
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;       // 2.5% risk per trade
const LEVERAGE = 50;
const TP_R = 2;               // widened from 1.5R
const STOP_BUFFER = 0.001;    // 0.1% beyond wick
const COOLDOWN_BARS = 12;     // 3h = 12 × 15min
const STALE_BARS = 2;         // 30min = 2 × 15min
const TAKER_FEE_PCT = 0.06;   // 0.06% taker fee
const SLIPPAGE_BPS = 10;      // 10 bps avg slippage

// ── Load cached klines ──
function loadKlines(pair: string): Kline[] {
  const path = `/tmp/cand-${pair}-Min15.json`;
  const raw = JSON.parse(fs.readFileSync(path, "utf8"));
  // MEXC contract API returns seconds; convert to ms
  const toMs = (v: number) => v > 1e12 ? v : v * 1000;
  if (Array.isArray(raw) && raw.length > 0 && raw[0].openTime !== undefined) {
    return raw.map((k: any) => ({
      openTime: toMs(k.openTime), open: k.open, high: k.high, low: k.low,
      close: k.close, volume: k.volume, closeTime: toMs(k.closeTime),
      quoteVolume: k.quoteVolume ?? 0, trades: k.trades ?? 0,
    }));
  }
  // Dict format: {time:[], open:[], ...}
  const out: Kline[] = [];
  for (let i = 0; i < raw.time.length; i++) {
    out.push({
      openTime: toMs(raw.time[i]), open: raw.open[i], high: raw.high[i],
      low: raw.low[i], close: raw.close[i], volume: raw.vol[i],
      closeTime: i < raw.time.length - 1 ? toMs(raw.time[i + 1]) : toMs(raw.time[i]) + 900_000,
      quoteVolume: 0, trades: 0,
    });
  }
  return out;
}

// ── Session filter ──
function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

function isSessionAllowed(ms: number): boolean {
  const s = sessionOf(ms);
  return s === "london" || s === "ny";
}

// ── ATR% filter ──
function atrPct(k15: Kline[], idx: number): number | undefined {
  if (idx < 15) return undefined;
  let sum = 0;
  for (let i = idx - 13; i <= idx; i++) {
    sum += Math.max(
      k15[i].high - k15[i].low,
      Math.abs(k15[i].high - k15[i - 1].close),
      Math.abs(k15[i].low - k15[i - 1].close),
    );
  }
  const atr = sum / 14;
  const last = k15[idx].close;
  return last > 0 ? (atr / last) * 100 : undefined;
}

// ── Volume spike detector (same as Convex bot) ──
function detectVolumeSpike(k15: Kline[], idx: number): {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  stopDist: number;
} | null {
  if (idx < 25) return null;

  // 20-bar SMA of volume
  let volSum = 0;
  for (let j = idx - 19; j <= idx; j++) volSum += k15[j].volume;
  const volSma = volSum / 20;
  if (volSma <= 0) return null;

  const bar = k15[idx];
  const volRatio = bar.volume / volSma;
  if (volRatio < 2) return null; // need ≥ 2× volume

  const range = bar.high - bar.low;
  if (range <= 0) return null;
  const body = Math.abs(bar.close - bar.open);
  if (body / range > 0.7) return null; // marubozu — already moved too much
  if (body / range < 0.3) return null; // indecisive — tiny body

  const midpoint = (bar.high + bar.low) / 2;

  if (bar.close > bar.open && bar.close > midpoint) {
    const wick = bar.low;
    const slPrice = wick * (1 - STOP_BUFFER);
    const entryPrice = bar.close;
    const stopDist = entryPrice - slPrice;
    const rp = stopDist / entryPrice;
    if (rp > 0.001 && rp < 0.03) {
      return {
        type: "LONG", entryPrice, slPrice,
        tpPrice: entryPrice + TP_R * stopDist,
        signalTime: bar.closeTime, stopDist,
      };
    }
  }

  if (bar.close < bar.open && bar.close < midpoint) {
    const wick = bar.high;
    const slPrice = wick * (1 + STOP_BUFFER);
    const entryPrice = bar.close;
    const stopDist = slPrice - entryPrice;
    const rp = stopDist / entryPrice;
    if (rp > 0.001 && rp < 0.03) {
      return {
        type: "SHORT", entryPrice, slPrice,
        tpPrice: entryPrice - TP_R * stopDist,
        signalTime: bar.closeTime, stopDist,
      };
    }
  }
  return null;
}

// ── Apply slippage ──
function applySlip(price: number, side: "LONG" | "SHORT"): number {
  const slip = price * (SLIPPAGE_BPS / 10_000);
  return side === "LONG" ? price + slip : price - slip;
}

// ── Trade type ──
type Trade = {
  pair: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  pnlUsd: number;
  reason: string;
  mfeR: number;
  maeR: number;
  session: string;
  volPct: number;
};

// ── Run backtest for one pair ──
function runBacktest(k15: Kline[], pair: string): Trade[] {
  const trades: Trade[] = [];
  let balance = STARTING_CAPITAL;
  let inPosition = false;
  let current: Partial<Trade> & { riskDist?: number } = {};
  let lastTradeBar = -COOLDOWN_BARS;

  for (let i = 25; i < k15.length; i++) {
    const bar = k15[i];

    // Resolve open trade
    if (inPosition && current.entryPrice) {
      const riskDist = current.riskDist!;
      const isLong = current.type === "LONG";

      let mfeR = current.mfeR ?? 0;
      let maeR = current.maeR ?? 0;

      const fav = isLong
        ? (bar.high - current.entryPrice!) / riskDist
        : (current.entryPrice! - bar.low) / riskDist;
      const adv = isLong
        ? (current.entryPrice! - bar.low) / riskDist
        : (bar.high - current.entryPrice!) / riskDist;
      if (fav > mfeR) mfeR = fav;
      if (adv > maeR) maeR = adv;

      // SL first (adverse)
      if (isLong && bar.low <= current.slPrice!) {
        const exitPrice = applySlip(current.slPrice!, "LONG");
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = -riskUsd;
        balance += pnlUsd;
        trades.push({
          pair, type: current.type!, entryPrice: current.entryPrice!,
          slPrice: current.slPrice!, tpPrice: current.tpPrice!,
          exitPrice, entryTime: current.entryTime!, exitTime: bar.closeTime,
          pnlUsd, reason: "Stop Loss", mfeR, maeR,
          session: current.session!, volPct: current.volPct!,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      if (!isLong && bar.high >= current.slPrice!) {
        const exitPrice = applySlip(current.slPrice!, "SHORT");
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = -riskUsd;
        balance += pnlUsd;
        trades.push({
          pair, type: current.type!, entryPrice: current.entryPrice!,
          slPrice: current.slPrice!, tpPrice: current.tpPrice!,
          exitPrice, entryTime: current.entryTime!, exitTime: bar.closeTime,
          pnlUsd, reason: "Stop Loss", mfeR, maeR,
          session: current.session!, volPct: current.volPct!,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }

      // TP (favorable)
      if (isLong && bar.high >= current.tpPrice!) {
        const exitPrice = applySlip(current.tpPrice!, "LONG");
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = riskUsd * TP_R;
        balance += pnlUsd;
        trades.push({
          pair, type: current.type!, entryPrice: current.entryPrice!,
          slPrice: current.slPrice!, tpPrice: current.tpPrice!,
          exitPrice, entryTime: current.entryTime!, exitTime: bar.closeTime,
          pnlUsd, reason: "Take Profit", mfeR, maeR,
          session: current.session!, volPct: current.volPct!,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      if (!isLong && bar.low <= current.tpPrice!) {
        const exitPrice = applySlip(current.tpPrice!, "SHORT");
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = riskUsd * TP_R;
        balance += pnlUsd;
        trades.push({
          pair, type: current.type!, entryPrice: current.entryPrice!,
          slPrice: current.slPrice!, tpPrice: current.tpPrice!,
          exitPrice, entryTime: current.entryTime!, exitTime: bar.closeTime,
          pnlUsd, reason: "Take Profit", mfeR, maeR,
          session: current.session!, volPct: current.volPct!,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }

      current.mfeR = mfeR;
      current.maeR = maeR;
      continue;
    }

    // Look for new entry
    if (!inPosition && (i - lastTradeBar) >= COOLDOWN_BARS) {
      const sig = detectVolumeSpike(k15, i);
      if (!sig) continue;

      // Session filter (NEW)
      if (!isSessionAllowed(sig.signalTime)) continue;

      // Vol filter (NEW)
      const vol = atrPct(k15, i);
      if (vol !== undefined && (vol < 0.4 || vol > 0.8)) continue;

      // Entry
      const entryPrice = applySlip(sig.entryPrice, sig.type);
      const riskDist = Math.abs(entryPrice - sig.slPrice);
      if (riskDist <= 0) continue;

      const session = sessionOf(sig.signalTime);
      const volPct = vol ?? 0;

      inPosition = true;
      current = {
        type: sig.type,
        entryPrice,
        slPrice: sig.slPrice,
        tpPrice: sig.tpPrice,
        entryTime: sig.signalTime,
        riskDist,
        mfeR: 0,
        maeR: 0,
        session,
        volPct,
      };
    }
  }

  // Force close at end
  if (inPosition && current.entryPrice) {
    const lastBar = k15[k15.length - 1];
    const riskDist = current.riskDist!;
    const isLong = current.type === "LONG";
    const fav = isLong
      ? (lastBar.close - current.entryPrice!) / riskDist
      : (current.entryPrice! - lastBar.close) / riskDist;
    const riskUsd = STARTING_CAPITAL * RISK_PCT;
    const pnlUsd = riskUsd * fav;
    trades.push({
      pair, type: current.type!, entryPrice: current.entryPrice!,
      slPrice: current.slPrice!, tpPrice: current.tpPrice!,
      exitPrice: lastBar.close, entryTime: current.entryTime!,
      exitTime: lastBar.closeTime, pnlUsd, reason: "Force Close",
      mfeR: current.mfeR ?? 0, maeR: current.maeR ?? 0,
      session: current.session!, volPct: current.volPct!,
    });
  }

  return trades;
}

// ── Main ──
async function main() {
  console.log("═══════════════════════════════════════════════════");
  console.log("  VOLUME SPIKE v2 BACKTEST — 30 DAYS");
  console.log("═══════════════════════════════════════════════════");
  console.log(`  TP: ${TP_R}R | Session: London+NY | Vol: 0.4-0.8%`);
  console.log(`  Risk: ${RISK_PCT * 100}% | Leverage: ${LEVERAGE}x | Capital: $${STARTING_CAPITAL}`);
  console.log("");

  // Check data availability
  const missing = pairs.filter((p) => !fs.existsSync(`/tmp/cand-${p}-Min15.json`));
  if (missing.length > 0) {
    console.log(`Missing cached data for: ${missing.join(", ")}`);
    return;
  }

  const allTrades: Trade[] = [];
  let totalPnl = 0;

  for (const pair of pairs) {
    try {
      const k15 = loadKlines(pair);
      // Take last 3000 bars (~31 days)
      const recent = k15.slice(-3000);
      console.log(`${pair}: ${recent.length} bars`);
      const trades = runBacktest(recent, pair);
      allTrades.push(...trades);
      const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
      totalPnl += pnl;
      const wins = trades.filter((t) => t.pnlUsd > 0).length;
      console.log(`  ${trades.length} trades, ${wins}W/${trades.length - wins}L, PnL: $${pnl.toFixed(2)}`);
    } catch (e: any) {
      console.log(`  ERROR: ${e.message}`);
    }
  }

  // Summary
  const closed = allTrades.filter((t) => t.reason !== "Force Close");
  const wins = closed.filter((t) => t.pnlUsd > 0);
  const losses = closed.filter((t) => t.pnlUsd <= 0);

  console.log("\n═══════════════════════════════════════════════════");
  console.log("  RESULTS");
  console.log("═══════════════════════════════════════════════════");
  console.log(`  Total trades: ${allTrades.length}`);
  console.log(`  Wins: ${wins.length} | Losses: ${losses.length}`);
  console.log(`  Win Rate: ${closed.length ? ((wins.length / closed.length) * 100).toFixed(1) : 0}%`);
  console.log(`  Total PnL: $${totalPnl.toFixed(2)}`);
  console.log(`  Final Capital: $${(STARTING_CAPITAL + totalPnl).toFixed(2)}`);
  const pf = losses.length > 0 && wins.length > 0
    ? (wins.reduce((s, t) => s + t.pnlUsd, 0) / Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0))).toFixed(2)
    : "N/A";
  console.log(`  Profit Factor: ${pf}`);

  // Per coin
  console.log("\n═══ PER COIN ═══");
  const byCoin = new Map<string, Trade[]>();
  for (const t of allTrades) {
    if (!byCoin.has(t.pair)) byCoin.set(t.pair, []);
    byCoin.get(t.pair)!.push(t);
  }
  for (const [coin, trades] of Array.from(byCoin.entries()).sort((a, b) => {
    return b[1].reduce((s, t) => s + t.pnlUsd, 0) - a[1].reduce((s, t) => s + t.pnlUsd, 0);
  })) {
    const w = trades.filter((t) => t.pnlUsd > 0).length;
    const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
    const wr = trades.length ? ((w / trades.length) * 100).toFixed(0) : "0";
    console.log(`  ${coin.padEnd(10)}: ${trades.length} trades, ${w}W/${trades.length - w}L (${wr}%) PnL: $${pnl.toFixed(2)}`);
  }

  // Session breakdown
  console.log("\n═══ SESSION BREAKDOWN ═══");
  const sessions: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    const s = t.session;
    if (!sessions[s]) sessions[s] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) sessions[s].wins++;
    else sessions[s].losses++;
    sessions[s].pnl += t.pnlUsd;
  }
  for (const [s, v] of Object.entries(sessions)) {
    const total = v.wins + v.losses;
    const wr = total > 0 ? ((v.wins / total) * 100).toFixed(0) : "0";
    console.log(`  ${s.padEnd(10)}: ${v.wins}W/${v.losses}L (${wr}%) PnL: $${v.pnl.toFixed(2)}`);
  }

  // Direction breakdown
  console.log("\n═══ DIRECTION BREAKDOWN ═══");
  const dirs: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    if (!dirs[t.type]) dirs[t.type] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) dirs[t.type].wins++;
    else dirs[t.type].losses++;
    dirs[t.type].pnl += t.pnlUsd;
  }
  for (const [d, v] of Object.entries(dirs)) {
    const total = v.wins + v.losses;
    const wr = total > 0 ? ((v.wins / total) * 100).toFixed(0) : "0";
    console.log(`  ${d.padEnd(6)}: ${v.wins}W/${v.losses}L (${wr}%) PnL: $${v.pnl.toFixed(2)}`);
  }

  // Volatility breakdown
  console.log("\n═══ VOLATILITY BREAKDOWN ═══");
  const volBuckets: Record<string, { trades: number; wins: number; pnl: number }> = {};
  for (const t of allTrades) {
    const v = t.volPct < 0.4 ? "low<0.4" : t.volPct < 0.8 ? "mid0.4-0.8" : "high>0.8";
    if (!volBuckets[v]) volBuckets[v] = { trades: 0, wins: 0, pnl: 0 };
    volBuckets[v].trades++;
    if (t.pnlUsd > 0) volBuckets[v].wins++;
    volBuckets[v].pnl += t.pnlUsd;
  }
  for (const [v, data] of Object.entries(volBuckets)) {
    const wr = data.trades ? ((data.wins / data.trades) * 100).toFixed(0) : "0";
    console.log(`  ${v.padEnd(12)}: ${data.trades} trades, ${data.wins}W (${wr}%) PnL: $${data.pnl.toFixed(2)}`);
  }

  // Average R
  console.log("\n═══ AVERAGE R ═══");
  const avgMfe = closed.length
    ? (closed.reduce((s, t) => s + t.mfeR, 0) / closed.length).toFixed(2)
    : "N/A";
  const avgMae = closed.length
    ? (closed.reduce((s, t) => s + t.maeR, 0) / closed.length).toFixed(2)
    : "N/A";
  console.log(`  Avg MFE (favorable): ${avgMfe}R`);
  console.log(`  Avg MAE (adverse): ${avgMae}R`);
  const avgR = closed.length
    ? (closed.reduce((s, t) => s + (t.pnlUsd > 0 ? 2 : -1), 0) / closed.length).toFixed(2)
    : "N/A";
  console.log(`  Avg R (theoretical): ${avgR}R`);

  // Save full dump
  fs.writeFileSync("/tmp/vol-spike-v2-trades.json", JSON.stringify(allTrades, null, 2));
  console.log("\nFull trade dump saved to /tmp/vol-spike-v2-trades.json");
}

main().catch(console.error);
