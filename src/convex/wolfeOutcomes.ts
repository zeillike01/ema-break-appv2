/**
 * WOLFE OUTCOMES + SYNC + REPORTS — actions only (they may call MEXC; mutations and
 * queries never do). Scheduled by crons.ts. None of this changes entry/exit logic.
 *
 *   wolfeOutcomeSync   hourly :31 — 24h/48h MFE/MAE for journaled signals, and
 *                      copies closed wolfe paper trades into `trades`.
 *   computeWolfeReport every 6h — per-configVersion report into `reports`.
 */
import { action, internalAction, type ActionCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { PaginationResult } from "convex/server";
import { internal } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import {
  buildVersionReport,
  dimsOf,
  excursionAfter,
  asExitReason,
  mapExitReason,
  type SignalRowLite,
  type TradeLike,
} from "../lib/wolfe-analytics";

const HOUR = 3_600_000;
const PAGE = 200;

async function logFailure(ctx: ActionCtx, where: string, e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  await ctx.runMutation(internal.wolfeLog.logError, { where, message }).catch(() => {});
}

export const wolfeOutcomeSync = internalAction({
  args: {},
  handler: async (ctx): Promise<{ outcomesWritten: number; expired: number; tradesClosed: number; errors: number }> => {
    const out = { outcomesWritten: 0, expired: 0, tradesClosed: 0, errors: 0 };
    try {
      const r = await backfillOutcomes(ctx);
      out.outcomesWritten = r.written;
      out.expired = r.expired;
    } catch (e) {
      out.errors++;
      await logFailure(ctx, "wolfeOutcomeSync.outcomes", e);
    }
    try {
      out.tradesClosed = await syncTradeExits(ctx);
    } catch (e) {
      out.errors++;
      await logFailure(ctx, "wolfeOutcomeSync.trades", e);
    }
    return out;
  },
});

/**
 * 48h excursion for journaled signals that lack it. R unit = the journal's
 * stopDist (== 1 ATR at signal). Rows older than bar retention get a
 * {complete:false} tombstone so each row is settled exactly once. The tick's
 * own sweeper owns the 24h fields; this fills only outcome48.
 */
async function backfillOutcomes(ctx: ActionCtx): Promise<{ written: number; expired: number }> {
  const now = Date.now();
  const pending: Doc<"wolfeSignals">[] = await ctx.runQuery(internal.wolfeLog.internalOutcomePending, {
    limit: 60,
  });
  let written = 0;
  let expired = 0;
  const bySymbol = new Map<string, Doc<"wolfeSignals">[]>();
  for (const s of pending) bySymbol.set(s.coin, [...(bySymbol.get(s.coin) ?? []), s]);
  for (const [symbol, signals] of bySymbol) {
    // Newest 400 closed 1H bars cover ~16 days; signals older than that expire.
    const bars = await fetchKlines(symbol, "1h", 400);
    if (!bars.length) continue;
    const oldest = bars[0].openTime;
    for (const s of signals) {
      if (!(s.stopDist > 0) || !(s.signalPrice > 0)) continue;
      if (s.signalTime < oldest) {
        await ctx.runMutation(internal.wolfeLog.patchOutcome48, {
          signalId: s._id,
          outcome48: { mfeR: 0, maeR: 0, complete: false },
        });
        expired++;
        continue;
      }
      const dir = s.type === "SHORT" ? "short" : "long";
      const w48 = bars
        .filter((k) => k.openTime > s.signalTime && k.openTime <= s.signalTime + 48 * HOUR)
        .map((k) => ({ high: k.high, low: k.low }));
      const complete48 = w48.length >= 48 && now >= s.signalTime + 49 * HOUR;
      const final = now >= s.signalTime + 49 * HOUR; // after this it can never complete later
      const ex48 = excursionAfter(w48, s.signalPrice, s.stopDist, dir);
      if (!ex48) continue;
      await ctx.runMutation(internal.wolfeLog.patchOutcome48, {
        signalId: s._id,
        outcome48: { ...ex48, complete: complete48 || final },
      });
      written++;
    }
  }
  return { written, expired };
}

/** Copies closed wolfe paper trades into `trades`, computing the derived fields. */
async function syncTradeExits(ctx: ActionCtx): Promise<number> {
  const open: Doc<"trades">[] = await ctx.runQuery(internal.wolfeLog.internalOpenTradeRows, { limit: 200 });
  if (!open.length) return 0;
  const ids = open.map((t) => t.signalId);
  const signals: Record<string, Doc<"wolfeSignals">> = await ctx.runQuery(internal.wolfeLog.internalSignalsByIds, { ids });
  let closed = 0;
  for (const t of open) {
    if (!t.paperTradeId) continue; // seeded fake rows have no paper twin
    const paperId: Id<"paperTrades"> = t.paperTradeId;
    const paper: Doc<"paperTrades"> | null = await ctx.runQuery(internal.wolfeLog.internalPaperTrade, { id: paperId });
    if (!paper || paper.status !== "closed" || paper.exitTime == undefined || paper.exitPrice == undefined) continue;
    const sig = signals[t.signalId];
    const R = Math.abs(paper.entryPrice - paper.slPrice);
    const mfeR = paper.mfeR ?? 0;
    const barsHeld = paper.barsHeld ?? 0;
    const epa = sig?.epaPrice;
    const denom = epa != null ? Math.abs(epa - paper.entryPrice) : 0;
    const pctToEpa = denom > 0 && R > 0 ? ((mfeR * R) / denom) * 100 : undefined;
    const exitReason = mapExitReason(paper.reason);
    await ctx.runMutation(internal.wolfeLog.closeTrade, {
      paperTradeId: paperId,
      exitTs: paper.exitTime,
      exitPrice: paper.exitPrice,
      exitReason,
      rMultiple: paper.realizedR ?? 0,
      mfeR,
      maeR: paper.maeR ?? 0,
      barsHeld,
      pctToEpa,
      targetBeforeEta:
        sig?.projectedEtaBars != null ? exitReason === "target" && barsHeld <= sig.projectedEtaBars : undefined,
      feesUsd: paper.totalFeesUsd ?? 0,
      fundingUsd: paper.fundingCostUsd ?? 0,
    });
    closed++;
  }
  return closed;
}

/**
 * Reads a journal row of either shape: current wolfeSignals, or a pre-merge
 * `signals` row (symbol/direction/ts/taken). Missing rows degrade to unknown.
 */
function signalLite(s: Record<string, unknown> | undefined): {
  taken: boolean;
  direction: string;
  signalTime: number;
  outcome48?: { mfeR: number; maeR: number; complete: boolean };
  dims: { symmetry: string; overshoot: string; trend: string; confirmation: string; atrRegime: string; session: string; regime?: string };
  regime: string;
} | null {
  if (!s) return null;
  const type = (s.type as string | undefined) ?? (s.direction as string | undefined) ?? "LONG";
  const direction = type.toUpperCase() === "SHORT" ? "short" : "long";
  const dims = dimsOf({
    symmetryRatio: s.symmetryRatio as number | undefined,
    overshootAtr: s.overshootAtr as number | undefined,
    withTrend: (s.withTrend as string | undefined) ?? undefined,
    confirmation: (s.confirmation as string | undefined) ?? "none",
    atrPercentile: s.atrPercentile as number | undefined,
    session: (s.session as string | undefined) ?? "unknown",
    trend4h: (s.trend4h as string | undefined) ?? undefined,
  });
  return {
    taken: (s.entered as boolean | undefined) ?? (s.taken as boolean | undefined) ?? false,
    direction,
    signalTime: (s.signalTime as number | undefined) ?? (s.ts as number | undefined) ?? 0,
    outcome48: s.outcome48 as { mfeR: number; maeR: number; complete: boolean } | undefined,
    dims,
    regime: ((s.trend4h as string | undefined) ?? (s.regime as string | undefined) ?? "unknown") as string,
  };
}

/** Reads every trade and signal of one configVersion, paging so no single query is unbounded. */
async function gatherVersion(
  ctx: ActionCtx,
  configVersionId: Id<"configVersions">,
): Promise<{ trades: TradeLike[]; signals: SignalRowLite[] }> {
  const trades: TradeLike[] = [];
  const signals: SignalRowLite[] = [];
  let cursor: string | null = null;
  let isDone = false;
  while (!isDone) {
    const page: PaginationResult<Doc<"trades">> = await ctx.runQuery(internal.wolfeLog.internalTradesPage, {
      configVersionId,
      paginationOpts: { numItems: PAGE, cursor },
    });
    const rows = page.page.filter((t) => t.isClosed && t.rMultiple != undefined && t.exitReason);
    const sigs = await ctx.runQuery(internal.wolfeLog.internalSignalsByIds, {
      ids: rows.map((t) => t.signalId),
    });
    for (const t of rows) {
      const lite = signalLite(sigs[t.signalId] as unknown as Record<string, unknown> | undefined);
      if (!lite || t.rMultiple == undefined) continue;
      const s = sigs[t.signalId];
      trades.push({
        entryTs: t.entryTs,
        realizedR: t.rMultiple,
        exitReason: asExitReason(t.exitReason ?? ""),
        barsHeld: t.barsHeld ?? undefined,
        etaBars: (s as { projectedEtaBars?: number } | undefined)?.projectedEtaBars ?? undefined,
        mfeR: t.mfeR ?? undefined,
        maeR: t.maeR ?? undefined,
        pctToEpa: t.pctToEpa ?? undefined,
        dims: lite.dims,
      });
    }
    cursor = page.continueCursor;
    isDone = page.isDone;
  }
  cursor = null;
  isDone = false;
  while (!isDone) {
    const page: PaginationResult<Doc<"wolfeSignals">> = await ctx.runQuery(internal.wolfeLog.internalJournalPage, {
      configVersionId,
      paginationOpts: { numItems: PAGE, cursor },
    });
    for (const s of page.page) {
      const lite = signalLite(s as unknown as Record<string, unknown>);
      if (lite) signals.push(lite);
    }
    cursor = page.continueCursor;
    isDone = page.isDone;
  }
  return { trades, signals };
}

export const computeWolfeReport = internalAction({
  args: {},
  handler: async (ctx): Promise<{ versions: number; written: number }> => {
    const versions = (await ctx.runQuery(internal.wolfeLog.internalConfigVersions, {}))
      .sort((a, b) => a.startedAt - b.startedAt);
    const written: string[] = [];
    let previous: { trades: TradeLike[]; label: string } | null = null;
    for (const version of versions) {
      try {
        const { trades, signals } = await gatherVersion(ctx, version._id);
        const label = `${version.codeVersion} ${version.configHash}`;
        const report = buildVersionReport({
          trades,
          signals,
          previousTrades: previous?.trades,
          previousVersionLabel: previous?.label,
        });
        await ctx.runMutation(internal.wolfeLog.putReport, {
          configVersionId: version._id,
          tradeCount: trades.length,
          payload: JSON.stringify({
            version: {
              codeVersion: version.codeVersion,
              configHash: version.configHash,
              gitCommit: version.gitCommit,
              startedAt: version.startedAt,
              swingLength: version.swingLength,
              symmetryRule: version.symmetryRule,
              stopRule: version.stopRule,
              targetRule: version.targetRule,
              exitRule: version.exitRule,
              riskPerTrade: version.riskPerTrade,
              confirmationRule: version.confirmationRule,
            },
            ...report,
          }),
        });
        written.push(label);
        previous = { trades, label };
      } catch (e) {
        await logFailure(ctx, "computeWolfeReport", e);
      }
    }
    return { versions: versions.length, written: written.length };
  },
});

/** Public manual trigger for the dashboard's "run now"; signed-in users only. */
export const runOutcomeSyncNow = action({
  args: {},
  handler: async (ctx): Promise<unknown> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("unauthenticated");
    return await ctx.runAction(internal.wolfeOutcomes.wolfeOutcomeSync, {});
  },
});
