#!/usr/bin/env bun
/**
 * SCORE REFINE LAB — 3 MONTHS  (`bun run lab:scorerefine`)
 *
 * THE ASK (user, 2026-09-26): try the ADX/DI and session-VWAP ingredients as an
 * ADDITION TO THE SCORING SYSTEM first, then backtest with the full stack —
 * all gates and advisors — and only if they add value, wire them into scoring.
 * The book itself is not touched; this is a lab measurement.
 *
 * WHAT "ADDED TO SCORING" MEANS HERE. `computeLayer2Signal` decides sides with
 * the EMA structure (+16/−10), and the hard trend gate makes the margin
 * comparison a dead knob (measured: MIN_GAP_OBSERVED_FLOOR 2.03, median ~35).
 * A score term can therefore only matter the way thresholds matter everywhere
 * else in this repo: as a MINIMUM REFINED SCORE an entry must reach. So each
 * arm below refines the kline-derivable part of the layer2 score —
 *
 *   refined(side) = 16 (EMA structure, the trend gate guarantees agreement)
 *                 + 6 (EMA gap > 0.02%, when present)
 *                 + ADX/DI term   (the pasted ±20 convention, signed to side)
 *                 + session-VWAP term (the pasted ±20/±12/±6 convention)
 *
 * and deletes entries whose REFINED score for their side is below a cutoff,
 * ON TOP of the full live stack:
 *
 *   L0 spec        EMA50 break + HL/LH, 4H EMA75, confirmLag, costs, R-lock 1.5/0.25/6
 *   L1 h4gates     vol climax / big pullback / dead pullback / RSI7 heat 80
 *   L2 advisor     4H divergence+exhaustion, mode both, thr L2/S1
 *   L3 trend       EMA5 vs EMA20 hard gate, ties block
 *   L4 stretch     1.5% from EMA5
 *   L5 rsiWick     RSI(7) > 78 longs
 *
 * NOT reconstructible (no historical L1 order book): book/flow terms, funding,
 * spread. Held constant across arms — the score terms are the only variable.
 *
 * CAUSALITY: ADX and session VWAP read the signal candle and earlier only, the
 * same convention the L3/L4/L5 layers use (signal bar is the newest CLOSED bar).
 * Session VWAP resets at the UTC day boundary (offset 0, as pasted).
 *
 * DISCIPLINE: 6 cells (2 terms × cutoffs 40/55/70) → FDR bar |t| ≥ √(2 ln 6) ≈
 * 1.89 on the blocked−kept paired-day diff; both chronological halves reported;
 * re-simulated (entryVeto) so blocked candidates free their slot; and a
 * matched-random-deletion control on the strongest cell. Anchors: L0 must
 * reproduce lab:ema200's 1618t/+49.100R, L1 must reproduce gate3m ALL-ON
 * 1384t/+46.944R — if either fails, the stack below is not the audited stack.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import {
  advisorVetoForMode,
  evaluateAdvisor,
  rsiSeries,
  type StoredAdvisorMetrics,
} from "./htf-advisor";
import {
  extAtrApprox,
  h4GateBlocks,
  h4ShadowFromKlines,
  rsi7FromCloses,
  type H4GateCfg,
} from "./h4-shadow";
import { computeAtrPct } from "./mexc/indicators";
import { adxAtLast, sessionVwap } from "./adx-vwap";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const H = 3_600_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 700;
const ADV_WINDOW = 400;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;
const OUT = path.join(process.cwd(), "data", "lab", "score-refine-3month.json");

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
};

const H4_CFG: H4GateCfg = {
  h4VolClimaxBlock: true,
  h4PullbackBigBlock: true,
  h4PullbackDeadBlock: true,
  rsiHeatMax: 80,
};

const ADVISOR_CFG_4H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdWeight: 1,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const ADV_THR_LONG = 2;
const ADV_THR_SHORT = 1;

const MAX_STRETCH_PCT = 1.5;
const MAX_RSI_LONG = 78;
const EMA_FAST = 5;
const EMA_SLOW = 20;
const EXT_ATR_EMA = 21;
const EMA_GAP_PCT = 0.02;

/** Score-term cells: which term is added, and the refined-score cutoff. */
type TermId = "adx" | "vwap";
const CELLS: { term: TermId; cutoff: number }[] = [
  { term: "adx", cutoff: 40 },
  { term: "adx", cutoff: 55 },
  { term: "adx", cutoff: 70 },
  { term: "vwap", cutoff: 40 },
  { term: "vwap", cutoff: 55 },
  { term: "vwap", cutoff: 70 },
];
const FDR_BAR = Math.sqrt(2 * Math.log(CELLS.length));

/** The pasted scorer's ADX/DI term, signed to the entry side. */
function adxTerm(
  side: "LONG" | "SHORT",
  a: { adx: number; diPlus: number; diMinus: number } | null,
): number {
  if (!a) return 0; // fail neutral: no reading, no points (the warmup contract)
  const withTrend = side === "LONG" ? a.diPlus > a.diMinus : a.diMinus > a.diPlus;
  if (a.adx >= 25 && withTrend) return 20;
  if (a.adx >= 20 && withTrend) return 12;
  if (a.adx >= 25 && !withTrend) return -10; // atqConflict
  if (a.adx < 18) return side === "LONG" ? -5 : 5; // pasted chop bands
  return 0;
}

/** The pasted scorer's session-VWAP term, signed to the entry side. */
function vwapTerm(
  side: "LONG" | "SHORT",
  vwap: number,
  emaMid: number,
  volSurge: boolean,
): number {
  const bullish = side === "LONG";
  const vwapAbove = vwap > emaMid;
  if (bullish && vwapAbove) return volSurge ? 20 : 12;
  if (bullish && !vwapAbove) return volSurge ? -12 : -6;
  if (!bullish && !vwapAbove) return volSurge ? -20 : -12;
  return volSurge ? 12 : 6; // bear cross with VWAP reclaimed → pasted reversal warning
}

type Side = "LONG" | "SHORT";
type Row = {
  pair: string;
  side: Side;
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
  sigTime: number;
};
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number };

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN };
  let cum = 0, peak = 0, maxDDr = 0, gp = 0, gl = 0, wins = 0, net = 0;
  for (const t of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += t.r;
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
    if (t.r > 0) { wins++; gp += t.r; } else if (t.r < 0) gl -= t.r;
  }
  return { n, wr: (wins / n) * 100, net, netPerT: net / n, maxDDr, pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN };
}

function pairedDayDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number; better: number } {
  const mean = (rows: Row[]) => {
    const m = new Map<number, { sum: number; n: number }>();
    for (const t of rows) { const x = m.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; m.set(t.day, x); }
    return m;
  };
  const A = mean(a), B = mean(b), diffs: number[] = [];
  let better = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    const da = x.sum / x.n, db = y.sum / y.n;
    diffs.push(da - db);
    if (da > db) better++;
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0, better: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, better };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : "—");
const line = (label: string, s: Stats) =>
  `${label.padEnd(24)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)}`;

function toK(bars: Awaited<ReturnType<typeof getCachedKlines>>): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function advisorLookup(kl: Kline[], cfg: typeof ADVISOR_CFG_4H) {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (st) {
      m.set(st.barTime, {
        longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons,
        shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons,
      });
    }
  }
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number): StoredAdvisorMetrics | undefined => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid]! <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]!) : undefined;
  };
}

type PairData = {
  k15: Kline[];
  k4h: Kline[];
  ema5: number[];
  ema20: number[];
  emaExt: number[];
  rsi7: number[];
  vwap: number[];
  volSma: number[];
};

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ SCORE REFINE · ADX/DI + SESSION VWAP AS SCORE TERMS · FULL STACK · 3 MONTHS ═══");
  console.log(`window : ${new Date(WINDOW_START).toISOString().slice(0, 10)} → ${new Date(WINDOW_END).toISOString().slice(0, 10)}`);
  console.log(`stack  : L0 spec → H4 gates → 4H advisor (both, L2/S1) → EMA5/20 trend → stretch 1.5% → RSI7 wick 78`);
  console.log(`score  : refined = 16 (EMA struct) + 6 (gap) + [ADX/DI ±20] + [sessionVWAP ±20/12/6]`);
  console.log(`cells  : ${CELLS.map((c) => `${c.term}@${c.cutoff}`).join(" · ")} → FDR bar |t| ≥ ${num(FDR_BAR)}`);
  console.log(`test   : blocked−kept paired-day t per cell · both halves · re-sim refill · random-deletion control\n`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * H;
  const since4hAdv = WINDOW_START - ADV_WINDOW * 4 * H;
  const data = new Map<string, PairData>();
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < WARMUP_15M_BARS + 96 || k4h.length < 90) { skipped++; continue; }
      const closes = k15.map((k) => k.close);
      const volumes = k15.map((k) => k.volume);
      const volSma: number[] = new Array(volumes.length).fill(NaN);
      let acc = 0;
      for (let i = 0; i < volumes.length; i++) {
        acc += volumes[i]!;
        if (i >= 20) acc -= volumes[i - 20]!;
        if (i >= 19) volSma[i] = acc / 20;
      }
      data.set(pair, {
        k15, k4h,
        ema5: ema(closes, EMA_FAST),
        ema20: ema(closes, EMA_SLOW),
        emaExt: ema(closes, EXT_ATR_EMA),
        rsi7: rsiSeries(closes, 7),
        vwap: sessionVwap(k15, 0),
        volSma,
      });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) · ${[...data.values()].reduce((a, d) => a + d.k15.length, 0).toLocaleString()} 15m bars · ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const advPairs = new Map<string, ReturnType<typeof advisorLookup>>();
  for (const [pair, d] of data) {
    const kl = d.k4h.filter((b) => b.openTime >= since4hAdv);
    advPairs.set(pair, advisorLookup(kl, ADVISOR_CFG_4H));
  }
  let btcLookup = advisorLookup([], ADVISOR_CFG_4H);
  try {
    const btc = toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }));
    btcLookup = advisorLookup(btc.filter((b) => b.openTime >= since4hAdv), ADVISOR_CFG_4H);
    console.log(`advisor: ${advPairs.size} pair legs + BTC market leg`);
  } catch {
    console.log("advisor: BTC leg unavailable — the market layer fails OPEN (as the live stack does)");
  }
  console.log(`advisor state built · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── L0 candidates + stack features + refined-score terms, per candidate ────
  const candidates: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      candidates.push({
        pair,
        side: t.entrySignal.type as Side,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
      });
    }
  }
  candidates.sort((a, b) => a.entryTime - b.entryTime);
  const sSpec = stats(candidates);
  console.log("── ANCHOR 1 · L0 must reproduce lab:ema200 baseline ──");
  console.log(`${line("L0 spec (+4H EMA75)", sSpec)}   documented: 1618t / +49.100R / +0.030346`);
  if (sSpec.n !== 1618 || Math.abs(sSpec.net - 49.100) > 0.05) {
    console.log("ANCHOR 1 FAILED — the stack below is not the audited stack. Aborting.");
    return;
  }

  type Feat = {
    h4: string | null;
    advisor: boolean;
    trend: boolean;
    stretch: boolean;
    rsiWick: boolean;
    adx: { adx: number; diPlus: number; diMinus: number } | null;
    refinedBase: number;
    adxPts: number;
    vwapPts: number;
  };
  const feats = new Map<Row, Feat>();
  for (const row of candidates) {
    const d = data.get(row.pair)!;
    const sigIdx = Math.floor((row.sigTime - d.k15[0]!.openTime) / BAR_MS);
    const b = d.k15[sigIdx];
    if (!b) { feats.set(row, { h4: null, advisor: false, trend: false, stretch: false, rsiWick: false, adx: null, refinedBase: 16, adxPts: 0, vwapPts: 0 }); continue; }
    const close = b.close;
    let ptr = 0;
    while (ptr + 1 < d.k4h.length && d.k4h[ptr + 1]!.closeTime <= b.openTime) ptr++;
    const h4 = h4ShadowFromKlines(d.k4h.slice(0, ptr + 1), b.openTime);
    const extAtr = extAtrApprox(row.side, close, d.emaExt[sigIdx] ?? close, computeAtrPct(d.k15.slice(Math.max(0, sigIdx - 20), sigIdx + 1)));
    const rsi7 = rsi7FromCloses(d.k15.slice(0, sigIdx + 1).map((x) => x.close)) ?? d.rsi7[sigIdx] ?? null;
    const h4Block = h4GateBlocks({ h4, extAtr, rsi7, side: row.side, cfg: H4_CFG });
    const pairState = advPairs.get(row.pair)?.(b.openTime);
    const veto = advisorVetoForMode(
      pairState, btcLookup(b.openTime), row.side,
      row.side === "LONG" ? ADV_THR_LONG : ADV_THR_SHORT, "both",
    ).status === "veto";
    const e5 = d.ema5[sigIdx]!, e20 = d.ema20[sigIdx]!;
    const trendBlocked = e5 == null || e20 == null ? false : row.side === "LONG" ? e5 <= e20 : e5 >= e20;
    const stretchBlocked = e5 ? (Math.abs(close - e5) / e5) * 100 > MAX_STRETCH_PCT : false;
    const rsiWickBlocked = row.side === "LONG" && rsi7 != null && rsi7 > MAX_RSI_LONG;

    // Refined-score terms at the signal bar's close (the bar is closed — causal).
    const slice = d.k15.slice(Math.max(0, sigIdx - 399), sigIdx + 1);
    const a = adxAtLast(slice, 14);
    const emaMid = ((d.ema5[sigIdx] ?? close) + (d.ema20[sigIdx] ?? close)) / 2;
    const volSma = d.volSma[sigIdx];
    const volSurge = Number.isFinite(volSma) && volSma > 0 ? b.volume > volSma * 1.2 : false;
    const gapPts = e5 && e20 && e20 > 0 && Math.abs(e5 - e20) / e20 * 100 > EMA_GAP_PCT ? 6 : 0;
    feats.set(row, {
      h4: h4Block, advisor: veto, trend: trendBlocked, stretch: stretchBlocked, rsiWick: rsiWickBlocked,
      adx: a,
      refinedBase: 16 + gapPts,
      adxPts: adxTerm(row.side, a),
      vwapPts: vwapTerm(row.side, d.vwap[sigIdx] ?? close, emaMid, volSurge),
    });
  }
  console.log(`features computed for ${feats.size} candidates · ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const stackOn = new Set(["h4gates", "advisor", "trend", "stretch", "rsiWick"]);
  const blockReason = (f: Feat): string | null => {
    if (f.h4) return `h4:${f.h4}`;
    if (f.advisor) return "advisor";
    if (f.trend) return "trend";
    if (f.stretch) return "stretch";
    if (f.rsiWick) return "rsiWick";
    return null;
  };
  const full = candidates.filter((r) => blockReason(feats.get(r)!) == null);
  const sFull = stats(full);
  {
    const l1 = candidates.filter((r) => feats.get(r)!.h4 == null);
    const s1 = stats(l1);
    const ok = s1.n === 1384 && Math.abs(s1.net - 46.94419564847834) < 0.05;
    console.log(`\nANCHOR 2 · H4-gate layer must reproduce gate3m ALL-ON 1384t/+46.944R: ${s1.n}t / ${r3(s1.net)} → ${ok ? "PARITY OK" : "PARITY FAILED"}`);
    if (!ok) return;
  }
  const pdFull = pairedDayDiff(full, candidates);
  console.log(`FULL STACK vs spec: paired-day ${r3(pdFull.diff)} · t ${num(pdFull.t, 2)} · R/t ${r3(sSpec.netPerT)} → ${r3(sFull.netPerT)} · keeps ${pct((full.length / candidates.length) * 100)}\n`);

  // ── Score-term cells: static deletion on the full-stack book ───────────────
  const refined = (r: Row, terms: Set<TermId>): number => {
    const f = feats.get(r)!;
    let s = f.refinedBase;
    if (terms.has("adx")) s += f.adxPts;
    if (terms.has("vwap")) s += f.vwapPts;
    return s;
  };
  const cellRows = (term: TermId, cutoff: number): Row[] =>
    full.filter((r) => refined(r, new Set([term])) < cutoff);

  const midDay = Math.floor((WINDOW_START + WINDOW_END) / 2 / 86_400_000);
  console.log("── SCORE CELLS · static deletion on the FULL STACK ──");
  console.log("cell          nBlk  WR     net R    R/t   | kept R/t  kept DD │ blocked−kept (paired-day t) │ half1 t / half2 t");
  const cellOut: Record<string, unknown>[] = [];
  for (const c of CELLS) {
    const blocked = cellRows(c.term, c.cutoff);
    const set = new Set(blocked);
    const kept = full.filter((r) => !set.has(r));
    const sB = stats(blocked), sK = stats(kept);
    const pd = pairedDayDiff(blocked, kept);
    const b1 = blocked.filter((r) => r.day < midDay), k1 = kept.filter((r) => r.day < midDay);
    const b2 = blocked.filter((r) => r.day >= midDay), k2 = kept.filter((r) => r.day >= midDay);
    const t1 = pairedDayDiff(b1, k1).t, t2 = pairedDayDiff(b2, k2).t;
    const clears = Math.abs(pd.t) >= FDR_BAR;
    console.log(
      `${c.term.toUpperCase().padEnd(3)}@${String(c.cutoff).padEnd(3)} ${String(sB.n).padStart(6)} ${pct(sB.wr, 0).padStart(6)} ${r3(sB.net).padStart(8)} ${r3(sB.netPerT).padStart(7)} │ ${r3(sK.netPerT).padStart(8)} ${num(sK.maxDDr, 1).padStart(7)} │ ${r3(pd.diff).padStart(7)} (t ${num(pd.t, 2)}, ${pd.days}d)${clears ? " CLEARS" : ""} │ ${num(t1, 2)} / ${num(t2, 2)}`,
    );
    cellOut.push({ term: c.term, cutoff: c.cutoff, blocked: sB, kept: sK, blockedVsKept: pd, half1t: t1, half2t: t2, clearsFdrBar: clears });
  }

  // ── Re-sim with freed-slot refill on the strongest clearing cell ───────────
  const key = (pair: string, side: Side, t: number) => `${pair}|${side}|${t}`;
  const stackBlockedKeys = new Set<string>();
  for (const r of candidates) {
    const f = feats.get(r)!;
    if (blockReason(f) != null) stackBlockedKeys.add(key(r.pair, r.side, r.sigTime));
  }
  const cellBlockedKeys = new Map<string, Set<string>>();
  for (const c of CELLS) {
    const gk = `${c.term}@${c.cutoff}`;
    cellBlockedKeys.set(gk, new Set(cellRows(c.term, c.cutoff).map((r) => key(r.pair, r.side, r.sigTime))));
  }
  const runEngine = (veto: (pair: string, side: Side, sigTime: number) => boolean): Row[] => {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const res = runBacktest(d.k15, d.k4h, { ...BASE, entryVeto: (c) => veto(pair, c.side, c.signalTime) });
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        rows.push({
          pair, side: t.entrySignal.type as Side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
          reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
        });
      }
    }
    return rows;
  };
  const fullRe = runEngine((pair, side, t) => stackBlockedKeys.has(key(pair, side, t)));
  const sFullRe = stats(fullRe);
  console.log(`\n── RE-SIMULATED (blocked candidates free their slot) · baseline FULL STACK re-sim ${line("", sFullRe).trim()} ──`);
  console.log("cell          n     WR     net R    R/t     PF   maxDD   Δ net R = deleted + refill");
  const reOut: Record<string, unknown>[] = [];
  for (const c of CELLS) {
    const gk = `${c.term}@${c.cutoff}`;
    const vetoed = runEngine((pair, side, t) => {
      const k = key(pair, side, t);
      if (stackBlockedKeys.has(k)) return true;
      return cellBlockedKeys.get(gk)?.has(k) ?? false;
    });
    const s = stats(vetoed);
    const deletedNet = stats(cellRows(c.term, c.cutoff)).net;
    const total = s.net - sFullRe.net;
    console.log(
      `${c.term.toUpperCase().padEnd(3)}@${String(c.cutoff).padEnd(3)} ${String(s.n).padStart(5)} ${pct(s.wr, 0).padStart(6)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(7)} ${num(s.pf, 2).padStart(6)} ${num(s.maxDDr, 1).padStart(6)}   ${r3(total).padStart(8)} ${r3(deletedNet).padStart(9)} ${r3(total - deletedNet).padStart(9)}`,
    );
    reOut.push({ term: c.term, cutoff: c.cutoff, stats: s, deltaNetR: total, deletedCohortNetR: deletedNet, refillNetR: total - deletedNet });
  }

  // ── Matched-random-deletion control on the strongest |t| cell ─────────────
  const ranked = [...cellOut].sort((a, b) => Math.abs((b.blockedVsKept as { t: number }).t) - Math.abs((a.blockedVsKept as { t: number }).t));
  const best = ranked[0] as { term: TermId; cutoff: number };
  const bestBlocked = cellRows(best.term, best.cutoff);
  const bestKept = full.filter((r) => !new Set(bestBlocked).has(r));
  const kNet = stats(bestKept).net, kRt = stats(bestKept).netPerT, kDd = stats(bestKept).maxDDr;
  const draws = 500;
  const rng = mulberry32(0x5eed21);
  let netBetter = 0, rtBetter = 0, ddBetter = 0;
  for (let d = 0; d < draws; d++) {
    const idx = new Set<number>();
    while (idx.size < bestBlocked.length) idx.add(Math.floor(rng() * full.length));
    const kept = full.filter((_, i) => !idx.has(i));
    const s = stats(kept);
    if (s.net >= kNet) netBetter++;
    if (s.netPerT >= kRt) rtBetter++;
    if (s.maxDDr <= kDd) ddBetter++;
  }
  console.log(`\nmatched-random-deletion control (delete ${bestBlocked.length} of ${full.length} at random, ${draws} draws) · strongest cell = ${best.term}@${best.cutoff}:`);
  console.log(`  kept netR ${num(kNet, 1)} → random beats it ${pct((netBetter / draws) * 100)} · kept R/t ${r3(kRt)} → ${pct((rtBetter / draws) * 100)} · kept maxDD ${num(kDd, 1)}R → random lands ≤ it ${pct((ddBetter / draws) * 100)}`);

  // ── Component distributions, so the terms can be read at all ──────────────
  const dist = (get: (r: Row) => number) => {
    const m = new Map<number, number>();
    for (const r of full) m.set(get(r), (m.get(get(r)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([v, n]) => `${v}:${n}`).join(" ");
  };
  console.log(`\nADX term distribution on the full-stack book: ${dist((r) => feats.get(r)!.adxPts)}`);
  console.log(`VWAP term distribution on the full-stack book: ${dist((r) => feats.get(r)!.vwapPts)}`);

  const payload = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: 92 },
    pairs: data.size, skipped,
    fdrBar: FDR_BAR,
    spec: sSpec, fullStack: sFull, fullStackReSim: sFullRe,
    cells: cellOut, reSimulated: reOut,
    randomControl: { term: best.term, cutoff: best.cutoff, nDeleted: bestBlocked.length, draws, netBeatPct: (netBetter / draws) * 100, rtBeatPct: (rtBetter / draws) * 100, ddMatchPct: (ddBetter / draws) * 100 },
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
