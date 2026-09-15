/**
 * LAYER2 × FULL STACK — every shipped layer on layer2's own surrogate stream.
 * (2026-09-13)
 *
 * The live paper row, gated in the engine's exact order:
 *   1. 4H advisor  — mode "pair", L2/S1, age 4, MACD(6/14/10) w1,
 *                    StochRSI(14/14/3/3) %D, RSI-Div(5/14, open) w1.
 *                    Metrics = evaluateAdvisor over the LAST 400 closed 4H
 *                    bars (the tick's fetch size), refreshed at every 4H close.
 *   2. 1H advisor  — mode "btc", L3.5/S2.5, age 12, MACD w0.5,
 *                    StochRSI(8/8/3/3) %D, SmartVol w0, RSI-Div w0.
 *                    Metrics = evaluateAdvisor over the LAST 720 closed 1H
 *                    bars of BTC (the tick's fetch size), refreshed hourly.
 *   3. BTC regime  — emaSeeded EMA75 slope, 18 closed 4h bars, ±0.5%:
 *                    block LONG in chop, SHORT in up. Fail-open.
 *   4. Per-pair 4h EMA75 HTF gate — emaSmaSeeded, fail-open.
 *   (L1 flow/spread min-score terms remain unmodelable offline — stated.)
 *
 * ARMS isolate each layer's marginal value on the FULL stack:
 *   FULL · FULL−regime · FULL−1H · FULL−4H · FULL−75 · 75+regime · BASE(75).
 * Every arm below FULL prints its removed cohort (what that layer amputates).
 *
 * Stream/brackets: run-layer2-btc-regime-gate-lab.ts copied exactly —
 * EMA 7/30 core, SL 1.5% / TP 2.5% both sides, fee 0.04R, cooldown 1h,
 * per-pair single position, MAX_HOLD 400 bars, evolving universe.
 *
 * Usage: bun run src/lib/run-layer2-fullstack-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type StoredAdvisorMetrics,
} from "./htf-advisor";

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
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
const DAY_MS = 86_400_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;

/** The paper row's 4H advisor config (read back from Convex 2026-09-13). */
const CFG_4H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorLongThreshold: 2,
  advisorShortThreshold: 1,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorRsiDivFast: 5, advisorRsiDivSlow: 14, // source default "open"
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;

/** The paper row's 1H advisor layer (1h-isolated knobs; shared otherwise). */
const CFG_1H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 12,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorLongThreshold: 3.5,
  advisorShortThreshold: 2.5,
  advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 0, // 1H isolation: weight 0 = off
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;

const toStored = (s: NonNullable<ReturnType<typeof evaluateAdvisor>>): StoredAdvisorMetrics => ({
  longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
  shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
});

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

/** layer2 kline-core signal on the bar closing at index i (LIVE row: 7/30). */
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

/** Wilder RSI(7), full closed series (engine-parity). */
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

/** Verdict timeline: one stored advisor row per closed HTF bar. */
interface Vt { t: number[]; m: (StoredAdvisorMetrics | undefined)[] }

/** evaluateAdvisor over the last `win` closed bars ending at each bar i. */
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
  console.log(`════════ LAYER2 × FULL STACK — era 2026-03-01 → 2026-09-12 ════════`);
  console.log(`EMA 7/30 · SL 1.5% · TP 2.5% both sides · fee 0.04R · layers: 75 + 4H-adv + 1H-adv + regime\\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // Per-pair 15m precompute.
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

  // Per-pair 4h EMA75 verdicts (live path: emaSmaSeeded).
  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    const v: ("up" | "down" | "flat")[] = closes.map((c, i) => {
      const ev = e[i];
      if (!Number.isFinite(ev)) return "flat";
      return ev > c ? "down" : ev < c ? "up" : "flat";
    });
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v });
  }
  const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = verdict75.get(p);
    if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };

  // BTC regime series (wired-gate parity: emaSeeded), threshold/lookback per arm.
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcRegimeAt = (time: number, th: number, lb: number): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return undefined;
    const i = best;
    if (i < lb) return undefined;
    const now = btcE[i], before = btcE[i - lb];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > th ? "up" : s < -th ? "down" : "chop";
  };

  // 4H advisor timelines (live parity: 400-bar rolling windows, refreshed at
  // every 4H close — the tick's shape). Mode "pair": only the pair's own row
  // is consulted, so BTC 4H is not needed.
  const vt4h = new Map<string, Vt>();
  let evals4h = 0, undef4h = 0;
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const v = advisorTimeline(kl, CFG_4H, ADV_4H_BARS);
    for (const x of v.m) { if (x) evals4h++; else undef4h++; }
    vt4h.set(p, v);
  }

  // 1H advisor timeline: BTC only (mode "btc" consults BTC's row alone).
  let btc1h: Kline[] | undefined;
  try { btc1h = toK(await getCachedKlines("BTC", "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); } catch { /* */ }
  let vt1hBtc: Vt | undefined;
  let evals1h = 0, undef1h = 0;
  if (btc1h && btc1h.length >= 120) {
    vt1hBtc = advisorTimeline(btc1h, CFG_1H, ADV_1H_BARS);
    for (const x of vt1hBtc.m) { if (x) evals1h++; else undef1h++; }
  }
  console.log(`advisor timelines: 4H defined ${evals4h}/${evals4h + undef4h} · BTC 1H defined ${evals1h}/${evals1h + undef1h} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  interface Layers { u75: boolean; a4: boolean; a1: boolean; rg: boolean }
  interface Arm { name: string; L: Layers }
  const ARMS: Arm[] = [
    { name: "BASE 75 (context)", L: { u75: true, a4: false, a1: false, rg: false } },
    { name: "FULL−regime", L: { u75: true, a4: true, a1: true, rg: false } },
    { name: "FULL−1H", L: { u75: true, a4: true, a1: false, rg: true } },
    { name: "FULL−4H", L: { u75: true, a4: false, a1: true, rg: true } },
    { name: "FULL−75", L: { u75: false, a4: true, a1: true, rg: true } },
    { name: "75+regime", L: { u75: true, a4: false, a1: false, rg: true } },
    { name: "FULL STACK", L: { u75: true, a4: true, a1: true, rg: true } },
  ];

  const book = (arm: Arm): { trades: Trade[]; veto: { adv4h: number; adv1h: number; regime: number; ema75: number } } => {
    const vetoCount = { adv4h: 0, adv1h: 0, regime: 0, ema75: 0 };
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
        // Engine gate order for a tradeable candidate: EMA75 → 4H advisor →
        // 1H advisor → regime. Each fails open (missing verdict = no block).
        let pass = true;
        if (arm.L.u75) {
          const v = lookup75(p, t);
          if (v !== undefined) {
            if ((side === "LONG" && v === "down") || (side === "SHORT" && v === "up")) { pass = false; vetoCount.ema75++; }
          }
        }
        if (pass && arm.L.a4) {
          const st = lookupVt(vt4h.get(p), t);
          const v = advisorVetoForMode(st, undefined, side, side === "LONG" ? 2 : 1, "pair");
          if (v.status === "veto") { pass = false; vetoCount.adv4h++; }
        }
        if (pass && arm.L.a1 && vt1hBtc) {
          const st = lookupVt(vt1hBtc, t);
          const v = advisorVetoForMode(undefined, st, side, side === "LONG" ? 3.5 : 2.5, "btc");
          if (v.status === "veto") { pass = false; vetoCount.adv1h++; }
        }
        if (pass && arm.L.rg) {
          const r = btcRegimeAt(t, BTC_REGIME_TH_PCT, BTC_REGIME_LOOKBACK);
          if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up"))) { pass = false; vetoCount.regime++; }
        }
        if (!pass) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return { trades: out, veto: vetoCount };
  };

  const stats = (ts: Trade[]) => {
    const n = ts.length || 1;
    const net = ts.reduce((a, t) => a + t.r, 0);
    const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    return { n: ts.length, net, netPerT: net / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n, maxDD: dd };
  };
  const mean = (a: Trade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);

  const books = new Map<string, Trade[]>();
  const vetoes = new Map<string, { adv4h: number; adv1h: number; regime: number; ema75: number }>();
  for (const a of ARMS) { const r = book(a); books.set(a.name, r.trades); vetoes.set(a.name, r.veto); }
  const full = books.get("FULL STACK")!;
  const fs = stats(full);

  console.log(`\\nFULL STACK: ${fs.n}t · net ${fs.net >= 0 ? "+" : ""}${fs.net.toFixed(1)}R · ${r3(fs.netPerT)}/t · WR ${fs.wr.toFixed(1)}% · DD ${fs.maxDD.toFixed(0)}R`);
  const fv = vetoes.get("FULL STACK")!;
  console.log(`candidate-bar vetoes (FULL arm): 75=${fv.ema75} · 4H-adv=${fv.adv4h} · 1H-adv=${fv.adv1h} · regime=${fv.regime}`);

  console.log(`arm                |    n   |  net R  |  net/t  | Δ vs FULL |  WR  |  maxDD |  OOS   |   IS`);
  for (const a of ARMS) {
    const tr = books.get(a.name)!;
    const s = stats(tr);
    const oos = tr.filter((t) => t.t < IS_START), is = tr.filter((t) => t.t >= IS_START);
    console.log(`${a.name.padEnd(18)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${r3(s.netPerT - fs.netPerT).padStart(9)} | ${s.wr.toFixed(0).padStart(3)}% | ${s.maxDD.toFixed(0).padStart(5)}R | ${r3(mean(oos))} | ${r3(mean(is))}`);
  }

  // Day-clustered null on the FULL arm (same placebo as the prior labs).
  {
    const daySum = new Map<string, number>();
    const strata = new Map<string, Trade[]>();
    for (const t of full) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const arr = strata.get(k) ?? []; arr.push(t); strata.set(k, arr); }
    for (const [, arr] of strata) {
      if (arr.length < 2) continue;
      const m0 = arr.reduce((x, v) => x + v.r, 0) / arr.length;
      for (const t of arr) { const day = new Date(t.t).toISOString().slice(0, 10); daySum.set(day, (daySum.get(day) ?? 0) + (t.r - m0)); }
    }
    const ds = [...daySum.values()];
    let nullT = NaN;
    if (ds.length >= 2) {
      const m = ds.reduce((x, v) => x + v, 0) / ds.length;
      const sd = Math.sqrt(ds.reduce((x, v) => x + (v - m) ** 2, 0) / (ds.length - 1));
      nullT = sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
    }
    console.log(`\\nFULL null (day-clustered): t = ${Number.isFinite(nullT) ? nullT.toFixed(2) : "—"}`);
  }

  // Per-layer cohorts: layer X vetoes trades that FULL−X takes and FULL
  // doesn't (path-dependence can add a few artifact trades on both sides;
  // the dominant set is the vetoed cohort).
  console.log(`\nper-layer vetoed cohorts (trades FULL−X takes that FULL blocks):`);
  const key = (t: Trade) => `${t.pair}|${t.t}|${t.side}`;
  const fullKeys = new Set(full.map(key));
  for (const name of ["FULL−regime", "FULL−1H", "FULL−4H", "FULL−75"]) {
    const removed = books.get(name)!.filter((t) => !fullKeys.has(key(t)));
    const s = stats(removed);
    console.log(`  ${name.replace("FULL−", "veto by ").padEnd(14)} ${String(s.n).padStart(5)}t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(7)}R  avg ${r3(s.netPerT)}/t  WR ${s.wr.toFixed(1)}%`);
  }

  // FULL month + side×regime breakdowns.
  const months = new Map<string, Trade[]>();
  for (const t of full) { const m = new Date(t.t).toISOString().slice(0, 7); const arr = months.get(m) ?? []; arr.push(t); months.set(m, arr); }
  console.log("\\nFULL STACK by month:");
  for (const m of [...months.keys()].sort()) {
    const s = stats(months.get(m)!);
    console.log(`  ${m}  ${String(s.n).padStart(4)}t  ${r3(s.netPerT).padStart(8)}/t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(6)}R`);
  }
  const rg: Record<string, Trade[]> = { up: [], down: [], chop: [] };
  for (const t of full) { const r = btcRegimeAt(t.t, BTC_REGIME_TH_PCT, BTC_REGIME_LOOKBACK) ?? "chop"; rg[r].push(t); }
  console.log("FULL STACK side×regime:");
  for (const r of ["up", "down", "chop"] as const) {
    for (const side of ["LONG", "SHORT"] as const) {
      const s = stats(rg[r].filter((t) => t.side === side));
      console.log(`  ${side.padEnd(5)} ${r.padEnd(4)} ${String(s.n).padStart(5)}t  ${r3(s.netPerT).padStart(8)}/t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(6)}R  WR ${s.wr.toFixed(1)}%`);
    }
  }

  console.log(`\\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
