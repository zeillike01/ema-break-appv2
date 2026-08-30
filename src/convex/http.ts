import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api } from "./_generated/api";
import { auth } from "./auth";

const http = httpRouter();

auth.addHttpRoutes(http);

// ── MEXC public-data proxy ──────────────────────────────────────
// The browser can't call contract.mexc.com directly (no CORS header).
// This route proxies klines + ticker so the chart.html can fetch freely.
const MEXC = "https://contract.mexc.com";

http.route({
  path: "/api/mexc",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const url = new URL(request.url);
    const ep = url.searchParams.get("endpoint"); // "kline" or "ticker"
    const symbol = url.searchParams.get("symbol") ?? "SOL_USDT";
    const interval = url.searchParams.get("interval") ?? "Min15";
    const limit = url.searchParams.get("limit") ?? "500";

    let target = "";
    if (ep === "kline") {
      target = `${MEXC}/api/v1/contract/kline/${symbol}?interval=${interval}&limit=${limit}`;
    } else if (ep === "ticker") {
      target = `${MEXC}/api/v1/contract/ticker?symbol=${symbol}`;
    } else {
      return new Response(JSON.stringify({ error: "bad endpoint" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    try {
      const res = await fetch(target);
      const data = await res.json();
      return new Response(JSON.stringify(data), {
        status: res.status,
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=2",
        },
      });
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    }
  }),
});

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
