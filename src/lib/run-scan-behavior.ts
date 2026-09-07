/**
 * UNIVERSE SCANNER — find coins that BEHAVE like INJ / TIA (not in the book).
 *
 * Profile every liquid MEXC USDT perp (top N by 24h volume, default 80) on the
 * same daily-behavior metrics as run-daily-behavior.ts, then score each against
 * the INJ/TIA behavioral signature:
 *   range ~6-10% · abs move >=3.0% · trend-days >=24% · chop-days <=38%
 *   4h flip rate 45-56% (trending, not whipsaw) · multi-day legs
 *
 * Excludes the current LAYER1_PAIRS book, stablecoins, and 1000x-wrapped
 * variants. Purely a pre-screen — finalists still need a real strategy
 * backtest + pair review before joining the book.
 *
 * Usage: bun run src/lib/run-scan-behavior.ts [topN] [--full]
 *   --full prints every scanned coin; default prints only candidates + context.
 */
import * as fs from "fs";
import * as path from "path";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { fetchMexc, analyze } from "./run-daily-behavior";

const CACHE_DIR = "/tmp/behscan";
function cachedFetch(coin: string): Promise<any> {
  const p = path.join(CACHE_DIR, `${coin}-4h.json`);
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - DAYS * 86400;
  if (fs.existsSync(p)) return Promise.resolve(JSON.parse(fs.readFileSync(p, "utf-8")));
  return fetchMexc(`${coin}_USDT`, "Hour4", startSec, nowSec).then((k) => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(p, JSON.stringify(k));
    return k;
  });
}

const TOP_N = Number(process.argv[2] ?? 80);
const FULL = process.argv.includes("--full");
const DAYS = 150;
const BASE = "https://contract.mexc.com";

const STABLES = new Set([
  "USDC", "FDUSD", "TUSD", "DAI", "PYUSD", "USDE", "USDT0", "USD0", "EUR", "AEUR", "EURI",
  "USDP", "GUSD", "LUSD", "FRAX", "TUSD0", "BUSD", "GHO", "CRVUSD", "RLUSD", "USD1", "USDD",
]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** INJ/TIA target box — criteria a coin must satisfy to be a behavior match */
const MATCH = {
  rangeMin: 6.0, rangeMax: 10.5,       // INJ/TIA 7.8 — high but not blow-off (JTO/WLD 10-11)
  absMoveMin: 3.0,                       // INJ/TIA 3.6
  trendDayMin: 24,                       // INJ/TIA 26/29
  chopDayMax: 38,                        // INJ/TIA 33-34 (JTO/WLD 35-37 borderline)
  altMin: 45, altMax: 56,                // INJ/TIA 52-53 (trending, not 55+ whipsaw)
  upRunMin: 4, dnRunMin: 5,              // multi-day legs: INJ 5/8, TIA 6/8
};

function isMatch(r: any): boolean {
  return (
    r.meanRange >= MATCH.rangeMin && r.meanRange <= MATCH.rangeMax &&
    r.meanAbsMove >= MATCH.absMoveMin &&
    r.trendDayPct >= MATCH.trendDayMin &&
    r.chopDayPct <= MATCH.chopDayMax &&
    r.alt4hPct >= MATCH.altMin && r.alt4hPct <= MATCH.altMax &&
    r.maxUpRun >= MATCH.upRunMin && r.maxDnRun >= MATCH.dnRunMin
  );
}

async function main() {
  // 1. Universe: all USDT perps by 24h volume
  const res = await fetch(`${BASE}/api/v1/contract/ticker`);
  const json = (await res.json()) as any;
  if (!json.success) throw new Error("ticker error");
  const universe = (json.data as any[])
    .filter((t) => t.symbol?.endsWith("_USDT") && !/^1000/.test(t.symbol))
    .map((t) => ({ coin: t.symbol.replace("_USDT", ""), volUsd: Number(t.amount24 ?? 0) }))
    .filter((u) => !STABLES.has(u.coin))
    .sort((a, b) => b.volUsd - a.volUsd);

  const book = new Set(LAYER1_PAIRS);
  const scanned = universe
    .filter((u) => !book.has(u.coin) && !u.coin.includes("USD") && !/^[0-9]/.test(u.coin))
    .slice(0, TOP_N);
  console.log(`SCANNING ${scanned.length} liquid pairs (top ${TOP_N} by 24h vol, excluding book ${book.size})...\n`);

  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - DAYS * 86400;

  const results: any[] = [];
  let active = 0;
  const failures: string[] = [];
  const volByCoin = new Map(universe.map((u) => [u.coin, u.volUsd]));
  const queue = scanned.map((u) => u.coin);
  await new Promise<void>((resolve) => {
    function next() {
      if (!queue.length && active === 0) return resolve();
      while (active < 2 && queue.length) {
        const coin = queue.shift()!;
        active++;
        (async () => {
          try {
            const k4h = await cachedFetch(coin);
            const r = analyze(coin, k4h);
            results.push({ ...r, volUsd: volByCoin.get(coin) ?? 0 });
          } catch (e: any) { failures.push(`${coin}: ${e.message}`); }
          active--;
          next();
        })();
      }
    }
    next();
  });
  for (const f of failures) console.log(`  [skip] ${f}`);
  if (failures.length) console.log("");

  const withDays = results.filter((r) => r.days >= 90);   // need enough history
  const young = results.filter((r) => r.days < 90);
  const candidates = withDays.filter(isMatch).sort((a, b) => b.meanAbsMove - a.meanAbsMove);
  const nearMiss = withDays.filter((r) => !isMatch(r)).sort((a, b) => b.meanRange - a.meanRange);

  const hdr = `  ${"coin".padEnd(9)} ${"vol$M".padStart(7)} ${"range%".padStart(6)} ${"|move|%".padStart(7)} ${"trend%".padStart(6)} ${"chop%".padStart(6)} ${"alt4h%".padStart(6)} ${"upRun".padStart(5)} ${"dnRun".padStart(5)}`;
  const line = (r: any) =>
    `  ${r.coin.padEnd(9)} ${(r.volUsd / 1e6).toFixed(0).padStart(7)} ${r.meanRange.toFixed(1).padStart(6)} ${r.meanAbsMove.toFixed(1).padStart(7)} ` +
    `${String(r.trendDayPct).padStart(6)} ${String(r.chopDayPct).padStart(6)} ${String(r.alt4hPct).padStart(6)} ${String(r.maxUpRun).padStart(5)} ${String(r.maxDnRun).padStart(5)}`;

  console.log("════════════════════════════════════════════════════════════════════════");
  console.log(`  BEHAVIOR MATCHES (${candidates.length}/${withDays.length} with enough history)`);
  console.log("  INJ reference: range 7.8 · |move| 3.6 · trend 26 · chop 34 · alt4h 53.1 · 5U/8D");
  console.log("  TIA reference: range 7.8 · |move| 3.6 · trend 29 · chop 33 · alt4h 52.1 · 6U/8D");
  console.log("════════════════════════════════════════════════════════════════════════");
  if (!candidates.length) console.log("  (none)");
  else {
    console.log(hdr);
    for (const r of candidates) console.log(line(r));
  }

  console.log("\n  ── Near-miss (misses ≥1 criterion; next 20 by range) ──");
  console.log(hdr);
  for (const r of nearMiss.slice(0, 20)) {
    const marks = [
      r.meanRange >= MATCH.rangeMin && r.meanRange <= MATCH.rangeMax ? "" : "range",
      r.meanAbsMove >= MATCH.absMoveMin ? "" : "move",
      r.trendDayPct >= MATCH.trendDayMin ? "" : "trend",
      r.chopDayPct <= MATCH.chopDayMax ? "" : "chop",
      r.alt4hPct >= MATCH.altMin && r.alt4hPct <= MATCH.altMax ? "" : "alt",
      r.maxUpRun >= MATCH.upRunMin && r.maxDnRun >= MATCH.dnRunMin ? "" : "legs",
    ].filter(Boolean).join(",");
    console.log(`${line(r)}  ✗${marks ? " " + marks : ""}`);
  }

  if (young.length) {
    console.log(`\n  ── Too young to judge (${young.length}, <90 days listed) ──`);
    console.log(`     ${young.map((r) => r.coin).join(", ")}`);
  }

  console.log("\n  NOTE: behavior profile only — directionally similar price action. Candidates");
  console.log("  must still pass a strategy backtest (reversal | EMA41 | 4H MACD | ratchet) and the");
  console.log("  pair-review profitability check before they belong in the book.");
}

if (import.meta.main) main();
