#!/usr/bin/env bun
/**
 * SETUP QUALITY LAB — 3 MONTHS  (`bun run lab:setupquality`)
 *
 * Validates the two NEW scoring features (src/lib/setup-quality.ts) under the
 * house discipline, on top of the full audited stack:
 *
 *   feature 1  driftRegime   — 15m ER(10) bands, inverted for the R-lock book
 *   feature 2  chasePenalty  — signal-bar close position (chase vs pullback)
 *
 * Method is the score-refine harness: refined = 16 (EMA struct) + 6 (gap) +
 * the features, entries whose refined score sits below a cutoff are deleted
 * from the full-stack book, both static and re-simulated (freed slots), both
 * chronological halves, FDR bar |t| ≥ √(2 ln k) over the cell grid, and a
 * matched-random-deletion control on the strongest cell.
 *
 * Cells: term × cutoff ∈ {both@16, both@11, adx→drift-only@14, chase-only@-1}.
 * The book itself is not touched — this is measurement, not wiring.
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
import { efficiencyRatio, signalBarClosePosition, driftRegimePoints, chasePenaltyPoints } from "./setup-quality";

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
const OUT = path.join(process.cwd(), "data", "lab", "setup-quality-3month.json");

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

type Cell = { key: string; terms: "both" | "drift" | "chase"; cutoff: number };
const CELLS: Cell[] = [
  { key: "both@11", terms: "both", cutoff: 11 },
  { key: "both@6", terms: "both", cutoff: 6 },
  { key: "drift@14", terms: "drift", cutoff: 14 },
  { key: "chase@2", terms: "chase", cutoff: 2 },
  { key: "chase@-1", terms: "chase", cutoff: -1 },
];
const FDR_BAR = Math.sqrt(2 * Math.log(CELLS.length));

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
    net += t.r; cum += t.r;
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

type PairData = { k15: Kline[]; k4h: Kline[]; ema5: number[]; ema20: number[]; emaExt: number[]; rsi7: number[] };

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ SETUP QUALITY · DRIFT-REGIME + CHASE-PENALTY AS SCORE TERMS · FULL STACK ═══");
  console.log(`window ${new Date(WINDOW_START).toISOString().slice(0, 10)} → ${new Date(WINDOW_END).toISOString().slice(0, 10)} · cells ${CELLS.map((c) => c.key).join(" ")} · FDR |t| ≥ ${num(FDR_BAR)}`);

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
      data.set(pair, {
        k15, k4h,
        ema5: ema(closes, EMA_FAST),
        ema20: ema(closes, EMA_SLOW),
        emaExt: ema(closes, EXT_ATR_EMA),
        rsi7: rsiSeries(closes, 7),
      });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) · ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const advPairs = new Map<string, ReturnType<typeof advisorLookup>>();
  for (const [pair, d] of data) advPairs.set(pair, advisorLookup(d.k4h.filter((b) => b.openTime >= since4hAdv), ADVISOR_CFG_4H));
  let btcLookup = advisorLookup([], ADVISOR_CFG_4H);
  try {
    const btc = toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }));
    btcLookup = advisorLookup(btc.filter((b) => b.openTime >= since4hAdv), ADVISOR_CFG_4H);
  } catch { /* fails open */ }

  const candidates: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      candidates.push({
        pair, side: t.entrySignal.type as Side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
      });
    }
  }
  candidates.sort((a, b) => a.entryTime - b.entryTime);
  const sSpec = stats(candidates);
  console.log(`\nANCHOR 1 · L0: ${sSpec.n}t / ${r3(sSpec.net)} / ${r3(sSpec.netPerT)}  (documented 1618t / +49.100R / +0.030346)`);
  if (sSpec.n !== 1618 || Math.abs(sSpec.net - 49.1) > 0.05) { console.log("ANCHOR 1 FAILED"); return; }

  type Feat = { h4: string | null; advisor: boolean; trend: boolean; stretch: boolean; rsiWick: boolean; drift: number; chase: number; er: number | null; pos: number | null };
  const feats = new Map<Row, Feat>();
  for (const row of candidates) {
    const d = data.get(row.pair)!;
    const sigIdx = Math.floor((row.sigTime - d.k15[0]!.openTime) / BAR_MS);
    const b = d.k15[sigIdx];
    if (!b) { feats.set(row, { h4: null, advisor: false, trend: false, stretch: false, rsiWick: false, drift: 0, chase: 0, er: null, pos: null }); continue; }
    const close = b.close;
    let ptr = 0;
    while (ptr + 1 < d.k4h.length && d.k4h[ptr + 1]!.closeTime <= b.openTime) ptr++;
    const h4 = h4ShadowFromKlines(d.k4h.slice(0, ptr + 1), b.openTime);
    const extAtr = extAtrApprox(row.side, close, d.emaExt[sigIdx] ?? close, computeAtrPct(d.k15.slice(Math.max(0, sigIdx - 20), sigIdx + 1)));
    const rsi7 = rsi7FromCloses(d.k15.slice(0, sigIdx + 1).map((x) => x.close)) ?? d.rsi7[sigIdx] ?? null;
    const h4Block = h4GateBlocks({ h4, extAtr, rsi7, side: row.side, cfg: H4_CFG });
    const veto = advisorVetoForMode(advPairs.get(row.pair)?.(b.openTime), btcLookup(b.openTime), row.side, row.side === "LONG" ? ADV_THR_LONG : ADV_THR_SHORT, "both").status === "veto";
    const e5 = d.ema5[sigIdx]!, e20 = d.ema20[sigIdx]!;
    const trendBlocked = e5 == null || e20 == null ? false : row.side === "LONG" ? e5 <= e20 : e5 >= e20;
    const stretchBlocked = e5 ? (Math.abs(close - e5) / e5) * 100 > MAX_STRETCH_PCT : false;
    const rsiWickBlocked = row.side === "LONG" && rsi7 != null && rsi7 > MAX_RSI_LONG;
    const slice = d.k15.slice(Math.max(0, sigIdx - 10), sigIdx + 1);
    const er = efficiencyRatio(slice, 10);
    const pos = signalBarClosePosition(slice, row.side);
    feats.set(row, {
      h4: h4Block, advisor: veto, trend: trendBlocked, stretch: stretchBlocked, rsiWick: rsiWickBlocked,
      drift: driftRegimePoints(er), chase: chasePenaltyPoints(pos), er, pos,
    });
  }
  const full = candidates.filter((r) => {
    const f = feats.get(r)!;
    return !(f.h4 || f.advisor || f.trend || f.stretch || f.rsiWick);
  });
  const sFull = stats(full);
  {
    const l1 = candidates.filter((r) => feats.get(r)!.h4 == null);
    const s1 = stats(l1);
    const ok = s1.n === 1384 && Math.abs(s1.net - 46.94419564847834) < 0.05;
    console.log(`ANCHOR 2 · H4 layer: ${s1.n}t / ${r3(s1.net)} → ${ok ? "PARITY OK" : "PARITY FAILED"}`);
    if (!ok) return;
  }
  console.log(`FULL STACK: ${line0(sFull)} · keeps ${pct((full.length / candidates.length) * 100)}\n`);

  const refined = (r: Row, terms: Cell["terms"]): number => {
    const f = feats.get(r)!;
    if (terms === "both") return 16 + 6 + f.drift + f.chase;
    if (terms === "drift") return 16 + 6 + f.drift;
    return 16 + 6 + f.chase;
  };
  const cellRows = (c: Cell): Row[] => full.filter((r) => refined(r, c.terms) < c.cutoff);

  const midDay = Math.floor((WINDOW_START + WINDOW_END) / 2 / 86_400_000);
  console.log("── CELLS · static deletion on the FULL STACK ──");
  console.log("cell        nBlk  WR     net R    R/t   | kept R/t  kept DD │ blocked−kept (paired-day t)        │ H1 t / H2 t");
  const cellOut: Record<string, unknown>[] = [];
  for (const c of CELLS) {
    const blocked = cellRows(c);
    const set = new Set(blocked);
    const kept = full.filter((r) => !set.has(r));
    const sB = stats(blocked), sK = stats(kept);
    const pd = pairedDayDiff(blocked, kept);
    const b1 = blocked.filter((r) => r.day < midDay), k1 = kept.filter((r) => r.day < midDay);
    const b2 = blocked.filter((r) => r.day >= midDay), k2 = kept.filter((r) => r.day >= midDay);
    const t1 = pairedDayDiff(b1, k1).t, t2 = pairedDayDiff(b2, k2).t;
    const clears = Math.abs(pd.t) >= FDR_BAR;
    console.log(
      `${c.key.padEnd(10)} ${String(sB.n).padStart(6)} ${pct(sB.wr, 0).padStart(6)} ${r3(sB.net).padStart(8)} ${r3(sB.netPerT).padStart(7)} │ ${r3(sK.netPerT).padStart(8)} ${num(sK.maxDDr, 1).padStart(7)} │ ${r3(pd.diff).padStart(7)} (t ${num(pd.t, 2)}, ${pd.days}d)${clears ? " CLEARS" : ""} │ ${num(t1, 2)} / ${num(t2, 2)}`,
    );
    cellOut.push({ ...c, blocked: sB, kept: sK, blockedVsKept: pd, half1t: t1, half2t: t2, clearsFdrBar: clears });
  }

  // distributions
  const dist = (get: (r: Row) => number) => {
    const m = new Map<number, number>();
    for (const r of full) m.set(get(r), (m.get(get(r)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([v, n]) => `${v}:${n}`).join(" ");
  };
  console.log(`\ndriftRegime distribution: ${dist((r) => feats.get(r)!.drift)}`);
  console.log(`chasePenalty distribution: ${dist((r) => feats.get(r)!.chase)}`);
  const erB = new Map<string, number[]>();
  for (const r of full) {
    const f = feats.get(r)!;
    const k = f.er == null ? "null" : f.er < 0.15 ? "<0.15" : f.er < 0.25 ? ".15-.25" : f.er < 0.4 ? ".25-.40" : ">=0.40";
    if (!erB.has(k)) erB.set(k, []);
    erB.get(k)!.push(r.r);
  }
  console.log("ER bands on the full-stack book (R/t):");
  for (const [k, v] of [...erB.entries()].sort()) console.log(`  ${k.padEnd(9)} n=${String(v.length).padStart(5)} R/t ${r3(v.reduce((x, y) => x + y, 0) / v.length)}`);
  const posB = new Map<string, number[]>();
  for (const r of full) {
    const f = feats.get(r)!;
    const k = f.pos == null ? "null" : f.pos >= 0.75 ? "chase ≥.75" : f.pos >= 0.5 ? ".50-.75" : f.pos >= 0.35 ? ".35-.50" : "pullback <.35";
    if (!posB.has(k)) posB.set(k, []);
    posB.get(k)!.push(r.r);
  }
  console.log("close-position bands on the full-stack book (R/t):");
  for (const [k, v] of [...posB.entries()].sort()) console.log(`  ${k.padEnd(12)} n=${String(v.length).padStart(5)} R/t ${r3(v.reduce((x, y) => x + y, 0) / v.length)}`);

  // re-sim the strongest cell
  const key = (pair: string, side: Side, t: number) => `${pair}|${side}|${t}`;
  const stackBlockedKeys = new Set<string>();
  for (const r of candidates) {
    const f = feats.get(r)!;
    if (f.h4 || f.advisor || f.trend || f.stretch || f.rsiWick) stackBlockedKeys.add(key(r.pair, r.side, r.sigTime));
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
  const ranked = [...cellOut].sort((a, b) => Math.abs((b.blockedVsKept as { t: number }).t) - Math.abs((a.blockedVsKept as { t: number }).t));
  const best = ranked[0] as { key: string; terms: Cell["terms"]; cutoff: number };
  const bestBlocked = cellRows(best as Cell);
  const bestKeys = new Set(bestBlocked.map((r) => key(r.pair, r.side, r.sigTime)));
  const re = runEngine((pair, side, t) => stackBlockedKeys.has(key(pair, side, t)) || bestKeys.has(key(pair, side, t)));
  const fullRe = runEngine((pair, side, t) => stackBlockedKeys.has(key(pair, side, t)));
  const sRe = stats(re), sFullRe = stats(fullRe);
  console.log(`\n── RE-SIM (freed slots) · best cell ${best.key} ──`);
  console.log(`full-stack re-sim: ${line0(sFullRe)}`);
  console.log(`${best.key} re-sim    : ${line0(sRe)}   Δ net ${r3(sRe.net - sFullRe.net)} (deleted cohort ${r3(stats(bestBlocked).net)})`);

  // random control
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
  console.log(`\nrandom-deletion control (delete ${bestBlocked.length} of ${full.length}, ${draws} draws): kept netR ${num(kNet, 1)} random beats ${pct((netBetter / draws) * 100)} · R/t ${r3(kRt)} random beats ${pct((rtBetter / draws) * 100)} · maxDD ${num(kDd, 1)}R random ≤ ${pct((ddBetter / draws) * 100)}`);

  const payload = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString() },
    fdrBar: FDR_BAR,
    spec: sSpec, fullStack: sFull, cells: cellOut, reSim: { cell: best.key, stats: sRe, baseline: sFullRe },
    randomControl: { cell: best.key, nDeleted: bestBlocked.length, netBeatPct: (netBetter / draws) * 100, rtBeatPct: (rtBetter / draws) * 100, ddMatchPct: (ddBetter / draws) * 100 },
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function line0(s: Stats): string {
  return `${String(s.n).padStart(5)}t ${pct(s.wr, 0).padStart(6)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} PF ${num(s.pf, 2)} maxDD ${num(s.maxDDr, 1)}`;
}

main().catch((e) => { console.error(e); process.exit(1); });
