import type { NvctOutput, NvctSignal } from "./nvct";
import type { FwmsBias, FwmsEvent, FwmsPoint } from "./fwms";

export type ConfluencePattern = "A" | "B" | "C" | "D" | "E" | "F";
export type TradeDirection = "long" | "short" | "none";
export type ConfluenceConviction = "highest" | "high" | "veto";
export type HtfAlignment = "with_trend" | "counter_trend" | "neutral";

export type ConfluenceConfig = {
  window: number;
  requireHtfAgree: boolean;
  minConviction: "high" | "none";
};

export const CONFLUENCE_DEFAULTS: ConfluenceConfig = {
  window: 2,
  requireHtfAgree: false,
  minConviction: "high",
};

export type ConfluenceSignal = {
  anchorOpenTime: number;
  anchorCloseTime: number;
  anchorIndex: number;
  pattern: ConfluencePattern;
  direction: TradeDirection;
  conviction: ConfluenceConviction;
  htfAlignment: HtfAlignment;
  htfBias: FwmsBias;
  nvctSignal: NvctSignal | null;
  nvctIndex: number | null;
  fwmsEvent: FwmsEvent | null;
  fwmsEventIndex: number | null;
  fwmsClassification: FwmsPoint["classification"];
  weight: number;
  tension: number;
  notes: string;
  tradeEligible: boolean;
  /** Internal execution context; persisted in the standalone paper book. */
  brokenLevel: number | null;
  RSH: number | null;
  RSL: number | null;
};

export type ConfluencePoint = ConfluenceSignal;

function isBull(event: FwmsEvent): boolean {
  return event === "BOS_bull" || event === "CHoCH_bull";
}

function nvctMatches(signal: NvctSignal | undefined, event: FwmsEvent): boolean {
  return (isBull(event) && signal === "long_impulse") || (!isBull(event) && signal === "short_impulse");
}

function nvctContradicts(signal: NvctSignal | undefined, event: FwmsEvent): boolean {
  return (isBull(event) && signal === "short_absorption") || (!isBull(event) && signal === "long_absorption");
}

function nvctFadesSweep(signal: NvctSignal | undefined, side: "high" | "low" | null): boolean {
  return (side === "high" && signal === "short_absorption") || (side === "low" && signal === "long_absorption");
}

export function isBullEvent(event: FwmsEvent): boolean {
  return event === "BOS_bull" || event === "CHoCH_bull";
}

function htfAlignment(direction: TradeDirection, bias: FwmsBias): HtfAlignment {
  if (direction === "none" || bias === "none") return "neutral";
  return ((direction === "long" && bias === "up") || (direction === "short" && bias === "down"))
    ? "with_trend"
    : "counter_trend";
}

// Anchors are always the later candle. Therefore nearby source readings are
// searched backwards only; searching anchor + distance would leak a future
// signal into an earlier candle and invalidate the backtest.
function nearestSignal(
  anchor: number,
  window: number,
  values: readonly (NvctOutput | undefined)[],
  predicate: (signal: NvctSignal | undefined) => boolean,
): number | null {
  for (let distance = 0; distance <= window; distance++) {
    const index = anchor - distance;
    if (index < 0) break;
    if (predicate(values[index]?.signal)) return index;
  }
  return null;
}

function nearestEvent(
  anchor: number,
  window: number,
  values: readonly FwmsPoint[],
  predicate: (point: FwmsPoint) => boolean,
): number | null {
  for (let distance = 0; distance <= window; distance++) {
    const index = anchor - distance;
    if (index < 0) break;
    if (predicate(values[index]!)) return index;
  }
  return null;
}

function biasAt(htf: readonly FwmsPoint[], at: number): FwmsBias {
  let lo = 0;
  let hi = htf.length - 1;
  let found: FwmsPoint | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const point = htf[mid]!;
    if (point.closeTime <= at) {
      found = point;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found?.bias ?? "none";
}

function baseSignal(
  anchorIndex: number,
  candles: readonly { openTime: number; closeTime: number }[],
  pattern: ConfluencePattern,
  direction: TradeDirection,
  conviction: ConfluenceConviction,
  nvct: NvctOutput,
  nvctIndex: number | null,
  fwms: FwmsPoint,
  htfBias: FwmsBias,
  notes: string,
): ConfluenceSignal {
  return {
    anchorOpenTime: candles[anchorIndex]!.openTime,
    anchorCloseTime: candles[anchorIndex]!.closeTime,
    anchorIndex,
    pattern,
    direction,
    conviction,
    htfAlignment: htfAlignment(direction, htfBias),
    htfBias,
    nvctSignal: nvct.signal ?? null,
    nvctIndex,
    fwmsEvent: fwms.event,
    fwmsEventIndex: fwms.eventIndex,
    fwmsClassification: fwms.classification,
    weight: fwms.weight,
    tension: nvct.T,
    notes,
    // Counter-trend trades are intentionally eligible. The execution layer
    // halves their risk; only requireHtfAgree=true suppresses them.
    tradeEligible: pattern !== "E" && conviction !== "veto",
    brokenLevel: fwms.brokenLevel,
    RSH: fwms.RSH?.price ?? null,
    RSL: fwms.RSL?.price ?? null,
  };
}

/**
 * Pair NVCT and FWMS readings around a later anchor candle. Pattern E is
 * special: only the anchor's own NVCT vacuum can veto an anchor high-
 * conviction break. A/C/D/F may use the configured nearby window; Pattern E
 * never looks backward. Returned arrays are aligned by 15m candle index.
 */
export function computeConfluenceSeries(
  candles: readonly { openTime: number; closeTime: number }[],
  nvct: readonly NvctOutput[],
  fwms: readonly FwmsPoint[],
  htfFwms: readonly FwmsPoint[] = [],
  config: ConfluenceConfig = CONFLUENCE_DEFAULTS,
): Array<ConfluenceSignal | undefined> {
  const n = Math.min(candles.length, nvct.length, fwms.length);
  const window = Number.isInteger(config.window) && config.window >= 0 ? config.window : 2;
  const minConviction = config.minConviction === "none" ? "none" : "high";
  const requireHtfAgree = config.requireHtfAgree === true;
  const out = new Array<ConfluenceSignal | undefined>(n);

  for (let anchor = 0; anchor < n; anchor++) {
    const f = fwms[anchor]!;
    const v = nvct[anchor]!;
    const bias = biasAt(htfFwms, candles[anchor]!.closeTime);

    // A structural bias and both retained swings are required. This prevents
    // sweep signals from appearing before FWMS warm-up has established state.
    if (f.bias === "none" || !f.RSH || !f.RSL) continue;

    // Hard veto is deliberately evaluated before trade candidates and only on
    // this exact anchor. It suppresses with-break continuation/reversal (B/D)
    // but never suppresses a fade candidate (A/C/F).
    if (f.classification === "high_conviction_break" && v.signal === "vacuum") {
      out[anchor] = {
        ...baseSignal(anchor, candles, "E", "none", "veto", v, anchor, f, bias,
          "Anchor break was a high-conviction move without supporting flow; with-break entries are vetoed."),
        tradeEligible: false,
      };
      continue;
    }

    // D — CHoCH + impulse reversal.
    const dEvent = nearestEvent(anchor, window, fwms, (p) =>
      (p.event === "CHoCH_bull" || p.event === "CHoCH_bear") && p.classification === "high_conviction_break");
    if (dEvent != null) {
      const de = fwms[dEvent]!;
      const di = nearestSignal(anchor, window, nvct, (s) => nvctMatches(s, de.event!));
      if (di != null) {
        out[anchor] = baseSignal(anchor, candles, "D", isBullEvent(de.event!) ? "long" : "short", "highest",
          nvct[di]!, di, de, bias, "CHoCH and NVCT impulse agree on a high-conviction reversal.");
        continue;
      }
    }

    // A — absorption fade of a contradicted structural break.
    const aEvent = nearestEvent(anchor, window, fwms, (p) => p.classification === "contradicted_break" && p.event != null);
    if (aEvent != null) {
      const ae = fwms[aEvent]!;
      const ai = nearestSignal(anchor, window, nvct, (s) => nvctContradicts(s, ae.event!));
      if (ai != null) {
        out[anchor] = baseSignal(anchor, candles, "A", isBullEvent(ae.event!) ? "short" : "long", "highest",
          nvct[ai]!, ai, ae, bias, "NVCT absorption fades a flow-contradicted break.");
        continue;
      }
    }

    // F — vacuum plus a contradicted break. The break is the anchor, while
    // the vacuum may be the nearest reading in the configured causal window.
    const fVacuum = nearestSignal(anchor, window, nvct, (s) => s === "vacuum");
    if (f.classification === "contradicted_break" && f.event && fVacuum != null) {
      out[anchor] = baseSignal(anchor, candles, "F", isBullEvent(f.event) ? "short" : "long", "high",
        nvct[fVacuum]!, fVacuum, f, bias, "A contradicted break with a vacuum candle: fade the fake move.");
      continue;
    }

    // C — sweep plus nearby absorption. A sweep is not a break, so its
    // fwms.event is normally null; execution uses the anchor/sweep candle.
    const cEvent = nearestEvent(anchor, window, fwms, (p) => p.isSweep);
    if (cEvent != null) {
      const ce = fwms[cEvent]!;
      const ci = nearestSignal(anchor, window, nvct, (s) => nvctFadesSweep(s, ce.sweepSide));
      if (ci != null) {
        out[anchor] = baseSignal(anchor, candles, "C", ce.sweepSide === "high" ? "short" : "long", "high",
          nvct[ci]!, ci, ce, bias, "Liquidity sweep returned inside structure and NVCT shows absorption.");
        continue;
      }
    }

    // B — impulse continuation of a high-conviction break.
    const bEvent = nearestEvent(anchor, window, fwms, (p) => p.classification === "high_conviction_break" && p.event != null);
    if (bEvent != null) {
      const be = fwms[bEvent]!;
      const bi = nearestSignal(anchor, window, nvct, (s) => nvctMatches(s, be.event!));
      if (bi != null) {
        out[anchor] = baseSignal(anchor, candles, "B", isBullEvent(be.event!) ? "long" : "short", "high",
          nvct[bi]!, bi, be, bias, "High-conviction structural break and NVCT impulse agree for continuation.");
        continue;
      }
    }
  }

  // Keep index alignment: a filtered signal is `undefined`, never removed from
  // the array. This prevents a later consumer from shifting the candle↔signal
  // join when a counter-trend signal is suppressed.
  return out.map((signal) => {
    if (!signal) return undefined;
    if (minConviction === "high" && signal.conviction === "veto") return undefined;
    if (requireHtfAgree && signal.htfAlignment === "counter_trend") return undefined;
    return signal;
  });
}
