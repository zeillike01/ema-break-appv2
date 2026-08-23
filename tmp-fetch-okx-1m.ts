/** Fetch 105 days of 1m candles from OKX swaps (for 90d sim + EMA warmup).
 *  Usage: bun tmp-fetch-okx-1m.ts SOL
 */
import * as fs from "fs";

const COIN = process.argv[2];
if (!COIN) { console.error("usage: bun tmp-fetch-okx-1m.ts <COIN>"); process.exit(1); }

const DAYS = 105;
const endTs = Date.now();
const startTs = endTs - DAYS * 86400_000;
const OUT = `/tmp/okx105-${COIN}-Min1.json`;

interface Bar { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }

async function fetchPage(after: number, attempt = 0): Promise<string[][]> {
  let status = 0;
  const url = `https://www.okx.com/api/v5/market/history-candles?instId=${COIN}-USDT-SWAP&bar=1m&after=${after}&limit=100`;
  try {
    const r = await fetch(url);
    status = r.status;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j.code !== "0") throw new Error(j.msg || j.code);
    return j.data as string[][];
  } catch (e: any) {
    if (attempt < 8) {
      await new Promise((res) => setTimeout(res, status === 429 ? 5000 : 500 * (attempt + 1)));
      return fetchPage(after, attempt + 1);
    }
    throw e;
  }
}

const CKPT = `/tmp/okx105-${COIN}-ckpt.json`;

function loadCkpt(): Map<number, Bar> {
  if (!fs.existsSync(CKPT)) return new Map();
  try { return new Map(JSON.parse(fs.readFileSync(CKPT, "utf8"))); } catch { return new Map(); }
}
let ckptDirty = 0;
function saveCkpt(m: Map<number, Bar>) {
  fs.writeFileSync(CKPT, JSON.stringify([...m.entries()]));
}

async function main() {
  // Build list of page boundaries (newest → oldest), 100 min per page
  const pages: number[] = [];
  let t = endTs;
  while (t > startTs) {
    pages.push(t);
    t -= 100 * 60_000;
  }
  console.log(`${COIN}: ${pages.length} pages to fetch (~${((DAYS * 1440) / 1000).toFixed(0)}k bars)`);

  const byKey = loadCkpt();
  console.log(`  resuming with ${byKey.size} bars from checkpoint`);
  const workers = 6;
  let next = 0;
  let done = 0;

  async function worker() {
    while (true) {
      const i = next++;
      if (i >= pages.length) return;
      const rows = await fetchPage(pages[i]);
      for (const row of rows) {
        const ot = +row[0];
        const bar: Bar = {
          openTime: ot,
          open: +row[1], high: +row[2], low: +row[3], close: +row[4],
          volume: +row[5], closeTime: ot + 60_000,
        };
        byKey.set(ot, bar);
      }
      done++;
      if (done % 100 === 0) {
        console.log(`  ${done}/${pages.length} pages, ${byKey.size} bars`);
        saveCkpt(byKey);
      }
      await new Promise((res) => setTimeout(res, 450)); // ~9 req/s total — under OKX limit
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));

  saveCkpt(byKey);
  const all = [...byKey.values()].sort((a, b) => a.openTime - b.openTime);
  fs.writeFileSync(OUT, JSON.stringify(all));
  const gaps = all.length > 1
    ? all.reduce((g, k, i) => i > 0 && k.openTime - all[i - 1].openTime !== 60_000 ? g + 1 : g, 0)
    : 0;
  console.log(`${COIN}: saved ${all.length} bars (${new Date(all[0].openTime).toISOString().slice(0, 10)} → ${new Date(all[all.length - 1].closeTime).toISOString().slice(0, 13)}h), gaps=${gaps}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
