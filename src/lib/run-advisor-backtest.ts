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
 *   - Runs BOTH vote models side by side:
 *       UNIFORM  (strong=1, weak=1)  — the original shipped advisor.
 *       WEIGHTED (strong=2, weak=0.5) — thin zones + bullish divergence
 *         (the pure-winner SHORT veto) cast 2 votes; RSI/OBV bearish
 *         divergence (which blocked WLD +6.3R / XRP +5.3R winners) cast 0.5.
 *   - Classifies each trade as VETOED (advisor would have blocked its side)
 *     or ALLOWED, then compares realized outcomes (stored realizedR / pnlUsd).
 *
 * Answers: does the weighted model beat the uniform +$55.99? How much of
 * the gross losses come from vetoed trades, and how much winning profit
 * would it have forgone? Threshold sweep 1/2/3 + which signals fired most
 * on the vetoed losers (the "mistake taxonomy" for the advisor).
 *
 * Usage: bun run src/lib/run-advisor-backtest.ts /tmp/trades-export.json
 *
 * ── RESULTS (2026-09-08, 245 closed layer2 trades, Sep 2-8) ──────────────
 * Baseline (no advisor):           245t | WR 43.3% | sumR +71.11 | PnL +$98.93
 * UNIFORM (1/1) threshold 2:
 *   VETOED:                         37t | WR 35.1% | sumR +2.19  | PnL -$55.99
 *   ALLOWED:                       208t | WR 44.7% | sumR +68.92 | PnL +$154.92
 *   → net advisor effect +$55.99.
 * WEIGHTED (2/0.5) threshold 2:    ← SHIPPED DEFAULT (this run) — WINS
 *   VETOED:                         34t | WR 26.5% | sumR -4.81  | PnL -$68.44
 *   ALLOWED:                       211t | WR 46.0% | sumR +75.93 | PnL +$167.37
 *   → net advisor effect +$68.44 (> uniform by $12.45).
 *   Short veto is a pure winner in both: 10 shorts vetoed, 0 wins, -10.2R.
 *   Threshold sweep: 2 is still right (3 vetoes only $17.80 of losers).
 *   Sep 7-8 drawdown window: uniform Δ +$89.27 · weighted Δ +$77.26.
 *
 * ── RESULTS (2026-09-10, 319 closed layer2 trades, Sep 2-10, MACD stack) ─
 * Baseline (no advisor):           319t | WR 40.1% | sumR +65.92 | PF 1.34 | PnL +$113.25
 * UNIFORM (1/1):  43 vetoes → net +$58.96
 * WEIGHTED/SPLIT: 40 vetoes (27.5% WR, PF 0.88) → net +$71.41 · allowed PF 1.42
 * STACK (split + MACD 6/14/10 w1) ← CURRENT DEFAULT — WINS:
 *   VETOED:   67t | WR 26.9% | sumR -7.96 | PF 0.84 | PnL -$137.25
 *   ALLOWED: 252t | WR 43.7% | sumR +73.88 | PF 1.51 | PnL +$250.50
 *   → net advisor effect +$137.25 — nearly DOUBLE the pre-MACD stack.
 *   MACD marginal: +27 vetoes / 0 removed, added set 25.9% WR → +$65.84 net
 *   (SHORT 16t +$28.28 · LONG 11t +$37.56). Reproduces the lab's +$62.49
 *   estimate on the smaller export (one extra trade since — consistent).
 *   Sep 7-8 drawdown: STACK allowed-only -$47.81 (Δ +$136.06) vs split's
 *   -$103.63 — cuts the bleed by ~74%, the best of every model tested.
 *   Caveat: in-sample replay on the book that tuned the weights; the real
 *   test is forward paper performance from the next 4H advisor tick.
 *
 * Why the weighted classification wins: bullish divergence + thin zones
 * near 4H LOWS weigh 2 (any flagged short loses); RSI/OBV bearish weigh 0.5
 * (they fired at continuation points); thin zones near 4H HIGHS stay 1
 * (only a tell with confluence — 20% WR at 2 votes, 38% alone).
 *
 * SIGNAL PAIR RANKING (which 2-signal confluence veto is the best):
 *   #1 LONG|CMF+THIN 10t WR 20% sumR -3.49 net +$46.77  ← THE exhaustion
 *      pair: CMF(20) bearish divergence + thin-volume zone near 4H highs.
 *   #2 LONG|AD+CMF   17t WR 29% net +$22.84
 *   #3 LONG|OBV+THIN  8t WR 25% net +$21.45
 *   #4 LONG|AD+THIN   8t WR 25% net +$21.16
 *   #5 SHORT|RSI+CMF  3t WR  0% net +$17.47 (every flagged short lost)
 *   ... every LONG divergence+divergence pair is NET NEGATIVE (RSI+OBV
 *   -$101.88 — continuation points, not tops). The shipped weighted model
 *   vetoes the #1 pair already (CMF 1 + THIN 1 = 2 votes ≥ threshold 2).
 *   Single signals: SHORT|CMF / SHORT|RSI alone are pure winners (0% WR on
 *   6t each); LONG|RSI / LONG|OBV alone are the worst rules (-$93 / -$67).
 *
 * SIGNAL TRIO RANKING (3-signal confluence) — MORE IS NOT BETTER:
 *   Best trio: LONG|OBV+CMF+THIN 8t WR 25% net +$21.45 — less than HALF the
 *   best pair (CMF+THIN +$46.77 on 10t). Each extra required signal shrinks
 *   coverage and the blocked set's quality:
 *     2 signals: CMF+THIN         10t net +$46.77   ← sweet spot
 *     3 signals: OBV+CMF+THIN      8t net +$21.45
 *     4 signals: OBV+AD+CMF+THIN   7t net +$9.15
 *   Trios containing VWAP are 100% WR (block winners — VWAP co-fires with
 *   everything at genuine breakouts). The SHORT side has NO 3-signal
 *   coverage: bullish signals fire in ones/twos and are 0% WR anyway — the
 *   short veto needs no confluence at all. Conclusion: keep threshold 2
 *   (any 2 votes), don't raise the bar to 3.
 *
 * PER-SIDE SPLIT (LONG=2 / SHORT=1) — result: IDENTICAL to weighted @2
 * (+$68.44, 0 added / 0 dropped vetoes). Reason: the strong weights already
 * give every bullish signal 2 votes, so shorts already veto on any single
 * flag at shared threshold 2 — no 1-vote short (lone VWAP-exhaust) existed
 * in this book. The split is still the right EXPLICIT knob: it decouples
 * the sides so SHORT stays at 1 even if weights are ever dialed back to
 * uniform (where a lone bullish flag = 1 vote would otherwise NOT veto).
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

/**
 * The vote models under test:
 *   uniform  — the ORIGINAL advisor (1 vote per signal, shared threshold 2).
 *   weighted — the shipped model (strong 2 / weak 0.5, shared threshold 2).
 *   split    — weighted votes + PER-SIDE thresholds (LONG 2 / SHORT 1): the
 *              replay finding that every flagged short lost (0% WR), so
 *              shorts veto on any single flag while longs keep confluence.
 *   stack    — split + the MACD(6,14,10) vote family at normal weight (the
 *              2026-09-10 update). Historical models run MACD-OFF so their
 *              documented baselines stay reproducible; only `stack` includes it.
 */
const MODELS: Record<string, { label: string; strong: number; weak: number; longTh: number; shortTh: number; macd?: boolean }> = {
  uniform: { label: "UNIFORM (1/1)", strong: 1, weak: 1, longTh: 2, shortTh: 2 },
  weighted: { label: "WEIGHTED (2/0.5)", strong: 2, weak: 0.5, longTh: 2, shortTh: 2 },
  split: { label: "SPLIT (L2/S1)", strong: 2, weak: 0.5, longTh: 2, shortTh: 1 },
  stack: { label: "STACK (split + MACD 6/14/10 w1) — CURRENT", strong: 2, weak: 0.5, longTh: 2, shortTh: 1, macd: true },
};

/**
 * The six advisor signals per side, with a STABLE key (reason strings vary,
 * flags don't). Used to rank every 2-signal confluence pair as a veto rule:
 * for each trade, which of its side's signals fired, then every pair among
 * them — a pair's vetoed subset is the trades where BOTH signals fired.
 */
const SIDE_SIGNALS: Record<
  "LONG" | "SHORT",
  Array<{ key: string; flag: (s: AdvisorPairState) => boolean }>
> = {
  LONG: [
    { key: "RSI", flag: (s) => s.rsiBear },
    { key: "OBV", flag: (s) => s.obvBear },
    { key: "AD", flag: (s) => s.adBear },
    { key: "CMF", flag: (s) => s.cmfBear },
    { key: "VWAP", flag: (s) => s.vwapExhaustLong },
    { key: "THIN", flag: (s) => s.thinZoneLong },
  ],
  SHORT: [
    { key: "RSI", flag: (s) => s.rsiBull },
    { key: "OBV", flag: (s) => s.obvBull },
    { key: "AD", flag: (s) => s.adBull },
    { key: "CMF", flag: (s) => s.cmfBull },
    { key: "VWAP", flag: (s) => s.vwapExhaustShort },
    { key: "THIN", flag: (s) => s.thinZoneShort },
  ],
};

function cfgFor(model: { strong: number; weak: number; longTh: number; shortTh: number; macd?: boolean }) {
  return {
    advisorVetoThreshold: 2,
    advisorLongThreshold: model.longTh,
    advisorShortThreshold: model.shortTh,
    advisorDivergenceAgeBars: 6,
    advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70,
    advisorStrongWeight: model.strong,
    advisorWeakWeight: model.weak,
    // Historical models run MACD-OFF so their documented baselines remain
    // reproducible; `stack` (the current shipped config) runs MACD at the
    // lab-validated normal weight 1 with the proposal params 6/14/10.
    advisorMacdEnabled: model.macd === true,
    advisorMacdWeight: 1,
  };
}

/** All k-sized subsets of arr (combination order-insensitive). */
function combos<T>(arr: T[], k: number): T[][] {
  const out: T[][] = [];
  const cur: T[] = [];
  const rec = (start: number): void => {
    if (cur.length === k) {
      out.push([...cur]);
      return;
    }
    for (let i = start; i < arr.length; i++) {
      cur.push(arr[i]);
      rec(i + 1);
      cur.pop();
    }
  };
  rec(0);
  return out;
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

/** Net effect of blocking a vetoed subset: saved losses − forgone wins. */
function netEffect(vetoed: Trade[]): number {
  const saved = Math.abs(vetoed.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
  const forgone = vetoed.filter((t) => (t.realizedR ?? 0) > 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  return saved - forgone;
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
  console.log(`  HTF ADVISOR BACKTEST — real layer2 book replay (uniform vs weighted)`);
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

  // 2. Per-trade advisor state at signal time, for both models.
  const THRESHOLDS = [1, 2, 3];
  const byModel: Record<string, Record<number, { vetoed: Trade[]; allowed: Trade[] }>> = {
    uniform: { 1: { vetoed: [], allowed: [] }, 2: { vetoed: [], allowed: [] }, 3: { vetoed: [], allowed: [] } },
    weighted: { 1: { vetoed: [], allowed: [] }, 2: { vetoed: [], allowed: [] }, 3: { vetoed: [], allowed: [] } },
    split: { 1: { vetoed: [], allowed: [] }, 2: { vetoed: [], allowed: [] }, 3: { vetoed: [], allowed: [] } },
    stack: { 1: { vetoed: [], allowed: [] }, 2: { vetoed: [], allowed: [] }, 3: { vetoed: [], allowed: [] } },
  };
  // Reason → trades it fired on (for the mistake-taxonomy pass, weighted @2).
  const reasonTrades: Record<string, Trade[]> = {};
  const reasonWins: Record<string, number> = {};
  // Signal-combination ranking: every 2-/3-/4+ signal confluence per side,
  // keyed `${side}|k=N|A+B+C`. Trades can fire several signals — each
  // combination whose signals ALL fired claims the trade (overlapping: a
  // 4-signal trade scores C(4,2) pairs + C(4,3) trios + 1 quad). Singles
  // are tracked for reference.
  const pairStats: Record<string, Trade[]> = {};
  const trioStats: Record<string, Trade[]> = {};
  const quadStats: Record<string, Trade[]> = {};
  const singleStats: Record<string, Trade[]> = {};

  for (const t of trades) {
    const k = k4hRaw.get(t.coin);
    if (!k) continue;
    const slice = k.filter((b) => b.closeTime <= t.signalTime!);
    if (slice.length < 150) continue;
    const win = slice.slice(-200);
    const states: Record<string, AdvisorPairState | undefined> = {
      uniform: evaluateAdvisor(win, cfgFor(MODELS.uniform)),
      weighted: evaluateAdvisor(win, cfgFor(MODELS.weighted)),
      split: evaluateAdvisor(win, cfgFor(MODELS.split)),
      stack: evaluateAdvisor(win, cfgFor(MODELS.stack)),
    };
    for (const key of Object.keys(MODELS)) {
      const state = states[key];
      if (!state) continue;
      const m = flat(state);
      if (key === "split" || key === "stack") {
        // Per-side thresholds: LONG=2 (confluence), SHORT=1 (any flag).
        const side = t.type as "LONG" | "SHORT";
        const model = MODELS[key];
        const th = side === "LONG" ? model.longTh : model.shortTh;
        const veto = advisorVetoFor(m, side, th);
        if (veto.status === "veto") byModel[key][2].vetoed.push(t);
        else byModel[key][2].allowed.push(t);
        continue;
      }
      for (const th of THRESHOLDS) {
        const veto = advisorVetoFor(m, t.type as "LONG" | "SHORT", th);
        if (veto.status === "veto") byModel[key][th].vetoed.push(t);
        else byModel[key][th].allowed.push(t);
      }
      // Reason taxonomy on the WEIGHTED model's verdict at threshold 2.
      if (key === "weighted") {
        const sideReasons =
          t.type === "LONG"
            ? (state.long.status === "veto" ? state.long.reasons : [])
            : (state.short.status === "veto" ? state.short.reasons : []);
        for (const r of sideReasons) {
          (reasonTrades[r] ??= []).push(t);
          if ((t.realizedR ?? 0) > 0) reasonWins[r] = (reasonWins[r] ?? 0) + 1;
        }
      }
    }
    // Signal-combination collection (flags are model-independent — weighted).
    const ws = states.weighted;
    if (ws && (t.type === "LONG" || t.type === "SHORT")) {
      const side = t.type as "LONG" | "SHORT";
      const fired = SIDE_SIGNALS[side]
        .filter((sg) => sg.flag(ws))
        .map((sg) => sg.key);
      for (const k of fired) (singleStats[`${side}|${k}`] ??= []).push(t);
      for (const c of combos(fired, 2)) (pairStats[`${side}|${c.join("+")}`] ??= []).push(t);
      for (const c of combos(fired, 3)) (trioStats[`${side}|${c.join("+")}`] ??= []).push(t);
      for (const c of combos(fired, 4)) (quadStats[`${side}|${c.join("+")}`] ??= []).push(t);
    }
  }

  // 3. Baseline + headline comparison.
  const base = trades.filter((t) => k4hRaw.has(t.coin) && t.signalTime != null);
  console.log(`\n── BASELINE (book as run — no advisor) ──`);
  stats(base, "BASELINE");

  const w2 = byModel.weighted[2];
  const u2 = byModel.uniform[2];
  console.log(`\n── MODEL COMPARISON @ threshold 2 ──`);
  console.log(`  UNIFORM (1/1):`);
  stats(u2.vetoed, "  VETOED");
  stats(u2.allowed, "  ALLOWED");
  if (u2.vetoed.length) {
    console.log(`  → net advisor effect +$${netEffect(u2.vetoed).toFixed(2)}`);
  }
  console.log(`  WEIGHTED (2/0.5) — prior default:`);
  stats(w2.vetoed, "  VETOED");
  stats(w2.allowed, "  ALLOWED");
  if (w2.vetoed.length) {
    console.log(`  → net advisor effect +$${netEffect(w2.vetoed).toFixed(2)}`);
  }
  const sp2 = byModel.split[2];
  console.log(`  SPLIT (L2/S1) — pre-MACD stack:`);
  stats(sp2.vetoed, "  VETOED");
  stats(sp2.allowed, "  ALLOWED");
  if (sp2.vetoed.length) {
    console.log(`  → net advisor effect +$${netEffect(sp2.vetoed).toFixed(2)}`);
  }
  const sk2 = byModel.stack[2];
  console.log(`  STACK (split + MACD 6/14/10 w1) — CURRENT:`);
  stats(sk2.vetoed, "  VETOED");
  stats(sk2.allowed, "  ALLOWED");
  if (sk2.vetoed.length) {
    console.log(`  → net advisor effect +$${netEffect(sk2.vetoed).toFixed(2)}`);
  }

  // 3.5 MARGINAL EFFECT OF THE MACD UPDATE — stack (current) vs split (pre-MACD)
  // at the shipped thresholds. Isolates exactly what MACD adds/removes.
  {
    const st2 = byModel.stack[2];
    const pre = byModel.split[2];
    const preSet = new Set(pre.vetoed);
    const added = st2.vetoed.filter((t) => !preSet.has(t));
    const removed = pre.vetoed.filter((t) => !st2.vetoed.includes(t));
    console.log(`\n── MACD UPDATE: STACK vs SPLIT (marginal effect of MACD 6/14/10 @ weight 1) ──`);
    console.log(`  vetoes ${pre.vetoed.length} → ${st2.vetoed.length} (adds ${added.length}, removes ${removed.length})`);
    console.log(`  added vetoes:`);
    stats(added, "  added");
    console.log(`  → marginal net (saved − forgone on added): ${netEffect(added) >= 0 ? "+" : ""}$${netEffect(added).toFixed(2)}`);
    if (removed.length) {
      stats(removed, "  removed");
      console.log(`  → marginal loss from removed vetoes: ${netEffect(removed) >= 0 ? "+" : ""}$${netEffect(removed).toFixed(2)}`);
    }
    const bySideAdd: Record<string, Trade[]> = {};
    for (const t of added) (bySideAdd[t.type] ??= []).push(t);
    for (const [side, ts] of Object.entries(bySideAdd)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      const w = ts.filter((t) => (t.realizedR ?? 0) > 0).length;
      console.log(`    ${side.padEnd(6)} ${String(ts.length).padStart(3)}t · WR ${((w / ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)} · net ${netEffect(ts) >= 0 ? "+" : ""}$${netEffect(ts).toFixed(2)}`);
    }
  }

  // 4. Drawdown analysis for the weighted model.
  if (w2.vetoed.length) {
    const vetLoss = Math.abs(
      w2.vetoed.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
    );
    const allLoss = Math.abs(
      base.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
    );
    const vetWinPnl = w2.vetoed.filter((t) => (t.realizedR ?? 0) > 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
    const vetoedR = w2.vetoed.reduce((s, t) => s + (t.realizedR ?? 0), 0);
    console.log(`\n── WEIGHTED DRAWNDOWN ANALYSIS @ threshold 2 ──`);
    console.log(`  Gross losses in book: $${allLoss.toFixed(2)}`);
    console.log(`  Of that, vetoed trades account for: $${vetLoss.toFixed(2)} (${allLoss > 0 ? ((vetLoss / allLoss) * 100).toFixed(0) : 0}%)`);
    console.log(`  Forgone wins inside vetoed: $${vetWinPnl.toFixed(2)} (${w2.vetoed.filter((t) => (t.realizedR ?? 0) > 0).length} winners)`);
    console.log(`  Net advisor effect (saved losses − forgone wins): ${(vetLoss - vetWinPnl) >= 0 ? "+" : ""}$${(vetLoss - vetWinPnl).toFixed(2)}`);
    console.log(`  Vetoed sumR: ${vetoedR >= 0 ? "+" : ""}${vetoedR.toFixed(2)} (blocked R)`);
  }

  // 5. Reason taxonomy on vetoed trades (weighted @2).
  if (w2.vetoed.length) {
    console.log(`\n── WHAT FIRED (weighted @2, of ${w2.vetoed.length} vetoed) ──`);
    for (const [reason, ts] of Object.entries(reasonTrades).sort(
      (a, b) => b[1].length - a[1].length,
    )) {
      const w = reasonWins[reason] ?? 0;
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      const key = reason.split(" (")[0];
      console.log(`  ${key.padEnd(12)} ${String(ts.length).padStart(3)} trades · ${w} wins · WR ${((w / ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
  }

  // 6. Regime / session / side breakdown of vetoed (weighted @2).
  if (w2.vetoed.length) {
    console.log(`\n── VETOED BREAKDOWN (weighted @2) ──`);
    const bySide: Record<string, Trade[]> = {};
    for (const t of w2.vetoed) (bySide[t.type] ??= []).push(t);
    for (const [side, ts] of Object.entries(bySide)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      const w = ts.filter((t) => (t.realizedR ?? 0) > 0).length;
      console.log(`  ${side.padEnd(6)} ${String(ts.length).padStart(3)}t · WR ${((w / ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
    const byRegime: Record<string, Trade[]> = {};
    for (const t of w2.vetoed) (byRegime[t.regime ?? "unknown"] ??= []).push(t);
    for (const [reg, ts] of Object.entries(byRegime).sort((a, b) => b[1].length - a[1].length)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      console.log(`  regime ${reg.padEnd(11)} ${String(ts.length).padStart(3)}t · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
    const bySession: Record<string, Trade[]> = {};
    for (const t of w2.vetoed) (bySession[t.session ?? "unknown"] ??= []).push(t);
    for (const [ses, ts] of Object.entries(bySession).sort((a, b) => b[1].length - a[1].length)) {
      const r = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      console.log(`  session ${ses.padEnd(9)} ${String(ts.length).padStart(3)}t · sumR ${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    }
    const byCoin: Record<string, Trade[]> = {};
    for (const t of w2.vetoed) (byCoin[t.coin] ??= []).push(t);
    const coinRows = Object.entries(byCoin)
      .map(([c, ts]) => ({ c, n: ts.length, r: ts.reduce((s, t) => s + (t.realizedR ?? 0), 0) }))
      .sort((a, b) => a.r - b.r);
    console.log(`  coins: ${coinRows.map((x) => `${x.c}(${x.n}t,${x.r >= 0 ? "+" : ""}${x.r.toFixed(1)}R)`).join(" · ")}`);
  }

  // 6.5. Signal-pair ranking — every 2-signal confluence pair as a veto
  // rule, ranked by net effect (saved losses − forgone wins). A pair claims
  // a trade when BOTH signals fired on the trade's side. Trades that fire
  // more than two signals score multiple pairs (overlapping, not exclusive).
  const printRanked = (rows: Array<{ key: string; trades: Trade[] }>, title: string, minN: number): void => {
    const ranked = rows
      .filter((r) => r.trades.length >= minN)
      .sort((a, b) => netEffect(b.trades) - netEffect(a.trades));
    console.log(`\n── ${title} (min ${minN} trades) ──`);
    if (!ranked.length) {
      console.log("  none");
      return;
    }
    for (const r of ranked) {
      const ts = r.trades;
      const w = ts.filter((t) => (t.realizedR ?? 0) > 0).length;
      const sumR = ts.reduce((s, t) => s + (t.realizedR ?? 0), 0);
      const pnl = ts.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
      console.log(
        `  ${r.key.padEnd(20)} ${String(ts.length).padStart(3)}t · WR ${((w / ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${sumR >= 0 ? "+" : ""}${sumR.toFixed(2).padStart(6)} · vetoPnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2).padStart(7)} · net ${netEffect(ts) >= 0 ? "+" : ""}$${netEffect(ts).toFixed(2)}`,
      );
    }
  };

  printRanked(
    Object.entries(singleStats).map(([key, trades]) => ({ key, trades })),
    "SINGLE-SIGNAL VETO (reference — the 6 signals alone)",
    3,
  );
  printRanked(
    Object.entries(pairStats).map(([key, trades]) => ({ key, trades })),
    "SIGNAL PAIR RANKING — best confluence veto (all C(6,2) per side)",
    3,
  );
  // Short-side pairs are sparse (bullish signals fire in ones/twos) — show
  // ALL of them, since every flagged short lost (0% WR) at any depth.
  printRanked(
    Object.entries(pairStats)
      .filter(([key]) => key.startsWith("SHORT|"))
      .map(([key, trades]) => ({ key, trades })),
    "SHORT-SIDE PAIRS (all — bullish divergence family, no min n)",
    1,
  );
  printRanked(
    Object.entries(trioStats).map(([key, trades]) => ({ key, trades })),
    "SIGNAL TRIO RANKING — 3-signal confluence veto (all C(6,3) per side)",
    2,
  );
  printRanked(
    Object.entries(quadStats).map(([key, trades]) => ({ key, trades })),
    "SIGNAL 4+ RANKING — 4+ signal confluence veto (all C(6,4) per side)",
    2,
  );

  // Best / worst coins in the whole book (baseline, no advisor).
  const byCoinAll: Record<string, Trade[]> = {};
  for (const t of base) (byCoinAll[t.coin] ??= []).push(t);
  const coinRank = Object.entries(byCoinAll)
    .map(([c, ts]) => ({ c, ts, pnl: ts.reduce((s, t) => s + (t.pnlUsd ?? 0), 0), r: ts.reduce((s, t) => s + (t.realizedR ?? 0), 0) }))
    .sort((a, b) => b.pnl - a.pnl);
  console.log(`\n── COIN RANKING (baseline book PnL, ${coinRank.length} coins) ──`);
  const fmtCoin = (x: (typeof coinRank)[number]) =>
    `  ${x.c.padEnd(8)} ${String(x.ts.length).padStart(3)}t · WR ${((x.ts.filter((t) => (t.realizedR ?? 0) > 0).length / x.ts.length) * 100).toFixed(0).padStart(3)}% · sumR ${x.r >= 0 ? "+" : ""}${x.r.toFixed(2).padStart(6)} · PnL ${x.pnl >= 0 ? "+" : ""}$${x.pnl.toFixed(2)}`;
  for (const x of coinRank.slice(0, 8)) console.log(fmtCoin(x));
  console.log("  ...");
  for (const x of coinRank.slice(-5)) console.log(fmtCoin(x));

  // 7. Threshold sweep for the weighted model.
  console.log(`\n── WEIGHTED THRESHOLD SWEEP ──`);
  for (const th of THRESHOLDS) {
    const { vetoed, allowed } = byModel.weighted[th];
    console.log(`  threshold ${th}:`);
    stats(vetoed, "  vetoed");
    stats(allowed, "  allowed");
  }

  // 8. The drawdown window (Sep 7-8) specifically: prior stack vs current.
  const ddStart = Date.parse("2026-09-07T00:00:00Z");
  const ddTrades = base.filter((t) => t.signalTime! >= ddStart);
  const ddPnl = ddTrades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  console.log(`\n── SEP 7-8 DRAWDOWN WINDOW (${ddTrades.length} trades, book PnL $${ddPnl.toFixed(2)}) ──`);
  for (const key of Object.keys(MODELS)) {
    const ddVetoed = ddTrades.filter((t) => byModel[key][2].vetoed.includes(t));
    const ddAllowed = ddTrades.filter((t) => !byModel[key][2].vetoed.includes(t));
    const ddPnlAllowed = ddAllowed.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
    console.log(`  ${MODELS[key].label}:`);
    stats(ddVetoed, "    vetoed");
    stats(ddAllowed, "    allowed");
    console.log(`    window PnL → allowed-only: $${ddPnlAllowed.toFixed(2)} (Δ ${ddPnlAllowed - ddPnl >= 0 ? "+" : ""}$${(ddPnlAllowed - ddPnl).toFixed(2)})`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});