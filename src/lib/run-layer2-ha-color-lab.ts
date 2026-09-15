/**
 * LAYER2 × HA-COLOR — 15m Heikin-Ashi color-agreement veto on the shipped stack.
 * (2026-09-14, pre-registered)
 *
 * Hypothesis: HA candles filter chop — same-color runs in trends, rapid flips
 * in chop. Blocking entries whose direction disagrees with the last closed 15m
 * HA color could remove poison flips. RISK (stated in advance): HA color is
 * heavily correlated with the EMA 7/30 gate already inside the trigger, so the
 * marginal cohort may be empty or harmless — the SmartVol lesson.
 *
 * HA is a state detector ONLY (never price levels): gate = last CLOSED 15m HA
 * candle color must agree with the trade side. Causal — HA(i) needs only bar
 * i (and i−1 for the open chain), both closed at t = closeTime. Fail-open.
 *
 * Arms (each ON TOP of the unchanged shipped stack):
 *   FULL+DOWN (shipped anchor) · +HA1 (1-bar agreement) · +HA2 (2-bar).
 * Rails copied bit-for-bit from run-layer2-grind-fix-lab.ts; the pre-DOWN
 * FULL anchor must reproduce 6450t · +17.9R · +0.003/t to prove it.
 *
 * Usage: bun run src/lib/run-layer2-ha-color-lab.ts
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
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorRsiDivFast: 5, advisorRsiDivSlow: 14,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0, advisorSmartVolFast: 12, advisorSmartVolSlow: 26, advisorSmartVolSignal: 9,
  advisorTfLabel: "4H",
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

interface Trade { pair: string; side: Side; t: number; exitTime: number; r: number; mae: number; mfe: number; haAgree?: boolean; haAgree2?: boolean }

/** Wilder RSI(7) on closes. */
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

/** Fixed bracket exit, SL-first tie inside a bar — bit-for-bit from the grind lab. */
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
  console.log(`════════ LAYER2 × HA-COLOR — era 2026-03-01 → 2026-09-12 ════════\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[]; haO: number[]; haC: number[] }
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
    // Heikin-Ashi series (state detector only): haC=(O+H+L+C)/4, haOpen chains.
    const haC = kl.map((k) => (k.open + k.high + k.low + k.close) / 4);
    const haO = new Array<number>(kl.length).fill(NaN);
    haO[0] = (kl[0].open + kl[0].close) / 2;
    for (let i = 1; i < kl.length; i++) haO[i] = (haO[i - 1] + haC[i - 1]) / 2;
    S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr, rsi: rsi7Wilder(closes), haO, haC });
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
    cand: { down: boolean; ha1: boolean; ha2: boolean; ha1inv?: boolean; ha2inv?: boolean } | null,
  ): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi, haO, haC } = pc;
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
        // Shipped stack (unchanged): 75 → 4H advisor → 1H advisor → regime (+DOWN-BLOCK).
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
          if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up") || (cand?.down && r === "down"))) pass = false;
        }
        // Candidate layer: 15m HA color agreement (state only, fail-open).
        // ha1/ha2 = require agreement; ha1inv/ha2inv = require DISagreement
        // (the "inverse gate": keep only counter-HA trades).
        if (pass && cand && (cand.ha1 || cand.ha2 || cand.ha1inv || cand.ha2inv)) {
          const green = (j: number): boolean | undefined =>
            j >= 0 && Number.isFinite(haO[j]) && Number.isFinite(haC[j]) ? haC[j] > haO[j] : undefined;
          const c0 = green(i);
          const agree1 = c0 === undefined ? undefined : side === "LONG" ? c0 : !c0;
          if (cand.ha1 && agree1 === false) pass = false;
          if (pass && cand.ha1inv && agree1 === true) pass = false;
          const c1 = green(i - 1);
          const agree2 = c0 === undefined || c1 === undefined ? undefined : (side === "LONG" ? c0 && c1 : !c0 && !c1);
          if (pass && cand.ha2 && agree2 === false) pass = false;
          if (pass && cand.ha2inv && agree2 === true) pass = false;
        }
        if (!pass) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        // Stamp HA agreement for the static (path-free) split of the anchor.
        const g0 = Number.isFinite(haO[i]) && Number.isFinite(haC[i]) ? haC[i] > haO[i] : undefined;
        const g1 = i > 0 && Number.isFinite(haO[i - 1]) && Number.isFinite(haC[i - 1]) ? haC[i - 1] > haO[i - 1] : undefined;
        out.push({
          pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, mae: ex.mae, mfe: ex.mfe,
          haAgree: g0 === undefined ? undefined : side === "LONG" ? g0 : !g0,
          haAgree2: g0 === undefined || g1 === undefined ? undefined : side === "LONG" ? g0 && g1 : !g0 && !g1,
        });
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

  // ── Anchors ──
  const preDown = book(null);
  const ps = stats(preDown);
  const preOk = ps.n === 6450 && Math.abs(ps.net - 17.9) < 0.05 && Math.abs(ps.netPerT - 0.003) < 0.0005;
  console.log(`pre-DOWN anchor: ${ps.n}t · ${ps.net >= 0 ? "+" : ""}${ps.net.toFixed(1)}R · ${r3(ps.netPerT)}/t  ${preOk ? "✓ bit-parity (6450t +17.9R)" : "✗ PARITY FAILED"}`);
  if (!preOk) { console.log("PARITY FAILED — aborting."); return; }

  const anchor = book({ down: true, ha1: false, ha2: false });
  const as = stats(anchor);
  console.log(`FULL+DOWN (shipped): ${as.n}t · ${as.net >= 0 ? "+" : ""}${as.net.toFixed(1)}R · ${r3(as.netPerT)}/t · WR ${as.wr.toFixed(1)}% · DD ${as.maxDD.toFixed(0)}R  (grind-lab arm: ~+156.3R)\n`);

  // ── Arms ──
  const ARMS: { name: string; c: { down: boolean; ha1: boolean; ha2: boolean; ha1inv?: boolean; ha2inv?: boolean } | null }[] = [
    { name: "FULL+DOWN", c: { down: true, ha1: false, ha2: false } },
    { name: "+HA1 (1-bar)", c: { down: true, ha1: true, ha2: false } },
    { name: "+HA2 (2-bar)", c: { down: true, ha1: false, ha2: true } },
    { name: "INV-HA1 only", c: { down: true, ha1: false, ha2: false, ha1inv: true } },
    { name: "INV-HA2 only", c: { down: true, ha1: false, ha2: false, ha2inv: true } },
  ];
  console.log(`── ARMS · HA color agreement on the shipped stack ──`);
  console.log(`arm           |    n   |  net R  |  net/t  |  Mar–May |  Jun–Jul |  Aug–Sep |   DD`);
  const books = new Map<string, Trade[]>();
  for (const a of ARMS) books.set(a.name, book(a.c));
  for (const a of ARMS) {
    const tr = books.get(a.name)!;
    const s = stats(tr);
    console.log(`${a.name.padEnd(13)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${winNet(tr, ERA_START, T_JUN).toFixed(1).padStart(8)} | ${winNet(tr, T_JUN, T_AUG).toFixed(1).padStart(8)} | ${winNet(tr, T_AUG, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R`);
  }

  console.log(`\nHA vetoed cohorts (FULL+DOWN trades blocked):`);
  const anchorKeys = new Set(anchor.map((t) => `${t.pair}|${t.t}|${t.side}`));
  for (const a of ARMS.slice(1)) {
    const keep = new Set(books.get(a.name)!.map((t) => `${t.pair}|${t.t}|${t.side}`));
    const removed = anchor.filter((t) => !keep.has(`${t.pair}|${t.t}|${t.side}`));
    const s = stats(removed);
    // Day-clustered paired null on the vetoed cohort.
    const byDay = new Map<string, number>();
    for (const t of removed) { const d = new Date(t.t).toISOString().slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + t.r); }
    const ds = [...byDay.values()];
    const m = ds.reduce((x, v) => x + v, 0) / ds.length;
    const sd = Math.sqrt(ds.reduce((x, v) => x + (v - m) ** 2, 0) / (ds.length - 1));
    const tstat = sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
    console.log(`  ${a.name.padEnd(13)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  avg ${r3(s.netPerT)}/t  WR ${s.wr.toFixed(1)}%  null t = ${Number.isFinite(tstat) ? tstat.toFixed(2) : "—"}`);
  }

  // ── Static split of the anchor path (no path dependence — the clean read):
  // expectancy of HA-agreeing vs counter-HA trades, as actually taken. ──
  console.log(`\nstatic split of the SHIPPED book by HA color at entry (path-free):`);
  for (const [label, pick] of [["agree (green-L/red-S)", (t: Trade) => t.haAgree === true], ["counter-HA", (t: Trade) => t.haAgree === false], ["no HA data", (t: Trade) => t.haAgree === undefined]] as const) {
    const s = stats(anchor.filter(pick));
    console.log(`  ${label.padEnd(20)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  avg ${r3(s.netPerT)}/t  WR ${s.wr.toFixed(1)}%`);
  }
  for (const [label, pick] of [["2-bar agree", (t: Trade) => t.haAgree2 === true], ["2-bar counter", (t: Trade) => t.haAgree2 === false]] as const) {
    const s = stats(anchor.filter(pick));
    console.log(`  ${label.padEnd(20)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  avg ${r3(s.netPerT)}/t  WR ${s.wr.toFixed(1)}%`);
  }

  // Side split of the HA1 vetoed cohort — is it symmetric or one-sided?
  const keep1 = new Set(books.get("+HA1 (1-bar)")!.map((t) => `${t.pair}|${t.t}|${t.side}`));
  const rem1 = anchor.filter((t) => !keep1.has(`${t.pair}|${t.t}|${t.side}`));
  for (const side of ["LONG", "SHORT"] as const) {
    const s = stats(rem1.filter((t) => t.side === side));
    console.log(`  HA1 cohort ${side.padEnd(5)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  avg ${r3(s.netPerT)}/t`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
