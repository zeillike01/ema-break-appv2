/**
 * ENTRY SCORE — a redesigned composite entry scorer (PURE module, no I/O).
 *
 * BORN FROM THE FLAW AUDIT of computeLayer2Signal (layer2-signal.ts), which
 * scores 0–100 with four terms and vetoes bolted on:
 *
 *   FLAW 1 — DISCRETIZED MAGNITUDES. The two live terms (book 22pts, flow 22pts)
 *   enter the score as SIGNED-ONLY contributions: imbalance −1 … +1 × 22, flow
 *   −1 … +1 × 22. Magnitude works, but the DECISION uses score ≥ 8 — so one
 *   term at 0.36 magnitude alone clears the bar. A 4-point spread bonus does
 *   the rest. There is no "how much" per term, only "did the sum clear".
 *
 *   FLAW 2 — DOUBLE-COUNTING. Book imbalance and trade flow measure the SAME
 *   thing (aggressive buyers vs sellers). When both fire, they add as if
 *   independent evidence: 0.7 × 22 + 0.7 × 22 = 30.8 pts for one fact.
 *   Correlated evidence must be combined SUB-ADDITIVELY, not additively.
 *
 *   FLAW 3 — VETO/SCORE SPLIT BRAIN. EMA alignment (+16) is the dominant term,
 *   but the SAME fact re-appears as a "hard trend gate" that blocks the side
 *   when the EMAs disagree. A component that is both a score term and a veto
 *   is neither: its score contribution is meaningless on the blocked side and
 *   redundant on the passing side. Same for funding in strict mode.
 *
 *   FLAW 4 — ASYMMETRIC GUARDS ADDED ONE AT A TIME. maxRsiLong 78, stretch
 *   1.5%, ATR-spike 2× were each tuned on separate ledgers, never jointly.
 *   Each is a "context is extreme" test in disguise — they should be one
 *   context model, not three thresholds.
 *
 *   FLAW 5 — NO EXIT AWARENESS. The score never asks whether the entry is
 *   near a level that REWARDS the bracket (SL 1.5% / TP 3%). A +16 EMA signal
 *   entering 2.9% above a swing low buys a 1.5% stop that a wick erases.
 *
 * THE REDESIGN, in one formula. For side s ∈ {long, short}:
 *
 *   score(s) = 100 · [ wT · t(s) + wM · m(s) + wC · c(s) + wV · v(s) ]
 *            − 100 · wX · x(s)          (context penalty, replaces the veto zoo)
 *
 *   t(s) = tanh(emaGapPct / τ)          trend term — signed, saturating
 *   m(s) = 1 − Π(1 − eᵢ)                flow+book term — correlated evidence
 *                                       combined by NOISY-OR (sub-additive),
 *                                       eᵢ = tanh(|sourceᵢ| / σᵢ)
 *   c(s) = 1 − exp(−|macdHist| / ν)     confirmation — MACD histogram vs its
 *                                       own σ (never a second trend proxy)
 *   v(s) = 1 − exp(−volumeZ)            participation — 24h volume vs trailing
 *                                       median (z-score), no raw-USD threshold
 *   x(s) = max(0, stretch−x₀)·λ + volZ·μ  context penalty: over-extension
 *                                       past x₀ (% beyond EMA-fast) plus
 *                                       volatility surprise (z of range/ATR)
 *
 *   side fires when score ≥ threshold AND score ≥ opposite + margin.
 *   τ, σ, ν, λ, μ, x₀, weights, threshold, margin are the parameter surface.
 *
 * WHY THESE FORMS (not arbitrary):
 *   · tanh/logistic saturate: a 0.36 book imbalance shouldn't score the same
 *     as a 0.9 one just because both "count".
 *   · noisy-OR for correlated evidence: 1 − (1−a)(1−b) < a + b when both high
 *     — it cannot double-count a fact, and one dead source cannot kill the
 *     term (layer2's flow+book ADD, so a missing L1 snapshot zeros two terms).
 *   · z-scores vs trailing windows instead of absolute thresholds (24h vol,
 *     candle range) — they self-normalize across coins with different price
 *     scales and activity levels.
 *   · the context penalty UNIFIES stretch/RSI/ATR-spike/flow-gate into one
 *     continuous term with one set of tunable constants instead of four
 *     thresholds tuned on separate ledgers.
 *
 * The scorer is a STATE (asserts a side on most bars) like the shipped one —
 * production semantics (one position per pair, cooldown, advisor gate) are the
 * caller's job, exactly as for computeLayer2Signal. All inputs are the same
 * ones the engine already has or can derive from klines: emaGapPct, imbalance,
 * flowBias, macdHist (15m), volumeZ (24h vol vs trailing median), stretchPct
 * (price beyond EMA-fast, signed toward the side), volZ (range/ATR surprise).
 */

// ── Parameter surface ───────────────────────────────────────────────────────

export interface EntryScoreParams {
  /** Trend scale: emaGapPct that maps to ~0.76 tanh. */
  tauGap: number;        // default 0.15 (%)
  /** Flow+book scales: |value| mapping to ~0.76. */
  sigmaImb: number;      // default 0.45 (imbalance unit)
  sigmaFlow: number;     // default 0.45 (flow-bias unit)
  /** MACD-hist scale as a FRACTION OF PRICE (hist / price × 100, %). */
  nuMacd: number;        // default 0.02 (%)
  /** Volume-participation scale: z of 24h vol vs its trailing median. */
  zVolScale: number;     // default 1.0 (z units)
  /** Weights (sum should stay ~1 so score stays 0–100). */
  wTrend: number;        // 0.40
  wMomentum: number;     // 0.25
  wConfirm: number;      // 0.20
  wParticipation: number;// 0.15
  /** Context penalty. */
  wContext: number;      // 0.30
  ctxStretch0: number;   // x₀: % beyond EMA-fast where the penalty starts (0.6)
  ctxStretchScale: number; // λ: % beyond x₀ that costs 1 unit (2.0)
  ctxVolZScale: number;  // μ: ATR z that costs 1 unit (3.0)
  /** Decision. */
  minScore: number;      // 30
  minMargin: number;     // 8
}

export const DEFAULT_ENTRY_PARAMS: EntryScoreParams = {
  tauGap: 0.15,
  sigmaImb: 0.45,
  sigmaFlow: 0.45,
  nuMacd: 0.02,
  zVolScale: 1.0,
  wTrend: 0.40,
  wMomentum: 0.25,
  wConfirm: 0.20,
  wParticipation: 0.15,
  wContext: 0.30,
  ctxStretch0: 0.6,
  ctxStretchScale: 2.0,
  ctxVolZScale: 3.0,
  minScore: 30,
  minMargin: 8,
};

// ── Pure math ───────────────────────────────────────────────────────────────

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const tanh01 = (v: number) => Math.tanh(v);

/** One side's score in [−100, 100]-ish; positive = bullish conviction. */
export interface EntryScoreInput {
  /** EMA gap in %, signed (fast − slow) / slow × 100. */
  emaGapPct: number;
  /** L1 order-book imbalance in [−1, 1] (0 when unavailable). */
  imbalance: number;
  /** L1 trade-flow bias in [−1, 1] (0 when unavailable). */
  flowBias: number;
  /** MACD histogram as a fraction of price (hist / price). */
  macdHistFrac: number;
  /** Volume z-score: (log vol − trailing median log vol) / MAD. ≥0 = abnormal activity. */
  volumeZ: number;
  /** Context: (close − emaFast) / emaFast × 100 — RAW signed gap; the scorer
   *  applies the side sign itself (positive = extended up). */
  stretchPct: number;
  /** Context: candle range / ATR − 1 (volatility surprise, ≥ −1). */
  rangeSurprise: number; // 0 = normal, 1 = 2× ATR
}

/** Signed components for one side (all in [0,1] magnitudes with sign). */
function sideComponents(inp: EntryScoreInput, side: "LONG" | "SHORT") {
  const sgn = side === "LONG" ? 1 : -1;
  const gap = inp.emaGapPct * sgn;
  const imb = inp.imbalance * sgn;
  const flow = inp.flowBias * sgn;
  const hist = inp.macdHistFrac * sgn * 100; // to % of price

  const t = tanh01(gap / DEFAULT_ENTRY_PARAMS.tauGap);
  // GENERALIZED NOISY-OR over SIGNED activations (sub-additive by design):
  //   m = clamp(1 − (1−a)(1−b), −1, 1),  a = tanh(imb/σ), b = tanh(flow/σ)
  // · both agree at 0.5  → 0.75   (sub-additive: cannot double-count a fact)
  // · they disagree ±0.5 → 0.25   (conflict shrinks conviction)
  // · one source dead    → passes the other through unchanged (L1 outage
  //                        cannot zero the whole term, unlike layer2's ADD)
  const a = tanh01(imb / DEFAULT_ENTRY_PARAMS.sigmaImb);
  const b = tanh01(flow / DEFAULT_ENTRY_PARAMS.sigmaFlow);
  const m = Math.max(-1, Math.min(1, 1 - (1 - a) * (1 - b)));
  const c = clamp01(1 - Math.exp(-Math.abs(hist) / DEFAULT_ENTRY_PARAMS.nuMacd));
  // Participation rewards abnormal HIGH volume only (z ≥ 0); a dead tape adds
  // conviction to neither side.
  const v = clamp01(1 - Math.exp(-Math.max(0, inp.volumeZ) / DEFAULT_ENTRY_PARAMS.zVolScale));
  // Extension penalty, SIGNED PER SIDE: for a LONG, price above the fast EMA
  // is adverse extension; for a SHORT, price below it is. Passing the raw
  // signed gap and multiplying by the side sign here keeps one input honest
  // for both sides (the first draft passed abs() and penalized shorts for the
  // wrong extension).
  const stretch = inp.stretchPct * sgn;
  const x = Math.max(0, stretch - DEFAULT_ENTRY_PARAMS.ctxStretch0) / DEFAULT_ENTRY_PARAMS.ctxStretchScale
    + Math.max(0, inp.rangeSurprise) / DEFAULT_ENTRY_PARAMS.ctxVolZScale;

  return { t, m, c, v, x, gap, imb, flow, hist };
}

/**
 * The score for one side, 0–100 style. Negative totals are floored at 0 —
 * the decision rule needs a magnitude, not a sign (the sign is the side).
 */
export function entryScore(
  inp: EntryScoreInput,
  side: "LONG" | "SHORT",
  p: EntryScoreParams = DEFAULT_ENTRY_PARAMS,
): { score: number; parts: { trend: number; momentum: number; confirm: number; participation: number; context: number } } {
  const { t, m, c, v, x } = sideComponents(inp, side);
  const trend = p.wTrend * t;
  const momentum = p.wMomentum * m;
  const confirm = p.wConfirm * c;
  const participation = p.wParticipation * v;
  const context = p.wContext * x;
  const raw = trend + momentum + confirm + participation - context;
  return { score: Math.max(0, raw) * 100, parts: { trend, momentum, confirm, participation, context } };
}

export interface EntryScoreDecision {
  side: "LONG" | "SHORT" | null;
  longScore: number;
  shortScore: number;
  longParts?: ReturnType<typeof entryScore>["parts"];
  shortParts?: ReturnType<typeof entryScore>["parts"];
}

/**
 * The decision rule — same shape as computeLayer2Signal's: side needs
 * score ≥ minScore AND ≥ opposite + minMargin. Vetoes live INSIDE the
 * context penalty, so there is no separate veto list to keep in sync.
 *
 * `prev` (optional) adds the CROSS TRIGGER: the side only fires when its
 * score rises through minScore from below on this bar. Without it the scorer
 * is a STATE and re-asserts the trend on most bars — the measured failure
 * mode of the shipped engine's price-only arm (avgR dilutes to ~0 across
 * 25k asserted bars). With it the scorer is an EVENT, like the proxy
 * mechanic's MACD flip, and per-trade edge concentrates. Pass the previous
 * bar's decision (same input series, one bar back) to enable.
 */
export function decideEntry(
  inp: EntryScoreInput,
  p: EntryScoreParams = DEFAULT_ENTRY_PARAMS,
  prev?: { longScore: number; shortScore: number } | null,
): EntryScoreDecision {
  const L = entryScore(inp, "LONG", p);
  const S = entryScore(inp, "SHORT", p);
  const longCross = !prev || prev.longScore < p.minScore;
  const shortCross = !prev || prev.shortScore < p.minScore;
  let side: "LONG" | "SHORT" | null = null;
  if (L.score >= p.minScore && L.score >= S.score + p.minMargin && longCross) side = "LONG";
  else if (S.score >= p.minScore && S.score >= L.score + p.minMargin && shortCross) side = "SHORT";
  return { side, longScore: L.score, shortScore: S.score, longParts: L.parts, shortParts: S.parts };
}
