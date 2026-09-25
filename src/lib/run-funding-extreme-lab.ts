#!/usr/bin/env bun
/**
 * FUNDING-EXTREME LAB (2026-09-23) — "backtest funding extreme."
 *
 * HYPOTHESIS: very positive funding marks crowded longs → longs entered into
 * them face squeeze risk (veto longs when side-aligned funding ≥ +F);
 * very negative funding crowds shorts → veto shorts at ≤ −F.
 *
 * DATA: the shared lab harness (buildBaseBars) — L1 archive 2026-09-05 →
 * 09-22, shipped base entries (stretch/RSI guards off, everything else as
 * shipped), outcomes from the shipped rlock exit, identical to the
 * exhaustion / volume-size labs. Funding read: the L1 gauge the engines
 * feed computeLayer2Signal (resolveFundingRate: invalid → dropped).
 *
 * DISTRIBUTION (measured before choosing thresholds): MEXC funding sits
 * mostly at 0..+0.0001 per 8h — median +0.00005, p95 +0.000168, p99
 * +0.000272, max +0.001101. Negative funding is RARE (p1 −0.0002; only 1.07%
 * of pair-ticks < −0.0002). So the short-side extreme arm is thin by
 * construction — reported as such, not hidden.
 *
 * ARMS: side-aligned funding f (longs read f, shorts read −f):
 *   · buckets over the entry population (R/t + WR per band)
 *   · vetoes at thr ∈ {+0.0001, +0.0002, +0.0003} (p75 / p90 / p97 region)
 *   · short-side extreme veto at ≤ −0.0002
 *   · control: matched-random deletion, 500 draws
 *   · bar: day-paired t ≥ 2.5 (kept vs deleted), the session standard.
 *
 * Usage: bun run lab:funding
 */

import fs from "node:fs";
import path from "node:path";

import { buildBaseBars, metrics, dayPairedT, f2, type BaseBar } from "./lab-replay";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "funding-extreme-lab.json");

/** Side-aligned funding for a bar+side. Returns null when no valid reading. */
function sideAlignedFunding(b: BaseBar, side: "LONG" | "SHORT"): number | null {
  // lab-replay now carries the PRE-coalesced funding (undefined when the L1
  // gauge was missing/invalid — resolveFundingRate already dropped those).
  // A legal 0.0000 funding stays distinguishable from a missing read.
  const f = b.fundingRate;
  if (f == null || !Number.isFinite(f)) return null;
  return side === "LONG" ? f : -f;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t ^ (t >>> 16)) >>> 0;
    return t / 4294967296;
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ FUNDING-EXTREME LAB · shipped base + rlock exit ═══");
  const rep = await buildBaseBars();
  console.log(
    `bars: ${rep.bars.length} · scored: ${rep.scored} · series: ${rep.seriesSize} pairs · staleSkipped ${rep.staleSkipped} · noFeature ${rep.noFeature} · ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );
  // Printed, never hard-coded — the L1 archive grows (src/lib/l1-archive.ts).
  console.log(
    `L1 ${new Date(rep.t0).toISOString()} → ${new Date(rep.t1).toISOString()} (${((rep.t1 - rep.t0) / 86_400_000).toFixed(1)} d)`,
  );

  // Entry = the shipped base side's exit (guards-off base pass → the side the
  // book would have taken; the stretch/RSI guards only null the side after
  // scoring, so this equals the full-signal decision).
  type Row = { bar: BaseBar; side: "LONG" | "SHORT"; r: number; f: number | null };
  const rows: Row[] = [];
  for (const b of rep.bars) {
    if (b.baseSide === "LONG") rows.push({ bar: b, side: "LONG", r: b.long.r, f: sideAlignedFunding(b, "LONG") });
    else if (b.baseSide === "SHORT") rows.push({ bar: b, side: "SHORT", r: b.short.r, f: sideAlignedFunding(b, "SHORT") });
  }
  const withF = rows.filter((x) => x.f != null) as (Row & { f: number })[];
  console.log(`entries with a funding reading: ${withF.length}/${rows.length}\n`);

  // ── 1. Bucket table: side-aligned funding vs outcome ───────────────────────
  console.log("── SIDE-ALIGNED FUNDING ON ENTRIES · outcome by band ──");
  const bands: Array<{ label: string; lo: number; hi: number }> = [
    { label: "≤ −0.0002 (shorts crowded)", lo: -Infinity, hi: -0.0002 },
    { label: "−0.0002 .. 0", lo: -0.0002, hi: 0 },
    { label: "0 (no/zero read)", lo: 0, hi: 0.0000000001 },
    { label: "0+ .. +0.0001", lo: 0.0000000001, hi: 0.0001 },
    { label: "+0.0001 .. +0.0002", lo: 0.0001, hi: 0.0002 },
    { label: "+0.0002 .. +0.0003", lo: 0.0002, hi: 0.0003 },
    { label: "≥ +0.0003 (extreme longs)", lo: 0.0003, hi: Infinity },
  ];
  for (const band of bands) {
    const g = withF.filter((x) => x.f >= band.lo && x.f < band.hi);
    const m = metrics(g.map((x) => ({ t: x.bar.t, r: x.r, side: x.side, reason: "" })));
    console.log(
      `  ${band.label.padEnd(28)} n=${String(m.n).padStart(5)}  net ${f2(m.net).padStart(9)}R  R/t ${f2(m.rPerTrade)}  WR ${f2(m.wr)}%  PF ${f2(m.pf)}`,
    );
  }

  // ── 2. Veto arms ───────────────────────────────────────────────────────────
  console.log("\n── VETO ARMS · delete entries with side-aligned funding ≥ thr ──");
  console.log("  arm                        n_kept  n_del  del net   del R/t  kept R/t  paired-t   verdict");
  const out: any = { bands: [], arms: [], randomControl: null as any };
  for (const thr of [0.0001, 0.0002, 0.0003]) {
    const keep = withF.filter((x) => x.f < thr);
    const del = withF.filter((x) => x.f >= thr);
    const mk = (g: typeof withF) => g.map((x) => ({ t: x.bar.t, r: x.r, day: x.bar.day, side: x.side, reason: "" }));
    const pd = dayPairedT(mk(keep), mk(del));
    const km = metrics(mk(keep));
    const dm = metrics(mk(del));
    const verdict = pd.t >= 2.5 ? "PASS" : pd.t >= 2 ? "near" : "fail";
    console.log(
      `  veto f≥+${thr.toFixed(4)}      ${String(km.n).padStart(6)} ${String(dm.n).padStart(6)} ${f2(dm.net).padStart(8)}R  ${f2(dm.rPerTrade).padStart(7)}  ${f2(km.rPerTrade).padStart(8)}  ${f2(pd.t).padStart(8)}   ${verdict} (${pd.blocks}d)`,
    );
    out.arms.push({ thr, kept: km, deleted: dm, t: pd.t, blocks: pd.blocks });
  }
  // Short-side extreme (thin by construction).
  {
    const keep = withF.filter((x) => x.f > -0.0002);
    const del = withF.filter((x) => x.f <= -0.0002);
    const mk = (g: typeof withF) => g.map((x) => ({ t: x.bar.t, r: x.r, day: x.bar.day, side: x.side, reason: "" }));
    const pd = dayPairedT(mk(keep), mk(del));
    const dm = metrics(mk(del));
    console.log(
      `  veto f≤−0.0002 (shorts) ${String(metrics(mk(keep)).n).padStart(5)} ${String(dm.n).padStart(6)} ${f2(dm.net).padStart(8)}R  ${f2(dm.rPerTrade).padStart(7)}       —     ${f2(pd.t).padStart(8)}   ${pd.t >= 2.5 ? "PASS" : "fail"} (thin bucket)`,
    );
  }

  // ── 3. Random control on the middle arm (thr = +0.0002) ────────────────────
  {
    const keepIdx = withF.map((x, i) => (x.f < 0.0002 ? i : -1)).filter((i) => i >= 0);
    const nDel = withF.length - keepIdx.length;
    const keptNet = keepIdx.reduce((s, i) => s + withF[i]!.r, 0);
    const rand = mulberry32(0xf00d1a);
    let beat = 0;
    const draws = 500;
    for (let d = 0; d < draws; d++) {
      const idx = new Set<number>();
      while (idx.size < nDel) idx.add(Math.floor(rand() * withF.length));
      let net = 0;
      for (let i = 0; i < withF.length; i++) if (!idx.has(i)) net += withF[i]!.r;
      if (net >= keptNet) beat++;
    }
    const beatPct = (100 * beat) / draws;
    console.log(`\n  random control (delete ${nDel} at random, ${draws} draws): kept net ${f2(keptNet)}R beats ${f2(beatPct)}% of random deletions (bar: >95%)`);
    out.randomControl = { nDel, draws, beatPct };
  }

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT_JSON)} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
