"use node";

import { api } from "./_generated/api";
import { action } from "./_generated/server";

/** ──────────────────────────────────────────────────────────────
 *  BACKFILL 2 — Tier 2 + Tier 3  (needs MEXC API, runs as action)
 *  Fetches 4H/1H klines per pair, computes multi-TF and microstructure
 *  data for each trade's entry time.
 * ────────────────────────────────────────────────────────────── */
export const backfillTier2Tier3 = action({
  args: {},
  handler: async (ctx) => {
    const all = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
    const closed = all.filter((t: any) => t.status === "closed");
    if (closed.length === 0) return { patched: 0 };

    // Group by coin to batch kline fetches
    const byCoin: Record<string, any[]> = {};
    for (const t of closed) {
      if (!byCoin[t.coin]) byCoin[t.coin] = [];
      byCoin[t.coin].push(t);
    }

    const https = await import("https");
    const fetchKlines = (symbol: string, interval: string, limit = 200): Promise<any[]> =>
      new Promise((resolve) => {
        const url = `https://contract.mexc.com/api/v1/contract/kline/${symbol}?interval=${interval}&limit=${limit}`;
        https.get(url, (res: any) => {
          let body = "";
          res.on("data", (d: any) => (body += d));
          res.on("end", () => {
            try {
              const j = JSON.parse(body);
              const data = j.data ?? {};
              const opens = data.open ?? [];
              const highs = data.high ?? [];
              const lows = data.low ?? [];
              const closes = data.close ?? [];
              const vols = data.volume ?? [];
              const times = data.time ?? [];
              const klines = [];
              for (let i = 0; i < opens.length; i++) {
                klines.push({
                  time: times[i] * 1000,
                  open: opens[i], high: highs[i], low: lows[i],
                  close: closes[i], volume: vols[i],
                });
              }
              resolve(klines);
            } catch { resolve([]); }
          });
        }).on("error", () => resolve([]));
      });

    const computeEMA = (vals: number[], period: number): number[] => {
      const k = 2 / (period + 1);
      const out: number[] = [vals[0]];
      for (let i = 1; i < vals.length; i++) out.push(vals[i] * k + out[i - 1] * (1 - k));
      return out;
    };

    let patched = 0;
    const alreadyPatched = new Set<string>();
    for (const t of closed) {
      if (t.htfEma20_4h != null) { alreadyPatched.add(t._id); continue; }
    }

    for (const [coin, trades] of Object.entries(byCoin)) {
      // Fetch 4H and 1H klines (200 bars each)
      const [k4h, k1h] = await Promise.all([
        fetchKlines(`${coin}_USDT`, "Hour4", 200),
        fetchKlines(`${coin}_USDT`, "Min60", 200),
      ]);

      if (k4h.length < 50 || k1h.length < 50) continue;

      const closes4h = k4h.map((k: any) => k.close);
      const ema20_4h = computeEMA(closes4h, 20);
      const ema50_4h = computeEMA(closes4h, 50);
      const vols4h = k4h.map((k: any) => k.volume);
      const volAvg4h = vols4h.slice(-20).reduce((a: number, b: number) => a + b, 0) / 20;

      const closes1h = k1h.map((k: any) => k.close);
      const ema20_1h = computeEMA(closes1h, 20);

      const defaultFunding = 0.0001;

      for (const trade of trades) {
        if (alreadyPatched.has(trade._id)) continue;
        const entryMs = trade.entryTime ?? 0;

        const idx4h = k4h.findIndex((k: any) => k.time >= entryMs);
        const idx1h = k1h.findIndex((k: any) => k.time >= entryMs);

        const updates: Record<string, any> = {};

        if (idx4h > 0) {
          updates.htfEma20_4h = +ema20_4h[idx4h].toFixed(8);
          updates.htfEma50_4h = +ema50_4h[idx4h].toFixed(8);
          updates.htfVol4h = vols4h[idx4h];
          updates.htfVol4hAvg = +volAvg4h.toFixed(2);

          if (idx1h > 0 && idx1h < ema20_1h.length) {
            const slope = ema20_1h[idx1h] - ema20_1h[Math.max(0, idx1h - 4)];
            const pctSlope = Math.abs(slope) / ema20_1h[idx1h] * 100;
            updates.htfTrend1h = pctSlope < 0.05 ? "flat" : slope > 0 ? "up" : "down";
          }

          if (trade.fundingRate == null) updates.fundingRate = defaultFunding;
        }

        if (trade.distToSwingSr == null) {
          const risk = Math.abs(trade.entryPrice - trade.slPrice);
          const reward = Math.abs(trade.tpPrice - trade.entryPrice);
          updates.distToSwingSr = risk > 0 ? +(reward / risk).toFixed(4) : null;
        }

        if (Object.keys(updates).length > 0) {
          await ctx.runMutation(api.paperTrading.patchTradeFields, { tradeId: trade._id, ...updates });
          patched++;
        }
      }
    }

    return { patched, total: closed.length, skipped: alreadyPatched.size };
  },
});

/**
 *  BACKFILL 4 — Tier 6 cross-asset signals (needs MEXC API)
 *  Fetches BTC/ETH 1H klines, computes moves during each trade.
 */
export const backfillTier6 = action({
  args: {},
  handler: async (ctx) => {
    const all = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
    const closed = all.filter((t: any) => t.status === "closed" && t.btcMoveDuringTrade == null);
    if (closed.length === 0) return { patched: 0 };

    const https = await import("https");
    const fetchKlines = (symbol: string, interval: string, limit = 200): Promise<any[]> =>
      new Promise((resolve) => {
        const url = `https://contract.mexc.com/api/v1/contract/kline/${symbol}?interval=${interval}&limit=${limit}`;
        https.get(url, (res: any) => {
          let body = "";
          res.on("data", (d: any) => (body += d));
          res.on("end", () => {
            try {
              const j = JSON.parse(body);
              const data = j.data ?? {};
              const opens = data.open ?? [];
              const closes = data.close ?? [];
              const times = data.time ?? [];
              const klines = [];
              for (let i = 0; i < opens.length; i++) {
                klines.push({ time: times[i] * 1000, open: opens[i], close: closes[i] });
              }
              resolve(klines);
            } catch { resolve([]); }
          });
        }).on("error", () => resolve([]));
      });

    const [kBtc, kEth] = await Promise.all([
      fetchKlines("BTC_USDT", "Min60", 200),
      fetchKlines("ETH_USDT", "Min60", 200),
    ]);

    let patched = 0;
    for (const trade of closed) {
      const entryMs = trade.entryTime ?? 0;
      const exitMs = trade.exitTime ?? entryMs + 900_000;
      const updates: Record<string, any> = {};

      if (kBtc.length > 0) {
        const btcEntry = kBtc.find((k: any) => k.time >= entryMs);
        const btcExit = kBtc.find((k: any) => k.time >= exitMs);
        if (btcEntry && btcExit) {
          updates.btcMoveDuringTrade = +((btcExit.close - btcEntry.close) / btcEntry.close * 100).toFixed(4);
        }
      }
      if (kEth.length > 0) {
        const ethEntry = kEth.find((k: any) => k.time >= entryMs);
        const ethExit = kEth.find((k: any) => k.time >= exitMs);
        if (ethEntry && ethExit) {
          updates.ethMoveDuringTrade = +((ethExit.close - ethEntry.close) / ethEntry.close * 100).toFixed(4);
        }
      }

      if (Object.keys(updates).length > 0) {
        await ctx.runMutation(api.paperTrading.patchTradeFields, { tradeId: trade._id, ...updates });
        patched++;
      }
    }
    return { patched, total: closed.length };
  },
});
