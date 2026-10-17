import { ema } from "../mexc/indicators";
import { atrSeries, confirmedPivots, macdSeries } from "./structure-4h";
import { stepLog, type OhlcvBar, type SetupRecord, type ShortEntryConfig, type StepLog } from "./config";

export interface EntryContext {
  hasOpenTradeOrLiveOrder: boolean;
  newsBlackout: boolean;
  killSwitch: boolean;
  marginAndMaxTradesOk: boolean;
  spreadBps: number;
  slippageBps: number;
  equity: number;
}

export interface EntryPlan {
  setupId: string;
  clientOrderId: string;
  trigger: "break_low" | "close";
  entry: number;
  pullbackHigh: number;
  stop: number;
  R: number;
  tp1: number;
  grade: "A" | "B";
  riskUsd: number;
  qty: number;
  /** Distance from entry to the nearest level below it, in R; null if none */
  roomR: number | null;
  placedAt: number;
  nvScore: number | null;
  s1: boolean | null;
  s2: boolean | null;
  s3: boolean | null;
  buyersReturning: boolean;
  nvQuality: SetupRecord["nvQuality"];
}

export type EntryEvaluation =
  | { decision: { kind: "NO_TRADE"; reason: string }; logs: StepLog[] }
  | { decision: { kind: "ORDER"; plan: EntryPlan }; logs: StepLog[] };

/** EMA50 needs history; below this the bar is skipped (assumption). */
const MIN_15M_BARS = 60;

export function evaluateEntry(input: {
  bars15m: readonly OhlcvBar[];
  bars4h: readonly OhlcvBar[];
  setup: SetupRecord;
  stopOutsOnSetup: number;
  ctx: EntryContext;
  cfg: ShortEntryConfig;
}): EntryEvaluation {
  const { bars15m, bars4h, setup, ctx, cfg } = input;
  const logs: StepLog[] = [];
  const noTrade = (reason: string): EntryEvaluation => ({
    decision: { kind: "NO_TRADE", reason },
    logs,
  });

  // Step 10: skip checks.
  const blockers: string[] = [];
  if (ctx.hasOpenTradeOrLiveOrder) blockers.push("open trade or live order on symbol");
  if (ctx.newsBlackout) blockers.push("news blackout window");
  if (ctx.killSwitch) blockers.push("kill switch on");
  if (input.stopOutsOnSetup >= cfg.stopOutLimit) {
    blockers.push(`${input.stopOutsOnSetup} stop-outs on this setup`);
  }
  logs.push(
    stepLog(
      "10 skip-checks",
      blockers.length ? "FAIL" : "PASS",
      blockers.length ? blockers.join("; ") : "none active",
    ),
  );
  if (blockers.length) return noTrade(blockers.join("; "));

  const n = bars15m.length - 1;
  if (n < MIN_15M_BARS) {
    logs.push(stepLog("11 history", "FAIL", `${n + 1} 15m bars, need ${MIN_15M_BARS}`));
    return noTrade("insufficient 15m history");
  }
  const S = bars15m[n];
  const closes = bars15m.map((b) => b.close);
  const e9 = ema(closes, cfg.emaFast);
  const e21 = ema(closes, cfg.emaMid);
  const e50 = ema(closes, cfg.emaSlow);
  const atr15 = atrSeries(bars15m, cfg.atrPeriod);
  logs.push(
    stepLog(
      "11 indicators",
      "INFO",
      `EMA9 ${e9[n].toFixed(4)} EMA21 ${e21[n].toFixed(4)} EMA50 ${e50[n].toFixed(4)} ATR15 ${atr15[n].toFixed(4)}`,
    ),
  );

  // Step 12: trend.
  const trendOk = S.close < e50[n] && e9[n] < e21[n];
  logs.push(
    stepLog(
      "12 trend",
      trendOk ? "PASS" : "FAIL",
      `close ${S.close} vs EMA50 ${e50[n].toFixed(4)}; EMA9 ${e9[n].toFixed(4)} vs EMA21 ${e21[n].toFixed(4)}`,
    ),
  );

  // Step 13: no EMA21/EMA50 cross within the lookback.
  let crossIdx = -1;
  for (let i = n - cfg.trendCrossLookback + 1; i <= n; i++) {
    if (Math.sign(e21[i] - e50[i]) !== Math.sign(e21[i - 1] - e50[i - 1])) {
      crossIdx = i;
      break;
    }
  }
  const crossOk = crossIdx < 0;
  logs.push(
    stepLog(
      "13 no-recent-cross",
      crossOk ? "PASS" : "FAIL",
      crossOk
        ? `no EMA21/EMA50 cross in last ${cfg.trendCrossLookback} bars`
        : `EMA21/EMA50 crossed at bar ${crossIdx}`,
    ),
  );

  // Step 14: pullback.
  let closeAboveSlow = -1;
  for (let i = n - cfg.pullbackLookback + 1; i <= n; i++) {
    if (closes[i] > e50[i]) {
      closeAboveSlow = i;
      break;
    }
  }
  const pullbackOk = S.high >= e9[n] && closeAboveSlow < 0;
  logs.push(
    stepLog(
      "14 pullback",
      pullbackOk ? "PASS" : "FAIL",
      `high ${S.high} vs EMA9 ${e9[n].toFixed(4)}; close above EMA50 in last ${cfg.pullbackLookback} bars: ${closeAboveSlow < 0 ? "no" : "yes"}`,
    ),
  );

  // Step 15: rejection.
  const range = S.high - S.low;
  const upper = S.high - Math.max(S.open, S.close);
  const wickFrac = range > 0 ? upper / range : 0;
  const prev = bars15m[n - 1];
  const engulf =
    prev.close > prev.open && S.close < S.open && S.open >= prev.close && S.close <= prev.open;
  const rejectionOk =
    S.close < e21[n] && (wickFrac >= cfg.rejectionWickFrac || engulf);
  logs.push(
    stepLog(
      "15 rejection",
      rejectionOk ? "PASS" : "FAIL",
      `close ${S.close} vs EMA21 ${e21[n].toFixed(4)}; upper wick ${(wickFrac * 100).toFixed(1)}% of range; bearish engulfing ${engulf ? "yes" : "no"}`,
    ),
  );

  // Step 16: at least one bonus.
  const atr4h = atrSeries(bars4h, cfg.atrPeriod);
  const atr4hNow = atr4h[atr4h.length - 1];
  const bonusA = e21[n] < e50[n] && e21[n] < e21[n - 3] && e50[n] < e50[n - 3];
  const bonusB =
    Number.isFinite(atr4hNow) &&
    Math.abs(S.high - setup.protectedLow) <= cfg.bonusNearAtr * atr4hNow;
  const legRange = setup.breakdownHigh - setup.legLow;
  const retrace = legRange > 0 ? (S.high - setup.legLow) / legRange : NaN;
  const bonusC = retrace >= cfg.retraceMin && retrace <= cfg.retraceMax;
  const bonusOk = bonusA || bonusB || bonusC;
  logs.push(
    stepLog(
      "16 bonus",
      bonusOk ? "PASS" : "FAIL",
      `EMA21<EMA50 and falling: ${bonusA}; high within ${cfg.bonusNearAtr}*ATR4H of protected_low: ${bonusB}; retrace ${Number.isFinite(retrace) ? (retrace * 100).toFixed(1) : "n/a"}% of leg: ${bonusC}`,
    ),
  );

  // Step 17: any failed required check ends the bar.
  const required: [string, boolean][] = [
    ["12 trend", trendOk],
    ["13 no-recent-cross", crossOk],
    ["14 pullback", pullbackOk],
    ["15 rejection", rejectionOk],
    ["16 bonus", bonusOk],
  ];
  const failed = required.filter(([, ok]) => !ok).map(([name]) => name);
  if (failed.length) return noTrade(`failed: ${failed.join(", ")}`);

  // Step 18: trigger.
  const entry = cfg.trigger === "break_low" ? S.low - cfg.tickSize : S.close;

  // Step 19: stop and risk.
  const pivots = confirmedPivots(bars15m, n, cfg.pivotBars);
  const swingLow = pivots.lows[pivots.lows.length - 1];
  if (!swingLow) {
    logs.push(stepLog("19 stop", "FAIL", "no confirmed 15m swing low"));
    return noTrade("no confirmed 15m swing low");
  }
  let pullbackHigh = -Infinity;
  for (let i = swingLow.index; i <= n; i++) pullbackHigh = Math.max(pullbackHigh, bars15m[i].high);
  const stop = pullbackHigh + cfg.stopBufferAtr * atr15[n];
  const R = Math.abs(entry - stop);
  if (!(R > 0)) {
    logs.push(stepLog("19 stop", "FAIL", `R = ${R}`));
    return noTrade("non-positive R");
  }
  logs.push(
    stepLog(
      "19 stop",
      "INFO",
      `entry ${entry.toFixed(4)} pullback_high ${pullbackHigh} stop ${stop.toFixed(4)} R ${R.toFixed(4)}`,
    ),
  );

  // Step 20: room to the nearest 4H swing low (or leg_low) below entry.
  const t4 = bars4h.length - 1;
  const levels = [
    ...confirmedPivots(bars4h, t4, cfg.pivotBars).lows.map((p) => p.price),
    setup.legLow,
  ].filter((p) => p < entry);
  const nearest = levels.length ? Math.max(...levels) : null;
  const roomR = nearest === null ? null : (entry - nearest) / R;
  const roomOk = roomR === null || roomR >= cfg.minRoomR;
  logs.push(
    stepLog(
      "20 room",
      roomOk ? "PASS" : "FAIL",
      nearest === null
        ? "no level below entry"
        : `nearest level ${nearest} is ${roomR?.toFixed(3)}R away, need ${cfg.minRoomR}R`,
    ),
  );
  if (!roomOk) return noTrade("insufficient room to 4H support");

  // Step 21: TP1.
  const tp1 = entry - cfg.tp1R * R;

  // Step 22: grade and size.
  const macdLine = macdSeries(
    bars4h.map((b) => b.close),
    cfg.macdFast,
    cfg.macdSlow,
    cfg.macdSignal,
  ).line;
  const macdNeg = macdLine[t4] < 0;
  const nvStrong = setup.nvScore !== null && setup.nvScore >= cfg.exhaustionMinScore;
  const gradeA = macdNeg && nvStrong && !setup.buyersReturning;
  const grade: "A" | "B" = gradeA ? "A" : "B";
  const riskUsd = ctx.equity * cfg.riskPct * (gradeA ? 1 : cfg.gradeBSizeFactor);
  const qty = Math.floor(riskUsd / R / cfg.stepSize + 1e-9) * cfg.stepSize;
  logs.push(
    stepLog(
      "22 grade",
      "INFO",
      `grade ${grade}: 4H MACD line ${macdLine[t4].toFixed(6)} (<0: ${macdNeg}); nv_score ${setup.nvScore ?? "null"} (>=${cfg.exhaustionMinScore}: ${nvStrong}); buyers_returning ${setup.buyersReturning}`,
    ),
  );
  if (qty < cfg.minQty) {
    logs.push(stepLog("22 size", "FAIL", `qty ${qty} below minimum ${cfg.minQty}`));
    return noTrade("below exchange minimum size");
  }

  // Step 23: final checks.
  const execFails: string[] = [];
  if (!ctx.marginAndMaxTradesOk) execFails.push("margin or max open trades");
  if (ctx.spreadBps > cfg.maxSpreadBps) execFails.push(`spread ${ctx.spreadBps} bps`);
  if (ctx.slippageBps > cfg.maxSlippageBps) execFails.push(`slippage ${ctx.slippageBps} bps`);
  logs.push(
    stepLog(
      "23 final-checks",
      execFails.length ? "FAIL" : "PASS",
      execFails.length ? execFails.join("; ") : "margin, trades, spread and slippage ok",
    ),
  );
  if (execFails.length) return noTrade(execFails.join("; "));

  const plan: EntryPlan = {
    setupId: setup.setupId,
    clientOrderId: `${setup.setupId}|${S.openTime}`,
    trigger: cfg.trigger,
    entry,
    pullbackHigh,
    stop,
    R,
    tp1,
    grade,
    riskUsd,
    qty,
    roomR,
    placedAt: S.openTime,
    nvScore: setup.nvScore,
    s1: setup.s1,
    s2: setup.s2,
    s3: setup.s3,
    buyersReturning: setup.buyersReturning,
    nvQuality: setup.nvQuality,
  };
  logs.push(
    stepLog(
      "24 plan",
      "PASS",
      `${cfg.trigger} sell at ${entry.toFixed(4)}, stop ${stop.toFixed(4)}, TP1 ${tp1.toFixed(4)}, qty ${qty}, grade ${grade}`,
    ),
  );
  return { decision: { kind: "ORDER", plan }, logs };
}
