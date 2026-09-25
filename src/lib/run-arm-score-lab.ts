/**
 * ARM SCORE LAB — does an arming-targeted, FITTED score pick better entries
 * than the book we run?
 *
 * (Findings and verdict: ARM_SCORE_JOURNAL.md. Built on the shared harness
 * src/lib/lab-replay.ts, so the entry sets here are byte-comparable with the
 * exhaustion / volume-size / candidate-score labs: one guards-OFF signal pass
 * per bar, the shipped rlock exit held constant, gross R, 192-bar forward
 * bound, per-pair completeness.)
 *
 * THE TARGET IS NOT A LABEL. Every score this project ships predicts a generic
 * "good setup". The live-book journal says the outcome of these trades is
 * decided by ONE binary event: did price travel trailLockStartR in our favour
 * before the stop (the ARM)? So this lab predicts that event from features
 * readable at the signal bar (src/lib/run-score.ts), fits the scoreboard on the
 * TRAIN days only, and reports it on days the fit never saw.
 *
 * WHAT IS HELD CONSTANT: the gates. Trend gates, the 4H filter, funding and the
 * two exhaustion vetoes all run exactly as shipped; the ARM score only RANKS
 * the setups that survived them. Nothing is re-tuned here, no config row is
 * written, and the header arm is declared BEFORE any OOS number is printed:
 *   HEADLINE ARM = score ≥ train median  (keep ≈ top half, chosen on train only)
 * Everything else in the sweep is reported for shape, not picked over.
 *
 * The exit is never varied, so the only thing under test is entry selection.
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
  type BaseBar,
  type Metrics,
} from "./lab-replay";
import {
  explainRun,
  extractRunFeatures,
  fitRunScore,
  RUN_FEATURE_KEYS,
  RUN_FEATURE_LABELS,
  scoreRun,
  type RunFeatureKey,
  type RunFeatures,
  type RunFitRow,
  type RunScoreModel,
} from "./run-score";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "arm-score-lab.json");
const TRAIN_SHARE = 0.7; // days, chronological
const KEEP_QUANTILES = [0.3, 0.5, 0.7]; // train score cut points → "keep above"
const TOPK_PER_DAY = [1, 2];
const PROMOTION_T = 2.0; // day-paired t on the headline arm's own margin

/** Domain bins the fit may not sharpen past (coarse by construction). */
const BINS: Partial<Record<RunFeatureKey, number[]>> = {
  run: [-4, -2, 0, 2, 4],
  rsi7: [30, 45, 55, 70],
  rangePos: [0.25, 0.5, 0.75],
  headroomR: [0.5, 1, 2, 4],
  volMult: [0.7, 1, 1.5, 2.5],
};

type Row = {
  t: number;
  day: string;
  pair: string;
  side: "LONG" | "SHORT";
  r: number;
  reason: string;
  /** realised peak excursion in R — `armed` ⇔ peak ≥ trailLockStartR */
  peak: number;
  armed: boolean;
  /** arm-score value (fitted on train days, applied to every day) */
  score: number;
  /** shipped own-score at the same bar (guards-off pass), for the comparator */
  own: number;
  features: RunFeatures;
  /** 24h quote volume, for the matched-volume control */
  vol24: number;
};

/** Deterministic PRNG so a control draw is reproducible from the seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileOf(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[i]!;
}

/**
 * The shipped entry sequence with its guards ON, plus freshness semantics copied
 * from the exhaustion lab: a pair must go quiet or flip side before it can
 * re-signal. Every arm below is a pure FILTER over this one sequence, so no arm
 * can gain entries the shipped book would not have taken, and freshness is
 * identical across arms.
 */
function guardedEntries(obs: BaseBar[], cfg: { maxEmaStretchPct: number; maxRsiLong: number; rsiLongGuard: boolean }): BaseBar[] {
  const out: BaseBar[] = [];
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  for (const o of obs) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const st =
        o.emaFast > 0
          ? o.baseSide === "LONG"
            ? ((o.lastClose - o.emaFast) / o.emaFast) * 100
            : ((o.emaFast - o.lastClose) / o.emaFast) * 100
          : 0;
      const rsiOk = o.baseSide !== "LONG" || !cfg.rsiLongGuard || o.rsi7 <= cfg.maxRsiLong;
      if (st <= cfg.maxEmaStretchPct && rsiOk) side = o.baseSide;
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    out.push(o);
  }
  return out;
}

/**
 * Matched-n random-thinning null: how often does a score-blind book of exactly
 * `n` entries drawn from the SAME pool do at least as well? Two variants —
 * uniform, and side-matched to the arm's LONG/SHORT mix so a side skew can't
 * masquerade as skill. Returns sorted netR distributions.
 */
function controlDist(pool: Row[], n: number, longMix: number, seed: number): { unif: number[]; side: number[] } {
  const rand = mulberry32(seed);
  const draw = (arr: Row[], k: number): number => {
    const copy = [...arr];
    let s = 0;
    for (let i = 0; i < k && copy.length > 0; i++) {
      const j = Math.floor(rand() * copy.length);
      s += copy[j]!.r;
      copy.splice(j, 1);
    }
    return s;
  };
  const longs = pool.filter((r) => r.side === "LONG");
  const shorts = pool.filter((r) => r.side === "SHORT");
  const unif: number[] = [];
  const side: number[] = [];
  for (let d = 0; d < CONTROL_DRAWS; d++) {
    unif.push(draw(pool, n));
    side.push(draw(longs, longMix) + draw(shorts, n - longMix));
  }
  return { unif: unif.sort((a, b) => a - b), side: side.sort((a, b) => a - b) };
}

function line(name: string, m: Metrics): string {
  return `${name.padEnd(26)} n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}  stops ${f1(m.stopShare)}%  L/S ${m.long}/${m.short}`;
}

async function main(): Promise<void> {
  const w = (s = ""): void => console.log(s);

  const rep = await buildBaseBars();
  const { cfg, bars: obs } = rep;
  const lockR = cfg.trailLockStartR;

  w("=".repeat(78));
  w("ARM SCORE LAB — an entry score fitted to the event that actually pays (the ARM)");
  w("=".repeat(78));
  w(`config (paper): EMA ${cfg.emaFast}/${cfg.emaSlow} · minScore ${cfg.minScore} · minGap ${cfg.minGap} · stop ${cfg.stopLossPct}%`);
  w(`  lock ${lockR}R/${cfg.trailLockStepR}/${cfg.trailLockMaxR}R · guards ON: stretch ${cfg.maxEmaStretchPct}% · RSI(7) long ${cfg.rsiLongGuard ? cfg.maxRsiLong : "off"}`);
  w(`  exit held constant · gross R · gates (trend, 4H, funding, exhaustion) exactly as shipped`);
  w();
  w(`  ${rep.ticks} L1 ticks · ${rep.seriesSize} pairs · ${iso(rep.t0)} -> ${iso(rep.t1)} UTC (${((rep.t1 - rep.t0) / 86400000).toFixed(1)} days)`);
  w(`  ${rep.scored} bars scored (stale ${rep.staleSkipped}, warmup ${rep.warmupSkipped})`);
  w();

  // ── Entries + features ────────────────────────────────────────────────────
  const seq = guardedEntries(obs, cfg);
  const rowsAll: Omit<Row, "score">[] = [];
  let noFeatures = 0;
  for (const o of seq) {
    const side = o.baseSide!;
    const ex = side === "LONG" ? o.long : o.short;
    const peak = side === "LONG" ? o.longPeak : o.shortPeak;
    const f = extractRunFeatures({
      side,
      closeWindow: o.closeWindow,
      volWindow: o.volWindow,
      emaFast: o.emaFast,
      emaSlow: o.emaSlow,
      lastClose: o.lastClose,
      atrPct: o.candAtrPct,
      run: o.run,
      rsi7: o.rsi7,
      imb: o.imb,
      flow: o.flow,
      spreadPct: o.spreadPct,
      riskDist: o.lastClose * (cfg.stopLossPct / 100),
    });
    if (!f) {
      noFeatures++;
      continue;
    }
    rowsAll.push({
      t: o.t,
      day: o.day,
      pair: o.pair,
      side,
      r: ex.r,
      reason: ex.reason,
      peak,
      armed: peak >= lockR,
      own: o.ownScore,
      features: f,
      vol24: o.vol24,
    });
  }

  // ── Chronological day split ───────────────────────────────────────────────
  const days = [...new Set(rowsAll.map((r) => r.day))].sort();
  const cut = Math.max(1, Math.min(days.length - 1, Math.floor(days.length * TRAIN_SHARE)));
  const trainDays = new Set(days.slice(0, cut));
  const testDays = new Set(days.slice(cut));
  const isTrain = (r: { day: string }): boolean => trainDays.has(r.day);
  const rows = (sel: (r: Omit<Row, "score">) => boolean): Omit<Row, "score">[] => rowsAll.filter(sel);

  const armedPct = (xs: { armed: boolean }[]): number =>
    xs.length === 0 ? NaN : (xs.filter((x) => x.armed).length / xs.length) * 100;

  w(`  ${seq.length} shipped-gated entries -> ${rowsAll.length} with features (dropped ${noFeatures} on thin windows)`);
  w(`  ARM base rate (peak >= ${lockR}R before the stop): ${f1(armedPct(rowsAll))}% of entries`);
  w(`  days ${days.length}: TRAIN ${days[0]}..${days[cut - 1]} (${trainDays.size}d, n=${rows(isTrain).length})  ·  TEST ${days[cut]}..${days[days.length - 1]} (${testDays.size}d, n=${rows((r) => !isTrain(r)).length})`);
  w();

  // ── Fit — train days only ─────────────────────────────────────────────────
  const trainRows: RunFitRow[] = rows(isTrain).map((r) => ({ features: r.features, armed: r.armed ? 1 : 0 }));
  const model: RunScoreModel = fitRunScore(trainRows, BINS, 40);

  w("── PART 1 · WHAT THE FIT BELIEVES (train days only) ──");
  w(`  base arming rate ${f1(model.baseArmedPct)}% · fitted on ${model.fittedOn} entries · bins thinner than ${model.minBinN} contribute 0`);
  const board = model.terms
    .flatMap((t) =>
      t.lifts.map((lift, i) => ({
        key: t.key,
        label:
          i === 0
            ? `<${f2(t.edges[0]!)}`
            : i === t.edges.length
              ? `>=${f2(t.edges[t.edges.length - 1]!)}`
              : `[${f2(t.edges[i - 1]!)},${f2(t.edges[i]!)})`,
        lift,
        n: t.counts[i]!,
      })),
    )
    .filter((b) => b.n >= model.minBinN)
    .sort((a, b) => Math.abs(b.lift) - Math.abs(a.lift));
  for (const b of board.slice(0, 12)) {
    w(`    ${(RUN_FEATURE_LABELS[b.key as RunFeatureKey] ?? b.key).padEnd(34)} ${b.label.padEnd(14)} n=${String(b.n).padStart(5)}  arming ${b.lift >= 0 ? "+" : ""}${f1(b.lift)} pts vs base`);
  }
  w();

  // Score every entry with the train-fitted model (no refit, no leakage).
  const scored: Row[] = rowsAll.map((r) => ({ ...r, score: scoreRun(model, r.features) }));

  // ── Part 2: does the score rank arming on unseen days? ────────────────────
  const oos = scored.filter((r) => !isTrain(r));
  w("── PART 2 · OOS RANKING (train-fitted score, unseen days) ──");
  const byScore = [...oos].sort((a, b) => a.score - b.score);
  const Q = 5;
  const curve: { q: string; n: number; armed: number; r: number; stop: number; net: number }[] = [];
  w(`  ${"quintile".padEnd(12)} n=${String("n").padStart(4)}  armed%  R/trade  stops%  netR`);
  for (let i = 0; i < Q; i++) {
    const lo = Math.floor((i / Q) * byScore.length);
    const hi = Math.floor(((i + 1) / Q) * byScore.length);
    const slice = byScore.slice(lo, hi);
    if (slice.length === 0) continue;
    const m = metrics(slice);
    const ar = armedPct(slice);
    curve.push({ q: `Q${i + 1}`, n: slice.length, armed: ar, r: m.rPerTrade, stop: m.stopShare, net: m.net });
    w(`  Q${i + 1}        ${String(slice.length).padStart(6)}  ${f1(ar).padStart(5)}  ${f2(m.rPerTrade).padStart(7)}  ${f1(m.stopShare).padStart(5)}  ${f2(m.net).padStart(7)}`);
  }
  const qLo = metrics(byScore.slice(0, Math.floor(byScore.length / Q)));
  const qHi = metrics(byScore.slice(Math.floor(byScore.length * (Q - 1) / Q)));
  const marginT = dayPairedT(
    byScore.slice(Math.floor(byScore.length / 2)).map((r) => ({ day: r.day, r: r.r })),
    byScore.slice(0, Math.floor(byScore.length / 2)).map((r) => ({ day: r.day, r: r.r })),
  );
  w();
  w(`  top-1 quintile vs bottom-1: R/t ${f2(qHi.rPerTrade)} vs ${f2(qLo.rPerTrade)} · armed ${f1(armedPct(byScore.slice(Math.floor(byScore.length * (Q - 1) / Q))))}% vs ${f1(armedPct(byScore.slice(0, Math.floor(byScore.length / Q))))}%`);
  w(`  day-paired t on the score's own top-half vs bottom-half: t = ${f2(marginT.t)} over ${marginT.blocks} days`);
  w();

  // ── Part 3: arms — pure filters over the same sequence ────────────────────
  const trainScores = scored.filter(isTrain).map((r) => r.score).sort((a, b) => a - b);
  type Arm = { name: string; kind: "score" | "topk" | "own"; thr: number; keep: (list: Row[]) => Row[] };
  const arms: Arm[] = KEEP_QUANTILES.map((q) => {
    const thr = quantileOf(trainScores, q);
    return {
      name: `score >= train p${Math.round(q * 100)} (${f1(thr)})`,
      kind: "score" as const,
      thr,
      keep: (list: Row[]) => list.filter((r) => r.score >= thr),
    };
  });
  for (const k of TOPK_PER_DAY) {
    arms.push({
      name: `top ${k}/day by score`,
      kind: "topk",
      thr: k,
      keep: (list: Row[]) => {
        const byDay = new Map<string, Row[]>();
        for (const r of list) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
        const out: Row[] = [];
        for (const day of byDay.values()) out.push(...[...day].sort((a, b) => b.score - a.score).slice(0, k));
        return out;
      },
    });
  }
  const ownTrain = scored.filter(isTrain).map((r) => r.own).sort((a, b) => a - b);
  const ownThr = quantileOf(ownTrain, 0.5);
  arms.push({
    name: `SHIPPED own-score >= p50 (${f1(ownThr)})`,
    kind: "own",
    thr: ownThr,
    keep: (list: Row[]) => list.filter((r) => r.own >= ownThr),
  });

  w("── PART 3 · THE SWEEP (OOS = unseen days; every arm filters the same entries) ──");
  const oosPool = scored.filter((r) => !isTrain(r));
  const isPool = scored.filter(isTrain);
  w(`  ${line("book (no score filter)", metrics(oosPool))}`);
  const armResults: { name: string; kind: string; thr: number; oos: Metrics; is: Metrics; maxDD: number; kept: number; armedPctKept: number }[] = [];
  for (const a of arms) {
    const o = a.keep(oosPool);
    const i = a.keep(isPool);
    const m = metrics(o);
    const mi = metrics(i);
    armResults.push({
      name: a.name,
      kind: a.kind,
      thr: a.thr,
      oos: m,
      is: mi,
      maxDD: m.maxDD,
      kept: o.length,
      armedPctKept: armedPct(o),
    });
    w(`  ${line(a.name, m)}  keep ${f1((o.length / Math.max(1, oosPool.length)) * 100)}%  armed ${f1(armedPct(o))}%`);
    w(`  ${" ".repeat(26)} IS twin: n=${String(mi.n).padStart(5)} R/t ${f2(mi.rPerTrade)} maxDD ${f2(mi.maxDD)}`);
  }
  w();

  // ── Part 4: controls — matched-n random thinning, side-matched ────────────
  w("── PART 4 · CONTROLS (matched-n random thinning of the SAME OOS pool) ──");
  const headline = armResults.find((a) => a.name.startsWith("score >= train p50"))!;
  const headlineArm = arms.find((a) => a.name.startsWith("score >= train p50"))!;
  const kept = headlineArm.keep(oosPool);
  const dropped = oosPool.filter((r) => !kept.includes(r));
  const nKept = kept.length;

  const keptLong = kept.filter((r) => r.side === "LONG").length;
  const oosCtrl = controlDist(oosPool, nKept, keptLong, 20260925);
  const sortedUnif = oosCtrl.unif;
  const sortedSide = oosCtrl.side;
  const pctBelow = (xs: number[], v: number): number => (xs.filter((x) => x < v).length / xs.length) * 100;
  w(`  ${line("HEADLINE ARM", headline.oos)}`);
  w(`  ${line("dropped by the score", metrics(dropped))}`);
  w(`  random thinning, n=${nKept}, ${CONTROL_DRAWS} draws: netR p50 ${f2(quantileOf(sortedUnif, 0.5))} p90 ${f2(quantileOf(sortedUnif, 0.9))} -> arm beats ${f1(pctBelow(sortedUnif, headline.oos.net))}% of draws`);
  w(`  side-matched draws:              p50 ${f2(quantileOf(sortedSide, 0.5))} p90 ${f2(quantileOf(sortedSide, 0.9))} -> arm beats ${f1(pctBelow(sortedSide, headline.oos.net))}% of draws`);
  w();

  // ── Part 5: attribution — why it kept what it kept ────────────────────────
  w("── PART 5 · ATTRIBUTION ──");
  const t = dayPairedT(
    kept.map((r) => ({ day: r.day, r: r.r })),
    dropped.map((r) => ({ day: r.day, r: r.r })),
  );
  const topTerms = new Map<string, number>();
  for (const r of kept) {
    for (const e of explainRun(model, r.features, 2)) {
      topTerms.set(e.key, (topTerms.get(e.key) ?? 0) + 1);
    }
  }
  const ranked = [...topTerms.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  w(`  kept-vs-dropped day-paired t = ${f2(t.t)} over ${t.blocks} days (threshold for this sweep: ${f2(PROMOTION_T)})`);
  w(`  armed: kept ${f1(headline.armedPctKept)}% vs dropped ${f1(armedPct(dropped))}%  ·  stops: kept ${f1(headline.oos.stopShare)}% vs dropped ${f1(metrics(dropped).stopShare)}%`);
  w(`  what the score rewarded most often: ${ranked.map(([k, c]) => `${RUN_FEATURE_LABELS[k as RunFeatureKey] ?? k} (${c})`).join(" · ")}`);
  w();

  // ── Part 6: power check — the same fit and test on ALL days ──────────────
  // Deliberately optimistic: the model is fitted on the outcomes it is judged
  // on. The point is diagnostic. If the arm is ALSO unable to rank arming
  // when it has every day to learn from, then the OOS miss is not "the fit
  // failed to transfer" — it is "these features carry no signal in this
  // sample". The control null stays valid (selection-blind draws from the same
  // pool), so the matched-n comparison is still informative.
  const fullModel = fitRunScore(
    scored.map((r) => ({ features: r.features, armed: r.armed ? 1 : 0 })),
    BINS,
    40,
  );
  const full = scored.map((r) => ({ ...r, score: scoreRun(fullModel, r.features) }));
  const fullThr = quantileOf(full.map((r) => r.score).sort((a, b) => a - b), 0.5);
  const fullKept = full.filter((r) => r.score >= fullThr);
  const fullDropped = full.filter((r) => r.score < fullThr);
  const tFull = dayPairedT(
    fullKept.map((r) => ({ day: r.day, r: r.r })),
    fullDropped.map((r) => ({ day: r.day, r: r.r })),
  );
  const fullCtrl = controlDist(full, fullKept.length, fullKept.filter((r) => r.side === "LONG").length, 777001);
  const kCells = arms.length + KEEP_QUANTILES.length;
  const fdrT = Math.sqrt(2 * Math.log(kCells));
  w("── PART 6 · POWER CHECK (all days, fit and test share data — optimistic) ──");
  w(`  full-sample base arming rate ${f1(fullModel.baseArmedPct)}% · in-sample margin t = ${f2(tFull.t)} over ${tFull.blocks} days`);
  w(`  kept ${fullKept.length} (armed ${f1(armedPct(fullKept))}%, R/t ${f2(metrics(fullKept).rPerTrade)}) vs dropped (armed ${f1(armedPct(fullDropped))}%, R/t ${f2(metrics(fullDropped).rPerTrade)})`);
  w(`  control: random thinning p50 ${f2(quantileOf(fullCtrl.unif, 0.5))} p90 ${f2(quantileOf(fullCtrl.unif, 0.9))} -> arm beats ${f1(pctBelow(fullCtrl.unif, metrics(fullKept).net))}% of draws`);
  w();

  // ── Part 7: expanding walk-forward — the decisive transfer test ──────────
  // The single 9/5 split gives 5 test days; that is not enough to tell "the
  // score has no skill" from "this split was unlucky". Here the model is
  // refitted before every day using only strictly earlier days, and each day
  // is judged with ITS OWN train median as the cut (never the test day's
  // scores), so every one of the last 12 days becomes a test day.
  const wf: (Row & { thr: number })[] = [];
  for (const d of days.slice(2)) {
    const prior = scored.filter((r) => r.day < d);
    if (prior.length < 200) continue;
    const m = fitRunScore(prior.map((r) => ({ features: r.features, armed: r.armed ? 1 : 0 })), BINS, 40);
    const thr = quantileOf(prior.map((r) => scoreRun(m, r.features)).sort((a, b) => a - b), 0.5);
    for (const r of scored.filter((x) => x.day === d)) wf.push({ ...r, score: scoreRun(m, r.features), thr });
  }
  const wfKept = wf.filter((r) => r.score >= r.thr);
  const wfDropped = wf.filter((r) => r.score < r.thr);
  const tWf = dayPairedT(
    wfKept.map((r) => ({ day: r.day, r: r.r })),
    wfDropped.map((r) => ({ day: r.day, r: r.r })),
  );
  const wfCtrl = controlDist(wf, wfKept.length, wfKept.filter((r) => r.side === "LONG").length, 424242);
  w(`── PART 7 · WALK-FORWARD (model refitted before each day, ${tWf.blocks} test days) ──`);
  w(`  ${line("walk-forward arm", metrics(wfKept))}`);
  w(`  ${line("walk-forward dropped", metrics(wfDropped))}`);
  w(`  armed: kept ${f1(armedPct(wfKept))}% vs dropped ${f1(armedPct(wfDropped))}% · day-paired t = ${f2(tWf.t)} (bar ${f2(fdrT)})`);
  w(`  control: p50 ${f2(quantileOf(wfCtrl.unif, 0.5))} p90 ${f2(quantileOf(wfCtrl.unif, 0.9))} -> arm beats ${f1(pctBelow(wfCtrl.unif, metrics(wfKept).net))}% of draws`);
  w();

  // ── Verdict ──────────────────────────────────────────────────────────────
  const benchOos = metrics(oosPool);
  const barA = headline.oos.net > quantileOf(sortedUnif, 0.9);
  const barB = Math.sign(headline.oos.rPerTrade) === Math.sign(headline.is.rPerTrade);
  const barC = Math.abs(t.t) > PROMOTION_T;
  w("── VERDICT ──");
  w(`  headline arm: netR ${f2(headline.oos.net)} vs book ${f2(benchOos.net)} (keep ${f1((nKept / oosPool.length) * 100)}% of entries)`);
  w(`  R/trade ${f2(headline.oos.rPerTrade)} vs book ${f2(benchOos.rPerTrade)}  ·  stops ${f1(headline.oos.stopShare)}% vs ${f1(benchOos.stopShare)}%  ·  maxDD ${f2(headline.oos.maxDD)} vs ${f2(benchOos.maxDD)}`);
  w(`  (a) beats p90 of matched-n random thinning: ${barA ? "PASS" : "FAIL"}`);
  w(`  (b) same sign R/trade IS ${f2(headline.is.rPerTrade)} / OOS ${f2(headline.oos.rPerTrade)}: ${barB ? "PASS" : "FAIL"}`);
  w(`  (c) day-paired t on kept-vs-dropped > ${f2(PROMOTION_T)}: ${barC ? "PASS" : "FAIL"} (t=${f2(t.t)})`);
  w(`  walk-forward (12 days, refit per day): netR ${f2(metrics(wfKept).net)} vs book ${f2(metrics(wf).net)} · R/t ${f2(metrics(wfKept).rPerTrade)} vs ${f2(metrics(wf).rPerTrade)} · stops ${f1(metrics(wfKept).stopShare)}% vs ${f1(metrics(wf).stopShare)}%`);
  w(`  sweep multiplicity: k=${kCells} cells -> |t| must clear ${f2(fdrT)} for the sweep to mean anything (in-sample t ${f2(tFull.t)}, walk-forward t ${f2(tWf.t)})`);
  w(`  => ${barA && barB && barC ? "PROMOTE (review, then a forward test — no config was written)" : "NULL — nothing to adopt"}`);
  w();

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sample: { ticks: rep.ticks, pairs: rep.seriesSize, days: days.length, trainDays: trainDays.size, testDays: testDays.size, entries: scored.length },
        config: { lockR, stopLossPct: cfg.stopLossPct, maxEmaStretchPct: cfg.maxEmaStretchPct, maxRsiLong: cfg.maxRsiLong },
        armBaseRatePct: armedPct(rowsAll),
        model: {
          baseArmedPct: model.baseArmedPct,
          fittedOn: model.fittedOn,
          minBinN: model.minBinN,
          terms: model.terms.map((x) => ({ key: x.key, edges: x.edges, lifts: x.lifts, counts: x.counts })),
        },
        trainBoard: board.slice(0, 30),
        oosCurve: curve,
        arms: armResults,
        controls: {
          draws: CONTROL_DRAWS,
          unif: { p50: quantileOf(sortedUnif, 0.5), p90: quantileOf(sortedUnif, 0.9), beatPct: pctBelow(sortedUnif, headline.oos.net) },
          sideMatched: { p50: quantileOf(sortedSide, 0.5), p90: quantileOf(sortedSide, 0.9), beatPct: pctBelow(sortedSide, headline.oos.net) },
        },
        attribution: { dayPairedT: t, keptArmedPct: headline.armedPctKept, droppedArmedPct: armedPct(dropped), topTerms: ranked },
        benchmark: benchOos,
        promotion: { barA, barB, barC, t: t.t, headline: headline.name, kCells, fdrT },
        walkForward: {
          days: tWf.blocks,
          t: tWf,
          kept: metrics(wfKept),
          dropped: metrics(wfDropped),
          book: metrics(wf),
          keptArmedPct: armedPct(wfKept),
          droppedArmedPct: armedPct(wfDropped),
          control: { p50: quantileOf(wfCtrl.unif, 0.5), p90: quantileOf(wfCtrl.unif, 0.9), beatPct: pctBelow(wfCtrl.unif, metrics(wfKept).net) },
        },
        powerCheck: {
          baseArmedPct: fullModel.baseArmedPct,
          inSampleMarginT: tFull,
          keptArmedPct: armedPct(fullKept),
          droppedArmedPct: armedPct(fullDropped),
          kept: metrics(fullKept),
          dropped: metrics(fullDropped),
          control: { p50: quantileOf(fullCtrl.unif, 0.5), p90: quantileOf(fullCtrl.unif, 0.9), beatPct: pctBelow(fullCtrl.unif, metrics(fullKept).net) },
        },
        noFeatureRows: noFeatures,
        featureKeys: RUN_FEATURE_KEYS,
      },
      null,
      2,
    ),
  );
  w(`wrote ${path.relative(process.cwd(), OUT_JSON)}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
