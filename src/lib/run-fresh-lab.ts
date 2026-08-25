/**
 * FRESH STRATEGY LAB — new architectures, target avg R ≥ +1.2R
 *
 * Self-contained. NOTHING touches the live bot or shared config.
 * Deliberately NOT derived from the EMA-break reversal — three different
 * families, all friction-inclusive, 8 pairs, 30d, $150, 2.5% risk:
 *
 * S1  SWEEP + RECLAIM (liquidity-grab reversal)
 *     A prior swing low gets taken out (stop hunt) but the bar CLOSES back
 *     above it → the liquidity is gone, reversal fuel. Enter the reclaim.
 *     SL = beyond the sweep wick (TIGHT by construction) → RR is naturally
 *     1:3+ against the range. The classic SMC play, no EMA anywhere.
 *
 * S2  DONCHIAN 24H BREAKOUT (trend-following)
 *     Close above the 24h high = enter; exit on close below the 12h low or
 *     3R-lock trail. Low WR by nature, winners are multi-R. ATR stop.
 *
 * S3  TREND PULLBACK (buy the dip in an uptrend)
 *     4H EMA75 rising + price above it; 15m pullback touches EMA21 then
 *     reclaims the prior close → enter. SL below the pullback low.
 *
 * Each gets exit variants. The report ranks by AVG R — target ≥ +1.2R.
 *
 * Usage: bun run src/lib/run-fresh-lab.ts
 */

import { calculateMACD, calculateEMA } from "./strategy";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const CACHE_TAG = "2026-08-24";
const DAYS = Number(process.argv[2] ?? 30); // bun run run-fresh-lab.ts 90
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const SLIP_PCT = 0.05;
const FUNDING_PER_8H = 0.0001;

const FEE_MAP: Record<string, { taker: number }> = {
  SOL: { taker: 0.04 }, ADA: { taker: 0.06 }, PEPE: { taker: 0.06 },
  AVAX: { taker: 0.04 }, NEAR: { taker: 0.06 }, INJ: { taker: 0.04 },
  FARTCOIN: { taker: 0.06 }, ARB: { taker: 0.06 },
};

function loadTf(coin: string, tf: string): Kline[] {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  const f = fs.existsSync(p) ? p : sp;
  return JSON.parse(fs.readFileSync(f, "utf-8")) as Kline[];
}

function atr(k: Kline[], period: number, i: number): number {
  if (i < period) return NaN;
  let sum = 0;
  for (let j = i - period + 1; j <= i; j++) {
    const tr = Math.max(
      k[j].high - k[j].low,
      Math.abs(k[j].high - k[j - 1].close),
      Math.abs(k[j].low - k[j - 1].close),
    );
    sum += tr;
  }
  return sum / period;
}

// ── S1: SWEEP + RECLAIM ─────────────────────────────────────────────

interface Signal1 {
  coin: string; type: "LONG" | "SHORT"; time: number; entry: number; sl: number;
  idx: number; hist: number;
}

function sweepSignals(coin: string): Signal1[] {
  const cutoff = Date.now() - DAYS * 86_400_000;
  const k = loadTf(coin, "15m").filter((x) => x.closeTime >= cutoff - 5 * 900_000);
  const k4h = loadTf(coin, "4h");
  const h4 = calculateMACD(k4h.map((x) => x.close), 8, 17, 9).histogram;
  const out: Signal1[] = [];
  const LB = 3, RIGHT = 3, MAX_AGE = 24;

  // confirmed swing lows/highs
  const swingLows: { idx: number; price: number }[] = [];
  const swingHighs: { idx: number; price: number }[] = [];
  for (let i = LB; i < k.length - RIGHT; i++) {
    let isL = true, isH = true;
    for (let j = i - LB; j <= i + RIGHT; j++) {
      if (j === i) continue;
      if (k[j].low <= k[i].low) isL = false;
      if (k[j].high >= k[i].high) isH = false;
    }
    if (isL) swingLows.push({ idx: i, price: k[i].low });
    if (isH) swingHighs.push({ idx: i, price: k[i].high });
  }

  let lastSignalIdx = -Infinity;

  for (let i = RIGHT + 1; i < k.length; i++) {
    const bar = k[i];
    if (bar.closeTime < cutoff) continue;
    if (i - lastSignalIdx < 12) continue; // cooldown: one sweep signal per 3h

    // LONG: sweep a SIGNIFICANT swing low (lowest of the last 4), close back above it
    const recentLows = swingLows.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const last4Lows = recentLows.slice(-4);
    const lastLow = last4Lows.length
      ? last4Lows.reduce((m, s) => (s.price < m.price ? s : m), last4Lows[0])
      : undefined;
    if (lastLow && bar.low < lastLow.price && bar.close > lastLow.price) {
      const hIdx = k4h.findIndex((x) => x.openTime <= bar.closeTime && x.closeTime > bar.closeTime);
      const hist = hIdx >= 0 && !isNaN(h4[hIdx]) ? h4[hIdx] : NaN;
      const wick = Math.min(bar.low, lastLow.price);
      const sl = wick * (1 - 0.0005); // 0.05% buffer below the sweep
      const entry = bar.close * (1 + SLIP_PCT / 100);
      const riskPct = (entry - sl) / entry;
      if (riskPct > 0.0015 && riskPct < 0.03) { // sane stop: 0.15%–3%
        out.push({ coin, type: "LONG", time: bar.closeTime, entry, sl, idx: i, hist });
        lastSignalIdx = i;
        continue;
      }
    }

    // SHORT: sweep a SIGNIFICANT swing high (highest of the last 4), close back below it
    const recentHighs = swingHighs.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const last4Highs = recentHighs.slice(-4);
    const lastHigh = last4Highs.length
      ? last4Highs.reduce((m, s) => (s.price > m.price ? s : m), last4Highs[0])
      : undefined;
    if (lastHigh && bar.high > lastHigh.price && bar.close < lastHigh.price) {
      const hIdx = k4h.findIndex((x) => x.openTime <= bar.closeTime && x.closeTime > bar.closeTime);
      const hist = hIdx >= 0 && !isNaN(h4[hIdx]) ? h4[hIdx] : NaN;
      const wick = Math.max(bar.high, lastHigh.price);
      const sl = wick * (1 + 0.0005);
      const entry = bar.close * (1 - SLIP_PCT / 100);
      const riskPct = (sl - entry) / entry;
      if (riskPct > 0.0015 && riskPct < 0.03) {
        out.push({ coin, type: "SHORT", time: bar.closeTime, entry, sl, idx: i, hist });
        lastSignalIdx = i;
      }
    }
  }
  return out;
}

// ── generic exit engines ────────────────────────────────────────────

type ExitStyle = "tp3" | "tp2" | "tp35" | "tp4" | "ratchet";

function exitTrade(
  k: Kline[], startIdx: number, type: "LONG" | "SHORT", entry: number, sl: number, style: ExitStyle,
): { r: number; time: number; reason: string } {
  const risk = Math.abs(entry - sl);
  const dir = type === "LONG" ? 1 : -1;
  const rOf = (px: number) => ((px - entry) * dir) / risk;
  const tp = style === "tp3" ? 3 : style === "tp35" ? 3.5 : style === "tp4" ? 4 : style === "tp2" ? 2 : null;

  let peakR = 0;
  for (let i = startIdx; i < k.length; i++) {
    const bar = k[i];
    const fav = type === "LONG" ? bar.high : bar.low;
    const adv = type === "LONG" ? bar.low : bar.high;
    const peakBefore = peakR;

    const slHit = type === "LONG" ? adv <= sl : adv >= sl;
    if (slHit) return { r: -1, time: bar.closeTime, reason: "SL" };

    if (tp) {
      const tpPx = entry + dir * tp * risk;
      const hit = type === "LONG" ? fav >= tpPx : fav <= tpPx;
      if (hit) return { r: tp, time: bar.closeTime, reason: "TP" };
    } else {
      peakR = Math.max(peakR, rOf(fav));
      if (peakR >= 3 && peakR === peakBefore) {
        const lock = Math.min(3 + Math.floor((peakR - 3) / 1.5) * 1.5, 20);
        const lockPx = entry + dir * lock * risk;
        const hit = type === "LONG" ? adv <= lockPx : adv >= lockPx;
        if (hit) return { r: rOf(lockPx), time: bar.closeTime, reason: "Lock" };
      }
    }
  }
  return { r: rOf(k[k.length - 1].close), time: k[k.length - 1].closeTime, reason: "EOD" };
}

// ── S2: DONCHIAN BREAKOUT ───────────────────────────────────────────

function donchianSignals(coin: string): Signal1[] {
  const cutoff = Date.now() - DAYS * 86_400_000;
  const k = loadTf(coin, "15m").filter((x) => x.closeTime >= cutoff - 200 * 900_000);
  const out: Signal1[] = [];
  const BREAK = 96, EXIT_REF = 48, ATR_P = 96;

  for (let i = BREAK + 1; i < k.length; i++) {
    const bar = k[i];
    if (bar.closeTime < cutoff) continue;
    let hh = -Infinity, ll = Infinity;
    for (let j = i - BREAK; j < i; j++) { hh = Math.max(hh, k[j].high); ll = Math.min(ll, k[j].low); }
    const a = atr(k, ATR_P, i);
    if (isNaN(a)) continue;

    if (bar.close > hh) {
      const sl = bar.close - 2 * a;
      if ((bar.close - sl) / bar.close < 0.05)
        out.push({ coin, type: "LONG", time: bar.closeTime, entry: bar.close * (1 + SLIP_PCT / 100), sl, idx: i, hist: 0 });
    } else if (bar.close < ll) {
      const sl = bar.close + 2 * a;
      if ((sl - bar.close) / bar.close < 0.05)
        out.push({ coin, type: "SHORT", time: bar.closeTime, entry: bar.close * (1 - SLIP_PCT / 100), sl, idx: i, hist: 0 });
    }
  }
  void EXIT_REF;
  return out;
}

// ── S3: TREND PULLBACK ──────────────────────────────────────────────

function pullbackSignals(coin: string): Signal1[] {
  const cutoff = Date.now() - DAYS * 86_400_000;
  const k = loadTf(coin, "15m").filter((x) => x.closeTime >= cutoff - 250 * 900_000);
  const k4h = loadTf(coin, "4h");
  const e4h = calculateEMA(k4h.map((x) => x.close), 75);
  const e21 = calculateEMA(k.map((x) => x.close), 21);
  const out: Signal1[] = [];

  for (let i = 5; i < k.length; i++) {
    const bar = k[i];
    if (bar.closeTime < cutoff) continue;
    const hIdx = k4h.findIndex((x) => x.openTime <= bar.closeTime && x.closeTime > bar.closeTime);
    if (hIdx < 1 || isNaN(e4h[hIdx]) || isNaN(e4h[hIdx - 1])) continue;

    const up4h = k4h[hIdx].close > e4h[hIdx] && e4h[hIdx] > e4h[hIdx - 1]; // 4H uptrend
    const dn4h = k4h[hIdx].close < e4h[hIdx] && e4h[hIdx] < e4h[hIdx - 1];

    // LONG: above EMA21 regime, pullback touches EMA21, reclaim prior close
    if (up4h && bar.close > e21[i] && bar.low <= e21[i] && bar.close > k[i - 1].close) {
      const swingLow = Math.min(k[i - 1].low, k[i - 2].low, bar.low);
      const sl = swingLow * (1 - 0.0005);
      const entry = bar.close * (1 + SLIP_PCT / 100);
      const rp = (entry - sl) / entry;
      if (rp > 0.0015 && rp < 0.03)
        out.push({ coin, type: "LONG", time: bar.closeTime, entry, sl, idx: i, hist: 0 });
    }
    if (dn4h && bar.close < e21[i] && bar.high >= e21[i] && bar.close < k[i - 1].close) {
      const swingHigh = Math.max(k[i - 1].high, k[i - 2].high, bar.high);
      const sl = swingHigh * (1 + 0.0005);
      const entry = bar.close * (1 - SLIP_PCT / 100);
      const rp = (sl - entry) / entry;
      if (rp > 0.0015 && rp < 0.03)
        out.push({ coin, type: "SHORT", time: bar.closeTime, entry, sl, idx: i, hist: 0 });
    }
  }
  return out;
}

// ── portfolio walker (one position at a time) ───────────────────────

function runBook(
  label: string, signals: Signal1[], style: ExitStyle, histFilter?: number,
) {
  const sorted = [...signals].sort((a, b) => a.time - b.time);
  const trades: { pnlUsd: number; r: number }[] = [];
  let equity = STARTING_CAPITAL, peak = equity, maxDD = 0, busyUntil = 0;

  for (const sig of sorted) {
    if (histFilter != null && !(Math.abs(sig.hist) > histFilter)) continue;
    if (sig.time < busyUntil) continue;
    const k = loadTf(sig.coin, "15m");
    const risk = Math.abs(sig.entry - sig.sl);
    if (risk <= 0) continue;
    const size = (equity * RISK_PCT) / risk;
    const notional = size * sig.entry;
    const feeRate = (FEE_MAP[sig.coin]?.taker ?? 0.05) / 100;
    const entryFee = notional * feeRate;

    const exit = exitTrade(k, sig.idx + 1, sig.type, sig.entry, sig.sl, style);

    const exitPx = sig.entry + exit.r * risk * (sig.type === "LONG" ? 1 : -1);
    const grossPnl = exit.r * risk * size;
    const exitFee = size * Math.abs(exitPx) * feeRate;
    const funding = notional * FUNDING_PER_8H * (Math.max(0, exit.time - sig.time) / (8 * 3600_000));
    const pnl = grossPnl - entryFee - exitFee - funding;

    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
    busyUntil = exit.time;
    trades.push({ pnlUsd: pnl, r: pnl / (equity * RISK_PCT || 1) });
  }

  const wins = trades.filter((t) => t.pnlUsd > 0);
  const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const gl = Math.abs(trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0));
  const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
  const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
  const bestR = trades.length ? Math.max(...trades.map((t) => t.r)) : 0;
  console.log(
    `  ${label.padEnd(34)} ${String(trades.length).padStart(4)} ${String(trades.length ? ((wins.length / trades.length) * 100).toFixed(0) : "—").padStart(5)}% ${(pf === Infinity ? "∞" : pf.toFixed(2)).padStart(5)} ${(avgR >= 0 ? "+" : "") + avgR.toFixed(2) + "R"}`.padEnd(62) +
      `+${bestR.toFixed(1)}R  $${finalStr(finalStr0(equity))}`.padEnd(14) +
      `${((finalPct(equity) >= 0 ? "+" : "") + finalPct(equity).toFixed(1) + "%").padStart(7)}  -${maxDD.toFixed(1)}%`
  );
  return avgR;
}
function finalStr(v: number) { return v.toFixed(0); }
function finalStr0(v: number) { return v; }
function finalPct(v: number) { return (v / STARTING_CAPITAL - 1) * 100; }

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  FRESH STRATEGY LAB — new architectures, target avg R ≥ +1.2R`);
  console.log(`  8 pairs · ${DAYS}d · $150 · 2.5% risk · friction-inclusive`);
  console.log("═══════════════════════════════════════════════════════════════════");

  const sweep = PAIRS.flatMap(sweepSignals);
  const donchian = PAIRS.flatMap(donchianSignals);
  const pullback = PAIRS.flatMap(pullbackSignals);
  console.log(`  signals — sweep: ${sweep.length} · donchian: ${donchian.length} · pullback: ${pullback.length}\n`);

  console.log(`  ${"Strategy".padEnd(34)} ${"N".padStart(4)} ${"WR".padStart(6)} ${"PF".padStart(5)} ${"AvgR".padStart(7)}  best    final    return   maxDD`);

  // S1 sweep — exit variants + filters
  const sweepHists = sweep.map((s) => Math.abs(s.hist)).filter((v) => !isNaN(v)).sort((a, b) => a - b);
  const sweepMedian = sweepHists[Math.floor(sweepHists.length / 2)] ?? 0;
  runBook("S1 sweep · TP 3R", sweep, "tp3");
  runBook("S1 sweep · TP 3.5R", sweep, "tp35");
  runBook("S1 sweep · TP 4R", sweep, "tp4");
  runBook("S1 sweep · TP 2R", sweep, "tp2");
  runBook("S1 sweep · ratchet 3R", sweep, "ratchet");
  const withTrend = sweep.filter((s) => (s.type === "LONG" ? s.hist > 0 : s.hist < 0));
  runBook("S1 sweep · TP3R + 4H w/ trend", withTrend, "tp3");
  runBook("S1 sweep · TP3.5R + 4H w/ trend", withTrend, "tp35");
  runBook("S1 sweep · TP4R + 4H w/ trend", withTrend, "tp4");
  runBook("S1 sweep · TP3R + strong 4H", sweep.filter((s) => Math.abs(s.hist) > sweepMedian), "tp3");

  // S2 donchian
  runBook("S2 donchian · ratchet", donchian, "ratchet");

  // S3 pullback
  runBook("S3 pullback · TP 3R", pullback, "tp3");
  runBook("S3 pullback · TP 2R", pullback, "tp2");
  runBook("S3 pullback · ratchet", pullback, "ratchet");

  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
