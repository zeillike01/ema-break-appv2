import { sma } from "../mexc/indicators";
import type { NvQuality, OhlcvBar, ShortEntryConfig } from "./config";
import {
  H4_MS,
  validatedSplit,
  type AccumulatorState,
} from "./deals-accumulator";

export type NvSource = "taker" | "15m_split" | "4h_split";

export interface NetVolumeRow {
  openTime: number;
  vol: number;
  buy: number;
  sell: number;
  /** buy - sell */
  nv: number;
  /** nv / vol, 0 when vol = 0 */
  dp: number;
  /** vol / SMA(vol, n); null until the SMA is defined */
  rv: number | null;
  /** Running sum of nv from the first row */
  cvd: number;
  /** False when the bar's data is missing or non-finite */
  valid: boolean;
  nvQuality: NvQuality;
  source: NvSource;
  /** Why a higher-quality source was not used; null when the first source applied */
  fallbackReason: string | null;
}

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
const SUBBARS_PER_4H = 16;

/** Close-location share (C - L) / (H - L); 0.5 when H = L. */
export function closeLocationShare(bar: OhlcvBar): number {
  const range = bar.high - bar.low;
  if (range === 0) return 0.5;
  return (bar.close - bar.low) / range;
}

interface BarSplit {
  vol: number;
  buy: number;
  source: NvSource;
  nvQuality: NvQuality;
  fallbackReason: string | null;
}

function splitBar(
  bar: OhlcvBar,
  sub15m: readonly OhlcvBar[],
  takerSplit?: { buy: number; sell: number },
): BarSplit {
  // (a) Exchange taker buy volume — either carried on the bar itself or
  // accumulated from MEXC deals (validated against this bar's kline volume
  // by validatedSplit, so a missed poll can never masquerade as real data).
  if (takerSplit) {
    return {
      vol: takerSplit.buy + takerSplit.sell,
      buy: takerSplit.buy,
      source: "taker",
      nvQuality: "high",
      fallbackReason: null,
    };
  }
  if (bar.takerBuyVolume !== undefined && Number.isFinite(bar.takerBuyVolume)) {
    return {
      vol: bar.volume,
      buy: bar.takerBuyVolume,
      source: "taker",
      nvQuality: "high",
      fallbackReason: null,
    };
  }
  // (b) Split each of the 16 15m candles by close location and add up.
  if (sub15m.length === SUBBARS_PER_4H) {
    let vol = 0;
    let buy = 0;
    for (const c of sub15m) {
      vol += c.volume;
      buy += c.volume * closeLocationShare(c);
    }
    return { vol, buy, source: "15m_split", nvQuality: "medium", fallbackReason: null };
  }
  // (c) No usable 15m data: split the 4H candle itself.
  return {
    vol: bar.volume,
    buy: bar.volume * closeLocationShare(bar),
    source: "4h_split",
    nvQuality: "low",
    fallbackReason:
      sub15m.length === 0
        ? "no 15m candles for this 4H bar"
        : `${sub15m.length} of 16 15m candles for this 4H bar`,
  };
}

/**
 * Net-volume series, one row per 4H bar (same index as bars4h).
 * Row i depends only on bars 0..i, so later candles never change earlier rows.
 */
export function buildNetVolumeSeries(
  bars4h: readonly OhlcvBar[],
  bars15m: readonly OhlcvBar[],
  smaPeriod = 20,
  accumulator?: AccumulatorState,
): NetVolumeRow[] {
  const subByBar = new Map<number, OhlcvBar[]>();
  for (const b of bars15m) {
    const key = Math.floor(b.openTime / FOUR_HOURS_MS) * FOUR_HOURS_MS;
    const list = subByBar.get(key);
    if (list) list.push(b);
    else subByBar.set(key, [b]);
  }
  const splits = bars4h.map((bar) => {
    const taker = accumulator
      ? validatedSplit(accumulator, bar.openTime, H4_MS, bar.volume)
      : null;
    return splitBar(bar, subByBar.get(bar.openTime) ?? [], taker ?? undefined);
  });
  const smaVol = sma(
    splits.map((s) => s.vol),
    smaPeriod,
  );
  let cvd = 0;
  return bars4h.map((bar, i) => {
    const s = splits[i];
    const sell = s.vol - s.buy;
    const nv = s.buy - sell;
    const valid = Number.isFinite(nv) && Number.isFinite(s.vol) && s.vol >= 0;
    const dp = s.vol === 0 ? 0 : nv / s.vol;
    cvd += nv;
    const avg = smaVol[i];
    const rv = Number.isFinite(avg) && avg > 0 ? s.vol / avg : null;
    return {
      openTime: bar.openTime,
      vol: s.vol,
      buy: s.buy,
      sell,
      nv,
      dp,
      rv,
      cvd,
      valid,
      nvQuality: s.nvQuality,
      source: s.source,
      fallbackReason: s.fallbackReason,
    };
  });
}

export interface ExhaustionDetail {
  h1Idx: number;
  h2Idx: number;
  lstartIdx: number;
  pushStartIdx: number;
  last3: number[];
  cvdH1: number;
  cvdH2: number;
  meanDpLast3: number;
  meanDpPush: number;
  s2Threshold: number;
  absorptionBars: number[];
}

export type ExhaustionResult =
  | { ok: true; s1: boolean; s2: boolean; s3: boolean; score: number; detail: ExhaustionDetail }
  | { ok: false; reason: string };

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Buyer-exhaustion score (step 5), computed once on the CHOCH close.
 * H1 and H2 are bar indices; H2 is the breakdown-high bar, H1 the swing high before it.
 */
export function scoreExhaustion(
  bars: readonly OhlcvBar[],
  rows: readonly NetVolumeRow[],
  h1Idx: number,
  h2Idx: number,
  cfg: Pick<ShortEntryConfig, "rvThreshold" | "absorptionWickFrac" | "fadeFactor">,
): ExhaustionResult {
  if (h1Idx < 0 || h2Idx <= h1Idx || h2Idx >= rows.length) {
    return { ok: false, reason: `bad anchors H1=${h1Idx} H2=${h2Idx}` };
  }
  if (h2Idx < 2) return { ok: false, reason: "fewer than 3 bars ending at H2" };

  let lstartIdx = h1Idx;
  for (let i = h1Idx + 1; i <= h2Idx; i++) {
    if (bars[i].low < bars[lstartIdx].low) lstartIdx = i;
  }
  const push: number[] = [];
  for (let i = lstartIdx; i <= h2Idx; i++) push.push(i);
  const last3 = [h2Idx - 2, h2Idx - 1, h2Idx];

  for (const i of new Set([h1Idx, ...push, ...last3])) {
    if (!rows[i].valid) {
      return {
        ok: false,
        reason: `net volume missing at bar ${i} (${new Date(bars[i].openTime).toISOString()})`,
      };
    }
  }

  const cvdH1 = rows[h1Idx].cvd;
  const cvdH2 = rows[h2Idx].cvd;
  const s1 = cvdH2 < cvdH1;

  const meanDpLast3 = mean(last3.map((i) => rows[i].dp));
  const meanDpPush = mean(push.map((i) => rows[i].dp));
  const s2Threshold = cfg.fadeFactor * Math.max(meanDpPush, 0);
  const s2 = meanDpLast3 <= s2Threshold;

  const absorptionBars = last3.filter((i) => {
    const r = rows[i];
    const b = bars[i];
    if (r.rv === null || r.rv < cfg.rvThreshold) return false;
    const range = b.high - b.low;
    const upper = b.high - Math.max(b.open, b.close);
    const wickOk = range > 0 && upper / range >= cfg.absorptionWickFrac;
    return wickOk || r.dp <= 0;
  });
  const s3 = absorptionBars.length > 0;

  return {
    ok: true,
    s1,
    s2,
    s3,
    score: (s1 ? 1 : 0) + (s2 ? 1 : 0) + (s3 ? 1 : 0),
    detail: {
      h1Idx,
      h2Idx,
      lstartIdx,
      pushStartIdx: lstartIdx,
      last3,
      cvdH1,
      cvdH2,
      meanDpLast3,
      meanDpPush,
      s2Threshold,
      absorptionBars,
    },
  };
}
