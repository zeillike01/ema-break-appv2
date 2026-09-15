/**
 * LAYER2 × GRIND-FIX — fixing the Jun/Jul bleed on the full stack.
 * (2026-09-13)
 *
 * Context: the full-stack surrogate (run-layer2-fullstack-lab.ts) is +17.9R
 * era but loses in the recovery-grind months: Jun −103.1R, Jul −105.8R
 * (Mar −31.8R marginal). This lab (a) autopsies the losing window, then
 * (b) pre-registers three candidate veto layers and measures each ON TOP of
 * the unchanged FULL stack.
 *
 * PASS A — autopsy of every FULL trade entering Jun 1 → Aug 1:
 *   side×BTC-regime, side×per-pair 75-verdict, MAE of losers vs winners,
 *   BTC 4h ATR%-zscore terciles (dead-tape check), UTC hour buckets,
 *   top-5 worst trades.
 *
 * PASS B — candidates (each an extra fail-open veto on tradeable candidates):
 *   DOWN-BLOCK : BTC regime "down" blocks BOTH sides (the side×regime leak).
 *   VOL-FLOOR  : BTC 4h ATR%(14) z vs trailing 30 bars < −0.5 → dead tape.
 *   FLAT-75    : per-pair 4h EMA75 slope |%| over 6 closed bars < 0.25.
 *   Arms: FULL (anchor) · +DOWN · +VOL · +FLAT · +DOWN+FLAT.
 *   Score = grind-window (Jun–Jul) repair AND Mar–May + Aug–Sep preservation,
 *   vetoed cohort poison, OOS direction.
 *   Anchor: FULL must reproduce 6450t · +17.9R · +0.003/t.
 *
 * Usage: bun run src/lib/run-layer2-grind-fix-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const T_JUN = Date.parse("2026-06-01T00:00:00Z"), T_AUG = Date.parse("2026-08-01T00:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;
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

interface Trade { pair: string; side: Side; t: number; exitTime: number; r: number; mae: number; mfe: number }

function exitBracket(kl: Kline[], start: number, entry: number, side: Side): { r: number; exitIdx: number; mae: number; mfe: number } {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  const stop = isLong ? entry - slD : entry + slD;
  let mae = 0, mfe = 0;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const adv = isLong ? (entry - b.low) / slD : (b.high - entry) / slD;
    const fav = isLong ? (b.high - entry) / slD : (entry - b.low) / slD;
    if (adv > mae) mae = adv;
    if (fav > mfe) mfe = fav;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE_RT_R, exitIdx: i, mae, mfe };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_RT_R, exitIdx: i, mae, mfe };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: run - FEE_RT_R, exitIdx: j, mae, mfe };
}

function signalAt(kl: Kline[], i: number, eF: number[], eS: number[], atr: number[], side: Side): boolean {
  const ef = eF[i], es = eS[i];
  if (!Number.isFinite(ef) || !Number.isFinite(es)) return false;
  if (side === "LONG" && !(ef > es)) return false;
  if (side === "SHORT" && !(ef < es)) return false;
  const last = kl[i].close;
  if (ef <= 0 || last <= 0) return false;
  const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
  if (stretch > STRETCH_MAX) return false;
  const pc = kl[i - 1]?.close;
  if (pc && Number.isFinite(atr[i]) && atr[i] > 0) {
    const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
    const atrPct = (atr[i] / kl[i].close) * 100;
    if (rangePct / atrPct > ATR_SPIKE_MULT && 16 - 28 < 8) return false;
  }
  return true;
}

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
  console.log(`════════ LAYER2 × GRIND-FIX — era 2026-03-01 → 2026-09-12 ════════\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[] }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
    if (p === "BTC") continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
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
    S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr, rsi: rsi7Wilder(closes) });
  }

  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[]; slope: number[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    const v: ("up" | "down" | "flat")[] = closes.map((c, i) => {
      const ev = e[i];
      if (!Number.isFinite(ev)) return "flat";
      return ev > c ? "down" : ev < c ? "up" : "flat";
    });
    const slope = e.map((ev, i) => {
      const b = e[i - 6];
      return Number.isFinite(ev) && Number.isFinite(b) && b > 0 ? (100 * (ev - b)) / b : NaN;
    });
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v, slope });
  }
  const lookup75 = (p: string, time: number): { v: "up" | "down" | "flat" | undefined; slope: number | undefined } => {
    const m = verdict75.get(p);
    if (!m) return { v: undefined, slope: undefined };
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? { v: m.v[best], slope: m.slope[best] } : { v: undefined, slope: undefined };
  };

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcRegimeAt = (time: number, th: number = BTC_REGIME_TH_PCT, lb: number = BTC_REGIME_LOOKBACK): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || best < lb) return undefined;
    const i = best;
    const now = btcE[i], before = btcE[i - lb];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > th ? "up" : s < -th ? "down" : "chop";
  };

  // BTC 4h ATR%(14) z-score vs trailing 30 closed bars (dead-tape detector).
  const tr4 = new Array<number>(btcKl.length).fill(NaN);
  for (let i = 1; i < btcKl.length; i++) {
    const pc = btcKl[i - 1].close;
    tr4[i] = Math.max(btcKl[i].high - btcKl[i].low, Math.abs(btcKl[i].high - pc), Math.abs(btcKl[i].low - pc));
  }
  const atr4 = new Array<number>(btcKl.length).fill(NaN);
  if (btcKl.length > 14) {
    let s = 0;
    for (let i = 1; i <= 14; i++) s += tr4[i];
    atr4[14] = s / 14;
    for (let i = 15; i < btcKl.length; i++) atr4[i] = (atr4[i - 1] * 13 + tr4[i]) / 14;
  }
  const atrPct4 = btcKl.map((k, i) => (Number.isFinite(atr4[i]) && k.close > 0 ? (atr4[i] / k.close) * 100 : NaN));
  const atrZAt = (time: number): number | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    const i = best;
    if (i < 31 || !Number.isFinite(atrPct4[i])) return undefined;
    const win = atrPct4.slice(i - 30, i).filter(Number.isFinite);
    if (win.length < 20) return undefined;
    const m = win.reduce((a, b) => a + b, 0) / win.length;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / (win.length - 1));
    return sd > 0 ? (atrPct4[i] - m) / sd : undefined;
  };

  const vt4h = new Map<string, Vt>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS));
  }
  let btc1h: Kline[] | undefined;
  try { btc1h = toK(await getCachedKlines("BTC", "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); } catch { /* */ }
  const vt1hBtc = btc1h && btc1h.length >= 120 ? advisorTimeline(btc1h, CFG_1H, ADV_1H_BARS) : undefined;
  console.log(`advisor timelines ready (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  const book = (
    cand: { down: boolean; downTh?: number; downLb?: number; vol: boolean; flat: boolean } | null,
  ): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const side: Side = eF[i] > eS[i] ? "LONG" : "SHORT";
        if (!signalAt(kl, i, eF, eS, atr, side)) continue;
        if (side === "LONG" && Number.isFinite(rsi[i]) && rsi[i] > RSI_MAX) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        let pass = true;
        // Shipped stack (unchanged): 75 → 4H advisor → 1H advisor → regime.
        const g = lookup75(p, t);
        if (g.v !== undefined && ((side === "LONG" && g.v === "down") || (side === "SHORT" && g.v === "up"))) pass = false;
        if (pass) {
          const v = advisorVetoForMode(lookupVt(vt4h.get(p), t), undefined, side, side === "LONG" ? 2 : 1, "pair");
          if (v.status === "veto") pass = false;
        }
        if (pass && vt1hBtc) {
          const v = advisorVetoForMode(undefined, lookupVt(vt1hBtc, t), side, side === "LONG" ? 3.5 : 2.5, "btc");
          if (v.status === "veto") pass = false;
        }
        if (pass) {
          const r = btcRegimeAt(t);
          if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up"))) pass = false;
        }
        // Candidate layers (each fail-open).
        if (pass && cand) {
          if (cand.down) {
            const r = btcRegimeAt(t, cand.downTh ?? BTC_REGIME_TH_PCT, cand.downLb ?? BTC_REGIME_LOOKBACK);
            if (r === "down") pass = false;
          }
          if (pass && cand.vol) {
            const z = atrZAt(t);
            if (z !== undefined && z < -0.5) pass = false;
          }
          if (pass && cand.flat) {
            const g = lookup75(p, t);
            if (g.slope !== undefined && Math.abs(g.slope) < 0.25) pass = false;
          }
        }
        if (!pass) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, mae: ex.mae, mfe: ex.mfe });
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

  // ── PASS A: autopsy ──
  const full = book(null);
  const fs = stats(full);
  console.log(`FULL anchor: ${fs.n}t · ${fs.net >= 0 ? "+" : ""}${fs.net.toFixed(1)}R · ${r3(fs.netPerT)}/t · WR ${fs.wr.toFixed(1)}% · DD ${fs.maxDD.toFixed(0)}R  (expect 6450t +17.9R +0.003/t)\n`);

  const grind = full.filter((t) => t.t >= T_JUN && t.t < T_AUG);
  const gs = stats(grind);
  console.log(`── PASS A · GRIND AUTOPSY (entries Jun 1 → Aug 1): ${gs.n}t · ${gs.net.toFixed(1)}R ──`);
  const btcRegCache = new Map<number, string>();
  const regOf = (t: number) => { let v = btcRegCache.get(t); if (!v) { v = btcRegimeAt(t) ?? "chop"; btcRegCache.set(t, v); } return v; };
  for (const r of ["up", "down", "chop"] as const) {
    for (const side of ["LONG", "SHORT"] as const) {
      const s = stats(grind.filter((t) => t.side === side && regOf(t.t) === r));
      console.log(`  ${side.padEnd(5)} ${r.padEnd(4)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  ${r3(s.netPerT)}/t  WR ${s.wr.toFixed(1)}%`);
    }
  }
  console.log(`  by pair-75 verdict:`);
  for (const v of ["up", "down", "flat"] as const) {
    for (const side of ["LONG", "SHORT"] as const) {
      const sel = grind.filter((t) => t.side === side && lookup75(t.pair, t.t).v === v);
      const s = stats(sel);
      if (s.n) console.log(`  ${side.padEnd(5)} 75=${v.padEnd(4)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  ${r3(s.netPerT)}/t`);
    }
  }
  const losers = grind.filter((t) => t.r <= 0), winners = grind.filter((t) => t.r > 0);
  const avg = (a: number[]) => (a.length ? a.reduce((x, v) => x + v, 0) / a.length : NaN);
  console.log(`  MAE: losers ${avg(losers.map((t) => t.mae)).toFixed(2)}R · winners ${avg(winners.map((t) => t.mae)).toFixed(2)}R   (era-wide: losers ${avg(full.filter((t) => t.r <= 0).map((t) => t.mae)).toFixed(2)}R · winners ${avg(full.filter((t) => t.r > 0).map((t) => t.mae)).toFixed(2)}R)`);
  console.log(`  grind ATR-z terciles (BTC 4h ATR% z at entry):`);
  const zt = grind.map((t) => ({ t, z: atrZAt(t.t) })).filter((x) => x.z !== undefined).sort((a, b) => a.z! - b.z!);
  for (let k = 0; k < 3; k++) {
    const part = zt.slice(Math.floor((k * zt.length) / 3), Math.floor(((k + 1) * zt.length) / 3));
    const keys = new Set(part.map((x) => `${x.t.pair}|${x.t.t}`));
    const sel = grind.filter((t) => keys.has(`${t.pair}|${t.t}`));
    const s = stats(sel);
    console.log(`    T${k + 1} z[${part[0]?.z?.toFixed(2)}…${part[part.length - 1]?.z?.toFixed(2)}] ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  ${r3(s.netPerT)}/t`);
  }
  console.log(`  grind hour buckets (UTC):`);
  for (let h = 0; h < 24; h += 6) {
    const sel = grind.filter((t) => { const hh = new Date(t.t).getUTCHours(); return hh >= h && hh < h + 6; });
    const s = stats(sel);
    console.log(`    ${String(h).padStart(2)}–${String(h + 5).padStart(2)}h  ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  ${r3(s.netPerT)}/t`);
  }
  console.log(`  top-5 grind worst:`);
  for (const t of [...grind].sort((a, b) => a.r - b.r).slice(0, 5)) {
    console.log(`    ${t.pair.padEnd(9)} ${t.side.padEnd(5)} ${new Date(t.t).toISOString().slice(0, 10)}  ${t.r.toFixed(2)}R  mae ${t.mae.toFixed(2)}R  mfe ${t.mfe.toFixed(2)}R  regime ${regOf(t.t)}  75 ${lookup75(t.pair, t.t).v}`);
  }

  // ── PASS B: candidates ──
  const ARMS: { name: string; c: { down: boolean; downTh?: number; downLb?: number; vol: boolean; flat: boolean } | null }[] = [
    { name: "FULL (anchor)", c: null },
    { name: "+DOWN-BLOCK", c: { down: true, vol: false, flat: false } },
    { name: "  DOWN th0.25", c: { down: true, downTh: 0.25, vol: false, flat: false } },
    { name: "  DOWN th0.75", c: { down: true, downTh: 0.75, vol: false, flat: false } },
    { name: "  DOWN 12b", c: { down: true, downLb: 12, vol: false, flat: false } },
    { name: "  DOWN 24b", c: { down: true, downLb: 24, vol: false, flat: false } },
    { name: "+VOL-FLOOR", c: { down: false, vol: true, flat: false } },
    { name: "+FLAT-75", c: { down: false, vol: false, flat: true } },
    { name: "+DOWN+FLAT", c: { down: true, vol: false, flat: true } },
  ];
  console.log(`\n── PASS B · CANDIDATES ON TOP OF FULL ──`);
  console.log(`arm            |    n   |  net R  |  net/t  |  Mar–May |  Jun–Jul |  Aug–Sep |   DD`);
  const books = new Map<string, Trade[]>();
  for (const a of ARMS) books.set(a.name, book(a.c));
  const fullKeys = new Set(full.map((t) => `${t.pair}|${t.t}|${t.side}`));
  for (const a of ARMS) {
    const tr = books.get(a.name)!;
    const s = stats(tr);
    console.log(`${a.name.padEnd(14)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R`);
  }
  console.log(`\ncandidate vetoed cohorts (FULL trades blocked):`);
  for (const a of ARMS.slice(1)) {
    const keep = new Set(books.get(a.name)!.map((t) => `${t.pair}|${t.t}|${t.side}`));
    const removed = full.filter((t) => !keep.has(`${t.pair}|${t.t}|${t.side}`));
    const s = stats(removed);
    let extra = "";
    if (a.name === "+DOWN-BLOCK") {
      const byDay = new Map<string, number>();
      for (const t of removed) { const d = new Date(t.t).toISOString().slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + t.r); }
      const ds = [...byDay.values()];
      const m = ds.reduce((x, v) => x + v, 0) / ds.length;
      const sd = Math.sqrt(ds.reduce((x, v) => x + (v - m) ** 2, 0) / (ds.length - 1));
      const tstat = sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
      extra = `  null t = ${Number.isFinite(tstat) ? tstat.toFixed(2) : "—"}`;
    }
    console.log(`  ${a.name.padEnd(14)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  avg ${r3(s.netPerT)}/t  WR ${s.wr.toFixed(1)}%${extra}`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
