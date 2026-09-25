import { nvctNetVolume, type NvctCandle } from "./nvct";

export type FwmsBias = "up" | "down" | "none";
export type FwmsEvent = "BOS_bull" | "BOS_bear" | "CHoCH_bull" | "CHoCH_bear";
export type FwmsClassification =
  | "high_conviction_break"
  | "contradicted_break"
  | "weak_break"
  | "weak_contradiction";

export type FwmsConfig = {
  lookback: number;
  volPeriod: number;
  highThreshold: number;
  useSqrtRelVol: boolean;
};

export const FWMS_DEFAULTS: FwmsConfig = {
  lookback: 2,
  volPeriod: 20,
  highThreshold: 1.5,
  useSqrtRelVol: false,
};

export type FwmsSwing = {
  price: number;
  index: number;
  openTime?: number;
};

export type FwmsPoint = {
  index: number;
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  D: number;
  bias: FwmsBias;
  RSH: FwmsSwing | null;
  RSL: FwmsSwing | null;
  event: FwmsEvent | null;
  eventIndex: number | null;
  brokenLevel: number | null;
  classification: FwmsClassification | null;
  weight: number;
  relVol: number;
  zDelta: number;
  isSweep: boolean;
  sweepSide: "high" | "low" | null;
  sweepThrough: FwmsEvent | null;
};

export type FwmsCandle = NvctCandle & {
  openTime: number;
  closeTime: number;
  delta?: number;
};

function isBull(event: FwmsEvent): boolean {
  return event === "BOS_bull" || event === "CHoCH_bull";
}

function makeEvent(bias: FwmsBias, bull: boolean): FwmsEvent {
  if (bull) return bias === "down" ? "CHoCH_bull" : "BOS_bull";
  return bias === "up" ? "CHoCH_bear" : "BOS_bear";
}

function rollingMean(values: readonly number[], end: number, period: number): number {
  if (end < 0 || values.length === 0) return 0;
  const start = Math.max(0, end - period + 1);
  let sum = 0;
  for (let i = start; i <= end; i++) sum += values[i] ?? 0;
  return sum / (end - start + 1);
}

function classify(weight: number, highThreshold: number): FwmsClassification {
  if (weight >= highThreshold) return "high_conviction_break";
  if (weight <= -highThreshold) return "contradicted_break";
  if (weight < 0) return "weak_contradiction";
  return "weak_break";
}

function validConfig(config: FwmsConfig): FwmsConfig {
  const lookback = Number.isInteger(config.lookback) && config.lookback > 0 ? config.lookback : 2;
  const volPeriod = Number.isInteger(config.volPeriod) && config.volPeriod > 0 ? config.volPeriod : 20;
  const highThreshold = Number.isFinite(config.highThreshold) && config.highThreshold > 0
    ? config.highThreshold
    : 1.5;
  return { lookback, volPeriod, highThreshold, useSqrtRelVol: config.useSqrtRelVol };
}

/**
 * Flow-Weighted Market Structure, evaluated oldest → newest on closed candles.
 * A pivot at p is confirmable only at p + lookback, so every structural level
 * used by bar i was known before bar i began. No future leakage, randomness,
 * wall-clock reads, or I/O.
 */
export function computeFwmsSeries(
  candles: readonly FwmsCandle[],
  config: FwmsConfig = FWMS_DEFAULTS,
): FwmsPoint[] {
  const cfg = validConfig(config);
  const out = new Array<FwmsPoint>(candles.length);
  const D = candles.map((c) => nvctNetVolume(c));
  const absD = D.map((d) => Math.abs(d));
  const volumes = candles.map((c) => c.volume);
  let bias: FwmsBias = "none";
  let rsh: FwmsSwing | null = null;
  let rsl: FwmsSwing | null = null;

  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i]!;
    const pivot = i - cfg.lookback;
    if (pivot >= 0) {
      const center = candles[pivot]!;
      let isHigh = true;
      let isLow = true;
      for (let j = 1; j <= cfg.lookback; j++) {
        if (center.high <= candles[pivot - j]!.high || center.high <= candles[pivot + j]!.high) isHigh = false;
        if (center.low >= candles[pivot - j]!.low || center.low >= candles[pivot + j]!.low) isLow = false;
      }
      // Equal prices keep the more recent confirmed pivot.
      if (isHigh && (!rsh || pivot >= rsh.index)) {
        rsh = { price: center.high, index: pivot, openTime: center.openTime };
      }
      if (isLow && (!rsl || pivot >= rsl.index)) {
        rsl = { price: center.low, index: pivot, openTime: center.openTime };
      }
    }

    const sweepHigh = rsh != null && candle.high > rsh.price && candle.close < rsh.price;
    const sweepLow = rsl != null && candle.low < rsl.price && candle.close > rsl.price;
    const highPenetration = sweepHigh && rsh ? candle.high - rsh.price : -Infinity;
    const lowPenetration = sweepLow && rsl ? rsl.price - candle.low : -Infinity;
    const sweepSide = highPenetration >= lowPenetration ? "high" : "low";
    const isSweep = sweepHigh || sweepLow;

    const bullBreak = rsh != null && candle.close > rsh.price;
    const bearBreak = rsl != null && candle.close < rsl.price;
    let event: FwmsEvent | null = null;
    let brokenLevel: number | null = null;
    let sweepThrough: FwmsEvent | null = null;

    if (bullBreak && bearBreak && rsh && rsl) {
      const bullDistance = Math.abs(candle.open - rsh.price);
      const bearDistance = Math.abs(candle.open - rsl.price);
      const bullWins = bullDistance <= bearDistance;
      event = makeEvent(bias, bullWins);
      brokenLevel = bullWins ? rsh.price : rsl.price;
      sweepThrough = makeEvent(bias, !bullWins);
    } else if (bullBreak && rsh) {
      event = makeEvent(bias, true);
      brokenLevel = rsh.price;
    } else if (bearBreak && rsl) {
      event = makeEvent(bias, false);
      brokenLevel = rsl.price;
    }

    let relVol = 0;
    let zDelta = 0;
    let weight = 0;
    let classification: FwmsClassification | null = null;
    if (event && i >= cfg.volPeriod) {
      // Relative volume intentionally uses the PRIOR N completed bars. The
      // breaking candle is the numerator, not part of its own baseline.
      const baseline = rollingMean(volumes, i - 1, cfg.volPeriod);
      const absDma = rollingMean(absD, i, cfg.volPeriod);
      relVol = baseline > 0 ? candle.volume / baseline : 0;
      zDelta = absDma > 0 ? D[i]! / absDma : 0;
      const participation = cfg.useSqrtRelVol ? Math.sqrt(Math.max(0, relVol)) : relVol;
      weight = (isBull(event) ? 1 : -1) * participation * zDelta;
      classification = classify(weight, cfg.highThreshold);
      bias = isBull(event) ? "up" : "down";
    }

    out[i] = {
      index: i,
      openTime: candle.openTime,
      closeTime: candle.closeTime,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      D: D[i]!,
      bias,
      RSH: rsh ? { ...rsh } : null,
      RSL: rsl ? { ...rsl } : null,
      event,
      eventIndex: event ? i : null,
      brokenLevel,
      classification,
      weight,
      relVol,
      zDelta,
      isSweep,
      sweepSide: isSweep ? sweepSide : null,
      // A sweep-through records the structurally secondary side of a candle
      // that closed through both retained levels; it is never a trade event.
      sweepThrough: event && bullBreak && bearBreak ? sweepThrough : null,
    };
  }

  return out;
}
