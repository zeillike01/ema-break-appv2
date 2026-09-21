#!/usr/bin/env bun
/**
 * 4H ADVISOR VETO-LATCH LAB (2026-09-21).
 *
 * QUESTION IT ANSWERS
 *   The 4H pair advisor VETOED APT and TAO on the 4H bar closing 12:00 on
 *   2026-09-21 ("thin-volume zone near 4H highs" + RSI-Div flip down), then
 *   RELEASED both on the bar closing 16:00 — and the book bought them at
 *   16:03, three minutes after the flag cleared, straight into the largest
 *   drawdown cluster on the live ledger. So: does a veto that PERSISTS for a
 *   few bars after the flag clears block the exhausted entries without
 *   killing the runners?
 *
 * HOW IT MEASURES (no drift by construction)
 *   The detector is the SHIPPED pure function: for every closed 4H bar the
 *   lab calls `evaluateAdvisor(klines[0..i])` — literally the reading the
 *   advisor tick would have stored for that bar — using the SHIPPED config
 *   resolver `advisorConfigFrom` (imported from convex/advisor.ts, the same
 *   function the tick and the BTC backfill use). Nothing is re-implemented.
 *
 *   Scoring reuses the ledger's OWN entries: trades the engine actually took.
 *   A latch only ever BLOCKS entries; it never invents one. Trades are read
 *   from a JSON snapshot on disk (one Convex read, no writes):
 *
 *     bunx convex run paperTrading:getLayer2Trades '{}' > /tmp/latch-trades.json
 *
 * LATCH SEMANTICS
 *   L = 0 reproduces the shipped gate exactly (veto only on the bar that
 *   carries the flag). L = n keeps a pair's side vetoed for n EXTRA 4H bars
 *   after the flag clears, i.e. bar i is vetoed when any bar in [i-n, i] was
 *   vetoed. L=0 must block ~0 trades on a book that only contains entries the
 *   shipped gate already let through — that is this lab's parity anchor.
 *
 * USAGE
 *   bun run backtest:advisorlatch
 *   bun run backtest:advisorlatch -- --trades=/tmp/latch-trades.json --latches=0,1,2,3
 */

import * as fs from "node:fs";
import { evaluateAdvisor } from "./htf-advisor";
import { advisorConfigFrom } from "../convex/advisor";
import { fetchKlines } from "./mexc/mexcFetchers";
import type { Kline } from "./types";

/** evaluateAdvisor's own warm-up floor (MIN_BARS in htf-advisor.ts). */
const MIN_BARS = 120;
/** 4H bars to fetch: MIN_BARS of warm-up + ~12 days of verdicts. */
const FETCH_BARS = 220;
/** The advisor cron publishes at :02 past the 4H close, so a bar's verdict is
 *  not readable by the engine until then. Mirrors that lag. */
const PUBLISH_LAG_MS = 2 * 60_000;
const DAY_MS = 86_400_000;

type Side = "LONG" | "SHORT";

interface Trade {
  coin: string;
  side: Side;
  entryTime: number;
  r: number;
}

interface BarVerdict {
  barTime: number; // closeTime of the 4H bar this verdict describes
  longVeto: boolean;
  shortVeto: boolean;
  longVotes: number;
  shortVotes: number;
}

function parseArgs(argv: string[]) {
  const get = (name: string, fallback: string) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  return {
    trades: get("trades", "/tmp/latch-trades.json"),
    latches: get("latches", "0,1,2,3")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0),
  };
}

function loadTrades(path: string): Trade[] {
  const raw = JSON.parse(fs.readFileSync(path, "utf8")) as any[];
  return raw
    .filter((t) => t.status === "closed" && Number.isFinite(t.entryTime) && t.coin)
    .map((t) => ({
      coin: String(t.coin),
      side: ((t.type ?? t.side) === "SHORT" ? "SHORT" : "LONG") as Side,
      entryTime: Number(t.entryTime),
      r: Number(t.realizedR ?? 0),
    }));
}

/** Replay the shipped detector bar-by-bar: exactly what the tick would store. */
function buildVerdicts(klines: Kline[], cfg: any): BarVerdict[] {
  const longTh = Number(cfg.advisorLongThreshold ?? 2);
  const shortTh = Number(cfg.advisorShortThreshold ?? 1);
  const out: BarVerdict[] = [];
  for (let i = MIN_BARS - 1; i < klines.length; i++) {
    const s = evaluateAdvisor(klines.slice(0, i + 1), cfg);
    if (!s) continue;
    out.push({
      barTime: s.barTime,
      longVotes: s.long.votes,
      shortVotes: s.short.votes,
      // Same conjunct the engine applies at gate time (advisorVetoFor).
      longVeto: s.long.status === "veto" && s.long.votes >= longTh,
      shortVeto: s.short.status === "veto" && s.short.votes >= shortTh,
    });
  }
  return out;
}

/**
 * Index of the verdict the engine would have read at `entryTime`: the newest
 * 4H bar published strictly before the entry.
 */
function verdictIndexAt(verdicts: BarVerdict[], entryTime: number): number {
  let lo = -1;
  for (let i = 0; i < verdicts.length; i++) {
    if (verdicts[i].barTime + PUBLISH_LAG_MS <= entryTime) lo = i;
    else break;
  }
  return lo;
}

function isLatchedVeto(verdicts: BarVerdict[], idx: number, side: Side, latch: number): boolean {
  for (let j = Math.max(0, idx - latch); j <= idx; j++) {
    const v = verdicts[j];
    if (side === "LONG" ? v.longVeto : v.shortVeto) return true;
  }
  return false;
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** Paired-day t on the delta between kept and actual, grouped by UTC day. */
function pairedDayT(scored: { t: Trade; blocked: boolean }[]): { t: number; days: number } {
  const byDay = new Map<number, number>();
  for (const s of scored) {
    const d = Math.floor(s.t.entryTime / DAY_MS);
    byDay.set(d, (byDay.get(d) ?? 0) + (s.blocked ? -s.t.r : 0));
  }
  const deltas = [...byDay.values()];
  const n = deltas.length;
  if (n < 2) return { t: 0, days: n };
  const m = mean(deltas);
  const sd = Math.sqrt(deltas.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1));
  return { t: sd === 0 ? 0 : m / (sd / Math.sqrt(n)), days: n };
}

const f = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16);
const R = (xs: Trade[]) => xs.reduce((a, t) => a + t.r, 0);
const signed = (n: number, d = 2) => `${n >= 0 ? "+" : ""}${n.toFixed(d)}`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const trades = loadTrades(args.trades);
  if (trades.length === 0) {
    console.log(`No closed trades in ${args.trades}.`);
    return;
  }

  const coins = [...new Set(trades.map((t) => t.coin))].sort();
  const t0 = Math.min(...trades.map((t) => t.entryTime));
  const t1 = Math.max(...trades.map((t) => t.entryTime));
  const spanDays = (t1 - t0) / DAY_MS;

  console.log(`Ledger: ${trades.length} closed trades · ${coins.length} coins · ` +
    `${f(t0)} → ${f(t1)} (~${spanDays.toFixed(1)} days)`);
  console.log(`  LONG ${trades.filter((t) => t.side === "LONG").length} · ` +
    `SHORT ${trades.filter((t) => t.side === "SHORT").length} · net ${signed(R(trades))}R\n`);
  if (spanDays < 14) {
    console.log("⚠  Span < 14 days — directional, NOT a 30-day verdict.\n");
  }

  // One config, resolved by the SHIPPED resolver (same one the tick uses).
  const configRow: any = await fetchPaperConfig();
  const cfg = advisorConfigFrom(configRow);
  const mode = String(configRow?.advisorMode ?? "both");
  console.log(`Detector config: resolved by advisorConfigFrom (mode=${mode}, ` +
    `longTh=${cfg.advisorLongThreshold}, shortTh=${cfg.advisorShortThreshold}, ` +
    `age=${cfg.advisorDivergenceAgeBars}, strong=${cfg.advisorStrongWeight})\n`);

  const verdictsByCoin: Record<string, BarVerdict[]> = {};
  let longVetoBars = 0;
  let shortVetoBars = 0;
  let totalBars = 0;
  for (const coin of coins) {
    try {
      const klines = await fetchKlines(coin, "4h", FETCH_BARS);
      const v = buildVerdicts(klines, cfg);
      verdictsByCoin[coin] = v;
      longVetoBars += v.filter((x) => x.longVeto).length;
      shortVetoBars += v.filter((x) => x.shortVeto).length;
      totalBars += v.length;
    } catch (e) {
      console.error(`  (${coin}: 4H fetch failed — ${(e as Error).message})`);
    }
  }
  const pct = (n: number) => (totalBars ? ((100 * n) / totalBars).toFixed(1) : "0.0");
  console.log(`Replayed ${totalBars} closed 4H verdicts across ${Object.keys(verdictsByCoin).length} coins`);
  console.log(`  veto-carrying bars — LONG ${longVetoBars} (${pct(longVetoBars)}%) · ` +
    `SHORT ${shortVetoBars} (${pct(shortVetoBars)}%)\n`);

  // Score every latch length against the same entry set.
  const actualR = R(trades);
  console.log("latch  scored  blocked  blockedR   keptR    delta   |  paired-day t  days");
  const results: { latch: number; blocked: Trade[]; kept: Trade[]; delta: number; t: number; days: number }[] = [];
  for (const latch of args.latches) {
    const scored: { t: Trade; blocked: boolean }[] = [];
    for (const tr of trades) {
      const v = verdictsByCoin[tr.coin];
      if (!v) continue;
      const idx = verdictIndexAt(v, tr.entryTime);
      if (idx < 0) continue;
      scored.push({ t: tr, blocked: isLatchedVeto(v, idx, tr.side, latch) });
    }
    const blocked = scored.filter((s) => s.blocked).map((s) => s.t);
    const kept = scored.filter((s) => !s.blocked).map((s) => s.t);
    const { t, days } = pairedDayT(scored);
    const delta = R(kept) - R(scored.map((s) => s.t));
    results.push({ latch, blocked, kept, delta, t, days });
    console.log(
      String(latch).padEnd(7) +
        String(scored.length).padEnd(8) +
        String(blocked.length).padEnd(9) +
        signed(R(blocked)).padStart(8) + "  " +
        signed(R(kept)).padStart(8) + "  " +
        signed(delta).padStart(7) + "   |  " +
        signed(t).padStart(12) + "  " + String(days).padStart(4),
    );
  }
  console.log(`\nActual (all ${trades.length} closed trades, no latch): ${signed(actualR)}R`);
  console.log("Anchor: latch 0 must block ~0 — the ledger holds only entries the shipped gate passed.\n");

  // Autopsy: what each latch removes, split winners vs losers.
  for (const r of results) {
    if (r.latch === 0) continue;
    const losers = r.blocked.filter((x) => x.r <= 0);
    const winners = r.blocked.filter((x) => x.r > 0);
    const longBlocked = r.blocked.filter((x) => x.side === "LONG");
    const shortBlocked = r.blocked.filter((x) => x.side === "SHORT");
    console.log(`── latch ${r.latch} · blocked ${r.blocked.length} ` +
      `(${losers.length} losers ${signed(R(losers))}R vs ${winners.length} winners ${signed(R(winners))}R)`);
    console.log(`   by side: LONG ${longBlocked.length} ${signed(R(longBlocked))}R · ` +
      `SHORT ${shortBlocked.length} ${signed(R(shortBlocked))}R`);
    if (r.blocked.length) {
      console.log("   " + r.blocked
        .slice()
        .sort((a, b) => a.r - b.r)
        .map((x) => `${f(x.entryTime).slice(5)} ${x.coin}${x.side === "SHORT" ? "S" : "L"} ${signed(x.r, 1)}`)
        .join("  "));
    }
  }
}

/** The advisor tick reads PAPER's config row; read it through the CLI. */
async function fetchPaperConfig(): Promise<any> {
  const { execSync } = await import("node:child_process");
  const out = execSync(`bun convex run strategyEngine:getConfig '{"book":"paper"}'`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
