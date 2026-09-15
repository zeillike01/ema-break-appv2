import { v } from "convex/values";
import { action } from "./_generated/server";
import { api } from "./_generated/api";
import { fetchTickerPrice } from "../lib/mexc/mexcFetchers";

const TAKER_FEE_PCT = 0.06; // MEXC futures taker — matches paperTrading's fee model

/**
 * Live PnL for PROXY BOOK open positions — the proxy twin of
 * paperTrading.getLayer2OpenPnl, so both books' UIs read unrealized R the same
 * way. Per-position MEXC ticker → mark price → PnL in USD + R (vs the stored
 * SL distance) + progress toward TP + distance to SL/TP in %. Fail-open per
 * position (currentPrice 0 → UI shows "—"), never throws the whole snapshot.
 *
 * Note this is a VIEW only — the book's exits still fire on the 5m exit cron
 * against closed-bar first-touch. Nothing here moves the book.
 */
export const getProxyOpenPnl = action({
  args: {},
  handler: async (ctx): Promise<{
    positions: Array<{
      id: string; coin: string; type: string;
      entryPrice: number; currentPrice: number;
      pnlUsd: number; pnlR: number; winning: boolean;
      progressPct: number; distToSlPct: number; distToTpPct: number;
    }>;
    totalUnrealized: number; totalUnrealizedR: number; asOf: number;
  }> => {
    // Open-only scoped read (by_book_status index) — mirrors the layer2
    // action's open-only pattern so the poll stays cheap while visible.
    const open = (await ctx.runQuery(api.proxyEngine.getProxyOpenTrades)) as any[];
    if (open.length === 0) return { positions: [], totalUnrealized: 0, totalUnrealizedR: 0, asOf: Date.now() };

    const positions = await Promise.all(
      open.map(async (t: any) => {
        try {
          const price = await fetchTickerPrice(t.coin);
          if (!(price > 0)) throw new Error("no ticker price");
          const side = t.type === "LONG" ? 1 : -1;
          const slDist = Math.abs(t.entryPrice - t.slPrice); // 1R in price units
          const grossUsd = (price - t.entryPrice) * t.sizeCoin * side;
          const estFees = t.entryPrice * t.sizeCoin * ((TAKER_FEE_PCT * 2) / 100);
          const pnlUsd = grossUsd - estFees;
          const pnlR = slDist > 0 ? ((price - t.entryPrice) * side) / slDist : 0;
          return {
            id: t._id as string,
            coin: t.coin as string,
            type: t.type as string,
            entryPrice: t.entryPrice as number,
            currentPrice: price,
            pnlUsd,
            pnlR,
            winning: pnlUsd > 0,
            progressPct: Math.max(0, Math.min(100,
              t.type === "LONG"
                ? ((price - t.entryPrice) / (t.tpPrice - t.entryPrice)) * 100
                : ((t.entryPrice - price) / (t.entryPrice - t.tpPrice)) * 100,
            )),
            distToSlPct: Math.abs((price - t.slPrice) / price) * 100,
            distToTpPct: Math.abs((t.tpPrice - price) / price) * 100,
          };
        } catch {
          return {
            id: t._id as string,
            coin: t.coin as string,
            type: t.type as string,
            entryPrice: t.entryPrice as number,
            currentPrice: 0,
            pnlUsd: 0,
            pnlR: 0,
            winning: false,
            progressPct: 0,
            distToSlPct: 0,
            distToTpPct: 0,
          };
        }
      }),
    );

    const totalUnrealized = positions.reduce((s, p) => s + p.pnlUsd, 0);
    const totalUnrealizedR = positions.reduce((s, p) => s + p.pnlR, 0);
    return { positions, totalUnrealized, totalUnrealizedR, asOf: Date.now() };
  },
});
