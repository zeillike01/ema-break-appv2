/**
 * LIVE MATH — pure order-sizing + exit-estimate helpers (NO imports, NO I/O).
 *
 * These are the exact arithmetic the real-money engine in convex/liveBroker.ts
 * runs, extracted into a dependency-free module so it can be unit-tested
 * without a node runtime or a MEXC connection. Sizing rules mirror the paper
 * Layer 2 engine: fixed-fractional risking — risk RISK_PCT of live USDT
 * equity at the SL distance — sized in MEXC contracts.
 *
 * Values in this module are deliberately PARITY-PINNED by unit tests: a
 * change here changes what the live bot sends to the exchange, so each rule
 * has a test in src/lib/__tests__/live-math.test.ts.
 */

// Estimated taker fee per side (0.06% from the MEXC contract detail). Only
// used for ledger estimates — the exchange is the source of truth for money.
export const LIVE_TAKER_FEE = 0.0006;
// SL market closes get adverse slippage in the recorded estimate, matching
// the paper engine's EXIT_SLIP_BPS convention (3 bps).
export const LIVE_EXIT_SLIP_BPS = 3;
// Sizing guard: never let one entry's isolated margin exceed 90% of equity.
const MAX_MARGIN_FRACTION_OF_BALANCE = 0.9;

/** Floor a volume to `scale` decimal places (never rounds up → never oversizes). */
export function roundVol(vol: number, scale: number): number {
  const f = Math.pow(10, Math.max(0, Math.floor(scale)));
  return Math.floor(vol * f) / f;
}

export interface OrderSizeInput {
  side: "LONG" | "SHORT";
  entryPrice: number; // ticker price at signal
  riskUsd: number; // equity × (riskPct / 100)
  stopLossPct: number; // PERCENT, e.g. 1.5 = 1.5% stop distance
  takeProfitPct: number; // PERCENT, e.g. 2.0 = 2.0% target distance
  // Per-side SHORT TP override (2026-09-09): when set, SHORT uses this
  // target instead of takeProfitPct (e.g. 2.25 = 1.5R). null/undefined =
  // shorts keep the shared takeProfitPct. LONG always uses takeProfitPct.
  shortTakeProfitPct?: number | null;
  leverage: number;
  balanceUsd: number; // live equity (for the margin guard)
  contractSize: number; // USDT value per contract (contract/detail)
  volScale: number; // decimal places allowed on order volume
  minVol: number;
  maxVol: number;
}

export type OrderSizeResult =
  | {
      ok: true;
      slPrice: number;
      tpPrice: number;
      vol: number; // contracts to submit
      notionalUsd: number;
      marginUsd: number;
    }
  | { ok: false; reason: string };

/**
 * Compute SL/TP prices + the isolated-margin contract size for one entry.
 * Pure mirror of the old inline math in liveBroker.processPairLive — a change
 * here must keep the paper engine's sizing semantics identical.
 */
export function computeOrderSize(input: OrderSizeInput): OrderSizeResult {
  const slPct = input.stopLossPct / 100;
  const tpPct =
    input.side === "SHORT" && input.shortTakeProfitPct != null
      ? input.shortTakeProfitPct / 100
      : input.takeProfitPct / 100;
  const slPrice =
    input.side === "LONG" ? input.entryPrice * (1 - slPct) : input.entryPrice * (1 + slPct);
  const tpPrice =
    input.side === "LONG" ? input.entryPrice * (1 + tpPct) : input.entryPrice * (1 - tpPct);

  const notionalUsd = input.riskUsd / slPct; // risk ÷ SL distance → full notional
  const volRaw = notionalUsd / input.entryPrice / input.contractSize;
  const vol = roundVol(volRaw, input.volScale);
  if (vol < input.minVol || vol > input.maxVol) {
    return {
      ok: false,
      reason: `computed ${vol} contracts outside [${input.minVol}, ${input.maxVol}]`,
    };
  }
  const marginUsd = notionalUsd / input.leverage;
  if (marginUsd > input.balanceUsd * MAX_MARGIN_FRACTION_OF_BALANCE) {
    return {
      ok: false,
      reason: `margin ${marginUsd.toFixed(2)} USDT > ${MAX_MARGIN_FRACTION_OF_BALANCE * 100}% of balance`,
    };
  }
  return { ok: true, slPrice, tpPrice, vol, notionalUsd, marginUsd };
}

export type ExitTrigger = "Stop Loss" | "Take Profit";

/**
 * The price the ledger assumes for a close. TP fills at the target (limit,
 * no slippage); SL fills adversarially past the level by LIVE_EXIT_SLIP_BPS.
 */
export function expectedExitPrice(opts: {
  trigger: ExitTrigger;
  side: "LONG" | "SHORT";
  slPrice: number;
  tpPrice: number;
}): number {
  if (opts.trigger === "Take Profit") return opts.tpPrice;
  const slip = LIVE_EXIT_SLIP_BPS / 10_000;
  return opts.side === "LONG" ? opts.slPrice * (1 - slip) : opts.slPrice * (1 + slip);
}

export interface ExitEstimateInput {
  notionalUsd: number; // effective notional actually closed (scaled for partial closes)
  entryPrice: number;
  exitPrice: number;
  side: "LONG" | "SHORT";
  slPrice: number;
  takerFee?: number; // per side, default LIVE_TAKER_FEE (estimate charges it on both sides)
}

export interface ExitEstimate {
  gross: number; // signed, before fees
  fees: number;
  pnlUsd: number;
  realizedR: number; // signed R multiple — negative on losses on BOTH sides
}

/**
 * Ledger-only estimate of a close's PnL/fees/R. The exchange remains the
 * source of truth for money; this only drives the UI + analytics.
 *
 * realizedR is SIGNED (move ÷ risk, matching the paper engine): a losing long
 * and a losing short both report negative R. The pre-extraction inline math
 * used Math.abs(|move|) × dir, which flipped the sign on long losses and
 * short wins — pinned by tests below so it can't regress.
 */
export function estimateExit(input: ExitEstimateInput): ExitEstimate {
  const dir = input.side === "LONG" ? 1 : -1;
  const gross = input.notionalUsd * ((input.exitPrice - input.entryPrice) / input.entryPrice) * dir;
  const fees = input.notionalUsd * (input.takerFee ?? LIVE_TAKER_FEE) * 2;
  const pnlUsd = gross - fees;
  const risk = Math.abs(input.entryPrice - input.slPrice);
  const move = (input.exitPrice - input.entryPrice) * dir; // signed price move
  const realizedR = risk > 0 ? move / risk : 0;
  return { gross, fees, pnlUsd, realizedR };
}
