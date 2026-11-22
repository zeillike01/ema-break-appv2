#!/usr/bin/env bun
/**
 * LONG WINNERS vs LONG LOSERS — the rerunnable version of the 2026-11-21 study.
 *
 *   bun convex data paperTrades --limit 3000 --format jsonLines \
 *     | bun run src/lib/run-long-winner-lab.ts --book=paper
 *
 *   bun convex data liveTrades  --limit 1000 --format jsonLines \
 *     | bun run src/lib/run-long-winner-lab.ts --book=live
 *
 *   bun run src/lib/run-long-winner-lab.ts /path/to/layer2-dump.json
 *
 * WHY THIS EXISTS. The 2026-11-21 LONG study was four throwaway Python passes
 * over one dump. The SHORT side had a lab; the LONG side did not, so every
 * follow-up question ("is the BTC-trend split still there?") meant rewriting
 * the passes. This is the same study, made rerunnable: the 4H stamp fields
 * added in commit bd9b4955 were null on that whole cohort, so the answer to
 * "does BTC extension explain LONG wins" could not be computed at all. Once
 * entries carry those stamps, re-running this prints the answer instead of a
 * coverage hole.
 *
 * THE POPULATION. Closed LONGs only, rows carrying a numeric realizedR. Every
 * feature is read from a field stamped at ENTRY or at CLOSE on the trade row —
 * nothing is reconstructed from klines here, so a rerun reflects exactly what
 * the book recorded. Fields that are missing are reported as coverage, never
 * silently imputed: on the 2026-11-21 cohort the entire 4H stamp block was
 * null, and a study that quietly drops those columns would have looked
 * complete while testing nothing.
 *
 * WHAT THE GATES ARE, AND ARE NOT. The candidate gates below are
 * counterfactual: "keep" means the trade would still be allowed, "drop" means
 * it would have been blocked. They are NOT promotions. Every one of them lost
 * money on the 2026-11-21 cohort, and a gate that separates here still has to
 * survive a forward run before it can be armed. The discipline the SHORT side
 * used is kept: AUC with a Hanley–McNeil z, per-day leave-one-out deltas, a
 * 5,000-draw seeded bootstrap, and a first-half / second-half split, because a
 * split that reverses between halves is a regime artifact, not an edge.
 *
 * TIE HANDLING. AUC uses average ranks, so a feature that is pinned on one
 * value (longScore sat at ~27.4 on the whole cohort) reports AUC ≈ 0.5 and
 * z ≈ 0 instead of a fake separation.
 *
 * Deterministic: the bootstrap uses a fixed seed, and rows are ordered by
 * entryTime, so the same input always prints the same numbers.
 */

import * as fs from "node:fs";
import {
  FEATURES,
  LONG_GATES,
  STABILITY_GATES,
  auc,
  aucZ,
  detectBook,
  isWin,
  mean,
  median,
  num,
  pht,
  phtDay,
  phtStamp,
  propZ,
  realizedR,
  selectLongs,
  stampCoverage,
  str,
  welchZ,
  type BookLabel,
  type Row,
} from "./long-winner-study";

const rs = realizedR;

// ── Input ────────────────────────────────────────────────────────────────────

const BOOTSTRAP_DRAWS = 5_000;
const BOOTSTRAP_SEED = 7;
const MIN_SIDE = 20; // a feature needs this many winners AND losers to print

function readArg(prefix: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function readRaw(): string {
  const fileArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (fileArg) return fs.readFileSync(fileArg, "utf8");
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function unwrap(parsed: unknown): Row[] {
  if (Array.isArray(parsed)) return parsed as Row[];
  if (parsed && typeof parsed === "object") {
    const value = (parsed as { value?: unknown }).value;
    if (Array.isArray(value)) return value as Row[];
  }
  return [];
}

/**
 * Accepts three shapes so the lab runs on whatever the operator has:
 *  · Convex CLI --format jsonLines (one document per line)
 *  · a saved REST response, { status, value: [...] }
 *  · a bare array of rows
 */
function readRows(raw: string): Row[] {
  const text = raw.trim();
  if (!text) return [];
  const direct = (() => {
    try {
      return unwrap(JSON.parse(text));
    } catch {
      return [];
    }
  })();
  if (direct.length) return direct;
  const rows: Row[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t) as Row);
    } catch {
      throw new Error(`Line ${i + 1} is not JSON. Pipe jsonLines from Convex, or pass a JSON file.`);
    }
  }
  return rows;
}

const allRows = readRows(readRaw());
const explicitBook = readArg("--book=");
// No flag? Read the book off the rows. Defaulting to PAPER used to mislabel a
// liveTrades dump as paper; rows that identify neither book print UNKNOWN.
const book: BookLabel = explicitBook
  ? explicitBook === "live"
    ? "LIVE"
    : "PAPER"
  : detectBook(allRows);
if (allRows.length === 0) {
  console.error(
    "No rows read. Usage:\n" +
      "  bun convex data paperTrades --limit 3000 --format jsonLines | bun run src/lib/run-long-winner-lab.ts --book=paper\n" +
      "  bun run src/lib/run-long-winner-lab.ts /path/to/layer2-dump.json",
  );
  process.exit(1);
}

const longs = selectLongs(allRows);

if (longs.length === 0) {
  console.error(`No closed LONGs with a numeric realizedR in ${allRows.length} rows — nothing to study.`);
  process.exit(1);
}

// ── Stats ────────────────────────────────────────────────────────────────────
// mean/median/AUC/z live in ./long-winner-study, where a vitest pins them.
/** mulberry32 — small, fast, and seed-stable across Bun versions. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── Formatting ───────────────────────────────────────────────────────────────

function f(v: number | null, d = 2, sign = false): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return (sign && v >= 0 ? "+" : "") + v.toFixed(d);
}

function pct(wins: number, n: number): string {
  return n ? `${((wins / n) * 100).toFixed(1)}%` : "—";
}

function zf(v: number | null): string {
  return v === null ? "—" : f(v, 2, true);
}

function stars(z: number | null): string {
  if (z === null) return "";
  const a = Math.abs(z);
  return a >= 3 ? "***" : a >= 2.2 ? "**" : a >= 1.65 ? "*" : "";
}

function cohortLine(g: Row[]): string {
  if (!g.length) return "n=0";
  const R = g.map(rs);
  const wins = g.filter(isWin).length;
  const mfe = g
    .map((r) => num(r, "mfeR"))
    .filter((v): v is number => v !== null);
  const pnl = g.reduce((s, r) => s + (num(r, "pnlUsd") ?? 0), 0);
  const stops = g.filter((r) => str(r, "reason") === "Stop Loss").length;
  return (
    `n=${String(g.length).padStart(3)}  WR=${pct(wins, g.length).padStart(5)}  ` +
    `avgR=${f(mean(R), 3, true)}  medR=${f(median(R), 2, true)}  ` +
    `sumR=${f(R.reduce((s, x) => s + x, 0), 1, true)}  pnl=${f(pnl, 2, true)}  ` +
    `stops=${pct(stops, g.length).padStart(4)}  mfeMed=${f(median(mfe), 2)}`
  );
}

// ── Entry-time feature readers ───────────────────────────────────────────────
//
// FEATURES lives in ./long-winner-study. The extension readers derive from the
// raw 4H stamps, so a cohort without those stamps prints "skip (nW=0, nL=0)"
// for them — the coverage block above says how many LONGs carry each stamp.

const winners = longs.filter(isWin);
const losers = longs.filter((r) => !isWin(r));

// ── Report ───────────────────────────────────────────────────────────────────

function base(): void {
  const first = num(longs[0], "entryTime")!;
  const last = num(longs[longs.length - 1], "entryTime")!;
  const R = longs.map(rs);
  const pnl = longs.reduce((s, r) => s + (num(r, "pnlUsd") ?? 0), 0);
  const reasons = new Map<string, number>();
  for (const r of longs) {
    const k = str(r, "reason") ?? "(none)";
    reasons.set(k, (reasons.get(k) ?? 0) + 1);
  }
  const mfe = longs.map((r) => num(r, "mfeR")).filter((v): v is number => v !== null);
  const capture = longs
    .map((r) => num(r, "mfeCaptureRatio"))
    .filter((v): v is number => v !== null);
  const bars = longs.map((r) => num(r, "barsHeld")).filter((v): v is number => v !== null);

  console.log("=== LONG WINNERS vs LOSERS — entry/close-stamped study ===");
  console.log(
    `source rows ${allRows.length}  book=${book}${explicitBook ? " (--book)" : " (from rows)"}  ` +
      `closed LONGs ${longs.length}  ` +
      `${phtStamp(first)} → ${phtStamp(last)} PHT`,
  );
  console.log(
    `wins=${winners.length} (${pct(winners.length, longs.length)})  ` +
      `avgR=${f(mean(R), 3, true)}  medR=${f(median(R), 2, true)}  ` +
      `sumR=${f(R.reduce((s, x) => s + x, 0), 1, true)}  pnl=${f(pnl, 2, true)}`,
  );
  console.log(
    `reasons: ${[...reasons.entries()].map(([k, v]) => `${k}=${v}`).join("  ")}`,
  );
  console.log(
    `stops=${pct(longs.filter((r) => str(r, "reason") === "Stop Loss").length, longs.length)}  ` +
      `median MFE=${f(median(mfe), 2)}R  median capture=${f(median(capture), 2)}  ` +
      `median barsHeld=${f(median(bars), 0)}`,
  );
  console.log(
    `winners ${cohortLine(winners)}\nlosers  ${cohortLine(losers)}`,
  );
}

function coverage(): void {
  const keys = new Set<string>();
  for (const r of longs) for (const k of Object.keys(r)) keys.add(k);
  const holes: { k: string; n: number }[] = [];
  for (const k of [...keys].sort()) {
    const n = longs.filter((r) => r[k] !== null && r[k] !== undefined).length;
    if (n < longs.length) holes.push({ k, n });
  }
  console.log("\n=== FIELD COVERAGE on LONGs (fields with holes) ===");
  if (!holes.length) {
    console.log("  no holes among the fields these rows carry (absent keys are reported below)");
  } else {
    for (const h of holes) {
      console.log(`  ${h.k.padEnd(26)} ${String(h.n).padStart(3)}/${longs.length}`);
    }
    console.log("  (missing ≠ zero: a gate reading one of these sees no reading)");
  }
  const cover = stampCoverage(longs);
  console.log("\n  4H STAMP COVERAGE on LONGs (share of the cohort carrying each stamp)");
  for (const c of cover.columns) {
    console.log(`  ${c.column.padEnd(14)} ${String(c.n).padStart(3)}/${cover.n}  ${pct(c.n, cover.n).padStart(6)}`);
  }
  console.log(
    `  all six stamps: ${cover.complete}/${cover.n} LONGs (${pct(cover.complete, cover.n)})  ` +
      `any stamp: ${cover.partial}/${cover.n} (${pct(cover.partial, cover.n)})`,
  );
  if (cover.complete === cover.n && cover.n > 0) {
    console.log("  → extension features below are testable on every LONG");
  } else if (cover.complete === 0) {
    console.log("  → extension features below are NOT testable on this cohort yet");
  } else {
    console.log(
      `  → extension features below are testable on only the ${cover.complete} fully stamped LONGs`,
    );
  }
}

function univariate(): void {
  console.log("\n=== UNIVARIATE: winners vs losers (AUC > .5 = higher value favours WINNERS) ===");
  console.log(
    `${"feature".padEnd(20)}${"nW".padStart(4)}${"nL".padStart(4)}${"medW".padStart(9)}${"medL".padStart(9)}${"AUC".padStart(7)}${"z".padStart(8)}`,
  );
  const out: {
    label: string;
    a: number;
    z: number | null;
    mw: number | null;
    ml: number | null;
    nw: number;
    nl: number;
  }[] = [];
  for (const feat of FEATURES) {
    const w = winners
      .map(feat.get)
      .filter((v): v is number => v !== null);
    const l = losers
      .map(feat.get)
      .filter((v): v is number => v !== null);
    if (w.length < MIN_SIDE || l.length < MIN_SIDE) {
      console.log(`${feat.label.padEnd(20)}skip (nW=${w.length}, nL=${l.length})`);
      continue;
    }
    const a = auc(w, l);
    if (a === null) continue;
    out.push({
      label: feat.label,
      a,
      z: aucZ(a, w.length, l.length),
      mw: median(w),
      ml: median(l),
      nw: w.length,
      nl: l.length,
    });
  }
  out.sort((x, y) => Math.abs(y.z ?? 0) - Math.abs(x.z ?? 0));
  for (const o of out) {
    console.log(
      `${o.label.padEnd(20)}${String(o.nw).padStart(4)}${String(o.nl).padStart(4)}` +
        `${f(o.mw, 2).padStart(9)}${f(o.ml, 2).padStart(9)}${f(o.a, 3).padStart(7)}` +
        `${zf(o.z).padStart(8)} ${stars(o.z)}`,
    );
  }
  console.log("  z is Hanley–McNeil; *** |z|≥3  ** ≥2.2  * ≥1.65 (multiplicity: ~29 features tested)");
}

function categorical(field: string): void {
  const groups = new Map<string, Row[]>();
  for (const r of longs) {
    const k = str(r, field) ?? "(null)";
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  console.log(`\n-- ${field}`);
  for (const [k, g] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${k.padEnd(12)} ${cohortLine(g)}`);
  }
}

function bucket(
  label: string,
  edges: number[],
  get: (r: Row) => number | null,
): void {
  console.log(`\n-- ${label}`);
  for (let i = 0; i < edges.length - 1; i++) {
    const lo = edges[i];
    const hi = edges[i + 1];
    const g = longs.filter((r) => {
      const v = get(r);
      return v !== null && v >= lo && v < hi;
    });
    console.log(`  [${f(lo, 2).padStart(7)},${f(hi, 2).padStart(7)}) ${cohortLine(g)}`);
  }
}

function buckets(): void {
  bucket("longScore", [0, 15, 20, 24, 26, 28, 30, 35, 100], (r) => num(r, "longScore"));
  bucket("btcChange1h", [-9, -1.2, -0.6, -0.2, 0.2, 0.6, 1.2, 9], (r) => num(r, "btcChange1h"));
  bucket("atrPctAtEntry", [0, 0.5, 0.8, 1.1, 1.5, 2.5, 99], (r) => num(r, "atrPctAtEntry"));
  bucket("pairVsBtc1h", [-999, -2, -1, -0.3, 0.1, 0.4, 0.8, 999], (r) => num(r, "pairVsBtc1h"));
  bucket("spreadPct", [0, 0.02, 0.035, 0.05, 0.07, 0.1, 0.2, 99], (r) => num(r, "spreadPct"));
  bucket("d1R5Pct", [-99, -2.5, -1.2, -0.4, 0.4, 1.2, 2.5, 99], (r) => num(r, "d1R5Pct"));
  bucket("d1UpWickPct", [0, 5, 10, 15, 20, 30, 50, 100], (r) => num(r, "d1UpWickPct"));
  bucket("d1StochK", [0, 10, 20, 30, 40, 60, 100], (r) => num(r, "d1StochK"));
  bucket("bidAskImbalance", [0, 0.3, 0.42, 0.5, 0.58, 0.7, 1], (r) => num(r, "bidAskImbalance"));
  bucket("volRatioAtEntry", [0, 0.5, 0.7, 0.9, 1.2, 2, 99], (r) => num(r, "volRatioAtEntry"));
  bucket("rollingWr20", [0, 10, 20, 30, 40, 50, 100], (r) => num(r, "rollingWr20"));
  bucket("fundingBps", [-99, -1, -0.3, 0, 0.3, 1, 99], (r) => {
    const v = num(r, "fundingRate");
    return v === null ? null : v * 10_000;
  });
  bucket("distToSwingSr", [0, 0.5, 1, 1.5, 2, 3, 999], (r) => num(r, "distToSwingSr"));
  bucket("consecutiveStreak", [-99, -0.5, -0.1, 0.1, 0.5, 99], (r) => num(r, "consecutiveStreak"));
}

function byTime(): void {
  const byDay = new Map<string, Row[]>();
  for (const r of longs) {
    const k = phtDay(num(r, "entryTime")!);
    const g = byDay.get(k);
    if (g) g.push(r);
    else byDay.set(k, [r]);
  }
  console.log("\n=== BY DATE (PHT entry day) ===");
  for (const [k, g] of [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${k} ${cohortLine(g)}`);
  }

  const byCoin = new Map<string, Row[]>();
  for (const r of longs) {
    const k = str(r, "coin") ?? "(null)";
    const g = byCoin.get(k);
    if (g) g.push(r);
    else byCoin.set(k, [r]);
  }
  console.log("\n=== BY COIN ===");
  for (const [k, g] of [...byCoin.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${k.padEnd(10)} ${cohortLine(g)}`);
  }

  console.log("\n=== HOURLY (PHT entry hour) ===");
  for (let h = 0; h < 24; h++) {
    const g = longs.filter((r) => pht(num(r, "entryTime")!).getUTCHours() === h);
    if (g.length) console.log(`  ${String(h).padStart(2, "0")}h ${cohortLine(g)}`);
  }
}

function geometry(): void {
  const dists: number[] = [];
  const ratios: number[] = [];
  const atrOf = new Map<Row, number | null>();
  for (const r of longs) {
    const e = num(r, "entryPrice");
    const sl = num(r, "slPrice");
    const atr = num(r, "atrPctAtEntry");
    if (e === null || sl === null || e === 0 || atr === null || atr === 0) {
      atrOf.set(r, null);
      continue;
    }
    const d = (Math.abs(e - sl) / e) * 100;
    const ratio = d / atr;
    dists.push(d);
    ratios.push(ratio);
    atrOf.set(r, ratio);
  }
  console.log("\n=== STOP GEOMETRY ===");
  console.log(
    `stopDist% med ${f(median(dists), 2)}  stopDist/ATR med ${f(median(ratios), 2)}  (n=${dists.length})`,
  );
  for (const [lo, hi] of [
    [0, 1.0],
    [1.0, 1.3],
    [1.3, 1.6],
    [1.6, 2.2],
    [2.2, 9],
  ] as const) {
    const g = longs.filter((r) => {
      const v = atrOf.get(r);
      return v !== null && v !== undefined && v >= lo && v < hi;
    });
    console.log(`  stopDist/ATR [${f(lo, 1)},${f(hi, 1)}) ${cohortLine(g)}`);
  }

  console.log("\n=== MFE REACH (do longs ever get anywhere?) ===");
  for (const [lo, hi] of [
    [0, 0.25],
    [0.25, 0.5],
    [0.5, 1.0],
    [1.0, 1.5],
    [1.5, 3],
    [3, 99],
  ] as const) {
    const g = longs.filter((r) => {
      const v = num(r, "mfeR");
      return v !== null && v >= lo && v < hi;
    });
    console.log(`  MFE [${f(lo, 2)},${f(hi, 2)}) ${cohortLine(g)}`);
  }
}

function directional(): void {
  console.log("\n=== DIRECTIONAL TESTS ===");
  const split = (field: string, a: string, b: string) => {
    const ga = longs.filter((r) => str(r, field) === a);
    const gb = longs.filter((r) => str(r, field) === b);
    if (!ga.length || !gb.length) {
      console.log(`${field}: missing side ('${a}' n=${ga.length}, '${b}' n=${gb.length}) — not testable`);
      return;
    }
    const zW = propZ(ga.filter(isWin).length, ga.length, gb.filter(isWin).length, gb.length);
    const zR = welchZ(ga.map(rs), gb.map(rs));
    console.log(`${field} = '${a}': ${cohortLine(ga)}`);
    console.log(
      `${field} = '${b}': ${cohortLine(gb)}   z(WR)=${zf(zW)} z(avgR)=${zf(zR)} ${stars(zR)}`,
    );
    console.log("");
  };
  split("htfTrend1h", "up", "down");
  split("btcTrendAtEntry", "up", "down");
}

function gateTable(): void {
  console.log("\n=== CANDIDATE LONG GATES (counterfactual: keep = trade allowed) ===");
  for (const g of LONG_GATES) {
    const keep = longs.filter(g.keep);
    const drop = longs.filter((r) => !g.keep(r));
    console.log(g.name);
    console.log(`   KEEP  ${cohortLine(keep)}`);
    console.log(`   DROP  ${cohortLine(drop)}`);
    if (keep.length > 5 && drop.length > 5) {
      const zW = propZ(keep.filter(isWin).length, keep.length, drop.filter(isWin).length, drop.length);
      const zR = welchZ(keep.map(rs), drop.map(rs));
      console.log(`   z(WR)=${zf(zW)} z(avgR)=${zf(zR)} ${stars(zR)}`);
    }
    console.log("");
  }
  console.log("  none of these is a promotion: every KEEP cohort above is still ≤ 0 avgR on the 2026-11-21 run.");
}

function stability(): void {
  const mid = num(longs[Math.floor(longs.length / 2)], "entryTime")!;
  const h1 = longs.filter((r) => num(r, "entryTime")! < mid);
  const h2 = longs.filter((r) => num(r, "entryTime")! >= mid);
  console.log(`\n=== HALVES (split at ${phtStamp(mid)} PHT) ===`);
  console.log(` H1: all      ${cohortLine(h1)}`);
  console.log(` H2: all      ${cohortLine(h2)}`);
  for (const g of STABILITY_GATES) {
    const k1 = h1.filter(g.keep);
    const k2 = h2.filter(g.keep);
    console.log(` H1: ${g.name.padEnd(34)} ${cohortLine(k1)}`);
    console.log(` H2: ${g.name.padEnd(34)} ${cohortLine(k2)}`);
  }

  console.log("\n=== PER-DAY DELTA: kept (LONG allowed) minus dropped ===");
  for (const g of STABILITY_GATES) {
    const per = new Map<string, { keep: Row[]; drop: Row[] }>();
    for (const r of longs) {
      const day = phtDay(num(r, "entryTime")!);
      const slot = per.get(day) ?? { keep: [], drop: [] };
      if (g.keep(r)) slot.keep.push(r);
      else slot.drop.push(r);
      per.set(day, slot);
    }
    const deltas: number[] = [];
    for (const slot of per.values()) {
      if (!slot.keep.length || !slot.drop.length) continue;
      deltas.push(mean(slot.keep.map(rs))! - mean(slot.drop.map(rs))!);
    }
    if (!deltas.length) {
      console.log(` ${g.name.padEnd(34)} no day has both sides — not testable`);
      continue;
    }
    deltas.sort((a, b) => a - b);
    const q = (p: number) => deltas[Math.min(deltas.length - 1, Math.floor(p * deltas.length))];
    console.log(
      ` ${g.name.padEnd(34)} days=${String(deltas.length).padStart(2)} ` +
        `min=${f(deltas[0], 2, true)} p10=${f(q(0.1), 2, true)} med=${f(median(deltas), 2, true)} ` +
        `max=${f(deltas[deltas.length - 1], 2, true)} negative=${deltas.filter((d) => d < 0).length}/${deltas.length}`,
    );
  }

  console.log(`\n=== BOOTSTRAP ${BOOTSTRAP_DRAWS} (seed ${BOOTSTRAP_SEED}): avgR difference KEEP minus DROP ===`);
  const rand = rng(BOOTSTRAP_SEED);
  for (const g of STABILITY_GATES) {
    const k = longs.filter(g.keep).map(rs);
    const x = longs.filter((r) => !g.keep(r)).map(rs);
    if (k.length < 2 || x.length < 2) {
      console.log(` ${g.name}: one side too small (n=${k.length} vs ${x.length})`);
      continue;
    }
    const diffs: number[] = [];
    for (let d = 0; d < BOOTSTRAP_DRAWS; d++) {
      const s1 = Array.from({ length: k.length }, () => k[Math.floor(rand() * k.length)]);
      const s2 = Array.from({ length: x.length }, () => x[Math.floor(rand() * x.length)]);
      diffs.push(mean(s1)! - mean(s2)!);
    }
    diffs.sort((a, b) => a - b);
    const at = (p: number) => diffs[Math.min(diffs.length - 1, Math.floor(p * diffs.length))];
    console.log(
      ` ${g.name.padEnd(34)} ΔavgR=${f(mean(k)! - mean(x)!, 3, true)}  ` +
        `95%CI [${f(at(0.025), 3, true)}, ${f(at(0.975), 3, true)}]  ` +
        `p(Δ<=0)=${(diffs.filter((v) => v <= 0).length / diffs.length).toFixed(3)}`,
    );
  }
}

function cohortGrid(): void {
  console.log("\n=== LONG COHORT COMPOSITION (btc trend × pair 1H trend) ===");
  const btcs = [...new Set(longs.map((r) => str(r, "btcTrendAtEntry") ?? "(null)"))].sort();
  const htfs = [...new Set(longs.map((r) => str(r, "htfTrend1h") ?? "(null)"))].sort();
  for (const btc of btcs) {
    for (const htf of htfs) {
      const g = longs.filter(
        (r) => (str(r, "btcTrendAtEntry") ?? "(null)") === btc && (str(r, "htfTrend1h") ?? "(null)") === htf,
      );
      if (!g.length) continue;
      console.log(`  btc=${btc.padEnd(6)} htf=${htf.padEnd(6)} ${cohortLine(g)}`);
    }
  }
}

function winnerProfile(): void {
  const medOf = (g: Row[], key: string): string => {
    const v = g.map((r) => num(r, key)).filter((x): x is number => x !== null);
    return f(median(v), 2);
  };
  console.log(`\n=== WHAT THE ${winners.length} WINNERS SHARE ===`);
  for (const field of ["htfTrend1h", "btcTrendAtEntry", "session", "coin", "reason"]) {
    const counts = new Map<string, number>();
    for (const r of winners) {
      const k = str(r, field) ?? "(null)";
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    console.log(`  ${field.padEnd(16)} winners ${top.map(([k, v]) => `${k}=${v}`).join(" ")}`);
  }
  for (const key of [
    "atrPctAtEntry",
    "pairVsBtc1h",
    "barsHeld",
    "longScore",
    "distToSwingSr",
    "mfeR",
    "bidAskImbalance",
  ]) {
    console.log(
      `  ${key.padEnd(16)} winners med ${medOf(winners, key).padStart(7)}  losers med ${medOf(losers, key).padStart(7)}`,
    );
  }
  const reach = (g: Row[], r: number) =>
    g.length ? pct(g.filter((x) => (num(x, "mfeR") ?? -1) >= r).length, g.length) : "—";
  console.log(
    `  MFE>=1.5R reach   winners ${reach(winners, 1.5)}  losers ${reach(losers, 1.5)}  ` +
      `(a LONG that never reaches 1.5R has no exit path left but the stop)`,
  );
}

base();
coverage();
univariate();
for (const field of ["session", "btcTrendAtEntry", "htfTrend1h", "regime", "durationBucket", "dayOfWeek"]) {
  categorical(field);
}
byTime();
buckets();
geometry();
directional();
gateTable();
stability();
cohortGrid();
winnerProfile();
