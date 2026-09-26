#!/usr/bin/env bun
/**
 * VCD/VCT LAB — 3 MONTHS  (`bun run lab:vcdvct`)
 *
 * Tests the volume-centroid pair (src/lib/volume-centroid.ts) in the slot the
 * redundancy probe cleared: quality flag + exit-side modulator, on the FULL
 * audited stack. The book is not touched.
 *
 *   VCT — volume conviction: trend-signed volume-weighted concordance [-1,1]
 *   VCD — volume timing: center of mass of volume in the window [-1,1]
 *   both read at the signal bar's open time from the last CLOSED 1H bar
 *   (advisor signal-open convention; the signal hour's own bar is NOT used).
 *
 * Primary test — exit mods on green-flag entries:
 *   for each (mod × threshold), the R-lock is modulated ONLY on full-stack
 *   entries (longs) whose VCT ≥ threshold; compared against the SAME engine
 *   run with the shipped lock on the SAME entries (exit-matched baseline).
 * Secondary — static veto riders and distribution reference.
 * Discipline — anchors L0 1618t / +49.100R and H4 1384t / +46.944R; paired-day
 * t, both halves, FDR bar over the mod×threshold grid, random-mod control.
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
import { computeVCD, computeVCT } from "./volume-centroid";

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
const OUT = path.join(process.cwd(), "data", "lab", "vcdvct-3month.json");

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

const GREEN_THRESHOLDS = [0.5, 0.6, 0.7] as const;
type ExitMod = { key: string; lockStartR: number; lockStepR: number; maxTargetR: number };
const EXIT_MODS: ExitMod[] = [
  { key: "tailLock(2.5)", lockStartR: 2.5, lockStepR: 0.25, maxTargetR: 6 },
  { key: "tightFloor(1.75)", lockStartR: 1.75, lockStepR: 0.25, maxTargetR: 6 },
  { key: "lateStart(2.25)", lockStartR: 2.25, lockStepR: 0.25, maxTargetR: 6 },
];
const FDR = Math.sqrt(2 * Math.log(EXIT_MODS.length * GREEN_THRESHOLDS.length));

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
  vct: number | null;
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

const tKey = (pair: string, side: Side, t: number) => `${pair}|${side}|${t}`;

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ VCD/VCT · QUALITY FLAG + EXIT MODULATOR · FULL STACK ═══");
  console.log(`window ${new Date(WINDOW_START).toISOString().slice(0, 10)} → ${new Date(WINDOW_END).toISOString().slice(0, 10)} · green thr ${GREEN_THRESHOLDS.join("/")} · mods ${EXIT_MODS.map((m) => m.key).join(", ")} · FDR |t| ≥ ${num(FDR)}`);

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

  // VCT on 1H closed bars, keyed by openTime; read at signal-open (last bar with openTime + H <= sigTime)
  const vctMap = new Map<string, Map<number, number>>();
  for (const pair of data.keys()) {
    const b1h = await getCachedKlines(pair, "1h", { startMs: WINDOW_START - 60 * H, endMs: WINDOW_END, localOnly: true }).catch(() => null);
    const mv = new Map<number, number>();
    if (b1h && b1h.length >= 60) {
      const closes = b1h.map((x) => x.close);
      const vols = b1h.map((x) => x.volume);
      const arr = computeVCT(closes, vols);
      for (let i = 0; i < b1h.length; i++) mv.set(b1h[i]!.openTime, arr[i]!.vct);
    }
    vctMap.set(pair, mv);
  }
  const readVct = (pair: string, sigTime: number): number | null => {
    const mm = vctMap.get(pair);
    if (!mm) return null;
    let best: number | null = null;
    for (const k of mm.keys()) if (k + H <= sigTime && (best === null || k > best)) best = k;
    return best === null ? null : (mm.get(best) ?? null);
  };

  // stack-veto predicate per candidate (computed once, reused in every re-sim)
  const stackBlocked = new Map<Row, boolean>();

  const candidates: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      candidates.push({
        pair, side: t.entrySignal.type as Side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        sigTime,
        vct: readVct(pair, sigTime),
      });
    }
  }
  candidates.sort((a, b) => a.entryTime - b.entryTime);
  const sSpec = stats(candidates);
  console.log(`\nANCHOR 1 · L0: ${sSpec.n}t / ${r3(sSpec.net)} / ${r3(sSpec.netPerT)}  (documented 1618t / +49.100R / +0.030346)`);
  if (sSpec.n !== 1618 || Math.abs(sSpec.net - 49.1) > 0.05) { console.log("ANCHOR 1 FAILED"); return; }

  const h4OnlyOk = new Map<Row, boolean>();
  for (const row of candidates) {
    const d = data.get(row.pair)!;
    const sigIdx = Math.floor((row.sigTime - d.k15[0]!.openTime) / BAR_MS);
    const b = d.k15[sigIdx];
    if (!b) { stackBlocked.set(row, false); h4OnlyOk.set(row, true); continue; }
    const close = b.close;
    let ptr = 0;
    while (ptr + 1 < d.k4h.length && d.k4h[ptr + 1]!.closeTime <= b.openTime) ptr++;
    const h4 = h4ShadowFromKlines(d.k4h.slice(0, ptr + 1), b.openTime);
    const extAtr = extAtrApprox(row.side, close, d.emaExt[sigIdx] ?? close, computeAtrPct(d.k15.slice(Math.max(0, sigIdx - 20), sigIdx + 1)));
    const rsi7 = rsi7FromCloses(d.k15.slice(0, sigIdx + 1).map((x) => x.close)) ?? d.rsi7[sigIdx] ?? null;
    const h4Block = h4GateBlocks({ h4, extAtr, rsi7, side: row.side, cfg: H4_CFG });
    h4OnlyOk.set(row, h4Block == null);
    const veto = advisorVetoForMode(advPairs.get(row.pair)?.(b.openTime), btcLookup(b.openTime), row.side, row.side === "LONG" ? ADV_THR_LONG : ADV_THR_SHORT, "both").status === "veto";
    const e5 = d.ema5[sigIdx]!, e20 = d.ema20[sigIdx]!;
    const trendBlocked = e5 == null || e20 == null ? false : row.side === "LONG" ? e5 <= e20 : e5 >= e20;
    const stretchBlocked = e5 ? (Math.abs(close - e5) / e5) * 100 > MAX_STRETCH_PCT : false;
    const rsiWickBlocked = row.side === "LONG" && rsi7 != null && rsi7 > MAX_RSI_LONG;
    stackBlocked.set(row, !!(h4Block || veto || trendBlocked || stretchBlocked || rsiWickBlocked));
  }
  const full = candidates.filter((r) => !stackBlocked.get(r));
  const sFull = stats(full);
  {
    // Anchor 2: H4-layer-only book = entries whose ONLY possible block was the
    // other stack layers; equivalently candidates NOT blocked by the H4 verdict.
    // h4Block is part of stackBlocked, so recompute the H4-only filter here.
    const l1 = candidates.filter((r) => h4OnlyOk.get(r) === true);
    const s1 = stats(l1);
    const ok = s1.n === 1384 && Math.abs(s1.net - 46.94419564847834) < 0.05;
    console.log(`ANCHOR 2 · H4 layer: ${s1.n}t / ${r3(s1.net)} → ${ok ? "PARITY OK" : "PARITY FAILED"}`);
    if (!ok) return;
  }
  console.log(`FULL STACK: ${line0(sFull)} · keeps ${pct((full.length / candidates.length) * 100)}\n`);

  const engineRun = (greenKeys: Set<string>, mod: ExitMod | null): Row[] => {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      // Spliced dual-run: the backtest engine has ONE lock config per run, so
      // per-entry modulation = run A (shipped lock, green-flag entries vetoed)
      // spliced with run B (modded lock, ONLY green-flag entries allowed).
      const cfgA: Partial<BacktestConfig> = {
        ...BASE,
        entryVeto: (c: { side: Side; signalTime: number }) =>
          stackBlockedBySig.has(tKey(pair, c.side as Side, c.signalTime)) || greenKeys.has(tKey(pair, c.side as Side, c.signalTime)),
      };
      const cfgB: Partial<BacktestConfig> = {
        ...BASE,
        lockStartR: mod ? mod.lockStartR : BASE.lockStartR,
        lockStepR: mod ? mod.lockStepR : BASE.lockStepR,
        maxTargetR: mod ? mod.maxTargetR : BASE.maxTargetR,
        entryVeto: (c: { side: Side; signalTime: number }) =>
          stackBlockedBySig.has(tKey(pair, c.side as Side, c.signalTime)) || !greenKeys.has(tKey(pair, c.side as Side, c.signalTime)),
      };
      const resA = runBacktest(d.k15, d.k4h, cfgA);
      const resB = mod ? runBacktest(d.k15, d.k4h, cfgB) : resA;
      for (const t of resA.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        if (greenKeys.has(tKey(pair, t.entrySignal.type as Side, sigTime))) continue; // taken from B
        rows.push({
          pair, side: t.entrySignal.type as Side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
          reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000), sigTime,
          vct: readVct(pair, sigTime),
        });
      }
      if (mod) {
        for (const t of resB.trades) {
          if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
          const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
          if (!greenKeys.has(tKey(pair, t.entrySignal.type as Side, sigTime))) continue;
          rows.push({
            pair, side: t.entrySignal.type as Side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
            reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
            day: Math.floor(t.entryTime / 86_400_000), sigTime,
            vct: readVct(pair, sigTime),
          });
        }
      }
    }
    rows.sort((a, b) => a.entryTime - b.entryTime);
    return rows;
  };

  // signal-keyed stack block set (the engine veto sees signal times)
  const stackBlockedBySig = new Set<string>();
  for (const r of candidates) if (stackBlocked.get(r)) stackBlockedBySig.add(tKey(r.pair, r.side, r.sigTime));

  const baseRows = engineRun(new Set(), null);
  const sBase = stats(baseRows);
  console.log(`exit-matched baseline (spliced engine, shipped lock): ${line0(sBase)}`);

  const midDay = Math.floor((WINDOW_START + WINDOW_END) / 2 / 86_400_000);
  console.log("\n── EXIT MODS (primary) · R-lock modulated ONLY on longs with VCT ≥ threshold ──");
  console.log("mod             thr  green n    WR    net ΔR    R/t Δ   │ paired-day t (days)        │ H1 Δ / H2 Δ");
  const cellsOut: Record<string, unknown>[] = [];
  for (const mod of EXIT_MODS) {
    for (const thr of GREEN_THRESHOLDS) {
      const green = new Set(full.filter((r) => r.side === "LONG" && r.vct != null && r.vct >= thr).map((r) => tKey(r.pair, r.side, r.sigTime)));
      const modRows = engineRun(green, mod);
      const sM = stats(modRows);
      const pd = pairedDayDiff(modRows, baseRows);
      const m1 = modRows.filter((r) => r.day < midDay), b1 = baseRows.filter((r) => r.day < midDay);
      const m2 = modRows.filter((r) => r.day >= midDay), b2 = baseRows.filter((r) => r.day >= midDay);
      const t1 = pairedDayDiff(m1, b1).t, t2 = pairedDayDiff(m2, b2).t;
      const clears = pd.t >= FDR;
      const sElig = stats(full.filter((r) => green.has(tKey(r.pair, r.side, r.sigTime))));
      console.log(
        `${mod.key.padEnd(15)} ≥${thr.toFixed(1)} ${String(sElig.n).padStart(6)} ${pct(sElig.wr, 0).padStart(5)} ${r3(sM.net - sBase.net).padStart(9)} ${r3(sM.netPerT - sBase.netPerT).padStart(9)} │ ${num(pd.t, 2).padStart(7)} (${pd.days}d)${clears ? " CLEARS" : ""} │ ${num(t1, 2)} / ${num(t2, 2)}`,
      );
      cellsOut.push({ mod: mod.key, thr, eligible: sElig, dNet: sM.net - sBase.net, dRt: sM.netPerT - sBase.netPerT, pairedDay: pd, half1t: t1, half2t: t2, clears });
    }
  }

  // veto riders (static read on the full-stack book)
  console.log("\n── VETO RIDERS (static deletion, for the record) ──");
  const riders = [
    { key: "vct < -0.3", pick: (r: Row) => (r.vct ?? 1) < -0.3 },
    { key: "vct < 0", pick: (r: Row) => (r.vct ?? 1) < 0 },
  ];
  for (const cell of riders) {
    const blocked = full.filter(cell.pick);
    const set = new Set(blocked);
    const kept = full.filter((r) => !set.has(r));
    const sB = stats(blocked), sK = stats(kept);
    const pd = pairedDayDiff(blocked, kept);
    const b1 = blocked.filter((r) => r.day < midDay), k1 = kept.filter((r) => r.day < midDay);
    const b2 = blocked.filter((r) => r.day >= midDay), k2 = kept.filter((r) => r.day >= midDay);
    console.log(
      `${cell.key.padEnd(10)} nBlk ${String(sB.n).padStart(5)} blocked R/t ${r3(sB.netPerT)} kept ${r3(sK.netPerT)} │ Δ ${r3(pd.diff)} (t ${num(pd.t, 2)}) │ H1 ${num(pairedDayDiff(b1, k1).t, 2)} / H2 ${num(pairedDayDiff(b2, k2).t, 2)}`,
    );
  }

  // distribution reference
  const band = (v: number | null) => (v == null ? "null" : v < -0.5 ? "<-0.5" : v < 0 ? "-.5-0" : v < 0.3 ? "0-.3" : v < 0.5 ? ".3-.5" : v < 0.7 ? ".5-.7" : "≥.7");
  const vctB = new Map<string, number[]>();
  for (const r of full) { const k = band(r.vct); if (!vctB.has(k)) vctB.set(k, []); vctB.get(k)!.push(r.r); }
  console.log("\nVCT bands on the full-stack book (R/t):");
  for (const [k, v] of [...vctB.entries()].sort()) console.log(`  ${k.padEnd(7)} n=${String(v.length).padStart(5)} R/t ${r3(v.reduce((x, y) => x + y, 0) / v.length)}`);
  const allL = full.filter((r) => r.side === "LONG");
  console.log(`all longs: n=${allL.length} R/t ${r3(stats(allL).netPerT)} · all shorts: n=${full.length - allL.length} R/t ${r3(stats(full.filter((r) => r.side !== "LONG")).netPerT)}`);

  // random-mod control — only meaningful (and only affordable) if a cell CLEARS
  const ranked = (cellsOut as { dNet: number; mod: string; thr: number; eligible: Stats; clears: boolean; pairedDay: { t: number } }[]).slice().sort((a, b) => b.dNet - a.dNet);
  const bestCell = ranked[0]!;
  let controlOut: { draws: number; beatPct: number } | null = null;
  if (bestCell.clears) {
    const mod = EXIT_MODS.find((m) => m.key === bestCell.mod)!;
    const nGreen = bestCell.eligible.n;
    const rng = mulberry32(0x00c0ffee);
    const draws = 40;
    let beat = 0;
    for (let d = 0; d < draws; d++) {
      const idx = new Set<number>();
      while (idx.size < nGreen) idx.add(Math.floor(rng() * full.length));
      const green = new Set([...idx].map((i) => tKey(full[i]!.pair, full[i]!.side, full[i]!.sigTime)));
      const s = stats(engineRun(green, mod));
      if (s.net >= bestCell.dNet + sBase.net) beat++;
    }
    controlOut = { draws, beatPct: (beat / draws) * 100 };
    console.log(`\nrandom-mod control (${mod.key} on ${nGreen} RANDOM entries, ${draws} draws): random ≥ mod net ${pct(controlOut.beatPct)}`);
  } else {
    console.log(`\nno cell clears the FDR bar (best t ${num(bestCell.pairedDay.t, 2)}) — random-mod control skipped`);
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString() },
    fdrBar: FDR,
    baseline: sBase,
    exitCells: cellsOut,
    randomControl: controlOut,
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function line0(s: Stats): string {
  return `${String(s.n).padStart(5)}t ${pct(s.wr, 0).padStart(6)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} PF ${num(s.pf, 2)} maxDD ${num(s.maxDDr, 1)}`;
}

main().catch((e) => { console.error(e); process.exit(1); });
