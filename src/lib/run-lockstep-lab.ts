#!/usr/bin/env bun
/**
 * LOCKSTEP LAB (2026-09-24) — pricing the second invented drawdown indicator
 * on the same replay the UBI lab used, so the two are directly comparable.
 *
 * THE QUESTION. UBI priced the universe's DIRECTION (which way the
 * cross-section leans) and found the book bleeds in the middle. LSI
 * (src/lib/lockstep.ts, shipped as `lsi-lockstep-*` shadow tags) prices the
 * universe's STRUCTURE: the mean pairwise 15m-return correlation of the
 * tracked universe. The thesis to TEST, not assume: when every pair moves as
 * one block, the book's concurrent positions are ONE bet, so its losses
 * arrive in clusters and the equity curve's drawdowns deepen for a reason no
 * per-pair filter can see.
 *
 * WHAT IT MEASURES (all on the shipped base entries + shipped rlock exit):
 *   1. LSI at entry vs outcome — do lockstep entries actually pay less?
 *   2. The tag as wired (LSI ≥ LSI_LOCKSTEP_MIN, both sides) — the deletion
 *      the forward test is accumulating evidence for right now.
 *   3. The same tag, LONG-only and SHORT-only — the two candidate GATES, in
 *      case lockstep only hurts one side.
 *   4. The thesis itself: 6h-block net R vs the LSI the block opened under —
 *      the correlation and the LSI of the worst blocks, i.e. whether
 *      structure really does mark clustered losing periods.
 *   5. A matched-random deletion control for the tag arm (same n, same sides),
 *      500 draws.
 *
 * USAGE: bun run lab:lsi
 */

import fs from "node:fs";
import path from "node:path";

import { buildBaseBars, dayPairedT, f1, f2, mean, metrics, sd, type BaseBar } from "./lab-replay";
import { getCachedKlines } from "./kline-cache";
import { computeLockstep, LSI_LOCKSTEP_MIN } from "./lockstep";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "lockstep-lab.json");
const BUCKET_MS = 30 * 60_000; // the live cache's bucket (ubiCache.ts)
const WIN_BARS = 16; // 4h of 15m — exactly what the live cache computes
const BLOCK_MS = 6 * 3_600_000; // the book-level block for the cluster test

type Row = {
  bar: BaseBar;
  side: "LONG" | "SHORT";
  r: number;
  reason: string;
  /** LSI at the decision, or null when the bucket had no reading */
  lsi: number | null;
};

type Series = { closeTimes: number[]; closes: number[] };

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t ^ (t >>> 16)) >>> 0;
    return t / 4294967296;
  };
}

/** Every tracked pair's 15m closes from the lab's own disk cache. */
async function loadSeries(pairs: string[]): Promise<Map<string, Series>> {
  const out = new Map<string, Series>();
  for (const pair of pairs) {
    try {
      const bars = await getCachedKlines(pair, "15m", { localOnly: true });
      if (bars.length < WIN_BARS + 2) continue;
      out.set(pair, {
        closeTimes: bars.map((b) => b.closeTime),
        closes: bars.map((b) => b.close),
      });
    } catch {
      /* pair without cache — excluded from the cross-section, like live */
    }
  }
  return out;
}

/** LSI per 30-min bucket, using the SAME math the live cache uses. */
function buildLsiTimeline(
  series: Map<string, Series>,
  t0: number,
  t1: number,
): { at: (t: number) => number | null; buckets: number; first: number | null } {
  const values = new Map<number, number>();
  const all = [...series.values()];
  let first: number | null = null;
  for (let t = Math.floor(t0 / BUCKET_MS) * BUCKET_MS; t <= t1 + BUCKET_MS; t += BUCKET_MS) {
    const lsi = computeLockstep(all, t, WIN_BARS);
    if (lsi) {
      values.set(t, lsi.value);
      if (first == null) first = t;
    }
  }
  const sorted = [...values.keys()].sort((a, b) => a - b);
  const at = (t: number): number | null => {
    if (sorted.length === 0) return null;
    let lo = 0;
    let hi = sorted.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid]! <= t) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return best >= 0 ? (values.get(sorted[best]!) ?? null) : null;
  };
  return { at, buckets: values.size, first };
}

function mk(rows: Row[]) {
  return rows.map((x) => ({ t: x.bar.t, r: x.r, day: x.bar.day, side: x.side, reason: x.reason }));
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ LOCKSTEP LAB · L1 replay · shipped base + rlock exit ═══");
  const rep = await buildBaseBars();
  const baseRows: Row[] = [];
  for (const b of rep.bars) {
    if (b.baseSide === "LONG") baseRows.push({ bar: b, side: "LONG", r: b.long.r, reason: b.long.reason, lsi: null });
    else if (b.baseSide === "SHORT") baseRows.push({ bar: b, side: "SHORT", r: b.short.r, reason: b.short.reason, lsi: null });
  }
  baseRows.sort((a, b) => a.bar.t - b.bar.t);
  const baseM = metrics(mk(baseRows));
  console.log(`bars ${rep.bars.length} · base entries ${baseRows.length} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(
    `BASE: n=${baseM.n} net ${f2(baseM.net)}R R/t ${f2(baseM.rPerTrade)} WR ${f2(baseM.wr)}% PF ${f2(baseM.pf)} maxDD ${f2(baseM.maxDD)}R\n`,
  );

  // ── LSI at every entry ─────────────────────────────────────────────────────
  const pairs = [...new Set(rep.bars.map((b) => b.pair))];
  const series = await loadSeries(pairs);
  const tl = buildLsiTimeline(series, rep.t0, rep.t1 + BUCKET_MS);
  for (const row of baseRows) row.lsi = tl.at(row.bar.t);
  const covered = baseRows.filter((r) => r.lsi != null);
  console.log(
    `cross-section: ${series.size}/${pairs.length} pairs usable · ${tl.buckets} LSI buckets · ` +
      `entries with a reading ${covered.length}/${baseRows.length} (${f1((covered.length / baseRows.length) * 100)}%)\n`,
  );

  const out: Record<string, unknown> = { base: baseM, pairs: series.size, buckets: tl.buckets, covered: covered.length };

  // ── 1. LSI at entry vs outcome ─────────────────────────────────────────────
  console.log("── LSI at entry vs outcome (the distribution, not a veto yet) ──");
  const bands = [
    { label: "< 0.20  (idiosyncratic)", lo: -Infinity, hi: 0.2 },
    { label: "0.20 – 0.40", lo: 0.2, hi: 0.4 },
    { label: "0.40 – 0.55", lo: 0.4, hi: 0.55 },
    { label: `0.55 – ${LSI_LOCKSTEP_MIN}`, lo: 0.55, hi: LSI_LOCKSTEP_MIN },
    { label: `≥ ${LSI_LOCKSTEP_MIN}  (lockstep)`, lo: LSI_LOCKSTEP_MIN, hi: Infinity },
  ];
  console.log("  band                          n      net R     R/t     WR      PF    maxDD");
  for (const band of bands) {
    const g = covered.filter((x) => x.lsi! >= band.lo && x.lsi! < band.hi);
    const m = metrics(mk(g));
    console.log(
      `  ${band.label.padEnd(26)} ${String(m.n).padStart(5)} ${f2(m.net).padStart(9)}  ${f2(m.rPerTrade).padStart(6)}  ${f2(m.wr).padStart(5)}%  ${f2(m.pf).padStart(5)}  ${f2(m.maxDD).padStart(7)}`,
    );
  }
  const lock = covered.filter((x) => x.lsi! >= LSI_LOCKSTEP_MIN);
  const calm = covered.filter((x) => x.lsi! < LSI_LOCKSTEP_MIN);
  for (const side of ["LONG", "SHORT"] as const) {
    const l = lock.filter((x) => x.side === side);
    const c = calm.filter((x) => x.side === side);
    console.log(
      `  side-split ${side}: lockstep R/t ${f2(metrics(mk(l)).rPerTrade)} (n=${l.length})  vs  calm R/t ${f2(metrics(mk(c)).rPerTrade)} (n=${c.length})`,
    );
  }

  // ── 2. The tag as wired: both sides ────────────────────────────────────────
  console.log("\n── ARM A · the tag as wired (both sides) — what the forward test accumulates ──");
  const delA = lock;
  const keepA = covered.filter((x) => !delA.includes(x));
  const dpA = dayPairedT(mk(keepA), mk(delA));
  const kmA = metrics(mk(keepA));
  const dmA = metrics(mk(delA));
  console.log(
    `  delete ALL lockstep: deleted n=${dmA.n} net ${f2(dmA.net)}R R/t ${f2(dmA.rPerTrade)} WR ${f2(dmA.wr)}% PF ${f2(dmA.pf)}  |  ` +
      `kept n=${kmA.n} R/t ${f2(kmA.rPerTrade)} maxDD ${f2(kmA.maxDD)} vs base ${f2(baseM.maxDD)}`,
  );
  console.log(`  day-paired t ${f2(dpA.t)} (${dpA.blocks} blocks) — bar is t ≥ 2.5`);
  // CONCENTRATION — the honesty check the day-paired t cannot do here: if the
  // tag's population sits in one day, its R/t is one day's experience and the
  // forward test (not this replay) is what makes it a rule.
  const byDay = new Map<string, { n: number; net: number }>();
  for (const x of delA) {
    const rec = byDay.get(x.bar.day) ?? { n: 0, net: 0 };
    rec.n++;
    rec.net += x.r;
    byDay.set(x.bar.day, rec);
  }
  const dayList = [...byDay.entries()].sort((a, b) => b[1].n - a[1].n);
  console.log(
    `  the deleted population spans ${dayList.length} day(s): ` +
      dayList.slice(0, 5).map(([d, r]) => `${d} n=${r.n} net ${f2(r.net)}R`).join(" · "),
  );
  // DAY-MATCHED CONTRAST: the fair control for a day-clustered population.
  // A random deletion spreads across all 17 days, so it can always be beaten
  // by a cohort that sits in one bad day — this compares lockstep entries with
  // that SAME day's calm entries, where the market backdrop is held constant.
  const sameDay: Record<string, unknown> = {};
  for (const [d] of dayList) {
    const dayLock = covered.filter((x) => x.bar.day === d && x.lsi! >= LSI_LOCKSTEP_MIN);
    const dayCalm = covered.filter((x) => x.bar.day === d && x.lsi! < LSI_LOCKSTEP_MIN);
    const lm = metrics(mk(dayLock));
    const cm = metrics(mk(dayCalm));
    console.log(
      `  same-day contrast ${d}: lockstep n=${lm.n} net ${f2(lm.net)}R R/t ${f2(lm.rPerTrade)} WR ${f2(lm.wr)}%  vs  ` +
        `that day's calm n=${cm.n} net ${f2(cm.net)}R R/t ${f2(cm.rPerTrade)} WR ${f2(cm.wr)}%`,
    );
    // Side-split of the same comparison — the only place the day effect is
    // held constant, so this is the fair read on "is LONG in lockstep poison?".
    const sides: Record<string, unknown> = {};
    for (const side of ["LONG", "SHORT"] as const) {
      const sl = metrics(mk(dayLock.filter((x) => x.side === side)));
      const sc = metrics(mk(dayCalm.filter((x) => x.side === side)));
      console.log(
        `    ${side.padEnd(5)}: lockstep n=${String(sl.n).padStart(4)} R/t ${f2(sl.rPerTrade).padStart(6)} WR ${f2(sl.wr)}%  vs  calm n=${String(sc.n).padStart(4)} R/t ${f2(sc.rPerTrade).padStart(6)} WR ${f2(sc.wr)}%`,
      );
      sides[side] = { lockstep: sl, calm: sc };
    }
    sameDay[d] = { lockstep: lm, calm: cm, sides };
  }
  out.tagBothSides = { deleted: dmA, kept: kmA, t: dpA.t, blocks: dpA.blocks, days: dayList.length, sameDay };

  // ── 3. The candidate GATES: one side at a time ─────────────────────────────
  console.log("\n── ARM B/C · the tag as a ONE-SIDED gate (the cheap, plausible rule) ──");
  const armGates: Record<string, unknown> = {};
  for (const side of ["LONG", "SHORT"] as const) {
    const del = covered.filter((x) => x.side === side && x.lsi! >= LSI_LOCKSTEP_MIN);
    const keep = covered.filter((x) => !del.includes(x));
    const dp = dayPairedT(mk(keep), mk(del));
    const km = metrics(mk(keep));
    const dm = metrics(mk(del));
    const verdict = dp.t >= 2.5 ? "PASS" : dp.t >= 2 ? "near" : "fail";
    console.log(
      `  delete ${side} when lockstep: deleted n=${dm.n} net ${f2(dm.net)}R R/t ${f2(dm.rPerTrade)} WR ${f2(dm.wr)}%  |  ` +
        `kept n=${km.n} net ${f2(km.net)}R R/t ${f2(km.rPerTrade)} maxDD ${f2(km.maxDD)}  t=${f2(dp.t)} ${verdict}`,
    );
    armGates[side] = { deleted: dm, kept: km, t: dp.t };
  }
  out.gates = armGates;

  // ── 4. The thesis: does structure mark clustered losing periods? ───────────
  console.log("\n── ARM D · the thesis — LSI vs the book's 6h blocks ──");
  const blockOf = (t: number) => Math.floor(t / BLOCK_MS) * BLOCK_MS;
  const blocks = new Map<number, { net: number; n: number; lsiSum: number; lsiN: number }>();
  for (const x of covered) {
    const key = blockOf(x.bar.t);
    const rec = blocks.get(key) ?? { net: 0, n: 0, lsiSum: 0, lsiN: 0 };
    rec.net += x.r;
    rec.n++;
    if (x.lsi != null) {
      rec.lsiSum += x.lsi;
      rec.lsiN++;
    }
    blocks.set(key, rec);
  }
  const blockRows = [...blocks.entries()]
    .filter(([, b]) => b.n >= 5 && b.lsiN > 0)
    .map(([t, b]) => ({ t, net: b.net, n: b.n, lsi: b.lsiSum / b.lsiN }));
  if (blockRows.length >= 8) {
    const xs = blockRows.map((b) => b.lsi);
    const ys = blockRows.map((b) => b.net);
    const mx = mean(xs);
    const my = mean(ys);
    const sx = sd(xs);
    const sy = sd(ys);
    const cov = xs.reduce((a, x, i) => a + (x - mx) * (ys[i]! - my), 0) / Math.max(1, xs.length - 1);
    const corr = sx > 0 && sy > 0 ? cov / (sx * sy) : NaN;
    const worst = [...blockRows].sort((a, b) => a.net - b.net).slice(0, 5);
    const best = [...blockRows].sort((a, b) => b.net - a.net).slice(0, 5);
    console.log(
      `  ${blockRows.length} blocks (≥5 entries) · LSI vs block net R correlation ${f2(corr)}` +
        `  · mean block LSI ${f2(mx)} · block net sd ${f2(sy)}R`,
    );
    console.log(
      `  worst 5 blocks: net ${worst.map((b) => f2(b.net)).join(", ")}R  ·  LSI ${worst.map((b) => f2(b.lsi)).join(", ")}  (mean ${f2(mean(worst.map((b) => b.lsi)))})`,
    );
    console.log(
      `  best  5 blocks: net ${best.map((b) => f2(b.net)).join(", ")}R  ·  LSI ${best.map((b) => f2(b.lsi)).join(", ")}  (mean ${f2(mean(best.map((b) => b.lsi)))})`,
    );
    out.blockTest = { blocks: blockRows.length, corr, worstLsi: mean(worst.map((b) => b.lsi)), bestLsi: mean(best.map((b) => b.lsi)), meanLsi: mx };
  } else {
    console.log("  too few blocks with ≥5 entries to say anything — reported, not concluded.");
  }

  // ── 5. Matched-random deletion control ─────────────────────────────────────
  console.log("\n── ARM E · matched-random control for ARM A (500 draws) ──");
  const rand = mulberry32(20260924);
  const targetDelNet = dmA.net;
  const n = delA.length;
  const longNeed = delA.filter((x) => x.side === "LONG").length;
  const shortNeed = n - longNeed;
  const longPool = covered.filter((x) => x.side === "LONG");
  const shortPool = covered.filter((x) => x.side === "SHORT");
  const sample = (pool: Row[], howMany: number): number => {
    // partial Fisher–Yates: distinct picks, same size as the tag arm's side mix
    const idx = pool.map((_, i) => i);
    let sum = 0;
    for (let k = 0; k < howMany && k < idx.length; k++) {
      const j = k + Math.floor(rand() * (idx.length - k));
      const tmp = idx[k]!;
      idx[k] = idx[j]!;
      idx[j] = tmp;
      sum += pool[idx[k]!]!.r;
    }
    return sum;
  };
  let beat = 0;
  let draws = 0;
  if (n > 0 && longPool.length >= longNeed && shortPool.length >= shortNeed) {
    for (let d = 0; d < 500; d++) {
      draws++;
      const net = sample(longPool, longNeed) + sample(shortPool, shortNeed);
      if (net <= targetDelNet) beat++; // a random deletion that removes at least as much R
    }
  }
  const pct = draws > 0 ? (beat / draws) * 100 : NaN;
  console.log(
    `  the tag's deletion removes ${f2(targetDelNet)}R (n=${n}); ${f1(pct)}% of matched random deletions removed at least that much (${draws} draws)`,
  );
  console.log(`  promotion bar: day-paired t ≥ 2.5 OR the deletion beats 95% of random deletions, with n ≥ 30.`);
  out.randomControl = { deletedNet: targetDelNet, n, draws, pct };

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT_JSON)} · total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
