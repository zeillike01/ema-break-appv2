/**
 * Fetch 1m + 5m candle data for all pairs from MEXC futures.
 * MEXC spot API is geo-blocked, but futures API works.
 * 
 * Usage: bun run src/lib/fetch-1m5m-data.ts
 */
import * as fs from "fs";

const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB"];
const MEXC_FUTURES = "https://futures.mexc.com";

async function fetchKlines(symbol: string, interval: string, limit: number): Promise<any[]> {
  const url = `${MEXC_FUTURES}/api/v1/contract/klines/${symbol}_USDT?interval=${interval}&limit=${limit}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  const json = await res.json() as any;
  return json?.data ?? [];
}

async function main() {
  for (const pair of PAIRS) {
    for (const [tf, mexcInterval] of [["Min1", "1m"], ["Min5", "5m"]] as const) {
      const path = `/tmp/cand-${pair}-${tf}.json`;
      if (fs.existsSync(path)) {
        console.log(`${pair} ${tf}: already cached`);
        continue;
      }

      console.log(`Fetching ${pair} ${tf}...`);
      try {
        // MEXC futures max limit is 1000 per request
        // For 30 days of 1m = 43200 candles, need multiple requests
        // For 30 days of 5m = 8640 candles, need ~9 requests
        const allKlines: any[] = [];
        let endTime = 0; // 0 = latest

        const batchSize = mexcInterval === "1m" ? 1000 : 1000;
        const maxBatches = mexcInterval === "1m" ? 45 : 10; // ~45k for 1m, ~10k for 5m

        for (let batch = 0; batch < maxBatches; batch++) {
          let url = `${MEXC_FUTURES}/api/v1/contract/klines/${pair}_USDT?interval=${mexcInterval}&limit=${batchSize}`;
          if (endTime > 0) url += `&end=${endTime}`;

          const res = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0" },
          });
          if (!res.ok) {
            console.log(`  Batch ${batch} failed: ${res.status}`);
            break;
          }
          const json = await res.json() as any;
          const data = json?.data ?? [];
          if (data.length === 0) break;

          allKlines.push(...data);
          // Get the earliest timestamp from this batch
          const earliest = Math.min(...data.map((k: any) => k[0]));
          if (earliest <= endTime || data.length < batchSize) break;
          endTime = earliest - 1;

          // Small delay to avoid rate limits
          await new Promise(r => setTimeout(r, 200));
        }

        // Convert to our format
        const raw = {
          time: [] as number[],
          open: [] as number[],
          high: [] as number[],
          low: [] as number[],
          close: [] as number[],
          vol: [] as number[],
        };

        // Sort by time ascending
        allKlines.sort((a: any, b: any) => a[0] - b[0]);
        // Deduplicate
        const seen = new Set<number>();
        for (const k of allKlines) {
          if (seen.has(k[0])) continue;
          seen.add(k[0]);
          raw.time.push(k[0]);
          raw.open.push(parseFloat(k[1]));
          raw.high.push(parseFloat(k[2]));
          raw.low.push(parseFloat(k[3]));
          raw.close.push(parseFloat(k[4]));
          raw.vol.push(parseFloat(k[5]));
        }

        fs.writeFileSync(path, JSON.stringify(raw));
        console.log(`  Saved ${pair} ${tf}: ${raw.time.length} candles (${raw.time.length > 0 ? new Date(raw.time[0]).toISOString().slice(0,10) : '?'} to ${raw.time.length > 0 ? new Date(raw.time[raw.time.length-1]).toISOString().slice(0,10) : '?'})`);
      } catch (e: any) {
        console.log(`  ERROR: ${e.message}`);
      }
    }
  }
}

main().catch(console.error);
