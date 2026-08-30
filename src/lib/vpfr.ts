/**
 * VPFR (Volume Profile Fixed Range) Strategy
 * ---------------------------------------------------------
 * Computes a volume-by-price profile over a fixed range of candles,
 * derives POC / Value Area High / Value Area Low, and generates
 * mean-reversion and breakout entry/exit signals.
 *
 * No external dependencies — plug in your own OHLCV candle feed.
 */

// ---------- Types ----------

export interface VPFRCandle {
  time: number;   // unix timestamp (ms or s, just be consistent)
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
  poc: number;      // price of the Point of Control (highest volume bin midpoint)
  vah: number;       // Value Area High
  val: number;       // Value Area Low
  rangeHigh: number;
  rangeLow: number;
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
}

// ---------- Volume Profile builder ----------

/**
 * Build a Fixed Range volume profile from a slice of candles.
 * @param candles the fixed range of candles to profile (e.g. last swing high->low)
 * @param numBins how many price buckets to split the range into (default 24)
 * @param valueAreaPct the % of total volume that defines the Value Area (default 0.70)
 */
export function buildVolumeProfile(
  candles: VPFRCandle[],
  numBins: number = 24,
  valueAreaPct: number = 0.7
): VolumeProfile {
  if (candles.length === 0) {
    throw new Error("buildVolumeProfile: candles array is empty");
  }

  const rangeHigh = Math.max(...candles.map((c) => c.high));
  const rangeLow = Math.min(...candles.map((c) => c.low));
  const binSize = (rangeHigh - rangeLow) / numBins;

  const bins: ProfileBin[] = Array.from({ length: numBins }, (_, i) => ({
    priceLow: rangeLow + i * binSize,
    priceHigh: rangeLow + (i + 1) * binSize,
    volume: 0,
  }));

  // Distribute each candle's volume proportionally across the bins its
  // high-low range overlaps (simple linear allocation).
  for (const c of candles) {
    const candleRange = c.high - c.low || binSize; // avoid div by zero on flat candles
    for (const bin of bins) {
      const overlap =
        Math.min(c.high, bin.priceHigh) - Math.max(c.low, bin.priceLow);
      if (overlap > 0) {
        bin.volume += c.volume * (overlap / candleRange);
      }
    }
  }

  // POC = bin with highest volume
  const pocBin = bins.reduce((max, b) => (b.volume > max.volume ? b : max));
  const poc = (pocBin.priceLow + pocBin.priceHigh) / 2;

  // Value Area: expand outward from POC bin until valueAreaPct of volume is captured
  const totalVolume = bins.reduce((sum, b) => sum + b.volume, 0);
  const pocIndex = bins.indexOf(pocBin);
  let low = pocIndex;
  let high = pocIndex;
  let capturedVolume = pocBin.volume;

  while (capturedVolume / totalVolume < valueAreaPct && (low > 0 || high < bins.length - 1)) {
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

  return { bins, poc, vah, val, rangeHigh, rangeLow };
}

// ---------- Signal generation ----------

/**
 * Generate entry/exit signals by walking forward through candles that occur
 * AFTER the profiled range, reacting to price relative to POC/VAH/VAL.
 *
 * @param forwardCandles candles occurring after the fixed range used to build the profile
 * @param profile the VolumeProfile computed from buildVolumeProfile()
 * @param lvnThreshold volume (relative to avg bin volume) below which a bin counts as a low-volume node
 */
export function generateSignals(
  forwardCandles: VPFRCandle[],
  profile: VolumeProfile,
  lvnThreshold: number = 0.3
): VPFRSignal[] {
  const signals: VPFRSignal[] = [];
  const avgBinVolume =
    profile.bins.reduce((s, b) => s + b.volume, 0) / profile.bins.length;

  let wasOutsideAbove = false;
  let wasOutsideBelow = false;

  for (let i = 1; i < forwardCandles.length; i++) {
    const prev = forwardCandles[i - 1];
    const curr = forwardCandles[i];

    // --- Mean reversion: price re-enters value area after excursion ---
    if (prev.close > profile.vah) wasOutsideAbove = true;
    if (prev.close < profile.val) wasOutsideBelow = true;

    if (wasOutsideAbove && curr.close < profile.vah) {
      signals.push({
        type: "REVERSION_SHORT",
        time: curr.time,
        entry: curr.close,
        stop: Math.max(prev.high, curr.high) * 1.001,
        target: profile.poc,
        reason: "Price closed back below VAH after extending above it — reverting to POC",
      });
      wasOutsideAbove = false;
    }

    if (wasOutsideBelow && curr.close > profile.val) {
      signals.push({
        type: "REVERSION_LONG",
        time: curr.time,
        entry: curr.close,
        stop: Math.min(prev.low, curr.low) * 0.999,
        target: profile.poc,
        reason: "Price closed back above VAL after extending below it — reverting to POC",
      });
      wasOutsideBelow = false;
    }

    // --- Breakout: price closes decisively outside VA with volume expansion ---
    const volumeExpanding = curr.volume > avgBinVolume * 1.5;

    if (prev.close <= profile.vah && curr.close > profile.vah && volumeExpanding) {
      const projectedMove = profile.vah - profile.val;
      signals.push({
        type: "BREAKOUT_LONG",
        time: curr.time,
        entry: curr.close,
        stop: profile.vah * 0.999,
        target: curr.close + projectedMove,
        reason: "Breakout above VAH on expanding volume — targeting VA-width projection",
      });
    }

    if (prev.close >= profile.val && curr.close < profile.val && volumeExpanding) {
      const projectedMove = profile.vah - profile.val;
      signals.push({
        type: "BREAKOUT_SHORT",
        time: curr.time,
        entry: curr.close,
        stop: profile.val * 1.001,
        target: curr.close - projectedMove,
        reason: "Breakdown below VAL on expanding volume — targeting VA-width projection",
      });
    }
  }

  return signals;
}
