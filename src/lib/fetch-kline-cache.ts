/**
 * KLINE CACHE SEEDER — download every (pair × interval) once into data/klines/
 *
 *   bun run src/lib/fetch-kline-cache.ts                 # seed all pairs × core intervals
 *   bun run src/lib/fetch-kline-cache.ts --only 15m,4h   # restrict intervals
 *   bun run src/lib/fetch-kline-cache.ts --pairs SOL,BTC # restrict pairs
 *
 * Runs against the shared CACHE_START_MS horizon from kline-cache.ts.
 * Subsequent runs are incremental: only the new tail since the last seed is
 * fetched, so re-seeding weekly costs a couple of requests per pair.
 */
import { getCachedKlines, cacheInfo, CACHE_START_MS } from "./kline-cache";

const PAIRS = [
  "BTC", "ETH", "SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "ARB",
  "DOGE", "XRP", "PUMPFUN", "FARTCOIN", "DOT",
];

const CORE_INTERVALS = ["15m", "1h", "4h"]; // the core lab stack

// ── Parse args: --only 15m,4h · --pairs SOL,BTC ──
const argv = process.argv.slice(2);
const onlyIdx = argv.indexOf("--only");
const intervals =
  onlyIdx >= 0 && argv[onlyIdx + 1]
    ? argv[onlyIdx + 1].split(",").map((s) => s.trim()).filter(Boolean)
    : CORE_INTERVALS;

const pairsIdx = argv.indexOf("--pairs");
const pairFilter =
  pairsIdx >= 0 && argv[pairsIdx + 1]
    ? argv[pairsIdx + 1].split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
    : null;

const pairs = pairFilter ? PAIRS.filter((p) => pairFilter.includes(p)) : PAIRS;

console.log("════════════════════════ kline cache seed ════════════════════════");
console.log(`dataset start: ${new Date(CACHE_START_MS).toISOString()}`);
console.log(`pairs (${pairs.length}): ${pairs.join(", ")}`);
console.log(`intervals: ${intervals.join(", ")}\n`);

async function main(): Promise<void> {
  let failed = 0;
  for (const pair of pairs) {
    for (const interval of intervals) {
      try {
        const bars = await getCachedKlines(pair, interval);
        const info = cacheInfo(pair, interval);
        console.log(
          `${pair.padEnd(9)} ${interval.padEnd(4)} ${String(bars.length).padStart(6)} bars  ` +
            `${info ? `${info.start.slice(0, 10)} → ${info.end.slice(0, 10)}` : "(none)"}`,
        );
      } catch (e: any) {
        failed++;
        console.error(`  ${pair} ${interval}: FAILED ${e?.message ?? e}`);
      }
      await new Promise((r) => setTimeout(r, 300)); // pace between pair×interval jobs
    }
  }
  console.log(`\ndone — ${failed} failed job(s)`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
