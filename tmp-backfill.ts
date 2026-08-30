/** Backfill: add fibLevel to all trades missing it by fetching klines at each trade's actual entry time. */
export const backfillFibLevel = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const missing = all.filter((t: any) => t.fibLevel == null);
    let patched = 0;
    let skipped = 0;
    const STEP_SEC = 900; // 15m
    const SWING_LOOKBACK = 12;
    const FIB_LEVELS = [0.382, 0.5, 0.618];
    const LOOKBACK_DAYS = 30; // fetch 30 days of context around entry

    for (const trade of missing) {
      try {
        const entrySec = Math.floor((trade.entryTime ?? trade._creationTime) / 1000);
        // Fetch klines from 30 days before entry to entry time (paginated, max 999 per request)
        const allKlines: any[] = [];
        let end = entrySec + STEP_SEC; // include the entry candle
        const cutoff = entrySec - LOOKBACK_DAYS * 86_400;
        let fetchCount = 0;
        while (allKlines.length < LOOKBACK_DAYS * 96 + 100 && fetchCount < 8) {
          const start = end - 999 * STEP_SEC;
          const url = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${trade.coin}_USDT?interval=Min15&start=${Math.max(start, cutoff)}&end=${end}`;
          const res = await fetch(url);
          if (!res.ok) break;
          const json = (await res.json()) as any;
          if (!json.success || !json.data) break;
          const d = json.data;
          const n = d.time?.length ?? 0;
          if (n === 0) break;
          for (let i = 0; i < n; i++) {
            allKlines.push({
              openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
              low: d.low[i], close: d.close[i], volume: d.vol[i],
              closeTime: d.time[i] * 1000 + STEP_SEC * 1000,
              quoteVolume: 0, trades: 0, isClosed: true,
            });
          }
          end = start - 1;
          fetchCount++;
          if (n < 900) break;
          // Small delay to avoid rate limiting
          await new Promise(r => setTimeout(r, 150));
        }
        if (allKlines.length < SWING_LOOKBACK * 2 + 2) { skipped++; continue; }

        // Sort by time and deduplicate
        allKlines.sort((a: any, b: any) => a.openTime - b.openTime);
        const deduped: any[] = [];
        const seen = new Set<number>();
        for (const k of allKlines) {
          if (!seen.has(k.openTime)) { seen.add(k.openTime); deduped.push(k); }
        }
        // Only use candles up to (and including) entry time
        const entryMs = trade.entryTime ?? trade._creationTime;
        const klines = deduped.filter((k: any) => k.openTime <= entryMs + STEP_SEC * 1000);
        if (klines.length < SWING_LOOKBACK * 2 + 2) { skipped++; continue; }

        // Detect all swing highs and lows
        const highs: { idx: number; price: number }[] = [];
        const lows: { idx: number; price: number }[] = [];
        for (let i = SWING_LOOKBACK; i < klines.length - SWING_LOOKBACK; i++) {
          let isHigh = true, isLow = true;
          for (let j = i - SWING_LOOKBACK; j <= i + SWING_LOOKBACK; j++) {
            if (j === i) continue;
            if (klines[j].high >= klines[i].high) isHigh = false;
            if (klines[j].low <= klines[i].low) isLow = false;
          }
          if (isHigh) highs.push({ idx: i, price: klines[i].high });
          if (isLow) lows.push({ idx: i, price: klines[i].low });
        }

        // Try all recent swing high/low pairs (last 5 of each) to find best fib match
        let bestLevel: number | null = null;
        let bestDist = Infinity;
        const recentHighs = highs.slice(-5);
        const recentLows = lows.slice(-5);
        for (const h of recentHighs) {
          for (const l of recentLows) {
            // Only valid if one is before entry and they form a range
            if (h.price <= l.price) continue;
            const range = h.price - l.price;
            if (range / l.price < 0.003) continue; // skip tiny ranges (<0.3%)
            // Entry price must be within the range (or slightly outside)
            if (trade.entryPrice < l.price * 0.97 || trade.entryPrice > h.price * 1.02) continue;
            for (const fib of FIB_LEVELS) {
              const fibPrice = h.price - range * fib;
              const distPct = Math.abs(trade.entryPrice - fibPrice) / fibPrice;
              if (distPct < bestDist) { bestDist = distPct; bestLevel = fib; }
            }
          }
        }
        // Also try long-side fibs (retracement from low to high for shorts)
        for (const h of recentHighs) {
          for (const l of recentLows) {
            if (h.price <= l.price) continue;
            const range = h.price - l.price;
            if (range / l.price < 0.003) continue;
            if (trade.entryPrice < l.price * 0.97 || trade.entryPrice > h.price * 1.02) continue;
            for (const fib of FIB_LEVELS) {
              const fibPrice = l.price + range * fib;
              const distPct = Math.abs(trade.entryPrice - fibPrice) / fibPrice;
              if (distPct < bestDist) { bestDist = distPct; bestLevel = fib; }
            }
          }
        }

        // Wide tolerance (3%) for backfill across all books
        if (bestLevel != null && bestDist <= 0.03) {
          await ctx.db.patch(trade._id, { fibLevel: bestLevel });
          patched++;
        } else {
          skipped++;
        }
      } catch { skipped++; }
    }
    return { patched, skipped, total: missing.length };
  },
});
