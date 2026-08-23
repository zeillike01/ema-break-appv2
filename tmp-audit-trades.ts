/**
 * Audit all paper trades against historical 4H MACD filter.
 * For each trade, fetches 4H klines from MEXC at the time of entry and checks
 * whether the last CLOSED 4H bar's histogram allowed the trade direction.
 * Reports any trades that entered with a negative filter (the stale-filter bug).
 */
import { calculateMACD } from "./src/lib/strategy";

const MEXC_BASE = "https://contract.mexc.com";
const IV: Record<string, string> = { "4h": "Hour4" };

async function fetchKlines(symbol: string, interval: string, bars: number, endSec?: number): Promise<any[]> {
  const iv = IV[interval];
  if (!iv) throw new Error(`Unsupported: ${interval}`);
  const stepSec = 14400;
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
      close: d.close[i],
    }));
    collected = [...batch, ...collected];
    if (batch.length < 2) break;
    cursor = batch[0].openTime / 1000 - 1;
  }
  return collected.slice(-bars);
}

interface Trade {
  _id: string;
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  entryTime: number;
  exitPrice: number;
  exitTime: number;
  pnlUsd: number;
  reason: string;
}

async function auditTrade(trade: Trade): Promise<{
  trade: Trade;
  filterAllowed: boolean;
  histogram: number;
  filterBarTime: string;
  verdict: string;
}> {
  const entrySec = Math.floor(trade.entryTime / 1000);
  // Fetch 200 4H bars ending at entry time (to have full MACD history)
  const k4h = await fetchKlines(`${trade.coin}_USDT`, "4h", 200, entrySec);
  const closes = k4h.map((k: any) => k.close);
  const macd = calculateMACD(closes, 8, 17, 9);

  // Find the last 4H bar whose closeTime < entryTime
  let bestIdx = -1;
  for (let i = 0; i < k4h.length; i++) {
    if (k4h[i].closeTime < trade.entryTime) {
      bestIdx = i;
    } else {
      break;
    }
  }

  if (bestIdx < 0 || isNaN(macd.histogram[bestIdx])) {
    return {
      trade,
      filterAllowed: true,
      histogram: NaN,
      filterBarTime: "N/A",
      verdict: "SKIP (no valid 4H bar found)",
    };
  }

  const hist = macd.histogram[bestIdx];
  const filterAllowed = trade.type === "LONG" ? hist > 0 : hist < 0;
  const barTime = new Date(k4h[bestIdx].openTime).toISOString();

  let verdict: string;
  if (filterAllowed) {
    verdict = "✅ FILTER OK";
  } else {
    verdict = "🚨 STALE FILTER — entered against negative histogram!";
  }

  return { trade, filterAllowed, histogram: hist, filterBarTime: barTime, verdict };
}

async function main() {
  // Trades from DB (hardcoded from getTrades output)
  const trades: Trade[] = [
    { _id: "k971r7qc53q09c4w38sba6y2e18d1rpz", coin: "NEAR", type: "SHORT", entryPrice: 1.88, entryTime: 1787444100000, exitPrice: 1.88564, exitTime: 1787445000000, pnlUsd: -5.93, reason: "Stop Loss" },
    { _id: "k97b4wm91w9r7esqt4pjzdhc5x8cz2fa", coin: "PUMPFUN", type: "LONG", entryPrice: 0.004707, entryTime: 1787414400000, exitPrice: 0.004693, exitTime: 1787415300000, pnlUsd: -6.15, reason: "Stop Loss" },
    { _id: "k973czwtzxrej1fgc03hjg575d8cydda", coin: "ONDO", type: "SHORT", entryPrice: 0.3697, entryTime: 1787406300000, exitPrice: 0.37081, exitTime: 1787407200000, pnlUsd: -6.37, reason: "Stop Loss" },
    { _id: "k978txwdbre9nedcx9tmecmyqs8cyhe3", coin: "PUMPFUN", type: "LONG", entryPrice: 0.004631, entryTime: 1787386500000, exitPrice: 0.004617, exitTime: 1787387400000, pnlUsd: -6.60, reason: "Stop Loss" },
    { _id: "k97d6spynjs5jrw0mh0ry0y0ad8cygjd", coin: "ONDO", type: "LONG", entryPrice: 0.4187, entryTime: 1787369400000, exitPrice: 0.42372, exitTime: 1787371200000, pnlUsd: 16.61, reason: "Take Profit" },
    { _id: "k97c98771hr92mq00c2jcp6adx8cym1a", coin: "BTC", type: "LONG", entryPrice: 78570.1, entryTime: 1787369400000, exitPrice: 78334.39, exitTime: 1787372100000, pnlUsd: -5.94, reason: "Stop Loss" },
    { _id: "k979tnzvz6s8aqv464gxmn14fh8cy29n", coin: "SOL", type: "LONG", entryPrice: 95.5, entryTime: 1787367600000, exitPrice: 96.646, exitTime: 1787369400000, pnlUsd: 14.00, reason: "Take Profit" },
    { _id: "k97bbgjbc1e5v2ghhzppykz3gx8cy8cy", coin: "NEAR", type: "LONG", entryPrice: 2.068, entryTime: 1787367600000, exitPrice: 2.09282, exitTime: 1787369400000, pnlUsd: 14.00, reason: "Take Profit" },
  ];

  console.log("=== 4H MACD Filter Audit ===\n");

  let flagged = 0;
  let clean = 0;

  for (const trade of trades) {
    const result = await auditTrade(trade);
    const entryDate = new Date(trade.entryTime).toISOString().replace("T", " ").slice(0, 16);
    const histStr = isNaN(result.histogram) ? "N/A" : result.histogram.toFixed(4);

    console.log(`${result.verdict}`);
    console.log(`  ${trade.coin} ${trade.type} @ $${trade.entryPrice} | ${entryDate} UTC`);
    console.log(`  4H filter bar: ${result.filterBarTime} | histogram: ${histStr}`);
    console.log(`  PnL: $${trade.pnlUsd.toFixed(2)} (${trade.reason})`);
    console.log();

    if (!result.filterAllowed) flagged++;
    else clean++;
  }

  console.log("=== Summary ===");
  console.log(`Total trades: ${trades.length}`);
  console.log(`✅ Clean (filter OK): ${clean}`);
  console.log(`🚨 Stale filter: ${flagged}`);
  if (flagged > 0) {
    const lostPnl = trades.filter((_, i) => !false) // we need the results
    console.log(`\nTrades with stale filter should be removed and balance restored.`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
