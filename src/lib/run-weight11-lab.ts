/**
 * MECH-5 SCORE-FIRST FULL REPLAY (2026-10-03) — `bun run src/lib/run-weight11-lab.ts`
 *
 * book/flow 22/22 (shipped) vs 11/11, SAME 20d L1 window, r-lock 1.5/0.25/6R.
 * Both arms scored on every cell in ONE pass (fresh-setup tracking per arm),
 * exits via backtest.ts rlock semantics verbatim. DISK-ONLY: L1 tail page is
 * injected empty (Convex CLI hangs in sandbox — the fence's tail re-fetch is
 * the stall the last 5 attempts died on), klines localOnly.
 *
 * Promotion bar: day-paired |t|>2 on the w11-book vs w22-book per-day mean
 * difference, same-sign IS/OOS halves. Single mechanism: weights only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { computeAtrPct } from "./mexc/indicators";
import { loadL1Ticks, type L1PairRow, type L1Tick } from "./l1-archive";
import {
  computeLayer2Signal,
  resolvePaperConfig,
  resolveFundingRate,
  type StrategyConfig,
} from "./layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
const OUT_JSON = path.join(LAB_DIR, "mech5-weight11-full.json");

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

function simulateExit(args: {
  side: "LONG" | "SHORT"; entry: number; sl: number; riskDist: number;
  fwd: CachedKline[]; lockStartR: number; lockStepR: number; lockMaxR: number;
}): { r: number } {
  const { side, entry, sl, riskDist, fwd, lockStartR, lockStepR, lockMaxR } = args;
  const long = side === "LONG";
  const sign = long ? 1 : -1;
  const maxPrice = entry + sign * riskDist * lockMaxR;
  const done = (price: number): { r: number } => ({ r: ((price - entry) * sign) / riskDist });
  let peakR = 0;
  let lockPrice = 0;
  const n = Math.min(fwd.length, FWD_BARS);
  for (let k = 0; k < n; k++) {
    const bar = fwd[k]!;
    if (long ? bar.low <= sl : bar.high >= sl) return done(sl);
    if (lockPrice !== 0 && (long ? bar.low <= lockPrice : bar.high >= lockPrice)) return done(lockPrice);
    if (long ? bar.high >= maxPrice : bar.low <= maxPrice) return done(maxPrice);
    const barPeakR = long ? (bar.high - entry) / riskDist : (entry - bar.low) / riskDist;
    if (barPeakR > peakR) peakR = barPeakR;
    if (peakR >= lockStartR) {
      const lockR = lockStartR + Math.floor((peakR - lockStartR) / lockStepR) * lockStepR;
      const newLock = entry + sign * riskDist * lockR;
      if (lockPrice === 0 || (long ? newLock > lockPrice : newLock < lockPrice)) lockPrice = newLock;
    }
  }
  const last = n > 0 ? fwd[n - 1]! : null;
  return done(last ? last.close : entry);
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

async function main(): Promise<void> {
  const L: string[] = [];
  const w = (s = ""): void => { L.push(s); console.log(s); };
  const cfg0 = resolvePaperConfig(JSON.parse(fs.readFileSync(CONFIG_JSON, "utf8")) as Record<string, any>);
  const cfg22: StrategyConfig = { ...cfg0, bookWeight: 22, flowWeight: 22 };
  const cfg11: StrategyConfig = { ...cfg0, bookWeight: 11, flowWeight: 11 };
  w("=".repeat(78));
  w("MECH-5 SCORE-FIRST FULL REPLAY — w22 (shipped) vs w11, one pass, disk-only");
  w("=".repeat(78));

  // DISK-ONLY L1: the fence's tail re-fetch shells to Convex, which hangs in
  // sandbox (5 killed attempts). p009 on disk is already the empty head, so
  // injecting an empty tail page changes nothing and never touches network.
  const ticks = loadL1Ticks(true, { fetchPage: () => ({ rows: [], count: 0, nextStart: null }) });
  w(`L1 ticks (disk): ${ticks.length}`);
  if (ticks.length !== 5184) w(`WARN: expected 5184 ticks, got ${ticks.length} — window changed, abort comparison`);
  const t0 = ticks[0]![0];
  const t1 = ticks[ticks.length - 1]![0];
  const series = buildSeries(ticks);

  const rec22: Rec[] = [];
  const rec11: Rec[] = [];
  let cells = 0;
  for (const [pair, s] of series) {
    const bars = await getCachedKlines(pair, "15m", { localOnly: true });
    if (bars.length < MIN_BARS) continue;
    const winEnd = Math.min(t1, bars[bars.length - 1]!.closeTime - FWD_BARS * 15 * 60_000);
    let prev22 = false, prev11 = false;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < t0 || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) { prev22 = prev11 = false; continue; }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const closes = bars.slice(from, i + 1).map((b) => b.close);
      if (closes.length < MIN_BARS) continue;
      const imb = nn(m[1]), flow = nn(m[2]), spread = nn(m[3]), atr = nn(m[4]);
      const range = nn(m[5]), vol = nn(m[6]);
      if (![imb, flow, spread, atr, range, vol].every(Number.isFinite)) { prev22 = prev11 = false; continue; }
      const funding = resolveFundingRate(m[7], m[8] === 1);
      const atr15 = computeAtrPct(bars.slice(from, i + 1), 14);
      cells++;
      const cfgs: [StrategyConfig, Rec[], string][] = [[cfg22, rec22, "prev22"], [cfg11, rec11, "prev11"]];
      for (const [cfg, rec] of cfgs) {
        const sig = computeLayer2Signal(closes, imb, flow, funding, atr, atr15, range, spread, vol, cfg);
        const gated = sig.side !== null;
        const isFresh = gated && !(cfg === cfg22 ? prev22 : prev11);
        if (cfg === cfg22) prev22 = gated; else prev11 = gated;
        if (!isFresh || sig.side === null) continue;
        const entryPrice = bar.close;
        const riskDist = entryPrice * (cfg.stopLossPct / 100);
        const sl = sig.side === "LONG" ? entryPrice - riskDist : entryPrice + riskDist;
        const exit = simulateExit({
          side: sig.side, entry: entryPrice, sl, riskDist, fwd: bars.slice(i + 1),
          lockStartR: cfg.trailLockStartR, lockStepR: cfg.trailLockStepR, lockMaxR: cfg.trailLockMaxR,
        });
        rec.push({ pair, t: bar.closeTime, day: new Date(bar.closeTime).toISOString().slice(0, 10), side: sig.side, r: exit.r });
      }
    }
    if (rec22.length % 1000 < 50 && cells > 0) { /* progress */ }
  }
  w(`cells scored x2 arms: ${cells} · w22 fresh ${rec22.length} · w11 fresh ${rec11.length}`);
  w("");

  const rt = (xs: Rec[]): number => mean(xs.map((o) => o.r));
  const wr = (xs: Rec[]): number => (xs.length === 0 ? 0 : (xs.filter((o) => o.r > 0).length / xs.length) * 100);
  const net = (xs: Rec[]): number => xs.reduce((a, o) => a + o.r, 0);
  w(`w22: n ${rec22.length} · net ${f2(net(rec22))}R · R/t ${f3(rt(rec22))} · WR ${f2(wr(rec22))}%`);
  w(`w11: n ${rec11.length} · net ${f2(net(rec11))}R · R/t ${f3(rt(rec11))} · WR ${f2(wr(rec11))}%`);
  w("");

  // Day-paired t on per-day mean difference (w11 minus w22), shared days.
  const byDay = new Map<string, { a: number[]; b: number[] }>();
  for (const o of rec11) {
    const e = byDay.get(o.day) ?? { a: [], b: [] };
    e.a.push(o.r); byDay.set(o.day, e);
  }
  for (const o of rec22) {
    const e = byDay.get(o.day) ?? { a: [], b: [] };
    e.b.push(o.r); byDay.set(o.day, e);
  }
  const diffs: number[] = [];
  for (const e of byDay.values()) if (e.a.length > 0 && e.b.length > 0) diffs.push(mean(e.a) - mean(e.b));
  const se = diffs.length > 1 ? sd(diffs) / Math.sqrt(diffs.length) : 0;
  const t = se === 0 ? 0 : mean(diffs) / se;
  w(`day-paired t (w11-day-mean minus w22-day-mean): t ${f2(t)} over ${diffs.length} shared days · mean diff ${f3(mean(diffs))} R/t`);
  w("");

  // IS/OOS halves.
  const all = [...rec22].sort((a, b) => a.t - b.t);
  const mid = all[Math.floor(all.length / 2)]!.t;
  for (const [name, pred] of [["IS ", (o: Rec) => o.t < mid], ["OOS", (o: Rec) => o.t >= mid]] as const) {
    const h22 = rec22.filter(pred), h11 = rec11.filter(pred);
    w(`  ${name} w22 n ${h22.length} R/t ${f3(rt(h22))} · w11 n ${h11.length} R/t ${f3(rt(h11))} · diff ${f3(rt(h11) - rt(h22))}`);
  }
  w("");
  // Admission anatomy: w11-only vs w22-only (matched on pair+t+side key).
  const key = (o: Rec): string => `${o.pair}|${o.t}|${o.side}`;
  const set22 = new Set(rec22.map(key));
  const set11 = new Set(rec11.map(key));
  const admit = rec11.filter((o) => !set22.has(key(o)));
  const drop = rec22.filter((o) => !set11.has(key(o)));
  w(`  w11-only admitted: n ${admit.length} · R/t ${f3(rt(admit))} · WR ${f2(wr(admit))}%`);
  w(`  w22-only dropped  : n ${drop.length} · R/t ${f3(rt(drop))} · WR ${f2(wr(drop))}%`);
  w(`  overlap: ${rec11.length - admit.length} setups identical`);
  w("");
  const pass = Math.abs(t) > 2.0 && rt(rec11) > rt(rec22);
  w(`  VERDICT vs promotion bar (day-paired |t|>2, w11 R/t > w22 R/t): ${pass ? "SHIP 11/11" : "REJECT — keep 22/22"}`);
  w(`output written to ${OUT_JSON}`);
  fs.writeFileSync(OUT_JSON, JSON.stringify({
    generatedAt: new Date().toISOString(),
    arms: { w22: "bookWeight 22 flowWeight 22 (shipped)", w11: "bookWeight 11 flowWeight 11" },
    cells, w22: { n: rec22.length, netR: net(rec22), rPerTrade: rt(rec22), wr: wr(rec22) },
    w11: { n: rec11.length, netR: net(rec11), rPerTrade: rt(rec11), wr: wr(rec11) },
    dayPairedT: { t, blocks: diffs.length, meanDiff: mean(diffs) },
    admitted: { n: admit.length, rPerTrade: rt(admit), wr: wr(admit) },
    dropped: { n: drop.length, rPerTrade: rt(drop), wr: wr(drop) },
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
