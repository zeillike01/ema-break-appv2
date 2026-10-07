#!/usr/bin/env bun
// Pull ~4y of MEXC futures 1H klines for the 13 qualifying coins.
// Chunked (5000 bars/req, 100-bar overlap, fetched-wins dedupe) to stay well
// under Convex response limits. Writes to data/lab/luxalgo/cache-4y —
// NEVER touches data/klines (live caches other labs rely on).
// Usage: bun run src/lib/luxphase2/pull-4y.ts BTC ETH [SOL ...]
import fs from "node:fs";
const SITE = "https://tacit-cow-15.convex.site";
const DIR = "data/lab/luxalgo/cache-4y";
const CHUNK = 5000, OVERLAP = 100, STEP_MS = 3600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(DIR, { recursive: true });

async function chunk(coin: string, bars: number, endMs: number): Promise<any[] | null> {
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(`${SITE}/api/forward-klines?coin=${coin}&bars=${bars}&endMs=${endMs}`);
      const j: any = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      return j.bars;
    } catch (e: any) {
      console.log(`  ${coin} chunk@${new Date(endMs).toISOString().slice(0, 10)} attempt ${a + 1}: ${String(e?.message ?? e).slice(0, 100)}`);
      await sleep(2000 * (a + 1));
    }
  }
  return null;
}

const coins = process.argv.slice(2);
if (!coins.length) { console.error("usage: pull-4y.ts COIN..."); process.exit(1); }
const now = Date.now();
for (const coin of coins) {
  const path = `${DIR}/${coin}-1h.json`;
  const m = new Map<number, any>();
  if (fs.existsSync(path)) { // resume: keep what a previous run stored
    const held = JSON.parse(fs.readFileSync(path, "utf8"));
    held.time.forEach((t: number, i: number) => m.set(t, { t, o: held.open[i], h: held.high[i], l: held.low[i], c: held.close[i], v: held.vol[i] }));
    console.log(`${coin}: resuming with ${m.size} bars`);
  }
  console.log(`${coin}: pulling 8 chunks...`);
  for (let k = 0; k < 8; k++) {
    const endMs = now - k * CHUNK * STEP_MS;
    const rows = await chunk(coin, CHUNK + OVERLAP, endMs);
    if (!rows?.length) { console.log(`  chunk ${k}: EMPTY`); continue; }
    const closed = rows.filter((x) => x.t + STEP_MS <= now);
    let added = 0;
    for (const x of closed) { if (!m.has(x.t)) added++; m.set(x.t, x); }
    console.log(`  chunk ${k}: ${rows.length} rows, +${added} new, total ${m.size}`);
    await sleep(500);
  }
  const ts = [...m.keys()].sort((a, b) => a - b);
  const g = (f: (x: any) => any) => ts.map((t) => f(m.get(t)));
  const out = {
    pair: coin, interval: "1h", startMs: ts[0], endMs: ts[ts.length - 1], updatedAt: Date.now(),
    time: ts, open: g((x) => x.o), high: g((x) => x.h), low: g((x) => x.l), close: g((x) => x.c), vol: g((x) => x.v),
  };
  fs.writeFileSync(path, JSON.stringify(out));
  console.log(`${coin}: DONE ${ts.length} bars ${new Date(ts[0]).toISOString().slice(0, 10)} -> ${new Date(ts[ts.length - 1]).toISOString().slice(0, 10)}\n`);
}
