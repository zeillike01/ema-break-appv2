/**
 * ENTRY TIMEFRAME SWEEP — 1m → 4h: which entry TF has the sweet spot?
 *
 * Same strategy shape at every TF: EMA 41 break | LB10 left pivots |
 * structure SL | ratchet 3R → 1.5R → 20R | 2.5% risk | $150 single account.
 * Confirm TF scales as entry/5, HTF MACD filter stays above entry:
 *
 *   1m → (no confirm)  · filter 4h
 *   5m → confirm 1m    · filter 4h
 *  15m → confirm 3m    · filter 4h   (current live config)
 *  30m → confirm 5m    · filter 4h
 *   1h → confirm 15m   · filter 4h
 *   4h → confirm 1h    · filter 1d
 *
 * The engine is TF-agnostic (all params in bars), so each combo is run by
 * swapping the cached kline files, then restoring the originals.
 *
 * Usage: bun run src/lib/run-tf-sweep.ts
 */

import { runSingleAccount } from "./run-single-account-backtest";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const CACHE_TAG = new Date().toISOString().slice(0, 10);
const MEXC_BASE = "https://contract.mexc.com";
const MEXC_IV: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
  "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};
const STEP_MS: Record<string, number> = {
  "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000,
};
const BARS_30D: Record<string, number> = {
  "1m": 43_200, "5m": 8_640, "15m": 2_880, "30m": 1_440,
  "1h": 720, "4h": 180, "1d": 120,
};

// Engine reads these labels: entry="15m", filter="4h", confirm="3m"
const ENGINE_LABELS = { entry: "15m", filter: "4h", confirm: "3m" };

function cachePath(coin: string, label: string) {
  return path.join("/tmp", `revsweep-${coin}-${label}-${CACHE_TAG}.json`);
}

function loadTf(coin: string, tf: string): Kline[] | null {
  const p = cachePath(coin, tf);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[]; } catch { return null; }
  }
  // Screen-cache fallback ONLY for the two TFs it actually holds — never for
  // other TFs (that would silently feed 15m data to a 5m/30m/1h combo).
  if (tf === "15m" || tf === "4h") {
    const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf}.json`);
    if (fs.existsSync(sp)) {
      try { return JSON.parse(fs.readFileSync(sp, "utf-8")) as Kline[]; } catch { return null; }
    }
  }
  return null;
}

async function fetchMexc(coin: string, tf: string, bars: number): Promise<Kline[]> {
  const iv = MEXC_IV[tf];
  const symbol = `${coin}_USDT`;
  const step = STEP_MS[tf];
  const end = Date.now();
  const earliest = end - bars * step;
  const out: Kline[] = [];
  const CHUNK = 2000; // MEXC caps at 2000 bars/request, newest-first
  let chunkEndMs = end;
  while (chunkEndMs > earliest) {
    const chunkStartSec = Math.floor(Math.max(earliest, chunkEndMs - CHUNK * step) / 1000);
    const chunkEndSec = Math.floor(chunkEndMs / 1000);
    const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${chunkStartSec}&end=${chunkEndSec}`;
    const res = await fetch(url);
    const json = (await res.json()) as any;
    const d = json.data;
    let batch: Kline[] = [];
    if (d?.time?.length) {
      // Columnar format — times in seconds
      for (let i = 0; i < d.time.length; i++) {
        batch.push({
          openTime: d.time[i] * 1000, open: +d.open[i], high: +d.high[i], low: +d.low[i], close: +d.close[i],
          volume: +(d.vol?.[i] ?? 0), closeTime: d.time[i] * 1000 + step - 1,
          quoteVolume: +(d.amount?.[i] ?? 0), trades: 0, isClosed: true,
        });
      }
    } else if (d?.klines?.length) {
      for (const k of d.klines) {
        batch.push({
          openTime: k.openTime, open: +k.open, high: +k.high, low: +k.low, close: +k.close,
          volume: +k.volume, closeTime: k.closeTime, quoteVolume: +k.quoteVolume,
          trades: +k.trades, isClosed: k.isClosed,
        });
      }
    } else {
      break; // no more data this far back
    }
    if (batch.length === 0) break;
    const prevEarliest = out.length ? out[0].openTime : Infinity;
    batch.sort((a, b) => a.openTime - b.openTime);
    out.unshift(...batch);
    if (batch[0].openTime >= prevEarliest) break; // no backward progress
    chunkEndMs = batch[0].openTime - step; // walk backward
    if (batch[0].openTime <= earliest) break; // reached target
  }
  if (out.length === 0) throw new Error(`No ${tf} data for ${coin}`);
  const map = new Map<number, Kline>();
  for (const k of out) map.set(k.openTime, k);
  return [...map.values()].sort((a, b) => a.openTime - b.openTime);
}

async function ensureTf(coin: string, tf: string) {
  if (loadTf(coin, tf)) return;
  process.stdout.write(`    fetching ${coin} ${tf}... `);
  const data = await fetchMexc(coin, tf, BARS_30D[tf] ?? 1000);
  fs.writeFileSync(cachePath(coin, tf), JSON.stringify(data));
  console.log(`${data.length} bars ✓`);
}

const COMBOS = [
  { label: "1m", entry: "1m", confirm: null as string | null, filter: "4h" },
  { label: "5m", entry: "5m", confirm: "1m", filter: "4h" },
  { label: "15m (live)", entry: "15m", confirm: "3m", filter: "4h" },
  { label: "30m", entry: "30m", confirm: "5m", filter: "4h" },
  { label: "1h", entry: "1h", confirm: "15m", filter: "4h" },
  { label: "4h", entry: "4h", confirm: "1h", filter: "1d" },
];

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  ENTRY TIMEFRAME SWEEP — 1m → 4h");
  console.log("  $150 single account · 8 pairs · 30d · EMA41 · LB10 · friction");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // Fetch all needed TFs once
  const tfsNeeded = new Set<string>();
  for (const c of COMBOS) { tfsNeeded.add(c.entry); tfsNeeded.add(c.filter); if (c.confirm) tfsNeeded.add(c.confirm); }
  console.log("  Ensuring data for TFs:", [...tfsNeeded].join(", "));
  for (const coin of PAIRS) {
    for (const tf of tfsNeeded) await ensureTf(coin, tf);
  }
  console.log("  Data ready.\n");

  // Backup the three engine-labeled files for all pairs
  const backup: Record<string, string | null> = {};
  for (const coin of PAIRS) {
    for (const label of Object.values(ENGINE_LABELS)) {
      const p = cachePath(coin, label);
      backup[p] = fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
    }
  }

  const results: { label: string; r: ReturnType<typeof runSingleAccount> }[] = [];
  try {
    // Preload ALL TF data into memory BEFORE any file swaps — loadTf must never
    // re-read a slot a previous combo overwrote.
    const mem: Record<string, Record<string, Kline[]>> = {};
    for (const coin of PAIRS) {
      mem[coin] = {};
      for (const tf of tfsNeeded) {
        const k = loadTf(coin, tf);
        if (!k) throw new Error(`Missing ${coin} ${tf} data`);
        mem[coin][tf] = k;
      }
    }

    for (const combo of COMBOS) {
      // Write this combo's data into the engine-labeled slots from memory
      for (const coin of PAIRS) {
        fs.writeFileSync(cachePath(coin, ENGINE_LABELS.entry), JSON.stringify(mem[coin][combo.entry]));
        fs.writeFileSync(cachePath(coin, ENGINE_LABELS.filter), JSON.stringify(mem[coin][combo.filter]));
        fs.writeFileSync(cachePath(coin, ENGINE_LABELS.confirm), JSON.stringify(combo.confirm ? mem[coin][combo.confirm] : []));
      }
      process.stdout.write(`▶ ${combo.label.padEnd(12)} `);
      const r = runSingleAccount(10, true, 41);
      results.push({ label: combo.label, r });
      console.log(`+${r.returnPct.toFixed(1)}% (${r.trades} trades)`);
    }
  } finally {
    // Restore originals
    for (const [p, content] of Object.entries(backup)) {
      if (content !== null) fs.writeFileSync(p, content);
    }
    console.log("\n  (original cache files restored)");
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  TIMEFRAME COMPARISON — 30 days, $150 single account");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(
    `  ${"TF".padEnd(12)} ${"Trades".padStart(7)} ${"WR%".padStart(7)} ${"PF".padStart(6)} ${"AvgR".padStart(8)} ${"Final".padStart(8)} ${"Return".padStart(9)} ${"MaxDD".padStart(7)}`
  );
  for (const { label, r } of results) {
    console.log(
      `  ${label.padEnd(12)} ${String(r.trades).padStart(7)} ${r.winRate.toFixed(1).padStart(7)} ${(r.pf === Infinity ? "∞" : r.pf.toFixed(2)).padStart(6)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2)}R $${r.finalBalance.toFixed(0).padStart(6)} ${(r.returnPct >= 0 ? "+" : "") + r.returnPct.toFixed(1)}% -${r.maxDrawdown.toFixed(1)}%`
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
