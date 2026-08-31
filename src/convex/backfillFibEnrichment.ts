/**
 * Backfill: enrich existing closed Fibonacci trades with missing Tier 5/6 fields.
 *
 * Computes what we can from existing stored data (durationBucket, mfeCaptureRatio,
 * entrySlippageBps, realizedR, barsHeld) and fetches BTC/ETH klines for
 * btcMoveDuringTrade / ethMoveDuringTrade.
 *
 * Run once via:
 *   bun convex run backfillFibEnrichment:backfillFibonacciTier5
 */
"use node";

import { api } from "./_generated/api";
import { action } from "./_generated/server";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";
const MEXC_INTERVALS: Record<string, string> = {
  "15m": "Min15",
  "1h": "Min60",
  "4h": "Hour4",
};
const STEP_SEC: Record<string, number> = {
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
};

async function fetchMexcKlines(coin: string, interval: string, bars: number): Promise<any[]> {
  const iv = MEXC_INTERVALS[interval];
  if (!iv) return [];
  const symbol = coin.includes("_") ? coin : `${coin}_USDT`;
  const step = STEP_SEC[interval] ?? 900;
  const collected: any[] = [];
  let end = Math.floor(Date.now() / 1000);

  while (collected.length < bars) {
    const start = end - 999 * step;
    try {
      const url = `${MEXC_FUTURES_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${start}&end=${end}`;
      const res = await fetch(url);
      if (!res.ok) break;
      const json = (await res.json()) as any;
      if (!json.success || !json.data?.time?.length) break;
      const d = json.data;
      for (let i = 0; i < d.time.length; i++) {
        collected.push({
          openTime: d.time[i] * 1000,
          open: d.open[i],
          high: d.high[i],
          low: d.low[i],
          close: d.close[i],
          volume: d.vol[i],
          closeTime: d.time[i] * 1000 + step * 1000,
          quoteVolume: d.amount?.[i] ?? 0,
          trades: 0,
          isClosed: true,
        });
      }
      end = start - 1;
      if (d.time.length < 900) break;
    } catch {
      break;
    }
  }

  collected.sort((a: any, b: any) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

function computeAtrPct(klines: any[]): number | undefined {
  if (klines.length < 15) return undefined;
  let sum = 0;
  for (let i = klines.length - 14; i < klines.length; i++) {
    sum += Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close),
    );
  }
  const atr = sum / 14;
  const last = klines[klines.length - 1].close;
  return last > 0 ? +(atr / last * 100).toFixed(4) : undefined;
}

function computeVolRatio(klines: any[], signalTime: number): number | undefined {
  const closed = klines.filter((k: any) => k.isClosed !== false && k.closeTime <= signalTime);
  if (closed.length < 21) return undefined;
  let volSum = 0;
  for (let j = closed.length - 20; j < closed.length; j++) volSum += closed[j].volume;
  const volSma = volSum / 20;
  return volSma > 0 ? +(closed[closed.length - 1].volume / volSma).toFixed(3) : undefined;
}

export const backfillFibonacciTier5 = action({
  args: {},
  handler: async (ctx): Promise<{
    patched: number;
    skipped: number;
    total: number;
    details: Record<string, number>;
  }> => {
    const all = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
    const fibClosed = all.filter(
      (t: any) => t.book === "fibonacci" && t.status === "closed",
    );

    if (fibClosed.length === 0) return { patched: 0, skipped: 0, total: 0, details: {} };

    let patched = 0;
    let skipped = 0;
    const details: Record<string, number> = {};

    for (const trade of fibClosed) {
      const updates: Record<string, any> = {};

      // Tier 5: durationBucket from barsHeld
      if (trade.durationBucket == null) {
        const bh =
          trade.barsHeld ??
          Math.round(((trade.exitTime ?? 0) - (trade.entryTime ?? 0)) / 900_000);
        updates.durationBucket = bh <= 4 ? "fast" : bh <= 16 ? "medium" : "slow";
        details.durationBucket = (details.durationBucket ?? 0) + 1;
      }

      // Tier 5: mfeCaptureRatio
      if (trade.mfeCaptureRatio == null && trade.mfeR != null && trade.mfeR !== 0) {
        const risk = Math.abs(trade.entryPrice - trade.slPrice);
        const side = trade.type === "LONG" ? 1 : -1;
        const move =
          side > 0
            ? (trade.exitPrice ?? 0) - trade.entryPrice
            : trade.entryPrice - (trade.exitPrice ?? 0);
        const rr = risk > 0 ? move / risk : 0;
        updates.mfeCaptureRatio = +(rr / trade.mfeR).toFixed(4);
        details.mfeCaptureRatio = (details.mfeCaptureRatio ?? 0) + 1;
      }

      // Tier 5: volAtEntry from volPct
      if (trade.volAtEntry == null && trade.volPct != null) {
        updates.volAtEntry = trade.volPct;
        details.volAtEntry = (details.volAtEntry ?? 0) + 1;
      }

      // Tier 1: entrySlippageBps
      if (
        trade.entrySlippageBps == null &&
        trade.signalPrice != null &&
        trade.signalPrice > 0
      ) {
        updates.entrySlippageBps =
          +(Math.abs(trade.entryPrice - trade.signalPrice) / trade.entryPrice * 10000).toFixed(2);
        details.entrySlippageBps = (details.entrySlippageBps ?? 0) + 1;
      }

      // Tier 1: barsHeld
      if (trade.barsHeld == null && trade.exitTime && trade.entryTime) {
        updates.barsHeld = Math.round((trade.exitTime - trade.entryTime) / 900_000);
        details.barsHeld = (details.barsHeld ?? 0) + 1;
      }

      // Tier 1: realizedR
      if (trade.realizedR == null && trade.exitPrice != null && trade.entryPrice && trade.slPrice) {
        const risk = Math.abs(trade.entryPrice - trade.slPrice);
        if (risk > 0) {
          const side = trade.type === "LONG" ? 1 : -1;
          const move = side > 0
            ? trade.exitPrice - trade.entryPrice
            : trade.entryPrice - trade.exitPrice;
          updates.realizedR = +(move / risk).toFixed(4);
          details.realizedR = (details.realizedR ?? 0) + 1;
        }
      }

      if (Object.keys(updates).length > 0) {
        await ctx.runMutation(api.paperTrading.patchTradeFields, {
          tradeId: trade._id,
          ...updates,
        });
        patched++;
      } else {
        skipped++;
      }
    }

    // Tier 6: BTC/ETH move during trade (fetch BTC/ETH 1H klines once)
    const btcK = await fetchMexcKlines("BTC", "1h", 800);
    const ethK = await fetchMexcKlines("ETH", "1h", 800);

    let btcPatched = 0;
    let ethPatched = 0;

    for (const trade of fibClosed) {
      const entryMs = trade.entryTime ?? 0;
      const exitMs = trade.exitTime ?? entryMs + 900_000;
      const updates: Record<string, any> = {};

      if (trade.btcMoveDuringTrade == null && btcK.length > 0) {
        const btcEntry = btcK.find((k: any) => k.openTime >= entryMs);
        const btcExit = btcK.find((k: any) => k.openTime >= exitMs);
        if (btcEntry && btcExit) {
          updates.btcMoveDuringTrade = +(
            ((btcExit.close - btcEntry.close) / btcEntry.close) *
              100
          ).toFixed(4);
          btcPatched++;
        }
      }

      if (trade.ethMoveDuringTrade == null && ethK.length > 0) {
        const ethEntry = ethK.find((k: any) => k.openTime >= entryMs);
        const ethExit = ethK.find((k: any) => k.openTime >= exitMs);
        if (ethEntry && ethExit) {
          updates.ethMoveDuringTrade = +(
            ((ethExit.close - ethEntry.close) / ethEntry.close) *
              100
          ).toFixed(4);
          ethPatched++;
        }
      }

      if (Object.keys(updates).length > 0) {
        await ctx.runMutation(api.paperTrading.patchTradeFields, {
          tradeId: trade._id,
          ...updates,
        });
      }
    }

    details.btcMoveDuringTrade = btcPatched;
    details.ethMoveDuringTrade = ethPatched;

    return {
      patched,
      skipped,
      total: fibClosed.length,
      details,
    };
  },
});
