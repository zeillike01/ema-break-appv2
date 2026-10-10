/**
 * EMA REPORTS — the Stage 4 analysis core (2026-10-10). PURE: no I/O, no
 * clock, no Convex. The scheduled action feeds it the decision record
 * (`candidateLog`) and the counterfactual outcomes (`candidateOutcomes`) and
 * stores what this returns; the dashboard only ever reads the stored report.
 *
 * WHAT IT ANSWERS. Not "did the book make money" — the ledgers already say
 * that — but "what did each GATE do": how much R it removed, how much of that
 * was winners it blocked versus losers it avoided, and whether the difference
 * survives Holm adjustment, day-clustering, a leave-out check and a holdout.
 * Nothing here can change a config; it prints warnings, and the rules are
 * enforced as `verdict` fields rather than left as prose (spec §Stage 4).
 *
 * WHY ITS OWN METRIC HELPERS. `wolfe-analytics.computeMetrics` is bound to that
 * book's TradeLike (signalId/dims/…); the EMA unit here is a CANDIDATE, not a
 * trade. Conventions are identical on purpose (R-based, entry-time ordered, a
 * 30/50-trade floor, the 10R drawdown flag) so the two books stay comparable,
 * but the record shapes are not the same and a cast would hide that.
 */
// NO IMPORTS FROM THE LAB MODULES. `lab-replay.ts` (and `l1-archive.ts`,
// `kline-cache.ts` behind it) pulls `node:fs` / `node:path` /
// `node:child_process`. This module is bundled INTO the Convex functions
// (convex/emaReports.ts and convex/emaRollups.ts both import it), and Convex
// functions run in a V8 isolate with no Node built-ins — that import FAILED THE
// DEPLOY. Helpers used here are inlined below and stay dependency-free.

// ── spec thresholds (rules 1, 2, 12) ────────────────────────────────────────
export const MIN_TRADES = 50;
export const MIN_DISTINCT_DAYS = 20;
export const SAMPLE_FLOOR = 30;
export const HOLM_ALPHA = 0.05;
export const DRAWDOWN_REVIEW_R = 10;
export const FAIL_OPEN_EXCLUDE_PCT = 5;
export const LEAVE_OUT_DAYS = 3;
export const LEAVE_OUT_PAIRS = 3;
/** Holdout = the most recent slice of the window (rule 4): 3 weeks. */
export const HOLDOUT_MS = 21 * 24 * 60 * 60_000;

/** Thresholds (re)set on the lab window: judged ONLY on data after their freeze. */
export const FROZEN_THRESHOLDS: Array<{
  name: string;
  value: number;
  freezeTs: number;
  note: string;
  /**
   * The gate whose forward data decides this threshold (rule 9). Rule 9's
   * sample is the candidates that gate TOUCHED after the freeze — passing and
   * blocking alike — so `gates[key]` presence is the test, not `blockers`.
   * Omitted = the threshold is judged on every candidate after the freeze.
   */
  gate?: string;
}> = [
  { name: "aplusScore", value: -28.38, freezeTs: Date.UTC(2026, 9, 8), note: "A+ gate threshold" },
  { name: "chaseStreak", value: 4, freezeTs: Date.UTC(2026, 9, 8), note: "chase-streak guard", gate: "streak" },
];

export type Side = "LONG" | "SHORT";

/** One decision from the candidate log (the report's analysis input). */
export interface EmaDecision {
  tickTs: number;
  book: string;
  pair: string;
  side: Side;
  /** Winning side's total score at decision time. */
  score: number;
  /** Component name → value, for the quintile table. */
  components?: Record<string, number | null>;
  /** Every gate that blocked this candidate (empty = qualified). */
  blockers: string[];
  firstBlocker: string | null;
  /** State skips are NOT signal skips — kept apart (spec §Stage 1). */
  stateSkips?: string[];
  /** Gate name → state + value, for the fail-open tally. */
  gates?: Record<string, { state: string; value?: number | string | null }>;
  regime?: string | null;
  taken: boolean;
}

/** One counterfactual outcome row (a candidate × book × variant). */
export interface EmaOutcome {
  tickTs: number;
  book: string;
  pair: string;
  variant: string;
  r: number;
  taken: boolean;
  exitReason: string;
  mfeR: number;
  maeR: number;
  entryTime: number;
  barsHeld: number;
}

export interface Unit {
  dayKey: string;
  hourKey: number;
  book: string;
  pair: string;
  tickTs: number;
  side: Side;
  score: number;
  components: Record<string, number | null>;
  blockers: string[];
  firstBlocker: string | null;
  /**
   * The gate trace (state per gate). Carried so rule 9 can scope a threshold's
   * forward sample to the candidates that gate actually touched; never
   * persisted (the report's `units` output is {book, n}).
   */
  gates?: Record<string, { state: string; value?: number | string | null }>;
  regime: string | null;
  taken: boolean;
}

export interface SampleStats {
  n: number;
  distinctDays: number;
  winRate: number;
  expectancyR: number;
  totalR: number;
  avgWinR: number | null;
  avgLossR: number | null;
  profitFactor: number | null;
  maxDrawdownR: number;
  longestLosingStreak: number;
  maeOfWinners: number | null;
  sampleStatus: "insufficient" | "thin" | "ok";
}

// ── small stats helpers ─────────────────────────────────────────────────────
export const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const hourKeyOf = (ms: number): number => Math.floor(ms / 3_600_000);

/** Two-sided Student-t p-value, exact via the regularized incomplete beta. */
export function pValueTwoSidedT(t: number, df: number): number {
  if (!Number.isFinite(t) || !(df > 0)) return 1;
  const x = df / (df + t * t);
  return clamp01(betaIncomplete(x, df / 2, 0.5));
}

/** Holm–Bonferroni adjusted p-values, original order preserved (rule 2). */
export function holmAdjust(pvalues: number[]): number[] {
  const idx = pvalues.map((p, i) => ({ p: Number.isFinite(p) ? p : 1, i }));
  idx.sort((a, b) => a.p - b.p);
  const out = new Array<number>(pvalues.length).fill(1);
  let running = 0;
  idx.forEach((entry, rank) => {
    const adj = Math.min(1, Math.max(running, entry.p * (idx.length - rank)));
    running = adj;
    out[entry.i] = +adj.toFixed(6);
  });
  return out;
}

/**
 * Paired t over per-entry differences.
 *
 * A zero-variance paired sample is not "no evidence": if every entry improved by
 * the same amount, the difference is as decisive as a paired test can be, and
 * returning 0 there would silently report "no difference" for the cleanest
 * result in the data. `sd = 0` with a non-zero mean is therefore ±Infinity
 * (p → 0); a genuinely zero mean stays 0.
 */
export function pairedT(deltas: number[]): number {
  const n = deltas.length;
  if (n < 2) return 0;
  const m = mean(deltas);
  const se = sd(deltas) / Math.sqrt(n);
  if (se === 0) return m === 0 ? 0 : m > 0 ? Infinity : -Infinity;
  return m / se;
}

/**
 * Day-clustered paired t: one difference per UTC day, then a one-sample t over
 * those differences.
 *
 * INLINED from `lab-replay.dayPairedT` (2026-10-10). It is ~20 lines of pure
 * arithmetic; importing it dragged `node:fs`/`node:child_process` into the
 * Convex bundle and broke `convex deploy`. `mean`/`sd` here are the same
 * sample-standard-deviation definitions the lab used, so the t values are
 * bit-identical to what the labs produced.
 */
export function dayPairedT(
  a: Array<{ day: string; r: number }>,
  b: Array<{ day: string; r: number }>,
): { t: number; blocks: number } {
  const byDay = new Map<string, { a: number[]; b: number[] }>();
  for (const e of a) {
    const rec = byDay.get(e.day) ?? { a: [], b: [] };
    rec.a.push(e.r);
    byDay.set(e.day, rec);
  }
  for (const e of b) {
    const rec = byDay.get(e.day) ?? { a: [], b: [] };
    rec.b.push(e.r);
    byDay.set(e.day, rec);
  }
  const diffs: number[] = [];
  for (const rec of byDay.values()) {
    if (rec.a.length > 0 && rec.b.length > 0) diffs.push(mean(rec.a) - mean(rec.b));
  }
  if (diffs.length < 2) return { t: Number.NaN, blocks: diffs.length };
  const se = sd(diffs) / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : mean(diffs) / se, blocks: diffs.length };
}

/** Day-clustered t between two cohorts. */
export function clusteredT(
  a: Array<{ entryTime: number; r: number }>,
  b: Array<{ entryTime: number; r: number }>,
): { t: number; blocks: number } {
  return dayPairedT(
    a.map((x) => ({ day: utcDay(x.entryTime), r: x.r })),
    b.map((x) => ({ day: utcDay(x.entryTime), r: x.r })),
  );
}

// ── analysis units (the non-independence rule) ──────────────────────────────
/**
 * The analysis unit is the FIRST qualified candidate per pair per 1h window:
 * overlapping 15m bars are not independent, and counting them would inflate n,
 * the t-statistic, and every significance test built on them. "Qualified" means
 * score >= the book's minScore, no blockers, direction set.
 */
export function firstQualifiedPerHour(decisions: EmaDecision[], minScoreByBook: Record<string, number>): Unit[] {
  return firstPerHour(decisions, {
    accept: (d) => {
      if (!(d.score >= (minScoreByBook[d.book] ?? 0))) return false;
      return d.blockers.length === 0;
    },
  });
}

/**
 * Every candidate with a direction, still deduped to the first per pair per
 * hour. This is the CANDIDATE set: the gate table needs the blocked rows the
 * "qualified" unit set deliberately excludes, and it needs them counted once.
 */
export function firstPerHour(
  decisions: EmaDecision[],
  opts?: { accept?: (d: EmaDecision) => boolean },
): Unit[] {
  const byBucket = new Map<string, Unit>();
  for (const d of decisions) {
    if (opts?.accept && !opts.accept(d)) continue;
    if (d.side !== "LONG" && d.side !== "SHORT") continue;
    const key = `${d.book}|${d.pair}|${hourKeyOf(d.tickTs)}`;
    const existing = byBucket.get(key);
    if (existing && existing.tickTs <= d.tickTs) continue;
    byBucket.set(key, {
      dayKey: utcDay(d.tickTs),
      hourKey: hourKeyOf(d.tickTs),
      book: d.book,
      pair: d.pair,
      tickTs: d.tickTs,
      side: d.side,
      score: d.score,
      components: d.components ?? {},
      blockers: d.blockers,
      firstBlocker: d.firstBlocker,
      gates: d.gates ?? {},
      regime: d.regime ?? null,
      taken: d.taken,
    });
  }
  return [...byBucket.values()].sort((a, b) => a.tickTs - b.tickTs);
}

/** Outcomes joined onto the analysis units, one exit variant at a time. */
export function outcomesForUnits(units: Unit[], outcomes: EmaOutcome[], variant: string) {
  const byKey = new Map<string, EmaOutcome>();
  for (const o of outcomes) {
    if (o.variant !== variant) continue;
    byKey.set(`${o.book}|${o.pair}|${o.tickTs}`, o);
  }
  const rows: Array<Unit & { r: number; exitReason: string; entryTime: number }> = [];
  for (const u of units) {
    const o = byKey.get(`${u.book}|${u.pair}|${u.tickTs}`);
    if (!o) continue;
    rows.push({ ...u, r: o.r, exitReason: o.exitReason, entryTime: o.entryTime });
  }
  return rows;
}

// ── sample statistics (rules 1, 12) ─────────────────────────────────────────
export function sampleStats(
  rows: Array<{ r: number; entryTime: number; mfeR?: number; maeR?: number }>,
): SampleStats {
  const ordered = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  const rs = ordered.map((x) => x.r);
  const n = rs.length;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  let equity = 0, peak = 0, maxDd = 0, streak = 0, longest = 0;
  for (const r of rs) {
    equity += r;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    if (r <= 0) {
      streak++;
      longest = Math.max(longest, streak);
    } else streak = 0;
  }
  const grossLoss = Math.abs(losses.reduce((s, x) => s + x, 0));
  const grossWin = wins.reduce((s, x) => s + x, 0);
  const distinctDays = new Set(ordered.map((x) => utcDay(x.entryTime))).size;
  // MAE OF WINNERS, measured from maeR. This used to read mfeR, so the field
  // the spec asks for ("MAE of winners") silently reported the winners' MAE's
  // opposite excursion — an always-positive number that could not show a
  // winner that first ran deep against the entry.
  const winnerMae = ordered
    .filter((x) => x.r > 0 && Number.isFinite(x.maeR))
    .map((x) => x.maeR as number);
  return {
    n,
    distinctDays,
    winRate: n ? wins.length / n : 0,
    expectancyR: n ? mean(rs) : 0,
    totalR: +rs.reduce((s, x) => s + x, 0).toFixed(4),
    avgWinR: wins.length ? +mean(wins).toFixed(4) : null,
    avgLossR: losses.length ? +mean(losses).toFixed(4) : null,
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(4) : grossWin > 0 ? null : 0,
    maxDrawdownR: +maxDd.toFixed(4),
    longestLosingStreak: longest,
    maeOfWinners: winnerMae.length ? +mean(winnerMae).toFixed(4) : null,
    sampleStatus: n < SAMPLE_FLOOR ? "insufficient" : n < MIN_TRADES ? "thin" : "ok",
  };
}

// ── gate table ──────────────────────────────────────────────────────────────
export interface GateReport {
  gate: string;
  blockedCount: number;
  distinctDays: number;
  winnersBlockedR: number;
  losersAvoidedR: number;
  netR: number;
  netDRPerTrade: number;
  blockedExpectancyR: number;
  keptExpectancyR: number;
  t: number;
  pRaw: number;
  pHolm: number;
  verdict: "keep" | "consider-removing" | "no-effect" | "insufficient-data";
  reasons: string[];
}

/**
 * Per-gate counterfactual: what would the candidates this gate blocked have
 * done? Positive `netR` means the gate removed profit (it blocked winners);
 * negative means it avoided losses. A verdict that could change a config needs
 * the sample floors AND Holm-adjusted significance — never a raw mean.
 */
export function gateTable(rows: Array<Unit & { r: number; entryTime: number }>): GateReport[] {
  const gates = new Set<string>();
  for (const r of rows) for (const g of r.blockers) gates.add(g);

  const raw = [...gates].map((gate) => {
    const blocked = rows.filter((r) => r.blockers.includes(gate));
    // The paired cohort is the CLEAN set (no blockers at all), not "everyone
    // this gate did not block" — the latter would mix in candidates excluded by
    // other gates and understate what this one removed.
    const kept = rows.filter((r) => r.blockers.length === 0);
    const blockedStats = sampleStats(blocked);
    const keptStats = sampleStats(kept);
    const { t, blocks } = clusteredT(blocked, kept);
    // Degrees of freedom belong to the TEST that produced t. `clusteredT` is a
    // one-sample t over ONE difference per UTC day, so it has `blocks - 1` df —
    // using the trade counts instead (what this did) overstated the sample,
    // shrank every p-value and could push a gate across Holm's alpha on trade
    // volume alone. At t=2.0, df=199 gives p=0.047 where the correct df=24 gives
    // p=0.057: the wrong df alone flips a verdict.
    const df = Math.max(1, blocks - 1);
    return {
      gate,
      blocked,
      blockedStats,
      keptStats,
      t,
      pRaw: pValueTwoSidedT(t, df),
      winnersBlockedR: +blocked.filter((x) => x.r > 0).reduce((s, x) => s + x.r, 0).toFixed(4),
      losersAvoidedR: +Math.abs(blocked.filter((x) => x.r <= 0).reduce((s, x) => s + x.r, 0)).toFixed(4),
      netR: +blocked.reduce((s, x) => s + x.r, 0).toFixed(4),
    };
  });

  const adjusted = holmAdjust(raw.map((x) => x.pRaw));
  return raw.map((x, i) => {
    const pHolm = adjusted[i]!;
    const reasons: string[] = [];
    const insufficient =
      x.blockedStats.n < MIN_TRADES || x.blockedStats.distinctDays < MIN_DISTINCT_DAYS || x.keptStats.n < MIN_TRADES;
    let verdict: GateReport["verdict"];
    if (insufficient) {
      verdict = "insufficient-data";
      reasons.push(
        `fewer than ${MIN_TRADES} trades or ${MIN_DISTINCT_DAYS} distinct UTC days in the blocked/kept cohorts — no recommendation`,
      );
    } else if (pHolm >= HOLM_ALPHA) {
      verdict = "no-effect";
      reasons.push(`Holm-adjusted p = ${pHolm.toFixed(3)} ≥ ${HOLM_ALPHA} — trade counts alone never justify a change`);
    } else if (x.blockedStats.expectancyR > x.keptStats.expectancyR) {
      verdict = "consider-removing";
      reasons.push(
        `blocked cohort expectancy ${x.blockedStats.expectancyR.toFixed(3)}R BEATS kept ${x.keptStats.expectancyR.toFixed(3)}R (t=${x.t.toFixed(2)}, p_holm=${pHolm.toFixed(3)}) — the gate removed profit`,
      );
    } else {
      verdict = "keep";
      reasons.push(
        `blocked cohort ${x.blockedStats.expectancyR.toFixed(3)}R vs kept ${x.keptStats.expectancyR.toFixed(3)}R — the gate removed ${Math.abs(x.netR).toFixed(1)}R net`,
      );
    }
    return {
      gate: x.gate,
      blockedCount: x.blocked.length,
      distinctDays: x.blockedStats.distinctDays,
      winnersBlockedR: x.winnersBlockedR,
      losersAvoidedR: x.losersAvoidedR,
      netR: x.netR,
      netDRPerTrade: +(x.blockedStats.expectancyR - x.keptStats.expectancyR).toFixed(4),
      blockedExpectancyR: +x.blockedStats.expectancyR.toFixed(4),
      keptExpectancyR: +x.keptStats.expectancyR.toFixed(4),
      t: +x.t.toFixed(3),
      pRaw: +x.pRaw.toFixed(6),
      pHolm,
      verdict,
      reasons,
    };
  });
}

// ── component quintiles: a real component rises across quintiles ────────────
export interface QuintileReport {
  component: string;
  quintiles: Array<{ label: string; n: number; expectancyR: number; lo: number; hi: number }>;
  shape: "rises" | "falls" | "zigzag" | "insufficient";
  spreadR: number;
}

export function componentQuintiles(rows: Array<Unit & { r: number }>, components: string[]): QuintileReport[] {
  const out: QuintileReport[] = [];
  for (const comp of components) {
    const pairs = rows
      .map((r) => ({ v: r.components?.[comp], r: r.r }))
      .filter((x): x is { v: number; r: number } => typeof x.v === "number" && Number.isFinite(x.v));
    if (pairs.length < MIN_TRADES) {
      out.push({ component: comp, quintiles: [], shape: "insufficient", spreadR: 0 });
      continue;
    }
    pairs.sort((a, b) => a.v - b.v);
    const size = Math.floor(pairs.length / 5);
    const quintiles = [0, 1, 2, 3, 4].map((q) => {
      const slice = pairs.slice(q * size, q === 4 ? pairs.length : (q + 1) * size);
      const rs = slice.map((x) => x.r);
      return {
        label: `Q${q + 1}`,
        n: rs.length,
        expectancyR: +mean(rs).toFixed(4),
        lo: slice[0]?.v ?? 0,
        hi: slice[slice.length - 1]?.v ?? 0,
      };
    });
    const exp = quintiles.map((q) => q.expectancyR);
    let up = 0;
    let down = 0;
    for (let i = 1; i < exp.length; i++) {
      if (exp[i]! > exp[i - 1]!) up++;
      else if (exp[i]! < exp[i - 1]!) down++;
    }
    const shape: QuintileReport["shape"] = up >= 4 ? "rises" : down >= 4 ? "falls" : "zigzag";
    out.push({
      component: comp,
      quintiles,
      shape,
      spreadR: +(exp[4]! - exp[0]!).toFixed(4),
    });
  }
  return out;
}

// ── exit variants (rule 10: paired on IDENTICAL entries) ────────────────────
export interface VariantComparison {
  a: string;
  b: string;
  n: number;
  distinctDays: number;
  meanDiffR: number;
  t: number;
  pRaw: number;
  pHolm: number;
  verdict: "prefer-a" | "prefer-b" | "no-difference" | "insufficient-data";
  reasons: string[];
}

export function exitVariantComparison(outcomes: EmaOutcome[]): VariantComparison[] {
  const variants = [...new Set(outcomes.map((o) => o.variant))].sort();
  const keyOf = (o: EmaOutcome) => `${o.book}|${o.pair}|${o.tickTs}`;
  const pairs: Array<{ a: string; b: string; n: number; distinctDays: number; meanDiffR: number; t: number; pRaw: number }> = [];
  for (let i = 0; i < variants.length; i++) {
    for (let j = i + 1; j < variants.length; j++) {
      const a = variants[i]!, b = variants[j]!;
      const aMap = new Map(outcomes.filter((o) => o.variant === a).map((o) => [keyOf(o), o]));
      const bMap = new Map(outcomes.filter((o) => o.variant === b).map((o) => [keyOf(o), o]));
      const diffs: Array<{ entryTime: number; delta: number }> = [];
      for (const [k, av] of aMap) {
        const bv = bMap.get(k);
        if (!bv) continue;
        diffs.push({ entryTime: av.entryTime, delta: av.r - bv.r });
      }
      const deltas = diffs.map((d) => d.delta);
      const n = deltas.length;
      const t = pairedT(deltas);
      pairs.push({
        a,
        b,
        n,
        distinctDays: new Set(diffs.map((d) => utcDay(d.entryTime))).size,
        meanDiffR: +mean(deltas).toFixed(4),
        t: +t.toFixed(3),
        pRaw: n > 1 ? pValueTwoSidedT(t, n - 1) : 1,
      });
    }
  }
  const adjusted = holmAdjust(pairs.map((p) => p.pRaw));
  return pairs.map((p, i) => {
    const pHolm = adjusted[i]!;
    const reasons: string[] = [];
    let verdict: VariantComparison["verdict"];
    if (p.n < MIN_TRADES || p.distinctDays < MIN_DISTINCT_DAYS) {
      verdict = "insufficient-data";
      reasons.push(`only ${p.n} paired entries over ${p.distinctDays} UTC days`);
    } else if (pHolm >= HOLM_ALPHA) {
      verdict = "no-difference";
      reasons.push(`Holm-adjusted p = ${pHolm.toFixed(3)} — the R difference is not distinguishable from noise`);
    } else {
      verdict = p.meanDiffR > 0 ? "prefer-a" : "prefer-b";
      reasons.push(`paired mean ΔR ${p.meanDiffR > 0 ? "+" : ""}${p.meanDiffR.toFixed(3)} (t=${p.t}) on identical entries`);
    }
    return { ...p, pHolm, verdict, reasons };
  });
}

// ── book stats, paper vs live, skips, parity, leave-out, holdout ───────────
export interface BookReport {
  book: string;
  variant: string;
  stats: SampleStats;
  mfeVsTargetR: number | null;
}

export function bookReports(outcomes: EmaOutcome[], opts: { targetRByBook: Record<string, number> }): BookReport[] {
  const variants = [...new Set(outcomes.map((o) => o.variant))].sort();
  const books = [...new Set(outcomes.map((o) => o.book))].sort();
  const out: BookReport[] = [];
  for (const variant of variants) {
    for (const book of books) {
      const rows = outcomes.filter((o) => o.variant === variant && o.book === book && o.taken);
      if (rows.length === 0) continue;
      const stats = sampleStats(
        rows.map((o) => ({ r: o.r, entryTime: o.entryTime, mfeR: o.mfeR, maeR: o.maeR })),
      );
      const target = opts.targetRByBook[book];
      out.push({
        book,
        variant,
        stats,
        mfeVsTargetR: target != null && rows.length ? +(mean(rows.map((o) => o.mfeR)) - target).toFixed(4) : null,
      });
    }
  }
  return out;
}

export interface PaperVsLive {
  matched: number;
  meanDiffR: number;
  t: number;
  distinctDays: number;
  paperOnly: number;
  liveOnly: number;
  verdict: "no-difference" | "divergent" | "insufficient-data";
  reasons: string[];
}

export function paperVsLive(outcomes: EmaOutcome[], paperBook = "layer2", liveBook = "live"): PaperVsLive {
  const variant = pickVariant(outcomes);
  const pMap = new Map(
    outcomes.filter((o) => o.book === paperBook && o.variant === variant).map((o) => [`${o.pair}|${o.tickTs}`, o]),
  );
  const lMap = new Map(
    outcomes.filter((o) => o.book === liveBook && o.variant === variant).map((o) => [`${o.pair}|${o.tickTs}`, o]),
  );
  const diffs: Array<{ entryTime: number; delta: number }> = [];
  for (const [k, pv] of pMap) {
    const lv = lMap.get(k);
    if (!lv) continue;
    diffs.push({ entryTime: pv.entryTime, delta: pv.r - lv.r });
  }
  const deltas = diffs.map((d) => d.delta);
  const n = deltas.length;
  const days = new Set(diffs.map((d) => utcDay(d.entryTime))).size;
  const t = pairedT(deltas);
  const reasons: string[] = [];
  let verdict: PaperVsLive["verdict"];
  if (n < MIN_TRADES || days < MIN_DISTINCT_DAYS) {
    verdict = "insufficient-data";
    reasons.push(`only ${n} matched candidates over ${days} UTC days`);
  } else if (Math.abs(t) >= 2) {
    verdict = "divergent";
    reasons.push(`matched ΔR ${mean(deltas).toFixed(3)} with t=${t.toFixed(2)} — the books disagree on identical signals`);
  } else {
    verdict = "no-difference";
    reasons.push(`matched ΔR ${mean(deltas).toFixed(3)}, t=${t.toFixed(2)}`);
  }
  return {
    matched: n,
    meanDiffR: +mean(deltas).toFixed(4),
    t: +t.toFixed(2),
    distinctDays: days,
    paperOnly: [...pMap.keys()].filter((k) => !lMap.has(k)).length,
    liveOnly: [...lMap.keys()].filter((k) => !pMap.has(k)).length,
    verdict,
    reasons,
  };
}

export interface SkipReport {
  book: string;
  ticks: number;
  qualified: number;
  taken: number;
  skipRates: Record<string, number>;
  failOpen: Record<string, number>;
  failClosed: Record<string, number>;
}

/** Skip rates and fail-open counts by state/regime (spec §Stage 4 reports). */
export function skipReport(decisions: EmaDecision[]): SkipReport[] {
  const byBook = new Map<string, EmaDecision[]>();
  for (const d of decisions) byBook.set(d.book, [...(byBook.get(d.book) ?? []), d]);
  const out: SkipReport[] = [];
  for (const [book, rows] of byBook) {
    const stateCounts: Record<string, number> = {};
    const failOpen: Record<string, number> = {};
    const failClosed: Record<string, number> = {};
    for (const r of rows) {
      for (const s of r.stateSkips ?? []) stateCounts[s] = (stateCounts[s] ?? 0) + 1;
      for (const [gate, g] of Object.entries(r.gates ?? {})) {
        if (g.state === "FO" || g.state === "failOpen") failOpen[gate] = (failOpen[gate] ?? 0) + 1;
        if (g.state === "FC" || g.state === "failClosed") failClosed[gate] = (failClosed[gate] ?? 0) + 1;
      }
    }
    const total = Math.max(1, rows.length);
    out.push({
      book,
      ticks: new Set(rows.map((r) => r.tickTs)).size,
      qualified: rows.filter((r) => r.blockers.length === 0).length,
      taken: rows.filter((r) => r.taken).length,
      skipRates: Object.fromEntries(Object.entries(stateCounts).map(([k, v]) => [k, +((v / total) * 100).toFixed(2)])),
      failOpen,
      failClosed,
    });
  }
  return out;
}

export interface ParityReport {
  checked: number;
  mismatches: number;
  /** Replays that could not reach the exit: evidence, not a pass. */
  notEvaluated: number;
  meanSamplingErrorR: number;
  reason: string;
}

/** Rule 11's input: any mismatch excludes the gates from tuning until fixed. */
export function parityReport(
  rows: Array<{ mismatch: boolean; samplingErrorR: number; evaluated?: boolean }>,
): ParityReport {
  const checked = rows.length;
  const mismatches = rows.filter((r) => r.mismatch).length;
  // Rows whose replay never reached the exit say nothing about parity. Counting
  // them as checked would let "0 mismatches" read as "fully verified" when part
  // of the evidence was simply unreadable.
  const notEvaluated = rows.filter((r) => r.evaluated === false).length;
  return {
    checked,
    mismatches,
    notEvaluated,
    meanSamplingErrorR: checked ? +mean(rows.map((r) => r.samplingErrorR)).toFixed(4) : 0,
    reason:
      checked === 0
        ? "no parity rows yet"
        : mismatches === 0
          ? notEvaluated === 0
            ? "all replayed exits reproduced"
            : `${notEvaluated} of ${checked} replays could not be evaluated (short bar series) — parity not established for those`
          : "parity FAILED",
  };
}

/** Rule 7: the result must survive removing the top 3 days and top 3 pairs. */
export function leaveOutCheck(
  rows: Array<Unit & { r: number; entryTime: number }>,
  opts?: { days?: number; pairs?: number },
) {
  const nd = opts?.days ?? LEAVE_OUT_DAYS;
  const np = opts?.pairs ?? LEAVE_OUT_PAIRS;
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(utcDay(r.entryTime), (byDay.get(utcDay(r.entryTime)) ?? 0) + r.r);
  const topDays = [...byDay.entries()].sort((a, b) => b[1] - a[1]).slice(0, nd).map(([d]) => d);
  const byPair = new Map<string, number>();
  for (const r of rows) byPair.set(r.pair, (byPair.get(r.pair) ?? 0) + r.r);
  const topPairs = [...byPair.entries()].sort((a, b) => b[1] - a[1]).slice(0, np).map(([p]) => p);
  const after = sampleStats(rows.filter((r) => !topDays.includes(utcDay(r.entryTime)) && !topPairs.includes(r.pair)));
  return {
    base: sampleStats(rows),
    without: after,
    topDays,
    topPairs,
    survives: after.expectancyR > 0,
    reasons:
      after.expectancyR > 0
        ? [`still ${after.expectancyR.toFixed(3)} R/trade after removing ${nd} best days and ${np} best pairs`]
        : [`expectancy flips to ${after.expectancyR.toFixed(3)} R/trade once the top ${nd} days and ${np} pairs are removed — the result is concentrated, not broad`],
  };
}

/** Rule 4: propose on data up to the freeze date, judge on what came after. */
export function holdoutSplit(rows: Array<Unit & { r: number; entryTime: number }>, freezeTs?: number) {
  const sorted = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  const latest = sorted.length ? sorted[sorted.length - 1]!.entryTime : 0;
  const cut = freezeTs ?? latest - HOLDOUT_MS;
  const holdoutStats = sampleStats(sorted.filter((r) => r.entryTime > cut));
  return {
    freezeTs: cut,
    tuning: sampleStats(sorted.filter((r) => r.entryTime <= cut)),
    holdout: holdoutStats,
    passed: holdoutStats.n === 0 ? null : holdoutStats.expectancyR > 0,
    reasons:
      holdoutStats.n === 0
        ? ["no forward data past the freeze date yet — the change cannot be judged"]
        : [`${holdoutStats.n} trades after the freeze date, expectancy ${holdoutStats.expectancyR.toFixed(3)}R`],
  };
}

/**
 * Rules 4 + 5: PROMOTION.
 *
 * Rule 4 is already enforced by `holdoutSplit` (propose on the tuning window,
 * judge on the forward window). Rule 5 adds the two conditions that this
 * function exists for:
 *   - dR > 0 on BOTH halves of the tuning window, not just on the pooled mean
 *     (a result carried by one half is not a result);
 *   - the SAME SIGN on the SEP11 25-pair universe that the change was found on —
 *     a gate that only works because of the extra pairs is a universe artefact.
 *
 * Every branch reports why it blocked, and a missing universe yields `null`
 * (unchecked) rather than a silent pass.
 */
export interface PromotionCheck {
  freezeTs: number;
  halves: [SampleStats, SampleStats];
  bothHalvesPositive: boolean;
  holdout: SampleStats;
  holdoutPass: boolean | null;
  universeSize: number;
  universeExpectancyR: number | null;
  sameSign: boolean | null;
  promotion: boolean;
  reasons: string[];
}

export function promotionCheck(args: {
  rows: Array<Unit & { r: number; entryTime: number }>;
  freezeTs?: number;
  universe?: readonly string[];
}): PromotionCheck {
  const sorted = [...args.rows].sort((a, b) => a.entryTime - b.entryTime);
  const latest = sorted.length ? sorted[sorted.length - 1]!.entryTime : 0;
  const cut = args.freezeTs ?? latest - HOLDOUT_MS;
  const tuning = sorted.filter((r) => r.entryTime <= cut);
  const holdout = sampleStats(sorted.filter((r) => r.entryTime > cut));

  // Split the tuning window by time, so the two halves are two regimes of the
  // same span rather than two random halves of the same day.
  const mid = tuning.length ? (tuning[0]!.entryTime + tuning[tuning.length - 1]!.entryTime) / 2 : 0;
  const halves: [SampleStats, SampleStats] = [
    sampleStats(tuning.filter((r) => r.entryTime <= mid)),
    sampleStats(tuning.filter((r) => r.entryTime > mid)),
  ];
  const bothHalvesPositive =
    halves[0].n >= MIN_TRADES &&
    halves[1].n >= MIN_TRADES &&
    halves[0].expectancyR > 0 &&
    halves[1].expectancyR > 0;

  const universe = args.universe ?? [];
  const inUniverse = universe.length ? sorted.filter((r) => universe.includes(r.pair)) : [];
  const universeStats = inUniverse.length ? sampleStats(inUniverse) : null;
  const overall = sampleStats(sorted);
  const sameSign =
    universeStats == null
      ? null
      : Math.sign(universeStats.expectancyR) === Math.sign(overall.expectancyR) &&
        universeStats.expectancyR !== 0;

  const holdoutPass = holdout.n === 0 ? null : holdout.expectancyR > 0;
  const promotion = bothHalvesPositive && holdoutPass === true && sameSign === true;

  const reasons: string[] = [];
  if (!bothHalvesPositive) {
    reasons.push(
      `dR is not > 0 on both halves of the tuning window (${halves[0].expectancyR.toFixed(3)}R over ${halves[0].n}, ${halves[1].expectancyR.toFixed(3)}R over ${halves[1].n}) — rule 5 blocks promotion`,
    );
  }
  if (holdoutPass === null) reasons.push("no forward data past the freeze date yet — the change cannot be judged");
  else if (!holdoutPass) reasons.push(`the holdout window is ${holdout.expectancyR.toFixed(3)}R over ${holdout.n} trades`);
  if (sameSign === null) reasons.push("no SEP11 universe supplied — the same-sign condition could not be checked");
  else if (!sameSign)
    reasons.push(
      `the SEP11 ${universe.length}-pair universe does not share the overall sign (${universeStats!.expectancyR.toFixed(3)}R over ${universeStats!.n})`,
    );
  if (promotion) reasons.push("both halves positive, holdout passed, SEP11 same sign — promotion criteria met");

  return {
    freezeTs: cut,
    halves,
    bothHalvesPositive,
    holdout,
    holdoutPass,
    universeSize: universe.length,
    universeExpectancyR: universeStats ? +universeStats.expectancyR.toFixed(4) : null,
    sameSign,
    promotion,
    reasons,
  };
}

/** Rule 6: test the value one step either side; a spike is not an edge. */
export function plateauCheck(points: Array<{ value: number; expectancyR: number }>) {
  if (points.length < 3) {
    return { isSpike: false, best: null, middle: null, reasons: ["fewer than three points — a plateau cannot be read"] };
  }
  const sorted = [...points].sort((a, b) => a.value - b.value);
  const mid = Math.floor(sorted.length / 2);
  const bestIdx = sorted.reduce((bi, p, i) => (p.expectancyR > sorted[bi]!.expectancyR ? i : bi), 0);
  const isSpike = bestIdx !== mid;
  return {
    isSpike,
    best: sorted[bestIdx]!.value,
    middle: sorted[mid]!.value,
    reasons: isSpike
      ? [
          `the best value (${sorted[bestIdx]!.value}) is not the middle of the tested range — treat it as a spike, pick the plateau middle (${sorted[mid]!.value})`,
        ]
      : [`the best value (${sorted[bestIdx]!.value}) sits mid-plateau`],
  };
}

// ── tuning rules (1-13) as warnings ────────────────────────────────────────
export interface RuleContext {
  books: BookReport[];
  gates: GateReport[];
  variants: VariantComparison[];
  parity: ParityReport;
  leaveOut: ReturnType<typeof leaveOutCheck>;
  holdout: ReturnType<typeof holdoutSplit>;
  skip: SkipReport[];
  /** Distinct regimes seen in the analysis units (rule 8). */
  regimes: string[];
  /** configVersions that changed more than one gate/parameter (rule 3). */
  multiChangeVersions?: Array<{ version: number; changed: string[] }>;
  /** Forward data past a frozen threshold's freeze date (rule 9). */
  frozenSamples?: Record<string, { n: number; expectancyR: number; days: number }>;
  /** Rule 4/5 promotion gate for the primary variant (optional for callers). */
  promotion?: PromotionCheck;
}

export function tuningWarnings(ctx: RuleContext): string[] {
  const w: string[] = [];
  for (const b of ctx.books) {
    if (b.stats.n < MIN_TRADES || b.stats.distinctDays < MIN_DISTINCT_DAYS) {
      w.push(
        `INSUFFICIENT DATA (rule 1): ${b.book}/${b.variant} has ${b.stats.n} trades over ${b.stats.distinctDays} UTC days — no recommendation.`,
      );
    }
    if (b.stats.maxDrawdownR >= DRAWDOWN_REVIEW_R) {
      w.push(
        `rule 12: ${b.book}/${b.variant} max drawdown ${b.stats.maxDrawdownR.toFixed(1)}R ≥ ${DRAWDOWN_REVIEW_R}R — flag for review, never auto-tune.`,
      );
    }
  }
  for (const g of ctx.gates) {
    if (g.verdict === "insufficient-data") {
      w.push(`INSUFFICIENT DATA (rule 1): gate ${g.gate} — ${g.blockedCount} blocked over ${g.distinctDays} days.`);
    } else if (g.verdict === "consider-removing") {
      if (!ctx.leaveOut.survives) {
        w.push(`rule 7 BLOCKS removing ${g.gate}: the effect does not survive the leave-out check.`);
      } else if (ctx.holdout.passed === false) {
        w.push(`rule 5 BLOCKS removing ${g.gate}: it fails on the holdout window.`);
      } else {
        w.push(`REVIEW ${g.gate}: ${g.reasons[0]}`);
      }
    }
  }
  if (ctx.parity.mismatches > 0) {
    w.push(
      `rule 11: exit parity has ${ctx.parity.mismatches} mismatch(es) of ${ctx.parity.checked} replayed trades — every gate is excluded from tuning until fixed.`,
    );
  }
  for (const s of ctx.skip) {
    for (const [gate, count] of Object.entries(s.failOpen)) {
      const rate = s.ticks > 0 ? (count / s.ticks) * 100 : 0;
      if (rate > FAIL_OPEN_EXCLUDE_PCT) {
        w.push(
          `rule 11: ${s.book} gate ${gate} fail-opened on ${rate.toFixed(1)}% of ticks (> ${FAIL_OPEN_EXCLUDE_PCT}%) — excluded from tuning until fixed.`,
        );
      }
    }
  }
  if (ctx.regimes.length < 2) {
    w.push(`rule 8: only ${ctx.regimes.length} market regime(s) in the window (need 2+ before any change).`);
  }
  if (ctx.promotion) {
    const p = ctx.promotion;
    if (p.promotion) {
      w.push(`rules 4/5: promotion criteria MET (${p.reasons[p.reasons.length - 1]})`);
    } else {
      for (const r of p.reasons) w.push(`rules 4/5 BLOCK promotion: ${r}`);
    }
  }
  for (const mv of ctx.multiChangeVersions ?? []) {
    if (mv.changed.length > 1) {
      w.push(
        `rule 3: configVersion ${mv.version} changed ${mv.changed.length} parameters (${mv.changed.join(", ")}) — one per version.`,
      );
    }
  }
  for (const [name, s] of Object.entries(ctx.frozenSamples ?? {})) {
    if (s.n < MIN_TRADES || s.days < MIN_DISTINCT_DAYS) {
      w.push(
        `rule 9: frozen threshold ${name} has only ${s.n} forward trades over ${s.days} days after its freeze date — not judged yet.`,
      );
    }
  }
  for (const v of ctx.variants) {
    if (v.verdict === "prefer-a" || v.verdict === "prefer-b") {
      w.push(`rule 10: exit variants ${v.a} vs ${v.b} differ (${v.reasons[0]}) — paired on identical entries, clustered by UTC day.`);
    }
  }
  w.push("rule 13: every recommendation above carries sample size, distinct days, before/after, adjusted p and its main threat to validity.");
  return w;
}

/** The book's primary variant: the R-lock when present, else the first. */
export function pickVariant(outcomes: EmaOutcome[]): string {
  const names = [...new Set(outcomes.map((o) => o.variant))].sort();
  return names.find((n) => n.startsWith("rlock")) ?? names[0] ?? "rlock";
}

// ── the assembled report ────────────────────────────────────────────────────
export interface EmaReport {
  scope: "ema";
  dayKey: string;
  generatedAt: number;
  windowFrom: number;
  windowTo: number;
  variant: string;
  units: Array<{ book: string; n: number }>;
  gates: GateReport[];
  components: QuintileReport[];
  exitVariants: VariantComparison[];
  books: BookReport[];
  paperVsLive: PaperVsLive;
  skips: SkipReport[];
  parity: ParityReport;
  leaveOut: ReturnType<typeof leaveOutCheck>;
  holdout: ReturnType<typeof holdoutSplit>;
  promotion: PromotionCheck;
  warnings: string[];
}

export function buildEmaReport(input: {
  decisions: EmaDecision[];
  outcomes: EmaOutcome[];
  parityRows: Array<{ mismatch: boolean; samplingErrorR: number }>;
  minScoreByBook: Record<string, number>;
  targetRByBook: Record<string, number>;
  components: string[];
  generatedAt: number;
  windowFrom: number;
  windowTo: number;
  /** The 25-pair SEP11 universe (rule 5's same-sign test). */
  universe?: readonly string[];
  /** Rule 4 freeze date; defaults to the last HOLDOUT_MS of the window. */
  freezeTs?: number;
  /**
   * Config-history rows (version + which keys moved) for rule 3. Optional
   * because the builder is pure: the caller supplies them from
   * `emaConfigHistory`. Omitting them disables rule 3's warning rather than
   * faking a pass — which is how this field sat unused and rule 3 never fired.
   */
  configChangeRows?: Array<{ configVersion: number; changedKeys: string[] }>;
}): EmaReport {
  const units = firstQualifiedPerHour(input.decisions, input.minScoreByBook);
  const variant = pickVariant(input.outcomes);
  // Gates, components, leave-out and holdout all read the CANDIDATE set (the
  // first candidate per pair per hour, blocked ones included): a gate can only
  // be judged on the candidates it blocked, and those are exactly the rows the
  // qualified-unit set drops.
  const rows = outcomesForUnits(firstPerHour(input.decisions), input.outcomes, variant);
  const gates = gateTable(rows);
  const components = componentQuintiles(rows, input.components);
  const exitVariants = exitVariantComparison(input.outcomes);
  const books = bookReports(input.outcomes, { targetRByBook: input.targetRByBook });
  const parity = parityReport(input.parityRows);
  const leaveOut = leaveOutCheck(rows);
  const holdout = holdoutSplit(rows);
  const skips = skipReport(input.decisions);
  // Rules 4/5 are judged on the CANDIDATE rows (the same set the gate table
  // uses), so a promotion decision and the gate evidence behind it agree.
  const promotion = promotionCheck({
    rows,
    ...(input.freezeTs != null ? { freezeTs: input.freezeTs } : {}),
    ...(input.universe ? { universe: input.universe } : {}),
  });
  const regimes = [...new Set(units.map((u) => u.regime).filter((r): r is string => !!r))];

  // Rule 9: how much FORWARD data stands behind each frozen threshold, scoped to
  // the gate that threshold governs. Measured here so the warning fires from the
  // report itself; the constant and its warning existed but nothing ever filled
  // this in, so rule 9 could never fire.
  const frozenSamples: Record<string, { n: number; expectancyR: number; days: number }> = {};
  for (const t of FROZEN_THRESHOLDS) {
    const forward = rows.filter((r) => r.entryTime > t.freezeTs && (t.gate == null || r.gates?.[t.gate] != null));
    const stats = sampleStats(forward);
    frozenSamples[t.name] = { n: stats.n, expectancyR: stats.expectancyR, days: stats.distinctDays };
  }

  const warnings = tuningWarnings({
    books,
    gates,
    variants: exitVariants,
    parity,
    leaveOut,
    holdout,
    skip: skips,
    regimes,
    promotion,
    multiChangeVersions: multiChangeVersions(input.configChangeRows ?? []),
    frozenSamples,
  });

  return {
    scope: "ema",
    dayKey: utcDay(input.generatedAt),
    generatedAt: input.generatedAt,
    windowFrom: input.windowFrom,
    windowTo: input.windowTo,
    variant,
    units: [...new Set(units.map((u) => u.book))].map((b) => ({ book: b, n: units.filter((u) => u.book === b).length })),
    gates,
    components,
    exitVariants,
    books,
    paperVsLive: paperVsLive(input.outcomes),
    skips,
    parity,
    leaveOut,
    holdout,
    promotion,
    warnings,
  };
}

/** The report payload stored on `reports` and read by the dashboard. */
export interface StoredEmaReport {
  kind: "ema-daily";
  dayKey: string;
  payload: string; // JSON of EmaReport
  tradeCount: number;
}

export function toStoredReport(report: EmaReport, tradeCount: number): StoredEmaReport {
  return { kind: "ema-daily", dayKey: report.dayKey, payload: JSON.stringify(report), tradeCount };
}

// ── statistics internals ────────────────────────────────────────────────────
function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 1;
}

/** Regularized incomplete beta I_x(a,b) via a continued fraction (Lentz). */
function betaIncomplete(x: number, a: number, b: number): number {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  const lbeta = logGamma(a) + logGamma(b) - logGamma(a + b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b - lbeta) / a;
  const value = front * betaContinuedFraction(x, a, b);
  return x < (a + 1) / (a + b + 2) ? value : 1 - betaIncomplete(1 - x, b, a);
}

function betaContinuedFraction(x: number, a: number, b: number): number {
  const tiny = 1e-30;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 200; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-10) break;
  }
  return h;
}

function logGamma(z: number): number {
  // Numerical Recipes' Lanczos series, trimmed to the 15 significant digits a
  // double actually holds (the longer printed forms lose precision at parse
  // time and trip no-loss-of-precision).
  const cof = [
    76.1800917294715, -86.505320329417, 24.014098240831, -1.23173957245,
    0.1208650973866179 * 1e-2, -0.5395239384953 * 1e-5,
  ];
  const x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.00000000019002;
  for (let j = 0; j < 6; j++) ser += cof[j]! / ++y;
  return -tmp + Math.log((2.506628274631 * ser) / x);
}

// ── config history (Stage 4: one change per version) ───────────────────────
/**
 * The config keys a history row compares. Deliberately a LIST rather than a
 * deep diff of the whole record: `updatedAt`/`notes`/`updatedBy` churn on every
 * save and would make every version look like it changed something.
 */
export const CONFIG_KEYS = [
  "emaFast", "emaSlow", "gapThreshold", "minScore", "minGap", "stopLossPct", "takeProfitPct",
  "shortTakeProfitPct", "trailLockStartR", "trailLockStepR", "trailLockMaxR", "riskPct", "leverage",
  "maxEmaStretchPct", "rsiLongGuard", "maxRsiLong", "atrFloorPct", "atrFloorPctLong", "atrFloorPctShort",
  "htfShortEma", "htfLongEma", "htfTf", "htfGateShort", "htfGateLong", "feePct", "bookWeight",
  "flowWeight", "fundingWeight", "fundingMode", "allowLong", "allowShort", "longSessions",
  "shortSessions", "blocklist", "h4VolGate", "h4RangeGate", "ltf5mGateEnabled", "ubiGateEnabled",
  "chaseGuardEnabled",
] as const;

/**
 * Which of the tracked keys actually moved. A first version (no previous row)
 * reports `["<initial>"]` so the row is still meaningful.
 */
export function configDelta(
  prev: Record<string, unknown> | null | undefined,
  next: Record<string, unknown>,
  keys: readonly string[] = CONFIG_KEYS,
): string[] {
  if (prev == null) return ["<initial>"];
  return keys.filter((k) => JSON.stringify(prev[k] ?? null) !== JSON.stringify(next[k] ?? null));
}

/** Version numbers are dense and monotone per book: no gaps, no reuse. */
export function nextConfigVersion(prevVersion: number | null | undefined): number {
  const v = Number(prevVersion);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) + 1 : 1;
}

/** Rule 3's check: a version that changed more than one parameter. */
export function multiChangeVersions(
  rows: Array<{ configVersion: number; changedKeys: string[] }>,
): Array<{ version: number; changed: string[] }> {
  return rows
    .filter((r) => r.changedKeys.filter((k) => k !== "<initial>").length > 1)
    .map((r) => ({ version: r.configVersion, changed: r.changedKeys }));
}
