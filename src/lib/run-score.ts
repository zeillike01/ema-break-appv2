/**
 * ARM SCORE — an entry score whose target is the event that actually pays.
 *
 * ── WHY A DIFFERENT SCORE AT ALL ─────────────────────────────────────────────
 * Every score this project has (shipped `computeLayer2Signal`, the externally
 * proposed `candidate-score.ts`) is an additive sum of hand-weighted features:
 * a human decided the weights, and the score predicts a generic "good setup".
 * The live book says that target is the wrong one. From LIVE_BOOK_TRADE_JOURNAL:
 *
 *   · 33 of 33 rows whose peak reached the 1.5R arming rung WON — every one.
 *   · 59 of the 69 stop-outs never reached even +1R. That is the whole loss.
 *   · So the outcome is almost fully determined by ONE binary event: did price
 *     travel 1.5R in our favour before the stop? Call it ARMING.
 *
 * A score that predicts "will this arm?" is therefore aimed at the thing that
 * converts a row into a winner, and net R follows it mechanically (an armed row
 * cannot lose more than a lock step).
 *
 * ── WHAT MAKES IT DIFFERENT, CONCRETELY ──────────────────────────────────────
 *   1. TARGET is a measured future event (peak ≥ lockStartR), not a label.
 *   2. WEIGHTS are not chosen — they are fitted from the same replay, then
 *      checked on days the fit never saw. A feature that doesn't predict arming
 *      gets ~zero weight automatically, including features we might believe in.
 *   3. STRUCTURE is a transparent evidence scoreboard: for each feature, coarse
 *      bins, and the score adds that bin's measured lift in arming rate
 *      (percentage points vs the population base rate). Coarse bins + a minimum
 *      bin count are the overfit control: no parameter can be tuned finer than
 *      the data supports.
 *   4. NEW FEATURES the existing scores do not carry, all computable at the
 *      signal bar: HEADROOM (distance to the 21-bar high measured in R — a setup
 *      with less than 1R of room must break out to arm), RANGE POSITION (are we
 *      buying the top of the 5h range = chasing, or the base of it), VOLUME
 *      PARTICIPATION (signal-bar volume vs its own 20-bar mean), and
 *      COMPRESSION (realised vol of the window vs the ATR gauge).
 *
 * ── WHAT IT DOES NOT DO ──────────────────────────────────────────────────────
 * It does not replace the gates. The trend gates, the EMA-stretch veto and the
 * RSI(7) wick guard run FIRST — this score only ranks the setups that survived
 * them (see the lab). It does not choose the exit: every cell is priced with the
 * shipped r-lock, so the ONLY thing under test is entry selection.
 */

/** Everything the score reads, resolvable at the signal bar's close. */
export type RunFeatures = {
  /** price vs fast EMA, % — the shipped "chase" gauge */
  extFastPct: number;
  /** price vs slow EMA in ATR units — the exhaustion gauge */
  extAtr: number;
  /** signed consecutive-close streak, capped ±6 */
  run: number;
  /** Wilder RSI(7) on the closed 15m series */
  rsi7: number;
  /** ATR(14)/close over the last 21 bars, % — volatility regime */
  atrPct: number;
  /** signal-bar volume ÷ mean of the prior 20 bars (1 = normal participation) */
  volMult: number;
  /** where the close sits in the last 21 closes: 0 = at the low, 1 = at the high */
  rangePos: number;
  /** distance from close to the 21-bar high, expressed in R (risk-distance units) */
  headroomR: number;
  /** window return sd ÷ ATR%: <1 = coiled, >1 = already expanding */
  compression: number;
  /** L1 book imbalance (signed, nn-normalised) */
  imb: number;
  /** L1 5s taker-flow bias (signed, nn-normalised; 0 also means "missing") */
  flow: number;
  /** quoted spread % at the bar close */
  spreadPct: number;
};

export type RunFeatureKey = keyof RunFeatures;

/** Feature order is fixed so the score's terms are reproducible. */
export const RUN_FEATURE_KEYS: RunFeatureKey[] = [
  "extFastPct",
  "extAtr",
  "run",
  "rsi7",
  "atrPct",
  "volMult",
  "rangePos",
  "headroomR",
  "compression",
  "imb",
  "flow",
  "spreadPct",
];

export const RUN_FEATURE_LABELS: Record<RunFeatureKey, string> = {
  extFastPct: "extension above fast EMA (%)",
  extAtr: "extension above slow EMA (ATR)",
  run: "consecutive-close streak",
  rsi7: "RSI(7) in trade frame",
  atrPct: "ATR(14) % of price",
  volMult: "volume vs 20-bar mean (x)",
  rangePos: "position in the 21-bar range",
  headroomR: "headroom to 21-bar high (R)",
  compression: "window vol ÷ ATR",
  imb: "book imbalance",
  flow: "taker-flow bias",
  spreadPct: "spread (%)",
};

export type RunFeatureInput = {
  /**
   * The direction the features are expressed in. Every directional feature is
   * returned IN TRADE FRAME: for a SHORT, "extension" is how far price has
   * fallen below the EMA, "range position" 1 means the low end, and imbalance
   * is negated. Without this, a two-sided score would rank shorts using longs'
   * optics and the fit would average the two into noise.
   */
  side?: "LONG" | "SHORT";
  /** closes of the last 21 closed bars, oldest → newest (signal bar last) */
  closeWindow: number[];
  /** volumes of the same 21 bars */
  volWindow: number[];
  emaFast: number;
  emaSlow: number;
  lastClose: number;
  atrPct: number;
  run: number;
  rsi7: number;
  imb: number;
  flow: number;
  spreadPct: number;
  /** 1R in PRICE terms (close × stopLossPct/100) — fixed by the exit, not fitted */
  riskDist: number;
};

/** Extract the score's features. Null when the window is too short to trust. */
export function extractRunFeatures(b: RunFeatureInput): RunFeatures | null {
  const w = b.closeWindow;
  if (w.length < 21 || !(b.lastClose > 0) || !(b.emaFast > 0) || !(b.emaSlow > 0)) return null;
  if (!(b.riskDist > 0) || !(b.atrPct > 0)) return null;

  // sign: +1 means "price has travelled in the trade's favour", so a SHORT's
  // extension reads positive when price is BELOW the EMAs.
  const sign = (b.side ?? "LONG") === "LONG" ? 1 : -1;
  const extFastPct = ((sign * (b.lastClose - b.emaFast)) / b.emaFast) * 100;
  const extAtr = ((sign * (b.lastClose - b.emaSlow)) / b.emaSlow * 100) / Math.max(b.atrPct, 0.04);

  // Volume participation: the signal bar against the 20 bars BEFORE it, so the
  // bar under test never contributes to its own baseline.
  const prior = b.volWindow.slice(0, -1);
  const volMean = prior.length > 0 ? prior.reduce((a, x) => a + x, 0) / prior.length : 0;
  const volMult = volMean > 0 ? (b.volWindow[b.volWindow.length - 1] ?? 0) / volMean : 1;

  const lo = Math.min(...w);
  const hi = Math.max(...w);
  const span = hi - lo;
  // 1 = the close sits at the extreme IN THE TRADE'S DIRECTION (chasing),
  // 0 = at the far end of the range.
  const rangePos =
    span > 0 ? (sign > 0 ? (b.lastClose - lo) / span : (hi - b.lastClose) / span) : 0.5;
  // Headroom: how much room is left before the window's extreme in our own
  // direction, in R. Below 1 the trade cannot arm without printing a new
  // extreme first.
  const headroomR =
    sign > 0 ? (hi - b.lastClose) / b.riskDist : (b.lastClose - lo) / b.riskDist;

  // Realised vol of the window (sd of 1-bar returns) vs the ATR gauge.
  const rets: number[] = [];
  for (let i = 1; i < w.length; i++) {
    const p = w[i - 1]!;
    if (p > 0) rets.push((w[i]! - p) / p);
  }
  const m = rets.length > 0 ? rets.reduce((a, x) => a + x, 0) / rets.length : 0;
  const sd = rets.length > 1
    ? Math.sqrt(rets.reduce((a, x) => a + (x - m) * (x - m), 0) / (rets.length - 1))
    : 0;
  const compression = (sd * 100) / Math.max(b.atrPct, 0.04);

  const out: RunFeatures = {
    extFastPct,
    extAtr,
    run: sign * b.run,
    // RSI in trade frame too: a SHORT reads as 100 − RSI, so "hot for the side"
    // means the same thing on both sides. Without the mirror the fit averages a
    // long's RSI effect together with a short's opposite one.
    rsi7: sign > 0 ? b.rsi7 : 100 - b.rsi7,
    atrPct: b.atrPct,
    volMult,
    rangePos,
    headroomR,
    compression,
    imb: sign * b.imb,
    flow: sign * b.flow,
    spreadPct: b.spreadPct,
  };
  for (const k of RUN_FEATURE_KEYS) {
    if (!Number.isFinite(out[k])) return null;
  }
  return out;
}

// ── The fitted model ────────────────────────────────────────────────────────

/**
 * One feature's fit: fixed bin edges and the measured lift (in percentage
 * points of arming rate) inside each bin. `lifts.length === edges.length + 1`
 * (the last bin is the open-ended top).
 */
export type RunTerm = {
  key: RunFeatureKey;
  edges: number[];
  lifts: number[];
  /** observations behind each bin, for the shrinkage guard and for reading */
  counts: number[];
};

export type RunScoreModel = {
  /** population arming rate the lifts are measured AGAINST (%) */
  baseArmedPct: number;
  terms: RunTerm[];
  /** bins thinner than this contribute nothing (overfit guard) */
  minBinN: number;
  fittedOn: number;
};

export type RunFitRow = { features: RunFeatures; armed: number };

/** Bin edges from quantiles of the TRAIN sample; ties collapse to fewer bins. */
export function quantileEdges(values: number[], nBins: number): number[] {
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0 || nBins < 2) return [];
  const edges: number[] = [];
  for (let i = 1; i < nBins; i++) {
    const q = sorted[Math.min(sorted.length - 1, Math.floor((i / nBins) * sorted.length))]!;
    if (edges.length === 0 || q > edges[edges.length - 1]!) edges.push(q);
  }
  return edges;
}

/** Which bin `v` falls in for the given edges (0-based, always valid). */
export function binOf(v: number, edges: number[]): number {
  let i = 0;
  while (i < edges.length && v >= edges[i]!) i++;
  return i;
}

/**
 * Fit the scoreboard. `bins` is per-feature so domain-bounded features (run,
 * rangePos, rsi7) get interpretable cuts instead of quantiles.
 */
export function fitRunScore(
  rows: RunFitRow[],
  bins: Partial<Record<RunFeatureKey, number[]>>,
  minBinN = 40,
): RunScoreModel {
  const n = rows.length;
  const baseArmedPct = n > 0 ? (rows.reduce((a, r) => a + r.armed, 0) / n) * 100 : 0;
  const terms: RunTerm[] = [];
  for (const key of RUN_FEATURE_KEYS) {
    const edges =
      bins[key] ??
      quantileEdges(rows.map((r) => r.features[key]), 5);
    const nb = edges.length + 1;
    const sum = new Array<number>(nb).fill(0);
    const cnt = new Array<number>(nb).fill(0);
    for (const r of rows) {
      const b = binOf(r.features[key], edges);
      sum[b] += r.armed;
      cnt[b] += 1;
    }
    const lifts = sum.map((s, i) =>
      cnt[i]! >= minBinN ? (s / cnt[i]!) * 100 - baseArmedPct : 0,
    );
    terms.push({ key, edges, lifts, counts: cnt });
  }
  return { baseArmedPct, terms, minBinN, fittedOn: n };
}

/**
 * Score = base + Σ lift(bin). NOT a probability — a sum of measured edges in
 * percentage points, which is all a monotone ranking needs (and all the top-K
 * gate reads). `explain` returns the terms that actually moved it, largest
 * first, so a decision can be audited the way `computeLayer2Signal`'s reasons
 * are.
 */
export function scoreRun(model: RunScoreModel, f: RunFeatures): number {
  let s = model.baseArmedPct;
  for (const t of model.terms) s += t.lifts[binOf(f[t.key], t.edges)] ?? 0;
  return s;
}

export function explainRun(
  model: RunScoreModel,
  f: RunFeatures,
  top = 4,
): { key: RunFeatureKey; lift: number }[] {
  return model.terms
    .map((t) => ({ key: t.key, lift: t.lifts[binOf(f[t.key], t.edges)] ?? 0 }))
    .filter((x) => Math.abs(x.lift) >= 0.5)
    .sort((a, b) => Math.abs(b.lift) - Math.abs(a.lift))
    .slice(0, top);
}
