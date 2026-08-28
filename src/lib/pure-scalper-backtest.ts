/**
 * PURE SCALPER v2 BACKTEST — 30 days, 8 pairs, friction-inclusive.
 *
 * Strategy (from pureScalperStrategy.ts):
 *   15m trend: Price > EMA 50 (long) | < EMA 50 (short)
 *   5m entry:  Price pulls back to EMA 21 zone → rejection candle
 *   SL:        Below/above pullback extreme + 0.05% buffer
 *   TP:        1:1 RR
 *   Risk:      0.5% per trade | Leverage: 50x
 *   Cooldown:  1 hour
 *
 * Friction:
 *   Entry fee: 0.06% taker
 *   Exit fee:  0.06% taker
 *   Slippage:  8 bps each way (10 for small caps)
 *   Funding:   0.01% per 8h if held through funding
 *
 * Usage: bun run src/lib/pure-scalper-backtest.ts
 */
import * as fs from "fs";
import * as path from "path";

// ── Pairs & capital ──────────────────────────────────
const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "DOGE", "ARB"];
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.005;       // 0.5% per trade
const LEVERAGE = 50;
const TP_R = 1;               // 1:1 RR
const COOLDOWN_MS = 60 * 60 * 1000;  // 1 hour
const FUNDING_RATE = 0.0001;  // 0.01% per 8h

// Fees per pair (basis points total = entry + exit slippage + fees)
const FEE_BPS: Record<string, number> = {
  SOL: 18, ADA: 20, PEPE: 24, OP: 20,
  NEAR: 20, INJ: 22, DOGE: 24, ARB: 24,
};

interface Bar {
  time: number; openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

interface Trade {
  pair: string; side: "LONG" | "SHORT";
  entryPrice: number; slPrice: number; tpPrice: number;
  entryTime: number; exitTime?: number;
  exitPrice?: number; pnlUsd?: number; pnlPct?: number;
  result?: "WIN" | "LOSS" | "BE" | "FORCE";
  feesUsd?: number;
  fundingUsd?: number;
}

// ── Load cached data ─────────────────────────────────
function loadBars(pair: string, tf: "Min1" | "Min5" | "Min15"): Bar[] {
  const fp = path.join("/tmp", `cand-${pair}-${tf}.json`);
  if (!fs.existsSync(fp)) return [];
  const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
  if (!raw.time || !Array.isArray(raw.time)) return [];

  // 15m data is in seconds, 1m/5m in milliseconds
  const isSeconds = tf === "Min15" && raw.time[0] < 1e12;

  return raw.time.map((t: number, i: number) => {
    const ms = isSeconds ? t * 1000 : t;
    return {
      time: ms,
      openTime: ms,
      closeTime: ms + (tf === "Min1" ? 60000 : tf === "Min5" ? 300000 : 900000),
      open: raw.open[i], high: raw.high[i],
      low: raw.low[i], close: raw.close[i],
      volume: raw.vol[i],
    };
  });
}

// ── Indicators ───────────────────────────────────────
function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const mult = 2 / (period + 1);
  let r = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    r = (values[i] - r) * mult + r;
  }
  return r;
}

function emaSeries(closes: number[], period: number): number[] {
  const result: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    const slice = closes.slice(0, i + 1);
    result.push(ema(slice, period));
  }
  return result;
}

// ── Pure scalper signal detection (mirrors live logic) ──
function detectSignal(
  k5: Bar[], k15: Bar[], currentIndex5: number,
): { type: "LONG" | "SHORT"; entry: number; sl: number; tp: number; time: number } | null {
  if (currentIndex5 < 30) return null;

  // Build 15m EMA 50
  const c15 = k15.map(b => b.close);
  const ema50_15 = ema(c15, 50);
  if (isNaN(ema50_15)) return null;

  // Check latest 15m candle is closed
  const lastPrice15 = c15[c15.length - 1];
  const trendUp = lastPrice15 > ema50_15;
  const trendDown = lastPrice15 < ema50_15;
  if (!trendUp && !trendDown) return null;

  // Build 5m EMA 8 and 21
  const c5Slice = k5.slice(0, currentIndex5 + 1).map(b => b.close);
  const ema8_5 = ema(c5Slice, 8);
  const ema21_5 = ema(c5Slice, 21);
  if (isNaN(ema8_5) || isNaN(ema21_5)) return null;

  const last = k5[currentIndex5];
  const lookback = k5.slice(Math.max(0, currentIndex5 - 4), currentIndex5 + 1);

  // Check if any of last 5 bars touched EMA 21 zone
  const zoneHigh = Math.max(ema8_5, ema21_5) * 1.001;
  const zoneLow = Math.min(ema8_5, ema21_5) * 0.999;
  const touchedZone = lookback.some(b => b.low <= zoneHigh && b.high >= zoneLow);
  if (!touchedZone) return null;

  if (trendUp) {
    // LONG
    if (last.close <= last.open) return null;
    if (last.close < ema8_5 * 0.998) return null;

    const range = last.high - last.low;
    if (range <= 0) return null;
    const closePos = (last.close - last.low) / range;
    if (closePos < 0.5) return null;

    const recentLow = Math.min(...lookback.map(b => b.low));
    const stopBuffer = last.close * 0.0005;
    const sl = recentLow - stopBuffer;
    const stopDist = last.close - sl;
    const stopPct = stopDist / last.close;
    if (stopPct < 0.001 || stopPct > 0.012) return null;

    return {
      type: "LONG", entry: last.close, sl,
      tp: last.close + stopDist, time: last.closeTime,
    };
  } else {
    // SHORT
    if (last.close >= last.open) return null;
    if (last.close > ema8_5 * 1.002) return null;

    const range = last.high - last.low;
    if (range <= 0) return null;
    const closePos = (last.close - last.low) / range;
    if (closePos > 0.5) return null;

    const recentHigh = Math.max(...lookback.map(b => b.high));
    const stopBuffer = last.close * 0.0005;
    const sl = recentHigh + stopBuffer;
    const stopDist = sl - last.close;
    const stopPct = stopDist / last.close;
    if (stopPct < 0.001 || stopPct > 0.012) return null;

    return {
      type: "SHORT", entry: last.close, sl,
      tp: last.close - stopDist, time: last.closeTime,
    };
  }
}

// ── Backtest engine (bar-by-bar on 1m) ───────────────
function backtestPair(pair: string, balance: number) {
  const k1 = loadBars(pair, "Min1");
  const k5 = loadBars(pair, "Min5");
  const k15 = loadBars(pair, "Min15");
  if (!k1.length || !k5.length || !k15.length) return { trades: [], balance };

  // Filter 15m to only overlapping period with 1m data
  const startMs = k1[0].time;
  const k15Filtered = k15.filter(b => b.time >= startMs - 900000);

  const trades: Trade[] = [];
  let current: Trade | null = null;
  let lastCloseTime = 0;
  const feeBps = FEE_BPS[pair] || 20;

  // Index which 5m bar each 1m bar falls in
  let fiveMinIdx = 0;
  let lastSignalBarTime = 0; // dedup: don't signal same 5m bar twice

  for (let i = 0; i < k1.length; i++) {
    const bar = k1[i];

    // Advance 5m index
    while (fiveMinIdx < k5.length - 1 && k5[fiveMinIdx + 1].openTime <= bar.time) {
      fiveMinIdx++;
    }

    // Get current 15m window (last 55 bars)
    const k15Window = k15Filtered.filter(b => b.closeTime <= bar.time).slice(-55);

    // ── Resolve open trade ──
    if (current) {
      let closed = false;

      if (current.side === "LONG") {
        if (bar.low <= current.slPrice!) {
          current.exitPrice = current.slPrice!;
          current.result = "LOSS";
          closed = true;
        } else if (bar.high >= current.tpPrice!) {
          current.exitPrice = current.tpPrice!;
          current.result = "WIN";
          closed = true;
        }
      } else {
        if (bar.high >= current.slPrice!) {
          current.exitPrice = current.slPrice!;
          current.result = "LOSS";
          closed = true;
        } else if (bar.low <= current.tpPrice!) {
          current.exitPrice = current.tpPrice!;
          current.result = "WIN";
          closed = true;
        }
      }

      if (closed) {
        current.exitTime = bar.time;
        const stopDist = current.side === "LONG"
          ? current.entryPrice - current.slPrice!
          : current.slPrice! - current.entryPrice;
        const riskUsd = balance * RISK_PCT;

        if (current.result === "WIN") {
          current.pnlUsd = riskUsd * TP_R;
        } else {
          current.pnlUsd = -riskUsd;
        }

        // Fees — notional = risk / stopPct (leverage is margin, not a fee multiplier)
        const stopPct = stopDist / current.entryPrice;
        const entryNotional = riskUsd / stopPct;
        const feeUsd = entryNotional * (feeBps / 10000);
        current.feesUsd = feeUsd;

        // Funding (estimate 1 per 8h held)
        const holdMinutes = (current.exitTime - current.entryTime) / 60000;
        const fundingCount = Math.floor(holdMinutes / 480);
        current.fundingUsd = entryNotional * FUNDING_RATE * fundingCount;

        current.pnlUsd! -= feeUsd + (current.fundingUsd || 0);
        current.pnlPct = current.pnlUsd / balance * 100;
        balance += current.pnlUsd;
        lastCloseTime = current.exitTime;
        trades.push(current);
        current = null;
      }
    }

    // ── Check for new signal ──
    if (!current && bar.time - lastCloseTime >= COOLDOWN_MS) {
      // Only check on 5m bar closes — dedup by 5m bar time
      const prev5 = fiveMinIdx > 0 ? k5[fiveMinIdx - 1] : null;
      if (prev5 && prev5.closeTime === bar.time) {
        if (prev5.time !== lastSignalBarTime) {
          const sig = detectSignal(k5, k15Window, fiveMinIdx - 1);
          if (sig) {
            lastSignalBarTime = prev5.time;
            const stopDist = sig.type === "LONG"
              ? sig.entry - sig.sl
              : sig.sl - sig.entry;
            const riskUsd = balance * RISK_PCT;

            // Apply entry slippage
            const slipEntry = sig.type === "LONG"
              ? sig.entry * (1 + feeBps / 20000)
              : sig.entry * (1 - feeBps / 20000);

            current = {
              pair, side: sig.type,
              entryPrice: slipEntry,
              slPrice: sig.sl,
              tpPrice: sig.type === "LONG"
                ? slipEntry + stopDist
                : slipEntry - stopDist,
              entryTime: bar.time,
            };
          }
        }
      }
    }
  }

  // Force close at end
  if (current) {
    const lastBar = k1[k1.length - 1];
    current.exitPrice = lastBar.close;
    current.exitTime = lastBar.time;
    current.result = "FORCE";
    const stopDist = current.side === "LONG"
      ? current.entryPrice - current.slPrice!
      : current.slPrice! - current.entryPrice;
    const riskUsd = balance * RISK_PCT;
    const fav = current.side === "LONG"
      ? (current.exitPrice - current.entryPrice) / stopDist
      : (current.entryPrice - current.exitPrice) / stopDist;
    current.pnlUsd = riskUsd * fav;
    const stopPctForce = stopDist / current.entryPrice;
    const entryNotional = riskUsd / stopPctForce;
    const feeUsd = entryNotional * (feeBps / 10000);
    current.feesUsd = feeUsd;
    current.pnlUsd -= feeUsd;
    current.pnlPct = current.pnlUsd / balance * 100;
    balance += current.pnlUsd;
    trades.push(current);
  }

  return { trades, balance };
}

// ── Metrics ──────────────────────────────────────────
function calcMetrics(trades: Trade[], startBal: number, endBal: number) {
  const wins = trades.filter(t => t.result === "WIN");
  const losses = trades.filter(t => t.result === "LOSS");
  const wr = trades.length ? (wins.length / trades.length * 100).toFixed(1) : "0";

  const grossProfit = wins.reduce((s, t) => s + (t.pnlUsd || 0), 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + (t.pnlUsd || 0), 0));
  const pf = grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : "∞";

  const totalFees = trades.reduce((s, t) => s + (t.feesUsd || 0), 0);
  const totalFunding = trades.reduce((s, t) => s + (t.fundingUsd || 0), 0);

  // R-multiples
  const rMults = trades.map(t => {
    const stopDist = t.side === "LONG"
      ? t.entryPrice - t.slPrice!
      : t.slPrice! - t.entryPrice;
    return ((t.exitPrice! - t.entryPrice) / (t.side === "LONG" ? 1 : -1)) / stopDist;
  });
  const avgR = rMults.length ? (rMults.reduce((a, b) => a + b, 0) / rMults.length).toFixed(2) : "0";

  // Max drawdown
  let peak = startBal, maxDD = 0;
  let bal = startBal;
  for (const t of trades) {
    bal += t.pnlUsd || 0;
    if (bal > peak) peak = bal;
    const dd = (peak - bal) / peak * 100;
    if (dd > maxDD) maxDD = dd;
  }

  // Win/Loss streaks
  let maxWinStreak = 0, maxLossStreak = 0, ws = 0, ls = 0;
  for (const t of trades) {
    if (t.result === "WIN") { ws++; ls = 0; }
    else if (t.result === "LOSS") { ls++; ws = 0; }
    else { ws = 0; ls = 0; }
    maxWinStreak = Math.max(maxWinStreak, ws);
    maxLossStreak = Math.max(maxLossStreak, ls);
  }

  // Sharpe (daily returns)
  const dailyPnl: Record<string, number> = {};
  for (const t of trades) {
    const day = new Date(t.entryTime).toISOString().slice(0, 10);
    dailyPnl[day] = (dailyPnl[day] || 0) + (t.pnlUsd || 0);
  }
  const dailyReturns = Object.values(dailyPnl);
  const avgDaily = dailyReturns.length ? dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length : 0;
  const stdDaily = dailyReturns.length > 1
    ? Math.sqrt(dailyReturns.reduce((s, r) => s + (r - avgDaily) ** 2, 0) / (dailyReturns.length - 1))
    : 0;
  const sharpe = stdDaily > 0 ? (avgDaily / stdDaily).toFixed(2) : "N/A";

  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    wr: wr + "%",
    pf,
    avgR,
    grossProfit: grossProfit.toFixed(2),
    grossLoss: grossLoss.toFixed(2),
    totalFees: totalFees.toFixed(2),
    totalFunding: totalFunding.toFixed(2),
    netPnl: (endBal - startBal).toFixed(2),
    endBal: endBal.toFixed(2),
    maxDD: maxDD.toFixed(1) + "%",
    maxWinStreak,
    maxLossStreak,
    sharpe,
  };
}

// ── Run ──────────────────────────────────────────────
console.log("╔══════════════════════════════════════════════════╗");
console.log("║   PURE SCALPER v2 — 30-DAY BACKTEST             ║");
console.log("║   15m EMA50 trend + 5m EMA21 pullback           ║");
console.log("║   1:1 RR | 0.5% risk | 50x leverage             ║");
console.log("╚══════════════════════════════════════════════════╝\n");

let totalTrades = 0;
let totalPnl = 0;
let totalFees = 0;
const allTrades: Trade[] = [];

for (const pair of PAIRS) {
  const { trades, balance } = backtestPair(pair, STARTING_CAPITAL);
  allTrades.push(...trades);
  totalTrades += trades.length;
  totalPnl += balance - STARTING_CAPITAL;

  const fees = trades.reduce((s, t) => s + (t.feesUsd || 0), 0);
  totalFees += fees;

  const wins = trades.filter(t => t.result === "WIN").length;
  const losses = trades.filter(t => t.result === "LOSS").length;
  const forced = trades.filter(t => t.result === "FORCE").length;

  console.log(`${pair.padEnd(6)} ${trades.length} trades  ${wins}W/${losses}L/${forced}F  PnL: $${(balance - STARTING_CAPITAL).toFixed(2)}  Fees: $${fees.toFixed(2)}  End: $${balance.toFixed(2)}`);
}

console.log("\n" + "─".repeat(60));
console.log(`TOTAL: ${totalTrades} trades  PnL: $${totalPnl.toFixed(2)}  Fees: $${totalFees.toFixed(2)}`);

// Aggregate metrics
const m = calcMetrics(allTrades, STARTING_CAPITAL, STARTING_CAPITAL + totalPnl);
console.log("\n═══ AGGREGATE METRICS ═══");
console.log(JSON.stringify(m, null, 2));

// Per-pair breakdown
console.log("\n═══ PER-PAIR DETAIL ═══");
for (const pair of PAIRS) {
  const pt = allTrades.filter(t => t.pair === pair);
  if (pt.length === 0) { console.log(`${pair}: No trades`); continue; }
  const pm = calcMetrics(pt, STARTING_CAPITAL, STARTING_CAPITAL + pt.reduce((s, t) => s + (t.pnlUsd || 0), 0));
  console.log(`${pair}: ${pm.trades}t  ${pm.wr} WR  PF=${pm.pf}  AvgR=${pm.avgR}  PnL=$${pm.netPnl}  DD=${pm.maxDD}`);
}

// Sample trades
console.log("\n═══ SAMPLE TRADES (first 10) ═══");
for (const t of allTrades.slice(0, 10)) {
  const dt = new Date(t.entryTime).toISOString().slice(0, 16);
  console.log(`${t.pair} ${t.side} @ ${t.entryPrice.toPrecision(6)} → ${t.exitPrice?.toPrecision(6)} [${t.result}] PnL=$${(t.pnlUsd || 0).toFixed(2)} (${dt})`);
}
