/**
 * RSI-DIV(OPEN) × 15m — relationship study + strategy arms. (2026-09-14)
 *
 * The user's TradingView panel: div = RSI_fast(5) − RSI_slow(14), source =
 * OPEN, on the 15m — plotted around zero, green when positive, red negative,
 * over an EMA ribbon (7/30/50/200) + volume. This lab (a) measures how that
 * oscillator relates to price action, then (b) pre-registers trigger arms
 * built on the picture: ribbon-aligned entry on a div zero-cross, volume
 * confirm, and the shipped HTF wrapper (4h EMA75 + 4H/1H advisors + BTC
 * regime + DOWN-block).
 *
 * Open-source property to verify: div(open) at bar i is known the moment bar
 * i opens (no repaint within the bar) — measure how much information it
 * carries vs div(close) lagged one bar (the closed-bars-only equivalent).
 *
 * Rails: bit-for-bit from run-layer2-grind-fix-lab.ts (same data, costs,
 * brackets, advisors, regime, DOWN-block, 400-bar hold, 60-min cooldown).
 * Usage: bun run src/lib/run-rsidiv-open-15m-strategy-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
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
const SEP11_25 = LAYER1_PAIRS;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p);
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");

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
  console.log(`════════ RSI-DIV(OPEN) 15m — era 2026-03-01 → 2026-09-12 ════════\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // Per-pair series: EMAs (7/30/50 ribbon), div(open) = RSI5(open)−RSI14(open),
  // div(close) for the lead/lag check, volume SMA20.
  interface PC {
    kl: Kline[]; e7: number[]; e30: number[]; e50: number[];
    divO: number[]; divC: number[]; volSma: number[];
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
    S.set(p, {
      kl,
      e7: ema(closes, 7), e30: ema(closes, 30), e50: ema(closes, 50),
      divO: r5o.map((v, i) => v - r14o[i]),
      divC: r5c.map((v, i) => v - r14c[i]),
      volSma,
    });
  }

  // ── PASS A: relationship of div(open) to price action ──
  console.log(`\n── PASS A · div(open) ↔ price action (all pairs, all era bars) ──`);
  // A1. forward returns conditioned on the div state at the last CLOSED bar.
  const buckets: Record<string, { n: number; fwd: number[]; up: number }> = {};
  const bk = (v: number): string =>
    v <= -25 ? "≤−25 (deep red)" : v <= -10 ? "−25…−10" : v < 0 ? "−10…0" : v < 10 ? "0…10" : v < 25 ? "10…25" : "≥25 (deep green)";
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
  for (const key of ["≤−25 (deep red)", "−25…−10", "−10…0", "0…10", "10…25", "≥25 (deep green)"]) {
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
  console.log(`  cross UP    ${String(cross.upN).padStart(6)}×  fwd ${cross.upN ? (cross.upFwd / cross.upN >= 0 ? "+" : "") + (cross.upFwd / cross.upN).toFixed(3) : "—"}%  P(fwd>0) ${cross.upN ? ((100 * cross.upWin) / cross.upN).toFixed(1) : "—"}%`);
  console.log(`  cross DOWN  ${String(cross.dnN).padStart(6)}×  fwd ${cross.dnN ? (cross.dnFwd / cross.dnN >= 0 ? "+" : "") + (cross.dnFwd / cross.dnN).toFixed(3) : "—"}%  P(fwd<0) ${cross.dnN ? ((100 * cross.dnWin) / cross.dnN).toFixed(1) : "—"}%`);

  // A3. open-vs-close source: is div(open,i) ≈ div(close,i−1)? (info-shift check)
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
  console.log(`\nopen-vs-close source: corr(div_open[i], div_close[i−1]) avg = ${(corrSum / nPair).toFixed(3)} · sign-match ${(100 * lag1Same) / lag1N}%  → open source ≈ one-bar-earlier information, known at bar OPEN (no intra-bar repaint).`);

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
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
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
  console.log(`arm             |    n   |  net R  |  net/t  |   WR   |  Mar–May |  Jun–Jul |  Aug–Sep |   DD   | null t | OOS/IS`);
  for (const a of ARMS) {
    const tr = book(a.htf, a.vol);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${a.name.padEnd(15)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "—").padStart(6)} | ${r3(is)}→${r3(oos)}`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
