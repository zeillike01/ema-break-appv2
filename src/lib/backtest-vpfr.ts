/**
 * VPFR Backtest — 60-day rolling VPFR on 15m data.
 *
 * Methodology:
 *   1. Fetch ~90 days of 15m klines (60d forward + 30d warmup for profile).
 *   2. Every PROFILE_BARS candles, rebuild the volume profile from the prior window.
 *   3. Walk the next PROFILE_BARS forward, generating signals against that profile.
 *   4. Simulate trades with SL/TP/ratchet.
 *   5. Repeat with a rolling window.
 */
import { buildVolumeProfile, generateSignals, type VPFRCandle } from "./vpfr";
import type { Kline } from "./types";

const MEXC = "https://contract.mexc.com";
const PROFILE_BARS = 200;   // ~50h on 15m — the "fixed range" for volume profile
const REBUILD_EVERY = 200;  // rebuild profile every N candles of forward data
const LEV = 20;
const SLIPPAGE_BPS = 3;     // entry slippage 0.03%
const FEE_BPS = 4;          // taker fee 0.04% each way = 0.08% round trip
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;

// ── Data fetch ──

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchMexc(sym: string, bars: number): Promise<Kline[]> {
  const out: Kline[] = [];
  const STEP = 900; // 15m in seconds
  let end = Math.floor(Date.now() / 1000);
  while (out.length < bars) {
    const start = end - 999 * STEP;
    let json: any = null;
    for (let a = 0; a < 5; a++) {
      try {
        const res = await fetch(
          `${MEXC}/api/v1/contract/kline/${sym}?interval=Min15&start=${start}&end=${end}`
        );
        json = await res.json();
        if (json.success) break;
      } catch { /* retry */ }
      await sleep(1500 * (a + 1));
    }
    if (!json?.success || !json.data?.time?.length) break;
    const d = json.data;
    for (let i = 0; i < d.time.length; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        open: d.open[i],
        high: d.high[i],
        low: d.low[i],
        close: d.close[i],
        volume: d.vol[i],
        closeTime: d.time[i] * 1000 + STEP * 1000,
        quoteVolume: 0,
        trades: 0,
        isClosed: true,
      });
    }
    end = start - 1;
    if (d.time.length < 900) break;
    await sleep(200);
  }
  out.sort((a, b) => a.openTime - b.openTime);
  const trimmed = out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
  return trimmed;
}

// ── Backtest engine ──

interface Trade {
  type: "LONG" | "SHORT";
  entry: number;
  stop: number;
  target: number;
  entryTime: number;
  exitTime: number | null;
  exitPrice: number | null;
  pnlPct: number | null;
  reason: string;
  signalType: string;
}

function backtestVPFR(klines: Kline[]): Trade[] {
  const trades: Trade[] = [];
  let open: Trade | null = null;

  for (let window = PROFILE_BARS; window < klines.length; window += REBUILD_EVERY) {
    // Build profile from [window - PROFILE_BARS, window)
    const profileSlice = klines.slice(window - PROFILE_BARS, window).map(toVPFR);
    const profile = buildVolumeProfile(profileSlice, 24, 0.7);

    // Forward candles: [window, window + REBUILD_EVERY)
    const forward = klines.slice(window, Math.min(window + REBUILD_EVERY, klines.length));
    const signals = generateSignals(forward.map(toVPFR), profile);

    for (const sig of signals) {
      // Find the candle matching signal time
      const candleIdx = forward.findIndex((k) => k.openTime === sig.time);
      if (candleIdx === -1) continue;
      const candle = forward[candleIdx];

      // Only act on closed candles — use next candle's open as entry
      if (candleIdx + 1 >= forward.length) continue;
      const entryCandle = forward[candleIdx + 1];

      const isLong = sig.type === "REVERSION_LONG" || sig.type === "BREAKOUT_LONG";
      const entry = isLong
        ? entryCandle.open * (1 + SLIPPAGE_BPS / 10_000)
        : entryCandle.open * (1 - SLIPPAGE_BPS / 10_000);

      // Calculate R (risk distance)
      const riskDist = Math.abs(entry - sig.stop);
      if (riskDist <= 0) continue;

      // SL/TP in price
      const sl = sig.stop;
      const tp = sig.target;

      // Walk forward to find SL or TP hit
      let exitPrice: number | null = null;
      let exitTime: number | null = null;
      let exitReason = "open";

      for (let j = candleIdx + 2; j < klines.length; j++) {
        const bar = klines[j];
        if (isLong) {
          if (bar.low <= sl) { exitPrice = sl; exitTime = bar.closeTime; exitReason = "Stop Loss"; break; }
          if (bar.high >= tp) { exitPrice = tp; exitTime = bar.closeTime; exitReason = "Take Profit"; break; }
        } else {
          if (bar.high >= sl) { exitPrice = sl; exitTime = bar.closeTime; exitReason = "Stop Loss"; break; }
          if (bar.low <= tp) { exitPrice = tp; exitTime = bar.closeTime; exitReason = "Take Profit"; break; }
        }
      }

      const pnlPct = exitPrice !== null
        ? (isLong
          ? ((exitPrice - entry) / entry) * 100 * LEV
          : ((entry - exitPrice) / entry) * 100 * LEV)
        : null;

      // Subtract fees
      const netPnl = pnlPct !== null ? pnlPct - (FEE_BPS * 2 / 100) * LEV : null;

      trades.push({
        type: isLong ? "LONG" : "SHORT",
        entry,
        stop: sl,
        target: tp,
        entryTime: entryCandle.openTime,
        exitTime,
        exitPrice,
        pnlPct: netPnl,
        reason: exitReason,
        signalType: sig.type,
      });
    }
  }

  return trades;
}

function toVPFR(k: Kline): VPFRCandle {
  return { time: k.openTime, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume };
}

// ── Run ──

const COINS = ["SOL", "NEAR", "INJ", "ARB", "WIF", "FARTCOIN"];
const BARS = 90 * 96; // ~90 days of 15m candles

async function main() {
  console.log("═".repeat(90));
  console.log("  VPFR BACKTEST · 60d rolling profile · 15m · 24-bin profile · 70% value area");
  console.log(`  Leverage: ${LEV}x · SLippage: ${SLIPPAGE_BPS}bps · Fees: ${FEE_BPS}bps each way · Risk: ${RISK_PCT * 100}%/trade`);
  console.log(`  Profile range: ${PROFILE_BARS} bars (~${Math.round(PROFILE_BARS * 15 / 60)}h) · Rebuild every ${REBUILD_EVERY} bars`);
  console.log("═".repeat(90));

  let totalTrades = 0;
  let totalWins = 0;
  let totalPnl = 0;
  const allTrades: Array<{ coin: string; trade: Trade }> = [];

  for (const coin of COINS) {
    process.stdout.write(`\n${coin}: fetching ${BARS} bars... `);
    const klines = await fetchMexc(`${coin}_USDT`, BARS);
    console.log(`${klines.length} bars loaded`);

    if (klines.length < PROFILE_BARS + 100) {
      console.log(`  SKIP — not enough data`);
      continue;
    }

    const trades = backtestVPFR(klines);
    const closed = trades.filter((t) => t.pnlPct !== null);
    const wins = closed.filter((t) => (t.pnlPct ?? 0) > 0);
    const pnl = closed.reduce((s, t) => s + (t.pnlPct ?? 0), 0);

    console.log(`  Signals: ${trades.length} · Closed: ${closed.length} · Wins: ${wins.length} · WR: ${closed.length ? ((wins.length / closed.length) * 100).toFixed(1) : "0"}% · PnL: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}%`);

    for (const t of trades) allTrades.push({ coin, trade: t });
    totalTrades += closed.length;
    totalWins += wins.length;
    totalPnl += pnl;
  }

  // ── Summary ──
  console.log("\n" + "═".repeat(90));
  console.log("  VPFR BACKTEST RESULTS");
  console.log("═".repeat(90));
  console.log(`  Total signals:    ${allTrades.length}`);
  console.log(`  Total closed:     ${totalTrades}`);
  console.log(`  Total wins:       ${totalWins}`);
  console.log(`  Overall WR:       ${totalTrades ? ((totalWins / totalTrades) * 100).toFixed(1) : "0"}%`);
  console.log(`  Total PnL:        ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(2)}%`);

  // Per-signal-type breakdown
  const byType = new Map<string, { wins: number; total: number; pnl: number }>();
  for (const { trade: t } of allTrades) {
    if (t.pnlPct === null) continue;
    const cur = byType.get(t.signalType) ?? { wins: 0, total: 0, pnl: 0 };
    cur.total++;
    if (t.pnlPct > 0) cur.wins++;
    cur.pnl += t.pnlPct;
    byType.set(t.signalType, cur);
  }
  console.log("\n  By signal type:");
  for (const [type, stats] of byType) {
    console.log(`    ${type.padEnd(22)} → ${stats.total} trades · WR ${(stats.total ? ((stats.wins / stats.total) * 100).toFixed(1) : "0")}% · PnL ${stats.pnl >= 0 ? "+" : ""}${stats.pnl.toFixed(2)}%`);
  }

  // Average R
  const avgR = totalTrades > 0 ? totalPnl / totalTrades : 0;
  console.log(`\n  Avg PnL/trade:    ${avgR >= 0 ? "+" : ""}${avgR.toFixed(3)}%`);

  console.log("\n" + "═".repeat(90));
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
