/**
 * chart-proxy — Minimal Convex HTTP deployment
 *
 * Purpose: Proxy MEXC public API so the chart.html can fetch from browser
 * without CORS issues. This deployment has:
 *   - NO database
 *   - NO cron jobs
 *   - NO function calls beyond what the chart triggers
 *   - Just 2 HTTP routes: klines + ticker
 *
 * Deploy separately from the main bot to keep chart usage
 * completely outside the main deployment's 1M/month quota.
 */
import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";

const http = httpRouter();
const MEXC = "https://contract.mexc.com";

// ── MEXC klines proxy ──────────────────────────────────────────────
http.route({
  path: "/api/mexc",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const url = new URL(request.url);
    const ep = url.searchParams.get("endpoint");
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

// ── CORS preflight ──────────────────────────────────────────────────
http.route({
  path: "/api/mexc",
  method: "OPTIONS",
  handler: httpAction(async () => {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "86400",
      },
    });
  }),
});

export default http;
