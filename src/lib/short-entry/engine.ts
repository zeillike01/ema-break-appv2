/**
 * Short-only entry engine. Pure: callers pass closed bars and the previous
 * state, and receive the next state, step logs and actions. Paper mode only:
 * nothing is sent to an exchange here.
 */
import { ema } from "../mexc/indicators";
import {
  stepLog,
  type OhlcvBar,
  type SetupRecord,
  type ShortEntryConfig,
  type ShortState,
  type StepLog,
} from "./config";
import { buildNetVolumeSeries, scoreExhaustion, type NetVolumeRow } from "./net-volume";
import type { AccumulatorState } from "./deals-accumulator";
import { evaluateEntry, type EntryContext, type EntryPlan } from "./entry-15m";
import {
  analyzeStructure,
  atrSeries,
  checkChoch,
  macdGateBearish,
  macdSeries,
} from "./structure-4h";

const FIFTEEN_MIN_MS = 15 * 60 * 1000;

export interface TradeRecord extends EntryPlan {
  fillTime: number;
  fillPrice: number;
  exitReason: string | null;
  exitTime: number | null;
}

export interface EngineState {
  symbol: string;
  state: ShortState;
  setup: SetupRecord | null;
  order: EntryPlan | null;
  trade: TradeRecord | null;
  /** protected_low key of the last cancelled setup; a CHOCH on it cannot re-arm */
  cancelledKey: number | null;
  /** Consecutive stop-outs per setup_id (reset by a non-stop exit) */
  stopOuts: Record<string, number>;
  atr4h: number | null;
}

export type EngineAction =
  | { type: "PLACE"; order: EntryPlan; mode: "paper" }
  | { type: "FILL"; trade: TradeRecord }
  | { type: "CANCEL"; clientOrderId: string; reason: string }
  | { type: "EXIT"; trade: TradeRecord; reason: string };

export interface StepOutput {
  state: EngineState;
  logs: StepLog[];
  actions: EngineAction[];
}

export function initialEngineState(symbol: string): EngineState {
  return {
    symbol,
    state: "IDLE",
    setup: null,
    order: null,
    trade: null,
    cancelledKey: null,
    stopOuts: {},
    atr4h: null,
  };
}

const sumNv = (rows: readonly NetVolumeRow[], from: number, to: number): number => {
  let s = 0;
  for (let i = from; i <= to; i++) s += rows[i].nv;
  return s;
};

const QUALITY_RANK = { high: 2, medium: 1, low: 0 } as const;

/** Step 4 timestamps and step 5 scoring. Runs once on the CHOCH close. */
function createSetup(
  symbol: string,
  bars4h: readonly OhlcvBar[],
  rows: readonly NetVolumeRow[],
  t: number,
  h1Idx: number,
  h2Idx: number,
  protectedLow: number,
  protectedLowTime: number,
  cfg: ShortEntryConfig,
  logs: StepLog[],
): SetupRecord {
  const chochBar = bars4h[t];
  const breakdownHigh = bars4h[h2Idx].high;
  const ex = scoreExhaustion(bars4h, rows, h1Idx, h2Idx, cfg);
  let nvScore: SetupRecord["nvScore"] = null;
  let s1: SetupRecord["s1"] = null;
  let s2: SetupRecord["s2"] = null;
  let s3: SetupRecord["s3"] = null;
  let nvQuality: SetupRecord["nvQuality"] = null;
  let nvReason: string | null = null;
  if (ex.ok) {
    nvScore = ex.score;
    s1 = ex.s1;
    s2 = ex.s2;
    s3 = ex.s3;
    const scored = [...ex.detail.last3, h1Idx, h2Idx, ...rangeInclusive(ex.detail.lstartIdx, h2Idx)];
    nvQuality = scored
      .map((i) => rows[i].nvQuality)
      .reduce((worst, q) => (QUALITY_RANK[q] < QUALITY_RANK[worst] ? q : worst));
    logs.push(
      stepLog(
        "5 exhaustion",
        "INFO",
        `nv_score ${nvScore}: S1 ${s1} (cvd H2 ${ex.detail.cvdH2.toFixed(2)} < H1 ${ex.detail.cvdH1.toFixed(2)}), S2 ${s2} (mean dp last3 ${ex.detail.meanDpLast3.toFixed(4)} <= ${ex.detail.s2Threshold.toFixed(4)}), S3 ${s3} (absorption bars ${ex.detail.absorptionBars.join(",") || "none"}); nv_quality ${nvQuality}`,
      ),
    );
  } else {
    nvReason = ex.reason;
    logs.push(
      stepLog("5 exhaustion", "INFO", `nv_score = null: ${ex.reason}; counts as < 2`),
    );
  }
  const buyersReturning = sumNv(rows, t, t) > 0;
  return {
    setupId: `${symbol}@${chochBar.openTime}`,
    symbol,
    chochIdx: t,
    chochTime: chochBar.openTime,
    breakdownHigh,
    h1Idx,
    h2Idx,
    legLow: chochBar.low,
    protectedLow,
    protectedLowTime,
    nvScore,
    s1,
    s2,
    s3,
    nvQuality,
    nvReason,
    buyersReturning,
    nvBlocked: cfg.nvRequired && (nvScore === null || nvScore < cfg.exhaustionMinScore),
    filled: false,
  };
}

function rangeInclusive(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
}

export interface FourHourInput {
  bars4h: readonly OhlcvBar[];
  bars15m: readonly OhlcvBar[];
  cfg: ShortEntryConfig;
  prev: EngineState;
  /** Accumulated MEXC deal splits (source (a)); omit for the close-location fallback. */
  accumulator?: AccumulatorState;
}

/** Part A: run on every closed 4H bar. bars4h's last element is the bar that just closed. */
export function onFourHourClose(input: FourHourInput): StepOutput {
  const { bars4h, bars15m, cfg } = input;
  const state: EngineState = { ...input.prev, stopOuts: { ...input.prev.stopOuts } };
  const logs: StepLog[] = [];
  const actions: EngineAction[] = [];
  const t = bars4h.length - 1;
  if (t < 3) {
    logs.push(stepLog("0 data", "INFO", "need at least 4 closed 4H bars"));
    return { state, logs, actions };
  }

  const bar = bars4h[t];
  const atr = atrSeries(bars4h, cfg.atrPeriod)[t];
  state.atr4h = atr;
  const { hist } = macdSeries(
    bars4h.map((b) => b.close),
    cfg.macdFast,
    cfg.macdSlow,
    cfg.macdSignal,
  );
  const macdPass = macdGateBearish(hist, t);
  const rows = buildNetVolumeSeries(bars4h, bars15m, cfg.nvSmaPeriod, input.accumulator);

  if (state.setup === null) {
    // Steps 1-3: structure and CHOCH.
    const st = analyzeStructure(bars4h, t, cfg.pivotBars);
    const seqOk = st.sequences >= cfg.minHhHlSequences;
    logs.push(
      stepLog(
        "1 swings",
        seqOk ? "PASS" : "FAIL",
        `${st.sequences} HH/HL sequence(s), need ${cfg.minHhHlSequences}`,
      ),
    );
    if (!seqOk || !st.hh || !st.h1) {
      if (seqOk) logs.push(stepLog("1 swings", "FAIL", "no confirmed higher high"));
      state.state = "IDLE";
      return { state, logs, actions };
    }
    if (!st.protectedLow) {
      logs.push(stepLog("2 protected_low", "FAIL", "no higher low after HH and no low before it"));
      state.state = "IDLE";
      return { state, logs, actions };
    }
    const pl = st.protectedLow.pivot;
    logs.push(
      stepLog(
        "2 protected_low",
        "PASS",
        `${pl.price} (${st.protectedLow.source}, bar ${pl.index}); HH ${st.hh.price} (bar ${st.hh.index})`,
      ),
    );
    const choch = checkChoch(bar, pl.price, atr, cfg);
    logs.push(stepLog("3 CHOCH", choch.fired ? "PASS" : "FAIL", choch.detail));
    if (!choch.fired) {
      state.state = "IDLE";
      return { state, logs, actions };
    }
    if (pl.time === state.cancelledKey) {
      logs.push(
        stepLog("3 CHOCH", "FAIL", "same protected low as the cancelled setup; waiting for a brand-new CHOCH"),
      );
      state.state = "IDLE";
      return { state, logs, actions };
    }

    // Step 4-5: save and score once.
    const setup = createSetup(
      input.prev.symbol,
      bars4h,
      rows,
      t,
      st.h1.index,
      st.hh.index,
      pl.price,
      pl.time,
      cfg,
      logs,
    );
    state.setup = setup;
    logs.push(stepLog("4 save", "INFO", `setup_id ${setup.setupId}, breakdown_high ${setup.breakdownHigh}, leg_low ${setup.legLow}`));

    // Step 6: gates.
    logs.push(
      stepLog(
        "6 MACD gate",
        macdPass ? "PASS" : "FAIL",
        `histogram ${hist[t - 1].toFixed(6)}, ${hist[t].toFixed(6)} (need both < 0)`,
      ),
    );
    if (cfg.nvRequired) {
      logs.push(
        stepLog(
          "6 net-volume gate",
          setup.nvBlocked ? "FAIL" : "PASS",
          setup.nvBlocked ? "nv_score below 2 or null; WATCH until a new CHOCH" : `nv_score ${setup.nvScore}`,
        ),
      );
    }
    // Step 7.
    state.state = macdPass && !setup.nvBlocked ? "ARMED" : "WATCH";
    logs.push(stepLog("7 state", "INFO", `${state.state}`));
    return { state, logs, actions };
  }

  // Active setup.
  const setup = state.setup;
  setup.legLow = Math.min(setup.legLow, bar.low);

  // Step 8: buyers returning, monitor only.
  const nvSum = sumNv(rows, setup.chochIdx, t);
  setup.buyersReturning = nvSum > 0;
  logs.push(
    stepLog(
      "8 buyers_returning",
      "INFO",
      `sum nv from CHOCH bar through now ${nvSum.toFixed(2)} => ${setup.buyersReturning}`,
    ),
  );

  // Step 9: cancel conditions (an open position is managed by the exit manager).
  if (state.state !== "IN_TRADE") {
    const reasons: string[] = [];
    if (bar.close > setup.breakdownHigh) {
      reasons.push(`4H close ${bar.close} > breakdown_high ${setup.breakdownHigh}`);
    }
    if (hist[t] > 0 && hist[t - 1] > 0) reasons.push("two straight 4H closes with histogram > 0");
    if (!setup.filled && t - setup.chochIdx >= cfg.cancelNoFillBars) {
      reasons.push(`${t - setup.chochIdx} 4H bars since CHOCH, no fill`);
    }
    logs.push(
      stepLog(
        "9 cancel",
        reasons.length ? "FAIL" : "PASS",
        reasons.length ? reasons.join("; ") : "no cancel condition",
      ),
    );
    if (reasons.length) {
      if (state.order) {
        actions.push({ type: "CANCEL", clientOrderId: state.order.clientOrderId, reason: reasons.join("; ") });
      }
      state.cancelledKey = setup.protectedLowTime;
      state.order = null;
      state.setup = null;
      state.state = "IDLE";
      logs.push(stepLog("9 state", "INFO", "IDLE; waiting for a brand-new CHOCH"));
      return { state, logs, actions };
    }
  } else {
    logs.push(stepLog("9 cancel", "INFO", "in trade; cancel rules not applied"));
  }

  // Step 6 re-check while WATCH or ARMED.
  if (state.state === "WATCH" || state.state === "ARMED") {
    state.state = macdPass && !setup.nvBlocked ? "ARMED" : "WATCH";
    logs.push(
      stepLog(
        "6 gates",
        state.state === "ARMED" ? "PASS" : "FAIL",
        `MACD ${macdPass ? "pass" : "fail"}; nv_blocked ${setup.nvBlocked}; state ${state.state}`,
      ),
    );
  }
  return { state, logs, actions };
}

export interface FifteenMinInput {
  bars15m: readonly OhlcvBar[];
  bars4h: readonly OhlcvBar[];
  cfg: ShortEntryConfig;
  ctx: EntryContext;
  prev: EngineState;
}

/** Parts B and C: run on every closed 15m bar. Run the 4H step first when both closed. */
export function onFifteenMinClose(input: FifteenMinInput): StepOutput {
  const { bars15m, bars4h, cfg, ctx } = input;
  const state: EngineState = { ...input.prev, stopOuts: { ...input.prev.stopOuts } };
  const logs: StepLog[] = [];
  const actions: EngineAction[] = [];

  if (cfg.mode !== "paper") {
    logs.push(stepLog("mode", "FAIL", "live mode is not implemented; only paper"));
    return { state, logs, actions };
  }
  if (bars15m.length === 0) {
    logs.push(stepLog("data", "INFO", "no 15m bars"));
    return { state, logs, actions };
  }

  if (state.state === "ORDERED" && state.order) return manageOrder(input, state, logs, actions);

  if (state.state === "IN_TRADE") {
    logs.push(stepLog("26 in-trade", "INFO", "exit manager owns the open trade"));
    return { state, logs, actions };
  }
  if (state.state !== "ARMED" || !state.setup) {
    logs.push(stepLog("state", "INFO", `${state.state}; no 15m entry check`));
    return { state, logs, actions };
  }

  const setup = state.setup;
  const evaluation = evaluateEntry({
    bars15m,
    bars4h,
    setup,
    stopOutsOnSetup: state.stopOuts[setup.setupId] ?? 0,
    ctx,
    cfg,
  });
  logs.push(...evaluation.logs);
  if (evaluation.decision.kind === "NO_TRADE") {
    logs.push(stepLog("skip", "INFO", evaluation.decision.reason));
    return { state, logs, actions };
  }

  const plan = evaluation.decision.plan;
  state.order = plan;
  actions.push({ type: "PLACE", order: plan, mode: "paper" });
  logs.push(stepLog("24 place", "PASS", `ORDERED ${plan.clientOrderId} (paper, nothing sent)`));

  if (plan.trigger === "close") {
    // Market sell as S closes: filled at the entry price on this bar.
    fill(state, actions, plan, plan.entry, bars15m[bars15m.length - 1].openTime);
    logs.push(stepLog("26 fill", "PASS", `IN_TRADE at ${plan.entry}`));
  } else {
    state.state = "ORDERED";
  }
  return { state, logs, actions };
}

function manageOrder(
  input: FifteenMinInput,
  state: EngineState,
  logs: StepLog[],
  actions: EngineAction[],
): StepOutput {
  const { bars15m, cfg } = input;
  const order = state.order as EntryPlan;
  const n = bars15m.length - 1;
  const S = bars15m[n];
  if (S.openTime <= order.placedAt) {
    logs.push(stepLog("25 order", "INFO", "order placed on this bar; checks start next bar"));
    return { state, logs, actions };
  }
  if (S.low <= order.entry) {
    fill(state, actions, order, order.entry, S.openTime);
    logs.push(stepLog("26 fill", "PASS", `sell-stop ${order.entry} filled; IN_TRADE`));
    return { state, logs, actions };
  }
  const barsSince = Math.round((S.openTime - order.placedAt) / FIFTEEN_MIN_MS);
  const ema21 = ema(
    bars15m.map((b) => b.close),
    cfg.emaMid,
  )[n];
  const reasons: string[] = [];
  if (barsSince >= cfg.orderTimeoutBars) reasons.push(`${barsSince} bars unfilled`);
  if (S.close > ema21) reasons.push(`15m close ${S.close} above EMA21 ${ema21.toFixed(4)}`);
  if (reasons.length) {
    actions.push({ type: "CANCEL", clientOrderId: order.clientOrderId, reason: reasons.join("; ") });
    state.order = null;
    state.state = "ARMED";
    logs.push(stepLog("25 cancel", "FAIL", `${reasons.join("; ")}; back to ARMED`));
  } else {
    logs.push(stepLog("25 order", "INFO", `pending: ${barsSince} bar(s) since placed, sell-stop ${order.entry}`));
  }
  return { state, logs, actions };
}

function fill(
  state: EngineState,
  actions: EngineAction[],
  plan: EntryPlan,
  fillPrice: number,
  fillTime: number,
): void {
  const trade: TradeRecord = {
    ...plan,
    fillTime,
    fillPrice,
    exitReason: null,
    exitTime: null,
  };
  state.trade = trade;
  state.order = null;
  state.state = "IN_TRADE";
  if (state.setup) state.setup.filled = true;
  actions.push({ type: "FILL", trade });
}

/**
 * Exit hand-off (step 26). The exit manager calls this when the trade is closed.
 * A "stop" exit counts toward the consecutive stop-out limit; any other exit resets it.
 */
export function onTradeExit(
  prev: EngineState,
  reason: "stop" | "tp1" | "breakeven" | "trail" | "time",
  exitTime: number,
): StepOutput {
  const state: EngineState = { ...prev, stopOuts: { ...prev.stopOuts } };
  const logs: StepLog[] = [];
  const actions: EngineAction[] = [];
  if (!state.trade) {
    logs.push(stepLog("26 exit", "INFO", "no open trade"));
    return { state, logs, actions };
  }
  const trade: TradeRecord = { ...state.trade, exitReason: reason, exitTime };
  const id = trade.setupId;
  state.stopOuts[id] = reason === "stop" ? (state.stopOuts[id] ?? 0) + 1 : 0;
  actions.push({ type: "EXIT", trade, reason });
  state.trade = null;
  state.state = "WATCH";
  logs.push(stepLog("26 exit", "INFO", `${reason}; state WATCH; stop-outs on setup ${state.stopOuts[id]}`));
  return { state, logs, actions };
}
