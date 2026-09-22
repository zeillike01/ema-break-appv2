#!/usr/bin/env bun
/**
 * PAPER STOP-FIDELITY LAB — how much of the paper book's win rate survives a
 * stop that can actually be hit?
 *
 *   bun convex data paperTrades --limit 2000 --format jsonLines \
 *     | bun run src/lib/run-paper-stop-fidelity-lab.ts
 *
 * WHY IT EXISTS. The paper book has NO exchange bracket, so its stop is one
 * price from the batched ticker, sampled every 5 minutes — and the live book's
 * stop is a resting MEXC SL that fills the wick. That asymmetry is not a detail:
 * a 5-minute sample cannot see a wick that touches the stop and recovers inside
 * the window, so the paper book KEEPS trades the live book loses. Measured on
 * the live window, on the 46 signals both books took, paper won 43.5% where live
 * won 39.1%, and the live↔paper per-trade R gap averaged −0.214R.
 *
 * The clearest single case (DOGE, 2026-09-21 23:33): the 5m bar wicked to
 * 0.09791, through BOTH books' stops, and closed back at 0.09950. Live's
 * bracket filled at −1.02R; paper never sampled it and rode the 04:00 rally to
 * +3.13R — a 4.15R swing on one trade.
 *
 * WHAT THIS DOES. It does NOT rewrite the book. It replays each closed trade's
 * real 5-minute bars through the SAME `rLockReplayBars` the engines run (which
 * now reports the first bar whose adverse extreme crossed the stop) and books
 * the counterfactual: a trade whose stop was breached BEFORE any lock exit
 * becomes a Stop Loss at the stop level, using the exact fill arithmetic
 * `rLockExit.layer2ExitTick` uses. Everything else keeps its recorded result.
 *
 * So the delta below is the SELF-CONSISTENT cost of the polling artifact, on
 * the book's own trades and its own bars — not a re-run of a different strategy.
 *
 * WHAT IT IS NOT. Not a verdict on the strategy: the paper book's record is
 * still the record, and the lock era (trailStartR set) only starts 2026-09-20.
 * Trades the 5m fetch cannot cover are excluded and counted, never guessed.
 */

import * as fs from "node:fs";
import { rLockReplayBars, type RLockBar } from "./r-lock";
import { fetchKlines } from "./mexc/mexcFetchers";

const EXIT_SLIP_BPS = 3; // matches rLockExit.ts / resolveLayer2Exits
const TAKER_FEE = 0.0006;
const BAR_MS_5M = 300_000;
const MAX_CONCURRENT_FETCHES = 5;

interface PaperRow {
  _id: string;
  coin: string;
  type: "LONG" | "SHORT" | string;
  status: string;
  entryPrice: number;
  slPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  realizedR: number | null;
  pnlUsd: number | null;
  reason?: string;
  sizeCoin: number;
  leverage?: number;
  book?: string;
  trailStartR?: number;
  trailStepR?: number;
  trailMaxR?: number;
}

// ── Input ────────────────────────────────────────────────────────────────────

function readRows(): PaperRow[] {
  const arg = process.argv[2];
  const raw = arg ? fs.readFileSync(arg, "utf8") : fs.readFileSync(0, "utf8");
  const rows = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as PaperRow);
  if (rows.length === 0) {
    console.error("No rows on stdin. Usage: bun convex data paperTrades --limit 2000 --format jsonLines | bun run src/lib/run-paper-stop-fidelity-lab.ts");
    process.exit(1);
  }
  return rows;
}

// ── Bars ─────────────────────────────────────────────────────────────────────

/** Fetch 5m bars once per coin, spanning every trade on it. */
async function barsForCoin(
  coin: string,
  oldestEntry: number,
  newestExit: number,
): Promise<Map<number, RLockBar>> {
  // Must span the WHOLE window: the coverage test below drops any trade whose
  // earliest bar starts after its entry, and a cap here silently shrinks the
  // replayable book to the newest few days. `fetchKlines` pages internally, so
  // asking for ~10 days of 5m bars is 3 requests, not 2,880.
  const need = Math.min(4000, Math.max(12, Math.ceil((newestExit + BAR_MS_5M - oldestEntry) / BAR_MS_5M) + 12));
  const ks = await fetchKlines(coin, "5m", need, newestExit + BAR_MS_5M);
  const map = new Map<number, RLockBar>();
  for (const k of ks) {
    map.set(k.openTime, {
      openTime: k.openTime,
      closeTime: k.closeTime,
      high: k.high,
      low: k.low,
    });
  }
  return map;
}

// ── The counterfactual ───────────────────────────────────────────────────────

type Outcome = {
  row: PaperRow;
  covered: boolean;
  /** The breach the ticker sample missed, when there was one. */
  breach: { atTime: number; price: number } | null;
  recordedR: number;
  correctedR: number;
  recordedPnl: number;
  correctedPnl: number;
  flipped: boolean;
};

/**
 * Book a stop-out exactly as `rLockExit.layer2ExitTick` now does: the stop level
 * plus stop-exit slippage, two taker fees, and R off |entry − sl|.
 */
function stopOutR(row: PaperRow): { r: number; pnl: number } {
  const isLong = row.type === "LONG";
  const slip = EXIT_SLIP_BPS / 10_000;
  const exitPrice = isLong ? row.slPrice * (1 - slip) : row.slPrice * (1 + slip);
  const side = isLong ? 1 : -1;
  const risk = Math.abs(row.entryPrice - row.slPrice);
  const notional = row.entryPrice * row.sizeCoin;
  const fees = notional * TAKER_FEE * 2;
  const gross = (exitPrice - row.entryPrice) * row.sizeCoin * side;
  const pnl = gross - fees;
  return { r: risk > 0 ? (side * (exitPrice - row.entryPrice)) / risk : 0, pnl };
}

/**
 * How far past the stop the bar traded, in % of the stop. A breach of a few
 * basis points is one or two ticks — real, but thin enough that the headline
 * should be shown to survive removing it.
 */
function breachDepthPct(row: PaperRow, breach: { price: number }): number {
  if (!(row.slPrice > 0)) return 0;
  return (Math.abs(breach.price - row.slPrice) / row.slPrice) * 100;
}

function evaluate(row: PaperRow, bars: Map<number, RLockBar>): Outcome {
  const recordedR = row.realizedR ?? 0;
  const recordedPnl = row.pnlUsd ?? 0;
  const base: Outcome = {
    row,
    covered: false,
    breach: null,
    recordedR,
    correctedR: recordedR,
    recordedPnl,
    correctedPnl: recordedPnl,
    flipped: false,
  };

  // Only closed rows with a priced outcome and a sane bracket are analyzable.
  if (
    !(row.entryPrice > 0) ||
    !(row.slPrice > 0) ||
    !(row.entryTime > 0) ||
    !(row.exitTime > row.entryTime) ||
    (row.type !== "LONG" && row.type !== "SHORT")
  ) {
    return base;
  }

  // Window must START at or before entry, or the replay would begin mid-trade
  // and a missing early bar could hide the breach. Same coverage rule the
  // engine's resolveLock uses.
  const ordered = [...bars.values()]
    .filter((b) => b.openTime <= row.exitTime)
    .sort((a, b) => a.openTime - b.openTime);
  if (ordered.length === 0) return base;
  if (ordered[0].openTime > row.entryTime) return base;

  const replay = rLockReplayBars({
    side: row.type,
    entryPrice: row.entryPrice,
    slPrice: row.slPrice,
    params: {
      startR: Number(row.trailStartR ?? 0),
      stepR: Number(row.trailStepR ?? 0),
      maxR: Number(row.trailMaxR ?? 0),
    },
    bars: ordered,
    sinceOpenTime: row.entryTime,
  });
  base.covered = true;

  if (!replay.stopBreach) return base;

  base.breach = replay.stopBreach;
  const { r, pnl } = stopOutR(row);
  base.correctedR = r;
  base.correctedPnl = pnl;
  base.flipped = recordedR > r + 1e-9;
  return base;
}

// ── Reporting ────────────────────────────────────────────────────────────────

const isWin = (r: number) => r > 0;
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const mean = (a: number[]) => (a.length ? sum(a) / a.length : 0);
const pct = (n: number, d: number) => (d ? ((n / d) * 100).toFixed(1) + "%" : "n/a");
const ts = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

async function main() {
  const all = readRows();
  const rows = all.filter((r) => r.status === "closed" && r.book === "layer2" && r.pnlUsd != null);

  console.log("═".repeat(74));
  console.log("PAPER STOP-FIDELITY LAB");
  console.log("═".repeat(74));
  const window = rows.map((r) => r.entryTime);
  console.log(
    `rows: ${all.length} read · ${rows.length} closed layer2 with a booked outcome`,
  );
  console.log(`window: ${ts(Math.min(...window))} → ${ts(Math.max(...rows.map((r) => r.exitTime)))}`);
  const lockEra = rows.filter((r) => Number(r.trailStartR ?? 0) > 0);
  console.log(
    `lock era (trailStartR set): ${lockEra.length} rows from ${ts(Math.min(...lockEra.map((r) => r.entryTime)))}`,
  );

  // Fetch bars per coin, bounded concurrency.
  const byCoin = new Map<string, PaperRow[]>();
  for (const r of rows) {
    const arr = byCoin.get(r.coin) ?? [];
    arr.push(r);
    byCoin.set(r.coin, arr);
  }
  console.log(`\nfetching 5m bars for ${byCoin.size} pairs…`);
  const barMap = new Map<string, Map<number, RLockBar>>();
  const coins = [...byCoin.keys()];
  for (let i = 0; i < coins.length; i += MAX_CONCURRENT_FETCHES) {
    const batch = coins.slice(i, i + MAX_CONCURRENT_FETCHES);
    await Promise.all(
      batch.map(async (coin) => {
        const rs = byCoin.get(coin)!;
        try {
          barMap.set(
            coin,
            await barsForCoin(
              coin,
              Math.min(...rs.map((r) => r.entryTime)),
              Math.max(...rs.map((r) => r.exitTime)),
            ),
          );
        } catch (e: any) {
          console.log(`  ${coin}: bar fetch failed — ${e?.message ?? e}`);
        }
      }),
    );
  }

  const outcomes = rows.map((r) => evaluate(r, barMap.get(r.coin) ?? new Map()));
  const covered = outcomes.filter((o) => o.covered);
  const uncovered = outcomes.filter((o) => !o.covered);
  const flipped = covered.filter((o) => o.flipped);

  console.log(`\n── COVERAGE ──`);
  console.log(`  replayed against real 5m bars: ${covered.length}/${rows.length}`);
  if (uncovered.length) {
    const cs = [...new Set(uncovered.map((o) => o.row.coin))].slice(0, 12).join(", ");
    console.log(`  NOT covered (excluded, never guessed): ${uncovered.length} — ${cs}`);
  }

  console.log(`\n── THE HEADLINE ──`);
  const head = (label: string, os: Outcome[], pick: (o: Outcome) => number) => {
    const rs = os.map(pick);
    const wins = rs.filter(isWin).length;
    console.log(
      `  ${label.padEnd(26)} n=${String(os.length).padStart(3)}  WR=${pct(wins, os.length).padStart(6)}` +
        `  netR=${sum(rs).toFixed(1).padStart(8)}  R/trade=${mean(rs).toFixed(3).padStart(7)}`,
    );
  };
  head("as booked (all rows)", covered, (o) => o.recordedR);
  head("bar-accurate stop", covered, (o) => o.correctedR);
  console.log("");
  head("as booked (lock era)", covered.filter((o) => Number(o.row.trailStartR ?? 0) > 0), (o) => o.recordedR);
  head("bar-accurate stop", covered.filter((o) => Number(o.row.trailStartR ?? 0) > 0), (o) => o.correctedR);

  console.log(`\n── THE FLIP ──`);
  console.log(
    `  trades that survived a bar which traded through their OWN stop: ${flipped.length}` +
      ` (${pct(flipped.length, covered.length)} of the replayable book)`,
  );
  if (flipped.length) {
    const dR = sum(flipped.map((o) => o.correctedR - o.recordedR));
    const dUsd = sum(flipped.map((o) => o.correctedPnl - o.recordedPnl));
    console.log(
      `  booked ${sum(flipped.map((o) => o.recordedR)).toFixed(1)}R on those rows;` +
        ` bar-accurate rule books ${sum(flipped.map((o) => o.correctedR)).toFixed(1)}R` +
        `  →  Δ ${dR.toFixed(1)}R ($${dUsd.toFixed(2)})`,
    );
    console.log(`  they were booked as wins on ${flipped.filter((o) => isWin(o.recordedR)).length} of ${flipped.length} rows\n`);
    console.log("  coin   side   entry(UTC)          stop        breach bar          wick      booked     corrected  as");
    for (const o of [...flipped].sort((a, b) => a.recordedR - b.recordedR)) {
      const r = o.row;
      console.log(
        `  ${r.coin.padEnd(6)} ${r.type.padEnd(6)} ${ts(r.entryTime)}` +
          `  ${r.slPrice.toPrecision(6).padEnd(10)}` +
          `  ${ts(o.breach!.atTime)}  ${o.breach!.price.toPrecision(6).padEnd(9)}` +
          `  ${o.recordedR.toFixed(2).padStart(6)}R  ${o.correctedR.toFixed(2).padStart(6)}R` +
          `  ${(r.reason ?? "—").slice(0, 22)}`,
      );
    }
  }

  if (flipped.length) {
    console.log(`\n── SENSITIVITY · does the headline depend on thin breaches? ──`);
    console.log("  a depth threshold keeps only breaches that traded THAT far past the stop");
    for (const thresh of [0, 0.05, 0.1, 0.25]) {
      const kept = flipped.filter((o) => breachDepthPct(o.row, o.breach!) > thresh);
      const dR = kept.length
        ? sum(covered.map((o) => (kept.includes(o) ? o.correctedR - o.recordedR : 0)))
        : 0;
      const wr = covered.filter((o) => isWin(kept.includes(o) ? o.correctedR : o.recordedR)).length;
      console.log(
        `    > ${thresh.toFixed(2)}% deep: ${String(kept.length).padStart(2)} flips` +
          `  →  WR ${pct(wr, covered.length).padStart(6)}  netR ${sum(
            covered.map((o) => (kept.includes(o) ? o.correctedR : o.recordedR)),
          ).toFixed(1).padStart(7)}  Δ ${dR.toFixed(1).padStart(7)}R`,
      );
    }
    const mintd = Math.min(...flipped.map((o) => breachDepthPct(o.row, o.breach!)));
    console.log(`  thinnest breach in the set: ${mintd.toFixed(3)}% past the stop`);
  }

  console.log(`\n── WHAT IT DOES NOT TOUCH ──`);
  const byReason = new Map<string, number>();
  for (const o of flipped) {
    const k = o.row.reason ?? "unknown";
    byReason.set(k, (byReason.get(k) ?? 0) + 1);
  }
  console.log("  flips came from these recorded exits:");
  for (const [k, v] of [...byReason.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${k.slice(0, 44).padEnd(46)} ${v}`);
  }
  console.log(
    "\n  A bar that reaches BOTH the armed rung and the stop in one 5m window stays" +
      "\n  rung-favouring (r-lock.ts STOP FIDELITY) — that residual is NOT repriced here.",
  );
  console.log(
    "\nNOTE: this is the self-consistent cost of the polling artifact on the book's own" +
      "\n  trades, not a re-run of a different strategy. Sample is one 10-day window.",
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
