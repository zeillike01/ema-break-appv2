/**
 * MINING EXPORT — one-call dump of all 4 active books' live trade data.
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

type Trade = {
  book?: string; variant?: string; coin: string; type: string;
  entryPrice: number; slPrice: number; tpPrice: number;
  status: string; entryTime: number; signalTime?: number; signalPrice?: number; confirmedAt?: number;
  exitPrice?: number; exitTime?: number; pnlUsd?: number; pnlPercent?: number;
  reason?: string; session?: string; regime?: string; volPct?: number;
  spreadPct?: number; mfeR?: number; maeR?: number;
  fibLevel?: number;
  volRatioAtEntry?: number; atrPctAtEntry?: number;
  btcTrendAtEntry?: string; btcChange1h?: number; btcSlopeRaw?: number;
  dayOfWeek?: number; realizedR?: number; barsHeld?: number;
  entrySlippageBps?: number; totalFeesUsd?: number; fundingCostUsd?: number;
  timeToMfe?: number; timeToMae?: number;
  htfEma20_4h?: number; htfEma50_4h?: number; htfTrend1h?: string;
  htfVol4h?: number; htfVol4hAvg?: number; distToSwingSr?: number;
  fundingRate?: number; openInterestDelta?: number; bidAskImbalance?: number;
  consecutiveStreak?: number; rollingWr20?: number; drawdownPct?: number; portfolioHeat?: number;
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
    avgFeesUsd: closed.length ? +(closed.reduce((s, t) => s + (t.totalFeesUsd ?? 0), 0) / closed.length).toFixed(4) : null,
    avgFundingUsd: closed.length ? +(closed.reduce((s, t) => s + (t.fundingCostUsd ?? 0), 0) / closed.length).toFixed(4) : null,
    avgTimeToMfe: closed.length ? +(closed.reduce((s, t) => s + (t.timeToMfe ?? 0), 0) / closed.length).toFixed(1) : null,
    avgTimeToMae: closed.length ? +(closed.reduce((s, t) => s + (t.timeToMae ?? 0), 0) / closed.length).toFixed(1) : null,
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
    const books = ["main", "fibonacci", "volume-spike", "session-spike", "ravs"];
    const results: Record<string, { before: number; after: number; closedPnl: number }> = {};

    for (const book of books) {
      const acc = accounts.find((a: any) => a.name === book);
      if (!acc) continue;
      const closedPnl = all
        .filter((t: any) => (t.book ?? "main") === book && t.status === "closed")
        .reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);
      const correct = acc.startBalance + closedPnl;
      results[book] = { before: +(acc.balance ?? 0).toFixed(2), after: +correct.toFixed(2), closedPnl: +closedPnl.toFixed(2) };
      if (Math.abs((acc.balance ?? 0) - correct) > 0.005) {
        await ctx.db.patch(acc._id, { balance: correct });
      }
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
    const all = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as Trade[];
    const books = ["main", "fibonacci", "volume-spike", "session-spike", "ravs"];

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
        byHtfTrend: groupBy(bt, (t) => t.htfTrend1h ?? null),
        byFundingRate: groupBy(bt, (t) => {
          const r = t.fundingRate;
          if (r == null) return null;
          return r < -0.0001 ? 'negative' : r > 0.0001 ? 'positive' : 'neutral';
        }),
        byStreak: groupBy(bt, (t) => {
          const s = t.consecutiveStreak;
          if (s == null) return null;
          if (s > 0) return 'win-' + s;
          if (s < 0) return 'loss-' + (-s);
          return 'none';
        }),
        byMfeCapture: groupBy(bt, (t) => {
          if (t.mfeR == null || t.realizedR == null || t.mfeR <= 0) return null;
          const ratio = t.realizedR / t.mfeR;
          if (ratio > 0.8) return 'high>80%';
          if (ratio > 0.5) return 'mid50-80%';
          return 'low<50%';
        }),
        byPortfolioHeat: groupBy(bt, (t) => {
          const h = t.portfolioHeat;
          if (h == null) return null;
          return h <= 1 ? '1' : h <= 2 ? '2' : h <= 3 ? '3' : '4+';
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
    return rows.map((r) => ({
      _id: r._id,
      book: r.book ?? "main",
      coin: r.coin,
      side: r.type,
      status: r.status,
      entryPrice: r.entryPrice,
      exitPrice: r.exitPrice,
      sl: r.slPrice,
      tp: r.tpPrice,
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
      tags: { session: r.session, regime: r.regime, volPct: r.volPct, spreadPct: r.spreadPct, fibLevel: r.fibLevel },
    }));
  },
});
