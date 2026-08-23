/** Fetch older 1m MEXC klines to extend the 31d cache to 90d, merging into mexc90-<COIN>-Min1.json */
import * as fs from "fs";

const BASE = "https://contract.mexc.com";
const COINS = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
const DAYS = 91;
const nowSec = Math.floor(Date.now() / 1000);
const startSec = nowSec - DAYS * 86400;

async function fetchPage(symbol: string, start: number, end: number): Promise<any> {
  const url = `${BASE}/api/v1/contract/kline/${symbol}?interval=Min1&start=${start}&end=${end}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as any;
  if (!json.success) throw new Error(json.message);
  return json.data;
}

async function main() {
  for (const coin of COINS) {
    const symbol = `${coin}_USDT`;
    const oldPath = `/tmp/mexc-${symbol}-Min1-259200.json`;
    const newPath = `/tmp/mexc90-${symbol}-Min1.json`;

    let existing: any[] = [];
    if (fs.existsSync(newPath)) {
      existing = JSON.parse(fs.readFileSync(newPath, "utf8"));
    } else if (fs.existsSync(oldPath)) {
      existing = JSON.parse(fs.readFileSync(oldPath, "utf8"));
    }
    const oldestHave = existing.length ? existing[0].openTime / 1000 : nowSec;
    console.log(`${coin}: have ${existing.length} bars from ${new Date(oldestHave * 1000).toISOString().slice(0, 10)}; need back to ${new Date(startSec * 1000).toISOString().slice(0, 10)}`);

    const older: any[] = [];
    let end = Math.min(oldestHave - 60, nowSec); // page backwards
    while (end > startSec) {
      const start = Math.max(startSec, end - 999 * 60);
      const d = await fetchPage(symbol, start, end);
      const n = d.time?.length ?? 0;
      if (n === 0) break;
      for (let i = 0; i < n; i++) {
        older.push({
          openTime: d.time[i] * 1000,
          open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
          volume: d.vol[i], closeTime: d.time[i] * 1000 + 60_000,
          quoteVolume: 0, trades: 0, isClosed: true,
        });
      }
      end = start - 1;
      if (n < 900) break;
    }

    const merged = [...older, ...existing].filter(
      (k, i, a) => i === 0 || k.openTime !== a[i - 1].openTime,
    );
    fs.writeFileSync(newPath, JSON.stringify(merged));
    console.log(`  fetched ${older.length} older bars → ${merged.length} total (${new Date(merged[0].openTime).toISOString().slice(0, 10)} → ${new Date(merged[merged.length - 1].closeTime).toISOString().slice(0, 13)}h)`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
