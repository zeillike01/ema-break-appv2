/**
 * Backfill: migrate old-schema trades to new schema and recompute enrichment.
 *
 * Old schema: side, sl, tp, tags.{session, regime, volPct, spreadPct}
 * New schema: type, slPrice, tpPrice, session, regime, volRatioAtEntry, etc.
 *
 * Can fix:
 *   - Field renames (side→type, sl→slPrice, tp→tpPrice)
 *   - Move enrichment from tags to top-level
 *   - Recompute fees, funding, durationBucket, mfeCaptureRatio
 *   - Re-fetch klines for volRatioAtEntry, btcTrendAtEntry
 *
 * Cannot fix:
 *   - Entry price (was signal close, historical ticker unavailable)
 *   - TP/SL ratios (dependent on entry price)
 */
import { action } from "./_generated/server";
import { api } from "./_generated/api";

const MEXC_BASE = "https://contract.mexc.com";
const TAKER = 0.06;
const MAKER = 0.02;
const FUND_8H = 0.0001;

const IV: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
  "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};
const IV_SEC: Record<string, number> = {
  "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400,
};

async function fetchKlines(coin: string, interval: string, bars: number): Promise<any[]> {
  const iv = IV[interval];
  if (!iv) throw new Error(`Unsupported interval: ${interval}`);
  const step = IV_SEC[interval];
  const collected: any[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a: any, b: any) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

function classifyRegime4h(k4h: any[]): string {
  if (k4h.length < 60) return "unknown";
  const k = 2 / 51;
  let ema = k4h[0].close;
  const emas: number[] = [];
  for (let i = 1; i < k4h.length; i++) { ema = k4h[i].close * k + ema * (1 - k); emas.push(ema); }
  const now = emas[emas.length - 1], ago = emas[emas.length - 7];
  const slope = ((now - ago) / ago) * 100;
  if (slope > 0.3) return "trend-up";
  if (slope < -0.3) return "trend-down";
  return "chop";
}

function computeVolRatio(k15: any[], entryTime: number): number | undefined {
  const closed = k15.filter((k: any) => k.closeTime <= entryTime);
  if (closed.length < 21) return undefined;
  let volSum = 0;
  for (let j = closed.length - 21; j < closed.length - 1; j++) volSum += closed[j].volume;
  const volSma = volSum / 20;
  return volSma > 0 ? closed[closed.length - 1].volume / volSma : undefined;
}

function computeBtcTrend(k1h: any[]): { trend: string; slope: number; change1h: number } | null {
  if (k1h.length < 20) return null;
  const closes = k1h.map((k: any) => k.close);
  const kf = 2 / 21;
  let ema = closes[0];
  const slopes: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = ema;
    ema = closes[i] * kf + ema * (1 - kf);
    if (prev > 0) slopes.push((ema - prev) / prev);
  }
  if (slopes.length < 5) return null;
  const sorted = [...slopes].sort((a: number, b: number) => a - b);
  const p33 = sorted[Math.floor(sorted.length * 0.33)];
  const p67 = sorted[Math.floor(sorted.length * 0.67)];
  const current = slopes[slopes.length - 1];
  const trend = current > p67 ? "up" : current < p33 ? "down" : "chop";
  const change1h = closes.length >= 2
    ? (closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2] * 100
    : 0;
  return { trend, slope: current, change1h };
}

export const backfillOldTrades = action({
  args: {},
  handler: async (ctx): Promise<{ migrated: number; skipped: number; errors: string[] }> => {
    const all = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
    const oldTrades = all.filter((t: any) =>
      t.status === "closed" && t.side != null && t.type == null
    );

    let migrated = 0;
    let skipped = 0;
    const errors: string[] = [];

    // Group by coin for kline batching
    const byCoin = new Map<string, any[]>();
    for (const t of oldTrades) {
      if (!byCoin.has(t.coin)) byCoin.set(t.coin, []);
      byCoin.get(t.coin)!.push(t);
    }

    for (const [coin, trades] of byCoin) {
      let k15: any[] = [];
      let k4h: any[] = [];
      let k1hBTC: any[] = [];
      try {
        k15 = await fetchKlines(coin, "15m", 300);
        k4h = await fetchKlines(coin, "4h", 80);
        k1hBTC = await fetchKlines("BTC", "1h", 200);
      } catch (e: any) {
        errors.push(`${coin}: kline fetch failed: ${e.message}`);
      }

      const btcData = computeBtcTrend(k1hBTC);

      for (const t of trades) {
        try {
          const patch: Record<string, any> = {};

          // 1. Schema migration: side → type, sl → slPrice, tp → tpPrice
          if (t.side) patch.type = t.side;
          if (t.sl != null) patch.slPrice = t.sl;
          if (t.tp != null) patch.tpPrice = t.tp;

          // 2. Move enrichment from tags to top-level
          const tags = t.tags || {};
          if (tags.session) patch.session = tags.session;
          if (tags.regime) patch.regime = tags.regime;
          if (tags.volPct != null) {
            patch.volPct = tags.volPct;
            patch.atrPctAtEntry = tags.volPct;
          }
          if (tags.spreadPct != null) patch.spreadPct = tags.spreadPct;
          if (tags.fibLevel != null) patch.fibLevel = tags.fibLevel;

          // 3. Session from entry time if missing
          if (!patch.session && t.entryTime) {
            patch.session = sessionOf(t.entryTime);
          }

          // 4. Regime from 4H klines if missing
          if (!patch.regime && k4h.length > 0) {
            patch.regime = classifyRegime4h(k4h);
          }

          // 5. VolRatioAtEntry from klines
          if (t.volRatioAtEntry == null && k15.length > 0 && t.entryTime) {
            const vr = computeVolRatio(k15, t.entryTime);
            if (vr != null) patch.volRatioAtEntry = +vr.toFixed(3);
          }

          // 6. BTC trend from 1H klines
          if (btcData) {
            if (!t.btcTrendAtEntry) patch.btcTrendAtEntry = btcData.trend;
            if (!t.btcSlopeRaw) patch.btcSlopeRaw = btcData.slope;
            if (!t.btcChange1h) patch.btcChange1h = +btcData.change1h.toFixed(4);
          }

          // 7. Fees: recompute from notional
          if (t.totalFeesUsd == null && t.entryPrice && t.sizeCoin) {
            const notional = t.entryPrice * t.sizeCoin;
            const entryFee = notional * (TAKER / 100);
            const exitFee = t.reason === "Take Profit"
              ? notional * (MAKER / 100)
              : notional * (TAKER / 100);
            patch.totalFeesUsd = +(entryFee + exitFee).toFixed(6);
          }

          // 8. Funding cost
          if (t.fundingCostUsd == null && t.entryTime && t.exitTime && t.entryPrice && t.sizeCoin) {
            const notional = t.entryPrice * t.sizeCoin;
            const windows = Math.floor((t.exitTime - t.entryTime) / (8 * 3_600_000));
            patch.fundingCostUsd = +(windows * FUND_8H * notional).toFixed(6);
          }

          // 9. Duration bucket
          if (t.durationBucket == null && t.entryTime && t.exitTime) {
            const barsHeld = Math.round((t.exitTime - t.entryTime) / 900_000);
            patch.durationBucket = barsHeld <= 4 ? "fast" : barsHeld <= 16 ? "medium" : "slow";
          }

          // 10. MFE capture ratio
          if (t.mfeCaptureRatio == null && t.mfeR && t.slPrice && t.entryPrice && t.exitPrice) {
            const risk = Math.abs(t.entryPrice - t.slPrice);
            const side = (t.type || t.side) === "LONG" ? 1 : -1;
            const move = side > 0
              ? t.exitPrice - t.entryPrice
              : t.entryPrice - t.exitPrice;
            const realizedR = risk > 0 ? move / risk : 0;
            patch.mfeCaptureRatio = t.mfeR !== 0 ? +((realizedR / t.mfeR).toFixed(4)) : 0;
          }

          // 11. Clean up old field names (remove after migration)
          // We keep old fields for safety — Convex doesn't support field deletion

          if (Object.keys(patch).length > 0) {
            await ctx.runMutation(api.paperTrading.patchTradeFields, {
              tradeId: t._id,
              ...patch,
            });
            migrated++;
          } else {
            skipped++;
          }
        } catch (e: any) {
          errors.push(`${t.coin} ${t._id}: ${e.message}`);
          skipped++;
        }
      }
    }

    return { migrated, skipped, errors: errors.slice(0, 20) };
  },
});
