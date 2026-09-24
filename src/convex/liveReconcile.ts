"use node";

import { v } from "convex/values";
import { action } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { fetchAllTickers, fetchTickerPrice } from "../lib/mexc/mexcFetchers";
import { toMexcSymbol } from "../lib/tracked-pairs";
import {
  BRACKET_BACKSTOP_MS,
  fetchOpenPositions,
  reconcileLiveCloseIntents,
  reconcilePendingLiveEntries,
  reconstructClosedPnl,
  submitLiveMarketClose,
} from "./liveBroker";
import {
  estimateExit,
  matchPositionEntry,
  expectedExitPrice,
  expectedMarketExitPrice,
  manualCloseAck,
  nameExitFromFill,
  recordLiveCloseWrite,
} from "../lib/live-math";

/**
 * Crash-recovery pass for the real-money book. It is deliberately separate
 * from market-sensitive entry/exit actions: reconciliation is safe to run on a
 * short cadence, while the existing L1/L2/live cadences remain unchanged.
 */
export const reconcileLiveIntents = action({
  args: {},
  handler: async (ctx) => {
    const entries = await reconcilePendingLiveEntries(ctx);
    const closes = await reconcileLiveCloseIntents(ctx);
    const result = {
      status: "ok",
      entries,
      closes,
      pending: entries.pending + closes.pending,
      settled: entries.opened + closes.settled,
      failed: entries.failed + closes.failed,
    };
    await ctx.runMutation(api.liveEngine.setLiveMeta, {
      lastScanAt: Date.now(),
      lastScanResult:
        `INTENT RECONCILIATION — entries ${entries.opened} opened/${entries.pending} pending/${entries.failed} failed · ` +
        `closes ${closes.settled} settled/${closes.pending} pending/${closes.failed} failed`,
    }).catch(() => {});
    return result;
  },
});

async function priceMapFor(pairs: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let tickers: Awaited<ReturnType<typeof fetchAllTickers>> | undefined;
  try {
    tickers = await fetchAllTickers();
  } catch {
    tickers = undefined;
  }
  const missing = tickers
    ? pairs.filter((pair) => !((tickers!.get(pair)?.last ?? 0) > 0))
    : pairs;
  await Promise.all(
    missing.map(async (pair) => {
      try {
        const value = await fetchTickerPrice(pair);
        if (value > 0) out.set(pair, value);
      } catch {
        // Keep the row open; a ticker failure is not a close.
      }
    }),
  );
  if (tickers) {
    for (const pair of pairs) {
      const value = tickers.get(pair)?.last;
      if (value != null && value > 0) out.set(pair, value);
    }
  }
  return out;
}

/**
 * Live settlement worker used by the cron wrapper. Every market close claims a
 * durable close intent; every position lookup is side-aware. The old raw-order
 * path is intentionally not used here.
 */
export const liveExitTickSafe = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; checked: number; closed: number; results: string[] }> => {
    await ctx.runMutation(internal.heartbeat.record, { job: "live-exit" }).catch(() => {});
    const openTrades: any[] = await ctx.runQuery(api.liveEngine.getLiveOpenTrades);
    const now = Date.now();
    const results: string[] = [];
    if (openTrades.length === 0) {
      await ctx.runMutation(api.liveEngine.setLiveMeta, {
        lastExitAt: now,
        lastExitResult: "no open positions",
      }).catch(() => {});
      return { status: "ok", checked: 0, closed: 0, results: ["no open live positions"] };
    }

    const reconciled = await reconcileLiveCloseIntents(ctx);
    if (reconciled.results.length) results.push(...reconciled.results);
    let positions: Awaited<ReturnType<typeof fetchOpenPositions>>;
    try {
      positions = await fetchOpenPositions();
    } catch (e: any) {
      const note = `open positions fetch failed — no ledger closes fabricated: ${e?.message ?? e}`;
      await ctx.runMutation(api.liveEngine.setLiveMeta, {
        lastExitAt: now,
        lastExitResult: note,
      }).catch(() => {});
      return { status: "error", checked: openTrades.length, closed: 0, results: [note] };
    }

    const priceMap = await priceMapFor([...new Set(openTrades.map((t) => t.coin))]);
    let closed = 0;
    for (const trade of openTrades) {
      const side: "LONG" | "SHORT" = trade.type === "LONG" ? "LONG" : "SHORT";
      const sym = toMexcSymbol(trade.coin);
      const pos = matchPositionEntry(positions, sym, side === "LONG" ? 1 : 2);
      const price = priceMap.get(trade.coin);
      if (!pos) {
        const recon = await reconstructClosedPnl({
          coin: trade.coin,
          type: trade.type,
          entryTime: trade.entryTime,
          entryPrice: trade.entryPrice,
          volContracts: trade.volContracts,
          notionalUsd: trade.notionalUsd,
          slPrice: trade.slPrice,
        });
        if (!recon) {
          results.push(`${trade.coin}: position absent but no close fill recovered — remains open/pending`);
          continue;
        }
        const named = nameExitFromFill({
          fillPrice: recon.exitPrice,
          slPrice: trade.slPrice,
          tpPrice: trade.tpPrice,
          trailLockPrice: trade.trailLockPrice,
        });
        const write = await recordLiveCloseWrite(() =>
          ctx.runMutation(api.liveEngine.markLiveClosed, {
            id: trade._id,
            exitPrice: recon.exitPrice,
            exitTime: now,
            reason: named.name,
            pnlUsd: recon.pnlUsd,
            realizedR: recon.realizedR,
            feesUsd: recon.feesUsd,
          }),
        );
        if (write === "recorded") closed++;
        results.push(`${trade.coin}: off-engine ${named.name} reconciled (${write})`);
        continue;
      }
      if (!price || price <= 0) {
        results.push(`${trade.coin}: holding — ticker unavailable`);
        continue;
      }

      const isLong = side === "LONG";
      const sl = Number(trade.slPrice);
      const tp = Number(trade.tpPrice);
      let trigger: "Stop Loss" | "Take Profit" | null = null;
      if (isLong) {
        if (price <= sl) trigger = "Stop Loss";
        else if (tp > 0 && price >= tp) trigger = "Take Profit";
      } else if (price >= sl) trigger = "Stop Loss";
      else if (tp > 0 && price <= tp) trigger = "Take Profit";

      if (!trigger) {
        if (trade.exchangeStop && trade.bracketBreachSince != null) {
          await ctx.runMutation(api.liveEngine.setLiveBracketBreach, { id: trade._id }).catch(() => {});
        }
        results.push(`${trade.coin}: holding (${price.toFixed(6)})`);
        continue;
      }
      if (trade.exchangeStop) {
        const breachAt = trade.bracketBreachSince ?? now;
        if (trade.bracketBreachSince == null) {
          await ctx.runMutation(api.liveEngine.setLiveBracketBreach, { id: trade._id, since: now }).catch(() => {});
        }
        if (now - breachAt < BRACKET_BACKSTOP_MS) {
          results.push(`${trade.coin}: ${trigger} breached — exchange bracket owns the close`);
          continue;
        }
      }

      const closeVol = pos.vol > 0 ? Math.min(trade.volContracts, pos.vol) : trade.volContracts;
      if (!(closeVol > 0)) {
        results.push(`${trade.coin}: ${trigger} detected but no closeable volume`);
        continue;
      }
      const expectedExit = trigger === "Stop Loss"
        ? expectedExitPrice({ trigger, side, slPrice: sl, tpPrice: tp })
        : expectedExitPrice({ trigger, side, slPrice: sl, tpPrice: tp });
      const ratio = trade.volContracts > 0 ? Math.min(1, closeVol / trade.volContracts) : 1;
      const estimate = estimateExit({
        notionalUsd: (trade.notionalUsd ?? 0) * ratio,
        entryPrice: pos.avgPrice || trade.entryPrice,
        exitPrice: expectedExit,
        side,
        slPrice: sl,
      });
      const submitted = await submitLiveMarketClose({
        ctx,
        trade,
        symbol: sym,
        side,
        closeVol,
        reason: trigger,
        expectedExit,
        exitTime: now,
        pnlUsd: estimate.pnlUsd,
        realizedR: estimate.realizedR,
        feesUsd: estimate.fees,
      });
      if (submitted.writeState === "recorded") closed++;
      results.push(
        `${trade.coin}: ${trigger} close ${submitted.writeState}` +
          (submitted.orderId ? ` order ${submitted.orderId}` : "") +
          (submitted.error ? ` — ${submitted.error}` : ""),
      );
    }

    await ctx.runMutation(api.liveEngine.setLiveMeta, {
      lastExitAt: now,
      lastExitResult: `${openTrades.length} checked · ${closed} closed · ${reconciled.pending} close intent(s) pending`,
    }).catch(() => {});
    return { status: "ok", checked: openTrades.length, closed, results };
  },
});

/** Manual close adapter with the same durable fence and side-aware match. */
export const manualCloseLiveTradeSafe = action({
  args: { id: v.id("liveTrades") },
  handler: async (ctx, args): Promise<{ ok: boolean; reason?: string }> => {
    const open: any[] = await ctx.runQuery(api.liveEngine.getLiveOpenTrades);
    const trade = open.find((row) => row._id === args.id);
    if (!trade) return { ok: false, reason: "trade is not open" };
    const side: "LONG" | "SHORT" = trade.type === "LONG" ? "LONG" : "SHORT";
    const sym = toMexcSymbol(trade.coin);
    let positions: Awaited<ReturnType<typeof fetchOpenPositions>>;
    try {
      positions = await fetchOpenPositions();
    } catch (e: any) {
      return { ok: false, reason: `exchange position lookup failed: ${e?.message ?? e}` };
    }
    const pos = matchPositionEntry(positions, sym, side === "LONG" ? 1 : 2);
    if (!pos) {
      const recon = await reconstructClosedPnl({
        coin: trade.coin,
        type: trade.type,
        entryTime: trade.entryTime,
        entryPrice: trade.entryPrice,
        volContracts: trade.volContracts,
        notionalUsd: trade.notionalUsd,
        slPrice: trade.slPrice,
      });
      if (!recon) return { ok: false, reason: "position absent and no exchange fill was recoverable" };
      const named = nameExitFromFill({
        fillPrice: recon.exitPrice,
        slPrice: trade.slPrice,
        tpPrice: trade.tpPrice,
        trailLockPrice: trade.trailLockPrice,
      });
      const write = await recordLiveCloseWrite(() =>
        ctx.runMutation(api.liveEngine.markLiveClosed, {
          id: trade._id,
          exitPrice: recon.exitPrice,
          exitTime: Date.now(),
          reason: named.name,
          pnlUsd: recon.pnlUsd,
          realizedR: recon.realizedR,
          feesUsd: recon.feesUsd,
        }),
      );
      return manualCloseAck({ reportedOk: write === "recorded", stillOpen: write !== "recorded", reason: `${named.name}: ${write}` });
    }
    const price = await fetchTickerPrice(trade.coin);
    if (!(price > 0)) return { ok: false, reason: "ticker unavailable" };
    const closeVol = pos.vol > 0 ? Math.min(trade.volContracts, pos.vol) : trade.volContracts;
    const expectedExit = expectedMarketExitPrice({ side, price });
    const ratio = trade.volContracts > 0 ? Math.min(1, closeVol / trade.volContracts) : 1;
    const estimate = estimateExit({
      notionalUsd: (trade.notionalUsd ?? 0) * ratio,
      entryPrice: pos.avgPrice || trade.entryPrice,
      exitPrice: expectedExit,
      side,
      slPrice: trade.slPrice,
    });
    const submitted = await submitLiveMarketClose({
      ctx,
      trade,
      symbol: sym,
      side,
      closeVol,
      reason: "Manual close",
      expectedExit,
      exitTime: Date.now(),
      pnlUsd: estimate.pnlUsd,
      realizedR: estimate.realizedR,
      feesUsd: estimate.fees,
    });
    const stillOpen = submitted.writeState !== "recorded" && submitted.writeState !== "already-closed";
    return manualCloseAck({
      reportedOk: submitted.writeState === "recorded",
      stillOpen,
      reason: submitted.error ?? `close intent ${submitted.writeState}`,
    });
  },
});
