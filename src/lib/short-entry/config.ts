/**
 * Short-only entry engine: shared types, defaults and step logging.
 * Every numeric rule is a config value; the defaults are the spec's values.
 * Pure module: no I/O, no clock, no randomness.
 */

export interface OhlcvBar {
  /** Bar open time in ms since epoch, UTC. Callers pass CLOSED bars only. */
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Base-asset volume. */
  volume: number;
  /** Exchange-reported taker buy base volume, when available (net volume step a). */
  takerBuyVolume?: number;
}

export type ShortState = "IDLE" | "WATCH" | "ARMED" | "ORDERED" | "IN_TRADE";
export type StepResult = "PASS" | "FAIL" | "INFO";
export interface StepLog {
  step: string;
  result: StepResult;
  detail: string;
}

export function stepLog(step: string, result: StepResult, detail: string): StepLog {
  return { step, result, detail };
}

/** Book tag for the paper ledger; defined once in src/lib/books.ts. */
export { SHORT_ENTRY_BOOK } from "../books";

export const SHORT_ENTRY_DEFAULTS = {
  mode: "paper" as "paper" | "live",
  trigger: "break_low" as "break_low" | "close",
  nvRequired: false,
  pivotBars: 3,
  minHhHlSequences: 2,
  atrPeriod: 14,
  chochAtrBuffer: 0.2,
  chochBodyAtr: 1,
  exhaustionMinScore: 2,
  nvSmaPeriod: 20,
  rvThreshold: 1.5,
  absorptionWickFrac: 0.4,
  fadeFactor: 0.5,
  macdFast: 5,
  macdSlow: 12,
  macdSignal: 10,
  cancelNoFillBars: 12,
  emaFast: 9,
  emaMid: 21,
  emaSlow: 50,
  trendCrossLookback: 10,
  pullbackLookback: 16,
  rejectionWickFrac: 0.5,
  bonusNearAtr: 0.25,
  retraceMin: 0.5,
  retraceMax: 0.79,
  stopBufferAtr: 0.25,
  minRoomR: 2,
  tp1R: 1.25,
  orderTimeoutBars: 3,
  stopOutLimit: 2,
  gradeBSizeFactor: 0.5,
};

/**
 * Values the spec leaves to the exchange or the operator. No default is
 * invented for them; callers must supply each one.
 */
export interface ExchangeAndRiskLimits {
  /** Fraction of equity risked per trade, e.g. 0.01 = 1%. */
  riskPct: number;
  tickSize: number;
  stepSize: number;
  minQty: number;
  maxSpreadBps: number;
  maxSlippageBps: number;
}

export type ShortEntryConfig = typeof SHORT_ENTRY_DEFAULTS & ExchangeAndRiskLimits;

export function makeShortEntryConfig(
  limits: ExchangeAndRiskLimits,
  overrides: Partial<typeof SHORT_ENTRY_DEFAULTS> = {},
): ShortEntryConfig {
  return { ...SHORT_ENTRY_DEFAULTS, ...overrides, ...limits };
}

export type NvQuality = "high" | "medium" | "low";

/** Frozen setup record, saved on CHOCH (step 4) and scored once (step 5). */
export interface SetupRecord {
  setupId: string;
  symbol: string;
  chochIdx: number;
  chochTime: number;
  breakdownHigh: number;
  h1Idx: number;
  h2Idx: number;
  legLow: number;
  protectedLow: number;
  protectedLowTime: number;
  nvScore: number | null;
  s1: boolean | null;
  s2: boolean | null;
  s3: boolean | null;
  /** Lowest net-volume quality across the scored bars; null if not scored. */
  nvQuality: NvQuality | null;
  nvReason: string | null;
  buyersReturning: boolean;
  /** True when nv_required blocks this setup until a new CHOCH. */
  nvBlocked: boolean;
  filled: boolean;
}
