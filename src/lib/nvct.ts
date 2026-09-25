/**
 * NVCT — NET VOLUME CANDLE TENSION (spec 2026-09-25).
 *
 * A pure, deterministic reading of effort vs result on a closed candle:
 * aggressive net volume (D) normalised against its own recent average (zD)
 * compared with the candle's body normalised by ATR (zB). The gap between
 * them (T = |zD| − |zB|) is the tension:
 *   · T > 0  flow exceeded the move  → absorption (effort without result)
 *   · T < 0  the move exceeded flow  → vacuum (result without effort)
 * and the agreed portion (Imp = sign(D) · min(|zD|,|zB|)) is the impulse.
 *
 * PURE MODULE — no I/O, no Convex, no randomness, no time-of-query. Everything
 * is a function of the candle window it is given, oldest → newest, so it is
 * safe in a query, a mutation, a cron, or a test. The lab and both engines
 * call `computeNvctSeries` on CLOSED bars only.
 *
 * THE DELTA REALITY (read before trusting the numbers): true buy-minus-sell
 * volume needs tick/order-book data. MEXC klines carry OHLCV only, so in
 * production D is the spec's Close-Location-Value proxy (volume × clv). This
 * is signed by WHERE the candle closed inside its range, which correlates
 * with buying pressure but is a proxy, not a measurement — every lab number
 * in this project that reads "net volume" is priced on that proxy. Where a
 * real delta is available (a caller supplies `delta`), it is used verbatim.
 *
 * NORMALISATION NOTE: the spec's zD divides by mean(|D|), so zD is naturally
 * small (|zD| averages ≈ 0.8), and zB = body/ATR is naturally small (a body
 * is a fraction of the range, which is what ATR tracks). Thresholds of 1.5
 * are therefore STRICT for both — that is the spec's default and the sweep
 * (run-nvct-sweep-6month.ts) maps where this indicator actually fires.
 */

export type NvctSide = "LONG" | "SHORT";

export type NvctConfig = {
  /** SMA window for mean(|D|). Spec default 20 (1h+ guidance: 50). */
  normPeriod: number;
  /** SMA window for True Range (the spec's "ATR" is an SMA of TR, not Wilder). */
  atrPeriod: number;
  /** |Abs| must exceed this to classify an absorption. */
  absThresh: number;
  /** |Imp| must exceed this to classify an impulse. */
  impThresh: number;
  /** EMA span applied to Abs/Imp; null = no smoothing. Spec default 3. */
  smoothSpan: number | null;
  /** Zero Imp when the candle body's direction disagrees with D. */
  requireBodyAgreement: boolean;
};

export const NVCT_DEFAULTS: NvctConfig = {
  normPeriod: 20,
  atrPeriod: 14,
  absThresh: 1.5,
  impThresh: 1.5,
  smoothSpan: 3,
  requireBodyAgreement: true,
};

/**
 * The small adapter used by the runtime recorders. The strategy config uses
 * `null` for "no EMA" while the indicator itself already models that as
 * `smoothSpan: null`. Invalid numeric settings fail closed to NO reading —
 * a mistyped threshold must never silently become a different NVCT setup.
 */
export type NvctRuntimeSettings = {
  enabled: boolean;
  normPeriod: number;
  atrPeriod: number;
  absThresh: number;
  impThresh: number;
  smoothSpan: number | null;
  requireBodyAgreement: boolean;
};

export function nvctConfigFromSettings(settings: NvctRuntimeSettings): NvctConfig | null {
  const positiveInt = (n: number): boolean => Number.isInteger(n) && n > 0;
  const finiteNonNegative = (n: number): boolean => Number.isFinite(n) && n >= 0;
  if (
    !settings.enabled ||
    !positiveInt(settings.normPeriod) ||
    !positiveInt(settings.atrPeriod) ||
    !finiteNonNegative(settings.absThresh) ||
    !finiteNonNegative(settings.impThresh) ||
    (settings.smoothSpan !== null && !positiveInt(settings.smoothSpan)) ||
    typeof settings.requireBodyAgreement !== "boolean"
  ) {
    return null;
  }
  return {
    normPeriod: settings.normPeriod,
    atrPeriod: settings.atrPeriod,
    absThresh: settings.absThresh,
    impThresh: settings.impThresh,
    smoothSpan: settings.smoothSpan,
    requireBodyAgreement: settings.requireBodyAgreement,
  };
}

/** Stable cache key: a settings change must never reuse another config's row. */
export function nvctConfigKey(cfg: NvctConfig): string {
  return [
    cfg.normPeriod,
    cfg.atrPeriod,
    cfg.absThresh,
    cfg.impThresh,
    cfg.smoothSpan ?? "none",
    cfg.requireBodyAgreement ? 1 : 0,
  ].join(":");
}

export type NvctSignal =
  | "long_absorption"
  | "short_absorption"
  | "long_impulse"
  | "short_impulse"
  | "vacuum";

/** The stored, denormalised per-candle output. */
export type NvctOutput = {
  /** Net volume (real delta, or the CLV proxy). */
  D: number;
  zD: number;
  zB: number;
  /** Tension |zD| − |zB|. */
  T: number;
  /** Signed absorption: sign(D) · max(T, 0), EMA-smoothed. */
  Abs: number;
  /** Signed impulse: sign(D) · min(|zD|,|zB|), EMA-smoothed. */
  Imp: number;
  /** Exactly one tag, priority: abs-L, abs-S, imp-L, imp-S, vacuum. */
  signal: NvctSignal | undefined;
};

/** The minimum OHLCV a candle needs. `delta` is optional and preferred. */
export type NvctCandle = {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** buy volume − sell volume. When finite it IS D; the CLV proxy is skipped. */
  delta?: number;
};

/** An output aligned to a candle by index, plus the bar's close time. */
export type NvctPoint = NvctOutput & { index: number; closeTime: number };

/**
 * Trailing window the spec requires: 3 × the largest window in the config.
 * With smoothing, the EMA of Abs/Imp needs several spans of history before
 * the newest bar's value is stable, and the 3× rule is the spec's own
 * guarantee for that. Consumers recompute over this many bars.
 */
export function nvctLookback(cfg: NvctConfig): number {
  return 3 * Math.max(cfg.normPeriod, cfg.atrPeriod, cfg.smoothSpan ?? 1);
}

/** Step 1 — net volume: the real delta if finite, else volume × CLV. */
export function nvctNetVolume(c: NvctCandle): number {
  if (typeof c.delta === "number" && Number.isFinite(c.delta)) return c.delta;
  const range = c.high - c.low;
  if (range === 0) return 0;
  const clv = (2 * (c.close - c.low)) / range - 1;
  return c.volume * clv;
}

function sma(values: readonly number[], end: number, period: number): number {
  if (end + 1 < period) return 0;
  let sum = 0;
  for (let i = end - period + 1; i <= end; i++) sum += values[i]!;
  return sum / period;
}

function trueRange(c: NvctCandle, prevClose: number): number {
  return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
}

const sign = (x: number): number => (x > 0 ? 1 : x < 0 ? -1 : 0);

/**
 * Steps 1–8 over a closed-candle window, oldest → newest. Returns one output
 * per input candle (warm-up candles are all-zero with no signal). Indices
 * into the returned array match the input array.
 */
export function computeNvctSeries(
  candles: readonly NvctCandle[],
  cfg: NvctConfig = NVCT_DEFAULTS,
): NvctOutput[] {
  const n = candles.length;
  const out: NvctOutput[] = new Array(n);
  if (n === 0) return out;

  const D = new Array<number>(n);
  const absD = new Array<number>(n);
  const TR = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const c = candles[i]!;
    D[i] = nvctNetVolume(c);
    absD[i] = Math.abs(D[i]!);
    const prevClose = i === 0 ? c.close : candles[i - 1]!.close;
    TR[i] = trueRange(c, prevClose);
  }

  // Raw (unsmoothed) Abs/Imp first, then the optional EMA. The specification
  // requires every normalized score to remain zero until BOTH rolling windows
  // have warmed, even when the shorter ATR window is already available.
  const rawAbs = new Array<number>(n).fill(0);
  const rawImp = new Array<number>(n).fill(0);
  const warmup = Math.max(cfg.normPeriod, cfg.atrPeriod);
  for (let i = 0; i < n; i++) {
    if (i < warmup) continue;
    const c = candles[i]!;
    const absDma = sma(absD, i, cfg.normPeriod);
    const zD = absDma !== 0 ? D[i]! / absDma : 0;
    const atr = sma(TR, i, cfg.atrPeriod);
    const body = Math.abs(c.close - c.open);
    const zB = atr !== 0 ? body / atr : 0;
    const T = Math.abs(zD) - Math.abs(zB);
    rawAbs[i] = sign(D[i]!) * Math.max(T, 0);
    const deltaDir = sign(D[i]!);
    const bodyDir = sign(c.close - c.open);
    const agreement = !cfg.requireBodyAgreement || bodyDir === deltaDir;
    rawImp[i] = agreement ? deltaDir * Math.min(Math.abs(zD), Math.abs(zB)) : 0;
  }

  const smoothedAbs = cfg.smoothSpan ? ema(rawAbs, cfg.smoothSpan) : rawAbs;
  const smoothedImp = cfg.smoothSpan ? ema(rawImp, cfg.smoothSpan) : rawImp;

  for (let i = 0; i < n; i++) {
    if (i < warmup) {
      out[i] = { D: D[i]!, zD: 0, zB: 0, T: 0, Abs: 0, Imp: 0, signal: undefined };
      continue;
    }
    const absDma = sma(absD, i, cfg.normPeriod);
    const zD = absDma !== 0 ? D[i]! / absDma : 0;
    const atr = sma(TR, i, cfg.atrPeriod);
    const c = candles[i]!;
    const body = Math.abs(c.close - c.open);
    const zB = atr !== 0 ? body / atr : 0;
    const T = Math.abs(zD) - Math.abs(zB);
    const Abs = smoothedAbs[i]!;
    const Imp = smoothedImp[i]!;
    out[i] = { D: D[i]!, zD, zB, T, Abs, Imp, signal: classifyNvct(Abs, Imp, T, D[i]!, cfg) };
  }
  return out;
}

function ema(values: readonly number[], span: number): number[] {
  const k = 2 / (span + 1);
  const out = new Array<number>(values.length);
  let prev = 0;
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0]! : values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/**
 * Step 8 — exactly one tag per candle, in the spec's priority order:
 * long_absorption → short_absorption → long_impulse → short_impulse → vacuum.
 * The D sign is re-checked on absorption so a smoothed Abs cannot be
 * classified against the raw flow direction.
 */
export function classifyNvct(
  Abs: number,
  Imp: number,
  T: number,
  D: number,
  cfg: NvctConfig = NVCT_DEFAULTS,
): NvctSignal | undefined {
  if (Abs > cfg.absThresh && D > 0) return "long_absorption";
  if (Abs < -cfg.absThresh && D < 0) return "short_absorption";
  if (Imp > cfg.impThresh) return "long_impulse";
  if (Imp < -cfg.impThresh) return "short_impulse";
  if (T < -cfg.absThresh) return "vacuum";
  return undefined;
}

/**
 * The newest point at or before `at`, for a series carrying each candle's
 * close time. Returns null when the window predates warm-up or nothing is
 * closed at/before `at` (fail-open: a consumer treats null as "no reading",
 * never as a zero score).
 */
export function nvctAt(
  points: readonly NvctPoint[],
  at: number,
): NvctPoint | null {
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.closeTime <= at) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 ? points[found]! : null;
}

/**
 * Side rule for SIGNAL CONSUMERS (the spec's trade-interpretation block,
 * reduced to a veto): an NVCT tag is a second opinion, never a primary
 * signal. Absorption on the OPPOSITE side of the candidate, or a vacuum,
 * blocks; an impulse on the SAME side confirms (never blocks); absorption on
 * the same side and any other tag are neutral.
 *
 * Returns true to BLOCK. This is the rule the sweep measures and the rule
 * the live gate will use if it is ever promoted from shadow.
 */
export function nvctBlocksSide(point: NvctPoint | null, side: NvctSide): boolean {
  if (!point?.signal) return false;
  const s = point.signal;
  if (s === "vacuum") return true;
  if (s === "short_absorption" && side === "LONG") return true;
  if (s === "long_absorption" && side === "SHORT") return true;
  return false;
}

/** Shadow-tag strings for the decision/entry rows (the H4-shadow convention). */
export const NVCT_TAG_PREFIX = "nvct-";
export function nvctTag(signal: NvctSignal | undefined): string {
  return signal ? `${NVCT_TAG_PREFIX}${signal}` : `${NVCT_TAG_PREFIX}none`;
}
