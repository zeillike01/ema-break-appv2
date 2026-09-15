/**
 * RSI-DIV(OPEN) × 15m - relationship study + strategy arms. (2026-09-14)
 *
 * The user's TradingView panel: div = RSI_fast(5) - RSI_slow(14), source =
 * OPEN, on the 15m - plotted around zero, green when positive, red negative,
 * over an EMA ribbon (7/30/50/200) + volume. This lab (a) measures how that
 * oscillator relates to price action, then (b) pre-registers trigger arms
 * built on the picture: ribbon-aligned entry on a div zero-cross, volume
 * confirm, and the shipped HTF wrapper (4h EMA75 + 4H/1H advisors + BTC
 * regime + DOWN-block).
 *
 * Open-source property to verify: div(open) at bar i is known the moment bar
 * i opens (no repaint within the bar) - measure how much information it
 * carries vs div(close) lagged one bar (the closed-bars-only equivalent).
 *
 * PASS E studies the panel's srcType=EMA (maLen=30): state gradient, lag
 * structure vs divO/divC, scale compression, and an E·f3 gate-source swap.
 * Rails: bit-for-bit from run-layer2-grind-fix-lab.ts (same data, costs,
 * brackets, advisors, regime, DOWN-block, 400-bar hold, 60-min cooldown).
 * Usage: bun run src/lib/run-rsidiv-open-15m-strategy-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { macdHistogram } from "./proxy-signal";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const T_JUN = Date.parse("2026-06-01T00:00:00Z"), T_AUG = Date.parse("2026-08-01T00:00:00Z");
const IS_START = T_JUN;
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;
const CROSS_AGE = 2; // div zero-cross must be within the last N closed bars
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p);
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(3)}` : "   -  ");

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
  advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorLongThreshold: 2, advisorShortThreshold: 1,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorRsiDivFast: 5, advisorRsiDivSlow: 14,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;
const CFG_1H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 12, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
  advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorLongThreshold: 3.5, advisorShortThreshold: 2.5,
  advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 0,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;

const toStored = (s: NonNullable<ReturnType<typeof evaluateAdvisor>>): StoredAdvisorMetrics => ({
  longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
  shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
});

/** Wilder RSI on an arbitrary series (ta.rsi semantics). */
function rsiWilder(src: number[], period: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  if (src.length <= period) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) { const ch = src[i] - src[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= period; l /= period;
  out[period] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = period + 1; i < src.length; i++) {
    const ch = src[i] - src[i - 1];
    g = (g * (period - 1) + Math.max(ch, 0)) / period;
    l = (l * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** Wilder RSI(7) on closes (the layer2 RSI_MAX 78 stretch filter). */
function rsi7Wilder(closes: number[]): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length < 8) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= 7; i++) { const ch = closes[i] - closes[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= 7; l /= 7;
  out[7] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = 8; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    g = (g * 6 + Math.max(ch, 0)) / 7;
    l = (l * 6 + Math.max(-ch, 0)) / 7;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** Pearson correlation of two equal-length arrays (NaN if degenerate). */
function corrOf(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 100) return NaN;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

interface Trade { pair: string; side: Side; t: number; exitTime: number; r: number }

function exitBracket(kl: Kline[], start: number, entry: number, side: Side): { r: number; exitIdx: number } {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  const stop = isLong ? entry - slD : entry + slD;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE_RT_R, exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_RT_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: run - FEE_RT_R, exitIdx: j };
}

interface Vt { t: number[]; m: (StoredAdvisorMetrics | undefined)[] }

function advisorTimeline(kl: Kline[], cfg: typeof CFG_4H | typeof CFG_1H, winBars: number): Vt {
  const t: number[] = [], m: (StoredAdvisorMetrics | undefined)[] = [];
  for (let i = 0; i < kl.length; i++) {
    t.push(kl[i].closeTime);
    const from = Math.max(0, i - winBars + 1);
    const w = kl.slice(from, i + 1);
    const st = w.length >= 120 ? evaluateAdvisor(w, cfg) : undefined;
    m.push(st ? toStored(st) : undefined);
  }
  return { t, m };
}

const lookupVt = (v: Vt | undefined, time: number): StoredAdvisorMetrics | undefined => {
  if (!v) return undefined;
  let lo = 0, hi = v.t.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (v.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best >= 0 ? v.m[best] : undefined;
};

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ RSI-DIV(OPEN) 15m - era 2026-03-01 → 2026-09-12 ════════\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // Per-pair series: EMAs (7/30/50 ribbon), div(open) = RSI5(open)-RSI14(open),
  // div(close) for the lead/lag check, volume SMA20.
  interface PC {
    kl: Kline[]; e7: number[]; e30: number[]; e50: number[];
    divO: number[]; divC: number[]; volSma: number[]; atr: number[]; rsi7: number[];
    // PASS E: div with source = EMA30(close) - RSI5(EMA30) - RSI14(EMA30).
    divE30: number[];
    // PASS F: divOp = divO shifted one bar earlier in eval time (opens incl. the entry bar's own open).
    divOp: number[];
    // PASS G: RSI length grid on opens, keyed "f/s" (fast/slow).
    divRsi: Map<string, number[]>;
    // MACD histograms keyed "f/s/g" (fast/slow/signal) - PASS D confluence sweep.
    macd: Map<string, number[]>;
  }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
    if (p === "BTC") continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const opens = kl.map((k) => k.open);
    const vols = kl.map((k) => k.volume ?? k.quoteVolume ?? 0);
    const volSma = vols.map((_, i) => {
      if (i < 19) return NaN;
      let s = 0;
      for (let j = i - 19; j <= i; j++) s += vols[j];
      return s / 20;
    });
    const r5o = rsiWilder(opens, 5), r14o = rsiWilder(opens, 14);
    const r5c = rsiWilder(closes, 5), r14c = rsiWilder(closes, 14);
    // Wilder ATR(14) + RSI(7) for the layer2-shipped comparison book.
    const tr = new Array<number>(kl.length).fill(NaN);
    for (let i = 1; i < kl.length; i++) {
      const pc = kl[i - 1].close;
      tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
    }
    const atr = new Array<number>(kl.length).fill(NaN);
    if (kl.length > 14) {
      let s = 0;
      for (let i = 1; i <= 14; i++) s += tr[i];
      atr[14] = s / 14;
      for (let i = 15; i < kl.length; i++) atr[i] = (atr[i - 1] * 13 + tr[i]) / 14;
    }
    // PASS D grid - 20 (f,s,g) settings on closes, same emaSeeded convention as the engine.
    const macd = new Map<string, number[]>();
    for (const f of [6, 8, 10, 12, 15])
      for (const s of [21, 26, 34])
        for (const g of [9, 10, 11])
          if (s > f) macd.set(`${f}/${s}/${g}`, macdHistogram(closes, f, s, g));
    // PASS E source series: Pine ta.ema(close, 30) convention (SMA-seeded);
    // pre-seed NaNs replaced with raw closes so Wilder RSI is never poisoned.
    const e30src = emaSmaSeeded(closes, 30).map((v, i) => (Number.isFinite(v) ? v : closes[i]));
    const r5e30 = rsiWilder(e30src, 5), r14e30 = rsiWilder(e30src, 14);
    // divOp[i] = RSI5/RSI14 on opens[0..i+1]: at bar-i close the next bar's open has just printed and never repaints. Identity: divOp[i] === divO[i+1].
    const divOp: number[] = kl.map((_, i) => (i + 1 < kl.length && Number.isFinite(r5o[i + 1]) && Number.isFinite(r14o[i + 1])) ? r5o[i + 1] - r14o[i + 1] : NaN);
    // PASS G: RSI(f) - RSI(s) on opens for the length grid.
    const divRsi = new Map<string, number[]>();
    for (const rf of [3, 4, 5, 6, 8]) for (const rs of [10, 14, 21, 28]) if (rs > rf) {
      const a = rsiWilder(opens, rf), b = rsiWilder(opens, rs);
      divRsi.set(`${rf}/${rs}`, a.map((v, i) => v - b[i]));
    }
    S.set(p, {
      kl,
      e7: ema(closes, 7), e30: ema(closes, 30), e50: ema(closes, 50),
      divO: r5o.map((v, i) => v - r14o[i]),
      divC: r5c.map((v, i) => v - r14c[i]),
      divE30: r5e30.map((v, i) => v - r14e30[i]),
      divOp,
      divRsi,
      volSma,
      atr,
      rsi7: rsi7Wilder(closes),
      macd,
    });
  }

  // ── PASS A: relationship of div(open) to price action ──
  console.log(`\n── PASS A · div(open) ↔ price action (all pairs, all era bars) ──`);
  // A1. forward returns conditioned on the div state at the last CLOSED bar.
  const buckets: Record<string, { n: number; fwd: number[]; up: number }> = {};
  const bk = (v: number): string =>
    v <= -25 ? "≤-25 (deep red)" : v <= -10 ? "-25...-10" : v < 0 ? "-10...0" : v < 10 ? "0...10" : v < 25 ? "10...25" : "≥25 (deep green)";
  for (const [, pc] of S) {
    const { kl, divO } = pc;
    for (let i = WARMUP; i < kl.length - 16; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END) continue;
      const d = divO[i];
      if (!Number.isFinite(d)) continue;
      const key = bk(d);
      const fwd = (100 * (kl[i + 16].close - kl[i].close)) / kl[i].close;
      (buckets[key] ??= { n: 0, fwd: [], up: 0 });
      const b = buckets[key];
      b.n++;
      b.fwd.push(fwd);
      if (fwd > 0) b.up++;
    }
  }
  console.log(`state at close → next-16-bar (4h) forward return:`);
  for (const key of ["≤-25 (deep red)", "-25...-10", "-10...0", "0...10", "10...25", "≥25 (deep green)"]) {
    const b = buckets[key];
    if (!b) continue;
    const m = b.fwd.reduce((a, x) => a + x, 0) / b.fwd.length;
    console.log(`  ${key.padEnd(18)} ${String(b.n).padStart(7)} bars  fwd ${m >= 0 ? "+" : ""}${m.toFixed(3)}%  P(up) ${((100 * b.up) / b.n).toFixed(1)}%`);
  }

  // A2. zero-cross events: what happens AFTER a cross (the actionable event).
  const cross = { upN: 0, upFwd: 0, upWin: 0, dnN: 0, dnFwd: 0, dnWin: 0 };
  for (const [, pc] of S) {
    const { kl, divO } = pc;
    for (let i = WARMUP + 1; i < kl.length - 16; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END) continue;
      const p0 = divO[i - 1], c0 = divO[i];
      if (!Number.isFinite(p0) || !Number.isFinite(c0)) continue;
      const fwd = (100 * (kl[i + 16].close - kl[i].close)) / kl[i].close;
      if (p0 < 0 && c0 >= 0) { cross.upN++; cross.upFwd += fwd; if (fwd > 0) cross.upWin++; }
      if (p0 > 0 && c0 <= 0) { cross.dnN++; cross.dnFwd += fwd; if (fwd < 0) cross.dnWin++; }
    }
  }
  console.log(`\ndiv zero-cross at close → next-16-bar forward return:`);
  console.log(`  cross UP    ${String(cross.upN).padStart(6)}×  fwd ${cross.upN ? (cross.upFwd / cross.upN >= 0 ? "+" : "") + (cross.upFwd / cross.upN).toFixed(3) : "-"}%  P(fwd>0) ${cross.upN ? ((100 * cross.upWin) / cross.upN).toFixed(1) : "-"}%`);
  console.log(`  cross DOWN  ${String(cross.dnN).padStart(6)}×  fwd ${cross.dnN ? (cross.dnFwd / cross.dnN >= 0 ? "+" : "") + (cross.dnFwd / cross.dnN).toFixed(3) : "-"}%  P(fwd<0) ${cross.dnN ? ((100 * cross.dnWin) / cross.dnN).toFixed(1) : "-"}%`);

  // A3. open-vs-close source: is div(open,i) ≈ div(close,i-1)? (info-shift check)
  let nPair = 0, corrSum = 0, lag1Same = 0, lag1N = 0;
  for (const [, pc] of S) {
    const { divO, divC } = pc;
    const xs: number[] = [], ys: number[] = [];
    for (let i = WARMUP; i < divO.length; i++) {
      if (Number.isFinite(divO[i]) && Number.isFinite(divC[i - 1])) { xs.push(divO[i]); ys.push(divC[i - 1]); lag1N++; if (Math.sign(divO[i]) === Math.sign(divC[i - 1])) lag1Same++; }
    }
    if (xs.length > 100) {
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
      let sxy = 0, sxx = 0, syy = 0;
      for (let k = 0; k < xs.length; k++) { sxy += (xs[k] - mx) * (ys[k] - my); sxx += (xs[k] - mx) ** 2; syy += (ys[k] - my) ** 2; }
      corrSum += sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
      nPair++;
    }
  }
  console.log(`\nopen-vs-close source: corr(div_open[i], div_close[i-1]) avg = ${(corrSum / nPair).toFixed(3)} · sign-match ${(100 * lag1Same) / lag1N}%  → open source ≈ one-bar-earlier information, known at bar OPEN (no intra-bar repaint).`);

  // ── HTF wrapper timelines (shared by arms) ──
  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v: closes.map((c, i) => { const ev = e[i]; return !Number.isFinite(ev) ? "flat" : ev > c ? "down" : ev < c ? "up" : "flat"; }) });
  }
  const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = verdict75.get(p);
    if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing - aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcRegimeAt = (time: number): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || best < BTC_REGIME_LOOKBACK) return undefined;
    const i = best, now = btcE[i], before = btcE[i - BTC_REGIME_LOOKBACK];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > BTC_REGIME_TH_PCT ? "up" : s < -BTC_REGIME_TH_PCT ? "down" : "chop";
  };
  const vt4h = new Map<string, Vt>();
  for (const [p, kl] of k4h) { if (p !== "BTC") vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS)); }
  let btc1h: Kline[] | undefined;
  try { btc1h = toK(await getCachedKlines("BTC", "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); } catch { /* */ }
  const vt1hBtc = btc1h && btc1h.length >= 120 ? advisorTimeline(btc1h, CFG_1H, ADV_1H_BARS) : undefined;
  console.log(`HTF timelines ready (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // ── PASS B: strategy arms on the picture ──
  // Trigger (all arms): ribbon state (7>30>50 LONG / 7<30<50 SHORT) + div(open)
  // zero-cross within CROSS_AGE bars in the trade's direction.
  const book = (htf: boolean, volConfirm: boolean): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, e7, e30, e50, divO, volSma } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        let side: Side | null = null;
        if (e7[i] > e30[i] && e30[i] > e50[i]) side = "LONG";
        else if (e7[i] < e30[i] && e30[i] < e50[i]) side = "SHORT";
        if (!side) continue;
        // div zero-cross in the trade's direction within CROSS_AGE closed bars.
        let crossed = false;
        for (let a = 1; a <= CROSS_AGE && i - a >= 0; a++) {
          const pp = divO[i - a], cc = divO[i - a + 1];
          if (!Number.isFinite(pp) || !Number.isFinite(cc)) continue;
          if (side === "LONG" && pp < 0 && cc >= 0) { crossed = true; break; }
          if (side === "SHORT" && pp > 0 && cc <= 0) { crossed = true; break; }
        }
        if (!crossed) continue;
        if (volConfirm) {
          const v = kl[i].volume ?? kl[i].quoteVolume ?? 0;
          const s = volSma[i];
          if (!Number.isFinite(s) || v <= s) continue;
        }
        if (htf) {
          const g = lookup75(p, t);
          if (g !== undefined && ((side === "LONG" && g === "down") || (side === "SHORT" && g === "up"))) continue;
          const av = advisorVetoForMode(lookupVt(vt4h.get(p), t), undefined, side, side === "LONG" ? 2 : 1, "pair");
          if (av.status === "veto") continue;
          const a1 = advisorVetoForMode(undefined, lookupVt(vt1hBtc, t), side, side === "LONG" ? 3.5 : 2.5, "btc");
          if (a1.status === "veto") continue;
          const r = btcRegimeAt(t);
          if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up") || r === "down")) continue;
        }
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const stats = (ts: Trade[]) => {
    const n = ts.length || 1;
    const net = ts.reduce((a, t) => a + t.r, 0);
    const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    return { n: ts.length, net, netPerT: net / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n, maxDD: dd };
  };
  const winNet = (ts: Trade[], a: number, b: number) => ts.filter((t) => t.t >= a && t.t < b).reduce((x, t) => x + t.r, 0);
  const nullT = (ts: Trade[]) => {
    const byDay = new Map<string, number>();
    for (const t of ts) { const d = new Date(t.t).toISOString().slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + t.r); }
    const ds = [...byDay.values()];
    if (ds.length < 3) return NaN;
    const m = ds.reduce((a, b) => a + b, 0) / ds.length;
    const sd = Math.sqrt(ds.reduce((a, b) => a + (b - m) ** 2, 0) / (ds.length - 1));
    return sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
  };

  const ARMS: { name: string; htf: boolean; vol: boolean }[] = [
    { name: "S1 ribbon+divX", htf: false, vol: false },
    { name: "S2 +volume", htf: false, vol: true },
    { name: "S3 full HTF", htf: true, vol: false },
    { name: "S4 full HTF+vol", htf: true, vol: true },
  ];
  console.log(`\n── PASS B · arms · trigger = ribbon 7/30/50 + div(open) zero-cross ≤${CROSS_AGE}b · brackets 1.5/2.5 ──`);
  console.log(`arm             |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  for (const a of ARMS) {
    const tr = book(a.htf, a.vol);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${a.name.padEnd(15)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}→${r3(oos)}`);
  }

  // ── PASS C · the contrarian extreme book (pre-registered last turn) ──
  // LONG after div(open) has sat ≤ -EXT for SUS bars (capitulation) - fade the
  // deep-red state; SHORT after ≥ +EXT for SUS bars - fade the deep-green.
  // Freshness window: the extreme must have occurred within the last FRESH
  // closed bars, else the exhaustion is stale. All arms under the full HTF
  // wrapper. Sensitivity: EXT ∈ {10, 25} × SUS ∈ {1, 3} × FRESH ∈ {3, 6}.
  const reversionBook = (ext: number, sus: number, fresh: number, volConfirm: boolean): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, divO, volSma, atr, rsi7 } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        // Sustained extreme inside the lookback window, freshest bar last.
        const countIn = (from: number, to: number, test: (v: number) => boolean): number => {
          let c = 0;
          for (let j = Math.max(0, from); j <= to; j++) { const v = divO[j]; if (Number.isFinite(v) && test(v)) c++; }
          return c;
        };
        let side: Side | null = null;
        if (countIn(i - fresh + 1, i, (v) => v <= -ext) >= sus) side = "LONG";
        else if (countIn(i - fresh + 1, i, (v) => v >= ext) >= sus) side = "SHORT";
        if (!side) continue;
        if (side === "LONG" && Number.isFinite(rsi7[i]) && rsi7[i] > 78) continue;
        if (volConfirm) {
          const v = kl[i].volume ?? kl[i].quoteVolume ?? 0;
          const sm = volSma[i];
          if (!Number.isFinite(sm) || v <= sm) continue;
        }
        const g = lookup75(p, t);
        if (g !== undefined && ((side === "LONG" && g === "down") || (side === "SHORT" && g === "up"))) continue;
        const av = advisorVetoForMode(lookupVt(vt4h.get(p), t), undefined, side, side === "LONG" ? 2 : 1, "pair");
        if (av.status === "veto") continue;
        const a1 = advisorVetoForMode(undefined, lookupVt(vt1hBtc, t), side, side === "LONG" ? 3.5 : 2.5, "btc");
        if (a1.status === "veto") continue;
        const r = btcRegimeAt(t);
        if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up") || r === "down")) continue;
        // Spread/stretch sanity from the shipped book: skip if bar range is a
        // volatility spike vs ATR (capitulation bar itself may be untradeable).
        const a = atr[i];
        if (Number.isFinite(a) && a > 0) {
          const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
          const atrPct = (a / kl[i].close) * 100;
          if (rangePct / atrPct > 2.0) continue;
        }
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  console.log(`\n── PASS C · contrarian extreme book · fade div ≤-EXT / ≥+EXT, full HTF wrapper ──`);
  console.log(`variant        |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  const rvArms: { name: string; ext: number; sus: number; fresh: number; vol: boolean }[] = [
    { name: "E10·1b·f3", ext: 10, sus: 1, fresh: 3, vol: false },
    { name: "E10·3b·f6", ext: 10, sus: 3, fresh: 6, vol: false },
    { name: "E25·1b·f3", ext: 25, sus: 1, fresh: 3, vol: false },
    { name: "E25·1b·f3+vol", ext: 25, sus: 1, fresh: 3, vol: true },
    { name: "E25·3b·f6", ext: 25, sus: 3, fresh: 6, vol: false },
  ];
  for (const a of rvArms) {
    const tr = reversionBook(a.ext, a.sus, a.fresh, a.vol);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    const longs = tr.filter((t) => t.side === "LONG");
    const shorts = tr.filter((t) => t.side === "SHORT");
    console.log(`${a.name.padEnd(14)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}→${r3(oos)}   L ${longs.length}t ${r3(stats(longs).netPerT)} · S ${shorts.length}t ${r3(stats(shorts).netPerT)}`);
  }

  // ── Layer2-exact comparison book (is the extreme a better TRIGGER?) ──
  // Same generator as run-layer2-grind-fix-lab.ts bit-for-bit: EMA7/30 side,
  // stretch ≤1.5% from e7, ATR-spike guard, RSI(7)≤78 - but triggered only
  // when a fresh extreme exists. FULL HTF wrapper + DOWN-block.
  const l2Book = (
    withExtreme: boolean, ext: number, fresh: number, adv4 = true, adv1 = true,
    // PASS D: MACD confluence. mode "off" | "sign" (histogram side-agrees) | "cross" (fresh side-agreeing flip).
    macdKey = "", macdMode: "off" | "sign" | "cross" = "off",
    // PASS E: which div series feeds the extreme gate ("open" = close-source reading is divC; here "open" = divO).
    divSrc: "open" | "openPlus" | "ema30" = "open",
    // PASS G: RSI length override, keyed "f/s" in pc.divRsi ("" = use divSrc).
    rsiKey = "",
  ): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, e7, e30, atr, rsi7, divO, divE30, divOp } = pc;
      const divSeries = divSrc === "ema30" ? divE30 : divSrc === "openPlus" ? divOp : divO;
      const gate = rsiKey ? pc.divRsi.get(rsiKey) : divSeries;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const ef = e7[i], es = e30[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        const side: Side = ef > es ? "LONG" : "SHORT";
        if (side === "LONG" && !(ef > es)) continue;
        if (side === "SHORT" && !(ef < es)) continue;
        const last = kl[i].close;
        if (ef <= 0 || last <= 0) continue;
        const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
        if (stretch > 1.5) continue;
        const a = atr[i];
        if (Number.isFinite(a) && a > 0) {
          const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
          const atrPct = (a / kl[i].close) * 100;
          if (rangePct / atrPct > 2.0) continue;
        }
        if (side === "LONG" && Number.isFinite(rsi7[i]) && rsi7[i] > 78) continue;
        if (macdMode !== "off" && macdKey) {
          const h = pc.macd.get(macdKey);
          const hv = h?.[i];
          const hp = i > 0 ? h?.[i - 1] : undefined;
          if (!hv || !Number.isFinite(hv) || (macdMode === "cross" && hp !== undefined && !Number.isFinite(hp))) continue;
          const sideOk = side === "LONG" ? hv >= 0 : hv <= 0;
          if (macdMode === "sign") { if (!sideOk) continue; }
          else {
            const crossed = side === "LONG" ? (hp ?? 1) < 0 && hv >= 0 : (hp ?? -1) > 0 && hv <= 0;
            if (!crossed) continue;
          }
        }
        if (withExtreme) {
          let has = false;
          for (let j = Math.max(0, i - fresh + 1); j <= i; j++) {
            const v = gate ? gate[j] : NaN;
            if (!Number.isFinite(v)) continue;
            if ((side === "LONG" && v <= -ext) || (side === "SHORT" && v >= ext)) { has = true; break; }
          }
          if (!has) continue;
        }
        const g = lookup75(p, t);
        if (g !== undefined && ((side === "LONG" && g === "down") || (side === "SHORT" && g === "up"))) continue;
        if (adv4) {
          const av = advisorVetoForMode(lookupVt(vt4h.get(p), t), undefined, side, side === "LONG" ? 2 : 1, "pair");
          if (av.status === "veto") continue;
        }
        if (adv1) {
          const a1 = advisorVetoForMode(undefined, lookupVt(vt1hBtc, t), side, side === "LONG" ? 3.5 : 2.5, "btc");
          if (a1.status === "veto") continue;
        }
        const r = btcRegimeAt(t);
        if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up") || r === "down")) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  console.log(`\n── layer2-exact generator, gated by a fresh div extreme (trigger swap test) ──`);
  console.log(`variant        |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  const l2Arms: { name: string; ext: number; fresh: number }[] = [
    { name: "L2 base (all)", ext: 0, fresh: 0 },
    { name: "L2 × E10 f3", ext: 10, fresh: 3 },
    { name: "L2 × E25 f3", ext: 25, fresh: 3 },
    { name: "L2 × E25 f6", ext: 25, fresh: 6 },
    // Sensitivity neighborhood for the E10 candidate (plateau or knife-edge?).
    { name: "  E8·f3", ext: 8, fresh: 3 },
    { name: "  E12·f3", ext: 12, fresh: 3 },
    { name: "  E10·f2", ext: 10, fresh: 2 },
    { name: "  E10·f4", ext: 10, fresh: 4 },
  ];
  for (const a of l2Arms) {
    const tr = l2Book(a.ext > 0, a.ext, a.fresh);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${a.name.padEnd(14)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}→${r3(oos)}`);
  }

  // Removed cohort + day-clustered null for the primary candidate E10·f3.
  const baseL2 = l2Book(false, 0, 0);
  const cand = l2Book(true, 10, 3);
  const keepKeys = new Set(cand.map((t) => `${t.pair}|${t.t}|${t.side}`));
  const removedL2 = baseL2.filter((t) => !keepKeys.has(`${t.pair}|${t.t}|${t.side}`));
  const rs = stats(removedL2);
  const rnt = nullT(removedL2);
  const rl = removedL2.filter((t) => t.side === "LONG");
  const rsh = removedL2.filter((t) => t.side === "SHORT");
  console.log(`\nE10·f3 removed cohort: ${rs.n}t · net ${(rs.net >= 0 ? "+" : "")}${rs.net.toFixed(1)}R · avg ${r3(rs.netPerT)}/t · WR ${rs.wr.toFixed(1)}% · null t = ${Number.isFinite(rnt) ? rnt.toFixed(2) : "-"}`);
  console.log(`  removed LONG  ${rl.length}t ${r3(stats(rl).netPerT)}/t · removed SHORT ${rsh.length}t ${r3(stats(rsh).netPerT)}/t`);

  // ── Advisor ablation on the gated book (E10·f3): who earns the drawdown? ──
  // Both advisors are ALWAYS in the shipped arm; this strips them one at a
  // time to measure each one's marginal contribution to net and DD.
  console.log(`\n── advisor ablation · E10·f3 book · EMA75 + regime + DOWN always on ──`);
  console.log(`variant        |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  const ablArms: { name: string; adv4: boolean; adv1: boolean }[] = [
    { name: "no advisors", adv4: false, adv1: false },
    { name: "4H advisor only", adv4: true, adv1: false },
    { name: "1H advisor only", adv4: false, adv1: true },
    { name: "both (shipped)", adv4: true, adv1: true },
  ];
  for (const a of ablArms) {
    const tr = l2Book(true, 10, 3, a.adv4, a.adv1);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${a.name.padEnd(14)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}→${r3(oos)}`);
  }

  // ── PASS D · MACD confluence sweep on the E10·f3 book ──
  // Partner filter for div(open): a parametrized MACD on 15m closes must
  // side-agree with the trade (histogram ≥0 for LONG / ≤0 for SHORT).
  //   mode "sign"  = state agreement (histogram currently on the trade's side)
  //   mode "cross" = fresh flip (side-agreeing zero-cross on the JUST-CLOSED bar)
  // 20 (fast,slow,signal) cells × 2 modes, all other rails identical. Anchor:
  // E10·f3 with the gate off must reproduce +161.0R bit-for-bit.
  console.log(`\n── PASS D · MACD confluence on E10·f3 · 20 settings × {sign, cross} ──`);
  console.log(`setting      | mode  |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  const anchorD = l2Book(true, 10, 3);
  const sAnchor = stats(anchorD);
  console.log(`${"(gate off)".padEnd(12)} |  -    | ${String(sAnchor.n).padStart(5)}t | ${sAnchor.net >= 0 ? "+" : "-"}${Math.abs(sAnchor.net).toFixed(1).padStart(6)} | ${r3(sAnchor.netPerT)} | ${sAnchor.wr.toFixed(1).padStart(5)}% | ${winNet(anchorD, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(anchorD, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(anchorD, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${sAnchor.maxDD.toFixed(0).padStart(5)}R |        |`);
  const keysD: string[] = [];
  for (const f of [6, 8, 10, 12, 15]) for (const s of [21, 26, 34]) for (const g of [9, 10, 11]) if (s > f) keysD.push(`${f}/${s}/${g}`);
  for (const key of keysD) {
    for (const mode of ["sign", "cross"] as const) {
      const tr = l2Book(true, 10, 3, true, true, key, mode);
      const s = stats(tr);
      const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
      const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
      const nt = nullT(tr);
      console.log(`${key.padEnd(12)} | ${mode.padEnd(5)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}→${r3(oos)}`);
    }
  }

  // Blocked-cohort autopsy for the most robust cell (6/26/10 cross): the gate
  // must remove poison, not profitable trades. (Same standard as HA, E10.)
  {
    const bestKey = "6/26/10";
    const candD = l2Book(true, 10, 3, true, true, bestKey, "cross");
    const keepD = new Set(candD.map((t) => `${t.pair}|${t.t}|${t.side}`));
    const blocked = anchorD.filter((t) => !keepD.has(`${t.pair}|${t.t}|${t.side}`));
    const bs = stats(blocked), bnt = nullT(blocked);
    const bl = blocked.filter((t) => t.side === "LONG"), bsh = blocked.filter((t) => t.side === "SHORT");
    console.log(`\n${bestKey} cross-mode blocked cohort: ${bs.n}t · net ${(bs.net >= 0 ? "+" : "")}${bs.net.toFixed(1)}R · avg ${r3(bs.netPerT)}/t · WR ${bs.wr.toFixed(1)}% · null t ${Number.isFinite(bnt) ? bnt.toFixed(2) : "-"}`);
    console.log(`  blocked LONG ${bl.length}t ${r3(stats(bl).netPerT)}/t · blocked SHORT ${bsh.length}t ${r3(stats(bsh).netPerT)}/t`);
  }

  // ── PASS E · source study: RSI-Div with source = EMA30, 15m ──
  // Pine: srcType=EMA, maLen=30 → src = ta.ema(close,30), div = RSI5(src)-RSI14(src).
  console.log(`\n── PASS E · div(source=EMA30) · state, lag, scale, and swap ──`);

  // E1. State gradient - monotonicity + strength vs the close source.
  const bkE = (v: number): string =>
    v <= -2.5 ? "≤-2.5 (deep red)" : v <= -1 ? "-2.5...-1" : v < 0 ? "-1...0" : v < 1 ? "0...1" : v < 2.5 ? "1...2.5" : "≥2.5 (deep green)";
  const bucketsE: Record<string, { n: number; fwd: number[]; up: number }> = {};
  for (const [, pc] of S) {
    const { kl, divE30 } = pc;
    for (let i = WARMUP; i < kl.length - 16; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END) continue;
      const d = divE30[i];
      if (!Number.isFinite(d)) continue;
      const fwd = (100 * (kl[i + 16].close - kl[i].close)) / kl[i].close;
      const key = bkE(d);
      (bucketsE[key] ??= { n: 0, fwd: [], up: 0 });
      const b = bucketsE[key];
      b.n++; b.fwd.push(fwd); if (fwd > 0) b.up++;
    }
  }

  console.log(`\nE1. state at close → next-16-bar forward return (EMA30 source):`);
  for (const key of ["≤-2.5 (deep red)", "-2.5...-1", "-1...0", "0...1", "1...2.5", "≥2.5 (deep green)"]) {
    const b = bucketsE[key];
    if (!b || b.n === 0) continue;
    const m = b.fwd.reduce((a, x) => a + x, 0) / b.fwd.length;
    console.log(`  ${key.padEnd(18)} ${String(b.n).padStart(7)} bars  fwd ${m >= 0 ? "+" : ""}${m.toFixed(3)}%  P(up) ${((100 * b.up) / b.n).toFixed(1)}%`);
  }

  // E2. Lag/correlation structure: same-bar / lag-1 / lag-2 vs the other sources.
  console.log(`\nE2. cross-source correlation structure (avg across pairs):`);
  {
    let nP = 0, cE0 = 0, cE1 = 0, cE2 = 0, cOC = 0;
    for (const [, pc] of S) {
      const { divO, divC, divE30 } = pc;
      const a0: number[] = [], b0: number[] = [], b1: number[] = [], b2: number[] = [];
      for (let i = WARMUP; i < divO.length; i++) {
        if (!Number.isFinite(divE30[i]) || !Number.isFinite(divO[i]) || !Number.isFinite(divC[i - 1])) continue;
        a0.push(divE30[i]); b0.push(divO[i]); b1.push(divC[i - 1]); b2.push(divC[i - 2]);
      }
      cE0 += corrOf(a0, b0); cE1 += corrOf(a0, b1); cE2 += corrOf(a0, b2); cOC += corrOf(b0, b1);
      nP++;
    }
    console.log(`  corr(divE30, divO same bar)     avg = ${(cE0 / nP).toFixed(3)}`);
    console.log(`  corr(divE30[i], divC[i-1]) avg = ${(cE1 / nP).toFixed(3)} · corr(divE30[i], divC[i-2]) = ${(cE2 / nP).toFixed(3)} · corr(divO[i], divC[i-1]) = ${(cOC / nP).toFixed(3)}`);
  }

  // E3. Scale compression: p1/p99 of |div| per source (how flat the series is).
  console.log(`\nE3. amplitude (p1/p99 of div):`);
  {
    const pct = (a: number[], q: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(q * (s.length - 1))] ?? NaN; };
    let o1 = 0, o99 = 0, e1 = 0, e99 = 0, nP = 0;
    for (const [, pc] of S) {
      const o: number[] = [], e: number[] = [];
      for (let i = WARMUP; i < pc.divO.length; i++) {
        if (Number.isFinite(pc.divO[i])) o.push(pc.divO[i]);
        if (Number.isFinite(pc.divE30[i])) e.push(pc.divE30[i]);
      }
      o1 += Math.abs(pct(o, 0.01)); o99 += pct(o, 0.99); e1 += Math.abs(pct(e, 0.01)); e99 += pct(e, 0.99); nP++;
    }
    const oBand = (o99 + o1) / nP, eBand = (e99 + e1) / nP;
    console.log(`  divO  : p1 ${(-o1 / nP).toFixed(1)} ... p99 +${(o99 / nP).toFixed(1)}  (full band ~ ${oBand.toFixed(1)})`);
    console.log(`  divE30: p1 ${(-e1 / nP).toFixed(1)} ... p99 +${(e99 / nP).toFixed(1)}  (full band ~ ${eBand.toFixed(1)} -> ${(oBand / eBand).toFixed(1)}x tighter than close-source)`);
  }
  console.log(`\nE4. unique-signal quadrants (sign of each source, era-wide counts + next-4h drift):`);
  {
    const q: Record<string, { n: number; fwd: number }> = {};
    for (const [, pc] of S) {
      const { kl, divO, divE30 } = pc;
      for (let i = WARMUP; i < kl.length - 16; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END) continue;
        const doo = divO[i], dee = divE30[i];
        if (!Number.isFinite(dee) || !Number.isFinite(doo)) continue;
        const fwd = (100 * (kl[i + 16].close - kl[i].close)) / kl[i].close;
        const key = `${doo < 0 ? "O-" : "O+"}${dee < 0 ? "E-" : "E+"}`;
        (q[key] ??= { n: 0, fwd: 0 });
        q[key].n++; q[key].fwd += fwd;
      }
    }
    for (const key of ["O-E-", "O-E+", "O+E-", "O+E+"]) {
      const b = q[key]; if (!b || b.n === 0) continue;
      console.log(`  ${key}  ${String(b.n).padStart(7)} bars · avg next-4h drift ${(b.fwd / b.n >= 0 ? "+" : "")}${(b.fwd / b.n).toFixed(3)}%`);
  }
  }
  // E5. Gate-source swap: E10·f3 with the threshold applied to divE30.
  //     Scales: EMA30-source band ≈ /10 of close-source (from E3) → sweep the
  //     threshold in source-native units so both readings span the same band.
  console.log(`\nE5. gate-source swap (E10-f3 with the threshold read from divE30, native scale):`);
  console.log(`source        |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  const e5Arms: { name: string; run: () => Trade[] }[] = [
    { name: "close E10-f3", run: () => l2Book(true, 10, 3) },
    { name: "ema30 E0.8-f3", run: () => l2Book(true, 0.8, 3, true, true, "", "off", "ema30") },
    { name: "ema30 E1.0-f3", run: () => l2Book(true, 1.0, 3, true, true, "", "off", "ema30") },
    { name: "ema30 E1.5-f3", run: () => l2Book(true, 1.5, 3, true, true, "", "off", "ema30") },
    { name: "ema30 E2.5-f3", run: () => l2Book(true, 2.5, 3, true, true, "", "off", "ema30") },
    { name: "ema30 E4.0-f3", run: () => l2Book(true, 4.0, 3, true, true, "", "off", "ema30") },
    { name: "ema30 E20-f3", run: () => l2Book(true, 20, 3, true, true, "", "off", "ema30") },
    { name: "ema30 E40-f3", run: () => l2Book(true, 40, 3, true, true, "", "off", "ema30") },
  ];
  for (const arm of e5Arms) {
    const tr = arm.run();
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${arm.name.padEnd(13)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}->${r3(oos)}`);
  }

  // PASS F - the zero-lag read. divOp[i] = divO[i+1] exactly: the gate can read
  // the freshest legal price snapshot (the entry bar's own open, printed at the
  // evaluation instant and never repainting) instead of waiting for bar i+1 to close.
  console.log(`\nPASS F - zero-lag read: divOp (opens incl. the entry bar's own open) vs divO`);
  {
    let mismatch = 0, checked = 0, lead1 = 0, same = 0, divOonly = 0;
    for (const [, pc] of S) {
      const { divO, divOp } = pc;
      for (let i = WARMUP; i < divO.length - 1; i++) {
        const a = divOp[i], bNext = divO[i + 1], b = divO[i];
        if (Number.isFinite(a) && Number.isFinite(bNext)) { checked++; if (a !== bNext) mismatch++; }
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        const aExt = Math.abs(a) >= 10, bExt = Math.abs(b) >= 10;
        if (aExt && !bExt) { const nx = bNext; if (Number.isFinite(nx) && Math.abs(nx) >= 10) lead1++; }
        else if (aExt && bExt) same++;
        else if (bExt) divOonly++;
      }
    }
    console.log(`  identity check divOp[i]==divO[i+1]: ${mismatch}/${checked} mismatches (0 expected)`);
    console.log(`  events |div|>=10: divOp fires first ${lead1} - both ${same} - divO-only ${divOonly}`);
  }
  console.log(`\nF2. book swap on the zero-lag read (same thresholds):`);
  console.log(`source          |    n   |  net R  |  net/t  |   WR   |  Mar-May |  Jun-Jul |  Aug-Sep |   DD   | null t | OOS/IS`);
  const fArms: { name: string; run: () => Trade[] }[] = [
    { name: "divO E10-f3", run: () => l2Book(true, 10, 3) },
    { name: "divOp E10-f3", run: () => l2Book(true, 10, 3, true, true, "", "off", "openPlus") },
    { name: "divO E10-f2", run: () => l2Book(true, 10, 2) },
    { name: "divOp E10-f2", run: () => l2Book(true, 10, 2, true, true, "", "off", "openPlus") },
  ];
  for (const arm of fArms) {
    const tr = arm.run();
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${arm.name.padEnd(15)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}->${r3(oos)}`);
  }

  // PASS G - RSI length grid. Gate oscillator = RSI_fast(opens) - RSI_slow(opens);
  // shipped lengths 5/14. Scale is length-dependent, so ext is swept per cell in
  // native units. Anchor: 5/14 @ E10 f3 must reproduce +161.0R inside the grid.
  console.log(`\nPASS G - RSI length grid (opens source, fresh=3, ext per cell):`);
  console.log(`cell      |  p99 | ext |    n   |  net R  |  net/t  |   WR   |  Jun-Jul |   DD   | null t | OOS/IS`);
  const extG = [4, 6, 8, 10, 12, 14, 18, 24];
  let bestG: { key: string; ext: number; net: number } | null = null;
  for (const rf of [3, 4, 5, 6, 8]) {
    for (const rs of [10, 14, 21, 28]) {
      if (rs <= rf) continue;
      const key = `${rf}/${rs}`;
      const vals: number[] = [];
      for (const [, pc] of S) { const a = pc.divRsi.get(key); if (!a) continue; for (let i = WARMUP; i < a.length; i += 5) { const v = a[i]; if (Number.isFinite(v)) vals.push(Math.abs(v)); } }
      vals.sort((x, y) => x - y);
      const p99 = vals.length > 0 ? vals[Math.floor(0.99 * (vals.length - 1))] ?? NaN : NaN;
      for (const ext of extG) {
        const tr = l2Book(true, ext, 3, true, true, "", "off", "open", key);
        const s = stats(tr);
        const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
        const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
        const nt = nullT(tr);
        if (!bestG || s.net > bestG.net) bestG = { key, ext, net: s.net };
        console.log(`${key.padEnd(9)} | ${p99.toFixed(1).padStart(4)} | ${String(ext).padStart(3)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}->${r3(oos)}`);
      }
    }
  }
  const bg = bestG;
  if (bg) {
    console.log(`\nbest: ${bg.key} @ E${bg.ext} (${bg.net.toFixed(1)}R) - neighborhood + cohorts vs shipped 5/14:`);
    console.log(`arm              |    n   |  net R  |  net/t  |   WR   |  Jun-Jul |   DD   | null t | OOS/IS`);
    const nb: { name: string; run: () => Trade[] }[] = [
      { name: `${bg.key} E${bg.ext} f3`, run: () => l2Book(true, bg.ext, 3, true, true, "", "off", "open", bg.key) },
      { name: `${bg.key} E${bg.ext} f2`, run: () => l2Book(true, bg.ext, 2, true, true, "", "off", "open", bg.key) },
      { name: `${bg.key} E${bg.ext} f4`, run: () => l2Book(true, bg.ext, 4, true, true, "", "off", "open", bg.key) },
      { name: `${bg.key} E${bg.ext - 2} f3`, run: () => l2Book(true, bg.ext - 2, 3, true, true, "", "off", "open", bg.key) },
      { name: `${bg.key} E${bg.ext + 2} f3`, run: () => l2Book(true, bg.ext + 2, 3, true, true, "", "off", "open", bg.key) },
    ];
    for (const arm of nb) {
      const tr = arm.run();
      const s = stats(tr);
      const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
      const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
      const nt = nullT(tr);
      console.log(`${arm.name.padEnd(16)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "-"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "-").padStart(6)} | ${r3(is)}->${r3(oos)}`);
    }
    const candG = l2Book(true, bg.ext, 3, true, true, "", "off", "open", bg.key);
    const baseG = l2Book(true, 10, 3);
    const keepG = new Set(candG.map((t) => `${t.pair}|${t.t}|${t.side}`));
    const baseKG = new Set(baseG.map((t) => `${t.pair}|${t.t}|${t.side}`));
    const droppedG = baseG.filter((t) => !keepG.has(`${t.pair}|${t.t}|${t.side}`));
    const addedG = candG.filter((t) => !baseKG.has(`${t.pair}|${t.t}|${t.side}`));
    const dsG = stats(droppedG), asG = stats(addedG);
    console.log(`dropped by ${bg.key}: ${dsG.n}t ${r3(dsG.netPerT)}/t (net ${(dsG.net >= 0 ? "+" : "")}${dsG.net.toFixed(1)}R) / added: ${asG.n}t ${r3(asG.netPerT)}/t (net ${(asG.net >= 0 ? "+" : "")}${asG.net.toFixed(1)}R)`);
  }
  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
