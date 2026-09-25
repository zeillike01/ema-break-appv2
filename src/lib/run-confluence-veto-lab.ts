/**
 * Does confluence work as a VETO rather than as an entry signal?
 *
 * The standalone confluence book cannot answer this: every trade in it is
 * confluence-approved by construction, so there is no rejected cohort to
 * compare against. The right population is the 2-sided Layer 2 book, which is
 * independently profitable (+0.233R/trade over 5,054 setups), and asking
 * whether confluence state AT THE MOMENT OF A LAYER 2 ENTRY carries extra
 * information about that entry's outcome.
 *
 * This is a filter test, not an entry test. Nothing here trades; it buckets
 * existing setups and reports whether the buckets differ by more than noise.
 *
 * The lookback window is swept rather than tuned. A veto that only works at one
 * hand-picked window is a curve fit, and reporting only the best window would
 * hide that.
 */
import fs from "node:fs";
import path from "node:path";
import { getCachedKlines } from "./kline-cache";
import { computeNvctSeries, NVCT_DEFAULTS } from "./nvct";
import { computeFwmsSeries, FWMS_DEFAULTS } from "./fwms";
import { computeConfluenceSeries, type ConfluenceSignal } from "./confluence";
import { confluenceGateSignificance } from "./confluence-gates";
import type { Kline } from "./mexc/types";

const LAB_PATH = path.join(process.cwd(), "data", "lab", "2sided-score-lab.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "confluence-veto-lab.json");
const BAR_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000 };
/** Lookback windows swept, in hours. The best one is NOT selected for the headline. */
const WINDOWS_H = [2, 4, 8, 24];

type Obs = {
  pair: string;
  t: number;
  side: "LONG" | "SHORT";
  r: number;
  reason: string;
};

type Series = { t: number; direction: "long" | "short" | "none"; pattern: string; conviction: string }[];

type Bucket = { n: number; sumR: number; meanR: number; winRate: number; ci95LowR: number; ci95HighR: number; pValue: number };

/** Two-sided standard-normal tail probability (Abramowitz & Stegun 26.2.17). */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - p : p;
}

function bucket(rows: readonly { r: number }[]): Bucket {
  const sig = confluenceGateSignificance(rows.map((r) => ({ netR: r.r })));
  const sumR = rows.reduce((s, x) => s + x.r, 0);
  return {
    n: rows.length,
    sumR: Number(sumR.toFixed(2)),
    meanR: Number((rows.length ? sumR / rows.length : 0).toFixed(4)),
    winRate: Number((rows.length ? rows.filter((x) => x.r > 0).length / rows.length : 0).toFixed(4)),
    ci95LowR: Number(sig.ci95LowR.toFixed(2)),
    ci95HighR: Number(sig.ci95HighR.toFixed(2)),
    pValue: Number(sig.pValue.toPrecision(3)),
  };
}

/**
 * Welch's test on the difference of two cohort means. The question is whether
 * the AGREE and DISAGREE cohorts differ, not whether either one on its own beats
 * zero — a filter is only useful if the buckets it creates separate.
 */
function welch(a: readonly { r: number }[], b: readonly { r: number }[]) {
  if (a.length < 2 || b.length < 2) return { diffR: 0, seR: 0, tStat: 0, pValue: 1 };
  const ma = a.reduce((s, x) => s + x.r, 0) / a.length;
  const mb = b.reduce((s, x) => s + x.r, 0) / b.length;
  const va = a.reduce((s, x) => s + (x.r - ma) ** 2, 0) / (a.length - 1);
  const vb = b.reduce((s, x) => s + (x.r - mb) ** 2, 0) / (b.length - 1);
  const se = Math.sqrt(va / a.length + vb / b.length);
  const diff = ma - mb;
  const tStat = se > 0 ? diff / se : 0;
  // Normal approximation; these cohorts are large enough for it to be fair.
  const p = 2 * (1 - normalCdf(Math.abs(tStat)));
  return { diffR: Number(diff.toFixed(4)), seR: Number(se.toFixed(4)), tStat: Number(tStat.toFixed(3)), pValue: Number(Math.min(1, p).toPrecision(3)) };
}

async function signalSeries(coin: string, tf: string, endMs: number): Promise<Series | null> {
  const [base, h4] = await Promise.all([
    getCachedKlines(coin, tf, { localOnly: true, readOnly: true, endMs }),
    getCachedKlines(coin, "4h", { localOnly: true, readOnly: true, endMs }),
  ]);
  if (base.length < 400 || h4.length < 200) return null;
  const nvct = computeNvctSeries(base, NVCT_DEFAULTS);
  const fwmsBase = computeFwmsSeries(base, FWMS_DEFAULTS);
  const fwms4 = computeFwmsSeries(h4, FWMS_DEFAULTS);
  return computeConfluenceSeries(base, nvct, fwmsBase, fwms4)
    .filter((s): s is ConfluenceSignal => s != null && s.tradeEligible && s.direction !== "none")
    .map((s) => ({ t: s.anchorCloseTime, direction: s.direction, pattern: s.pattern, conviction: s.conviction }));
}

/** Most recent trade-eligible confluence signal at or before `at`. */
function latestAt(series: Series, at: number): Series[number] | null {
  let lo = 0;
  let hi = series.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid]!.t <= at) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best < 0 ? null : series[best]!;
}

async function analyse(tf: string, obs: readonly Obs[], endMs: number) {
  const barMs = BAR_MS[tf]!;
  const coins = [...new Set(obs.map((o) => o.pair))];
  const seriesByCoin = new Map<string, Series>();
  for (const coin of coins) {
    const s = await signalSeries(coin, tf, endMs);
    if (s) seriesByCoin.set(coin, s);
  }
  const windows = WINDOWS_H.map((hours) => {
    const agree: Obs[] = [];
    const disagree: Obs[] = [];
    const silent: Obs[] = [];
    for (const o of obs) {
      const series = seriesByCoin.get(o.pair);
      const sig = series ? latestAt(series, o.t) : null;
      const ageMs = sig ? o.t - sig.t : Infinity;
      // A signal only counts as a vote if its anchor closed recently enough to
      // be actionable; anything older is treated as "no confluence opinion".
      if (!sig || ageMs > hours * 3_600_000) silent.push(o);
      else if (sig.direction === o.side.toLowerCase()) agree.push(o);
      else disagree.push(o);
    }
    const a = bucket(agree);
    const d = bucket(disagree);
    const s = bucket(silent);
    return {
      windowHours: hours,
      agree: a,
      disagree: d,
      silent: s,
      edgeAgreeMinusDisagreeR: Number((a.meanR - d.meanR).toFixed(4)),
      welch: welch(agree, disagree),
      keepAgreeOnlyTotalR: a.sumR,
      keepAgreeOnlyN: a.n,
      keepDisagreeOnlyTotalR: d.sumR,
      keepDisagreeOnlyN: d.n,
      baselineTotalR: Number(obs.reduce((s2, o) => s2 + o.r, 0).toFixed(2)),
    };
  });

  // Pattern mix of the agreement cohort at the widest window, to check whether
  // any single pattern is carrying the whole effect.
  const widest = WINDOWS_H[WINDOWS_H.length - 1]!;
  const byPattern: Record<string, { agree: number; disagree: number; agreeR: number; disagreeR: number }> = {};
  for (const o of obs) {
    const series = seriesByCoin.get(o.pair);
    const sig = series ? latestAt(series, o.t) : null;
    if (!sig || o.t - sig.t > widest * 3_600_000) continue;
    const agrees = sig.direction === o.side.toLowerCase();
    const row = (byPattern[sig.pattern] ??= { agree: 0, disagree: 0, agreeR: 0, disagreeR: 0 });
    if (agrees) { row.agree++; row.agreeR += o.r; } else { row.disagree++; row.disagreeR += o.r; }
  }
  return {
    timeframe: tf,
    pairsWithConfluenceData: seriesByCoin.size,
    pairsRequested: coins.length,
    confluenceSignalsInWindow: [...seriesByCoin.values()].reduce((n, s) => n + s.length, 0),
    windows,
    patternMixAtWidestWindow: Object.fromEntries(
      Object.entries(byPattern).map(([k, v]) => [k, {
        agreeN: v.agree, agreeMeanR: Number((v.agree ? v.agreeR / v.agree : 0).toFixed(4)),
        disagreeN: v.disagree, disagreeMeanR: Number((v.disagree ? v.disagreeR / v.disagree : 0).toFixed(4)),
      }]),
    ),
  };
}

async function main() {
  const lab = JSON.parse(fs.readFileSync(LAB_PATH, "utf8")) as {
    sample?: Record<string, unknown>;
    observations?: Obs[];
  };
  const obs = lab.observations ?? [];
  const endMs = Math.max(...obs.map((o) => o.t)) + 86_400_000;
  const report = {
    generatedAt: new Date().toISOString(),
    question: "Does confluence work as a VETO on the 2-sided book rather than as an entry signal?",
    population: {
      source: "data/lab/2sided-score-lab.json",
      setups: obs.length,
      pairs: new Set(obs.map((o) => o.pair)).size,
      from: new Date(Math.min(...obs.map((o) => o.t))).toISOString(),
      to: new Date(Math.max(...obs.map((o) => o.t))).toISOString(),
      days: Number(((Math.max(...obs.map((o) => o.t)) - Math.min(...obs.map((o) => o.t))) / 86_400_000).toFixed(1)),
      totalR: Number(obs.reduce((s, o) => s + o.r, 0).toFixed(2)),
      meanR: Number((obs.reduce((s, o) => s + o.r, 0) / obs.length).toFixed(4)),
      winRate: Number((obs.filter((o) => o.r > 0).length / obs.length).toFixed(4)),
    },
    method: {
      vote: "The most recent trade-eligible confluence signal whose anchor closed at or before the 2-sided entry time. An older anchor is treated as no opinion.",
      windows: "Lookback swept over 2/4/8/24h. A veto that only works at one window is a curve fit, so the sweep is reported rather than the best cell.",
      caveat: "This is a filter test on an already-selected 2-sided setup, not a confluence entry. It cannot tell you confluence is a good signal; only whether it adds information to a book that already works.",
    },
    results: { "15m": await analyse("15m", obs, endMs), "1h": await analyse("1h", obs, endMs) },
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  process.stderr.write(`wrote ${OUT_PATH}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
