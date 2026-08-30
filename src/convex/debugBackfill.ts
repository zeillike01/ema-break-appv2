import { mutation } from "./_generated/server";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";

/** Debug version of backfill: logs what's happening for each trade without patching. */
export const debugBackfillFibLevel = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const missing = all.filter((t: any) => t.fibLevel == null);
    
    // Breakdown by book
    const byBook: Record<string, number> = {};
    for (const t of missing) {
      const b = (t as any).book ?? "unknown";
      byBook[b] = (byBook[b] || 0) + 1;
    }
    
    const STEP_SEC = 900;
    const SWING_LOOKBACK = 12;
    const FIB_LEVELS = [0.382, 0.5, 0.618];
    
    // Debug first 5 trades
    const diagnostics: any[] = [];
    for (const trade of missing.slice(0, 5)) {
      const t = trade as any;
      const entrySec = Math.floor((t.entryTime ?? t._creationTime) / 1000);
      const end = entrySec + STEP_SEC;
      const start = end - 999 * STEP_SEC;
      
      const url = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${t.coin}_USDT?interval=Min15&start=${start}&end=${end}`;
      
      try {
        const res = await fetch(url);
        const json = await res.json() as any;
        let klineCount = 0;
        let firstKline = "";
        let lastKline = "";
        const allKlines: any[] = [];
        
        if (json.success && json.data?.time) {
          klineCount = json.data.time.length;
          if (klineCount > 0) {
            firstKline = new Date(json.data.time[0] * 1000).toISOString();
            lastKline = new Date(json.data.time[klineCount - 1] * 1000).toISOString();
            for (let i = 0; i < klineCount; i++) {
              allKlines.push({ high: json.data.high[i], low: json.data.low[i], openTime: json.data.time[i] * 1000 });
            }
          }
        }
        
        // Second page
        const end2 = start - 1;
        const start2 = end2 - 999 * STEP_SEC;
        const url2 = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${t.coin}_USDT?interval=Min15&start=${start2}&end=${end2}`;
        const res2 = await fetch(url2);
        const json2 = await res2.json() as any;
        if (json2.success && json2.data?.time) {
          for (let i = 0; i < json2.data.time.length; i++) {
            allKlines.push({ high: json2.data.high[i], low: json2.data.low[i], openTime: json2.data.time[i] * 1000 });
          }
        }
        
        allKlines.sort((a: any, b: any) => a.openTime - b.openTime);
        
        // Only use klines before entry
        const entryMs = t.entryTime ?? t._creationTime;
        const klines = allKlines.filter((k: any) => k.openTime <= entryMs + STEP_SEC * 1000);
        
        // Detect swings
        const highs: { idx: number; price: number }[] = [];
        const lows: { idx: number; price: number }[] = [];
        for (let i = SWING_LOOKBACK; i < klines.length - SWING_LOOKBACK; i++) {
          let isHigh = true, isLow = true;
          for (let j = i - SWING_LOOKBACK; j <= i + SWING_LOOKBACK; j++) {
            if (j === i) continue;
            if (klines[j]?.high >= klines[i].high) isHigh = false;
            if (klines[j]?.low <= klines[i].low) isLow = false;
          }
          if (isHigh) highs.push({ idx: i, price: klines[i].high });
          if (isLow) lows.push({ idx: i, price: klines[i].low });
        }
        
        // Find nearest fib from all swing combos
        let bestLevel: number | null = null;
        let bestDist = Infinity;
        for (const h of highs.slice(-5)) {
          for (const l of lows.slice(-5)) {
            if (h.price <= l.price) continue;
            const range = h.price - l.price;
            if (range / l.price < 0.003) continue;
            if (t.entryPrice < l.price * 0.97 || t.entryPrice > h.price * 1.02) continue;
            for (const fib of FIB_LEVELS) {
              const fibPrice = h.price - range * fib;
              const distPct = Math.abs(t.entryPrice - fibPrice) / fibPrice;
              if (distPct < bestDist) { bestDist = distPct; bestLevel = fib; }
            }
            for (const fib of FIB_LEVELS) {
              const fibPrice = l.price + range * fib;
              const distPct = Math.abs(t.entryPrice - fibPrice) / fibPrice;
              if (distPct < bestDist) { bestDist = distPct; bestLevel = fib; }
            }
          }
        }
        
        diagnostics.push({
          coin: t.coin,
          book: t.book,
          type: t.type,
          entryPrice: t.entryPrice,
          entryTime: new Date(t.entryTime ?? t._creationTime).toISOString(),
          klinesBeforeEntry: klines.length,
          totalKlinesFetched: allKlines.length,
          highsFound: highs.length,
          lowsFound: lows.length,
          bestLevel,
          bestDist: bestDist === Infinity ? "Infinity" : bestDist.toFixed(4),
          klineCountPage1: klineCount,
          firstKline,
          lastKline,
        });
      } catch (e: any) {
        diagnostics.push({ coin: t.coin, error: e.message });
      }
    }
    
    return {
      totalMissing: missing.length,
      byBook,
      diagnostics,
    };
  },
});
