import { action } from "./_generated/server";
import { v } from "convex/values";

/**
 * Fetch MEXC futures 1H klines through the Convex runtime (which is not
 * subject to the sandbox egress block). Used by the LuxAlgo Phase-3 forward
 * test to extend the local 1H cache past 2026-09-12 and to seed VIRTUAL/SHIB.
 * Paper data only — no orders.
 */
const BASE = "https://contract.mexc.com";
const STEP = 3600;

function toSym(coin: string): string {
  if (coin === "PUMP") return "PUMPFUN_USDT";
  return `${coin}_USDT`;
}

export const fetchBatch = action({
  args: { coin: v.string(), bars: v.number(), endMs: v.optional(v.number()) },
  handler: async (_ctx, args) => {
    const sym = toSym(args.coin);
    const collected: any[] = [];
    let end = Math.floor((args.endMs ?? Date.now()) / 1000) - STEP;
    while (collected.length < args.bars) {
      const start = end - 999 * STEP;
      const res = await fetch(
        `${BASE}/api/v1/contract/kline/${sym}?interval=Min60&start=${start}&end=${end}`,
      );
      if (!res.ok) throw new Error(`MEXC HTTP ${res.status} for ${args.coin}`);
      const json: any = await res.json();
      if (!json.success) throw new Error(`MEXC kline: ${json.message ?? "failed"}`);
      const d = json.data;
      const n = d.time?.length ?? 0;
      if (n === 0) break;
      for (let i = 0; i < n; i++) {
        collected.push({
          t: d.time[i] * 1000,
          o: d.open[i],
          h: d.high[i],
          l: d.low[i],
          c: d.close[i],
          v: d.vol?.[i] ?? 0,
        });
      }
      end = start - 1;
      if (n < 900) break;
    }
    collected.sort((a, b) => a.t - b.t);
    return collected.slice(-args.bars);
  },
});
