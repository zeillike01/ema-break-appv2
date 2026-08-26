/**
 * verifyTrades — server-side audit of every closed trade.
 *
 * For each trade, fetches the actual MEXC 15m candles around the entry time
 * and checks whether the entry price / candle pattern matches the strategy rules.
 *
 * Run:  bun convex run verifyTrades:auditAll
 */
import { v } from "convex/values";
import { api } from "./_generated/api";
import { action } from "./_generated/server";

const MEXC_BASE = "https://contract.mexc.com";

async function fetchKlines(
  symbol: string,
  interval: string,
  start: number,
  end: number,
): Promise<
  Array<{
    openTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    closeTime: number;
  }>
> {
  const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${Math.floor(start/1000)}&end=${Math.floor(end/1000)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`MEXC ${res.status}`);
  const json = await res.json();
  if (!json.success) return [];
  const d = json.data as any;
  const n = d.time?.length ?? 0;
  if (n === 0) return [];
  const stepSec = interval === 'Min15' ? 900 : interval === 'Hour4' ? 14400 : 900;
  return Array.from({ length: n }, (_, i) => ({
    openTime: d.time[i] * 1000,
    open: d.open[i],
    high: d.high[i],
    low: d.low[i],
    close: d.close[i],
    volume: d.vol[i],
    closeTime: d.time[i] * 1000 + stepSec * 1000,
  }));
}

function calculateEMA(closes: number[], period: number): number[] {
  const ema: number[] = [];
  const k = 2 / (period + 1);
  let prev = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) {
      ema.push(NaN);
    } else if (i === period - 1) {
      ema.push(prev);
    } else {
      prev = closes[i] * k + prev * (1 - k);
      ema.push(prev);
    }
  }
  return ema;
}

function calculateATR(
  klines: Array<{ high: number; low: number; close: number }>,
  period: number,
): number[] {
  const trs: number[] = [];
  for (let i = 0; i < klines.length; i++) {
    if (i === 0) {
      trs.push(klines[i].high - klines[i].low);
    } else {
      const prev = klines[i - 1].close;
      trs.push(
        Math.max(
          klines[i].high - klines[i].low,
          Math.abs(klines[i].high - prev),
          Math.abs(klines[i].low - prev),
        ),
      );
    }
  }
  const atr: number[] = [];
  for (let i = 0; i < trs.length; i++) {
    if (i < period - 1) {
      atr.push(NaN);
    } else if (i === period - 1) {
      atr.push(trs.slice(0, period).reduce((a, b) => a + b, 0) / period);
    } else {
      atr.push((atr[i - 1] * (period - 1) + trs[i]) / period);
    }
  }
  return atr;
}

function calculateRSI(closes: number[], period: number): number[] {
  const rsi: number[] = [];
  if (closes.length < period + 1) return closes.map(() => NaN);
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  for (let i = 0; i < period; i++) rsi.push(NaN);
  rsi.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss =
      (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    rsi.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  }
  return rsi;
}

function detectPivots(
  klines: Array<{ high: number; low: number }>,
  left: number,
  right: number,
): Array<{ index: number; type: "high" | "low"; price: number }> {
  const pivots: Array<{
    index: number;
    type: "high" | "low";
    price: number;
  }> = [];
  for (let i = left; i < klines.length - right; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = 1; j <= left; j++) {
      if (klines[i].high < klines[i - j].high) isHigh = false;
      if (klines[i].low > klines[i - j].low) isLow = false;
    }
    for (let j = 1; j <= right; j++) {
      if (klines[i].high < klines[i + j].high) isHigh = false;
      if (klines[i].low > klines[i + j].low) isLow = false;
    }
    if (isHigh)
      pivots.push({ index: i, type: "high", price: klines[i].high });
    if (isLow)
      pivots.push({ index: i, type: "low", price: klines[i].low });
  }
  return pivots;
}

/** Find the bar at or before a given timestamp */
function barAt(
  klines: Array<{ openTime: number; closeTime: number }>,
  ts: number,
): number {
  for (let i = klines.length - 1; i >= 0; i--) {
    if (klines[i].openTime <= ts && klines[i].closeTime >= ts) return i;
    if (klines[i].closeTime < ts) return i;
  }
  return 0;
}

interface TradeAudit {
  book: string;
  coin: string;
  side: string;
  entryTime: number;
  entryPrice: number;
  pnlUsd: number | null;
  status: string;
  strategyCheck: string;
  followedRules: boolean;
  candleSnapshot: string;
  issues: string[];
  betterExecution: string;
  delayMinutes: number;
}

export const auditAll = action({
  args: {},
  handler: async (ctx) => {
    const allTrades = await ctx.runQuery(api.mining.getAllTrades).catch(() => null);
    if (!allTrades) return { error: "Could not fetch trades" };
    const results: TradeAudit[] = [];

    for (const t of allTrades) {
      if (t.status !== "closed") continue;

      const coin = t.coin;
      const symbol = `${coin}_USDT`;
      const entryTime = t.entryTime;

      try {
        // Fetch candles around entry (2h before to 1h after)
        const k15 = await fetchKlines(
          symbol,
          "Min15",
          entryTime - 2 * 3600000,
          entryTime + 3600000,
        );
        if (k15.length === 0) {
          results.push({
            book: t.book ?? "main",
            coin,
            side: t.side || "?",
            entryTime,
            entryPrice: t.entryPrice,
            pnlUsd: t.pnlUsd ?? null,
            status: t.status,
            strategyCheck: "N/A — no candle data",
            followedRules: false,
            candleSnapshot: "no data",
            issues: ["Could not fetch MEXC candles"],
            betterExecution: "N/A",
            delayMinutes:
              ((t.confirmedAt || 0) - (t.signalTime || 0)) / 60000,
          });
          continue;
        }

        const entryBarIdx = barAt(k15, entryTime);
        const entryBar = k15[entryBarIdx];
        const delayMin =
          ((t.confirmedAt || 0) - (t.signalTime || 0)) / 60000;

        const closes = k15.map((k) => k.close);
        const ema41 = calculateEMA(closes, 41);

        const issues: string[] = [];
        let followedRules = true;
        let strategyCheck = "";
        let betterExecution = "";

        if (t.book === "main") {
          const entryClose = entryBar.close;
          const entryEma = ema41[entryBarIdx];
          const entryAboveEma = entryClose > (entryEma ?? 0);
          const expectedDirection = entryAboveEma ? "LONG" : "SHORT";

          strategyCheck = `Reversal ${expectedDirection}: close=${entryClose.toFixed(6)} vs EMA41=${entryEma?.toFixed(6) ?? "?"}`;

          if (entryTime > entryBar.closeTime) {
            issues.push(`Entered on forming candle (entry ${new Date(entryTime).toISOString()} > bar close ${new Date(entryBar.closeTime).toISOString()})`);
            followedRules = false;
          }

          if (expectedDirection === "LONG" && !entryAboveEma) {
            issues.push(`LONG but close < EMA41`);
            followedRules = false;
          }
          if (expectedDirection === "SHORT" && entryAboveEma) {
            issues.push(`SHORT but close > EMA41`);
            followedRules = false;
          }

          const pivots = detectPivots(k15.slice(0, entryBarIdx + 1), 3, 0);
          const recentLows = pivots.filter((p) => p.type === "low").slice(-3);
          const recentHighs = pivots.filter((p) => p.type === "high").slice(-3);

          if (expectedDirection === "LONG" && recentLows.length >= 2) {
            const last = recentLows[recentLows.length - 1];
            const prev = recentLows[recentLows.length - 2];
            if (last.price <= prev.price) {
              issues.push(`No failed-low pattern — swing low ${last.price.toFixed(6)} ≤ prev ${prev.price.toFixed(6)}`);
              followedRules = false;
            }
          }
          if (expectedDirection === "SHORT" && recentHighs.length >= 2) {
            const last = recentHighs[recentHighs.length - 1];
            const prev = recentHighs[recentHighs.length - 2];
            if (last.price >= prev.price) {
              issues.push(`No failed-high pattern — swing high ${last.price.toFixed(6)} ≥ prev ${prev.price.toFixed(6)}`);
              followedRules = false;
            }
          }

          betterExecution = delayMin > 2 ? `Delayed ${delayMin.toFixed(1)}m — 3m confirm gate` : "Clean entry";
        } else if (t.book === "shadow") {
          strategyCheck = `Sweep: wick through level + close back`;
          if (delayMin > 1) {
            issues.push(`Delayed ${delayMin.toFixed(1)}m — sweep should enter on signal bar`);
          }
          const slippage = Math.abs(entryBar.close - t.entryPrice) / entryBar.close;
          if (slippage > 0.005) {
            issues.push(`Slippage ${(slippage * 100).toFixed(2)}% — entry ${t.entryPrice} vs close ${entryBar.close.toFixed(6)}`);
          }
          betterExecution = delayMin > 0.5 ? `Cron delay ${delayMin.toFixed(1)}m` : "Matched signal bar";
        } else if (t.book === "volume-spike") {
          const isBullish = entryBar.close > entryBar.open;
          const expectedDir = isBullish ? "LONG" : "SHORT";
          strategyCheck = `Vol spike ${expectedDir}: O=${entryBar.open.toFixed(6)} C=${entryBar.close.toFixed(6)} ${isBullish ? "↑" : "↓"}`;

          if (delayMin > 1) {
            issues.push(`Delayed ${delayMin.toFixed(1)}m — should enter on spike bar`);
          }
          if ((t.side || expectedDir) === "LONG" && !isBullish) {
            issues.push(`LONG but bar was bearish`);
            followedRules = false;
          }
          if ((t.side || expectedDir) === "SHORT" && isBullish) {
            issues.push(`SHORT but bar was bullish`);
            followedRules = false;
          }
          betterExecution = delayMin > 0.5 ? `Cron delay ${delayMin.toFixed(1)}m` : "Matched spike bar";
        } else if (t.book === "retest") {
          const bar = entryBar;
          const body = Math.abs(bar.close - bar.open);
          const upperWick = bar.high - Math.max(bar.close, bar.open);
          const lowerWick = Math.min(bar.close, bar.open) - bar.low;
          const isBullish = bar.close > bar.open;
          strategyCheck = `Retest: body=${body.toFixed(6)} uW=${upperWick.toFixed(6)} lW=${lowerWick.toFixed(6)} ${isBullish ? "↑" : "↓"}`;

          if (delayMin > 1) {
            issues.push(`Delayed ${delayMin.toFixed(1)}m — retest should enter on rejection bar`);
          }
          const pivots = detectPivots(k15.slice(0, entryBarIdx), 20, 0);
          const recentKey = pivots.slice(-1)[0];
          if (recentKey) {
            const retestWick = isBullish ? bar.low : bar.high;
            const touchedLevel = Math.abs(retestWick - recentKey.price) / recentKey.price < 0.005;
            if (!touchedLevel) {
              issues.push(`Wick ${retestWick.toFixed(6)} may not have touched broken level ${recentKey.price.toFixed(6)}`);
            }
          }
          betterExecution = delayMin > 0.5 ? `Cron delay ${delayMin.toFixed(1)}m` : "Matched rejection bar";
        } else if (t.book === "meanrev") {
          const allCloses = k15.map((k) => k.close);
          const atr14 = calculateATR(k15, 14);
          const ema20 = calculateEMA(allCloses, 20);
          const rsi2 = calculateRSI(allCloses, 2);

          const curAtr = atr14[entryBarIdx];
          const curEma = ema20[entryBarIdx];
          const curRsi = rsi2[entryBarIdx];
          const deviation = entryBar.close - (curEma || 0);
          const atrMultiple = curAtr ? deviation / curAtr : 0;

          strategyCheck = `MeanRev: ATR=${curAtr?.toFixed(4)} EMA20=${curEma?.toFixed(6)} RSI2=${curRsi?.toFixed(1)} dev=${atrMultiple.toFixed(2)}×ATR`;

          if (Math.abs(atrMultiple) < 1.5) {
            issues.push(`Only ${atrMultiple.toFixed(2)}×ATR from EMA20 — needs ≥2×ATR`);
            followedRules = false;
          }

          const isOversold = entryBar.close < (curEma || 0);
          if (isOversold && curRsi != null && curRsi > 15) {
            issues.push(`LONG meanrev but RSI(2)=${curRsi.toFixed(1)} — needs <5`);
            followedRules = false;
          }
          if (!isOversold && curRsi != null && curRsi < 85) {
            issues.push(`SHORT meanrev but RSI(2)=${curRsi.toFixed(1)} — needs >95`);
            followedRules = false;
          }

          const isFadeGreen = entryBar.close > entryBar.open;
          if (isOversold && !isFadeGreen) {
            issues.push(`Expected green fade candle but got red`);
            followedRules = false;
          }
          if (!isOversold && isFadeGreen) {
            issues.push(`Expected red fade candle but got green`);
            followedRules = false;
          }

          betterExecution = delayMin > 0.5 ? `Cron delay ${delayMin.toFixed(1)}m` : "Matched fade candle";
        }

        if (issues.length > 0) followedRules = false;

        const snapParts = [
          `O=${entryBar.open.toFixed(6)}`,
          `H=${entryBar.high.toFixed(6)}`,
          `L=${entryBar.low.toFixed(6)}`,
          `C=${entryBar.close.toFixed(6)}`,
        ];
        const emaVal = ema41[entryBarIdx];
        if (emaVal) snapParts.push(`EMA41=${emaVal.toFixed(6)}`);

        results.push({
          book: t.book ?? "main",
          coin,
          side: t.side || "?",
          entryTime,
          entryPrice: t.entryPrice,
          pnlUsd: t.pnlUsd ?? null,
          status: t.status,
          strategyCheck,
          followedRules,
          candleSnapshot: snapParts.join(" | "),
          issues,
          betterExecution,
          delayMinutes: delayMin,
        });
      } catch (err: any) {
        results.push({
          book: t.book ?? "main",
          coin,
          side: t.side || "?",
          entryTime,
          entryPrice: t.entryPrice,
          pnlUsd: t.pnlUsd ?? null,
          status: t.status,
          strategyCheck: "ERROR",
          followedRules: false,
          candleSnapshot: "fetch failed",
          issues: [err.message || "unknown error"],
          betterExecution: "N/A",
          delayMinutes:
            ((t.confirmedAt || 0) - (t.signalTime || 0)) / 60000,
        });
      }
    }

    const total = results.length;
    const followed = results.filter((r) => r.followedRules).length;
    const violated = results.filter((r) => !r.followedRules).length;
    const byBook: Record<string, { total: number; followed: number; violated: number }> = {};
    for (const r of results) {
      if (!byBook[r.book]) byBook[r.book] = { total: 0, followed: 0, violated: 0 };
      byBook[r.book].total++;
      if (r.followedRules) byBook[r.book].followed++;
      else byBook[r.book].violated++;
    }

    return {
      summary: { total, followed, violated, byBook },
      trades: results,
    };
  },
});
