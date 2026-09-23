/**
 * EXHAUSTION LAB — "is exhaustion the reason the 15m book eats stop-outs into
 * pullbacks, and is the shipped exhaustion machinery set at the right place?"
 *
 * (Findings and verdict: EXHAUSTION_JOURNAL.md. Refactored 2026-09-23 onto the
 * shared replay harness src/lib/lab-replay.ts — identical entry sets by
 * construction with run-volume-size-lab.ts.)
 *
 * Parts:
 *   1  Counterfactual: shipped guards OFF — do the shipped exhaustion gates
 *      delete losers or winners? (kept-vs-deleted day-paired t)
 *   2  Threshold curves: maxEmaStretchPct and maxRsiLong sweeps, shipped
 *      long-only RSI semantics, per-arm re-freshened.
 *   3  Candidate exhaustion terms as overlay cuts on the FIXED shipped entry
 *      set + feature buckets + matched-random-deletion control + IS/OOS.
 *
 * The guards are pure post-side vetoes in computeLayer2Signal, so the score is
 * computed once per bar with the guards OFF (buildBaseBars) and every arm is a
 * cheap filter over the same base decisions.
 */

import fs from "node:fs";
import path from "node:path";

import {
  buildBaseBars,
  CONTROL_DRAWS,
  dayPairedT,
  f1,
  f2,
  iso,
  metrics,
  MIN_N,
  type BaseBar,
} from "./lab-replay";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "exhaustion-lab.json");

// ── Entry type (shipped arm + overlay analyses) ──────────────────────────────

type Entry = {
  t: number;
  day: string;
  pair: string;
  side: "LONG" | "SHORT";
  r: number;
  reason: string;
  emaFast: number;
  lastClose: number;
  extAtr: number;
  run: number;
  rsi7: number;
  wickUpper: number;
  wickLower: number;
};

function toEntry(o: BaseBar, side: "LONG" | "SHORT"): Entry {
  const ex = side === "LONG" ? o.long : o.short;
  return {
    t: o.t,
    day: o.day,
    pair: o.pair,
    side,
    r: ex.r,
    reason: ex.reason,
    emaFast: o.emaFast,
    lastClose: o.lastClose,
    extAtr: o.extAtr,
    run: o.run,
    rsi7: o.rsi7,
    wickUpper: o.wickUpper,
    wickLower: o.wickLower,
  };
}

/** Side-aligned stretch beyond the fast EMA, in %. */
function fastStretch(e: { emaFast: number; lastClose: number; side: "LONG" | "SHORT" }): number {
  if (e.emaFast <= 0) return 0;
  return e.side === "LONG"
    ? ((e.lastClose - e.emaFast) / e.emaFast) * 100
    : ((e.emaFast - e.lastClose) / e.emaFast) * 100;
}

const sideAligned = (e: Entry): { extAtr: number; run: number; rsi: number; wickAgainst: number } => ({
  extAtr: e.side === "LONG" ? e.extAtr : -e.extAtr,
  run: e.side === "LONG" ? e.run : -e.run,
  rsi: e.side === "LONG" ? e.rsi7 : 100 - e.rsi7,
  wickAgainst: e.side === "LONG" ? e.wickUpper : e.wickLower,
});

// ── Arm machinery ────────────────────────────────────────────────────────────

/**
 * A stretch/rsi sweep arm with SHIPPED guard semantics (RSI long-only) and
 * per-arm freshness — a blocked setup may legitimately re-signal later.
 * stretchMax <= 0 disables the stretch veto; rsiMax <= 0 disables the guard.
 */
function runShippedVariant(obs: BaseBar[], stretchMax: number, rsiMax: number): Entry[] {
  const out: Entry[] = [];
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  for (const o of obs) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const st = fastStretch({ emaFast: o.emaFast, lastClose: o.lastClose, side: o.baseSide });
      const rsiOk = o.baseSide !== "LONG" || rsiMax <= 0 || o.rsi7 <= rsiMax;
      if ((stretchMax <= 0 || st <= stretchMax) && rsiOk) side = o.baseSide;
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    out.push(toEntry(o, side));
  }
  return out;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const w = (s = ""): void => {
    console.log(s);
  };

  const rep = await buildBaseBars();
  const { cfg, bars: obs } = rep;

  w("=".repeat(78));
  w("EXHAUSTION LAB — audit the shipped 15m exhaustion gates + candidate ATR-unit terms");
  w("=".repeat(78));
  w(`config (paper, funding ${cfg.fundingMode}): EMA ${cfg.emaFast}/${cfg.emaSlow} · minScore ${cfg.minScore} · minGap ${cfg.minGap}`);
  w(`  stop ${cfg.stopLossPct}% · lock ${cfg.trailLockStartR}R/${cfg.trailLockStepR}/${cfg.trailLockMaxR}R · trend gates L=${cfg.longTrendGate} S=${cfg.shortTrendGate}`);
  w(`  shipped exhaustion: maxEmaStretchPct ${cfg.maxEmaStretchPct}% (fast EMA) · RSI(7) wick guard ${cfg.rsiLongGuard ? cfg.maxRsiLong : "off"} (long-only)`);
  w(`  exit model held constant · gross R · 192-bar forward bound · per-pair completeness`);
  w();
  w(`  ${rep.ticks} ticks · ${rep.seriesSize} pairs · ${iso(rep.t0)} -> ${iso(rep.t1)} UTC (${((rep.t1 - rep.t0) / 86400000).toFixed(1)} days)`);
  w(`  scored ${rep.scored} bars (stale ${rep.staleSkipped}, warmup ${rep.warmupSkipped}, no-features ${rep.noFeature}) → ${obs.length} observations`);
  const baseGated = obs.filter((o) => o.baseSide !== null).length;
  w(`  guard-off base gates ${baseGated} bars (${((baseGated / Math.max(1, obs.length)) * 100).toFixed(1)}%)`);
  w();

  // ── Part 1: guard audit — counterfactual with no exhaustion protection ────
  w("── PART 1 · GUARD AUDIT — shipped vs no-exhaustion counterfactual ──");
  const noExh = runShippedVariant(obs, 0, 0);
  const shipped = runShippedVariant(obs, 1.5, 78);
  const mNoExh = metrics(noExh);
  const mShipped = metrics(shipped);
  const row = (name: string, m: ReturnType<typeof metrics>): string =>
    `${name.padEnd(24)} n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}  stops ${f1(m.stopShare)}%  L/S ${m.long}/${m.short}`;
  w(row("no exhaustion guards", mNoExh));
  w(row("shipped (1.5% / RSI78)", mShipped));
  const shippedKeys = new Set(shipped.map((e) => `${e.t}|${e.pair}|${e.side}`));
  const deletedByShipped = noExh.filter((e) => !shippedKeys.has(`${e.t}|${e.pair}|${e.side}`));
  const mDeleted = metrics(deletedByShipped);
  w(`  deleted by shipped guards: n=${mDeleted.n}  netR ${f2(mDeleted.net)}  R/t ${f2(mDeleted.rPerTrade)}  WR ${f1(mDeleted.wr)}%`);
  const keptVsDeleted = dayPairedT(shipped, deletedByShipped);
  w(`  kept-vs-deleted day-paired t: ${f2(keptVsDeleted.t)} (${keptVsDeleted.blocks} day blocks) — positive = guards delete losers`);
  w();

  // ── Part 2: threshold curves ──────────────────────────────────────────────
  w("── PART 2 · THRESHOLD CURVES (each arm re-freshened) ──");
  w("-- stretch curve (vs FAST EMA, RSI guard as-shipped 78 long-only) --");
  for (const v of [0, 0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 4.0]) {
    const m = metrics(runShippedVariant(obs, v, 78));
    w(`  stretch ≤${String(v).padEnd(4)}%  n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}`);
  }
  w("-- RSI(7) curve (stretch as-shipped 1.5%) --");
  for (const v of [0, 65, 70, 75, 78, 82, 86, 90]) {
    const m = metrics(runShippedVariant(obs, 1.5, v));
    w(`  RSI ≤${String(v).padEnd(4)}   n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}`);
  }
  w();

  // ── Part 3: candidate-term overlays on the FIXED shipped entry set ────────
  w("── PART 3 · CANDIDATE EXHAUSTION TERMS as overlay cuts on shipped entries ──");
  w(`(fixed entry set n=${shipped.length}; a cut deletes entries failing its test)`);
  type Cut = { name: string; del: (e: Entry) => boolean };
  const cuts: Cut[] = [
    { name: "del fastStretch≥2.0%", del: (e) => fastStretch(e) >= 2.0 },
    { name: "del extAtr≥2.0 (slow EMA)", del: (e) => sideAligned(e).extAtr >= 2.0 },
    { name: "del extAtr≥1.25", del: (e) => sideAligned(e).extAtr >= 1.25 },
    { name: "del run≥5 aligned", del: (e) => sideAligned(e).run >= 5 },
    { name: "del run≥3 aligned", del: (e) => sideAligned(e).run >= 3 },
    { name: "del RSI7≥80 aligned", del: (e) => sideAligned(e).rsi >= 80 },
    { name: "del RSI7≥70 aligned", del: (e) => sideAligned(e).rsi >= 70 },
    { name: "del wick≥0.7 against", del: (e) => sideAligned(e).wickAgainst >= 0.7 },
    { name: "require dip: extAtr<0.55", del: (e) => sideAligned(e).extAtr >= 0.55 },
    {
      name: "ALL candidate terms",
      del: (e) => {
        const a = sideAligned(e);
        return a.extAtr >= 2.0 || a.run >= 5 || a.rsi >= 80 || a.wickAgainst >= 0.7;
      },
    },
  ];

  const cutRows: Array<{
    name: string;
    keptN: number;
    keptNetR: number;
    keptRt: number;
    keptMaxDD: number;
    delN: number;
    delRt: number;
    delNetR: number;
    t: number;
    blocks: number;
  }> = [];
  for (const c of cuts) {
    const kept: Entry[] = [];
    const deleted: Entry[] = [];
    for (const e of shipped) (c.del(e) ? deleted : kept).push(e);
    if (kept.length < MIN_N) {
      w(`  ${c.name.padEnd(28)} kept n=${kept.length} — below MIN_N, skipped`);
      continue;
    }
    const mKept = metrics(kept);
    const mDel = metrics(deleted);
    const dp = dayPairedT(kept, deleted);
    cutRows.push({
      name: c.name,
      keptN: mKept.n,
      keptNetR: mKept.net,
      keptRt: mKept.rPerTrade,
      keptMaxDD: mKept.maxDD,
      delN: mDel.n,
      delRt: mDel.rPerTrade,
      delNetR: mDel.net,
      t: dp.t,
      blocks: dp.blocks,
    });
    w(`  ${c.name.padEnd(28)} kept n=${String(mKept.n).padStart(5)} R/t ${f2(mKept.rPerTrade)}  netR ${f2(mKept.net)}  maxDD ${f2(mKept.maxDD)}  | del n=${String(mDel.n).padStart(4)} R/t ${f2(mDel.rPerTrade)} (netR ${f2(mDel.net)})  t ${f2(dp.t)}`);
  }
  w();

  // ── Part 3b: feature-bucket attribution ───────────────────────────────────
  w("── PART 3b · FEATURE BUCKETS on shipped entries (side-aligned; avg R per bucket) ──");
  const bucketLines: string[] = [];
  const bucket = (title: string, key: (e: Entry) => number, edges: number[]): void => {
    const buckets = new Map<string, { n: number; sum: number; wins: number }>();
    for (const e of shipped) {
      const v = key(e);
      let label = `≥${edges[edges.length - 1]}`;
      for (let i = 0; i < edges.length; i++) {
        if (v < edges[i]!) {
          label = i === 0 ? `<${edges[0]}` : `[${edges[i - 1]},${edges[i]})`;
          break;
        }
      }
      const rec = buckets.get(label) ?? { n: 0, sum: 0, wins: 0 };
      rec.n++;
      rec.sum += e.r;
      if (e.r > 0) rec.wins++;
      buckets.set(label, rec);
    }
    const order = (l: string): number =>
      l.startsWith("<") ? -1e9 : l.startsWith("≥") ? 1e9 : parseFloat(l.replace(/[\[\],]/g, ""));
    const line = [...buckets.entries()]
      .sort((a, b) => order(a[0]) - order(b[0]))
      .map(([label, b]) => `${label}: n=${b.n} R/t ${f2(b.sum / Math.max(1, b.n))} WR ${f1((b.wins / Math.max(1, b.n)) * 100)}%`)
      .join("  ·  ");
    bucketLines.push(`${title} — ${line}`);
    w(`  ${title}\n    ${line}`);
  };
  bucket("fast stretch % (side-aligned)", (e) => fastStretch(e), [0, 0.5, 1.0, 1.5, 2.5]);
  bucket("extAtr vs slow EMA", (e) => sideAligned(e).extAtr, [-1, -0.2, 0.55, 1.25, 2.0]);
  bucket("close-run aligned", (e) => sideAligned(e).run, [-4, -1, 2, 5]);
  bucket("RSI7 aligned", (e) => sideAligned(e).rsi, [20, 30, 50, 70, 80]);
  bucket("wick against side", (e) => sideAligned(e).wickAgainst, [0.3, 0.58, 0.7]);
  w();

  // ── Promotion bar on the best cut ─────────────────────────────────────────
  const winner = [...cutRows].sort((a, b) => b.keptRt - a.keptRt)[0];
  if (!winner) {
    w("No cut cleared MIN_N — nothing to promote.");
    return;
  }
  w(`── PROMOTION BAR on best R/t cut: "${winner.name}" ──`);
  const keptWinner = shipped.filter((e) => {
    const c = cuts.find((x) => x.name === winner.name)!;
    return !c.del(e);
  });
  const mKept = metrics(keptWinner);
  const ndel = shipped.length - mKept.n;
  const rand: { net: number; dd: number }[] = [];
  for (let d = 0; d < CONTROL_DRAWS; d++) {
    const idx = new Set<number>();
    while (idx.size < ndel) idx.add(Math.floor(Math.random() * shipped.length));
    const kept: Entry[] = [];
    for (let i = 0; i < shipped.length; i++) if (!idx.has(i)) kept.push(shipped[i]!);
    const m = metrics(kept);
    rand.push({ net: m.net, dd: m.maxDD });
  }
  const p = (arr: number[], q: number): number => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  };
  const beatNet = rand.filter((r) => mKept.net <= r.net).length / CONTROL_DRAWS;
  const p90DD = p(rand.map((r) => r.dd), 0.9);
  const ddCut = 1 - mKept.maxDD / Math.max(1e-9, mShipped.maxDD);
  const p90Cut = 1 - p90DD / Math.max(1e-9, mShipped.maxDD);
  w(`  netR ${f2(mKept.net)} vs random-deletion control: only ${(beatNet * 100).toFixed(1)}% of ${CONTROL_DRAWS} draws keep MORE netR (filter beats ${(100 - beatNet * 100).toFixed(1)}%)`);
  w(`  maxDD cut ${f1(ddCut * 100)}% (control p90 cut ${f1(p90Cut * 100)}%)`);
  w(`  day-paired kept-vs-deleted t ${f2(winner.t)} over ${winner.blocks} day blocks`);
  const days = [...new Set(shipped.map((e) => e.day))].sort();
  const splitDay = days[Math.floor(days.length * 0.6)] ?? days[0]!;
  const isM = metrics(keptWinner.filter((e) => e.day < splitDay));
  const oosM = metrics(keptWinner.filter((e) => e.day >= splitDay));
  w(`  IS (${days[0]}..${splitDay}):  n=${isM.n} R/t ${f2(isM.rPerTrade)}  netR ${f2(isM.net)}  maxDD ${f2(isM.maxDD)}`);
  w(`  OOS (${splitDay}..):       n=${oosM.n} R/t ${f2(oosM.rPerTrade)}  netR ${f2(oosM.net)}  maxDD ${f2(oosM.maxDD)}`);
  const verdict =
    beatNet <= 0.05 && winner.t >= 2.5 && isM.rPerTrade > 0 && oosM.rPerTrade > 0
      ? "PASS — arm it in the config panel as a config change"
      : "NULL — do not change the shipped thresholds";
  w(`  VERDICT: ${verdict}`);

  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        window: { from: obs[0]!.t, to: obs[obs.length - 1]!.t, obs: obs.length, pairs: rep.seriesSize },
        exit: { stopLossPct: cfg.stopLossPct, lock: [cfg.trailLockStartR, cfg.trailLockStepR, cfg.trailLockMaxR] },
        part1: {
          noExh: mNoExh,
          shipped: mShipped,
          deleted: mDeleted,
          keptVsDeletedT: keptVsDeleted,
        },
        part2: null,
        part3: cutRows,
        buckets: bucketLines,
        winner: {
          name: winner.name,
          m: mKept,
          control: { draws: CONTROL_DRAWS, shareNetLte: beatNet, p90DD, ddCut, p90Cut, t: winner.t, blocks: winner.blocks },
          is: isM,
          oos: oosM,
          verdict,
        },
      },
      null,
      2,
    ),
  );
  w();
  w(`wrote ${OUT_JSON}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
