/**
 * VPFR Strategy v2 — modular, parameterized, with all tuning levers exposed.
 *
 * Improvements over v1:
 *   1. HTF trend filter (4H EMA slope from 15m data)
 *   2. Session-based profile (rolling N-bar window, configurable)
 *   3. Recency weighting for volume distribution
 *   4. Double-close confirmation (prevents whipsaws)
 *   5. ATR-based stops (scales with volatility)
 *   6. Minimum R:R filter
 *   7. LVN (low-volume node) detection
 *   8. POC distance filter
 */

// ---------- Types ----------

export interface VPFRCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ProfileBin {
  priceLow: number;
  priceHigh: number;
  volume: number;
}

export interface VolumeProfile {
  bins: ProfileBin[];
  poc: number;
  vah: number;
  val: number;
  rangeHigh: number;
  rangeLow: number;
  lvns: number[]; // indices of low-volume nodes
}

export type VPFRSignalType =
  | "REVERSION_LONG"
  | "REVERSION_SHORT"
  | "BREAKOUT_LONG"
  | "BREAKOUT_SHORT";

export interface VPFRSignal {
  type: VPFRSignalType;
  time: number;
  entry: number;
  stop: number;
  target: number;
  reason: string;
  fibLevel?: number;
}

export type TrendFilter = "none" | "ema4h" | "poc-direction" | "both";
export type ProfileMode = "rolling" | "session";
export type StopMode = "wick" | "atr";

export interface VPFRConfig {
  // Profile
  profileBars: number;        // rolling window size (15m bars)
  sessionBars: number;        // session-based: bars per session (96 = 24h)
  numBins: number;
  valueAreaPct: number;       // 0.68, 0.70, 0.80
  recencyDecay: number;       // 0 = no decay, 0.95 = strong recency bias
  profileMode: ProfileMode;

  // Trend filter
  trendFilter: TrendFilter;
  htfEmaPeriod: number;       // 16 = 4h equivalent on 15m

  // Signal
  requireDoubleClose: boolean;
  minPocDistancePct: number;  // skip signals where POC is too close to entry (bad R:R)

  // Risk
  stopMode: StopMode;
  atrPeriod: number;
  atrStopMult: number;        // stop = entry ± atrStopMult * ATR
  atrWickBuffer: number;      // additional buffer beyond ATR
  minRRatio: number;          // minimum target distance / risk distance

  // Exit
  maxHoldBars: number;
  partialExitAtPoc: boolean;  // scale out at POC, trail remainder
}

export const DEFAULT_CONFIG: VPFRConfig = {
  profileBars: 200,
  sessionBars: 96,
  numBins: 24,
  valueAreaPct: 0.70,
  recencyDecay: 0,
  profileMode: "rolling",
  trendFilter: "none",
  htfEmaPeriod: 16,
  requireDoubleClose: false,
  minPocDistancePct: 0.002,
  stopMode: "wick",
  atrPeriod: 14,
  atrStopMult: 1.5,
  atrWickBuffer: 0.001,
  minRRatio: 0.5,
  maxHoldBars: 24,
  partialExitAtPoc: false,
};

// ---------- Helpers ----------

function emaRaw(closes: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const result: number[] = [];
  let prev = closes[0];
  result.push(prev);
  for (let i = 1; i < closes.length; i++) {
    prev = closes[i] * k + prev * (1 - k);
    result.push(prev);
  }
  return result;
}

function computeATR(candles: VPFRCandle[], period: number): number[] {
  const atrs: number[] = [0];
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
    trs.push(tr);
  }
  // initial ATR = simple average of first `period` TRs
  if (trs.length >= period) {
    let sum = 0;
    for (let i = 0; i < period; i++) sum += trs[i];
    atrs.push(sum / period);
    for (let i = period; i < trs.length; i++) {
      const prev = atrs[atrs.length - 1];
      atrs.push((prev * (period - 1) + trs[i]) / period);
    }
  } else {
    for (let i = 0; i < trs.length; i++) atrs.push(trs[i] || 0);
  }
  return atrs;
}

// ---------- Trend classification ----------

type Regime = "UPTREND" | "DOWNTREND" | "RANGE";

function classifyByEma(closes: number[], idx: number, period: number): Regime {
  if (idx < period + 20) return "RANGE";
  const emaArr = emaRaw(closes, period);
  const slope = (emaArr[idx] - emaArr[idx - 20]) / emaArr[idx - 20];
  if (slope > 0.008) return "UPTREND";
  if (slope < -0.008) return "DOWNTREND";
  return "RANGE";
}

function classifyByPocDirection(profiles: VolumeProfile[], windowIdx: number): Regime {
  if (windowIdx < 2) return "RANGE";
  const recent = profiles.slice(Math.max(0, windowIdx - 3), windowIdx + 1);
  if (recent.length < 2) return "RANGE";
  const pocChange = recent[recent.length - 1].poc - recent[0].poc;
  const rangeSize = recent[recent.length - 1].rangeHigh - recent[recent.length - 1].rangeLow || 1;
  const normalized = pocChange / rangeSize;
  if (normalized > 0.05) return "UPTREND";
  if (normalized < -0.05) return "DOWNTREND";
  return "RANGE";
}

function regimeAllows(regime: Regime, signalType: VPFRSignalType): boolean {
  const isLong = signalType === "REVERSION_LONG" || signalType === "BREAKOUT_LONG";
  if (isLong) return regime !== "DOWNTREND";
  return regime !== "UPTREND";
}

// ---------- Volume Profile ----------

export function buildVolumeProfile(
  candles: VPFRCandle[],
  cfg: Pick<VPFRConfig, "numBins" | "valueAreaPct" | "recencyDecay" | "profileMode">,
  profileIndex?: number,
  totalProfiles?: number
): VolumeProfile {
  if (candles.length === 0) throw new Error("empty candles");

  const rangeHigh = Math.max(...candles.map((c) => c.high));
  const rangeLow = Math.min(...candles.map((c) => c.low));
  const binSize = (rangeHigh - rangeLow) / cfg.numBins;

  const bins: ProfileBin[] = Array.from({ length: cfg.numBins }, (_, i) => ({
    priceLow: rangeLow + i * binSize,
    priceHigh: rangeLow + (i + 1) * binSize,
    volume: 0,
  }));

  for (let ci = 0; ci < candles.length; ci++) {
    const c = candles[ci];
    // Recency weight: later candles get more weight
    let weight = 1;
    if (cfg.recencyDecay > 0 && candles.length > 1) {
      weight = Math.pow(cfg.recencyDecay, (candles.length - 1 - ci) / candles.length);
    }
    const candleRange = c.high - c.low || binSize;
    for (const bin of bins) {
      const overlap = Math.min(c.high, bin.priceHigh) - Math.max(c.low, bin.priceLow);
      if (overlap > 0) {
        bin.volume += c.volume * (overlap / candleRange) * weight;
      }
    }
  }

  const pocBin = bins.reduce((max, b) => (b.volume > max.volume ? b : max));
  const poc = (pocBin.priceLow + pocBin.priceHigh) / 2;

  const totalVolume = bins.reduce((sum, b) => sum + b.volume, 0);
  if (totalVolume === 0) {
    return { bins, poc, vah: rangeHigh, val: rangeLow, rangeHigh, rangeLow, lvns: [] };
  }

  const pocIndex = bins.indexOf(pocBin);
  let low = pocIndex;
  let high = pocIndex;
  let capturedVolume = pocBin.volume;

  while (capturedVolume / totalVolume < cfg.valueAreaPct && (low > 0 || high < bins.length - 1)) {
    const volBelow = low > 0 ? bins[low - 1].volume : -1;
    const volAbove = high < bins.length - 1 ? bins[high + 1].volume : -1;

    if (volAbove >= volBelow && high < bins.length - 1) {
      high++;
      capturedVolume += bins[high].volume;
    } else if (low > 0) {
      low--;
      capturedVolume += bins[low].volume;
    } else {
      break;
    }
  }

  const val = bins[low].priceLow;
  const vah = bins[high].priceHigh;

  // Detect LVNs (low-volume nodes): bins with < 30% of average volume
  const avgVol = totalVolume / cfg.numBins;
  const lvns: number[] = [];
  for (let i = 0; i < bins.length; i++) {
    if (bins[i].volume < avgVol * 0.3 && bins[i].volume > 0) {
      lvns.push(i);
    }
  }

  return { bins, poc, vah, val, rangeHigh, rangeLow, lvns };
}

// ---------- Signal generation ----------

export function generateSignals(
  forwardCandles: VPFRCandle[],
  profile: VolumeProfile,
  cfg: VPFRConfig,
  atrs?: number[],
  atrOffset?: number
): VPFRSignal[] {
  const signals: VPFRSignal[] = [];
  const avgBinVolume = profile.bins.reduce((s, b) => s + b.volume, 0) / profile.bins.length;

  let wasOutsideAbove = false;
  let wasOutsideBelow = false;
  let prevWasOutsideAbove = false;
  let prevWasOutsideBelow = false;

  for (let i = 1; i < forwardCandles.length; i++) {
    const prev = forwardCandles[i - 1];
    const curr = forwardCandles[i];

    // Track excursions
    prevWasOutsideAbove = wasOutsideAbove;
    prevWasOutsideBelow = wasOutsideBelow;

    if (prev.close > profile.vah) wasOutsideAbove = true;
    if (prev.close < profile.val) wasOutsideBelow = true;

    // ── Reversion signals ──
    // Double-close: require BOTH prev and curr to be inside VA after excursion
    // Single-close (original): just curr closes back inside

    if (wasOutsideAbove && curr.close < profile.vah) {
      const passDoubleClose = !cfg.requireDoubleClose || (prev.close < profile.vah && curr.close < profile.vah);
      if (passDoubleClose) {
        const entry = curr.close;
        const atr = atrs && atrOffset ? atrs[atrOffset + i] || atrs[atrs.length - 1] : 0;
        let stop: number;
        if (cfg.stopMode === "atr" && atr > 0) {
          stop = entry + atr * cfg.atrStopMult + entry * cfg.atrWickBuffer;
        } else {
          stop = Math.max(prev.high, curr.high) * 1.001;
        }
        const target = profile.poc;
        const risk = Math.abs(entry - stop);
        const reward = Math.abs(target - entry);

        // POC distance filter
        const pocDist = reward / entry;
        if (pocDist < cfg.minPocDistancePct) continue;
        // Min R:R filter
        if (risk > 0 && reward / risk < cfg.minRRatio) continue;

        signals.push({
          type: "REVERSION_SHORT",
          time: curr.time,
          entry,
          stop,
          target,
          reason: "Price closed back below VAH after excursion — reverting to POC",
        });
      }
      wasOutsideAbove = false;
    }

    if (wasOutsideBelow && curr.close > profile.val) {
      const passDoubleClose = !cfg.requireDoubleClose || (prev.close > profile.val && curr.close > profile.val);
      if (passDoubleClose) {
        const entry = curr.close;
        const atr = atrs && atrOffset ? atrs[atrOffset + i] || atrs[atrs.length - 1] : 0;
        let stop: number;
        if (cfg.stopMode === "atr" && atr > 0) {
          stop = entry - atr * cfg.atrStopMult - entry * cfg.atrWickBuffer;
        } else {
          stop = Math.min(prev.low, curr.low) * 0.999;
        }
        const target = profile.poc;
        const risk = Math.abs(entry - stop);
        const reward = Math.abs(target - entry);

        const pocDist = reward / entry;
        if (pocDist < cfg.minPocDistancePct) continue;
        if (risk > 0 && reward / risk < cfg.minRRatio) continue;

        signals.push({
          type: "REVERSION_LONG",
          time: curr.time,
          entry,
          stop,
          target,
          reason: "Price closed back above VAL after excursion — reverting to POC",
        });
      }
      wasOutsideBelow = false;
    }

    // ── Breakout signals (same as v1) ──
    const volumeExpanding = curr.volume > avgBinVolume * 1.5;

    if (prev.close <= profile.vah && curr.close > profile.vah && volumeExpanding) {
      const projectedMove = profile.vah - profile.val;
      const entry = curr.close;
      const stop = profile.vah * 0.999;
      const target = curr.close + projectedMove;
      const risk = Math.abs(entry - stop);
      const reward = Math.abs(target - entry);
      if (risk > 0 && reward / risk < cfg.minRRatio) continue;

      signals.push({
        type: "BREAKOUT_LONG",
        time: curr.time,
        entry,
        stop,
        target,
        reason: "Breakout above VAH on expanding volume",
      });
    }

    if (prev.close >= profile.val && curr.close < profile.val && volumeExpanding) {
      const projectedMove = profile.vah - profile.val;
      const entry = curr.close;
      const stop = profile.val * 1.001;
      const target = curr.close - projectedMove;
      const risk = Math.abs(entry - stop);
      const reward = Math.abs(target - entry);
      if (risk > 0 && reward / risk < cfg.minRRatio) continue;

      signals.push({
        type: "BREAKOUT_SHORT",
        time: curr.time,
        entry,
        stop,
        target,
        reason: "Breakdown below VAL on expanding volume",
      });
    }
  }

  return signals;
}
