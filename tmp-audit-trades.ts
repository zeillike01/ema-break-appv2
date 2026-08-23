/**
 * Analyze every stop-loss trade: fetch 15m klines around entry and show
 * the price action, EMA50 position, and what happened after entry.
 */
const MEXC_BASE = "https://contract.mexc.com";
const IV: Record<string, string> = { "15m": "Min15" };

async function fetchKlines(symbol: string, interval: string, bars: number, endSec?: number): Promise<any[]> {
  const iv = IV[interval];
  const stepSec = 900;
  const e = endSec ?? Math.floor(Date.now() / 1000);
  let collected: any[] = [];
  let cursor = e;
  while (collected.length < bars) {
    const s = cursor - 999 * stepSec;
    const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${s}&end=${cursor}`;
    const res = await fetch(url);
    const json: any = await res.json();
    const d = json.data;
    if (!d?.time?.length) break;
    const batch = d.time.map((t: number, i: number) => ({
      openTime: t * 1000,
      closeTime: (t + stepSec) * 1000 - 1,
      open: d.open[i],
      high: d.high[i],
      low: d.low[i],
      close: d.close[i],
    }));
    collected = [...batch, ...collected];
    if (batch.length < 2) break;
    cursor = batch[0].openTime / 1000 - 1;
  }
  return collected.slice(-bars);
}

function calcEMA(closes: number[], period: number): number[] {
  const ema: number[] = [];
  const k = 2 / (period + 1);
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) { ema.push(NaN); continue; }
    if (i === period - 1) {
      const sum = closes.slice(0, period).reduce((a, b) => a + b, 0);
      ema.push(sum / period);
      continue;
    }
    ema.push(closes[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

interface SLTrade {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  entryTime: number;
  exitPrice: number;
  exitTime: number;
  pnlUsd: number;
  slPrice: number;
}

const slTrades: SLTrade[] = [
  { coin: "NEAR", type: "SHORT", entryPrice: 1.88, entryTime: 1787444100000, exitPrice: 1.88564, exitTime: 1787445000000, pnlUsd: -5.93, slPrice: 1.88564 },
  { coin: "PUMPFUN", type: "LONG", entryPrice: 0.004707, entryTime: 1787414400000, exitPrice: 0.004693, exitTime: 1787415300000, pnlUsd: -6.15, slPrice: 0.004693 },
  { coin: "ONDO", type: "SHORT", entryPrice: 0.3697, entryTime: 1787406300000, exitPrice: 0.37081, exitTime: 1787407200000, pnlUsd: -6.37, slPrice: 0.37081 },
  { coin: "PUMPFUN", type: "LONG", entryPrice: 0.004631, entryTime: 1787386500000, exitPrice: 0.004617, exitTime: 1787387400000, pnlUsd: -6.60, slPrice: 0.004617 },
  { coin: "BTC", type: "LONG", entryPrice: 78570.1, entryTime: 1787369400000, exitPrice: 78334.39, exitTime: 1787372100000, pnlUsd: -5.94, slPrice: 78334.39 },
];

async function analyzeTrade(trade: SLTrade) {
  const entrySec = Math.floor(trade.entryTime / 1000);
  // Fetch 15m bars: 50 before entry (for EMA50 warmup) + 20 after
  const k15 = await fetchKlines(`${trade.coin}_USDT`, "15m", 100, entrySec + 20 * 900);
  const closes = k15.map((k: any) => k.close);
  const ema50 = calcEMA(closes, 50);

  // Find the entry bar
  let entryIdx = -1;
  for (let i = 0; i < k15.length; i++) {
    if (k15[i].closeTime >= trade.entryTime) { entryIdx = i; break; }
  }
  if (entryIdx < 0) return;

  // Show 5 bars before and 10 after entry
  const start = Math.max(0, entryIdx - 5);
  const end = Math.min(k15.length - 1, entryIdx + 10);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`${trade.coin} ${trade.type} — Entry $${trade.entryPrice} → SL $${trade.exitPrice} ($${trade.pnlUsd.toFixed(2)})`);
  console.log(`${"=".repeat(60)}`);

  // Analyze what happened
  const entryBar = k15[entryIdx];
  const entryEma = ema50[entryIdx];
  const priceVsEma = ((entryBar.close - entryEma) / entryEma * 100).toFixed(2);

  console.log(`\nEntry bar: ${new Date(entryBar.openTime).toISOString().replace("T"," ").slice(0,16)} UTC`);
  console.log(`Price vs EMA50 at entry: ${priceVsEma}% ${trade.type === "LONG" ? (Number(priceVsEma) > 0 ? "✅ above" : "⚠️ below") : (Number(priceVsEma) < 0 ? "✅ below" : "⚠️ above")}`);

  // Price action after entry
  console.log(`\nBar-by-bar after entry:`);
  for (let i = start; i <= end; i++) {
    const bar = k15[i];
    const ema = ema50[i];
    const isEntry = i === entryIdx;
    const isSL = bar.closeTime >= trade.exitTime && !k15.slice(start, i).some((b: any) => b.closeTime >= trade.exitTime);
    const marker = isEntry ? " ← ENTRY" : isSL ? " ← SL HIT" : "";
    const trend = !isNaN(ema) ? (bar.close > ema ? "↑above" : "↓below") : "  ---";
    console.log(
      `  ${new Date(bar.openTime).toISOString().slice(11,16)} | O:${bar.open.toFixed(4)} H:${bar.high.toFixed(4)} L:${bar.low.toFixed(4)} C:${bar.close.toFixed(4)} | EMA50:${ema.toFixed(4)} | ${trend}${marker}`
    );
  }

  // Post-SL: did price reverse?
  const slIdx = k15.findIndex((b: any) => b.closeTime >= trade.exitTime);
  if (slIdx >= 0 && slIdx + 5 < k15.length) {
    const postSlPrices = k15.slice(slIdx + 1, slIdx + 6).map((b: any) => b.close);
    const maxFavorable = trade.type === "LONG"
      ? Math.max(...postSlPrices)
      : Math.min(...postSlPrices);
    const wouldHavePnL = trade.type === "LONG"
      ? ((maxFavorable - trade.entryPrice) / trade.entryPrice * 100)
      : ((trade.entryPrice - maxFavorable) / trade.entryPrice * 100);
    console.log(`\nPost-SL price action (5 bars):`);
    console.log(`  Prices: ${postSlPrices.map((p: number) => "$" + p.toFixed(4)).join(" → ")}`);
    console.log(`  Best move after SL: ${wouldHavePnL > 0 ? "+" : ""}${wouldHavePnL.toFixed(2)}% ${wouldHavePnL > 0 ? "← would have been profitable!" : ""}`);
  }
}

async function main() {
  console.log("╔══════════════════════════════════════════════════════════╗");
  console.log("║        STOP LOSS TRADE ANALYSIS — Root Cause Review     ║");
  console.log("╚══════════════════════════════════════════════════════════╝");

  for (const trade of slTrades) {
    await analyzeTrade(trade);
  }

  // Summary
  console.log(`\n${"=".repeat(60)}`);
  console.log("SUMMARY");
  console.log(`${"=".repeat(60)}`);
  console.log(`Total SL trades: ${slTrades.length}`);
  console.log(`Total SL losses: $${slTrades.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  console.log(`Avg SL loss: $${(slTrades.reduce((s, t) => s + t.pnlUsd, 0) / slTrades.length).toFixed(2)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
