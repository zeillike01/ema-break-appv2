/**
 * Debug: check what trades are missing fibLevel and why backfill skips them.
 */
import { ConvexClient } from "convex/browser";

const DEPLOYMENT_URL = "https://tacit-cow-15.convex.cloud";

async function main() {
  const client = new ConvexClient(DEPLOYMENT_URL);
  
  // Get all trades missing fibLevel
  const all = await client.query("paperTrades:list" as any, {});
  const missing = all.filter((t: any) => t.fibLevel == null);
  
  console.log(`Total trades: ${all.length}`);
  console.log(`Missing fibLevel: ${missing.length}`);
  
  // Breakdown by book
  const byBook: Record<string, number> = {};
  for (const t of missing) {
    byBook[t.book ?? "unknown"] = (byBook[t.book ?? "unknown"] || 0) + 1;
  }
  console.log("\nMissing by book:");
  for (const [book, count] of Object.entries(byBook).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${book}: ${count}`);
  }
  
  // Show a few sample trades
  console.log("\nSample missing trades:");
  for (const t of missing.slice(0, 5)) {
    const entryTime = t.entryTime ?? t._creationTime;
    const age = (Date.now() - entryTime) / 86_400_000;
    console.log(`  ${t.coin} ${t.type} entry=$${t.entryPrice} book=${t.book} age=${age.toFixed(1)}d signalTime=${t.signalTime ? new Date(t.signalTime).toISOString() : "N/A"}`);
  }
  
  // Try fetching klines for the first trade to see if MEXC returns data
  const testTrade = missing[0];
  if (testTrade) {
    const MEXC = "https://contract.mexc.com";
    const STEP = 900;
    const entrySec = Math.floor((testTrade.entryTime ?? testTrade._creationTime) / 1000);
    const end = entrySec + STEP;
    const start = end - 999 * STEP;
    console.log(`\nTest: fetching klines for ${testTrade.coin} around ${new Date(entryTime).toISOString()}`);
    console.log(`  start=${new Date(start * 1000).toISOString()} end=${new Date(end * 1000).toISOString()}`);
    
    const url = `${MEXC}/api/v1/contract/kline/${testTrade.coin}_USDT?interval=Min15&start=${start}&end=${end}`;
    console.log(`  URL: ${url}`);
    
    const res = await fetch(url);
    const json = await res.json() as any;
    console.log(`  HTTP ${res.status}, success=${json.success}`);
    if (json.data?.time) {
      console.log(`  Got ${json.data.time.length} klines`);
      if (json.data.time.length > 0) {
        console.log(`  First: ${new Date(json.data.time[0] * 1000).toISOString()}`);
        console.log(`  Last:  ${new Date(json.data.time[json.data.time.length - 1] * 1000).toISOString()}`);
      }
    }
  }
  
  client.close();
}

main().catch(e => { console.error(e); process.exit(1); });
