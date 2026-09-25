import { advisorSignalWeights, evaluateAdvisor, type AdvisorConfig, type AdvisorPairState } from "./htf-advisor";
import { atrPctSeries } from "./backtest";
import { btcRegimeBlocks, btcRegimeDownBlocks, type BtcRegime } from "./btc-regime";
import { chopGateVerdict } from "./chop-gate";
import type { ConfluenceSignal } from "./confluence";
import { planConfluenceTrade, simulateConfluenceTrade, type ConfluenceExecutionConfig, type PaperTradePlan } from "./confluence-execution";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import type { Kline } from "./mexc/types";
import {
  computeUbi,
  h4ShadowFromKlines,
  h4GateBlocks,
  rsi7FromCloses,
  ubiGateBlocks,
  ubiShadowTags,
  type H4Shadow,
  type UbiState,
} from "./h4-shadow";
import {
  computeLockstep,
  lockstep3hShadowTags,
  lockstepShadowTags,
} from "./lockstep";
import { htfTrendFromCloses, htfTrendRawFromCloses, resolveFundingRate, wilderRsi, ema } from "./layer2-signal";
import { sessionOf } from "./trade-context";

export type ConfluenceDirection = "long" | "short";

/**
 * The timeframe the confluence signal itself is computed on. 15m is the
 * shipped default; 1h is the slower, lower-frequency replay. The HTF context
 * stays 4h either way.
 */
export type ConfluenceBaseTf = "15m" | "1h" | "4h";

export const CONFLUENCE_BASE_TF_MINUTES: Record<ConfluenceBaseTf, number> = { "15m": 15, "1h": 60, "4h": 240 };

export type ConfluenceGateId =
  | "advisor_4h_pair"
  | "advisor_4h_btc"
  | "advisor_1h_btc"
  | "advisor_1h_pair"
  | "ema_trend"
  | "ema_stretch"
  | "rsi_wick"
  | "rsi_pullback"
  | "spread"
  | "atr_spike"
  | "volume_24h"
  | "funding"
  | "short_flow"
  | "h4_volume_climax"
  | "h4_pullback_big"
  | "h4_pullback_dead"
  | "rsi_heat"
  | "btc_regime_side"
  | "btc_regime_down"
  | "btc_long_slope"
  | "htf_ema_4h"
  | "chop_4h"
  | "ubi"
  | "session"
  | "blocklist";

export type ConfluenceGateState = "pass" | "block" | "unavailable" | "disabled";

export type ConfluenceGateDecision = {
  id: ConfluenceGateId;
  state: ConfluenceGateState;
  label: string;
  reason: string;
  detail?: Record<string, string | number | boolean | null>;
};

export type ConfluenceGateEvaluation = {
  decisions: Record<ConfluenceGateId, ConfluenceGateDecision>;
  blocked: ConfluenceGateId[];
  unavailable: ConfluenceGateId[];
  shadowTags: string[];
  advisor4hPair?: AdvisorPairState;
  advisor4hBtc?: AdvisorPairState;
  advisor1hPair?: AdvisorPairState;
  advisor1hBtc?: AdvisorPairState;
  htf4h?: "up" | "down" | "flat";
  btcRegime?: BtcRegime["regime"];
  ubi?: UbiState | null;
};

export type ConfluenceGateConfig = Record<string, any> & {
  advisorMode: "pair" | "btc" | "both";
  advisor1hMode: "pair" | "btc" | "both";
  advisorLongThreshold: number;
  advisorShortThreshold: number;
  advisor1hLongThreshold: number;
  advisor1hShortThreshold: number;
  advisorDivergenceAgeBars: number;
  advisor1hDivergenceAgeBars: number;
  advisorVwapExtremePct: number;
  advisorRsiExtreme: number;
  advisorStrongWeight: number;
  advisorWeakWeight: number;
  advisorMacdEnabled: boolean;
  advisorMacdWeight: number;
  advisorMacdFast: number;
  advisorMacdSlow: number;
  advisorMacdSignal: number;
  advisor1hMacdWeight: number;
  advisorStochRsiEnabled: boolean;
  advisorStochRsiRsiPeriod: number;
  advisorStochRsiStochPeriod: number;
  advisorStochRsiKSmooth: number;
  advisorStochRsiDSmooth: number;
  advisorStochRsiUseD: boolean;
  advisor1hStochRsiRsiPeriod: number;
  advisor1hStochRsiStochPeriod: number;
  advisorSmartVolEnabled: boolean;
  advisorSmartVolWeight: number;
  advisorSmartVolFast: number;
  advisorSmartVolSlow: number;
  advisorSmartVolSignal: number;
  advisor1hSmartVolWeight: number;
  advisorRsiDivEnabled: boolean;
  advisorRsiDivWeight: number;
  advisorRsiDivFast: number;
  advisorRsiDivSlow: number;
  advisorRsiDivSource: string;
  advisor1hRsiDivWeight: number;
  longTrendGate: boolean;
  shortTrendGate: boolean;
  maxEmaStretchPct: number;
  rsiLongGuard: boolean;
  maxRsiLong: number;
  rsiPullbackMode: "off" | "bonus" | "veto";
  rsiPullbackPeriod: number;
  rsiPullbackLongMin: number;
  rsiPullbackLongMax: number;
  rsiPullbackShortMin: number;
  rsiPullbackShortMax: number;
  spreadWide: number;
  atrSpikeMult: number;
  fundingMode: "off" | "bonus" | "strict";
  shortFlowGate: boolean;
  h4VolClimaxBlock: boolean;
  h4PullbackBigBlock: boolean;
  h4PullbackDeadBlock: boolean;
  rsiHeatMax: number;
  btcRegimeEnabled: boolean;
  btcRegimeDownBlock: boolean;
  btcRegimeLongSlopeMin: number;
  htfGateLong: boolean;
  htfGateShort: boolean;
  htfLongEma: number;
  htfShortEma: number;
  htfTf: "1h" | "4h";
  chopGateEnabled: boolean;
  chopGatePeriod: number;
  chopGateFloor: number;
  chopGateFloorLong: number | null;
  chopGateFloorShort: number | null;
  ubiGateEnabled: boolean;
  ubiLongMax: number;
  longSessions: string[];
  shortSessions: string[];
  blocklist: string[];
};

export type L1Snapshot = {
  imbalance: number;
  flowBias: number;
  flowValid?: boolean;
  spreadPct: number;
  atrPct: number;
  candleRangePct: number;
  vol24h: number;
  fundingRate: number;
  fundingValid: number;
};

export type UniverseBarSeries = {
  closeTimes: readonly number[];
  ema50: readonly number[];
  closes: readonly number[];
};

export type ConfluenceGateContext = {
  coin: string;
  /** Base (signal) timeframe series. Named k15 for historical reasons. */
  k15: readonly Kline[];
  h4: readonly Kline[];
  h1?: readonly Kline[];
  /** Daily series. Only read when the base TF is 4h and the HTF ladder moves to 1D. */
  d1?: readonly Kline[];
  btcH4: readonly Kline[];
  btcH1?: readonly Kline[];
  l1?: L1Snapshot | null;
  /** Resolve the most recent valid L1 snapshot at a closed anchor time. */
  l1At?: (at: number) => L1Snapshot | null;
  universe?: readonly UniverseBarSeries[];
  /** Drives gate labels and the default entry/hold horizons. Defaults to 15m. */
  baseTf?: ConfluenceBaseTf;
  /**
   * Entry/hold horizons. Left unset, they are scaled from the 15m defaults
   * (8h to enter, 24h to hold) so a 1h replay covers the same wall-clock time
   * and the comparison is not confounded by a 4x longer hold.
   */
  exec?: Partial<ConfluenceExecutionConfig>;
};

const LABEL: Record<ConfluenceGateId, string> = {
  advisor_4h_pair: "4H pair advisor",
  advisor_4h_btc: "4H BTC advisor",
  advisor_1h_pair: "1H pair advisor",
  advisor_1h_btc: "1H BTC advisor",
  ema_trend: "15m EMA trend",
  ema_stretch: "15m EMA stretch",
  rsi_wick: "15m RSI wick",
  rsi_pullback: "15m RSI pullback",
  spread: "spread",
  atr_spike: "ATR spike",
  volume_24h: "24h volume",
  funding: "funding",
  short_flow: "short flow",
  h4_volume_climax: "4H volume climax",
  h4_pullback_big: "4H big pullback",
  h4_pullback_dead: "4H dead pullback",
  rsi_heat: "RSI heat",
  btc_regime_side: "BTC regime side",
  btc_regime_down: "BTC down-block",
  btc_long_slope: "BTC long slope",
  htf_ema_4h: "HTF EMA",
  chop_4h: "4H chop",
  ubi: "UBI",
  session: "session",
  blocklist: "blocklist",
};

export const CONFLUENCE_GATE_IDS = Object.keys(LABEL) as ConfluenceGateId[];

/** Display label for a gate, re-labelled for the timeframes in use. */
export function confluenceGateLabel(
  id: ConfluenceGateId,
  baseTf: ConfluenceBaseTf = "15m",
  htfTf: "1h" | "4h" | "1d" = "4h",
): string {
  const label = LABEL[id];
  const withBase = baseTf === "15m" ? label : label.replace("15m ", `${baseTf} `);
  if (id === "htf_ema_4h" && htfTf !== "4h") return withBase.replace("HTF EMA", `HTF EMA (${htfTf.toUpperCase()})`);
  return withBase;
}

/** The 8h-entry / 24h-hold defaults rescaled to the base timeframe. */
export function confluenceExecConfig(baseTf: ConfluenceBaseTf = "15m"): Partial<ConfluenceExecutionConfig> {
  const scale = CONFLUENCE_BASE_TF_MINUTES["15m"] / CONFLUENCE_BASE_TF_MINUTES[baseTf];
  return { maxEntryBars: Math.max(1, Math.round(32 * scale)), maxHoldBars: Math.max(1, Math.round(96 * scale)) };
}

function decision(
  id: ConfluenceGateId,
  state: ConfluenceGateState,
  reason: string,
  detail?: ConfluenceGateDecision["detail"],
): ConfluenceGateDecision {
  return { id, state, label: LABEL[id], reason, ...(detail ? { detail } : {}) };
}

function prefixAt<T extends { closeTime: number }>(bars: readonly T[], at: number): T[] {
  let lo = 0;
  let hi = bars.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.closeTime <= at) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return idx < 0 ? [] : bars.slice(0, idx + 1);
}

function currentIndexAt<T extends { closeTime: number }>(bars: readonly T[], at: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.closeTime <= at) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return idx;
}

function unavailableDecision(id: ConfluenceGateId, reason: string): ConfluenceGateDecision {
  return decision(id, "unavailable", reason);
}

function disabledDecision(id: ConfluenceGateId, reason = "disabled in Layer 2 config"): ConfluenceGateDecision {
  return decision(id, "disabled", reason);
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function advisorConfig(cfg: ConfluenceGateConfig, tf: "4h" | "1h"): AdvisorConfig {
  const oneHour = tf === "1h";
  return {
    advisorEnabled: true,
    advisorVetoThreshold: 2,
    advisorLongThreshold: oneHour ? cfg.advisor1hLongThreshold : cfg.advisorLongThreshold,
    advisorShortThreshold: oneHour ? cfg.advisor1hShortThreshold : cfg.advisorShortThreshold,
    advisorDivergenceAgeBars: oneHour ? cfg.advisor1hDivergenceAgeBars : cfg.advisorDivergenceAgeBars,
    advisorVwapExtremePct: cfg.advisorVwapExtremePct,
    advisorRsiExtreme: cfg.advisorRsiExtreme,
    advisorStrongWeight: cfg.advisorStrongWeight,
    advisorWeakWeight: cfg.advisorWeakWeight,
    advisorMacdEnabled: cfg.advisorMacdEnabled,
    advisorMacdWeight: oneHour ? cfg.advisor1hMacdWeight : cfg.advisorMacdWeight,
    advisorMacdFast: cfg.advisorMacdFast,
    advisorMacdSlow: cfg.advisorMacdSlow,
    advisorMacdSignal: cfg.advisorMacdSignal,
    advisorSmartVolEnabled: cfg.advisorSmartVolEnabled,
    advisorSmartVolWeight: oneHour ? cfg.advisor1hSmartVolWeight : cfg.advisorSmartVolWeight,
    advisorSmartVolFast: cfg.advisorSmartVolFast,
    advisorSmartVolSlow: cfg.advisorSmartVolSlow,
    advisorSmartVolSignal: cfg.advisorSmartVolSignal,
    advisorRsiDivEnabled: cfg.advisorRsiDivEnabled,
    advisorRsiDivWeight: oneHour ? cfg.advisor1hRsiDivWeight : cfg.advisorRsiDivWeight,
    advisorRsiDivFast: cfg.advisorRsiDivFast,
    advisorRsiDivSlow: cfg.advisorRsiDivSlow,
    advisorRsiDivSource: cfg.advisorRsiDivSource as any,
    advisorStochRsiEnabled: cfg.advisorStochRsiEnabled,
    advisorStochRsiRsiPeriod: oneHour ? cfg.advisor1hStochRsiRsiPeriod : cfg.advisorStochRsiRsiPeriod,
    advisorStochRsiStochPeriod: oneHour ? cfg.advisor1hStochRsiStochPeriod : cfg.advisorStochRsiStochPeriod,
    advisorStochRsiKSmooth: cfg.advisorStochRsiKSmooth,
    advisorStochRsiDSmooth: cfg.advisorStochRsiDSmooth,
    advisorStochRsiUseD: cfg.advisorStochRsiUseD,
    advisorTfLabel: tf === "4h" ? "4H" : "1H",
  };
}

function sideState(state: AdvisorPairState | undefined, side: ConfluenceDirection) {
  return side === "long" ? state?.long : state?.short;
}

function advisorGate(
  id: ConfluenceGateId,
  pair: AdvisorPairState | undefined,
  btc: AdvisorPairState | undefined,
  side: ConfluenceDirection,
  threshold: number,
  mode: "pair" | "btc" | "both",
): ConfluenceGateDecision {
  const usePair = mode === "pair" || mode === "both";
  const useBtc = mode === "btc" || mode === "both";
  if ((usePair && !pair) || (useBtc && !btc)) {
    return unavailableDecision(id, "insufficient closed 4H/1H history");
  }
  const pairSide = usePair ? sideState(pair, side) : undefined;
  const btcSide = useBtc ? sideState(btc, side) : undefined;
  const pairVeto = pairSide?.status === "veto" && pairSide.votes >= threshold;
  const btcVeto = btcSide?.status === "veto" && btcSide.votes >= threshold;
  const reasons = [
    ...(pairVeto ? pairSide!.reasons.map((r) => `pair: ${r}`) : []),
    ...(btcVeto ? btcSide!.reasons.map((r) => `BTC: ${r}`) : []),
  ];
  if (reasons.length > 0) {
    return decision(id, "block", reasons.join("; "), {
      threshold,
      pairVotes: pairSide?.votes ?? null,
      btcVotes: btcSide?.votes ?? null,
    });
  }
  return decision(id, "pass", "advisor allows entry", {
    threshold,
    pairVotes: pairSide?.votes ?? null,
    btcVotes: btcSide?.votes ?? null,
  });
}

function btcRegimeAt(btcH4: readonly Kline[], at: number): BtcRegime | undefined {
  const prefix = prefixAt(btcH4, at);
  // btcRegimeFromKlines deliberately reads length - 2. Append one neutral
  // slot so the newest CLOSED bar is the read, matching the live adapter.
  if (prefix.length < 2) return undefined;
  const last = prefix[prefix.length - 1]!;
  const padded = [
    ...prefix,
    { ...last, openTime: last.closeTime, closeTime: last.closeTime + 1, isClosed: false },
  ];
  const closes = padded.map((k) => k.close);
  if (closes.length < 75 + 18 + 2) return undefined;
  const e = emaSmaSeeded(closes, 75);
  const i = closes.length - 2;
  const now = e[i];
  const before = e[i - 18];
  if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
  const slopePct = (100 * (now - before)) / before;
  const regime = slopePct > 0.5 ? "up" : slopePct < -0.5 ? "down" : "chop";
  return { ema: now, slopePct, regime };
}

function h4QualityShadow(prefix: readonly Kline[], at: number): H4Shadow | null {
  return h4ShadowFromKlines(prefix, at);
}

function htf4hAt(prefix: readonly Kline[], period: number, side: ConfluenceDirection, tf: "1h" | "4h") {
  const closes = prefix.slice(tf === "4h" ? -240 : -60).map((k) => k.close);
  if (tf === "1h") {
    const verdict = htfTrendFromCloses(closes, period);
    return verdict ? { verdict, raw: htfTrendRawFromCloses(closes, period)! } : undefined;
  }
  const e = emaSmaSeeded(closes, period);
  const ema = e[e.length - 1];
  const close = closes[closes.length - 1];
  if (!Number.isFinite(ema) || close == null) return undefined;
  const verdict = ema > close ? "down" : ema < close ? "up" : "flat";
  return { verdict, raw: { ema, close } };
}

function rsiDecision(
  id: ConfluenceGateId,
  value: number | null,
  side: ConfluenceDirection,
  min: number,
  max: number,
): ConfluenceGateDecision {
  if (value == null) return unavailableDecision(id, "RSI warm-up incomplete");
  const inBand = value >= min && value <= max;
  return inBand
    ? decision(id, "pass", `RSI ${value.toFixed(1)} in band`, { rsi: value })
    : decision(id, "block", `RSI ${value.toFixed(1)} outside band`, { rsi: value });
}

/**
 * Evaluate every shipped Layer 2 entry gate on one closed confluence anchor.
 * Missing live-only data is explicit (`unavailable`) and never silently becomes
 * a numeric zero. `enabled` is a per-variant switch used for single-gate A/B
 * replays; the combined run enables the stored Layer 2 configuration.
 */
export function evaluateConfluenceGates(input: {
  signal: ConfluenceSignal;
  context: ConfluenceGateContext;
  cfg: ConfluenceGateConfig;
  enabled?: ReadonlySet<ConfluenceGateId>;
  requireAvailable?: boolean;
}): ConfluenceGateEvaluation {
  const { signal, context, cfg } = input;
  const enabled = input.enabled ?? new Set(CONFLUENCE_GATE_IDS);
  const baseTf = context.baseTf ?? "15m";
  // On a 4H base the "4H" rung of the ladder IS the entry timeframe, so the
  // HTF gates have to move up to 1D or they stop being HTF gates at all.
  const htfTf: "1h" | "4h" | "1d" = baseTf === "4h" ? "1d" : cfg.htfTf;
  const side = signal.direction as ConfluenceDirection;
  const at = signal.anchorCloseTime;
  const decisions = {} as Record<ConfluenceGateId, ConfluenceGateDecision>;
  const k15 = prefixAt(context.k15, at);
  const h4 = prefixAt(context.h4, at);
  const h1 = context.h1 ? prefixAt(context.h1, at) : [];
  const btcH4 = prefixAt(context.btcH4, at);
  const btcH1 = context.btcH1 ? prefixAt(context.btcH1, at) : [];
  const close = k15[k15.length - 1]?.close ?? 0;
  const closes = k15.map((k) => k.close);
  const l1 = context.l1At ? context.l1At(at) : context.l1 ?? null;

  const put = (id: ConfluenceGateId, value: ConfluenceGateDecision) => {
    const gated = enabled.has(id) ? value : disabledDecision(id, "not selected for this variant");
    decisions[id] = { ...gated, label: confluenceGateLabel(id, baseTf, htfTf) };
  };

  const cfg4 = advisorConfig(cfg, "4h");
  const cfg1 = advisorConfig(cfg, "1h");
  const advisor4Pair = evaluateAdvisor(h4 as any, cfg4);
  const advisor4Btc = evaluateAdvisor(btcH4 as any, cfg4);
  const advisor1Pair = evaluateAdvisor(h1 as any, cfg1);
  const advisor1Btc = evaluateAdvisor(btcH1 as any, cfg1);
  const longThreshold = side === "long" ? cfg.advisorLongThreshold : cfg.advisorShortThreshold;
  const shortThreshold1h = side === "long" ? cfg.advisor1hLongThreshold : cfg.advisor1hShortThreshold;
  put("advisor_4h_pair", advisorGate("advisor_4h_pair", advisor4Pair, advisor4Btc, side, longThreshold, cfg.advisorMode));
  put("advisor_4h_btc", advisorGate("advisor_4h_btc", undefined, advisor4Btc, side, longThreshold, "btc"));
  put("advisor_1h_pair", advisorGate("advisor_1h_pair", advisor1Pair, advisor1Btc, side, shortThreshold1h, cfg.advisor1hMode));
  put("advisor_1h_btc", advisorGate("advisor_1h_btc", undefined, advisor1Btc, side, shortThreshold1h, "btc"));

  const emaFast = ema(closes, cfg.emaFast ?? 7);
  const emaSlow = ema(closes, cfg.emaSlow ?? 30);
  const fast = emaFast[emaFast.length - 1];
  const slow = emaSlow[emaSlow.length - 1];
  if (!Number.isFinite(fast) || !Number.isFinite(slow) || close <= 0) {
    put("ema_trend", unavailableDecision("ema_trend", "15m EMA warm-up incomplete"));
    put("ema_stretch", unavailableDecision("ema_stretch", "15m EMA warm-up incomplete"));
  } else {
    const trendOk = side === "long" ? fast > slow : fast < slow;
    put("ema_trend", trendOk
      ? decision("ema_trend", "pass", "EMA direction agrees", { emaFast: fast, emaSlow: slow })
      : decision("ema_trend", "block", "EMA direction disagrees", { emaFast: fast, emaSlow: slow }));
    const stretch = side === "long" ? ((close - fast) / fast) * 100 : ((fast - close) / fast) * 100;
    put("ema_stretch", cfg.maxEmaStretchPct > 0 && stretch > cfg.maxEmaStretchPct
      ? decision("ema_stretch", "block", `price stretched ${stretch.toFixed(2)}% beyond fast EMA`, { stretchPct: stretch })
      : decision("ema_stretch", "pass", "price stretch is inside the cap", { stretchPct: stretch }));
  }

  const rsi7 = rsi7FromCloses(closes);
  put("rsi_wick", side === "long" && cfg.rsiLongGuard && cfg.maxRsiLong > 0
    ? (rsi7 != null && rsi7 > cfg.maxRsiLong
        ? decision("rsi_wick", "block", `RSI(7) ${rsi7.toFixed(1)} > ${cfg.maxRsiLong}`)
        : rsi7 == null
          ? unavailableDecision("rsi_wick", "RSI warm-up incomplete")
          : decision("rsi_wick", "pass", "RSI wick guard allows entry"))
    : disabledDecision("rsi_wick", "not a gate for this side/config"));
  if (cfg.rsiPullbackMode === "veto") {
    const value = wilderRsi(closes, cfg.rsiPullbackPeriod);
    put("rsi_pullback", side === "long"
      ? rsiDecision("rsi_pullback", value, side, cfg.rsiPullbackLongMin, cfg.rsiPullbackLongMax)
      : rsiDecision("rsi_pullback", value, side, cfg.rsiPullbackShortMin, cfg.rsiPullbackShortMax));
  } else put("rsi_pullback", disabledDecision("rsi_pullback", "RSI pullback mode is not veto"));

  if (!l1 || ![l1.spreadPct, l1.atrPct, l1.candleRangePct, l1.vol24h].every(Number.isFinite)) {
    put("spread", unavailableDecision("spread", "L1 spread snapshot unavailable"));
    put("atr_spike", unavailableDecision("atr_spike", "L1 ATR snapshot unavailable"));
    put("volume_24h", unavailableDecision("volume_24h", "L1 volume snapshot unavailable"));
  } else {
    put("spread", l1.spreadPct > cfg.spreadWide
      ? decision("spread", "block", `spread ${l1.spreadPct.toFixed(3)}% > ${cfg.spreadWide}%`)
      : decision("spread", "pass", "spread is inside the limit", { spreadPct: l1.spreadPct }));
    const ratio = l1.atrPct > 0 ? l1.candleRangePct / l1.atrPct : 0;
    put("atr_spike", l1.atrPct > 0 && ratio > cfg.atrSpikeMult
      ? decision("atr_spike", "block", `candle range ${ratio.toFixed(1)}× ATR`, { ratio })
      : decision("atr_spike", "pass", "ATR spike guard allows entry", { ratio }));
    put("volume_24h", l1.vol24h <= 0
      ? decision("volume_24h", "block", "24h volume is missing/zero")
      : decision("volume_24h", "pass", "24h volume is available", { vol24h: l1.vol24h }));
  }
  const funding = l1 ? resolveFundingRate(l1.fundingRate, l1.fundingValid === 1) : undefined;
  if (cfg.fundingMode === "off") put("funding", disabledDecision("funding", "funding mode is off"));
  else if (funding == null) put("funding", unavailableDecision("funding", "valid funding snapshot unavailable"));
  else {
    const blocked = cfg.fundingMode === "strict" && ((side === "long" && funding > 0) || (side === "short" && funding < 0));
    put("funding", blocked ? decision("funding", "block", `funding disagrees (${funding})`, { funding })
      : decision("funding", "pass", "funding allows entry", { funding }));
  }
  put("short_flow", side === "short" && cfg.shortFlowGate
    ? (l1 && Number.isFinite(l1.flowBias) && l1.flowBias < 0
        ? decision("short_flow", "pass", "sell flow confirmed", { flowBias: l1.flowBias })
        : l1
          ? decision("short_flow", "block", "no sell-flow confirmation", { flowBias: l1.flowBias })
          : unavailableDecision("short_flow", "L1 flow snapshot unavailable"))
    : disabledDecision("short_flow", "not a gate for this side/config"));

  const h4Shadow = h4QualityShadow(h4, at);
  const atrPct = h4Shadow ? atrPctSeries(k15 as any)[k15.length - 1] : undefined;
  const extAtr = Number.isFinite(atrPct) && Number.isFinite(slow)
    ? side === "long" ? ((close - slow) / slow) * 100 / Math.max(atrPct!, 0.04) : ((slow - close) / slow) * 100 / Math.max(atrPct!, 0.04)
    : undefined;
  const quality = h4GateBlocks({
    h4: h4Shadow,
    extAtr: extAtr ?? null,
    rsi7,
    side: side === "long" ? "LONG" : "SHORT",
    cfg: {
      h4VolClimaxBlock: cfg.h4VolClimaxBlock,
      h4PullbackBigBlock: cfg.h4PullbackBigBlock,
      h4PullbackDeadBlock: cfg.h4PullbackDeadBlock,
      rsiHeatMax: cfg.rsiHeatMax,
    },
  });
  const extAtrForDetail = extAtr ?? null;
  if (!h4Shadow || extAtrForDetail == null || rsi7 == null) {
    put("h4_volume_climax", unavailableDecision("h4_volume_climax", "4H quality inputs unavailable"));
    put("h4_pullback_big", unavailableDecision("h4_pullback_big", "4H quality inputs unavailable"));
    put("h4_pullback_dead", unavailableDecision("h4_pullback_dead", "4H quality inputs unavailable"));
    put("rsi_heat", unavailableDecision("rsi_heat", "4H/RSI quality inputs unavailable"));
  } else {
    put("h4_volume_climax", cfg.h4VolClimaxBlock
      ? decision("h4_volume_climax", h4Shadow.volLog2 >= 2 ? "block" : "pass", h4Shadow.volLog2 >= 2 ? "4H volume climax" : "volume is not in climax", { volLog2: h4Shadow.volLog2 })
      : disabledDecision("h4_volume_climax"));
    const pullback = extAtrForDetail < 0.55;
    put("h4_pullback_big", cfg.h4PullbackBigBlock
      ? decision("h4_pullback_big", pullback && h4Shadow.rangePct >= 4 ? "block" : "pass", pullback && h4Shadow.rangePct >= 4 ? "large 4H candle before pullback" : "big-pullback gate allows entry", { rangePct: h4Shadow.rangePct, extAtr: extAtrForDetail })
      : disabledDecision("h4_pullback_big"));
    put("h4_pullback_dead", cfg.h4PullbackDeadBlock
      ? decision("h4_pullback_dead", pullback && h4Shadow.rangePct < 1 ? "block" : "pass", pullback && h4Shadow.rangePct < 1 ? "dead 4H candle before pullback" : "dead-pullback gate allows entry", { rangePct: h4Shadow.rangePct, extAtr: extAtrForDetail })
      : disabledDecision("h4_pullback_dead"));
    const aligned = side === "long" ? rsi7 : 100 - rsi7;
    put("rsi_heat", cfg.rsiHeatMax > 0 && aligned >= cfg.rsiHeatMax
      ? decision("rsi_heat", "block", `side-aligned RSI ${aligned.toFixed(1)} >= ${cfg.rsiHeatMax}`, { alignedRsi: aligned })
      : decision("rsi_heat", "pass", "RSI heat is below the cap", { alignedRsi: aligned }));
  }
  void quality;

  const regime = btcRegimeAt(btcH4, at);
  put("btc_regime_side", !cfg.btcRegimeEnabled
    ? disabledDecision("btc_regime_side")
    : !regime ? unavailableDecision("btc_regime_side", "BTC 4H regime unavailable")
      : btcRegimeBlocks(regime.regime, side === "long" ? "LONG" : "SHORT")
        ? decision("btc_regime_side", "block", `BTC regime ${regime.regime}`, { regime: regime.regime, slopePct: regime.slopePct })
        : decision("btc_regime_side", "pass", `BTC regime ${regime.regime}`, { regime: regime.regime, slopePct: regime.slopePct }));
  put("btc_regime_down", !cfg.btcRegimeDownBlock
    ? disabledDecision("btc_regime_down")
    : !regime ? unavailableDecision("btc_regime_down", "BTC 4H regime unavailable")
      : btcRegimeDownBlocks(regime.regime)
        ? decision("btc_regime_down", "block", "BTC regime is down; both sides blocked", { regime: regime.regime, slopePct: regime.slopePct })
        : decision("btc_regime_down", "pass", "BTC regime is not down", { regime: regime.regime, slopePct: regime.slopePct }));
  const slope = regime?.slopePct;
  put("btc_long_slope", !(cfg.btcRegimeLongSlopeMin > 0)
    ? disabledDecision("btc_long_slope")
    : side !== "long" ? disabledDecision("btc_long_slope", "not a LONG gate")
      : slope == null ? unavailableDecision("btc_long_slope", "BTC slope unavailable")
        : slope < cfg.btcRegimeLongSlopeMin
          ? decision("btc_long_slope", "block", `BTC slope ${slope.toFixed(2)}% < ${cfg.btcRegimeLongSlopeMin}%`, { slopePct: slope })
          : decision("btc_long_slope", "pass", "BTC long slope is sufficient", { slopePct: slope }));

  const htfPeriod = side === "long" ? cfg.htfLongEma : cfg.htfShortEma;
  const htfSource = htfTf === "1h" ? h1 : htfTf === "1d" ? (context.d1 ?? []) : h4;
  const htf = htf4hAt(htfSource, htfPeriod, side, htfTf === "1d" ? "4h" : htfTf);
  const htfBlock = htf?.verdict === (side === "long" ? "down" : "up");
  put("htf_ema_4h", !(side === "long" ? cfg.htfGateLong : cfg.htfGateShort)
    ? disabledDecision("htf_ema_4h")
    : !htf ? unavailableDecision("htf_ema_4h", "HTF EMA unavailable")
      : htfBlock ? decision("htf_ema_4h", "block", `HTF ${htfTf.toUpperCase()} EMA ${htfPeriod} disagrees`, { verdict: htf.verdict, ema: htf.raw.ema, close: htf.raw.close })
        : decision("htf_ema_4h", "pass", `HTF ${htfTf.toUpperCase()} EMA ${htfPeriod} agrees`, { verdict: htf.verdict, ema: htf.raw.ema, close: htf.raw.close }));

  const chop = chopGateVerdict(h4.map((k) => k.close), {
    chopGateEnabled: cfg.chopGateEnabled,
    chopGatePeriod: cfg.chopGatePeriod,
    chopGateFloor: cfg.chopGateFloor,
    chopGateFloorLong: cfg.chopGateFloorLong,
    chopGateFloorShort: cfg.chopGateFloorShort,
  }, side === "long" ? "LONG" : "SHORT");
  put("chop_4h", !cfg.chopGateEnabled
    ? disabledDecision("chop_4h")
    : h4.length < cfg.chopGatePeriod + 1 ? unavailableDecision("chop_4h", "4H chop history unavailable")
      : decision("chop_4h", chop.blocked ? "block" : "pass", chop.blocked ? "4H efficiency ratio below floor" : "4H efficiency ratio is acceptable", { er: chop.er ?? null, floor: chop.floor }));

  const ubi = context.universe ? computeUbi(context.universe, at) : null;
  put("ubi", !cfg.ubiGateEnabled
    ? disabledDecision("ubi")
    : !ubi ? unavailableDecision("ubi", "UBI unavailable")
      : (() => {
          const reason = ubiGateBlocks({ ubi, side: side === "long" ? "LONG" : "SHORT", cfg: { ubiGateEnabled: true, ubiLongMax: cfg.ubiLongMax } });
          return reason ? decision("ubi", "block", reason, { value: ubi.value, pairs: ubi.pairs }) : decision("ubi", "pass", "UBI allows entry", { value: ubi.value, pairs: ubi.pairs });
        })());

  const allowedSessions = side === "long" ? cfg.longSessions : cfg.shortSessions;
  const session = sessionOf(at);
  put("session", allowedSessions.length === 0
    ? decision("session", "pass", "session unrestricted", { session })
    : allowedSessions.includes(session)
      ? decision("session", "pass", "session allowed", { session })
      : decision("session", "block", `session ${session} is blocked`, { session }));
  put("blocklist", cfg.blocklist.includes(context.coin)
    ? decision("blocklist", "block", `${context.coin} is on the Layer 2 blocklist`)
    : decision("blocklist", "pass", "pair is not blocklisted"));

  const shadowTags = [
    ...(ubi ? ubiShadowTags(ubi, side === "long" ? "LONG" : "SHORT") : []),
  ];
  const lsi = context.universe ? computeLockstep(context.universe, at, 16) : null;
  if (lsi) shadowTags.push(...lockstepShadowTags(lsi, side === "long" ? "LONG" : "SHORT"));
  const lsi3h = context.universe ? computeLockstep(context.universe, at, 12) : null;
  if (lsi3h) shadowTags.push(...lockstep3hShadowTags(lsi3h, side === "long" ? "LONG" : "SHORT"));

  const blocked = CONFLUENCE_GATE_IDS.filter((id) => decisions[id]?.state === "block");
  const unavailable = CONFLUENCE_GATE_IDS.filter((id) => decisions[id]?.state === "unavailable");
  return { decisions, blocked, unavailable, shadowTags, advisor4hPair: advisor4Pair, advisor4hBtc: advisor4Btc, advisor1hPair: advisor1Pair, advisor1hBtc: advisor1Btc, htf4h: htf?.verdict as "up" | "down" | "flat" | undefined, btcRegime: regime?.regime, ubi };
}

export type ConfluenceGateTrade = {
  coin: string;
  signal: ConfluenceSignal;
  plan: PaperTradePlan;
  entryTime: number;
  exitTime: number;
  grossR: number;
  feesR: number;
  netR: number;
  reason: string;
};

export function simulateConfluenceGateVariant(input: {
  signals: readonly ConfluenceSignal[];
  k15: readonly Kline[];
  fwms: readonly any[];
  context: ConfluenceGateContext;
  cfg: ConfluenceGateConfig;
  enabled?: ReadonlySet<ConfluenceGateId>;
  requireAvailable?: boolean;
  /** Reuse one all-gates evaluation per signal across many A/B variants. */
  evaluationsByAnchor?: ReadonlyMap<number, ConfluenceGateEvaluation>;
}): { trades: ConfluenceGateTrade[]; evaluations: Array<{ signal: ConfluenceSignal; evaluation: ConfluenceGateEvaluation }> } {
  const { signals, k15, fwms, context, cfg } = input;
  const enabled = input.enabled ?? new Set(CONFLUENCE_GATE_IDS);
  const requireAvailable = input.requireAvailable ?? true;
  const evaluations: Array<{ signal: ConfluenceSignal; evaluation: ConfluenceGateEvaluation }> = [];
  const trades: ConfluenceGateTrade[] = [];
  let occupiedUntil = -1;
  for (const signal of signals) {
    if (!signal.tradeEligible || signal.direction === "none") continue;
    const cached = input.evaluationsByAnchor?.get(signal.anchorOpenTime);
    // The raw baseline has no gates to evaluate. This keeps the baseline
    // independent of advisor warm-up/data availability and avoids doing the
    // expensive indicator pass once per signal for an empty variant.
    const evaluation = cached ?? (enabled.size === 0
      ? undefined
      : evaluateConfluenceGates({ signal, context, cfg, enabled: new Set(CONFLUENCE_GATE_IDS) }));
    if (evaluation) evaluations.push({ signal, evaluation });
    const blocked = evaluation ? evaluation.blocked.filter((id) => enabled.has(id)) : [];
    const unavailable = evaluation ? evaluation.unavailable.filter((id) => enabled.has(id)) : [];
    if (blocked.length > 0 || (requireAvailable && unavailable.length > 0) || signal.anchorIndex <= occupiedUntil) continue;
    const planned = planConfluenceTrade(signal, k15, fwms, context.exec ?? {});
    if (planned.status !== "ready" || !planned.plan) continue;
    const outcome = simulateConfluenceTrade(planned.plan, k15, context.exec ?? {});
    if (!outcome || outcome.status !== "closed") continue;
    trades.push({
      coin: context.coin,
      signal,
      plan: planned.plan,
      entryTime: outcome.entryTime,
      exitTime: outcome.exitTime!,
      grossR: outcome.grossR!,
      feesR: outcome.feesR!,
      netR: outcome.netR!,
      reason: outcome.reason!,
    });
    occupiedUntil = outcome.exitIndex!;
  }
  return { trades, evaluations };
}

export function confluenceGateStats(trades: readonly { netR: number; grossR: number; feesR: number }[]) {
  let netR = 0, grossR = 0, feesR = 0, peak = 0, maxDrawdownR = 0, wins = 0;
  for (const t of trades) {
    netR += t.netR; grossR += t.grossR; feesR += t.feesR;
    if (t.netR > 0) wins++;
    peak = Math.max(peak, netR);
    maxDrawdownR = Math.max(maxDrawdownR, peak - netR);
  }
  const positive = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const negative = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
  return { trades: trades.length, wins, winRate: trades.length ? wins / trades.length : 0, netR, grossR, feesR, profitFactor: negative > 0 ? positive / negative : positive > 0 ? Infinity : 0, maxDrawdownR };
}

/** Two-sided standard-normal tail probability (Abramowitz & Stegun 26.2.17). */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - p : p;
}

/**
 * Is this book distinguishable from zero, or just a short losing streak that
 * happens to end positive?
 *
 * Ranking gate variants by net R alone is how a 21-trade +1.8R book gets
 * mistaken for an edge. The 95% interval is on TOTAL R, so it answers the
 * question that matters: could the true result plausibly have been a loss?
 * Normal approximation rather than t — these samples are far too small for a
 * t quantile to be meaningful, and this is only ever read as
 * "separated from zero" or "not".
 */
export function confluenceGateSignificance(trades: readonly { netR: number }[]) {
  const n = trades.length;
  if (n === 0) return { n: 0, meanR: 0, sdR: 0, seR: 0, tStat: 0, pValue: 1, degenerateSd: true, ci95LowR: 0, ci95HighR: 0 };
  const sum = trades.reduce((s, t) => s + t.netR, 0);
  const meanR = sum / n;
  const sdR = n > 1 ? Math.sqrt(trades.reduce((s, t) => s + (t.netR - meanR) ** 2, 0) / (n - 1)) : 0;
  const seR = sdR / Math.sqrt(n);
  const tStat = seR > 0 ? meanR / seR : 0;
  const margin = 1.96 * sdR * Math.sqrt(n);
  // sdR === 0 means the variance estimate is degenerate, not that the book is
  // certain. A zero-width interval would otherwise read as the strongest
  // possible result in the report, so it is flagged and never claims
  // significance.
  const degenerateSd = sdR === 0;
  return {
    n,
    meanR,
    sdR,
    seR,
    tStat,
    pValue: degenerateSd ? 1 : Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(tStat))))),
    degenerateSd,
    ci95LowR: sum - margin,
    ci95HighR: sum + margin,
  };
}

export function advisorFamilySignals(state: AdvisorPairState | undefined, cfg: ConfluenceGateConfig): Array<{ id: string; side: ConfluenceDirection; weight: number; reason: string }> {
  if (!state) return [];
  const w = advisorSignalWeights({ advisorStrongWeight: cfg.advisorStrongWeight, advisorWeakWeight: cfg.advisorWeakWeight, advisorMacdWeight: cfg.advisorMacdWeight, advisorSmartVolWeight: cfg.advisorSmartVolWeight, advisorRsiDivWeight: cfg.advisorRsiDivWeight });
  const out: Array<{ id: string; side: ConfluenceDirection; weight: number; reason: string }> = [];
  const add = (id: string, side: ConfluenceDirection, active: boolean, weight: number, reason: string) => { if (active) out.push({ id, side, weight, reason }); };
  add("stoch-rsi", "long", state.rsiBear, w.rsiBear, "StochRSI bearish divergence");
  add("stoch-rsi", "short", state.rsiBull, w.rsiBull, "StochRSI bullish divergence");
  add("obv", "long", state.obvBear, w.obvBear, "OBV bearish divergence");
  add("obv", "short", state.obvBull, w.obvBull, "OBV bullish divergence");
  add("ad-line", "long", state.adBear, w.adBear, "A/D bearish divergence");
  add("ad-line", "short", state.adBull, w.adBull, "A/D bullish divergence");
  add("cmf", "long", state.cmfBear, w.cmfBear, "CMF bearish divergence");
  add("cmf", "short", state.cmfBull, w.cmfBull, "CMF bullish divergence");
  add("vwap-exhaustion", "long", state.vwapExhaustLong, w.vwapExhaustLong, "VWAP exhaustion");
  add("vwap-exhaustion", "short", state.vwapExhaustShort, w.vwapExhaustShort, "VWAP exhaustion");
  add("thin-zone", "long", state.thinZoneLong, w.thinZoneLong, "thin-volume zone");
  add("thin-zone", "short", state.thinZoneShort, w.thinZoneShort, "thin-volume zone");
  add("macd-divergence", "long", state.macdBearDiv, w.macdBearDiv, "MACD bearish divergence");
  add("macd-divergence", "short", state.macdBullDiv, w.macdBullDiv, "MACD bullish divergence");
  add("macd-histogram", "long", state.histXDown, w.histXDown, "MACD histogram downside flip");
  add("macd-histogram", "short", state.histXUp, w.histXUp, "MACD histogram upside flip");
  add("smart-volume-macd", "long", state.smartVolXDown, w.smartVolXDown, "smart-volume MACD downside flip");
  add("smart-volume-macd", "short", state.smartVolXUp, w.smartVolXUp, "smart-volume MACD upside flip");
  add("rsi-divergence", "long", state.rsiDivBearDiv || state.rsiDivXDown, w.rsiDivBearDiv, "RSI differential bearish signal");
  add("rsi-divergence", "short", state.rsiDivBullDiv || state.rsiDivXUp, w.rsiDivBullDiv, "RSI differential bullish signal");
  return out;
}
