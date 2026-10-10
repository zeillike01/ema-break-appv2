#!/usr/bin/env bun
/**
 * LUXALGO × LAYER2 JOIN LAB — can Wolfe or ST-Recovery contribute to layer2?
 *
 * Joins two causal, entry-time-readable LuxAlgo states onto the real Layer 2
 * population (data/lab/2sided-score-lab.json, 5,054 setups, 2026-09-05→09-18)
 * and prices agreement vs disagreement on the outcome that matters (R):
 *
 *   ST leg   — SuperTrend trend + 4H bias + 1H structure + chart BOS trend,
 *              from src/lib/luxphase2/supertrendRecovery.ts (the audited port),
 *              read on the last CLOSED 15m bar strictly before entry time t.
 *   Wolfe leg — fresh Detector entry signal (entryAt ±2 bars) + recent
 *              completion (endBar within 24 1H bars), from wolfeLux.ts,
 *              read on the last CLOSED 1H bar strictly before t.
 *
 * DISCIPLINE (same as run-layer2-loss-diagnosis.ts):
 *  · only bars with open time < t are used — no lookahead by construction;
 *  · every feature is binned agree/disagree/rest and reported;
 *  · |t| must clear sqrt(2·ln k) for k tested cells;
 *  · split day-paired: first half of days vs second half must BOTH hold.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stSeries, chartTrend, htfAt, STR_BIAS_MS, STR_STRUCT_MS } from "./luxphase2/supertrendRecovery";
import type { BarsLike as STBars } from "./luxphase2/supertrendRecovery";
import { entryAt, completedPatterns } from "./luxphase2/wolfeLux";

const LAB_PATH = path.join(process.cwd(), "data", "lab", "2sided-score-lab.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "luxlayer2-join.json");

type K = { time: number[]; o: number[]; h: number[]; l: number[]; c: number[] };
function loadKlines(pair: string, tf: string): K | null {
  try {
    const d = JSON.parse(readFileSync(path.join(process.cwd(), "data", "klines", `${pair}-${tf}.json`), "utf8"));
    return { time: d.time, o: d.open, h: d.high, l: d.low, c: d.close };
  } catch { return null; }
}
/** Last index with bar open time strictly before t (fully closed at entry). */
function closedIdx(time: number[], t: number): number {
  let lo = 0, hi = time.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (time[m]! < t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(a.length, 1);
const sd = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };

type Obs = { pair: string; t: number; side: "LONG" | "SHORT"; r: number; day: string };
type Feat = {
  st: number; bias: number; struct: number; chart: number;
  wBullFresh: boolean; wBearFresh: boolean; wBullRecent: boolean; wBearRecent: boolean;
  covered: boolean;
};

const obs = (JSON.parse(readFileSync(LAB_PATH, "utf8")).observations as Obs[]);
const byPair = new Map<string, Obs[]>();
for (const o of obs) { const a = byPair.get(o.pair) ?? []; a.push(o); byPair.set(o.pair, a); }

// Per-pair memoized series (computed once over the full cache arrays).
const m15 = new Map<string, K>();
const h1 = new Map<string, any>(); // values replaced by sliced {time,...} arrays in the Wolfe prep loop
const stCache = new Map<string, { trend: number[] }>();
const chartCache = new Map<string, number[]>();
const wolfeCache = new Map<string, { bull: number[]; bear: number[] }>(); // endBars
for (const pair of byPair.keys()) {
  const k = loadKlines(pair, "15m");
  if (k && k.time.length > 500) {
    m15.set(pair, k);
    const b: STBars = { t: k.time, o: k.o, h: k.h, l: k.l, c: k.c };
    stCache.set(pair, stSeries(b));
    chartCache.set(pair, chartTrend(k.h, k.l, k.c, 5));
  }
  const k1 = loadKlines(pair, "1h");
  if (k1 && k1.time.length > 500) {
    // Slice to [minT - 150d, maxT] so completedPatterns stays cheap; 150d of
    // 1H history is far beyond any L<=100 swing + pattern horizon need.
    const ts = byPair.get(pair)!.map((o) => o.t);
    const lo = Math.min(...ts) - 150 * 86400_000, hi = Math.max(...ts);
    let a = 0; while (a < k1.time.length && k1.time[a]! < lo) a++;
    let z = k1.time.length - 1; while (z > a && k1.time[z]! > hi) z--;
    const s: STBars = { t: k1.time.slice(a, z + 1), o: k1.o.slice(a, z + 1), h: k1.h.slice(a, z + 1), l: k1.l.slice(a, z + 1), c: k1.c.slice(a, z + 1) };
    h1.set(pair, s);
    try {
      const pats = completedPatterns(s);
      wolfeCache.set(pair, {
        bull: pats.filter((p) => p.dir === "bull").map((p) => p.endBar),
        bear: pats.filter((p) => p.dir === "bear").map((p) => p.endBar),
      });
    } catch { /* leave unset */ }
  }
}

function features(o: Obs): Feat {
  const out: Feat = { st: 0, bias: 0, struct: 0, chart: 0, wBullFresh: false, wBearFresh: false, wBullRecent: false, wBearRecent: false, covered: false };
  const k = m15.get(o.pair);
  const h = h1.get(o.pair);
  if (!k || !h) return out;
  const i = closedIdx(k.time, o.t);
  if (i < 30) return out;
  const b: STBars = { t: k.time, o: k.o, h: k.h, l: k.l, c: k.c };
  out.st = stCache.get(o.pair)!.trend[i] ?? 0;
  out.chart = chartCache.get(o.pair)![i] ?? 0;
  out.bias = htfAt(b, i, STR_BIAS_MS, 5);
  out.struct = htfAt(b, i, STR_STRUCT_MS, 5);
  const j = closedIdx(h.t, o.t);
  if (j >= 10) {
    // Fresh Detector signal at the decision bar (entryAt is causal at j:
    // it only reads bars <= j, all closed). Recent = completion <= 24 1H bars back.
    try {
      out.wBullFresh = entryAt(h, j, "bull") != null;
      out.wBearFresh = entryAt(h, j, "bear") != null;
    } catch { /* treat as none */ }
    const ends = wolfeCache.get(o.pair);
    if (ends) {
      out.wBullRecent = ends.bull.some((e) => e <= j && e >= j - 24);
      out.wBearRecent = ends.bear.some((e) => e <= j && e >= j - 24);
    }
  }
  out.covered = true;
  return out;
}

type Cell = { n: number; meanR: number; wr: number; tMean: number };
function cell(rs: number[]): Cell {
  const n = rs.length;
  if (!n) return { n: 0, meanR: 0, wr: 0, tMean: 0 };
  const m = mean(rs);
  const s = sd(rs);
  return { n, meanR: m, wr: rs.filter((v) => v > 0).length / n, tMean: s > 0 ? m / (s / Math.sqrt(n)) : 0 };
}

const dirOf = (side: string) => (side === "LONG" ? 1 : -1);
const rows = obs.map((o) => ({ o, f: features(o) }));
const covered = rows.filter((r) => r.f.covered);
console.log(`coverage: ${covered.length}/${rows.length} obs (${new Set(covered.map((r) => r.o.pair)).size} pairs)`);

const K_TESTS = 12; // 5 full-pop cells + 4 side splits + double-conflict + 2 wolfe contrasts
const BAR = Math.sqrt(2 * Math.log(K_TESTS));
console.log(`multiplicity bar |t| > ${BAR.toFixed(2)} over k=${K_TESTS} agreement cells`);

type Def = { name: string; agree: (f: Feat, side: string) => boolean | null };
const DEFS: Def[] = [
  { name: "st_trend", agree: (f, s) => (f.st === 0 ? null : f.st === dirOf(s)) },
  { name: "bias_4h", agree: (f, s) => (f.bias === 0 ? null : f.bias === dirOf(s)) },
  { name: "struct_1h", agree: (f, s) => (f.struct === 0 ? null : f.struct === dirOf(s)) },
  { name: "chart_bos", agree: (f, s) => (f.chart === 0 ? null : f.chart === dirOf(s)) },
  { name: "st_full", agree: (f, s) => { const d = dirOf(s); const all = [f.st, f.bias, f.struct, f.chart]; if (all.some((v) => v === 0)) return null; return all.every((v) => v === d); } },
];
// wolfe agree/disagree handled directionally below (fresh+recent share logic)
function wolfeState(f: Feat, side: string): "aligned" | "opposed" | null {
  const d = dirOf(side);
  const fresh = d === 1 ? (f.wBullFresh ? "aligned" : f.wBearFresh ? "opposed" : null) : (f.wBearFresh ? "aligned" : f.wBullFresh ? "opposed" : null);
  if (fresh) return fresh;
  const rec = d === 1 ? (f.wBullRecent ? "aligned" : f.wBearRecent ? "opposed" : null) : (f.wBearRecent ? "aligned" : f.wBullRecent ? "opposed" : null);
  return rec;
}

const days = [...new Set(covered.map((r) => r.o.day))].sort();
const mid = days[Math.floor(days.length / 2)]!;
const halves = { first: covered.filter((r) => r.o.day < mid), second: covered.filter((r) => r.o.day >= mid) };

const out: Record<string, any> = { base: cell(covered.map((r) => r.o.r)), halves: {}, cells: {} };
for (const [hn, pop] of Object.entries(halves)) out.halves[hn] = cell(pop.map((r) => r.o.r));

function evalDef(def: Def, pop: typeof covered) {
  const ag = pop.filter((r) => def.agree(r.f, r.o.side) === true).map((r) => r.o.r);
  const dis = pop.filter((r) => def.agree(r.f, r.o.side) === false).map((r) => r.o.r);
  return { agree: cell(ag), disagree: cell(dis) };
}
for (const def of DEFS) {
  const full = evalDef(def, covered);
  const h1r = evalDef(def, halves.first);
  const h2r = evalDef(def, halves.second);
  out.cells[def.name] = { full, first: h1r, second: h2r };
  const a = full.agree, d = full.disagree;
  console.log(`${def.name}: agree n=${a.n} meanR=${a.meanR.toFixed(3)} t=${a.tMean.toFixed(2)} | disagree n=${d.n} meanR=${d.meanR.toFixed(3)} t=${d.tMean.toFixed(2)} | halves agree ${h1r.agree.meanR.toFixed(3)}/${h2r.agree.meanR.toFixed(3)} disagree ${h1r.disagree.meanR.toFixed(3)}/${h2r.disagree.meanR.toFixed(3)}`);
}
// Wolfe: aligned vs opposed vs none, full + halves
function evalWolfe(pop: typeof covered) {
  const al = pop.filter((r) => wolfeState(r.f, r.o.side) === "aligned").map((r) => r.o.r);
  const op = pop.filter((r) => wolfeState(r.f, r.o.side) === "opposed").map((r) => r.o.r);
  const no = pop.filter((r) => wolfeState(r.f, r.o.side) === null).map((r) => r.o.r);
  return { aligned: cell(al), opposed: cell(op), none: cell(no) };
}
for (const [nm, pop] of [["full", covered], ["first", halves.first], ["second", halves.second]] as const) {
  const e = evalWolfe(pop);
  out.cells[`wolfe_${nm}`] = e;
  console.log(`wolfe_${nm}: aligned n=${e.aligned.n} meanR=${e.aligned.meanR.toFixed(3)} | opposed n=${e.opposed.n} meanR=${e.opposed.meanR.toFixed(3)} | none n=${e.none.n} meanR=${e.none.meanR.toFixed(3)}`);
}
// -- Side splits + double-conflict + Welch difference tests (added post-hoc on the
// same joined rows; counted in K_TESTS above) --
const meanV = (a: number[]) => a.reduce((s: number, v: number) => s + v, 0) / Math.max(a.length, 1);
const sdV = (a: number[]) => { const m = meanV(a); return Math.sqrt(meanV(a.map((v: number) => (v - m) ** 2))); };
const welch = (a: number[], b: number[]) => {
  const se = Math.sqrt(sdV(a) ** 2 / Math.max(a.length, 1) + sdV(b) ** 2 / Math.max(b.length, 1));
  return se > 0 ? (meanV(a) - meanV(b)) / se : 0;
};
function sideSplit(name: string, pred: (f: Feat, side: string) => boolean | null) {
  const r: Record<string, any> = {};
  for (const side of ["LONG", "SHORT"]) {
    const sub = covered.filter((rr) => rr.o.side === side);
    const ag = sub.filter((rr) => pred(rr.f, side) === true).map((rr) => rr.o.r);
    const di = sub.filter((rr) => pred(rr.f, side) === false).map((rr) => rr.o.r);
    r[side] = { agree: cell(ag), disagree: cell(di), welch: welch(ag, di) };
    console.log(`${name}_${side}: agree n=${r[side].agree.n} m=${r[side].agree.meanR.toFixed(3)} | disagree n=${r[side].disagree.n} m=${r[side].disagree.meanR.toFixed(3)} | welch=${r[side].welch.toFixed(2)}`);
  }
  out.cells[name + "_sides"] = r;
}
const dirOf2 = (s: string) => (s === "LONG" ? 1 : -1);
sideSplit("st_trend", (f, s) => (f.st === 0 ? null : f.st === dirOf2(s)));
sideSplit("bias_4h", (f, s) => (f.bias === 0 ? null : f.bias === dirOf2(s)));
{
  const dd = covered.filter((rr) => { const d = dirOf2(rr.o.side); return rr.f.st === -d && rr.f.bias === -d; }).map((rr) => rr.o.r);
  const rest = covered.filter((rr) => { const d = dirOf2(rr.o.side); return !(rr.f.st === -d && rr.f.bias === -d); }).map((rr) => rr.o.r);
  const A = cell(dd), B = cell(rest);
  out.cells["double_conflict"] = { conflict: A, rest: B, welch: welch(dd, rest) };
  console.log(`double_conflict: n=${A.n} m=${A.meanR.toFixed(3)} | rest n=${B.n} m=${B.meanR.toFixed(3)} | welch=${welch(dd, rest).toFixed(2)}`);
}
{
  const pres = covered.filter((rr) => wolfeState(rr.f, rr.o.side) !== null).map((rr) => rr.o.r);
  const abse = covered.filter((rr) => wolfeState(rr.f, rr.o.side) === null).map((rr) => rr.o.r);
  const A = cell(pres), B = cell(abse);
  out.cells["wolfe_presence"] = { present: A, absent: B, welch: welch(pres, abse) };
  console.log(`wolfe_presence: n=${A.n} m=${A.meanR.toFixed(3)} | absent n=${B.n} m=${B.meanR.toFixed(3)} | welch=${welch(pres, abse).toFixed(2)}`);
}
writeFileSync(OUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), bar: BAR, ...out }, null, 1));
console.log("wrote", OUT_PATH);
