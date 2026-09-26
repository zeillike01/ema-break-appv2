/**
 * WHERE DOES THE LAYER 2 BOOK ACTUALLY LOSE?
 *
 * Inventing an indicator before knowing what the loss looks like is how you end
 * up tuning noise. This is the diagnostic that has to come first: it tests
 * causal, entry-time features from the real 2-sided population against the
 * outcome that actually costs money (Stop Loss vs Trail Lock).
 *
 * POPULATION: data/lab/2sided-score-lab.json — the real Layer 2 scoring
 * (5,054 setups, +0.233R/trade, 45.6% win). Capped at the L1 retention window
 * (60 days, of which ~13 are present), so this is a SMALL sample and the
 * multiplicity bar below is doing real work.
 *
 * DISCIPLINE:
 *  · Only features readable at or before the entry bar close are used.
 *  · Every feature is binned and reported, not threshold-fit, so a feature that
 *    only works at one hand-picked cut is visible as such.
 *  · |t| must clear sqrt(2·ln k) for k tested cells (the same bar the
 *    ema200 / full-stack / h4gate labs apply).
 *  · Split day-paired: tune on the first half of days, confirm on the second.
 */
import fs from "node:fs";
import path from "node:path";


const LAB_PATH = path.join(process.cwd(), "data", "lab", "2sided-score-lab.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "layer2-loss-diagnosis.json");

type Obs = {
  pair: string; t: number; day: string; side: "LONG" | "SHORT";
  ownScore: number; oppScore: number; margin: number; decisiveness: number;
  dTrend: number; dGap: number; dBook: number; dFlow: number; dResid: number;
  imbalance: number; flowBias: number; spreadPct: number; atrPct: number;
  entryPrice: number; riskDist: number; r: number; reason: string;
  bars: number; peakR: number;
};

/** Causal, entry-time readable features. Nothing here may use `r` or `peakR`. */
const FEATURES: Record<string, (o: Obs) => number> = {
  // How decisive the score was, and which leg produced it.
  scoreMargin: (o) => o.margin,
  decisiveness: (o) => o.decisiveness,
  dTrend: (o) => o.dTrend,
  dGap: (o) => o.dGap,
  dBook: (o) => o.dBook,
  dFlow: (o) => o.dFlow,
  dResid: (o) => o.dResid,
  // L1 microstructure as read at entry.
  imbalance: (o) => o.imbalance,
  flowBias: (o) => o.flowBias,
  spreadPct: (o) => o.spreadPct,
  atrPct: (o) => o.atrPct,
  // Entry geometry: how far the stop has to sit from the market.
  riskDist: (o) => o.riskDist,
  atrToRisk: (o) => (o.riskDist > 0 ? (o.atrPct / 100) / o.riskDist : NaN),
};

/**
 * One-sample t on the mean R. Was confluenceGateSignificance from the
 * confluence module; kept inline here when that book was removed, because the
 * statistic itself is book-agnostic and this lab still needs it.
 */
function tstat(rows: readonly Obs[]): { mean: number; t: number; n: number } {
  const v = rows.map((o) => o.r).filter(Number.isFinite);
  const n = v.length;
  if (n < 2) return { mean: NaN, t: NaN, n };
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const varr = v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1);
  const sd = Math.sqrt(varr);
  return { mean, t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN, n };
}

function quantileBins(values: number[], k: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  return Array.from({ length: k - 1 }, (_, i) => sorted[Math.floor(((i + 1) * sorted.length) / k)]!);
}

function main() {
  const lab = JSON.parse(fs.readFileSync(LAB_PATH, "utf8")) as { observations?: Obs[] };
  const obs = (lab.observations ?? []).filter((o) => Number.isFinite(o.r));
  const days = [...new Set(obs.map((o) => o.day))].sort();
  const splitDay = days[Math.floor(days.length / 2)]!;
  const tune = obs.filter((o) => o.day < splitDay);
  const valid = obs.filter((o) => o.day >= splitDay);
  const BINS = 5;
  const cells = Object.keys(FEATURES).length * (BINS - 1);
  const bar = Math.sqrt(2 * Math.log(cells));

  const report = {
    generatedAt: new Date().toISOString(),
    purpose: "Locate the Layer 2 loss structure using causal entry-time features, before inventing any new indicator.",
    population: {
      setups: obs.length,
      days: days.length,
      splitDay,
      tuneSetups: tune.length,
      validationSetups: valid.length,
      totalR: Number(obs.reduce((s, o) => s + o.r, 0).toFixed(2)),
      meanR: Number((obs.reduce((s, o) => s + o.r, 0) / obs.length).toFixed(4)),
      winRate: Number((obs.filter((o) => o.r > 0).length / obs.length).toFixed(4)),
      exits: obs.reduce<Record<string, number>>((m, o) => ({ ...m, [o.reason]: (m[o.reason] ?? 0) + 1 }), {}),
    },
    multiplicity: { cellsTested: cells, barT: Number(bar.toFixed(3)), rule: "|t| on the extreme bin must clear this on BOTH halves" },
    features: {} as Record<string, unknown>,
  };

  for (const [name, read] of Object.entries(FEATURES)) {
    const vals = obs.map(read).filter(Number.isFinite);
    if (vals.length < obs.length * 0.5) {
      report.features[name] = { skipped: `only ${vals.length}/${obs.length} finite reads` };
      continue;
    }
    const cuts = quantileBins(vals, BINS);
    const assign = (o: Obs) => {
      const v = read(o);
      if (!Number.isFinite(v)) return -1;
      let b = 0;
      while (b < cuts.length && v > cuts[b]!) b++;
      return b;
    };
    const bins = Array.from({ length: BINS }, (_, b) => {
      const rows = obs.filter((o) => assign(o) === b);
      const tuneRows = tune.filter((o) => assign(o) === b);
      const validRows = valid.filter((o) => assign(o) === b);
      const all = tstat(rows);
      const tn = tstat(tuneRows);
      const vn = tstat(validRows);
      return {
        bin: b,
        range: b === 0 ? `<=${cuts[0]!.toFixed(4)}` : b === BINS - 1 ? `>${cuts[BINS - 2]!.toFixed(4)}` : `${cuts[b - 1]!.toFixed(4)}..${cuts[b]!.toFixed(4)}`,
        n: all.n,
        meanR: all.mean,
        t: Number(all.t.toFixed(2)),
        winRate: Number((rows.length ? rows.filter((o) => o.r > 0).length / rows.length : 0).toFixed(3)),
        stopRate: Number((rows.length ? rows.filter((o) => o.reason === "Stop Loss").length / rows.length : 0).toFixed(3)),
        tuneMeanR: tn.mean, tuneN: tn.n, tuneT: Number(tn.t.toFixed(2)),
        validMeanR: vn.mean, validN: vn.n, validT: Number(vn.t.toFixed(2)),
        bothHalvesAgree: tn.n >= 20 && vn.n >= 20 && Math.sign(tn.mean) === Math.sign(vn.mean),
        clearsBarBothHalves: Math.abs(tn.t) > bar && Math.abs(vn.t) > bar && Math.sign(tn.mean) === Math.sign(vn.mean),
      };
    });
    const worst = bins.reduce((a, b) => (b.meanR < a.meanR ? b : a));
    report.features[name] = {
      cuts: cuts.map((c) => Number(c.toFixed(5))),
      bins,
      worstBinMeanR: worst.meanR,
      spreadBestMinusWorst: Number((Math.max(...bins.map((b) => b.meanR)) - Math.min(...bins.map((b) => b.meanR))).toFixed(4)),
    };
  }

  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  process.stderr.write(`wrote ${OUT_PATH}\n`);
}

main();
