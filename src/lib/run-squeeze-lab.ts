/**
 * SQUEEZE BREAKOUT LAB — 4th-strategy candidate, isolated.
 *
 * Mechanism (unique vs the 3 live books):
 *   Main book  = trend continuation (EMA break + structure shift)
 *   Shadow     = liquidity sweep reversal (pivots)
 *   Vol spike  = volume conviction continuation
 *   SQUEEZE    = volatility-cycle breakout — BB width at an N-bar low means
 *                energy is coiling; enter on the CLOSE outside the band.
 *                No pivots, no volume, no EMA trend — pure volatility cycle.
 *
 * Entry:  BB(20, 2) width is the lowest of the last 50 bars (squeeze), AND
 *         the bar CLOSES above the upper band → LONG / below lower → SHORT.
 * SL:     mid-band (20 SMA) — tight, structural.
 * Exits:  fixed TP 1.5R / 2R / 3R, plus the main book's ratchet.
 * Friction: identical to live books (taker entry, maker TP, taker SL,
 *         3bps entry slip, 5bps exit slip, 1bp/8h funding).
 * Walker: HONEST — one position book-wide, adverse-before-favorable,
 *         signals on closed bars only, next-bar entry.
 *
 * Usage: bun run src/lib/run-squeeze-lab.ts [days]
 */

import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number;
  close: number; volume: number; closeTime: number;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const SCAN_LEVERAGE = 50;
const RISK_PCT = 0.025;
const MAX_MARGIN_FRACTION = 0.85;
const MAKER_FEE = 0.02;
const TAKER_FEE = 0.06;
const SLIP = 3 / 10_000;
const EXIT_SLIP = 5 / 10_000;
const FUNDING_PER_8H = 0.0001;
const START = 150;

// Squeeze params
const BB_PERIOD = 20;
const BB_MULT = 2;
const SQUEEZE_LOOKBACK = 50;   // width must be lowest of last 50 bars
const COOLDOWN_BARS = 12;      // 3h per pair

const DAYS = parseInt(process.argv[2] || "30");

function loadCache(coin: string, tf = "15m"): Kline[] {
  const prefix = `revsweep-${coin}-${tf}-`;
  const candidates = fs.readdirSync("/tmp").filter((f) => f.startsWith(prefix) && f.endsWith(".json"));
  if (candidates.length === 0) return [];
  candidates.sort();
  const raw = JSON.parse(fs.readFileSync(path.join("/tmp", candidates[candidates.length - 1]), "utf8")) as any[];
  return raw.map((r) => ({
    openTime: r.openTime ?? r.time,
    open: r.open, high: r.high, low: r.low, close: r.close,
    volume: r.volume ?? r.vol ?? 0,
    closeTime: r.closeTime ?? (r.openTime ?? r.time) + 900_000,
  }));
}

// ── Signal detection: squeeze + band close-break ──
type Sig = { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; barIdx: number };

// MODE "breakout": close above upper band → LONG (expansion follows).
// MODE "fade":    close above upper band → SHORT (breakout fails in chop),
//                 SL beyond the bar's extreme, TP at mid-band.
const MODE = (process.argv[3] || "breakout") as "breakout" | "fade";
const TREND_FILTER = process.argv[4] === "trend"; // 4H EMA50 slope must align

function detectSqueezeSignals(k: Kline[]): Sig[] {
  const out: Sig[] = [];
  let lastSigIdx = -Infinity;

  for (let i = BB_PERIOD + 1; i < k.length; i++) {
    if (i - lastSigIdx < COOLDOWN_BARS) continue;

    // BB over the window ending at i-1 (signal bar must break a band that
    // existed BEFORE it closed — no look-ahead)
    const win = k.slice(i - BB_PERIOD, i);
    let sum = 0;
    for (const b of win) sum += b.close;
    const mid = sum / BB_PERIOD;
    let varSum = 0;
    for (const b of win) varSum += (b.close - mid) ** 2;
    const sd = Math.sqrt(varSum / BB_PERIOD);
    const upper = mid + BB_MULT * sd;
    const lower = mid - BB_MULT * sd;
    const width = (upper - lower) / mid;
    if (!(width > 0)) continue;

    // Squeeze: current width (as of i-1) is the lowest of the prior 50
    let isSqueeze = true;
    for (let j = 1; j <= SQUEEZE_LOOKBACK && j <= win.length; j++) {
      const w2win = k.slice(i - BB_PERIOD - j, i - j);
      if (w2win.length < BB_PERIOD) continue;
      let s2 = 0;
      for (const b of w2win) s2 += b.close;
      const m2 = s2 / BB_PERIOD;
      let v2 = 0;
      for (const b of w2win) v2 += (b.close - m2) ** 2;
      const sd2 = Math.sqrt(v2 / BB_PERIOD);
      const w2 = (2 * BB_MULT * sd2) / m2;
      if (w2 < width) { isSqueeze = false; break; }
    }
    if (!isSqueeze) continue;

    const bar = k[i];

    if (MODE === "fade") {
      // Fade the break: SL beyond the bar extreme, TP at mid-band
      const riskUp = bar.high - mid;   // for SHORT: entry ~close, SL above high
      const riskDn = mid - bar.low;    // for LONG
      if (bar.close > upper && riskUp / bar.close > 0.001 && riskUp / bar.close < 0.03) {
        out.push({ type: "SHORT", entryPrice: bar.close, slPrice: bar.high * 1.0005, barIdx: i });
        lastSigIdx = i;
      } else if (bar.close < lower && riskDn / bar.close > 0.001 && riskDn / bar.close < 0.03) {
        out.push({ type: "LONG", entryPrice: bar.close, slPrice: bar.low * 0.9995, barIdx: i });
        lastSigIdx = i;
      }
      continue;
    }

    const stopDist = Math.abs(bar.close - mid);
    const rp = stopDist / bar.close;
    if (rp < 0.001 || rp > 0.03) continue;

    if (bar.close > upper) {
      out.push({ type: "LONG", entryPrice: bar.close, slPrice: mid, barIdx: i });
      lastSigIdx = i;
    } else if (bar.close < lower) {
      out.push({ type: "SHORT", entryPrice: bar.close, slPrice: mid, barIdx: i });
      lastSigIdx = i;
    }
  }
  return out;
}

// ── Honest exit engine: fixed TP, adverse-first, timeout ──
function exitFixedTP(
  type: "LONG" | "SHORT",
  entryPrice: number,
  slPrice: number,
  tpRMult: number,
  bars: Kline[],
  timeoutBars: number,
): { exitPrice: number; exitTime: number; r: number; reason: string; makerExit: boolean } {
  const riskDist = Math.abs(entryPrice - slPrice);
  const tp = type === "LONG" ? entryPrice + tpRMult * riskDist : entryPrice - tpRMult * riskDist;
  let n = 0;
  for (const bar of bars) {
    if (n++ >= timeoutBars) break;
    if (type === "LONG") {
      if (bar.low <= slPrice) return { exitPrice: slPrice * (1 - EXIT_SLIP), exitTime: bar.closeTime, r: -1, reason: "Stop Loss", makerExit: false };
      if (bar.high >= tp) return { exitPrice: tp, exitTime: bar.closeTime, r: tpRMult, reason: `TP ${tpRMult}R`, makerExit: true };
    } else {
      if (bar.high >= slPrice) return { exitPrice: slPrice * (1 + EXIT_SLIP), exitTime: bar.closeTime, r: -1, reason: "Stop Loss", makerExit: false };
      if (bar.low <= tp) return { exitPrice: tp, exitTime: bar.closeTime, r: tpRMult, reason: `TP ${tpRMult}R`, makerExit: true };
    }
  }
  const last = bars[Math.min(n, bars.length) - 1] ?? bars[bars.length - 1];
  const side = type === "LONG" ? 1 : -1;
  const r = ((last.close - entryPrice) * side) / riskDist;
  return { exitPrice: last.close, exitTime: last.closeTime, r, reason: "Timeout", makerExit: false };
}

// ── Honest portfolio walker ──
function runBook(tpRMult: number, timeoutHours: number) {
  const cutoff = Date.now() - DAYS * 86_400_000;
  const timeoutBars = Math.round((timeoutHours * 3_600_000) / 900_000);
  let balance = START;
  let busyUntil = 0;
  const trades: { coin: string; type: string; r: number; pnlUsd: number; reason: string; time: number }[] = [];

  type S = Sig & { coin: string; time: number; k: Kline[] };
  const all: S[] = [];
  for (const coin of PAIRS) {
    const k = loadCache(coin);
    if (k.length < BB_PERIOD + SQUEEZE_LOOKBACK + 20) continue;
    const k4h = TREND_FILTER ? loadCache(coin, "4h") : [];
    for (const sig of detectSqueezeSignals(k)) {
      const t = k[sig.barIdx].closeTime;
      if (t < cutoff) continue;
      if (TREND_FILTER) {
        // 4H EMA50 slope over last 24h must align with trade direction
        const bars = k4h.filter((b) => b.closeTime <= t);
        if (bars.length < 60) continue;
        const kk = 2 / 51;
        let ema = bars[0].close;
        const emas: number[] = [];
        for (let j = 1; j < bars.length; j++) { ema = bars[j].close * kk + ema * (1 - kk); emas.push(ema); }
        const slope = ((emas[emas.length - 1] - emas[emas.length - 7]) / emas[emas.length - 7]) * 100;
        if (sig.type === "LONG" && slope < 0.1) continue;
        if (sig.type === "SHORT" && slope > -0.1) continue;
      }
      all.push({ ...sig, coin, time: t, k });
    }
  }
  all.sort((a, b) => a.time - b.time);

  for (const sig of all) {
    if (sig.time < busyUntil) continue;

    // next-bar entry with slippage (live bot enters ~1-2 min after close)
    const entryBar = sig.k[sig.barIdx + 1];
    if (!entryBar) continue;
    const side = sig.type === "LONG" ? 1 : -1;
    const entryPrice = sig.entryPrice * (1 + side * SLIP);
    const riskDist = Math.abs(entryPrice - sig.slPrice);
    if (riskDist <= 0) continue;

    let sizeCoin = (balance * RISK_PCT) / riskDist;
    const maxNotional = balance * MAX_MARGIN_FRACTION * SCAN_LEVERAGE;
    if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

    const future = sig.k.slice(sig.barIdx + 1);
    if (future.length === 0) continue;
    const exit = exitFixedTP(sig.type, entryPrice, sig.slPrice, tpRMult, future, timeoutBars);

    const notional = entryPrice * sizeCoin;
    const fees = notional * ((TAKER_FEE + (exit.makerExit ? MAKER_FEE : TAKER_FEE)) / 100);
    const funding = Math.floor((exit.exitTime - sig.time) / (8 * 3_600_000)) * FUNDING_PER_8H * notional;
    const pnl = ((exit.exitPrice - entryPrice) * sizeCoin * side) - fees - funding;

    trades.push({ coin: sig.coin, type: sig.type, r: exit.r, pnlUsd: pnl, reason: exit.reason, time: sig.time });
    balance += pnl;
    busyUntil = exit.exitTime;
    if (balance <= 0) break;
  }
  return { trades, final: Math.max(0, balance) };
}

function stats(trades: { r: number; pnlUsd: number }[]) {
  if (!trades.length) return { n: 0, wr: "—", pf: "—", avgR: "—", ret: "—", dd: "—" };
  let wins = 0, gw = 0, gl = 0, totR = 0, eq = START, peak = START, dd = 0;
  for (const t of trades) {
    if (t.pnlUsd > 0) { wins++; gw += t.pnlUsd; } else gl += Math.abs(t.pnlUsd);
    totR += t.r;
    eq += t.pnlUsd;
    if (eq > peak) peak = eq;
    dd = Math.max(dd, (peak - eq) / peak);
  }
  return {
    n: trades.length,
    wr: ((wins / trades.length) * 100).toFixed(1),
    pf: gl > 0 ? (gw / gl).toFixed(2) : "∞",
    avgR: (totR / trades.length).toFixed(2),
    ret: (((eq - START) / START) * 100).toFixed(1),
    dd: (dd * 100).toFixed(1),
  };
}

console.log(`╔═══════════════════════════════════════════════════════╗`);
console.log(`║  BB SQUEEZE LAB — ${DAYS}d · mode=${MODE}${TREND_FILTER ? " · 4H-trend" : ""} ║`);
console.log(`╚═══════════════════════════════════════════════════════╝\n`);

// Signal count sanity check
let rawCount = 0;
for (const coin of PAIRS) {
  const k = loadCache(coin);
  rawCount += detectSqueezeSignals(k).filter((s) => k[s.barIdx].closeTime >= Date.now() - DAYS * 86_400_000).length;
}
console.log(`Raw signals in window: ${rawCount}\n`);

for (const tp of [1.5, 2, 3]) {
  for (const to of [12, 25]) { // 3h / ~6h timeout
    const { trades, final } = runBook(tp, to);
    const s = stats(trades);
    console.log(`TP ${tp}R · timeout ${to}h → trades ${String(s.n).padStart(3)} | WR ${String(s.wr).padStart(5)}% | PF ${String(s.pf).padStart(5)} | avgR ${String(s.avgR).padStart(6)} | return ${String(s.ret).padStart(7)}% | maxDD ${s.dd}%`);
  }
}
