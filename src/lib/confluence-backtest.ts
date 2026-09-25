import { evaluateAdvisor, type AdvisorPairState } from "./htf-advisor";
import { computeNvctSeries, NVCT_DEFAULTS } from "./nvct";
import { computeFwmsSeries, FWMS_DEFAULTS } from "./fwms";
import { computeConfluenceSeries, type ConfluenceSignal } from "./confluence";
import { planConfluenceTrade, simulateConfluenceTrade } from "./confluence-execution";
import type { Kline } from "./mexc/types";

export type ConfluenceAdvisorSnapshot = {
  longStatus: "veto" | "ok" | "unavailable";
  longVotes: number;
  longReasons: string[];
  shortStatus: "veto" | "ok" | "unavailable";
  shortVotes: number;
  shortReasons: string[];
};

export type ConfluenceBacktestTrade = {
  coin: string;
  pattern: ConfluenceSignal["pattern"];
  direction: "long" | "short";
  anchorOpenTime: number;
  anchorCloseTime: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  netR: number;
  reason: string;
  htfAlignment: ConfluenceSignal["htfAlignment"];
  advisor: ConfluenceAdvisorSnapshot;
};

export type ConfluenceBacktestResult = {
  coin: string;
  from: number;
  to: number;
  bars15m: number;
  bars4h: number;
  signals: number;
  trades: ConfluenceBacktestTrade[];
  stats: {
    trades: number;
    wins: number;
    winRate: number;
    netR: number;
    grossR: number;
    profitFactor: number;
    maxDrawdownR: number;
  };
  byPattern: Record<string, { trades: number; netR: number; winRate: number }>;
  byAlignment: Record<string, { trades: number; netR: number; winRate: number }>;
  byAdvisor: Record<string, { signals: number; trades: number; netR: number; winRate: number }>;
  signalRows: Array<ConfluenceSignal & { advisor: ConfluenceAdvisorSnapshot }>;
};

const ADVISOR_CONFIG = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorLongThreshold: 2,
  advisorShortThreshold: 1,
  advisorMacdEnabled: true,
  advisorMacdWeight: 1,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
} as const;

export function confluenceAdvisorSnapshotAt(h4: readonly Kline[], at: number): ConfluenceAdvisorSnapshot {
  const prefix = h4.filter((k) => k.closeTime <= at).slice(-160);
  // htf-advisor intentionally uses its historical structural Kline type; the
  // runtime MEXC candle is structurally identical for every field it reads.
  const state: AdvisorPairState | undefined = evaluateAdvisor(prefix as any, ADVISOR_CONFIG);
  if (!state) {
    return {
      longStatus: "unavailable", longVotes: 0, longReasons: [],
      shortStatus: "unavailable", shortVotes: 0, shortReasons: [],
    };
  }
  return {
    longStatus: state.long.status,
    longVotes: state.long.votes,
    longReasons: state.long.reasons,
    shortStatus: state.short.status,
    shortVotes: state.short.votes,
    shortReasons: state.short.reasons,
  };
}

function stats(trades: ConfluenceBacktestTrade[]) {
  let netR = 0;
  let peak = 0;
  let maxDrawdownR = 0;
  let wins = 0;
  for (const trade of trades) {
    netR += trade.netR;
    if (trade.netR > 0) wins++;
    peak = Math.max(peak, netR);
    maxDrawdownR = Math.max(maxDrawdownR, peak - netR);
  }
  const positive = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const negative = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
  return {
    trades: trades.length,
    wins,
    winRate: trades.length ? wins / trades.length : 0,
    netR,
    grossR: netR,
    profitFactor: negative > 0 ? positive / negative : positive > 0 ? Infinity : 0,
    maxDrawdownR,
  };
}

function advisorBucket(advisor: ConfluenceAdvisorSnapshot, direction: "long" | "short"): string {
  return direction === "long" ? `long:${advisor.longStatus}` : `short:${advisor.shortStatus}`;
}

/** Deterministic local-kline backtest. Advisors are recorded, never hidden in a
 * composite score and never used as an undocumented trade filter. */
export function backtestConfluence(
  coin: string,
  k15: readonly Kline[],
  h4: readonly Kline[],
): ConfluenceBacktestResult {
  const nvct = computeNvctSeries(k15, NVCT_DEFAULTS);
  const fwms15 = computeFwmsSeries(k15, FWMS_DEFAULTS);
  const fwms4 = computeFwmsSeries(h4, FWMS_DEFAULTS);
  const signals = computeConfluenceSeries(k15, nvct, fwms15, fwms4).filter((s): s is ConfluenceSignal => s != null);
  const trades: ConfluenceBacktestTrade[] = [];
  const signalRows: Array<ConfluenceSignal & { advisor: ConfluenceAdvisorSnapshot }> = [];
  let occupiedUntil = -1;

  for (const signal of signals) {
    const advisor = confluenceAdvisorSnapshotAt(h4, signal.anchorCloseTime);
    signalRows.push({ ...signal, advisor });
    if (!signal.tradeEligible || signal.direction === "none" || signal.anchorIndex <= occupiedUntil) continue;
    const planned = planConfluenceTrade(signal, k15, fwms15);
    if (planned.status !== "ready" || !planned.plan) continue;
    const outcome = simulateConfluenceTrade(planned.plan, k15);
    if (!outcome) continue;
    trades.push({
      coin,
      pattern: signal.pattern,
      direction: planned.plan.direction,
      anchorOpenTime: signal.anchorOpenTime,
      anchorCloseTime: signal.anchorCloseTime,
      entryTime: outcome.entryTime,
      exitTime: outcome.exitTime,
      entryPrice: outcome.entryPrice,
      exitPrice: outcome.exitPrice,
      netR: outcome.netR,
      reason: outcome.reason,
      htfAlignment: signal.htfAlignment,
      advisor,
    });
    occupiedUntil = outcome.exitIndex;
  }

  const byPattern: ConfluenceBacktestResult["byPattern"] = {};
  const byAlignment: ConfluenceBacktestResult["byAlignment"] = {};
  const byAdvisor: ConfluenceBacktestResult["byAdvisor"] = {};
  for (const pattern of ["A", "B", "C", "D", "E", "F"]) {
    const rows = trades.filter((t) => t.pattern === pattern);
    if (rows.length) byPattern[pattern] = stats(rows);
  }
  for (const alignment of ["with_trend", "counter_trend", "neutral"]) {
    const rows = trades.filter((t) => t.htfAlignment === alignment);
    if (rows.length) byAlignment[alignment] = stats(rows);
  }
  for (const signal of signalRows) {
    const direction = signal.direction === "short" ? "short" : "long";
    const bucket = advisorBucket(signal.advisor, direction);
    const current = byAdvisor[bucket] ?? { signals: 0, trades: 0, netR: 0, winRate: 0 };
    current.signals++;
    byAdvisor[bucket] = current;
  }
  for (const trade of trades) {
    const bucket = advisorBucket(trade.advisor, trade.direction);
    const current = byAdvisor[bucket] ?? { signals: 0, trades: 0, netR: 0, winRate: 0 };
    current.trades++;
    current.netR += trade.netR;
    byAdvisor[bucket] = current;
  }
  for (const [bucket, row] of Object.entries(byAdvisor)) {
    const bucketTrades = trades.filter((t) => advisorBucket(t.advisor, t.direction) === bucket);
    row.winRate = bucketTrades.length ? bucketTrades.filter((t) => t.netR > 0).length / bucketTrades.length : 0;
  }

  return {
    coin,
    from: k15[0]?.openTime ?? 0,
    to: k15[k15.length - 1]?.closeTime ?? 0,
    bars15m: k15.length,
    bars4h: h4.length,
    signals: signalRows.length,
    trades,
    stats: stats(trades),
    byPattern,
    byAlignment,
    byAdvisor,
    signalRows,
  };
}
