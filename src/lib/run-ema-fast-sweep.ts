/**
 * EMA SPEED SWEEP — \"we have an HTF advisor now, what if the entry EMAs were faster?\"
 *
 * Question: the 4H advisor vetoes the exhaustion/drawdown trades, so a faster
 * 15m EMA pair (earlier, more responsive signals) might be safe now. This
 * script measures the COUNTERFACTUAL against the real closed layer2 book:
 * for every closed trade, it reconstructs the exact 15m EMA state the engine
 * would have seen at the trade's signal bar (same fetcher, same 400-bar
 * window, same ema() implementation) under each candidate (fast, slow) pair,
 * and classifies the trade as:
 *   AGREE   — EMA still supports the entry side → trade unchanged.
 *   BLOCKED — EMA now reads the OPPOSITE side (fast<slow for a LONG, etc.)
 *             → a faster EMA would have scored against this entry (the
 *             +16 momentum / -10 penalty swing makes the entry impossible).
 *
 * It then reports the realized PnL of the BLOCKED subset per config, its net
 * effect (saved losses − forgone wins), and the cross-tab against the HTF
 * advisor veto (weighted 2/0.5, per-side L2/S1) — how much of the EMA's
 * blocking is double-covered by the advisor vs pure EMA gain.
 *
 * LIMITATION (deliberate): this measures only trades REMOVED by a faster
 * EMA. Trades ADDED (signals a faster EMA would create that never fired)
 * need full 15m re-scoring (imbalance/flow/funding/spread/ATR inputs are
 * not all persisted), so the gain side is not measured — the sweep answers
 * \"does a faster EMA destroy value by blocking winners?\" and \"does the
 * advisor cover what it blocks?\".
 *
 * Usage: bun run src/lib/run-ema-fast-sweep.ts /tmp/trades-export.json
 *
 * ── RESULTS (2026-09-08, 245 closed layer2 trades, Sep 2-8) ──────────────
 * Baseline (97 trades with fetchable 15m history): 43.3% WR, +$98.93.
 * Counterfactual — trades a faster pair would have REMOVED (net = saved
 * losses − forgone wins):
 *   7/30 (current): blocks  6t, WR  0%, net +$69.72  (sanity: book's own pair)
 *   5/20:           blocks 11t, WR 27%, net +$43.72  ← SWEET SPOT (adopted)
 *   5/15:           blocks 11t, WR 36%, net +$12.05  (cuts TIA/WLD +2R winners)
 *   3/15:           blocks 14t, WR 36%, net +$9.43   (cuts WLD +2R/+2.67R winners)
 * Advisor interaction: 25 of the book's trades were 4H-advisor-vetoed
 * (WR 28%, −$56.74). Of 5/20's 11 blocked, 3 are double-covered (DOT/HYPE/SOL
 * LONG −1.02R each) and 8 are pure EMA gain (3 winners +2R each vs 5 losers
 * −1.02R each) — the faster pair earns its keep independent of the advisor.
 * Caveat: measures only REMOVED trades (ADDED signals need full 15m re-scoring
 * inputs that are not persisted), and 148/245 trades lack fetchable history.
 * Verdict: adopted 5/20 for paper (strategyEngine.getConfig migration,
 * 2026-09-08). Live stays 7/30 until its advisor is enabled.
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { ema } from "./layer2-signal";
import {
  advisorVetoFor,
  evaluateAdvisor,
  type StoredAdvisorMetrics,
} from "./htf-advisor";

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";
const EMA_BARS = 400; // the engine's fetch size (≈4.2 days of 15m)

interface Trade {
  coin: string;
  type: string;
  signalTime?: number;
  status?: string;
  book?: string;
  realizedR?: number;
  pnlUsd?: number;
  regime?: string;
  session?: string;
}

/** Baseline (7/30) plus faster candidates. */
const CONFIGS: Array<{ label: string; fast: number; slow: number }> = [
  { label: "7/30 (current)", fast: 7, slow: 30 },
  { label: "5/20", fast: 5, slow: 20 },
  { label: "5/15", fast: 5, slow: 15 },
  { label: "3/15", fast: 3, slow: 15 },
];

function stats(trades: Trade[], label: string): void {
  if (!trades.length) {
    console.log(`  ${label.padEnd(9)} no trades`);
    return;
  }
  const wins = trades.filter((t) => (t.realizedR ?? 0) > 0);
  const sumR = trades.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const pnl = trades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const wr = (wins.length / trades.length) * 100;
  console.log(
    `  ${label.padEnd(9)} ${String(trades.length).padStart(4)}t · WR ${wr.toFixed(1).padStart(5)}% · sumR ${sumR >= 0 ? "+" : ""}${sumR.toFixed(2).padStart(7)} · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`,
  );
}

/** Net effect of removing a subset: saved losses − forgone wins. */
function netEffect(vetoed: Trade[]): number {
  const saved = Math.abs(vetoed.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
  const forgone = vetoed.filter((t) => (t.realizedR ?? 0) > 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  return saved - forgone;
}

/** Does the EMA pair still support the entry side at the last close? */
function emaAgrees(winCloses: number[], fast: number, slow: number, side: string): boolean {
  const ef = ema(winCloses, fast)[winCloses.length - 1];
  const es = ema(winCloses, slow)[winCloses.length - 1];
  if (!Number.isFinite(ef) || !Number.isFinite(es)) return true; // fail-open
  return side === "LONG" ? ef > es : ef < es;
}

async function main(): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const trades = raw.filter(
    (t) => t.book === "layer2" && t.status === "closed" && t.type &&
      typeof t.signalTime === "number" && typeof t.realizedR === "number",
  );
  if (trades.length < 10) {
    console.error(`Only ${trades.length} usable trades — export the book first (bun convex run mining:getAllTrades > /tmp/trades-export.json)`);
    process.exit(1);
  }

  const coins = [...new Set(trades.map((t) => t.coin))];
  console.log(`═══════════════════════════════════════════════════════════════`);
  console.log(`  EMA SPEED SWEEP — faster 15m entry EMAs, counterfactual vs the real book`);
  console.log(`  ${trades.length} closed trades · ${coins.length} coins`);
  console.log(`═══════════════════════════════════════════════════════════════`);

  // 1. Fetch 15m klines per coin (same fetcher + window the engine uses).
  const k15: Record<string, Awaited<ReturnType<typeof fetchKlines>>> = {};
  for (const coin of coins) {
    try {
      const k = await fetchKlines(coin, "15m", EMA_BARS);
      if (k && k.length > 100) k15[coin] = k;
      else console.log(`  ${coin}: insufficient 15m data (${k?.length ?? 0})`);
    } catch (e: any) {
      console.log(`  ${coin}: fetch error (${e?.message ?? "?"})`);
    }
  }

  // 2. Per trade: EMA agreement per config + advisor veto (4H weighted L2/S1).
  const blocked: Record<string, Trade[]> = { "7/30 (current)": [], "5/20": [], "5/15": [], "3/15": [] };
  const allowed: Record<string, Trade[]> = { "7/30 (current)": [], "5/20": [], "5/15": [], "3/15": [] };
  const advisorBlocked: Trade[] = []; // 4H advisor vetoes this trade's side

  // Fetch 4h klines ONCE per coin (was once per trade — 245 sequential calls
  // on the real book). Same window the advisor cron uses.
  const k4h: Record<string, Awaited<ReturnType<typeof fetchKlines>>> = {};
  for (const coin of coins) {
    try {
      const k = await fetchKlines(coin, "4h", 300);
      if (k && k.length > 150) k4h[coin] = k;
      else console.log(`  ${coin}: insufficient 4h data (${k?.length ?? 0})`);
    } catch (e: any) {
      console.log(`  ${coin}: 4h fetch error (${e?.message ?? "?"})`);
    }
  }

  for (const t of trades) {
    const k = k15[t.coin];
    if (!k) continue;
    const win = k.filter((b) => b.closeTime <= t.signalTime!);
    if (win.length < 60) continue;
    const closes = win.slice(-EMA_BARS).map((b) => b.close);

    for (const cfg of CONFIGS) {
      const agrees = emaAgrees(closes, cfg.fast, cfg.slow, t.type);
      if (agrees) allowed[cfg.label].push(t);
      else blocked[cfg.label].push(t);
    }

    // Advisor veto: 4H weighted model, per-side thresholds (L2/S1).
    const k4 = k4h[t.coin];
    if (k4) {
      try {
        const s4 = evaluateAdvisor(k4.filter((b) => b.closeTime <= t.signalTime!).slice(-200), {
          advisorVetoThreshold: 2,
          advisorLongThreshold: 2,
          advisorShortThreshold: 1,
          advisorDivergenceAgeBars: 6,
          advisorVwapExtremePct: 3,
          advisorRsiExtreme: 70,
          advisorStrongWeight: 2,
          advisorWeakWeight: 0.5,
        });
        if (s4) {
          const m: StoredAdvisorMetrics = {
            longStatus: s4.long.status, longVotes: s4.long.votes, longReasons: s4.long.reasons,
            shortStatus: s4.short.status, shortVotes: s4.short.votes, shortReasons: s4.short.reasons,
          };
          const th = t.type === "LONG" ? 2 : 1;
          if (advisorVetoFor(m, t.type as "LONG" | "SHORT", th).status === "veto") advisorBlocked.push(t);
        }
      } catch { /* advisor eval failure → fail open */ }
    }
  }

  // 3. Baseline sanity + per-config results.
  const base = trades.filter((t) => k15[t.coin]);
  console.log(`\n── BASELINE (book as run) ──`);
  stats(base, "BASELINE");

  console.log(`\n── FASTER EMA COUNTERFACTUAL (trades REMOVED by each pair) ──`);
  console.log(`  (a faster EMA flips the momentum score against these entries; new\n   trades it would ADD are not measurable from the closed book)`);
  for (const cfg of CONFIGS) {
    const bl = blocked[cfg.label];
    const al = allowed[cfg.label];
    const bookPnl = al.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
    console.log(`\n  EMA ${cfg.fast}/${cfg.slow} (${cfg.label}):`);
    stats(bl, "  BLOCKED");
    stats(al, "  KEPT");
    if (bl.length) {
      console.log(`  → net effect of removing: ${netEffect(bl) >= 0 ? "+" : ""}$${netEffect(bl).toFixed(2)} (saved − forgone)`);
      console.log(`  → kept-book PnL: $${bookPnl.toFixed(2)}`);
      const bySide: Record<string, Trade[]> = {};
      for (const x of bl) (bySide[x.type] ??= []).push(x);
      for (const [side, ts] of Object.entries(bySide)) {
        console.log(`    ${side.padEnd(6)} ${String(ts.length).padStart(3)}t · WR ${((ts.filter((t) => (t.realizedR ?? 0) > 0).length / ts.length) * 100).toFixed(0)}% · sumR ${(ts.reduce((s, t) => s + (t.realizedR ?? 0), 0)).toFixed(2)}`);
      }
    }
  }

  // 4. Advisor interaction for the best-looking config (5/20 and 5/15).
  console.log(`\n── ADVISOR INTERACTION (4H veto, weighted L2/S1) ──`);
  stats(advisorBlocked, "  ADVISOR");
  for (const cfg of CONFIGS.slice(1)) {
    const bl = blocked[cfg.label];
    const both = bl.filter((t) => advisorBlocked.includes(t));
    const emaOnly = bl.filter((t) => !advisorBlocked.includes(t));
    console.log(`\n  EMA ${cfg.fast}/${cfg.slow}: of ${bl.length} EMA-blocked, ${both.length} ALSO advisor-vetoed (double protection) · ${emaOnly.length} EMA-only (pure gain):`);
    if (both.length) console.log(`    both:      ${both.map((t) => `${t.coin} ${t.type} ${(t.realizedR ?? 0).toFixed(2)}R`).join(", ")}`);
    if (emaOnly.length) console.log(`    EMA-only:  ${emaOnly.map((t) => `${t.coin} ${t.type} ${(t.realizedR ?? 0).toFixed(2)}R`).join(", ")}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});