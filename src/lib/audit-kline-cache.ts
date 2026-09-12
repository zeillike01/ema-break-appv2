/**
 * KLINE CACHE AUDIT — verify the on-disk dataset is actually trustworthy.
 *
 *   bun run src/lib/audit-kline-cache.ts            # structure + integrity, all files
 *   bun run src/lib/audit-kline-cache.ts --live     # + fetch live bars and diff them
 *
 * Checks per (pair, interval) file:
 *   1. column arrays all same length, non-empty
 *   2. openTime strictly increasing, zero duplicates
 *   3. bar spacing = k × interval (counts internal gaps — halts/missing data)
 *   4. OHLC sanity: high ≥ max(open,close), low ≤ min(open,close), prices > 0
 *   5. STALE-FORMING detection: last bar's closeTime > file updatedAt → the
 *      bar was still forming when cached, so its OHLC is partial and must be
 *      refreshed on the next tail fetch (merge precedence decides if it CAN be)
 *   6. coverage vs CACHE_START_MS
 * With --live: re-fetch a sample of stored bars directly from MEXC and diff
 * OHLCV exactly — catches silent corruption (unit mixups, revision, merge bugs).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CACHE_START_MS } from "./kline-cache";

const CACHE_DIR = path.join(process.cwd(), "data", "klines");
const MEXC_FUTURES = "https://contract.mexc.com";

const INTERVAL_SEC: Record<string, number> = {
  "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400,
};
const MEXC_INTERVAL: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30", "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};

type CacheFile = {
  pair: string; interval: string; startMs: number; endMs: number; updatedAt: number;
  time: number[]; open: number[]; high: number[]; low: number[]; close: number[]; vol: number[];
};

type Issue = { file: string; kind: string; detail: string };

async function fetchLiveBars(pair: string, interval: string, startSec: number, endSec: number) {
  const url = `${MEXC_FUTURES}/api/v1/contract/kline/${pair}_USDT?interval=${MEXC_INTERVAL[interval]}&start=${startSec}&end=${endSec}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as any;
  if (!json.success) throw new Error(json.message ?? "mexc error");
  const d = json.data as any;
  const step = INTERVAL_SEC[interval];
  const out: Record<number, { o: number; h: number; l: number; c: number; v: number }> = {};
  for (let i = 0; i < (d.time?.length ?? 0); i++) {
    out[d.time[i] * 1000] = { o: d.open[i], h: d.high[i], l: d.low[i], c: d.close[i], v: d.vol[i] };
  }
  void step;
  return out;
}

async function main() {
  const withLive = process.argv.includes("--live");
  // Expected dataset horizon can be narrowed: `--since 2026-09-01` validates
  // coverage from that date (e.g. after a windowed seed) instead of flagging
  // every file that legitimately starts later than CACHE_START_MS.
  const sinceIdx = process.argv.indexOf("--since");
  const sinceArg = sinceIdx >= 0 ? process.argv[sinceIdx + 1] : undefined;
  const expectedStart = sinceArg ? Date.parse(`${sinceArg}T00:00:00.000Z`) : CACHE_START_MS;
  if (Number.isNaN(expectedStart)) throw new Error(`Bad --since value: ${sinceArg}`);
  const issues: Issue[] = [];
  let filesChecked = 0;
  let barsChecked = 0;
  let liveDiffs = 0;
  let liveChecked = 0;

  const files = fs.existsSync(CACHE_DIR)
    ? fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith(".json")).sort()
    : [];

  if (files.length === 0) {
    console.log("No cache files found in data/klines/ — run `bun run cache:seed` first.");
    return;
  }

  for (const fileName of files) {
    const f = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, fileName), "utf8")) as CacheFile;
    filesChecked++;
    const step = INTERVAL_SEC[f.interval];
    const n = f.time.length;

    const bad = (kind: string, detail: string) => issues.push({ file: fileName, kind, detail });

    // 1. array lengths
    if (n === 0) { bad("empty", "no bars"); continue; }
    if (f.open.length !== n || f.high.length !== n || f.low.length !== n || f.close.length !== n || f.vol.length !== n) {
      bad("ragged-columns", `time=${n} open=${f.open.length} high=${f.high.length} low=${f.low.length} close=${f.close.length} vol=${f.vol.length}`);
      continue;
    }

    // 2. monotonic + dedupe
    let dups = 0, unordered = 0;
    for (let i = 1; i < n; i++) {
      if (f.time[i] === f.time[i - 1]) dups++;
      else if (f.time[i] < f.time[i - 1]) unordered++;
    }
    if (dups) bad("duplicate-openTimes", `${dups} duplicate(s)`);
    if (unordered) bad("unordered", `${unordered} out-of-order pair(s)`);

    // 3. spacing → internal gaps
    let gaps = 0;
    let firstGap: string | null = null;
    for (let i = 1; i < n; i++) {
      const delta = f.time[i] - f.time[i - 1];
      if (delta !== step * 1000) {
        gaps++;
        if (!firstGap) firstGap = `${new Date(f.time[i - 1]).toISOString()} → +${delta / 1000}s`;
      }
    }
    if (gaps) bad("internal-gaps", `${gaps} gap(s); first: ${firstGap}`);

    // 4. OHLC sanity
    let badBars = 0;
    for (let i = 0; i < n; i++) {
      const { open: o, high: h, low: l, close: c } = f;
      if (!(o[i] > 0) || !(h[i] > 0) || !(l[i] > 0) || !(c[i] > 0) ||
          h[i] < Math.max(o[i], c[i]) || l[i] > Math.min(o[i], c[i]) || h[i] < l[i]) {
        badBars++;
        if (badBars <= 3) bad("ohlc-sanity", `bar ${new Date(f.time[i]).toISOString()} o=${o[i]} h=${h[i]} l=${l[i]} c=${c[i]}`);
      }
    }
    if (badBars > 3) bad("ohlc-sanity", `... ${badBars} total bad bars`);
    barsChecked += n;

    // 5. stale-forming tail
    const lastClose = f.time[n - 1] + step * 1000;
    if (lastClose > f.updatedAt) {
      bad("stale-forming-tail", `last bar ${new Date(f.time[n - 1]).toISOString()} closed ${new Date(lastClose).toISOString()} > updatedAt ${new Date(f.updatedAt).toISOString()} — partial OHLC on disk`);
    }

    // 6. coverage — each file is validated against the LATER of the audit
    // horizon (--since) and the file's OWN recorded request start (f.startMs =
    // what its seed was asked for). A file requested from 2026-09-01 isn't
    // flagged for starting 2026-09-01; one that promised 2026-05-15 but
    // delivers less still is.
    const fileExpected = Math.max(expectedStart, f.startMs ?? expectedStart);
    if (f.time[0] > fileExpected) {
      bad("coverage", `starts ${new Date(f.time[0]).toISOString()} — expected from ${new Date(fileExpected).toISOString()} (listing date or empty head-fetch)`);
    }

    // 7. live fidelity spot-check (5 bars spread across the file)
    if (withLive) {
      const samples = [0.05, 0.3, 0.55, 0.8, n - 1].map((frac) => Math.min(n - 1, Math.floor(frac * n)));
      for (const idx of samples) {
        const t = f.time[idx];
        try {
          const live = await fetchLiveBars(f.pair, f.interval, Math.floor(t / 1000), Math.floor(t / 1000) + 1);
          const lb = live[t];
          liveChecked++;
          if (!lb) { issues.push({ file: fileName, kind: "live-missing", detail: `bar ${new Date(t).toISOString()} not returned by MEXC` }); continue; }
          const diffs: string[] = [];
          if (lb.o !== f.open[idx]) diffs.push(`open ${f.open[idx]}≠${lb.o}`);
          if (lb.h !== f.high[idx]) diffs.push(`high ${f.high[idx]}≠${lb.h}`);
          if (lb.l !== f.low[idx]) diffs.push(`low ${f.low[idx]}≠${lb.l}`);
          if (lb.c !== f.close[idx]) diffs.push(`close ${f.close[idx]}≠${lb.c}`);
          if (lb.v !== f.vol[idx]) diffs.push(`vol ${f.vol[idx]}≠${lb.v}`);
          if (diffs.length) {
            liveDiffs++;
            issues.push({ file: fileName, kind: "live-diff", detail: `bar ${new Date(t).toISOString()}: ${diffs.join(", ")}` });
          }
        } catch (e: any) {
          issues.push({ file: fileName, kind: "live-fetch-failed", detail: e?.message ?? String(e) });
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }

  console.log("════════════════════════ kline cache audit ════════════════════════");
  console.log(`files: ${filesChecked} · bars: ${barsChecked.toLocaleString()} · horizon: ${new Date(expectedStart).toISOString().slice(0, 10)} →${withLive ? ` · live-compared: ${liveChecked}` : ""}\n`);

  if (issues.length === 0) {
    console.log("✅ CLEAN — no structural, integrity, or (if --live) fidelity issues found.");
  } else {
    const byKind: Record<string, Issue[]> = {};
    for (const i of issues) (byKind[i.kind] ??= []).push(i);
    console.log(`⚠️  ${issues.length} issue(s):`);
    for (const [kind, list] of Object.entries(byKind)) {
      console.log(`\n  ${kind} × ${list.length}`);
      for (const i of list.slice(0, 6)) console.log(`    ${i.file}: ${i.detail}`);
      if (list.length > 6) console.log(`    … ${list.length - 6} more`);
    }
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
