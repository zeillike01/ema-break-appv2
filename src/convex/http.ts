import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api } from "./_generated/api";
import { auth } from "./auth";

const http = httpRouter();

auth.addHttpRoutes(http);

// NOTE: /api/mexc moved to separate chart-proxy deployment
// to keep chart usage outside this deployment's 1M/month quota.

// ── Bot trades endpoint (public, read-only) ─────────────────────
// Returns paperTrades for a given coin so chart.html can overlay
// entry/exit markers on the candlestick chart.
http.route({
  path: "/api/trades",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const coin = url.searchParams.get("coin"); // e.g. "SOL"
    if (!coin) {
      return new Response(JSON.stringify({ error: "?coin=SOL required" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const all = await ctx.runQuery(api.paperTrading.getAllTradesRaw);
    const trades = all
      .filter((t: any) => t.coin === coin)
      .sort((a: any, b: any) => (a.entryTime ?? 0) - (b.entryTime ?? 0))
      .slice(-50) // last 50 trades max
      .map((t: any) => ({
        id: t._id,
        coin: t.coin,
        type: t.type,
        book: t.book,
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        status: t.status,
        slPrice: t.slPrice,
        tpPrice: t.tpPrice,
        pnlUsd: t.pnlUsd,
        reason: t.reason,
        fibLevel: t.fibLevel,
        session: t.session,
        volRatioAtEntry: t.volRatioAtEntry,
      }));

    return new Response(JSON.stringify({ trades }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=5",
      },
    });
  }),
});

export default http;
