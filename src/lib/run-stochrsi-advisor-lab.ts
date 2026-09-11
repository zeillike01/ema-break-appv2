/**
 * STOCHRSI ADVISOR LAB — swap the advisor's RSI(14) momentum oscillator for
 * Stochastic RSI and find the sweet spot for THIS book (2026-09-11).
 *
 * Method (no lookahead — mirrors run-advisor-backtest.ts):
 *   1. Export the paper book: `bun convex run mining:getAllTrades > /tmp/trades-export.json`
 *   2. Fetch 4H MEXC klines per coin (300 bars ≈ 50 days).
 *   3. For every closed trade, reconstruct the advisor state as of its
 *      signalTime using ONLY 4H bars with closeTime <= signalTime.
 *   4. Two measurements per candidate config:
 *      a) ISOLATED flag quality — the trades where the StochRSI divergence
 *         flag fires (bear→LONG veto family, bull→SHORT veto family):
 *         WR / sumR / net effect of vetoing exactly that bucket. This tells
 *         us whether the new oscillator's divergence is predictive at all.
 *      b) FULL-STACK INTEGRATION — the shipped model (strong 2 / weak 0.5,
 *         LONG threshold 2, SHORT threshold 1, MACD 6/14/10 @ w1) run with
 *         the candidate oscillator. Reported as: added vetoes vs the RSI
 *         baseline, removed vetoes, and the net $ effect of the difference.
 *   5. Compare the LEGACY RSI(14) baseline against the StochRSI grid
 *      (%D vs %K, classic 14/14/3/3, faster/slower RSI and stoch lengths,
 *      heavier smoothing) and pick the sweet spot.
 *
 * Usage: bun run src/lib/run-stochrsi-advisor-lab.ts [/tmp/trades-export.json]
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import {
  advisorVetoFor,
  evaluateAdvisor,
  type AdvisorPairState,
  type StoredAdvisorMetrics,
} from "./htf-advisor";

const ADVISOR_BARS = 300;
const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";

interface Trade {
  coin: string;
  type: string;
  signalTime?: number;
  status?: string;
  book?: string;
  realizedR?: number;
  pnlUsd?: number;
  regime?: string;
}

interface Variant {
  label: string;
  /** off = legacy RSI(14); else the stoch params */
  stoch: null | { rsi: number; stoch: number; k: number; d: number; useD: boolean };
}

const GRID: Variant[] = [
  { label: "LEGACY RSI(14)", stoch: null },
  { label: "S 14/14/3/3 %D", stoch: { rsi: 14, stoch: 14, k: 3, d: 3, useD: true } },
  { label: "S 14/14/3/3 %K", stoch: { rsi: 14, stoch: 14, k: 3, d: 3, useD: false } },
  { label: "S 14/9/3/3 %D", stoch: { rsi: 14, stoch: 9, k: 3, d: 3, useD: true } },
  { label: "S 7/14/3/3 %D", stoch: { rsi: 7, stoch: 14, k: 3, d: 3, useD: true } },
  { label: "S 14/21/3/3 %D", stoch: { rsi: 14, stoch: 21, k: 3, d: 3, useD: true } },
  { label: "S 21/14/3/3 %D", stoch: { rsi: 21, stoch: 14, k: 3, d: 3, useD: true } },
  { label: "S 14/14/5/3 %D", stoch: { rsi: 14, stoch: 14, k: 5, d: 3, useD: true } },
  { label: "S 14/14/3/5 %D", stoch: { rsi: 14, stoch: 14, k: 3, d: 5, useD: true } },
  { label: "S 14/14/1/3 %K", stoch: { rsi: 14, stoch: 14, k: 1, d: 3, useD: false } },
];

/** The shipped vote stack (2026-09-10): strong 2 / weak 0.5, L2/S1, MACD on. */
function cfgFor(v: Variant) {
  return {
    advisorVetoThreshold: 2,
    advisorLongThreshold: 2,
    advisorShortThreshold: 1,
    advisorDivergenceAgeBars: 6,
    advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70,
    advisorStrongWeight: 2,
    advisorWeakWeight: 0.5,
    advisorMacdEnabled: true,
    advisorMacdWeight: 1,
    advisorMacdFast: 6,
    advisorMacdSlow: 14,
    advisorMacdSignal: 10,
    ...(v.stoch
      ? {
          advisorStochRsiEnabled: true,
          advisorStochRsiRsiPeriod: v.stoch.rsi,
          advisorStochRsiStochPeriod: v.stoch.stoch,
          advisorStochRsiKSmooth: v.stoch.k,
          advisorStochRsiDSmooth: v.stoch.d,
          advisorStochRsiUseD: v.stoch.useD,
        }
      : { advisorStochRsiEnabled: false }),
  };
}

function flat(s: AdvisorPairState): StoredAdvisorMetrics {
  return {
    longStatus: s.long.status,
    longVotes: s.long.votes,
    longReasons: s.long.reasons,
    shortStatus: s.short.status,
    shortVotes: s.short.votes,
    shortReasons: s.short.reasons,
  };
}

/** $ saved on losers − $ forgone on winners when vetoing this bucket. */
function netEffect(ts: Trade[]): number {
  const saved = Math.abs(ts.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
  const forgone = ts.filter((t) => (t.realizedR ?? 0) > 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  return saved - forgone;
}

function bucket(ts: Trade[], label: string): void {
  if (!ts.length) {
    console.log(`    ${label.padEnd(26)} —`);
    return;
  }
  const wins = ts.filter((t) => (t.realizedR ?? 0) > 0).length;
  const sumR = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const pnl = ts.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  console.log(
    `    ${label.padEnd(26)} ${String(ts.length).padStart(3)}t · WR ${((wins / ts.length) * 100).toFixed(1).padStart(5)}% · sumR ${sumR >= 0 ? "+" : ""}${sumR.toFixed(2).padStart(7)} · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2).padStart(8)} · veto net ${netEffect(ts) >= 0 ? "+" : ""}$${netEffect(ts).toFixed(2)}`,
  );
}

async function main(): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const trades = raw.filter(
    (t) =>
      t.book === "layer2" &&
      t.status === "closed" &&
      (t.type === "LONG" || t.type === "SHORT") &&
      typeof t.signalTime === "number" &&
      typeof t.realizedR === "number",
  );
  if (trades.length < 10) {
    console.error(`Only ${trades.length} usable trades — export the book first.`);
    process.exit(1);
  }
  const coins = [...new Set(trades.map((t) => t.coin))];
  const tMin = Math.min(...trades.map((t) => t.signalTime!));
  const tMax = Math.max(...trades.map((t) => t.signalTime!));
  // IS/OOS split by signal time (60/40) — the book's own history.
  const split = tMin + 0.6 * (tMax - tMin);

  console.log(`═══════════════════════════════════════════════════════════════`);
  console.log(`  STOCHRSI ADVISOR LAB — RSI(14) vs Stochastic RSI, book replay`);
  console.log(`  ${trades.length} closed trades · ${coins.length} coins · ${new Date(tMin).toISOString().slice(0, 10)} → ${new Date(tMax).toISOString().slice(0, 10)}`);
  console.log(`  IS/OOS split ${new Date(split).toISOString().slice(0, 10)}`);
  console.log(`═══════════════════════════════════════════════════════════════`);

  const k4h = new Map<string, Awaited<ReturnType<typeof fetchKlines>>>();
  for (const coin of coins) {
    try {
      const k = await fetchKlines(coin, "4h", ADVISOR_BARS);
      if (k && k.length > 150) k4h.set(coin, k);
      else console.log(`  ${coin}: insufficient 4H data (${k?.length ?? 0})`);
    } catch (e: unknown) {
      console.log(`  ${coin}: fetch error (${(e as Error)?.message ?? "?"})`);
    }
  }

  const baseline = new Set<string>();
  const flatPnl = trades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const flatSumR = trades.reduce((s, t) => s + (t.realizedR ?? 0), 0);

  interface Row {
    label: string;
    vetoed: Trade[];
    longVetoes: Trade[];
    shortVetoes: Trade[];
    longIso: Trade[];
    shortIso: Trade[];
    added: Trade[];
    removed: Trade[];
    oosVetoed: Trade[];
    isVetoed: Trade[];
  }
  const rows: Row[] = [];

  for (const v of GRID) {
    const cfg = cfgFor(v);
    const vetoed: Trade[] = [];
    const longVetoes: Trade[] = [];
    const shortVetoes: Trade[] = [];
    const longIso: Trade[] = [];
    const shortIso: Trade[] = [];
    const oosVetoed: Trade[] = [];
    for (const t of trades) {
      const k = k4h.get(t.coin);
      if (!k) continue;
      const slice = k.filter((b) => b.closeTime <= t.signalTime!);
      if (slice.length < 150) continue;
      const state = evaluateAdvisor(slice.slice(-200), cfg);
      if (!state) continue;
      const side = t.type as "LONG" | "SHORT";
      const th = side === "LONG" ? 2 : 1;
      const verdict = advisorVetoFor(flat(state), side, th);
      if (verdict.status !== "veto") continue;
      vetoed.push(t);
      if (t.signalTime! >= split) oosVetoed.push(t);
      if (side === "LONG") longVetoes.push(t);
      else shortVetoes.push(t);
      // Isolated: the StochRSI (or RSI) divergence flag is the ONLY reason
      // its side fired at all — measures the flag's standalone quality.
      const oscReason = side === "LONG" ? "bearish divergence" : "bullish divergence";
      const reasons = side === "LONG" ? state.long.reasons : state.short.reasons;
      const oscFired = reasons.some((r) => r.includes(oscReason));
      const otherFired = reasons.some((r) => !r.includes(oscReason));
      if (oscFired && !otherFired) {
        if (side === "LONG") longIso.push(t);
        else shortIso.push(t);
      }
    }
    const keySet = new Set(vetoed.map((t) => `${t.coin}|${t.type}|${t.signalTime}`));
    if (v.stoch === null) for (const k2 of keySet) baseline.add(k2);
    rows.push({
      label: v.label,
      vetoed,
      longVetoes,
      shortVetoes,
      longIso,
      shortIso,
      added: v.stoch === null ? [] : [],
      removed: [],
      oosVetoed,
      isVetoed: vetoed.filter((t) => t.signalTime! < split),
    });
  }

  // Second pass: added/removed vs the legacy-RSI baseline.
  for (const r of rows) {
    if (r.label === "LEGACY RSI(14)") continue;
    const keys = new Set(r.vetoed.map((t) => `${t.coin}|${t.type}|${t.signalTime}`));
    r.added = r.vetoed.filter((t) => !baseline.has(`${t.coin}|${t.type}|${t.signalTime}`));
    const baseRow = rows[0];
    r.removed = baseRow.vetoed.filter((t) => !keys.has(`${t.coin}|${t.type}|${t.signalTime}`));
  }

  console.log(`\n  Book baseline (no advisor): ${trades.length}t · sumR ${flatSumR >= 0 ? "+" : ""}${flatSumR.toFixed(2)} · PnL ${flatPnl >= 0 ? "+" : ""}$${flatPnl.toFixed(2)}`);
  console.log(`  (veto net = $ saved on blocked losers − $ forgone on blocked winners; POSITIVE = good veto)`);

  console.log(`\n── A. FULL-STACK VETO QUALITY (shipped weights, L thr 2 / S thr 1, MACD on) ──`);
  const f = (n: number) => `${n >= 0 ? "+" : ""}$${n.toFixed(2)}`;
  for (const r of rows) {
    const addedNet = netEffect(r.added);
    const removedNet = netEffect(r.removed);
    console.log(
      `  ${r.label.padEnd(18)} vetoed ${String(r.vetoed.length).padStart(3)}t · net ${f(netEffect(r.vetoed)).padStart(8)} · L ${String(r.longVetoes.length).padStart(2)}/S ${String(r.shortVetoes.length).padStart(2)} · IS ${String(r.isVetoed.length).padStart(2)}t ${f(netEffect(r.isVetoed)).padStart(8)} · OOS ${String(r.oosVetoed.length).padStart(2)}t ${f(netEffect(r.oosVetoed)).padStart(8)} · vs RSI +${r.added.length} (${f(addedNet)}) / −${r.removed.length} (${f(removedNet)})`,
    );
  }

  console.log(`\n── B. OSCILLATOR DIVERGENCE FLAGS IN ISOLATION (standalone predictiveness) ──`);
  for (const r of rows) {
    console.log(`  ${r.label}:`);
    bucket(r.longIso, "LONG veto (bearish div)");
    bucket(r.shortIso, "SHORT veto (bullish div)");
  }

  console.log(`\n── C. VERDICT ──`);
  const best = [...rows].sort((a, b) => netEffect(b.vetoed) - netEffect(a.vetoed))[0];
  const baselineNet = netEffect(rows[0].vetoed);
  console.log(`  legacy RSI(14) net: ${baselineNet >= 0 ? "+" : ""}$${baselineNet.toFixed(2)}`);
  console.log(`  best: ${best.label} net ${netEffect(best.vetoed) >= 0 ? "+" : ""}$${netEffect(best.vetoed).toFixed(2)} (Δ ${netEffect(best.vetoed) - baselineNet >= 0 ? "+" : ""}$${(netEffect(best.vetoed) - baselineNet).toFixed(2)})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
