/**
 * SHORT-ONLY ENTRY BOOK — the Convex driver (book tag: SHORT_ENTRY_BOOK).
 *
 * WHAT WAS MISSING BEFORE THIS FILE (2026-10-17)
 * The strategy itself was finished and tested — src/lib/short-entry/ holds the
 * pure modules (structure, exhaustion, net volume, 15m entry, state machine,
 * deal accumulator) — but NOTHING in src/convex/ called them: `shortEntryState`
 * had no writer, the machine had no clock, and no `book: "short"` row had ever
 * been inserted. This module is the whole seam: two crons, state persistence,
 * ledger inserts and the exit hand-off.
 *
 * WHY THE WORK IS SPLIT 4H / 15M
 * The strategy is two different questions at two different cadences:
 *   - 4H close: did structure + a bearish CHOCH arm a setup? (`onFourHourClose`)
 *   - 15m close: is the pullback ripe, and where is the bracket? (`onFifteenMinClose`)
 * and, once in a trade: has a bracket been breached? (`evaluateShortExit`)
 * Running the 4H pass on a 15m clock would re-read the same closed 4H bar six
 * times for one answer, and re-fetch 4H klines for 31 pairs 96×/day. Each pass
 * therefore runs on the clock of the bar it consumes.
 *
 * COST MODEL (why the 15m pass is not per-pair)
 * The 4H pass is the only one that must touch every pair: a CHOCH can appear on
 * any coin. It costs 2 kline reads per pair per 4H close (200×4h + 400×15m,
 * the latter covering the ~25 most recent 4H bars — the scoring window) ≈ 372
 * requests/day. The 15m pass reads ONLY coins already ARMED / ORDERED /
 * IN_TRADE, which is normally zero to a handful, so a quiet book costs one
 * indexed query per fire.
 *
 * RUNTIME: default (V8) on purpose. Every MEXC read is routed through the Node
 * relays (`internal.marketRelay.*`, `internal.priceRelay.*`); MEXC's WAF
 * returns 403 to the default runtime's fetch fingerprint (see priceRelay.ts).
 *
 * PAPER ONLY. `onFifteenMinClose` refuses anything but mode "paper", nothing
 * here sends an order, and every row lands under the short book's own $150
 * paperAccount so its curve is independent of layer2's.
 */

import { v } from "convex/values";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import { SHORT_ENTRY_BOOK } from "../lib/books";
import {
  makeShortEntryConfig,
  type OhlcvBar,
  type ShortEntryConfig,
  type StepLog,
} from "../lib/short-entry/config";
import {
  initialEngineState,
  onFifteenMinClose,
  onFourHourClose,
  onTradeExit,
  type EngineAction,
  type EngineState,
} from "../lib/short-entry/engine";
import { evaluateShortExit } from "../lib/short-entry/exit-15m";
import type { AccumulatorState } from "../lib/short-entry/deals-accumulator";
import type { ContractMeta } from "../lib/entry-guards";

// ── Knobs ────────────────────────────────────────────────────────────────────
// Every value here is a DELIBERATE choice, not a leftover default. The spec's
// own numerics live in SHORT_ENTRY_DEFAULTS (config.ts) and are not repeated.

/** Fraction of the book's equity risked per trade (spec: risk_pct, operator-supplied). */
const RISK_PCT = 0.01;
/** Hard cap on concurrent short positions — 1% each, so ≤6% nominal risk at once. */
const MAX_OPEN_TRADES = 6;
/**
 * Executability gates (step 23), measured from the L1 book at entry time.
 * 8 bps sits between the stack's own "tight" (0.04% = 4 bps) and "wide"
 * (0.12% = 12 bps) spread thresholds, and the 5 bps slippage cap is the half
 * spread a taker sell actually crosses at that width — so the two gates agree
 * instead of one silently passing whatever the other blocks.
 */
const MAX_SPREAD_BPS = 8;
const MAX_SLIPPAGE_BPS = 5;
/**
 * Paper margin convention. The position is risk-sized, not levered: notional =
 * riskUsd / (R / price), so a 1% risk with a 2% stop is ~50% of equity.
 * Leverage only affects the displayed pnlPercent; it never changes P&L.
 */
const PAPER_LEVERAGE = 1;

/** 4H history: MACD(12,10) + ATR(14) + pivots(3) + ~2 months of structure. */
const BARS_4H = 200;
/** 15m history for the entry indicators (EMA50 needs ≥60 bars; 200 is the layer2 parity window). */
const BARS_15M = 200;
/**
 * 15m bars fetched alongside the 4H pass: 400 = 100h ≈ the 25 most recent 4H
 * bars, which is what the net-volume split and the exhaustion score read. Older
 * 4H rows fall back to the close-location split (nv_quality "low") by design —
 * they are never scored.
 */
const BARS_15M_FOR_4H = 400;

// ── State ────────────────────────────────────────────────────────────────────

/**
 * One row per coin. `state` is the pure EngineState stored as JSON so the state
 * machine stays the only source of truth; `last4hBar` / `last15mBar` are the
 * driver's idempotency keys (a retried or double-fired tick must not re-apply
 * the same closed bar — the cancel rule counts bars since the CHOCH, so a
 * double apply would age a setup twice as fast as the market).
 */
export const getState = internalQuery({
  args: { symbol: v.string() },
  handler: async (ctx, args) =>
    await ctx.db
      .query("shortEntryState")
      .withIndex("by_symbol", (q) => q.eq("symbol", args.symbol))
      .first(),
});

/** Every coin with a state row — the 15m pass's work list (≤ the pair count). */
export const listStates = internalQuery({
  args: {},
  handler: async (ctx) => await ctx.db.query("shortEntryState").collect(),
});

export const saveState = internalMutation({
  args: {
    symbol: v.string(),
    state: v.any(),
    last4hBar: v.optional(v.number()),
    last15mBar: v.optional(v.number()),
    logs: v.optional(v.array(v.any())),
  },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("shortEntryState")
      .withIndex("by_symbol", (q) => q.eq("symbol", args.symbol))
      .first();
    // Only the fields this pass owns are written: the 4H tick must not clear
    // the 15m key (and vice versa), or the other pass would re-process a bar.
    const patch: Record<string, unknown> = {
      state: args.state,
      updatedAt: Date.now(),
    };
    if (args.last4hBar !== undefined) patch.last4hBar = args.last4hBar;
    if (args.last15mBar !== undefined) patch.last15mBar = args.last15mBar;
    if (args.logs !== undefined) patch.logs = args.logs;
    if (doc) await ctx.db.patch(doc._id, patch as never);
    else
      await ctx.db.insert("shortEntryState", {
        symbol: args.symbol,
        ...patch,
      } as never);
  },
});

// ── Market reads ─────────────────────────────────────────────────────────────

type Kline = OhlcvBar & {
  closeTime?: number;
  quoteVolume?: number;
  trades?: number;
  isClosed?: boolean;
};

async function bars(
  ctx: ActionCtx,
  coin: string,
  interval: "15m" | "4h",
  count: number,
): Promise<OhlcvBar[]> {
  const raw: Kline[] = await ctx.runAction(internal.marketRelay.klines, {
    coin,
    interval,
    bars: count,
  });
  return raw.map((k) => ({
    openTime: k.openTime,
    open: k.open,
    high: k.high,
    low: k.low,
    close: k.close,
    volume: k.volume,
  }));
}

/**
 * Engine config for one coin. The exchange fields come from MEXC's contract
 * detail (never invented): `tickSize` is the price tick the entry's break-low
 * offset uses, and `stepSize`/`minQty` are converted from CONTRACTS to COIN
 * units, because the paper ledger stores sizeCoin.
 */
function configFor(meta: ContractMeta): ShortEntryConfig {
  return makeShortEntryConfig({
    riskPct: RISK_PCT,
    tickSize: meta.priceUnit,
    stepSize: meta.contractSize * (meta.volUnit > 0 ? meta.volUnit : 1),
    minQty: meta.contractSize * (meta.minVol > 0 ? meta.minVol : 1),
    maxSpreadBps: MAX_SPREAD_BPS,
    maxSlippageBps: MAX_SLIPPAGE_BPS,
  });
}

/** Best bid/ask in bps from mid; fail-open to 0 when the book cannot be read. */
async function spreadBps(
  ctx: ActionCtx,
  coin: string,
): Promise<{ spreadBps: number; slippageBps: number }> {
  try {
    const depth: { bids: { price: number }[]; asks: { price: number }[] } =
      await ctx.runAction(internal.marketRelay.depth, { coin });
    const bid = depth.bids[0]?.price;
    const ask = depth.asks[0]?.price;
    if (!(bid > 0) || !(ask > 0) || ask < bid)
      return { spreadBps: 0, slippageBps: 0 };
    const mid = (ask + bid) / 2;
    const bps = ((ask - bid) / mid) * 10_000;
    // A taker sell crosses half the spread; that is the slippage this book can
    // actually be charged, so it is measured rather than assumed.
    return { spreadBps: bps, slippageBps: bps / 2 };
  } catch {
    // Fail-open (repo convention): a missing L1 read blocks nothing, and the
    // tick log records that the gate saw no data.
    return { spreadBps: 0, slippageBps: 0 };
  }
}

// ── Ledger ───────────────────────────────────────────────────────────────────

/**
 * Write the paper row for a filled plan. Returns false when the ledger refused
 * it (insertTrade's duplicate-signal or one-open-per-coin guard) — the caller
 * must then drop the phantom IN_TRADE state, because a position the ledger does
 * not hold can never be exited or counted.
 */
async function openLedgerRow(
  ctx: ActionCtx,
  coin: string,
  trade: {
    fillPrice: number;
    stop: number;
    tp1: number;
    qty: number;
    placedAt: number;
    fillTime: number;
  },
  atrPct: number | undefined,
): Promise<boolean> {
  const inserted: boolean = await ctx.runMutation(
    api.paperTrading.insertTrade,
    {
      coin,
      type: "SHORT",
      entryPrice: trade.fillPrice,
      slPrice: trade.stop,
      tpPrice: trade.tp1,
      sizeCoin: trade.qty,
      leverage: PAPER_LEVERAGE,
      entryTime: trade.fillTime,
      // Dedupe key: the bar the PLAN was computed on. Unique per order, and it
      // survives the fill happening on a later bar (a break-low order).
      signalTime: trade.placedAt,
      signalPrice: trade.fillPrice,
      confirmedAt: trade.fillTime,
      variant: "short-entry-v1",
      book: SHORT_ENTRY_BOOK,
      atrPctAtEntry: atrPct,
    },
  );
  return inserted === true;
}

/**
 * Turn the engine's actions into ledger writes.
 *
 * Only the entry half is here: PLACE and CANCEL are paper no-ops (there is no
 * order row to send — the plan lives in the engine state, which is what the
 * next 15m bar reads), and EXIT can never be emitted on this path because
 * `onFifteenMinClose` returns early on IN_TRADE. Closing a position is the
 * exit manager's job in the 15m pass, via `onTradeExit` + closeBookTrade.
 */
async function applyActions(
  ctx: ActionCtx,
  coin: string,
  actions: EngineAction[],
  atrPct: number | undefined,
  logs: StepLog[],
): Promise<{ opened: number; rejected: boolean }> {
  let opened = 0;
  let rejected = false;

  for (const action of actions) {
    if (action.type === "PLACE") {
      logs.push({
        step: "24 ledger",
        result: "INFO",
        detail: `paper order ${action.order.clientOrderId} pending; nothing sent to an exchange`,
      });
    } else if (action.type === "CANCEL") {
      logs.push({
        step: "25 ledger",
        result: "INFO",
        detail: `paper order ${action.clientOrderId} cancelled: ${action.reason}`,
      });
    } else if (action.type === "FILL") {
      // The pass already ensured the book's account (see fifteenMinTick): the
      // close path credits the trade's own book, and a missing account would
      // strand the P&L silently.
      const ok = await openLedgerRow(
        ctx,
        coin,
        {
          fillPrice: action.trade.fillPrice,
          stop: action.trade.stop,
          tp1: action.trade.tp1,
          qty: action.trade.qty,
          placedAt: action.trade.placedAt,
          fillTime: action.trade.fillTime,
        },
        atrPct,
      );
      logs.push({
        step: "24 ledger",
        result: ok ? "PASS" : "FAIL",
        detail: ok
          ? `opened SHORT ${action.trade.qty} @ ${action.trade.fillPrice} (stop ${action.trade.stop}, TP1 ${action.trade.tp1})`
          : "ledger refused the insert (duplicate signal or an open position on this coin); state reset",
      });
      if (ok) opened++;
      else rejected = true;
    }
  }
  return { opened, rejected };
}

// ── 4H pass ──────────────────────────────────────────────────────────────────

/**
 * The 4H close: structure, CHOCH, exhaustion score, arm/watch/cancel.
 * Runs 5 min past each 4H boundary (crons.ts) so MEXC has the closed candle.
 */
export const fourHourTick = internalAction({
  args: { cron: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    // Liveness first, and a gated/manual run must never impersonate the
    // scheduler (see src/lib/heartbeat.ts): only the cron pass stamps.
    if (args.cron) {
      await ctx
        .runMutation(internal.heartbeat.record, { job: "short-entry-4h" })
        .catch(() => {});
    }
    const results: string[] = [];
    let armed = 0;
    let scanned = 0;

    for (const coin of LAYER1_PAIRS) {
      try {
        const doc: Doc<"shortEntryState"> | null = await ctx.runQuery(
          internal.shortEntry.getState,
          { symbol: coin },
        );
        const state: EngineState = doc
          ? (doc.state as EngineState)
          : initialEngineState(coin);
        const bars4h = await bars(ctx, coin, "4h", BARS_4H);
        if (bars4h.length < 4) {
          results.push(`${coin}: skipped — ${bars4h.length} closed 4H bars`);
          continue;
        }
        const newest4h = bars4h[bars4h.length - 1].openTime;
        if (doc?.last4hBar === newest4h) continue; // this bar was already applied

        const meta = await ctx.runAction(internal.marketRelay.contractMeta, {
          coin,
        });
        const bars15m = await bars(ctx, coin, "15m", BARS_15M_FOR_4H);
        const splits: { state: unknown } | null = await ctx.runQuery(
          api.shortTakerVolumeStore.getSplits,
          { coin },
        );
        const out = onFourHourClose({
          bars4h,
          bars15m,
          cfg: configFor(meta.meta),
          prev: state,
          accumulator:
            (splits?.state as AccumulatorState | undefined) ?? undefined,
        });

        // A 4H pass can cancel an unfilled setup; there is no ledger row for a
        // placed-but-unfilled paper order, so the log is the whole effect.
        for (const action of out.actions) {
          if (action.type === "CANCEL") {
            out.logs.push({
              step: "25 ledger",
              result: "INFO",
              detail: `paper order ${action.clientOrderId} cancelled: ${action.reason}`,
            });
          }
        }

        await ctx.runMutation(internal.shortEntry.saveState, {
          symbol: coin,
          state: out.state,
          last4hBar: newest4h,
          logs: out.logs,
        });
        scanned++;
        if (out.state.state === "ARMED") {
          armed++;
          results.push(
            `${coin}: ARMED ${out.state.setup?.setupId ?? ""} (nv ${out.state.setup?.nvScore ?? "null"})`,
          );
        } else if (out.state.setup) {
          results.push(
            `${coin}: ${out.state.state} ${out.state.setup.setupId}`,
          );
        }
      } catch (e) {
        results.push(
          `${coin}: error ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    return { scanned, armed, results: results.slice(0, 40) };
  },
});

// ── 15m pass ─────────────────────────────────────────────────────────────────

/**
 * The 15m close: exits for open positions, fills/cancels for working orders,
 * and entry evaluation for ARMED setups. Cheap by construction — it only reads
 * coins the 4H pass already armed (plus any IN_TRADE), never the universe.
 */
export const fifteenMinTick = internalAction({
  args: { cron: v.optional(v.boolean()) },
  handler: async (
    ctx,
    args,
  ): Promise<{
    scanned: number;
    active: number;
    opened: number;
    closed: number;
    results: string[];
  }> => {
    if (args.cron) {
      await ctx
        .runMutation(internal.heartbeat.record, { job: "short-entry-15m" })
        .catch(() => {});
    }
    const docs: Doc<"shortEntryState">[] = await ctx.runQuery(
      internal.shortEntry.listStates,
      {},
    );
    const active = docs.filter(
      (d) => d?.state?.state && d.state.state !== "IDLE",
    );
    if (active.length === 0)
      return { scanned: 0, active: 0, opened: 0, closed: 0, results: [] };

    // One read for the whole pass: the exit path must never credit P&L into an
    // account that does not exist, and the entry path bounds concurrency.
    await ctx.runMutation(api.paperTrading.ensureShortEntryAccount, {});
    const account: Doc<"paperAccount"> | null = await ctx.runQuery(
      api.paperTrading.getShortAccount,
      {},
    );
    const openRows: Doc<"paperTrades">[] = await ctx.runQuery(
      api.paperTrading.getOpenBookTrades,
      {
        book: SHORT_ENTRY_BOOK,
      },
    );
    const openByCoin = new Map<string, Doc<"paperTrades">>(
      openRows.map((r) => [r.coin, r] as const),
    );

    let opened = 0;
    let closed = 0;
    const results: string[] = [];

    for (const doc of active) {
      const coin: string = doc.symbol;
      try {
        const state: EngineState = doc.state as EngineState;
        const bars15m = await bars(ctx, coin, "15m", BARS_15M);
        if (bars15m.length === 0) {
          results.push(`${coin}: skipped — no closed 15m bars`);
          continue;
        }
        const newest15m = bars15m[bars15m.length - 1].openTime;
        if (doc.last15mBar === newest15m) continue;

        // ── Open position: the exit manager owns it ──
        if (state.state === "IN_TRADE" && state.trade) {
          const row = openByCoin.get(coin);
          if (!row) {
            // Nothing in the ledger holds this trade: it was closed by hand, by
            // a prune, or by another book's path. Book the bookkeeping as a
            // "time" exit (stop-outs are NOT charged — we do not know the
            // reason) so the state can never wedge on a position that no longer
            // exists.
            const out = onTradeExit(state, "time", Date.now());
            out.logs.push({
              step: "26 reconcile",
              result: "FAIL",
              detail:
                "open ledger row is gone; released the state without charging a stop-out",
            });
            await ctx.runMutation(internal.shortEntry.saveState, {
              symbol: coin,
              state: out.state,
              last15mBar: newest15m,
              logs: out.logs,
            });
            results.push(`${coin}: reconciled (no ledger row)`);
            continue;
          }
          const decision = evaluateShortExit(bars15m, {
            entry: state.trade.fillPrice,
            stop: state.trade.stop,
            tp1: state.trade.tp1,
            fillTime: state.trade.fillTime,
          });
          if (!decision) {
            await ctx.runMutation(internal.shortEntry.saveState, {
              symbol: coin,
              state,
              last15mBar: newest15m,
              logs: [
                {
                  step: "26 exit",
                  result: "INFO",
                  detail: "bracket untouched",
                },
              ],
            });
            continue;
          }
          const closedOk: boolean = await ctx.runAction(
            api.paperTrading.closeBookTrade,
            {
              id: row._id,
              exitPrice: decision.price,
              exitTime: decision.atTime,
              reason: decision.reason === "tp1" ? "Take Profit" : "Stop Loss",
            },
          );
          openByCoin.delete(coin);
          const out = onTradeExit(state, decision.reason, decision.atTime);
          out.logs.unshift({
            step: "26 exit",
            result: "PASS",
            detail: `${decision.reason} at ${decision.price} (${decision.detail}); held ${decision.barsHeld} bar(s)`,
          });
          if (closedOk) closed++;
          await ctx.runMutation(internal.shortEntry.saveState, {
            symbol: coin,
            state: out.state,
            last15mBar: newest15m,
            logs: out.logs,
          });
          results.push(`${coin}: ${decision.reason} exit @ ${decision.price}`);
          continue;
        }

        // ── ARMED / ORDERED: the 15m entry and order manager ──
        const meta = await ctx.runAction(internal.marketRelay.contractMeta, {
          coin,
        });
        const cfg = configFor(meta.meta);
        const bars4h =
          state.state === "ARMED" ? await bars(ctx, coin, "4h", BARS_4H) : [];
        const quote =
          state.state === "ARMED"
            ? await spreadBps(ctx, coin)
            : { spreadBps: 0, slippageBps: 0 };
        const out = onFifteenMinClose({
          bars15m,
          bars4h,
          cfg,
          prev: state,
          ctx: {
            hasOpenTradeOrLiveOrder:
              openByCoin.has(coin) || state.state === "ORDERED",
            // No news feed is wired to this book; the skip-check is explicit
            // about that instead of pretending a blackout is monitored.
            newsBlackout: false,
            // Kill switch = the book's own account toggle (paperAccount.enabled).
            // Missing doc = no switch to flip, so the book stays armed.
            killSwitch: account ? account.enabled === false : false,
            marginAndMaxTradesOk: openRows.length + opened < MAX_OPEN_TRADES,
            spreadBps: quote.spreadBps,
            slippageBps: quote.slippageBps,
            equity: account?.balance ?? 0,
          },
        });

        const atrPct =
          state.atr4h && state.atr4h > 0 && out.state.trade
            ? (state.atr4h / out.state.trade.fillPrice) * 100
            : undefined;
        const applied = await applyActions(
          ctx,
          coin,
          out.actions,
          atrPct,
          out.logs,
        );
        opened += applied.opened;

        // A refused insert leaves the state claiming a position the ledger does
        // not hold. Drop it back to IDLE now rather than waiting for the
        // reconciliation branch above (which would otherwise release it a bar
        // later as a fake "time" exit).
        const nextState: EngineState = applied.rejected
          ? { ...out.state, trade: null, order: null, state: "IDLE" }
          : out.state;

        await ctx.runMutation(internal.shortEntry.saveState, {
          symbol: coin,
          state: nextState,
          last15mBar: newest15m,
          logs: out.logs,
        });
        if (out.state.state === "IN_TRADE") {
          results.push(
            `${coin}: filled SHORT @ ${out.state.trade?.fillPrice ?? "?"}`,
          );
        } else if (out.state.state === "ORDERED") {
          results.push(
            `${coin}: order working @ ${out.state.order?.entry ?? "?"}`,
          );
        }
      } catch (e) {
        results.push(
          `${coin}: error ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    return {
      scanned: active.length,
      active: active.length,
      opened,
      closed,
      results: results.slice(0, 40),
    };
  },
});

// ── Manual entry points (panel) ──────────────────────────────────────────────

/**
 * Panel "Run now": one 4H pass without a heartbeat stamp.
 *
 * The return types are written out instead of inferred: `internal` is derived
 * from this module's own exports, so an inferred handler type would reference
 * itself (the same cycle cronWrappers.ts documents and annotates away).
 */
export const runFourHourNow = action({
  args: {},
  handler: async (
    ctx,
  ): Promise<{ scanned: number; armed: number; results: string[] }> =>
    await ctx.runAction(internal.shortEntry.fourHourTick, { cron: false }),
});

/** Panel "Run now": one 15m pass without a heartbeat stamp. */
export const runFifteenMinNow = action({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    scanned: number;
    active: number;
    opened: number;
    closed: number;
    results: string[];
  }> =>
    await ctx.runAction(internal.shortEntry.fifteenMinTick, { cron: false }),
});

/** Engine state for every coin (≤ 31 small docs) — the diagnostics surface. */
export const getEngineStates = query({
  args: {},
  handler: async (ctx) => await ctx.db.query("shortEntryState").collect(),
});

/**
 * KILL SWITCH (2026-10-22) — arm/disarm the short book.
 *
 * The book was retired: its three cron registrations are gone (crons.ts), so
 * no clock writes a row any more. This is the second, independent stop, because
 * the driver reads `paperAccount.enabled` on every pass as its own kill switch
 * — so a manual "Run now" from the panel must also enter nothing while the
 * book is disarmed. Kept as a public mutation rather than a hand-edited doc so
 * the change is auditable and reversible without a deployment.
 *
 * Re-arming the book needs BOTH: cron registrations restored AND this flipped
 * back to true.
 */
export const setShortBookEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args): Promise<{ ok: boolean; enabled: boolean | null }> => {
    const acc: any = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q: any) => q.eq("name", SHORT_ENTRY_BOOK))
      .first();
    if (!acc) return { ok: false, enabled: null };
    await ctx.db.patch(acc._id, { enabled: args.enabled });
    return { ok: true, enabled: args.enabled };
  },
});

/**
 * Unrealized P&L for the short book's open positions.
 *
 * Display only: realized P&L is owned by closePaperTrade (fees, funding,
 * slippage), so this uses the same gross − 2×taker-fee estimate the layer2
 * panel shows. It never writes.
 */
export const getShortOpenPnl = action({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    positions: Array<{
      id: string;
      coin: string;
      entryPrice: number;
      currentPrice: number;
      pnlUsd: number;
      winning: boolean;
      progressPct: number;
      distToSlPct: number;
      distToTpPct: number;
    }>;
    totalUnrealized: number;
    asOf: number;
  }> => {
    const open: Doc<"paperTrades">[] = await ctx.runQuery(
      api.paperTrading.getOpenBookTrades,
      {
        book: SHORT_ENTRY_BOOK,
      },
    );
    if (open.length === 0)
      return { positions: [], totalUnrealized: 0, asOf: Date.now() };

    const prices: Record<string, number> = await ctx.runAction(
      internal.priceRelay.layer2Prices,
      { pairs: open.map((t) => t.coin) },
    );

    // 0.06% taker each way — paperTrading's MEXC_TAKER_FEE_PCT, i.e. the fee the
    // close path actually charges. Maker fills (TP1) would be 0.02%, but the
    // estimate must never flatter an open position.
    const feePct = 0.06;
    const positions = open.map((t) => {
      const mark = prices[t.coin] ?? 0;
      const notional = t.entryPrice * t.sizeCoin;
      const gross = (t.entryPrice - mark) * t.sizeCoin; // SHORT
      const pnlUsd = gross - notional * ((feePct * 2) / 100);
      // Progress toward TP (0 at entry, 100 at TP1).
      const target = Math.abs(t.entryPrice - t.tpPrice);
      const progressPct =
        target > 0
          ? Math.max(0, Math.min(100, ((t.entryPrice - mark) / target) * 100))
          : 0;
      return {
        id: t._id,
        coin: t.coin,
        entryPrice: t.entryPrice,
        currentPrice: mark,
        pnlUsd,
        winning: pnlUsd > 0,
        progressPct,
        distToSlPct: mark > 0 ? Math.abs((mark - t.slPrice) / mark) * 100 : 0,
        distToTpPct: mark > 0 ? Math.abs((mark - t.tpPrice) / mark) * 100 : 0,
      };
    });
    return {
      positions,
      totalUnrealized: positions.reduce((s, p) => s + p.pnlUsd, 0),
      asOf: Date.now(),
    };
  },
});
