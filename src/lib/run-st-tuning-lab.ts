#!/usr/bin/env bun
/**
 * ST TUNING LAB — SuperTrend in the score + deletion study, full replay.
 *
 * Replays the 2-sided L1 window (data/lab/2sided-l1, disk-only: the Convex
 * tail fetch hangs in sandbox, and p009 on disk is already the empty head —
 * same fence as run-weight11-lab.ts) through TODAY's computeLayer2Signal,
 * one pass, per-arm fresh-setup tracking, exits via lab-replay.ts
 * simulateExit (byte-identical to run-2sided-score-lab.ts's local copy).
 *
 * ARMS (14, pre-specified — multiplicity bar sqrt(2·ln 14) ≈ 2.30):
 *   base        today's production scoring on the Sep window (validates close
 *               to the stored 5,054; the delta is the vetoes shipped since)
 *   stBonus4/8  ST chart-trend agreement credits the side +W
 *   stPenalty8  ST disagreement charges the side -W (soft veto)
 *   stSym8      symmetric ±W/2
 *   stVeto      hard veto: skip setups whose side opposes the ST trend
 *               (ST read off the scorer's own "st" component — same 400-bar
 *               window the term arms use, zero score impact)
 *   noBook/noFlow/noEma/noGap — delete one signal term each
 *   noTrendGate/noStretch/noRsiGuard — delete one setup veto each
 *
 * STATS: per-arm n/netR/R-t/WR, day-paired t of each arm vs base over shared
 * days, IS/OOS day halves, admission anatomy (arm-only vs base-only).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { computeAtrPct } from "./mexc/indicators";
import { loadL1Ticks, type L1PairRow, type L1Tick } from "./l1-archive";
import { simulateExit } from "./lab-replay";
import {
  computeLayer2Signal,
  resolvePaperConfig,
  resolveFundingRate,
  type StrategyConfig,
} from "./layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
const OUT_JSON = path.join(LAB_DIR, "st-tuning-lab.json");

const EMA_KLINE_BARS = 400;
const MIN_BARS = 60;
const L1_MAX_STALE_MS = 20 * 60_000;
const FWD_BARS = 192;

type PairSeries = { ts: number[]; rows: L1PairRow[] };
function buildSeries(ticks: L1Tick[]): Map<string, PairSeries> {
  const byPair = new Map<string, PairSeries>();
  for (const [ts, pairs] of ticks) {
    for (const row of pairs) {
      let s = byPair.get(row[0]);
      if (!s) { s = { ts: [], rows: [] }; byPair.set(row[0], s); }
      s.ts.push(ts);
      s.rows.push(row);
    }
  }
  return byPair;
}
function l1At(s: PairSeries, t: number): L1PairRow | null {
  let lo = 0, hi = s.ts.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.ts[mid]! <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (best < 0 || t - s.ts[best]! > L1_MAX_STALE_MS) return null;
  return s.rows[best]!;
}

type Rec = { pair: string; t: number; day: string; side: "LONG" | "SHORT"; r: number };
const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
const sd = (xs: number[]): number => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
};
const nn = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : NaN);
const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : "  -  ");
const f3 = (x: number): string => (Number.isFinite(x) ? x.toFixed(3) : "   -   ");

type Arm = { name: string; desc: string; cfg: StrategyConfig; veto: boolean };
function stComp(sig: ReturnType<typeof computeLayer2Signal>): number | null {
  const c = sig.components.find((k) => k.k === "st");
  return typeof c?.v === "number" ? c.v : null;
}

async function main(): Promise<void> {
  const only = process.argv[2] ?? null; // optional single-arm filter (batching)
  const cfg0 = resolvePaperConfig(JSON.parse(fs.readFileSync(CONFIG_JSON, "utf8")) as Record<string, any>);
  const stBase: StrategyConfig = { ...cfg0, stMode: "bonus", stWeight: 0 }; // measure ST, apply nothing
  const ARMS: Arm[] = [
    { name: "base", desc: "production scoring", cfg: cfg0, veto: false },
    { name: "stBonus4", desc: "ST agree +4", cfg: { ...cfg0, stMode: "bonus", stWeight: 4 }, veto: false },
    { name: "stBonus8", desc: "ST agree +8", cfg: { ...cfg0, stMode: "bonus", stWeight: 8 }, veto: false },
    { name: "stPenalty8", desc: "ST disagree -8", cfg: { ...cfg0, stMode: "penalty", stWeight: 8 }, veto: false },
    { name: "stSym8", desc: "ST symmetric ±4", cfg: { ...cfg0, stMode: "symmetric", stWeight: 8 }, veto: false },
    { name: "stVeto", desc: "hard veto on ST disagree", cfg: stBase, veto: true },
    { name: "noBook", desc: "delete book term", cfg: { ...cfg0, bookWeight: 0 }, veto: false },
    { name: "noFlow", desc: "delete flow term", cfg: { ...cfg0, flowWeight: 0 }, veto: false },
    { name: "noEma", desc: "delete EMA cross term", cfg: { ...cfg0, noEmaTerm: true }, veto: false },
    { name: "noGap", desc: "delete gap bonus", cfg: { ...cfg0, gapThreshold: Number.POSITIVE_INFINITY }, veto: false },
    { name: "noTrendGate", desc: "delete hard EMA gates", cfg: { ...cfg0, longTrendGate: false, shortTrendGate: false }, veto: false },
    { name: "noStretch", desc: "delete stretch veto", cfg: { ...cfg0, maxEmaStretchPct: 0 }, veto: false },
    { name: "noRsiGuard", desc: "delete RSI wick guard", cfg: { ...cfg0, rsiLongGuard: false }, veto: false },
  ];
  const arms = only ? ARMS.filter((a) => a.name === only) : ARMS;
  if (arms.length === 0) throw new Error(`unknown arm ${only}`);

  const ticks = loadL1Ticks(false, { fetchPage: () => ({ rows: [], count: 0, nextStart: null }) });
  console.log(`L1 ticks (disk): ${ticks.length}`);
  const t0 = ticks[0]![0];
  const t1 = ticks[ticks.length - 1]![0];
  const series = buildSeries(ticks);
  const recs = new Map<string, Rec[]>();
  for (const a of arms) recs.set(a.name, []);
  const prev = new Map<string, boolean>();
  let cells = 0;
  for (const [pair, s] of series) {
    const bars = await getCachedKlines(pair, "15m", { localOnly: true });
    if (bars.length < MIN_BARS) continue;
    const winEnd = Math.min(t1, bars[bars.length - 1]!.closeTime - FWD_BARS * 15 * 60_000);
    for (const a of arms) prev.set(pair + "|" + a.name, false);
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < t0 || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) { for (const a of arms) prev.set(pair + "|" + a.name, false); continue; }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const slice = bars.slice(from, i + 1);
      if (slice.length < MIN_BARS) continue;
      const closes = slice.map((b) => b.close);
      const imb = nn(m[1]), flow = nn(m[2]), spread = nn(m[3]), atr = nn(m[4]);
      const range = nn(m[5]), vol = nn(m[6]);
      if (![imb, flow, spread, atr, range, vol].every(Number.isFinite)) {
        for (const a of arms) prev.set(pair + "|" + a.name, false);
        continue;
      }
      const funding = resolveFundingRate(m[7], m[8] === 1);
      const atr15 = computeAtrPct(slice, 14);
      const highs = slice.map((b) => b.high);
      const lows = slice.map((b) => b.low);
      cells++;
      for (const a of arms) {
        const key = pair + "|" + a.name;
        const sig = computeLayer2Signal(closes, imb, flow, funding, atr, atr15, range, spread, vol, a.cfg, { high: highs, low: lows });
        let gated = sig.side !== null;
        if (gated && a.veto && sig.side !== null) {
          const st = stComp(sig);
          const want = sig.side === "LONG" ? 1 : -1;
          if (st !== null && st !== want) gated = false;
        }
        const isFresh = gated && !prev.get(key);
        prev.set(key, gated);
        if (!isFresh || sig.side === null) continue;
        const entryPrice = bar.close;
        const riskDist = entryPrice * (a.cfg.stopLossPct / 100);
        const sl = sig.side === "LONG" ? entryPrice - riskDist : entryPrice + riskDist;
        const exit = simulateExit({
          side: sig.side, entry: entryPrice, sl, riskDist, fwd: bars.slice(i + 1),
          lockStartR: a.cfg.trailLockStartR, lockStepR: a.cfg.trailLockStepR, lockMaxR: a.cfg.trailLockMaxR,
        });
        recs.get(a.name)!.push({ pair, t: bar.closeTime, day: new Date(bar.closeTime).toISOString().slice(0, 10), side: sig.side, r: exit.r });
      }
    }
  }
  const rt = (xs: Rec[]): number => mean(xs.map((o) => o.r));
  const wr = (xs: Rec[]): number => (xs.length === 0 ? 0 : (xs.filter((o) => o.r > 0).length / xs.length) * 100);
  const net = (xs: Rec[]): number => xs.reduce((a2, o) => a2 + o.r, 0);
  const out: Record<string, any> = { generatedAt: new Date().toISOString(), cells, arms: {} };
  // Filtered (batched) runs compare against the stored base rows so the
  // day-paired test and admission anatomy stay meaningful arm by arm.
  let base = recs.get("base");
  if (!base && fs.existsSync(OUT_JSON)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_JSON, "utf8"));
      if (Array.isArray(prev.arms?.base?.rows)) base = prev.arms.base.rows;
    } catch { /* fall through */ }
  }
  base = base ?? recs.get(arms[0]!.name)!;
  for (const a of arms) {
    const rec = recs.get(a.name)!;
    // day-paired t of arm-day-mean minus base-day-mean over shared days
    const byDay = new Map<string, { x: number[]; b: number[] }>();
    for (const o of rec) { const e = byDay.get(o.day) ?? { x: [], b: [] }; e.x.push(o.r); byDay.set(o.day, e); }
    for (const o of base) { const e = byDay.get(o.day) ?? { x: [], b: [] }; e.b.push(o.r); byDay.set(o.day, e); }
    const diffs: number[] = [];
    for (const e of byDay.values()) if (e.x.length > 0 && e.b.length > 0) diffs.push(mean(e.x) - mean(e.b));
    const se = diffs.length > 1 ? sd(diffs) / Math.sqrt(diffs.length) : 0;
    const t = se === 0 ? 0 : mean(diffs) / se;
    const all = [...rec].sort((x, y) => x.t - y.t);
    const mid = all.length > 0 ? all[Math.floor(all.length / 2)]!.t : 0;
    const is = rec.filter((o) => o.t < mid), oos = rec.filter((o) => o.t >= mid);
    const key = (o: Rec): string => `${o.pair}|${o.t}|${o.side}`;
    const setB = new Set(base.map(key));
    const setA = new Set(rec.map(key));
    const admit = rec.filter((o) => !setB.has(key(o)));
    const drop = base.filter((o) => !setA.has(key(o)));
    out.arms[a.name] = {
      desc: a.desc, n: rec.length, netR: net(rec), rPerTrade: rt(rec), wr: wr(rec),
      dayPairedVsBase: { t, blocks: diffs.length, meanDiff: mean(diffs) },
      is: { n: is.length, rPerTrade: rt(is) }, oos: { n: oos.length, rPerTrade: rt(oos) },
      admitted: { n: admit.length, rPerTrade: rt(admit), wr: wr(admit) },
      dropped: { n: drop.length, rPerTrade: rt(drop), wr: wr(drop) },
      rows: rec,
    };
    console.log(`${a.name}: n ${rec.length} · net ${f2(net(rec))}R · R/t ${f3(rt(rec))} · WR ${f2(wr(rec))}% · vsBase t ${f2(t)}/${diffs.length}d Δ ${f3(mean(diffs))} · IS ${f3(rt(is))} / OOS ${f3(rt(oos))} · admit n ${admit.length} R/t ${f3(rt(admit))} · drop n ${drop.length} R/t ${f3(rt(drop))}`);
  }
  // Merge with existing output when running a filtered arm (batching).
  let merged = out;
  if (only && fs.existsSync(OUT_JSON)) {
    merged = JSON.parse(fs.readFileSync(OUT_JSON, "utf8"));
    merged.generatedAt = out.generatedAt;
    merged.cells = out.cells;
    for (const [k, v] of Object.entries(out.arms)) (merged.arms as any)[k] = v;
  }
  fs.writeFileSync(OUT_JSON, JSON.stringify(merged, null, 2));
  console.log(`wrote ${OUT_JSON}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
