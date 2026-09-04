/**
 * Chart data — dashboard-only, NOT part of the trading engine.
 *
 * The Layer 2 chart (TradingView Lightweight Charts in Layer2Panel) renders
 * exact MEXC perpetual candles. MEXC's public API does not send CORS headers,
 * so a browser cannot fetch it directly — this action is the single relay.
 *
 * Cost discipline (per the 2026-09 I/O audit): this action is called ONLY
 * when the chart tab is open (on mount, on pair change, or a manual Refresh).
 * There is no cron and no polling interval. One chart open ≈ 1 function call
 * + 1 server-side MEXC fetch; markers come from the paperTrades query the
 * Layer 2 panel already subscribes to (no extra reads here).
 */
import { action } from "./_generated/server";
import { v } from "convex/values";
import { fetchKlines } from "../lib/mexc/mexcFetchers";

export const getChartKlines = action({
  args: {
    pair: v.string(),                        // base symbol, e.g. "SOL"
    interval: v.optional(v.string()),        // "15m" | "1h" | "4h" ...
    bars: v.optional(v.number()),            // default 400 (≈ 4.2 days of 15m)
  },
  handler: async (_ctx, args) => {
    const bars = Math.min(Math.max(Math.round(args.bars ?? 400), 50), 2000);
    const klines = await fetchKlines(args.pair, args.interval ?? "15m", bars);
    // Completed candles only (fetchKlines already excludes the live candle).
    return klines;
  },
});
