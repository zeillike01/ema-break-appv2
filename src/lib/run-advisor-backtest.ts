/**
 * HTF ADVISOR BACKTEST — replay the REAL layer2 paper book against the advisor.
 *
 * Methodology (no lookahead):
 *   - Loads the closed layer2 book (paperTrades via mining:getAllTrades,
 *     exported to /tmp/trades-export.json by `bun convex run mining:getAllTrades`).
 *   - For each distinct coin, fetches 4H klines from MEXC (300 bars ≈ 50 days —
 *     covers the Sep 2-8 book window plus the 96-bar volume-profile warmup).
 *   - For EVERY trade, reconstructs the advisor state exactly as the advisor
 *     cron would have seen it at the trade's signal bar: 4H bars with
 *     closeTime <= signalTime only (closed candles, no future data), run
 *     through the SAME pure logic (src/lib/htf-advisor.ts, paper defaults:
 *     threshold 2, divergence age 6 bars, VWAP stretch 3%, RSI 70).
 *   - Classifies each trade as VETOED (advisor would have blocked its side)
 *     or ALLOWED, then compares realized outcomes (stored realizedR / pnlUsd).
 *
 * Answers: would the advisor have caught the Sep 7-8 drawdown? How much of
 * the gross losses come from vetoed trades, and how much winning profit
 * would it have forgone? Threshold sweep 1/2/3 + which signals fired most
 * on the vetoed losers (the "mistake taxonomy" for the advisor).
 *
 * Usage: bun run src/lib/run-advisor-backtest.ts /tmp/trades-export.json
 *
 * ── RESULTS (2026-09-08, 245 closed layer2 trades, Sep 2-8) ──────────────
 * Baseline (no advisor):           245t | WR 43.3% | sumR +71.11 | PnL +$98.93
 * Threshold 2 (shipped):
 *   VETOED (would block):           37t | WR 35.1% | sumR +2.19  | PnL -$55.99
 *   ALLOWED (kept):                208t | WR 44.7% | sumR +68.92 | PnL +$154.92
 *   → net advisor effect +$55.99 (blocked a NET-LOSING subset).
 *   → SEP 7-8 DRAWDOWN WINDOW: 54t PnL -$198.19 → allowed-only -$108.92
 *     (Δ +$89.27 — the advisor cuts the worst window's loss ~45%).
 * Best signals (by vetoed-trade quality):
 *   thin-volume zone near 4H highs  10t | WR 20% | -3.49R  ← exhaustion tell
 *   RSI/CMF/OBV BULLISH divergence (blocking SHORTS): 9t | 0 wins | -10.2R
 *   → the short-side veto was a PURE winner; thin-zone is the long-side tell.
 * Weakest signals: OBV/RSI bearish divergence blocked decent LONGs
 *   (WR 52-55% on the vetoed set — continuation points, not tops).
 * Threshold sweep: 2 > 1 (=2, status gate) > 3 (3+ vote signals blocked
 *   +$32 of real winners — highest-confluence tops are continuations here).
 * Action taken: keep threshold 2; consider weighting thin-zone + bullish
 *   divergence as strong votes and bearish-divergence longs as weak.
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import {
  advisorVetoFor,
  evaluateAdvisor,
  type AdvisorPairState,
  type StoredAdvisorMetrics,
} from "./htf-advisor";

const ADVISOR_BARS = 300; // ~50 days of 4H: Sep 2-8 window + profile warmup

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";

interface Trade {
  coin: string;
  type: string;
  signalTime?: number;
  entryTime?: number;
  status?: string;
  book?: string;
  realizedR?: number;
  pnlUsd?: number;
  reason?: string;
  regime?: string;
  session?: string;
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

function stats(trades: Trade[], label: string): void {
  if (!trades.length) {
    console.log(`  ${label.padEnd(9)} no trades`);
    return;
  }
  const wins = trades.filter((t) => (t.realizedR ?? 0) > 0);
  const losses = trades.filter((t) => (t.realizedR ?? 0) <= 0);
  const sumR = trades.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const grossWin = wins.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + (t.realizedR ?? 0), 0));
  const pnl = trades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const wr = (wins.length / trades.length) * 100;
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;
  console.log(
    `  ${label.padEnd(9)} ${String(trades.length).padStart(4)}t  WR ${wr.toFixed(1).padStart(5)}%  sumR ${sumR >= 0 ? "+" : ""}${sumR.toFixed(2).padStart(7)}  avgR ${(sumR / trades.length).toFixed(3).padStart(7)}  PF ${pf === Infinity ? "∞" : pf.toFixed(2)}  PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`,
  );
}

async function main(): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const trades = raw.filter(
    (t) =>
      t.book === "layer2" &&
      t.status === "closed" &&
      t.type &&
      typeof t.signalTime === "number" &&
      typeof t.realizedR === "number",
  );
  if (trades.length < 10) {
    console.error(`Only ${trades.length} usable trades — export the book first (bun convex run mining:getAllTrades > /tmp/trades-export.json)`);
    process.exit(1);
  }

  const coins = [...new Set(trades.map((t) => t.coin))];
  console.log(`═══════════════════════════════════════════════════════════════`);
  console.log(`  HTF ADVISOR BACKTEST — real layer2 book replay`);
  console.log(`  ${trades.length} closed trades · ${coins.length} coins · signal window ${new Date(Math.min(...trades.map((t) => t.signalTime!))).toISOString().slice(0, 10)} → ${new Date(Math.max(...trades.map((t) => t.signalTime!))).toISOString().slice(0, 10)}`);
  console.log(`═══════════════════════════════════════════════════════════════`);

  // 1. Fetch 4H klines per coin (one request each; ~50 days covers the book
  // window + the 96-bar volume-profile warmup).
  const k4hRaw = new Map<string, Awaited<ReturnType<typeof fetchKlines>>>();
  for (const coin of coins) {
    try {
      const k = await fetchKlines(coin, "4h", ADVISOR_BARS);
      if (k && k.length > 150) {
        k4hRaw.set(coin, k);
      } else {
        console.log(`  ${coin}: insufficient 4H data (${k?.length ?? 0} bars)`);
      }
    } catch (e: any) {
      console.log(`  ${coin}: fetch error (${e?.message ?? "?"})`);
    }
  }

  // 2. Per-trade advisor state at signal time.
  const THRESHOLDS = [1, 2, 3];
  const byThreshold: Record<number, { vetoed: Trade[]; allowed: Trade[] }> = {
    1: { vetoed: [], allowed: [] },
    2: { vetoed: [], allowed: [] },
    3: { vetoed: [], allowed: [] },
  };
  // Reason → trades it fired on (for the mistake-taxonomy pass, threshold 2).
  const reasonTrades: Record<string, Trade[]> = {};
  const reasonWins: Record<string, number> = {};

  for (const t of trades) {
    const k = k4hRaw.get(t.coin);
    if (!k) continue;
    const slice = k.filter((b) => b.closeTime <= t.signalTime!);
    if (slice.length < 150) continue;
    const state = evaluateAdvisor(slice.slice(-200), {
      advisorVetoThreshold: 2,
      advisorDivergenceAgeBars: 6,
      advisorVwapExtremePct: 3,
      advisorRsiExtreme: 70,
    });
    if (!state) continue;
    const m = flat(state);
    for (const th of THRESHOLDS) {
      const veto = advisorVetoFor(m, t.type as "LONG" | "SHORT", th);
      if (veto.status === "veto") byThreshold[th].vetoed.push(t);
      else byThreshold[th].allowed.push(t);
    }
    // Reason taxonomy at threshold 2.
    const sideReasons =
      t.type === "LONG"
        ? (state.long.status === "veto" ? state.long.reasons : [])
        : (state.short.status === "veto" ? state.short.reasons : []);
    for (const r of sideReasons) {
      (reasonTrades[r] ??= []).push(t);
      if ((t.realizedR ?? 0) > 0) reasonWins[r] = (reasonWins[r] ?? 0) + 1;
    }
  }

  // 3. Baseline + threshold 2 headline.
  const base = trades.filter((t) => k4hRaw.has(t.coin) && t.signalTime != null);
  console.log(`\n── BASELINE (book as run — no advisor) ──`);
  stats(base, "BASELINE");

  console.log(`\n── THRESHOLD 2 (shipped default) ──`);
  const v2 = byThreshold[2];
  stats(v2.vetoed, "VETOED");
  stats(v2.allowed, "ALLOWED");
  if (v2.vetoed.length) {
    const vetLoss = Math.abs(
      v2.vetoed.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
    );
    const allLoss = Math.abs(
      base.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
    );
    const vetWinPnl = v2.vetoed.filter((t) => (t.realizedR ?? 0) > 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
    const vetoedR = v2.vetoed.reduce((s, t) => s + (t.realizedR ?? 0), 0);
    console.log(`  ── drawdown analysis ──`);
    console.log(`  Gross losses in book: $${allLoss.toFixed(2)}`);
    console.log(`  Of that, vetoed trades account for: $${vetLoss.toFixed(2)} (${allLoss > 0 ? ((vetLoss / allLoss) * 100).toFixed(0) : 0}%)`);
    console.log(`  Forgone wins inside vetoed: $${vetWinPnl.toFixed(2)} (${v2.vetoed.filter((t) => (t.realizedR ?? 0) > 0).length} winners)`);
    console.log(`  Net advisor effect (saved losses − forgone wins): ${(vetLoss - vetWinPnl) >= 0 ? "+" : ""}$${(vetLoss - vetWinPnl).toFixed(2)}`);
    console.log(`  Vetoed sumR: ${vetoedR >= 0 ? "+" : ""}${vetoedR.toFixed(2)} (blocked R)`);
  }

  // 4. Reason taxonomy on vetoed trades (threshold 2).
  if (v2.vetoed.length) {
    console.log(`\n── WHAT FIRED (threshold 2, of ${v2.vetoed.length} vetoed) ──`);
    for (const [reason, ts] of Object.entries(reasonTrades).sort(
      (a, b) => b[1].length - a[1].length,
    )) {
      const w = reasonWins[reason] ?? 0;
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      const key = reason.split(" (")[0];
      console.log(`  ${key.padEnd(12)} ${String(ts.length).padStart(3)} trades · ${w} wins · WR ${((w / ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
  }

  // 5. Regime / session / side breakdown of vetoed (threshold 2).
  if (v2.vetoed.length) {
    console.log(`\n── VETOED BREAKDOWN (threshold 2) ──`);
    const bySide: Record<string, Trade[]> = {};
    for (const t of v2.vetoed) (bySide[t.type] ??= []).push(t);
    for (const [side, ts] of Object.entries(bySide)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      const w = ts.filter((t) => (t.realizedR ?? 0) > 0).length;
      console.log(`  ${side.padEnd(6)} ${String(ts.length).padStart(3)}t · WR ${((w / ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
    const byRegime: Record<string, Trade[]> = {};
    for (const t of v2.vetoed) (byRegime[t.regime ?? "unknown"] ??= []).push(t);
    for (const [reg, ts] of Object.entries(byRegime).sort((a, b) => b[1].length - a[1].length)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      console.log(`  regime ${reg.padEnd(11)} ${String(ts.length).padStart(3)}t · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
    const bySession: Record<string, Trade[]> = {};
    for (const t of v2.vetoed) (bySession[t.session ?? "unknown"] ??= []).push(t);
    for (const [ses, ts] of Object.entries(bySession).sort((a, b) => b[1].length - a[1].length)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      console.log(`  session ${ses.padEnd(9)} ${String(ts.length).padStart(3)}t · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
    const byCoin: Record<string, Trade[]> = {};
    for (const t of v2.vetoed) (byCoin[t.coin] ??= []).push(t);
    const coinRows = Object.entries(byCoin)
      .map(([c, ts]) => ({ c, n: ts.length, r: ts.reduce((s, t) => s + (t.realizedR ?? 0), 0) }))
      .sort((a, b) => a.r - b.r);
    console.log(`  coins: ${coinRows.map((x) => `${x.c}(${x.n}t,${x.r >= 0 ? "+" : ""}${x.r.toFixed(1)}R)`).join(" · ")}`);
  }

  // 6. Threshold sweep.
  console.log(`\n── THRESHOLD SWEEP ──`);
  for (const th of THRESHOLDS) {
    const { vetoed, allowed } = byThreshold[th];
    console.log(`  threshold ${th}:`);
    stats(vetoed, "  vetoed");
    stats(allowed, "  allowed");
  }

  // 7. The drawdown window (Sep 7-8) specifically.
  const ddStart = Date.parse("2026-09-07T00:00:00Z");
  const ddTrades = base.filter((t) => t.signalTime! >= ddStart);
  const ddVetoed = ddTrades.filter((t) =>
    byThreshold[2].vetoed.some((v) => v === t),
  );
  const ddAllowed = ddTrades.filter((t) => !byThreshold[2].vetoed.includes(t));
  console.log(`\n── SEP 7-8 DRAWDOWN WINDOW (${ddTrades.length} trades) ──`);
  stats(ddVetoed, "  vetoed");
  stats(ddAllowed, "  allowed");
  const ddPnl = ddTrades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const ddPnlAllowed = ddAllowed.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  console.log(`  window PnL: $${ddPnl.toFixed(2)} → with advisor allowed-only: $${ddPnlAllowed.toFixed(2)} (Δ ${ddPnlAllowed - ddPnl >= 0 ? "+" : ""}$${(ddPnlAllowed - ddPnl).toFixed(2)})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});