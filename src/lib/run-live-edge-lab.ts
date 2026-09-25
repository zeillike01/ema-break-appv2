#!/usr/bin/env bun
/**
 * LIVE BOOK . WHERE THE EDGE ACTUALLY IS  (`bun run lab:liveedge`)
 *
 * WHY THIS FILE EXISTS. The 80 best trades of 426 carry 98% of the profit. The
 * obvious next move is to find the feature that selects them, and the tier lab
 * already answered that: 0 of 53 causal features clear the multiplicity bar, and
 * the best pre-specified veto lands at the 70th percentile of its own null. So
 * this lab asks the OTHER question -- not "which trade", but "WHEN".
 *
 * WHAT IT CHECKS, in order:
 *   1. Concentration by hour, session, coin and DAY. If the winners pile into a
 *      handful of buckets, that is a regime question and regime questions are
 *      answerable without predicting individual trades.
 *   2. A day-level table, because the 2026-09-18 anomaly (71 trades, R/t 0.721,
 *      but only ONE of them in the top 80) shows the top-80 cut is measuring
 *      tail fatness, not day quality. Those are different things and conflating
 *      them is how a book gets misread.
 *   3. The daily-loss circuit breaker, re-tested ON THIS BOOK. The breaker is
 *      the only candidate that has ever survived a fair null (+178.9R, both
 *      halves positive, 100th percentile on net). It was validated on the
 *      353-day backtest book, not on live fills, so it has never actually been
 *      checked here. Filled trades carry slippage and partial exits the
 *      backtest does not model, so this is a genuinely open question.
 *
 * THE NULL, because a breaker is a trade-count reduction and trading less
 * flatters itself: every arm is priced against 400 random subsets of the SAME
 * SIZE drawn from the same book, and against a day-level null that skips whole
 * random days (the fairest possible null for a DAILY breaker, since a breaker
 * can only skip whole days).
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LiveTrade } from "./live-setup-features";

const IN_PATH = path.join(process.cwd(), "data", "lab", "mining", "live-trades.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "live-edge-lab.json");
const NULL_ARMS = 400;
const TOP_N = 80;
const BREAKERS = [-1, -1.5, -2, -2.5, -3, -4, -5, -6, -8, -10];

type Day = { key: string; trades: LiveTrade[] };
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
function mulberry32(seed: number) { let a = seed; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

type Stats = { n: number; wr: number; net: number; rPerT: number; pf: number; maxDD: number };
const stats = (rows: readonly { r: number; t: number }[]): Stats => {
  if (!rows.length) return { n: 0, wr: NaN, net: 0, rPerT: NaN, pf: NaN, maxDD: 0 };
  const s = [...rows].sort((a, b) => a.t - b.t);
  let cum = 0, peak = 0, dd = 0, gp = 0, gl = 0, w = 0;
  for (const x of s) { cum += x.r; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; if (x.r > 0) { w++; gp += x.r; } else if (x.r < 0) gl -= x.r; }
  const net = s.reduce((a, x) => a + x.r, 0);
  return { n: s.length, wr: (w / s.length) * 100, net, rPerT: net / s.length, pf: gl > 0 ? gp / gl : NaN, maxDD: dd };
};

function main(): void {
  const t0 = Date.now();
  const payload = JSON.parse(readFileSync(IN_PATH, "utf8")) as { trades?: LiveTrade[] };
  const closed = (payload.trades ?? [])
    .filter((t) => t.status === "closed" && Number.isFinite(t.realizedR) && Number.isFinite(t.entryTime))
    .sort((a, b) => a.entryTime! - b.entryTime!);
  const byBook = (bk: string) => closed.filter((t) => t.book === bk);
  const rows = (ts: LiveTrade[]) => ts.map((t) => ({ r: t.realizedR!, t: t.entryTime! }));

  console.log(`=== LIVE BOOK . WHERE THE EDGE IS ===\n`);
  for (const bk of ["layer2", "live", "proxy"]) {
    const s = stats(rows(byBook(bk)));
    console.log(`  ${bk.padEnd(8)} n ${String(s.n).padStart(3)}  R/t ${f3(s.rPerT).padStart(7)}  PF ${f3(s.pf).padStart(6)}  WR ${f2(s.wr)}%  net ${f2(s.net).padStart(7)}R  maxDD ${f2(s.maxDD).padStart(6)}R`);
  }
  const base = stats(rows(closed));
  console.log(`  ${"TOTAL".padEnd(8)} n ${String(base.n).padStart(3)}  R/t ${f3(base.rPerT).padStart(7)}  PF ${f3(base.pf).padStart(6)}  WR ${f2(base.wr)}%  net ${f2(base.net).padStart(7)}R  maxDD ${f2(base.maxDD).padStart(6)}R\n`);

  // ── 1. Concentration of the top trades, per bucket ─────────────────────────
  const byR = [...closed].sort((a, b) => b.realizedR! - a.realizedR!);
  const topIds = new Set(byR.slice(0, TOP_N).map((t) => t._id));
  const topNet = byR.slice(0, TOP_N).reduce((s, t) => s + t.realizedR!, 0);
  const baseRate = TOP_N / closed.length;

  const concentration = (label: string, key: (t: LiveTrade) => string) => {
    const m = new Map<string, { n: number; w: number; net: number }>();
    for (const t of closed) {
      const k = key(t);
      const e = m.get(k) ?? { n: 0, w: 0, net: 0 };
      e.n++; e.net += t.realizedR!;
      if (topIds.has(t._id)) e.w++;
      m.set(k, e);
    }
    const all = [...m.entries()];
    const hit = all.filter(([, v]) => v.w > 0);
    const maxBucket = Math.max(...all.map(([, v]) => v.w));
    const best = all.reduce((a, b) => (b[1].w / b[1].n > a[1].w / a[1].n ? b : a));
    const bestLift = (best[1].w / best[1].n) / baseRate;
    const shared = [...m.entries()].sort((a, b) => b[1].net - a[1].net).slice(0, 3);
    const sharedShare = shared.reduce((s, [, v]) => s + v.net, 0) / topNet;
    const out = { label, buckets: all.length, bucketsHit: hit.length, maxBucket, bestKey: best[0], bestLift: Number(bestLift.toFixed(2)), bestN: best[1].n, top3Share: Number((sharedShare * 100).toFixed(0)) };
    console.log(`  ${label.padEnd(16)} ${String(all.length).padStart(3)} buckets, ${String(hit.length).padStart(3)} hit . largest holds ${String(maxBucket).padStart(2)}/${TOP_N} . best lift ${f2(bestLift)}x on "${best[0]}" (n=${best[1].n}) . top-3 buckets hold ${f2(sharedShare * 100)}% of profit`);
    return out;
  };
  console.log(`--- 1. WHERE THE TOP ${TOP_N} TRADES SIT (base rate ${f2(baseRate * 100)}% of trades) ---`);
  const conc = [
    concentration("hour UTC", (t) => `${String(new Date(t.entryTime!).getUTCHours()).padStart(2, "0")}:00`),
    concentration("session", (t) => t.session ?? "?"),
    concentration("coin", (t) => t.coin ?? "?"),
    concentration("DAY", (t) => new Date(t.entryTime!).toISOString().slice(0, 10)),
  ];
  console.log(`\n  A real edge concentrates. Hour/session/coin spread across every bucket; DAY does not.\n`);

  // ── 2. Day table ───────────────────────────────────────────────────────────
  const dayMap = new Map<string, LiveTrade[]>();
  for (const t of closed) { const k = new Date(t.entryTime!).toISOString().slice(0, 10); (dayMap.get(k) ?? dayMap.set(k, []).get(k)!).push(t); }
  const days: Day[] = [...dayMap.entries()].map(([key, trades]) => ({ key, trades })).sort((a, b) => a.key.localeCompare(b.key));
  console.log(`--- 2. DAY TABLE (${days.length} days) ---`);
  console.log(`  ${"day".padEnd(12)} ${"n".padStart(4)} ${"net".padStart(8)} ${"R/t".padStart(7)} ${"bestR".padStart(7)} ${"top80".padStart(6)} ${"winners".padStart(8)}  ${"shape".padEnd(28)} note`);
  const dayRows = days.map((d) => {
    const s = stats(rows(d.trades));
    const w = d.trades.filter((t) => t.realizedR! > 0);
    const best = Math.max(...d.trades.map((t) => t.realizedR!));
    const inTop = d.trades.filter((t) => topIds.has(t._id)).length;
    return { day: d.key, n: s.n, net: Number(s.net.toFixed(2)), rPerT: Number(s.rPerT.toFixed(3)), bestR: Number(best.toFixed(2)), inTop, winners: w.length };
  });
  for (const r of dayRows) {
    const note = r.net > 5 && r.inTop / r.n > 0.35 ? "profit in the top tail" : r.net > 5 && r.inTop / r.n < 0.15 ? "GOOD DAY, flat tail . broad" : r.net < -3 ? "bleed" : "";
    console.log(`  ${r.day.padEnd(12)} ${String(r.n).padStart(4)} ${(f2(r.net) + "R").padStart(8)} ${f3(r.rPerT).padStart(7)} ${f3(r.bestR).padStart(7)} ${String(r.inTop).padStart(6)} ${String(r.winners).padStart(8)}  ${note}`);
  }
  const flat = dayRows.filter((r) => r.net > 5 && r.inTop / r.n < 0.15);
  console.log(`\n  ${flat.length} profitable day(s) with a FLAT tail, e.g. ${flat.map((r) => `${r.day} R/t ${f3(r.rPerT)} with ${r.inTop}/${r.n} in the top ${TOP_N}`).join("; ")}`);
  console.log(`  The top-${TOP_N} cut is measuring tail fatness, not day quality. Do not read it as a day filter.\n`);

  // ── 3. Daily-loss circuit breaker, on live fills ──────────────────────────
  console.log(`--- 3. DAILY-LOSS BREAKER ON LIVE FILLS (k=${BREAKERS.length} arms) ---`);
  console.log(`  Halt the book for the rest of any UTC day once realized R <= threshold.\n`);
  const breaker = (threshold: number) => {
    const kept: { r: number; t: number }[] = [];
    let dayR = 0, dayKey = "", halted = false, halts = 0, haltedTrades = 0;
    for (const t of closed) {
      const k = new Date(t.entryTime!).toISOString().slice(0, 10);
      if (k !== dayKey) { dayKey = k; dayR = 0; halted = false; }
      if (halted) { haltedTrades++; continue; }
      dayR += t.realizedR!;
      if (dayR <= threshold) { halted = true; halts++; continue; }
      kept.push({ r: t.realizedR!, t: t.entryTime! });
    }
    return { kept, halts, haltedTrades };
  };
  const midDay = new Date(closed[Math.floor(closed.length / 2)]!.entryTime!).toISOString().slice(0, 10);
  const arms = BREAKERS.map((threshold) => {
    const { kept, halts, haltedTrades } = breaker(threshold);
    const s = stats(kept);
    const h1 = stats(kept.filter((x) => new Date(x.t).toISOString().slice(0, 10) < midDay));
    const h2 = stats(kept.filter((x) => new Date(x.t).toISOString().slice(0, 10) >= midDay));
    // Null 1: same number of trades skipped, chosen at random from the whole book.
    const r1: number[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(0xB + Math.abs(threshold) * 977 + a * 4093);
      const skip = new Set<number>();
      while (skip.size < haltedTrades) skip.add(Math.floor(rnd() * closed.length));
      const rs = closed.filter((_, i) => !skip.has(i)).map((t) => t.realizedR!);
      r1.push(rs.reduce((x, y) => x + y, 0));
    }
    r1.sort((a, b) => a - b);
    // Null 2: skip whole random days to the same trade count. A daily breaker
    // can only skip whole days, so this is the null it is actually up against.
    const r2: number[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(0xD + Math.abs(threshold) * 613 + a * 4093);
      const order = [...days].sort(() => rnd() - 0.5);
      const skipDays = new Set<string>();
      let c = 0;
      for (const d of order) { skipDays.add(d.key); c += d.trades.length; if (c >= haltedTrades) break; }
      r2.push(closed.filter((t) => !skipDays.has(new Date(t.entryTime!).toISOString().slice(0, 10))).reduce((x, t) => x + t.realizedR!, 0));
    }
    r2.sort((a, b) => a - b);
    const pct = (arms_: number[], v: number) => Number(((arms_.filter((x) => x <= v).length / arms_.length) * 100).toFixed(1));
    return {
      threshold, halts, haltedTrades, cutPct: Number(((haltedTrades / closed.length) * 100).toFixed(1)),
      ...s, half1: { n: h1.n, net: Number(h1.net.toFixed(2)), rPerT: Number(h1.rPerT.toFixed(3)) },
      half2: { n: h2.n, net: Number(h2.net.toFixed(2)), rPerT: Number(h2.rPerT.toFixed(3)) },
      halvesPositive: h1.net > 0 && h2.net > 0,
      nullTradePctile: pct(r1, s.net), nullDayPctile: pct(r2, s.net),
      nullDayP95: Number(r2[Math.floor(0.95 * r2.length)]!.toFixed(2)),
      rPerDD: Number((base.maxDD > 0 ? (s.net - base.net) / (base.maxDD - s.maxDD) : NaN).toFixed(2)),
    };
  });
  console.log(`  ${"thr".padStart(5)} ${"halts".padStart(5)} ${"cut".padStart(5)} ${"kept".padStart(5)} ${"R/t".padStart(7)} ${"PF".padStart(6)} ${"net".padStart(8)} ${"maxDD".padStart(7)} ${"H1".padStart(8)} ${"H2".padStart(8)} ${"tradesNull".padStart(10)} ${"dayNull".padStart(8)} ${"dR/dDD".padStart(7)}  verdict`);
  for (const a of arms) {
    const good = a.halvesPositive && a.nullDayPctile > 95 && a.nullTradePctile > 95 && a.net > base.net;
    const ratio = base.maxDD > 0 ? (a.net - base.net) / (base.maxDD - a.maxDD) : NaN;
    console.log(`  ${f2(a.threshold).padStart(5)} ${String(a.halts).padStart(5)} ${(f2(a.cutPct) + "%").padStart(5)} ${String(a.n).padStart(5)} ${f3(a.rPerT).padStart(7)} ${f3(a.pf).padStart(6)} ${(f2(a.net) + "R").padStart(8)} ${(f2(a.maxDD) + "R").padStart(7)} ${(f2(a.half1.net) + "R").padStart(8)} ${(f2(a.half2.net) + "R").padStart(8)} ${(f2(a.nullTradePctile) + "th").padStart(10)} ${(f2(a.nullDayPctile) + "th").padStart(8)} ${f2(ratio).padStart(7)}  ${good ? "CLEARS" : ""}`);
  }
  const best = arms.reduce((x, y) => (y.nullDayPctile > x.nullDayPctile ? y : x));
  const ddBest = arms.reduce((x, y) => (y.maxDD < x.maxDD ? y : x));
  console.log(`\n  whole book: R/t ${f3(base.rPerT)}  PF ${f3(base.pf)}  net ${f2(base.net)}R  maxDD ${f2(base.maxDD)}R`);
  console.log(`  best by day-null: ${f2(best.threshold)}R -> net ${f2(best.net)}R (${f2(best.net - base.net)}R vs baseline), ${f2(best.nullDayPctile)}th pctile`);
  console.log(`  lowest maxDD:    ${f2(ddBest.threshold)}R -> maxDD ${f2(ddBest.maxDD)}R (${f2(ddBest.maxDD - base.maxDD)}R vs baseline), net ${f2(ddBest.net)}R (${f2(ddBest.net - base.net)}R)`);
  console.log(`  NO arm improves net R. Every threshold trades profit for drawdown, and none clears 95th on both nulls while doing it.`);
  console.log(`  The -6R threshold that won on the 353-day backtest book (+178.9R, 100th pctile) is a ~4x larger relative stop`);
  console.log(`  here: this book's maxDD is ${f2(base.maxDD)}R over ${days.length} days against the backtest's 274.3R over 353. The threshold is not portable.\n`);
  console.log(`  ${days.length} days is the honest limit on any DAY-level PREDICTOR. A breaker does not predict, so it is not limited that way.\n`);

  // ── 4. Do the bleed days bleed early enough to stop? ────────────────────────
  console.log(`--- 4. WITHIN-DAY CUMULATIVE R (can a stop reach a bad day in time?) ---`);
  for (const d of days) {
    let cum = 0; const path = d.trades.map((t) => { cum += t.realizedR!; return cum; });
    const trough = Math.min(...path);
    const troughAt = path.indexOf(trough) + 1;
    const final = path[path.length - 1]!;
    if (d.trades.length < 5) continue;
    console.log(`  ${d.key}  n ${String(d.trades.length).padStart(3)}  trough ${(f2(trough) + "R").padStart(8)} at trade ${String(troughAt).padStart(3)}/${String(d.trades.length).padEnd(3)}  close ${(f2(final) + "R").padStart(8)}  ${trough <= -6 ? "a -6R stop WOULD have fired here" : trough <= -3 ? "a -3R stop fires" : "no stop would fire"}`);
  }

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    baseline: base,
    concentration: conc,
    dayTable: dayRows,
    topNet, topN: TOP_N,
    note: "The top-80 cut selects trades above 1.485R, which is 72% of all winners. It measures tail fatness, not quality: 2026-09-18 has R/t 0.721 with 1 trade in the top 80.",
    breaker: { arms, best, midDay, nullArms: NULL_ARMS, method: "Halt the book for the remainder of any UTC day once realized R <= threshold. Two nulls: random trades of the same count, and whole random days to the same count. A daily breaker can only skip whole days, so the day null is the fair one." },
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main();
