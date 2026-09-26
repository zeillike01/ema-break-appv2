#!/usr/bin/env bun
/**
 * SETUP QUALITY AS ADVISOR — 3 MONTHS  (`bun run lab:setupadvisor`)
 *
 * The user's question: the two new features measured null AS SCORE TERMS after
 * the full stack — do they earn their keep as ADVISOR-SHAPE vetoes instead,
 * computed on 1H and 4H bars like the existing divergence/exhaustion layer?
 *
 * What "advisor shape" means here, matching convex/advisor.ts:
 *   - the feature is recomputed on HTF bars (ER(20) on 1H / ER(30) on 4H —
 *     same *lookback span* as the 15m ER(10): 2.5h),
 *   - sampled at the last CLOSED HTF bar at or before the signal candle's
 *     OPEN (the advisor's own sampling convention),
 *   - reduced to a one-flag verdict per side (the SHORT advisor's S1 shape:
 *     any single flag vetoes), not a score vote.
 *
 * Flags tested (from the raw-stream measurement, not re-tuned):
 *   hotTape     — HTF ER ≥ 0.40 (the chase/extension regime; raw fwd drift
 *                 was worst here once the R-lock economics are included)
 *   chaseBar    — the HTF signal bar closed in the top 25% of its range in
 *                 the trend direction (the measured chase signature)
 *   either      — hotTape OR chaseBar
 *
 * Judged as: blocked-vs-kept paired-day t on the full-stack book, both
 * chronological halves, FDR bar |t| ≥ √(2 ln 9) over the 3 flags × 2 TFs ×
 * sides-pooled grid, re-sim with freed slots on the best cell, random-deletion
 * control. The book is not touched.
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
import { efficiencyRatio, signalBarClosePosition } from "./setup-quality";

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
const OUT = path.join(process.cwd(), "data", "lab", "setup-quality-advisor.json");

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

type PairData = {
  k15: Kline[];
  k4h: Kline[];
  ema5: number[];
  ema20: number[];
  emaExt: number[];
  rsi7: number[];
};

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ SETUP QUALITY AS ADVISOR · 1H + 4H · FULL STACK · 3 MONTHS ═══");
  console.log(`flags: hotTape (HTF ER≥0.40) · chaseBar (HTF bar close in trend-top 25%) · either — sampled at the last CLOSED HTF bar ≤ signal open, S1 single-flag veto shape`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * H;
  const since4hAdv = WINDOW_START - ADV_WINDOW * 4 * H;
  const data = new Map<string, PairData>();
  const htfCache = new Map<string, Map<string, Kline[]>>(); // pair -> {1h|4h} -> closed bars
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1h", { startMs: WINDOW_START - 100 * H, endMs: WINDOW_END, localOnly: true }).catch(() => []),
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
      const tfMap = new Map<string, Kline[]>();
      tfMap.set("4h", k4h);
      if (b1h.length > 0) tfMap.set("1h", toK(b1h));
      htfCache.set(pair, tfMap);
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
  console.log(`\nANCHOR 1 · L0: ${sSpec.n}t / ${r3(sSpec.net)} (documented 1618t / +49.100R)`);
  if (sSpec.n !== 1618 || Math.abs(sSpec.net - 49.1) > 0.05) { console.log("ANCHOR 1 FAILED"); return; }

  // ── features: full-stack gates + HTF advisor-shape flags at signal open ────
  type Feat = {
    h4: string | null; advisor: boolean; trend: boolean; stretch: boolean; rsiWick: boolean;
    flags: Record<string, boolean>; // `${tf}:${flag}` → true = WOULD VETO
  };
  const feats = new Map<Row, Feat>();
  const TF_ER = { "1h": 20, "4h": 30 } as const; // same 2.5h lookback span as 15m ER(10)
  for (const row of candidates) {
    const d = data.get(row.pair)!;
    const sigIdx = Math.floor((row.sigTime - d.k15[0]!.openTime) / BAR_MS);
    const b = d.k15[sigIdx];
    if (!b) { feats.set(row, { h4: null, advisor: false, trend: false, stretch: false, rsiWick: false, flags: {} }); continue; }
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

    // HTF advisor-shape flags: last CLOSED bar of each TF at/before signal open
    const flags: Record<string, boolean> = {};
    const tfs = htfCache.get(row.pair)!;
    for (const tf of ["1h", "4h"] as const) {
      const series = tfs.get(tf);
      if (!series) { flags[`${tf}:hotTape`] = false; flags[`${tf}:chaseBar`] = false; continue; }
      let p = 0;
      while (p + 1 < series.length && series[p + 1]!.closeTime <= b.openTime) p++;
      const slice = series.slice(Math.max(0, p - TF_ER[tf] - 1), p + 1);
      const last = series[p];
      const er = efficiencyRatio(slice, TF_ER[tf]);
      flags[`${tf}:hotTape`] = er != null && er >= 0.4;
      const pos = last && row.side === "LONG"
        ? (last.close - last.low) / Math.max(last.high - last.low, 1e-9)
        : last
          ? (last.high - last.close) / Math.max(last.high - last.low, 1e-9)
          : null;
      flags[`${tf}:chaseBar`] = pos != null && pos >= 0.75;
    }
    feats.set(row, { h4: h4Block, advisor: veto, trend: trendBlocked, stretch: stretchBlocked, rsiWick: rsiWickBlocked, flags });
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
  console.log(`FULL STACK: ${String(sFull.n)}t ${r3(sFull.net)} ${r3(sFull.netPerT)} · keeps ${pct((full.length / candidates.length) * 100)}\n`);

  // ── cells: flag × tf × side-scope, single-flag veto shape ──────────────────
  type Cell = { key: string; pick: (f: Feat, side: Side) => boolean };
  const CELLS: Cell[] = [];
  for (const tf of ["1h", "4h"] as const) {
    for (const flag of ["hotTape", "chaseBar", "either"]) {
      CELLS.push({
        key: `${tf}:${flag}`,
        pick: (f, side) =>
          flag === "either"
            ? f.flags[`${tf}:hotTape`] || f.flags[`${tf}:chaseBar`]
            : f.flags[`${tf}:${flag}`],
      });
    }
  }
  const FDR_BAR = Math.sqrt(2 * Math.log(CELLS.length));
  console.log(`cells: ${CELLS.map((c) => c.key).join(" · ")} · FDR |t| ≥ ${num(FDR_BAR)}`);

  const midDay = Math.floor((WINDOW_START + WINDOW_END) / 2 / 86_400_000);
  console.log("\ncell           nBlk  WR     net R    R/t   | kept R/t  kept DD │ blocked−kept (paired-day t)        │ H1 t / H2 t │ LONG/SHORT split");
  const cellOut: Record<string, unknown>[] = [];
  for (const c of CELLS) {
    const blocked = full.filter((r) => c.pick(feats.get(r)!, r.side));
    const set = new Set(blocked);
    const kept = full.filter((r) => !set.has(r));
    const sB = stats(blocked), sK = stats(kept);
    const pd = pairedDayDiff(blocked, kept);
    const b1 = blocked.filter((r) => r.day < midDay), k1 = kept.filter((r) => r.day < midDay);
    const b2 = blocked.filter((r) => r.day >= midDay), k2 = kept.filter((r) => r.day >= midDay);
    const t1 = pairedDayDiff(b1, k1).t, t2 = pairedDayDiff(b2, k2).t;
    const clears = Math.abs(pd.t) >= FDR_BAR;
    const L = blocked.filter((r) => r.side === "LONG").length, S = blocked.length - L;
    console.log(
      `${c.key.padEnd(13)} ${String(sB.n).padStart(6)} ${pct(sB.wr, 0).padStart(6)} ${r3(sB.net).padStart(8)} ${r3(sB.netPerT).padStart(7)} │ ${r3(sK.netPerT).padStart(8)} ${num(sK.maxDDr, 1).padStart(7)} │ ${r3(pd.diff).padStart(7)} (t ${num(pd.t, 2)}, ${pd.days}d)${clears ? " CLEARS" : ""} │ ${num(t1, 2)} / ${num(t2, 2)} │ ${L}/${S}`,
    );
    cellOut.push({ key: c.key, blocked: sB, kept: sK, blockedVsKept: pd, half1t: t1, half2t: t2, clearsFdrBar: clears, longs: L, shorts: S });
  }

  // ── best cell: re-sim + random control ────────────────────────────────────
  const ranked = [...cellOut].sort((a, b) => Math.abs((b.blockedVsKept as { t: number }).t) - Math.abs((a.blockedVsKept as { t: number }).t));
  const best = ranked[0] as { key: string };
  const bestCell = CELLS.find((c) => c.key === best.key)!;
  const bestBlocked = full.filter((r) => bestCell.pick(feats.get(r)!, r.side));
  const bestKeys = new Set(bestBlocked.map((r) => `${r.pair}|${r.side}|${r.sigTime}`));
  const stackBlockedKeys = new Set<string>();
  for (const r of candidates) {
    const f = feats.get(r)!;
    if (f.h4 || f.advisor || f.trend || f.stretch || f.rsiWick) stackBlockedKeys.add(`${r.pair}|${r.side}|${r.sigTime}`);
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
  const fullRe = runEngine((pair, side, t) => stackBlockedKeys.has(`${pair}|${side}|${t}`));
  const re = runEngine((pair, side, t) => stackBlockedKeys.has(`${pair}|${side}|${t}`) || bestKeys.has(`${pair}|${side}|${t}`));
  console.log(`\n── RE-SIM · best cell ${best.key} ──`);
  console.log(`full-stack re-sim : ${String(stats(fullRe).n)}t ${r3(stats(fullRe).net)} ${r3(stats(fullRe).netPerT)}`);
  console.log(`${best.key} re-sim     : ${String(stats(re).n)}t ${r3(stats(re).net)} ${r3(stats(re).netPerT)}  Δ net ${r3(stats(re).net - stats(fullRe).net)}`);

  const bestKept = full.filter((r) => !bestKeys.has(`${r.pair}|${r.side}|${r.sigTime}`));
  const kNet = stats(bestKept).net, kRt = stats(bestKept).netPerT, kDd = stats(bestKept).maxDDr;
  const draws = 500;
  const rng = mulberry32(0x5eed21);
  let netBetter = 0, rtBetter = 0;
  for (let d = 0; d < draws; d++) {
    const idx = new Set<number>();
    while (idx.size < bestBlocked.length) idx.add(Math.floor(rng() * full.length));
    const kept = full.filter((_, i) => !idx.has(i));
    const s = stats(kept);
    if (s.net >= kNet) netBetter++;
    if (s.netPerT >= kRt) rtBetter++;
  }
  console.log(`random-deletion control (delete ${bestBlocked.length} of ${full.length}): random beats kept netR ${pct((netBetter / draws) * 100)} · R/t ${pct((rtBetter / draws) * 100)}`);

  const payload = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString() },
    fdrBar: FDR_BAR,
    spec: sSpec, fullStack: sFull,
    cells: cellOut,
    reSim: { cell: best.key, deltaNetR: stats(re).net - stats(fullRe).net },
    randomControl: { cell: best.key, nDeleted: bestBlocked.length, netBeatPct: (netBetter / draws) * 100, rtBeatPct: (rtBetter / draws) * 100 },
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
