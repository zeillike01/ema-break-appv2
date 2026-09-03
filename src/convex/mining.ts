/**
 * MINING EXPORT — one-call dump of all active books' live trade data
 * (main, fibonacci, layer2).
 *
 * Run anytime with:
 *   bun convex run mining:exportTrades > /tmp/live-trades.json
 *
 * Returns:
 *   - per-book summary (trades, WR, PnL, avg MAE/MFE)
 *   - session × book breakdown (does each book only work in some sessions?)
 *   - regime × book breakdown (trend-up / trend-down / chop)
 *   - winner retrace profile (how deep do winners pull back, in R?)
 *   - delay stats (signal → fill, per book)
 *   - the full tagged trade dump for offline analysis
 *
 * This feeds the month-end tuning protocol: mine on weeks 1–3, validate
 * on week 4, forward-test before believing anything.
 */
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { bookSeedBalance } from "../lib/trade-utils";

type Trade = {
  book?: string; variant?: string; coin: string; type: string;
  entryPrice: number; slPrice: number; tpPrice: number;
  status: string; entryTime: number; signalTime?: number; confirmedAt?: number;
  exitPrice?: number; exitTime?: number; pnlUsd?: number; pnlPercent?: number;
  reason?: string; session?: string; regime?: string; volPct?: number;
  spreadPct?: number; mfeR?: number; maeR?: number;
  fibLevel?: number;
  volRatioAtEntry?: number; atrPctAtEntry?: number;
  btcTrendAtEntry?: string; btcChange1h?: number; btcSlopeRaw?: number;
  dayOfWeek?: number; realizedR?: number; barsHeld?: number;
  // ── Layer 2 / enrichment extras — carried so per-book breakdowns can use them ──
  longScore?: number; shortScore?: number;
  fundingRate?: number; openInterestDelta?: number; bidAskImbalance?: number;
  htfEma20_4h?: number; htfEma50_4h?: number; htfTrend1h?: string;
  htfVol4h?: number; htfVol4hAvg?: number; distToSwingSr?: number;
  pairVsBtc1h?: number; consecutiveStreak?: number; rollingWr20?: number;
  totalFeesUsd?: number; fundingCostUsd?: number; entrySlippageBps?: number;
  timeToMfe?: number; timeToMae?: number; durationBucket?: string;
  volAtEntry?: number; volAtExit?: number; volDelta?: number;
  mfeCaptureRatio?: number; btcMoveDuringTrade?: number; ethMoveDuringTrade?: number;
};

function summarize(trades: Trade[]) {
  const closed = trades.filter((t) => t.status === "closed");
  const wins = closed.filter((t) => (t.pnlUsd ?? 0) > 0);
  const totalPnl = closed.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const grossWin = wins.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const grossLoss = Math.abs(closed.filter((t) => (t.pnlUsd ?? 0) <= 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
  const maeOf = (arr: Trade[]) => {
    const v = arr.map((t) => t.maeR).filter((x): x is number => typeof x === "number");
    return v.length ? +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(2) : null;
  };
  const mfeOf = (arr: Trade[]) => {
    const v = arr.map((t) => t.mfeR).filter((x): x is number => typeof x === "number");
    return v.length ? +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(2) : null;
  };
  const delays = trades
    .map((t) => (t.signalTime && t.confirmedAt ? (t.confirmedAt - t.signalTime) / 60_000 : null))
    .filter((x): x is number => x !== null);
  return {
    trades: trades.length,
    closed: closed.length,
    open: trades.length - closed.length,
    winRate: closed.length ? +((wins.length / closed.length) * 100).toFixed(1) : null,
    totalPnl: +totalPnl.toFixed(2),
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : null,
    avgMaeR: maeOf(closed),
    avgMfeR: mfeOf(closed),
    avgDelayMin: delays.length ? +(delays.reduce((s, x) => s + x, 0) / delays.length).toFixed(1) : null,
    maxDelayMin: delays.length ? Math.max(...delays) : null,
  };
}

function groupBy(trades: Trade[], key: (t: Trade) => string | null | undefined) {
  const out: Record<string, Trade[]> = {};
  for (const t of trades) {
    const k = key(t);
    if (!k) continue;
    (out[k] ??= []).push(t);
  }
  const summarized: Record<string, ReturnType<typeof summarize>> = {};
  for (const [k, arr] of Object.entries(out)) summarized[k] = summarize(arr);
  return summarized;
}

/**
 * One-time reconciliation: the old closeTrade bug leaked every book's P&L
 * into the MAIN balance. This resets each book's balance to
 * startBalance + (its OWN closed PnL) and zeroes trail state on open trades
 * of fixed-TP books (the main engine used to touch them via the getTrades
 * leak). Idempotent — safe to run repeatedly.
 */
export const reconcileBalances = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const accounts = await ctx.db.query("paperAccount").collect();
    // session-spike kept for legacy reconciliation; layer2 was previously
    // missing from this list (and had no account at all) so its P&L was never
    // tracked in any balance.
    const books = ["main", "fibonacci", "session-spike", "layer2"];
    const results: Record<string, { before: number; after: number; closedPnl: number }> = {};

    for (const book of books) {
      const acc = await reconcileOneBook(ctx, accounts, all, book);
      if (!acc) continue;
      const closedTrades = all.filter(
        (t: any) => (t.book ?? "main") === book && t.status === "closed",
      );
      const closedPnl = closedTrades.reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);
      const correct = (acc.startBalance ?? 150) + closedPnl;
      results[book] = { before: +(acc.balance ?? 0).toFixed(2), after: +correct.toFixed(2), closedPnl: +closedPnl.toFixed(2) };
      if (Math.abs((acc.balance ?? 0) - correct) > 0.005) {
        await ctx.db.patch(acc._id, { balance: correct });
      }
    }

    // Layer 2 never had an account — find-or-create, seeded with its own
    // closed P&L so historical results are not lost. Accounts for the other
    // books already exist (created by their engines); layer2's was missing.
    async function reconcileOneBook(
      ctx: any,
      accounts: any[],
      all: any[],
      book: string,
    ) {
      let acc = accounts.find((a: any) => a.name === book);
      if (!acc && book === "layer2") {
        const closedTrades = all.filter(
          (t: any) => (t.book ?? "main") === book && t.status === "closed",
        );
        const id = await ctx.db.insert("paperAccount", {
          name: "layer2",
          balance: bookSeedBalance(150, closedTrades),
          startBalance: 150,
          enabled: true,
          pairs: [],
          strategyVersion: "layer2-v1",
          lastSignalTimes: {},
          totalScans: 0,
        });
        return await ctx.db.get(id);
      }
      return acc;
    }

    // Zero stale trail state on fixed-TP books' open trades
    let zeroed = 0;
    for (const t of all) {
      const b = t.book ?? "main";
      if (b !== "main" && t.status === "open" && ((t.trailPeakR ?? 0) !== 0 || (t.trailLockPrice ?? 0) !== 0)) {
        await ctx.db.patch(t._id, { trailPeakR: 0, trailLockPrice: 0 });
        zeroed++;
      }
    }
    return { results, zeroed };
  },
});

export const exportTrades = action({
  args: {},
  handler: async (ctx) => {
    const raw = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
    // Normalize old schema (side/sl/tp/tags) to new schema (type/slPrice/tpPrice/top-level)
    const all: Trade[] = raw.map((r) => ({
      ...r,
      type: r.type ?? r.side,
      slPrice: r.slPrice ?? r.sl,
      tpPrice: r.tpPrice ?? r.tp,
      session: r.session ?? r.tags?.session,
      regime: r.regime ?? r.tags?.regime,
      volPct: r.volPct ?? r.tags?.volPct,
      spreadPct: r.spreadPct ?? r.tags?.spreadPct,
      fibLevel: r.fibLevel ?? r.tags?.fibLevel,
    }));
    const books = ["main", "fibonacci", "layer2"];

    const perBook: Record<string, any> = {};
    for (const b of books) {
      const bt = all.filter((t) => (t.book ?? "main") === b);
      if (bt.length === 0) continue;
      perBook[b] = {
        summary: summarize(bt),
        bySession: groupBy(bt, (t) => t.session),
        byRegime: groupBy(bt, (t) => t.regime),
        byCoin: groupBy(bt, (t) => t.coin),
        byFibLevel: groupBy(bt, (t) => t.fibLevel != null ? String(t.fibLevel) : null),
        byBtcTrend: groupBy(bt, (t) => t.btcTrendAtEntry ?? null),
        byDayOfWeek: groupBy(bt, (t) => t.dayOfWeek != null ? ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][t.dayOfWeek] : null),
        byVolRatio: groupBy(bt, (t) => {
          const r = t.volRatioAtEntry;
          if (r == null) return null;
          return r < 2.5 ? '2-2.5x' : r < 3 ? '2.5-3x' : r < 4 ? '3-4x' : r < 5 ? '4-5x' : '5x+';
        }),
        byDirection: groupBy(bt, (t) => t.type),
        // Layer 2 conviction: does the score of the side we took predict outcomes?
        byScore: groupBy(bt, (t) => {
          const s = t.type === "LONG" ? t.longScore : t.shortScore;
          if (s == null) return null;
          return s >= 20 ? "20+" : s >= 10 ? "10-20" : s >= 0 ? "0-10" : "negative";
        }),
        // Funding alignment at entry (negative funding favors longs, high positive favors shorts)
        byFunding: groupBy(bt, (t) => {
          const f = t.fundingRate;
          if (f == null) return null;
          return f < 0 ? "negative" : f > 0.0002 ? "high>0.0002" : "neutral";
        }),
        byHtfTrend: groupBy(bt, (t) => t.htfTrend1h ?? null),
        byDuration: groupBy(bt, (t) => t.durationBucket ?? null),
        byVolDelta: groupBy(bt, (t) => {
          const d = t.volDelta;
          if (d == null) return null;
          return d > 0.1 ? "expand>0.1" : d < -0.1 ? "contract<-0.1" : "flat";
        }),
      };
    }

    // Winner retrace profile: for closed WINNERS, how deep did they pull
    // back (maeR) relative to how far they ran (mfeR)? This tunes the ratchet.
    const winnerProfiles = all
      .filter((t) => t.status === "closed" && (t.pnlUsd ?? 0) > 0 && typeof t.maeR === "number")
      .map((t) => ({
        book: t.book ?? "main", coin: t.coin, type: t.type,
        mfeR: t.mfeR, maeR: t.maeR, pnlUsd: +(t.pnlUsd ?? 0).toFixed(2),
        reason: t.reason,
      }))
      .sort((a, b) => (b.mfeR ?? 0) - (a.mfeR ?? 0));

    // Volatility buckets: does high volPct help or hurt each book?
    const volBucket = (v?: number) =>
      v === undefined ? null : v < 0.4 ? "low<0.4" : v < 0.8 ? "mid0.4-0.8" : "high>0.8";
    const byVol: Record<string, any> = {};
    for (const t of all) {
      const b = volBucket(t.volPct);
      if (!b) continue;
      const k = `${t.book ?? "main"}|${b}`;
      (byVol[k] ??= { trades: 0, pnl: 0, wins: 0 });
      byVol[k].trades++;
      byVol[k].pnl = +(byVol[k].pnl + (t.pnlUsd ?? 0)).toFixed(2);
      if ((t.pnlUsd ?? 0) > 0) byVol[k].wins++;
    }

    // Fibonacci level breakdown: per-book performance by fib level
    const byFib: Record<string, { trades: number; wins: number; pnl: number }> = {};
    for (const t of all) {
      const fb = t.fibLevel;
      if (fb == null) continue;
      const k = `${t.book ?? "main"}|${fb}`;
      (byFib[k] ??= { trades: 0, wins: 0, pnl: 0 });
      byFib[k].trades++;
      byFib[k].pnl = +(byFib[k].pnl + (t.pnlUsd ?? 0)).toFixed(2);
      if ((t.pnlUsd ?? 0) > 0) byFib[k].wins++;
    }

    return {
      exportedAt: Date.now(),
      totalTrades: all.length,
      perBook,
      winnerProfiles,
      byVolatility: byVol,
      byFibLevel: byFib,
      trades: all, // full dump — every tag, every trade
    };
  },
});

/** Lightweight query: return all paper trades (no enrichment). Used by verifyTrades action. */
export const getAllTrades = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("paperTrades").collect();
    return rows.map((r: any) => ({
      _id: r._id,
      book: r.book ?? "main",
      coin: r.coin,
      // Handle both old schema (side) and new schema (type)
      side: r.type ?? r.side,
      type: r.type ?? r.side,
      status: r.status,
      entryPrice: r.entryPrice,
      exitPrice: r.exitPrice,
      // Handle both old schema (sl/tp) and new schema (slPrice/tpPrice)
      sl: r.slPrice ?? r.sl,
      tp: r.tpPrice ?? r.tp,
      slPrice: r.slPrice ?? r.sl,
      tpPrice: r.tpPrice ?? r.tp,
      leverage: r.leverage,
      pnlUsd: r.pnlUsd,
      pnlPercent: r.pnlPercent,
      maeR: r.maeR,
      mfeR: r.mfeR,
      trailPeakR: r.trailPeakR,
      entryTime: r.entryTime,
      exitTime: r.exitTime,
      signalTime: r.signalTime,
      confirmedAt: r.confirmedAt,
      reason: r.reason,
      // Handle both old schema (tags.session) and new schema (session)
      session: r.session ?? r.tags?.session,
      regime: r.regime ?? r.tags?.regime,
      volPct: r.volPct ?? r.tags?.volPct,
      spreadPct: r.spreadPct ?? r.tags?.spreadPct,
      fibLevel: r.fibLevel ?? r.tags?.fibLevel,
      volRatioAtEntry: r.volRatioAtEntry,
      btcTrendAtEntry: r.btcTrendAtEntry,
      totalFeesUsd: r.totalFeesUsd,
      fundingCostUsd: r.fundingCostUsd,
      fundingRate: r.fundingRate,
      openInterestDelta: r.openInterestDelta,
      bidAskImbalance: r.bidAskImbalance,
      htfEma20_4h: r.htfEma20_4h,
      htfEma50_4h: r.htfEma50_4h,
      htfTrend1h: r.htfTrend1h,
      distToSwingSr: r.distToSwingSr,
      pairVsBtc1h: r.pairVsBtc1h,
      longScore: r.longScore,
      shortScore: r.shortScore,
      durationBucket: r.durationBucket,
      mfeCaptureRatio: r.mfeCaptureRatio,
      volAtEntry: r.volAtEntry,
      volAtExit: r.volAtExit,
      volDelta: r.volDelta,
      btcMoveDuringTrade: r.btcMoveDuringTrade,
      ethMoveDuringTrade: r.ethMoveDuringTrade,
      entrySlippageBps: r.entrySlippageBps,
      barsHeld: r.barsHeld,
      realizedR: r.realizedR,
      tags: { session: r.session ?? r.tags?.session, regime: r.regime ?? r.tags?.regime, volPct: r.volPct ?? r.tags?.volPct, spreadPct: r.spreadPct ?? r.tags?.spreadPct, fibLevel: r.fibLevel ?? r.tags?.fibLevel },
    }));
  },
});
