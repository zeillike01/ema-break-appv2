import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { backtestConfluence, type ConfluenceBacktestResult } from "./confluence-backtest";

/**
 * Offline report for the standalone confluence book. It intentionally reads
 * the disk cache only: a historical result must be reproducible and must not
 * silently widen the sample with a fresh network request.
 */
async function main() {
  const results: ConfluenceBacktestResult[] = [];
  for (const coin of SEP11_25_SNAPSHOT) {
    const [k15, h4] = await Promise.all([
      getCachedKlines(coin, "15m", { localOnly: true, readOnly: true }),
      getCachedKlines(coin, "4h", { localOnly: true, readOnly: true }),
    ]);
    if (k15.length < 100 || h4.length < 30) continue;
    results.push(backtestConfluence(coin, k15, h4));
  }

  const allTrades = results.flatMap((r) => r.trades);
  const byPattern: Record<string, { trades: number; grossR: number; feesR: number; netR: number; winRate: number }> = {};
  const byAdvisor: Record<string, { signals: number; trades: number; netR: number; winRate: number }> = {};
  for (const result of results) {
    for (const [pattern, value] of Object.entries(result.byPattern)) {
      const row = byPattern[pattern] ?? { trades: 0, grossR: 0, feesR: 0, netR: 0, winRate: 0 };
      row.trades += value.trades;
      row.grossR += result.trades.filter((t) => t.pattern === pattern).reduce((sum, t) => sum + t.grossR, 0);
      row.feesR += result.trades.filter((t) => t.pattern === pattern).reduce((sum, t) => sum + t.feesR, 0);
      row.netR += value.netR;
      byPattern[pattern] = row;
    }
    for (const [bucket, value] of Object.entries(result.byAdvisor)) {
      const row = byAdvisor[bucket] ?? { signals: 0, trades: 0, netR: 0, winRate: 0 };
      row.signals += value.signals;
      row.trades += value.trades;
      row.netR += value.netR;
      byAdvisor[bucket] = row;
    }
  }
  for (const [pattern, row] of Object.entries(byPattern)) {
    const trades = allTrades.filter((t) => t.pattern === pattern);
    row.winRate = trades.length ? trades.filter((t) => t.netR > 0).length / trades.length : 0;
  }
  for (const [bucket, row] of Object.entries(byAdvisor)) {
    const trades = allTrades.filter((t) => {
      if (bucket.startsWith("aggregate:")) {
        const status = t.direction === "long" ? t.advisor.longStatus : t.advisor.shortStatus;
        return `aggregate:${t.direction}:${status}` === bucket;
      }
      return t.advisor.signals.some((s) => `${s.id}:${s.side}` === bucket);
    });
    row.winRate = trades.length ? trades.filter((t) => t.netR > 0).length / trades.length : 0;
  }

  const report = {
    generatedAt: new Date().toISOString(),
    source: "data/klines (local-only closed candles)",
    requestedPairs: SEP11_25_SNAPSHOT.length,
    completedPairs: results.length,
    from: results.length ? Math.min(...results.map((r) => r.from)) : null,
    to: results.length ? Math.max(...results.map((r) => r.to)) : null,
    totals: {
      signals: results.reduce((n, r) => n + r.signals, 0),
      trades: allTrades.length,
      grossR: allTrades.reduce((n, t) => n + t.grossR, 0),
      feesR: allTrades.reduce((n, t) => n + t.feesR, 0),
      netR: allTrades.reduce((n, t) => n + t.netR, 0),
      wins: allTrades.filter((t) => t.netR > 0).length,
    },
    byPattern,
    byAdvisor,
    perPair: results.map((r) => ({ coin: r.coin, bars15m: r.bars15m, bars4h: r.bars4h, ...r.stats })),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
