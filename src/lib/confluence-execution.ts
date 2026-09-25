import type { ConfluenceSignal, TradeDirection } from "./confluence";
import type { FwmsPoint } from "./fwms";
import type { Kline } from "./mexc/types";

export type ConfluenceExecutionConfig = {
  maxEntryBars: number;
  maxHoldBars: number;
  feeRate: number;
  stopBufferPct: number;
  riskPct: number;
};

export const CONFLUENCE_EXECUTION_DEFAULTS: ConfluenceExecutionConfig = {
  maxEntryBars: 32,
  maxHoldBars: 96,
  feeRate: 0.0005,
  stopBufferPct: 0.001,
  riskPct: 0.01,
};

export type PaperTradePlan = {
  direction: Exclude<TradeDirection, "none">;
  entryIndex: number | null;
  entryPrice: number | null;
  stopPrice: number;
  targetPrice: number;
  riskPrice: number;
  riskFraction: number;
  entryMode: "next_open" | "anchor_close" | "retest" | "anchor_break";
};

export type PaperTradeOutcome = {
  status: "open" | "closed";
  entryIndex: number;
  entryTime: number;
  entryPrice: number;
  exitIndex: number | null;
  exitTime: number | null;
  exitPrice: number | null;
  grossR: number | null;
  netR: number | null;
  feesR: number | null;
  reason: "stop" | "target" | "timeout" | null;
};

function cfgOrDefault(config: Partial<ConfluenceExecutionConfig>): ConfluenceExecutionConfig {
  return {
    maxEntryBars: Number.isInteger(config.maxEntryBars) && config.maxEntryBars! > 0 ? config.maxEntryBars! : 32,
    maxHoldBars: Number.isInteger(config.maxHoldBars) && config.maxHoldBars! > 0 ? config.maxHoldBars! : 96,
    feeRate: Number.isFinite(config.feeRate) && config.feeRate! >= 0 ? config.feeRate! : 0.0005,
    stopBufferPct: Number.isFinite(config.stopBufferPct) && config.stopBufferPct! >= 0 ? config.stopBufferPct! : 0.001,
    riskPct: Number.isFinite(config.riskPct) && config.riskPct! > 0 && config.riskPct! <= 1 ? config.riskPct! : 0.01,
  };
}

function sign(direction: "long" | "short"): 1 | -1 {
  return direction === "long" ? 1 : -1;
}

function levelTarget(
  direction: "long" | "short",
  level: number | null,
  entry: number,
  fallbackR: number,
  risk: number,
): number {
  if (level != null && ((direction === "long" && level > entry) || (direction === "short" && level < entry))) return level;
  return direction === "long" ? entry + fallbackR * risk : entry - fallbackR * risk;
}

function structuralTargetLevel(signal: ConfluenceSignal, direction: "long" | "short"): number | null {
  // A/F fade the break, so the target is the level opposite the break:
  // a bullish break targets RSL, a bearish break targets RSH. C instead
  // fades a sweep and targets the opposite retained swing in trade direction.
  if (signal.pattern === "A" || signal.pattern === "F") {
    if (signal.fwmsEvent === "BOS_bull" || signal.fwmsEvent === "CHoCH_bull") return signal.RSL;
    if (signal.fwmsEvent === "BOS_bear" || signal.fwmsEvent === "CHoCH_bear") return signal.RSH;
  }
  return direction === "long" ? signal.RSL : signal.RSH;
}

function eventPoint(signal: ConfluenceSignal, fwms: readonly FwmsPoint[]): FwmsPoint | null {
  if (signal.fwmsEventIndex != null) return fwms[signal.fwmsEventIndex] ?? null;
  // Pattern C is a sweep, not a structural break, so it intentionally has no
  // fwms.event/eventIndex. The anchor point is its execution context.
  if (signal.pattern === "C") return fwms[signal.anchorIndex] ?? null;
  return null;
}

function openOutcome(plan: PaperTradePlan, candles: readonly Kline[]): PaperTradeOutcome {
  return {
    status: "open",
    entryIndex: plan.entryIndex!,
    entryTime: candles[plan.entryIndex!]!.openTime,
    entryPrice: plan.entryPrice!,
    exitIndex: null,
    exitTime: null,
    exitPrice: null,
    grossR: null,
    netR: null,
    feesR: null,
    reason: null,
  };
}

/** Build a plan and resolve entries that are available in the supplied closed-bar window. */
export function planConfluenceTrade(
  signal: ConfluenceSignal,
  candles: readonly Kline[],
  fwms: readonly FwmsPoint[],
  config: Partial<ConfluenceExecutionConfig> = {},
): { status: "none" | "pending" | "ready"; plan: PaperTradePlan | null; reason?: string } {
  const cfg = cfgOrDefault(config);
  if (!signal.tradeEligible || signal.direction === "none" || signal.pattern === "E") {
    return { status: "none", plan: null, reason: "veto-or-non-trade" };
  }
  const anchor = candles[signal.anchorIndex];
  const event = eventPoint(signal, fwms);
  if (!anchor || !event) return { status: "none", plan: null, reason: "missing-anchor" };

  const direction = signal.direction;
  const entryMode = signal.pattern === "B"
    ? "retest"
    : signal.pattern === "C"
      ? "anchor_break"
      : "anchor_close";
  const max = Math.min(candles.length - 1, signal.anchorIndex + cfg.maxEntryBars);
  let entryIndex: number | null = null;
  let entryPrice: number | null = null;
  let retest: Kline | null = null;

  if (entryMode === "anchor_close") {
    // A/D/F specify a close-of-anchor entry. The candle is already closed, so
    // the next bar is the first bar whose path can be evaluated for SL/TP.
    entryIndex = signal.anchorIndex;
    entryPrice = anchor.close;
  } else if (entryMode === "retest") {
    const level = signal.brokenLevel;
    if (level == null || level <= 0) return { status: "none", plan: null, reason: "missing-retest-level" };
    for (let i = signal.anchorIndex + 1; i <= max; i++) {
      const k = candles[i]!;
      if (k.low <= level && k.high >= level) {
        entryIndex = i;
        entryPrice = level;
        retest = k;
        break;
      }
    }
  } else {
    const trigger = direction === "long" ? anchor.high : anchor.low;
    for (let i = signal.anchorIndex + 1; i <= max; i++) {
      const k = candles[i]!;
      if ((direction === "long" && k.high >= trigger) || (direction === "short" && k.low <= trigger)) {
        entryIndex = i;
        entryPrice = trigger;
        retest = k;
        break;
      }
    }
  }

  if (entryIndex == null || entryPrice == null) return { status: "pending", plan: null, reason: "awaiting-entry" };

  const buffer = entryPrice * cfg.stopBufferPct;
  let stop: number;
  if (signal.pattern === "A" || signal.pattern === "F") {
    stop = direction === "long" ? event.low - buffer : event.high + buffer;
  } else if (signal.pattern === "C") {
    stop = direction === "long" ? anchor.low - buffer : anchor.high + buffer;
  } else if (signal.pattern === "B" && retest) {
    stop = direction === "long" ? Math.min(retest.low, entryPrice) - buffer : Math.max(retest.high, entryPrice) + buffer;
  } else {
    const level = signal.brokenLevel ?? entryPrice;
    stop = direction === "long" ? level - buffer : level + buffer;
  }
  const riskPrice = Math.abs(entryPrice - stop);
  if (!Number.isFinite(riskPrice) || riskPrice <= 0) return { status: "none", plan: null, reason: "invalid-stop" };

  const baseFraction = signal.pattern === "C" || signal.pattern === "F" ? cfg.riskPct * 0.5 : cfg.riskPct;
  const riskFraction = baseFraction * (signal.htfAlignment === "counter_trend" ? 0.5 : 1);
  const targetPrice = signal.pattern === "A" || signal.pattern === "C" || signal.pattern === "F"
    ? levelTarget(direction, structuralTargetLevel(signal, direction), entryPrice, signal.pattern === "F" ? 1 : 2, riskPrice)
    : direction === "long" ? entryPrice + 2 * riskPrice : entryPrice - 2 * riskPrice;

  if ((direction === "long" && targetPrice <= entryPrice) || (direction === "short" && targetPrice >= entryPrice)) {
    return { status: "none", plan: null, reason: "invalid-target" };
  }
  return {
    status: "ready",
    plan: { direction, entryIndex, entryPrice, stopPrice: stop, targetPrice, riskPrice, riskFraction, entryMode },
  };
}

/**
 * Conservative closed-bar execution. A same-bar stop/target collision books the
 * stop first; an intrabar retest/break starts checking on the NEXT bar because
 * the bar's path before the fill is unknowable from OHLC. If the supplied
 * window has not reached the full holding horizon, the trade remains open.
 */
export function simulateConfluenceTrade(
  plan: PaperTradePlan,
  candles: readonly Kline[],
  config: Partial<ConfluenceExecutionConfig> = {},
): PaperTradeOutcome | null {
  const cfg = cfgOrDefault(config);
  if (plan.entryIndex == null || plan.entryPrice == null) return null;
  if (plan.entryIndex < 0 || plan.entryIndex >= candles.length) return null;
  if (!Number.isFinite(plan.entryPrice) || plan.entryPrice <= 0) return null;

  const tradeSign = sign(plan.direction);
  const start = plan.entryMode === "next_open" ? plan.entryIndex : plan.entryIndex + 1;
  const fullEnd = plan.entryIndex + cfg.maxHoldBars - 1;
  const end = Math.min(candles.length - 1, fullEnd);
  if (start > end) return openOutcome(plan, candles);

  let exitIndex = -1;
  let exitPrice = 0;
  let reason: PaperTradeOutcome["reason"] = "timeout";

  for (let i = start; i <= end; i++) {
    const k = candles[i]!;
    const stopHit = plan.direction === "long" ? k.low <= plan.stopPrice : k.high >= plan.stopPrice;
    const targetHit = plan.direction === "long" ? k.high >= plan.targetPrice : k.low <= plan.targetPrice;
    if (stopHit) {
      exitIndex = i;
      exitPrice = plan.stopPrice;
      reason = "stop";
      break;
    }
    if (targetHit) {
      exitIndex = i;
      exitPrice = plan.targetPrice;
      reason = "target";
      break;
    }
  }

  if (exitIndex < 0) {
    // Do not manufacture a timeout while the closed-candle window is shorter
    // than the configured maximum hold. The live paper tick will retry later.
    if (candles.length - 1 < fullEnd) return openOutcome(plan, candles);
    exitIndex = end;
    exitPrice = candles[end]!.close;
  }

  const grossR = tradeSign * (exitPrice - plan.entryPrice) / plan.riskPrice;
  const feesR = ((plan.entryPrice + exitPrice) * cfg.feeRate) / plan.riskPrice;
  return {
    status: "closed",
    entryIndex: plan.entryIndex,
    entryTime: candles[plan.entryIndex]!.openTime,
    entryPrice: plan.entryPrice,
    exitIndex,
    exitTime: candles[exitIndex]!.closeTime,
    exitPrice,
    grossR,
    netR: grossR - feesR,
    feesR,
    reason,
  };
}
