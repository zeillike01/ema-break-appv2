/**
 * EMA DECISION RECORD — pure builders for the candidate log (2026-10-10).
 *
 * RECORD-ONLY. Nothing in this module gates, scores, sizes or exits a trade:
 * it turns values the engines ALREADY computed into one compact row per
 * (pair, book, tick). The engines call it after the score vector exists and
 * patch in the one thing only they know at runtime (which gate actually
 * blocked, whether the entry was taken).
 *
 * WHY A SHARED MODULE. Every audit in this repo has hit the same wall: the
 * only complete decision records were the trades that were TAKEN, so a gate
 * could only ever be judged on a reconstructed proxy of the setups it
 * refused. `strategySignals` fixed part of that (rejection rows, shadow tags)
 * but still short-circuits: one row per rejected candidate, one veto string,
 * no per-gate state, no metric copy, no cross-book view. This module produces
 * the full surface instead.
 *
 * FIDELITY CONTRACT.
 *   - Every gate is evaluated by calling the SAME pure function the engine
 *     calls (`h4GateBlocks`, `ubiGateBlocks`, `ltf5mGateBlocks`,
 *     `advisorVetoForMode`, `btcRegimeBlocks`, `chopGateVerdict`,
 *     `betaCapBlocks`). The h4 family is evaluated one flag at a time through
 *     four single-flag calls, so the record shows all four gates instead of
 *     just the first one that fired. The scoring-pass gates (`minScore`,
 *     `minGap`, `funding`, `spread`, `atrSpike`, `volume`, `trend`, `streak`,
 *     `stretch`, `rsiWick`, `rsiBand`, `volFloor`) are read from the
 *     `SignalResult` the scorer returned — those flags ARE its verdicts, and
 *     reading them avoids a second, divergent evaluation.
 *   - Gates whose input the tick never fetched are `NF` (notFetched) — never
 *     guessed. "Evaluated without short-circuiting" means: evaluate every gate
 *     whose inputs are already in hand, even those after the one that blocked.
 *   - Gates turned off by config are `O` (off), not pass. Missing readings on
 *     an armed gate are `FO` (fail-open) or `FC` (fail-closed), matching the
 *     engine's documented posture for that gate.
 *
 * COST. Zero exchange calls. Zero extra reads beyond the shared context doc
 * (one small read per tick, see src/convex/emaAnalytics.ts).
 */

import {
  h4GateBlocks,
  ubiGateBlocks,
  extAtrApprox,
  type H4Shadow,
  type UbiState,
} from "./h4-shadow";
import { ltf5mGateBlocks } from "./ltf5m";
import { advisorVetoForMode } from "./htf-advisor";
import { btcRegimeBlocks, btcRegimeDownBlocks, type BtcRegime } from "./btc-regime";
import { chopGateVerdict } from "./chop-gate";
import { betaCapBlocks } from "./btc-beta";
import type { SignalResult } from "./layer2-signal";

// ── compact vocabulary ───────────────────────────────────────────────────────

/**
 * Gate state codes (one per cell of the record):
 *   P  pass        — evaluated, allowed the candidate
 *   B  block       — evaluated, refused the candidate
 *   O  off         — the rule is disabled by config (no opinion)
 *   FO fail-open   — armed but its reading was missing; the engine allowed it
 *   FC fail-closed — armed and its reading was missing; the engine refused it
 *   NF notFetched  — the tick never fetched this gate's input (short-circuited
 *                    or the gate sits downstream of the blocker)
 */
export type GateState = "P" | "B" | "O" | "FO" | "FC" | "NF";

export interface GateEval {
  /** State code. `undefined` value is legal (no reading). */
  s: GateState;
  /** The value behind the state (number, string, or a short tuple). */
  v?: number | string | null;
  /** Optional short note (truncated by the writer). */
  n?: string;
}

export type GateTrace = Record<string, GateEval>;

/**
 * CANONICAL evaluation order, and the order `firstBlocker`/`allBlockers` are
 * reported in so a reader never has to reproduce it.
 *
 * This is `strategyEngine.processPair`'s order. It is NOT exactly
 * `liveBrokerRuntime.processPairLive`'s: the live engine gates `flow` BEFORE
 * `btc`/`dn`/`ls`, while the paper engine deliberately runs it after them (a
 * short is first refused for sell-flow confirmation, then for regime). Both
 * engines record EVERY gate whose rule fires — short-circuiting only stops the
 * engine, not the record — so `ab` is a set of fired rules and this list only
 * fixes the REPORTED order of it. `fb` on a live row can therefore name a gate
 * later than the one the live engine returned at.
 */
export const GATE_ORDER = [
  // scoring pass (layer2-signal.ts)
  "minScore",
  "minGap",
  "funding",
  "spread",
  "atrSpike",
  "volume",
  "trend",
  "streak",
  "stretch",
  "rsiWick",
  "rsiBand",
  "volFloor",
  // post-scoring stack (processPair / processPairLive)
  "h4v",
  "h4p",
  "h4d",
  "rsiHeat",
  "ubi",
  "ltf5m",
  "side",
  "sess",
  "adv4h",
  "adv1h",
  "btc",
  "dn",
  "ls",
  "flow",
  "htf",
  "chop",
  "px",
  "beta",
  "dup",
] as const;

export type GateKey = (typeof GATE_ORDER)[number];

/** State-skip kinds — book/account state, kept apart from signal skips. */
export const STATE_SKIP_KINDS = [
  "cooldown",
  "openPos",
  "blocklist",
  "klines",
  "integrity",
  "signalBar",
  "stale",
  "breaker",
  "lease",
  "disabled",
  "cap",
  "chase",
  "balance",
  "sizing",
  "order",
  "creds",
  "dup",
] as const;
export type StateSkipKind = (typeof STATE_SKIP_KINDS)[number];

export interface StateSkip {
  k: StateSkipKind;
  /** Minutes left / counts / short detail, when the skip has one. */
  v?: number | string;
}

// ── compact metric copy ──────────────────────────────────────────────────────

/**
 * The Layer-1 inputs the decision actually read, copied by VALUE (never a
 * pointer). Invalid readings stay missing (`undefined`), never 0 — the same
 * rule the schema uses for flow/funding validity.
 */
export interface MetricSnapshot {
  /** spread % */
  sp: number;
  /** order-book imbalance */
  ib: number;
  /** aggressive flow bias */
  fb: number | null;
  /** flowValid (false = 5s window was empty; bias 0 is NOT a measurement) */
  fv?: boolean;
  /** funding rate */
  fr: number | null;
  /** fundingValid */
  fvd?: boolean;
  /** 1m ATR % (the Layer-1 tick gauge) */
  at: number;
  /** candle range % */
  cr: number;
  /** 24h quote volume */
  v24: number;
  /** open interest snapshot */
  oi?: number;
  /** depth churn % */
  ch?: number;
  /** churned ÷ traded */
  chr?: number;
  /** churned notional USD */
  cht?: number;
  /** age of the L1 snapshot at decision (ms) */
  age?: number;
  /** ATR percentile over the trailing context window (from emaContextCache). */
  atrP?: number;
  /** Days of history behind atrP (0 = no reading). */
  atrD?: number;
}

export function buildMetricSnapshot(metrics: any, fetchedAt?: number, now?: number): MetricSnapshot {
  const num = (x: any): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  const opt = (x: any): number | undefined =>
    typeof x === "number" && Number.isFinite(x) ? x : undefined;
  const rate = (x: any, valid: any): number | null => {
    if (typeof x !== "number" || !Number.isFinite(x)) return null;
    if (valid === false) return null;
    return x;
  };
  const m: MetricSnapshot = {
    sp: num(metrics?.spreadPct),
    ib: num(metrics?.imbalance),
    // `rate()` nulls an invalid funding reading; flowBias must get the same
    // treatment. An empty 5s window carries flowValid === false and a nominal
    // bias of 0, and storing that 0 made an unobserved flow look like a
    // measured neutral one (the exact thing MetricSnapshot.fv is documented to
    // prevent). `flowValid` is stored separately either way.
    fb: rate(metrics?.flowBias, metrics?.flowValid),
    at: num(metrics?.atrPct),
    cr: num(metrics?.candleRangePct),
    v24: num(metrics?.vol24h),
    fr: rate(metrics?.fundingRate, metrics?.fundingValid),
  };
  if (metrics?.flowValid !== undefined) m.fv = metrics.flowValid === true;
  if (metrics?.fundingValid !== undefined) m.fvd = metrics.fundingValid === true;
  const oi = opt(metrics?.oi);
  if (oi !== undefined) m.oi = oi;
  const ch = opt(metrics?.churnPct);
  if (ch !== undefined) m.ch = ch;
  const chr = opt(metrics?.churnRatio);
  if (chr !== undefined) m.chr = chr;
  const cht = opt(metrics?.churnTradedUsd);
  if (cht !== undefined) m.cht = cht;
  if (fetchedAt != null && now != null && fetchedAt > 0) m.age = Math.max(0, now - fetchedAt);
  return m;
}

// ── tick context ─────────────────────────────────────────────────────────────

/**
 * Market context shared by every candidate in the tick (one small doc read;
 * see emaAnalytics.emaContextForTick). All fields optional: a missing reading
 * is left out, never rendered as zero.
 */
export interface TickContext {
  /** BTC 4h EMA75 slope % (18-bar), from the shared regime cache. */
  btcS?: number;
  /** BTC 4h regime: up | down | chop. */
  btcR?: string;
  /** BTC 4h close vs its 4h EMA75, % (from htfCache). */
  btcVs?: number;
  /** BTC 4h EMA75 value. */
  btcEma?: number;
  /** Universe breadth index in [-1, +1]. */
  ubi?: number;
  /** 4h lockstep index in [-1, +1]. */
  lsi?: number;
  /** 3h lockstep candidate. */
  lsi3h?: number;
  /** ATR percentile over the trailing context window (e.g. 30 days). */
  atrP?: number;
  /** Days of history behind atrP (0 = no reading). */
  atrD?: number;
  /** Entry session of the newest closed 15m bar. */
  sess?: string;
  /** UTC hour of the decision tick. */
  h?: number;
  /** UTC day of week (0=Sun). */
  dow?: number;
}

// ── scoring gates ────────────────────────────────────────────────────────────

/**
 * The scoring pass's gates, read off the flags it already set plus the raw
 * values it recorded. This is the ACTUAL control flow: a gate the pass never
 * reached (because an earlier veto nulled the side) is `NF`, never a
 * hypothetical verdict. The raw values are on `components`/`detail` so a
 * report can price any what-if without this record pretending it happened.
 */
export function evaluateScoringGates(
  signal: SignalResult,
  cfg: { minScore: number; minGap: number; fundingMode: string; maxEmaStretchPct: number; rsiLongGuard: boolean; maxRsiLong: number; rsiPullbackMode: string; atrFloorPct: number; atrFloorPctLong?: number | null; atrFloorPctShort?: number | null; longTrendGate: boolean; shortTrendGate: boolean },
): GateTrace {
  const g: GateTrace = {};
  const d = signal.detail;
  const best = Math.max(signal.longScore, signal.shortScore);
  const margin = Math.abs(signal.longScore - signal.shortScore);

  // Qualification thresholds — the first thing a reader wants is the distance
  // to qualification, so these are always evaluated.
  g.minScore = { s: best >= cfg.minScore ? "P" : "B", v: +best.toFixed(3) };
  g.minGap = { s: margin >= cfg.minGap ? "P" : "B", v: +margin.toFixed(3) };

  // Funding: strict mode can block a side (or both, fail-closed); off/bonus
  // contribute no veto. Read off the flags the scorer actually set.
  if (cfg.fundingMode !== "strict") {
    g.funding = { s: "O", v: d.fundingRate };
  } else if (signal.longFundingBlocked || signal.shortFundingBlocked) {
    g.funding = {
      s: "B",
      v: d.fundingRate,
      n:
        d.fundingRate == null
          ? "rate missing (strict, fail-closed)"
          : d.fundingRate > 0
            ? "positive rate blocks LONG"
            : "negative rate blocks SHORT",
    };
  } else {
    g.funding = { s: "P", v: d.fundingRate };
  }

  // Shared scoring blockers (penalise both sides; identified by the blocker
  // text the scorer pushed, so the record can never disagree with it).
  const spreadComp = signal.components.find((c) => c.k === "spread");
  g.spread = signal.blockers.some((b) => /spread/i.test(b))
    ? { s: "B", v: spreadComp?.v ?? null }
    : { s: "P", v: spreadComp?.v ?? null };
  const spikeComp = signal.components.find((c) => c.k === "atrSpike");
  g.atrSpike = signal.blockers.some((b) => /spike/i.test(b))
    ? { s: "B", v: spikeComp?.v ?? null }
    : { s: "P", v: spikeComp?.v ?? null };
  const volComp = signal.components.find((c) => c.k === "volume");
  g.volume = signal.blockers.some((b) => /volume/i.test(b))
    ? { s: "B", v: volComp?.v ?? null }
    : { s: "P", v: volComp?.v ?? null };

  // Per-side vetoes.
  const trendArmed = cfg.longTrendGate || cfg.shortTrendGate;
  g.trend = !trendArmed ? { s: "O", v: d.emaGapPct } : signal.trendBlocked ? { s: "B", v: d.emaGapPct } : { s: "P", v: d.emaGapPct };
  g.streak = signal.streakBlocked ? { s: "B", v: Math.max(d.longStreak, d.shortStreak) } : { s: "P", v: Math.max(d.longStreak, d.shortStreak) };
  const stretchArmed = cfg.maxEmaStretchPct > 0;
  const maxStretch = Math.max(d.longStretchPct, d.shortStretchPct);
  g.stretch = !stretchArmed ? { s: "O", v: maxStretch } : signal.stretchBlocked ? { s: "B", v: maxStretch } : { s: "P", v: maxStretch };
  const rsiArmed = cfg.rsiLongGuard && cfg.maxRsiLong > 0;
  g.rsiWick = !rsiArmed ? { s: "O", v: d.rsi7 } : signal.rsiLongBlocked ? { s: "B", v: d.rsi7 } : { s: "P", v: d.rsi7 };
  g.rsiBand = cfg.rsiPullbackMode !== "veto" ? { s: "O", v: d.rsiPullback } : signal.rsiPullbackBlocked ? { s: "B", v: d.rsiPullback } : { s: "P", v: d.rsiPullback };
  const floorArmed = (cfg.atrFloorPct ?? 0) > 0 || (cfg.atrFloorPctLong ?? 0) > 0 || (cfg.atrFloorPctShort ?? 0) > 0;
  g.volFloor = !floorArmed ? { s: "O", v: d.atrPct15m } : signal.atrFloorBlocked ? { s: "B", v: d.atrPct15m } : { s: "P", v: d.atrPct15m };
  return g;
}

// ── post-scoring gates ───────────────────────────────────────────────────────

export interface PostGateInput {
  cfg: any;
  pair: string;
  side: "LONG" | "SHORT";
  /** Aggressive-flow reading at decision (null = no reading). */
  flowBias: number | null;
  flowValid?: boolean;
  /** The side the scorer would have taken before the hard gates (for gates). */
  close: number;
  emaSlow: number;
  atrPct: number;
  rsi7: number | null;
  h4: H4Shadow | null;
  ubi: UbiState | null;
  closes5m: readonly number[] | null;
  advisor: Record<string, any> | null;
  advisor1h: Record<string, any> | null;
  btcRegime: BtcRegime | null;
  /** HTF verdict when the engine actually read it; undefined = never fetched. */
  htf?: "up" | "down" | "flat" | null;
  htfEma?: number;
  htfTf?: string;
  /** Closed 4h closes when the engine actually fetched them; undefined = never. */
  closes4h?: number[] | null;
  entryPrice?: number | null;
  entryBeta?: number | null;
  exposureNet?: number | null;
  exposureCap?: number | null;
  session: string;
  allowedSessions: string[];
  /** Set by the runtime once insertTrade/beginLiveEntry reports a conflict. */
  duplicate?: boolean;
}

/** Evaluate every post-scoring gate whose inputs are in hand. Pure, no I/O. */
export function evaluatePostGates(input: PostGateInput): GateTrace {
  const { cfg, side } = input;
  const g: GateTrace = {};
  const extAtr = extAtrApprox(side, input.close, input.emaSlow, input.atrPct);
  const base = { h4: input.h4, extAtr, rsi7: input.rsi7, side };

  // ── H4 quality family, one flag at a time (same function, isolated flags) ──
  const h4v = h4GateBlocks({
    ...base,
    cfg: { h4VolClimaxBlock: !!cfg.h4VolClimaxBlock, h4PullbackBigBlock: false, h4PullbackDeadBlock: false, rsiHeatMax: 0 },
  });
  g.h4v = h4v
    ? { s: "B", v: input.h4?.volLog2 ?? null }
    : input.h4 == null
      ? { s: "FO", v: null, n: "no 4h reading" }
      : { s: "P", v: input.h4.volLog2 };
  const h4p = h4GateBlocks({
    ...base,
    cfg: { h4VolClimaxBlock: false, h4PullbackBigBlock: !!cfg.h4PullbackBigBlock, h4PullbackDeadBlock: false, rsiHeatMax: 0 },
  });
  g.h4p = h4p
    ? { s: "B", v: input.h4?.rangePct ?? null }
    : input.h4 == null
      ? { s: "FO", v: null, n: "no 4h reading" }
      : { s: "P", v: input.h4.rangePct };
  const h4d = h4GateBlocks({
    ...base,
    cfg: { h4VolClimaxBlock: false, h4PullbackBigBlock: false, h4PullbackDeadBlock: !!cfg.h4PullbackDeadBlock, rsiHeatMax: 0 },
  });
  g.h4d = h4d
    ? { s: "B", v: input.h4?.rangePct ?? null }
    : input.h4 == null
      ? { s: "FO", v: null, n: "no 4h reading" }
      : { s: "P", v: input.h4.rangePct };
  const heatMax = cfg.rsiHeatMax ?? 0;
  const alignedRsi = input.rsi7 != null ? (side === "LONG" ? input.rsi7 : 100 - input.rsi7) : null;
  const rsiHeat = h4GateBlocks({
    ...base,
    cfg: { h4VolClimaxBlock: false, h4PullbackBigBlock: false, h4PullbackDeadBlock: false, rsiHeatMax: heatMax },
  });
  g.rsiHeat =
    heatMax <= 0
      ? { s: "O", v: alignedRsi }
      : rsiHeat
        ? { s: "B", v: alignedRsi }
        : alignedRsi == null
          ? { s: "FO", v: null, n: "no RSI reading" }
          : { s: "P", v: alignedRsi };

  // ── UBI gate ──
  if (!cfg.ubiGateEnabled) {
    g.ubi = { s: "O", v: input.ubi?.value ?? null };
  } else {
    const block = ubiGateBlocks({ ubi: input.ubi, side, cfg: { ubiGateEnabled: true, ubiLongMax: cfg.ubiLongMax } });
    g.ubi = block
      ? { s: "B", v: input.ubi?.value ?? null }
      : input.ubi?.value == null
        ? { s: "FO", v: null, n: "no breadth reading" }
        : { s: "P", v: input.ubi.value };
  }

  // ── LTF 5m gate ──
  if (!cfg.ltf5mGateEnabled) {
    g.ltf5m = { s: "O", v: null };
  } else if (side !== "LONG") {
    g.ltf5m = { s: "O", v: null, n: "long-only gate" };
  } else if (input.closes5m == null) {
    g.ltf5m = { s: "NF", v: null, n: "5m series not fetched" };
  } else {
    const block = ltf5mGateBlocks({ closes5m: input.closes5m, side, cfg: { ltf5mGateEnabled: true } });
    g.ltf5m = block
      ? { s: "B", v: input.closes5m.length ? input.closes5m[input.closes5m.length - 1]! : null }
      : { s: "P", v: input.closes5m.length ? input.closes5m[input.closes5m.length - 1]! : null };
  }

  // ── manual side switch ──
  const sideAllowed = side === "LONG" ? cfg.allowLong !== false : cfg.allowShort !== false;
  g.side = sideAllowed ? { s: "P", v: side === "LONG" ? 1 : 0 } : { s: "B", v: side === "LONG" ? 1 : 0 };

  // ── manual session filter ──
  if (!input.allowedSessions || input.allowedSessions.length === 0) {
    g.sess = { s: "O", v: input.session };
  } else {
    g.sess = input.allowedSessions.includes(input.session)
      ? { s: "P", v: input.session }
      : { s: "B", v: input.session };
  }

  // ── HTF advisor (4h) ──
  const advThreshold = side === "LONG" ? cfg.advisorLongThreshold : cfg.advisorShortThreshold;
  if (!cfg.advisorEnabled) {
    g.adv4h = { s: "O", v: null };
  } else if (!input.advisor) {
    g.adv4h = { s: "FO", v: null, n: "advisor doc missing/stale" };
  } else {
    const veto = advisorVetoForMode(input.advisor[input.pair], input.advisor.BTC, side, advThreshold, cfg.advisorMode ?? "both");
    g.adv4h = veto.status === "veto" ? { s: "B", v: `${veto.votes}/${advThreshold}` } : { s: "P", v: `${veto.votes}/${advThreshold}` };
  }

  // ── HTF advisor (1h) ──
  if (!cfg.advisor1hEnabled) {
    g.adv1h = { s: "O", v: null };
  } else if (!input.advisor1h) {
    g.adv1h = { s: "FO", v: null, n: "1h advisor doc missing/stale" };
  } else {
    const t1 = side === "LONG" ? (cfg.advisor1hLongThreshold ?? cfg.advisorLongThreshold) : (cfg.advisor1hShortThreshold ?? cfg.advisorShortThreshold);
    const veto = advisorVetoForMode(input.advisor1h[input.pair], input.advisor1h.BTC, side, t1, cfg.advisor1hMode ?? cfg.advisorMode ?? "both");
    g.adv1h = veto.status === "veto" ? { s: "B", v: `${veto.votes}/${t1}` } : { s: "P", v: `${veto.votes}/${t1}` };
  }

  // ── BTC 4h regime side gate ──
  if (cfg.btcRegimeEnabled === false) {
    g.btc = { s: "O", v: null };
  } else if (!input.btcRegime) {
    g.btc = { s: "FO", v: null, n: "no BTC verdict" };
  } else {
    g.btc = btcRegimeBlocks(input.btcRegime.regime, side)
      ? { s: "B", v: `${input.btcRegime.regime} ${input.btcRegime.slopePct.toFixed(2)}%` }
      : { s: "P", v: `${input.btcRegime.regime} ${input.btcRegime.slopePct.toFixed(2)}%` };
  }

  // ── BTC down-block ──
  if (!cfg.btcRegimeDownBlock) {
    g.dn = { s: "O", v: null };
  } else if (!input.btcRegime) {
    g.dn = { s: "FO", v: null, n: "no BTC verdict" };
  } else {
    g.dn = btcRegimeDownBlocks(input.btcRegime.regime)
      ? { s: "B", v: input.btcRegime.regime }
      : { s: "P", v: input.btcRegime.regime };
  }

  // ── long-slope minimum ──
  const longSlopeMin = cfg.btcRegimeLongSlopeMin;
  if (!(longSlopeMin > 0) || side !== "LONG") {
    g.ls = { s: "O", v: side === "LONG" ? (input.btcRegime?.slopePct ?? null) : null };
  } else if (!input.btcRegime) {
    g.ls = { s: "FO", v: null, n: "no BTC verdict" };
  } else {
    g.ls = input.btcRegime.slopePct < longSlopeMin
      ? { s: "B", v: input.btcRegime.slopePct }
      : { s: "P", v: input.btcRegime.slopePct };
  }

  // ── short flow gate ──
  if (!cfg.shortFlowGate || side !== "SHORT") {
    g.flow = { s: "O", v: input.flowBias };
  } else if (input.flowBias == null) {
    g.flow = { s: "FC", v: null, n: "no flow reading" };
  } else if (input.flowBias >= 0) {
    g.flow = {
      s: "B",
      v: input.flowBias,
      n: input.flowValid === false ? "empty 5s window (silent)" : "no sell-flow confirmation",
    };
  } else {
    g.flow = { s: "P", v: input.flowBias };
  }

  // ── HTF trend gate ──
  const htfOn = side === "SHORT" ? cfg.htfGateShort : cfg.htfGateLong;
  const tfLabel = (input.htfTf ?? cfg.htfTf ?? "4h") === "1h" ? "1H" : "4H";
  if (!htfOn) {
    g.htf = { s: "O", v: null };
  } else if (input.htf === undefined) {
    g.htf = { s: "NF", v: null, n: `${tfLabel} verdict not fetched` };
  } else if (input.htf == null) {
    g.htf = { s: "FO", v: null, n: "no HTF reading" };
  } else {
    const blocked = side === "SHORT" ? input.htf === "up" : input.htf === "down";
    g.htf = blocked ? { s: "B", v: input.htf } : { s: "P", v: input.htf };
  }

  // ── 4h chop gate ──
  if (!cfg.chopGateEnabled) {
    g.chop = { s: "O", v: null };
  } else if (input.closes4h == null) {
    g.chop = { s: "NF", v: null, n: "4h series not fetched" };
  } else {
    const verdict = chopGateVerdict(input.closes4h, cfg, side);
    g.chop = verdict.blocked ? { s: "B", v: verdict.er ?? null } : { s: "P", v: verdict.er ?? null };
  }

  // ── entry price availability (the gate that skips "no price") ──
  g.px =
    input.entryPrice == null
      ? { s: "NF", v: null, n: "price not fetched" }
      : { s: "P", v: input.entryPrice };

  // ── factor-exposure cap ──
  const cap = input.exposureCap ?? 0;
  if (!(cap > 0)) {
    g.beta = { s: "O", v: null };
  } else if (input.entryBeta == null) {
    g.beta = { s: "NF", v: null, n: "beta not measured" };
  } else {
    const net = input.exposureNet ?? 0;
    g.beta = betaCapBlocks({ net, side, beta: input.entryBeta, cap })
      ? { s: "B", v: `${net.toFixed(2)}→${(net + input.entryBeta).toFixed(2)} cap ${cap}` }
      : { s: "P", v: `${net.toFixed(2)}→${(net + input.entryBeta).toFixed(2)} cap ${cap}` };
  }

  // ── duplicate-open guard (runtime sets this after insertTrade) ──
  g.dup = input.duplicate ? { s: "B", v: null, n: "duplicate open trade" } : { s: "P", v: null };

  return g;
}

// ── assembly ─────────────────────────────────────────────────────────────────

/**
 * Merge the caller's runtime block marking into the trace: the engine knows
 * which gate ACTUALLY returned, so its word wins over the pre-computed state
 * for that key (`v` value preserved). Returns the same object for chaining.
 */
export function markBlocked(t: GateTrace, gate: string, note?: string): GateTrace {
  const cur = t[gate];
  t[gate] = { s: "B", v: cur?.v ?? null, ...(note ? { n: note.slice(0, 160) } : cur?.n ? { n: cur.n } : {}) };
  return t;
}

export function firstBlocker(t: GateTrace): string | null {
  for (const k of GATE_ORDER) {
    const cell = t[k];
    if (cell && (cell.s === "B" || cell.s === "FC")) return k;
  }
  return null;
}

export function allBlockers(t: GateTrace): string[] {
  const out: string[] = [];
  for (const k of GATE_ORDER) {
    const cell = t[k];
    if (cell && (cell.s === "B" || cell.s === "FC")) out.push(k);
  }
  return out;
}

export interface CandidateRowInput {
  pair: string;
  side: "LONG" | "SHORT" | null;
  longScore: number;
  shortScore: number;
  components: any[];
  scoring: GateTrace;
  post?: GateTrace;
  metric: MetricSnapshot;
  skips: StateSkip[];
  taken: boolean;
  /** A+ filter verdict (layer2 book only; omitted when no side exists). */
  aplus?: boolean;
  configHash?: string;
}

export interface CandidateRow {
  sd: "LONG" | "SHORT" | null;
  ls: number;
  ss: number;
  c: any[];
  g: GateTrace;
  fb: string | null;
  ab: string[];
  m: MetricSnapshot;
  st: StateSkip[];
  tk: boolean;
  /** A+ filter verdict (layer2 book only; omitted when no side exists). */
  ap?: boolean;
  cf?: string;
  /** Signal-bar close (ms) the decision was computed on. */
  sb?: number;
  /** Entry session of that bar. */
  ses?: string;
}

/** Minimal row for a pre-score state skip (no score vector exists yet). */
export function makeSkipRow(
  m: MetricSnapshot,
  st: StateSkip[],
  extra?: { sb?: number; ses?: string },
): CandidateRow {
  const row: CandidateRow = { sd: null, ls: 0, ss: 0, c: [], g: {}, fb: null, ab: [], m, st, tk: false };
  if (extra?.sb != null) row.sb = extra.sb;
  if (extra?.ses != null) row.ses = extra.ses;
  return row;
}

/** Scoring-only row for a candidate the scorer evaluated but no side survived. */
export function makeScoringRow(input: {
  signal: SignalResult;
  scoring: GateTrace;
  metric: MetricSnapshot;
  sb?: number;
  ses?: string;
  st?: StateSkip[];
  cfg: any;
  aplus?: boolean;
}): CandidateRow {
  const row: CandidateRow = {
    sd: null,
    ls: +input.signal.longScore.toFixed(3),
    ss: +input.signal.shortScore.toFixed(3),
    c: input.signal.components,
    g: input.scoring,
    fb: null,
    ab: [],
    m: input.metric,
    st: input.st ?? [],
    tk: false,
  };
  if (input.sb != null) row.sb = input.sb;
  if (input.ses != null) row.ses = input.ses;
  if (input.aplus !== undefined) row.ap = input.aplus;
  return row;
}

export function buildCandidateRow(input: CandidateRowInput): CandidateRow {
  const g: GateTrace = { ...input.scoring, ...(input.post ?? {}) };
  const row: CandidateRow = {
    sd: input.side,
    ls: +input.longScore.toFixed(3),
    ss: +input.shortScore.toFixed(3),
    c: input.components,
    g,
    fb: firstBlocker(g),
    ab: allBlockers(g),
    m: input.metric,
    st: input.skips,
    tk: input.taken,
  };
  if (input.aplus !== undefined) row.ap = input.aplus;
  if (input.configHash) row.cf = input.configHash;
  return row;
}
