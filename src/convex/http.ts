import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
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

export default http;
