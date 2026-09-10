/**
 * A/B REPLAY — candidate LONG formula vs the current compensating score.
 *
 * Question (2026-09-10): does the proposed restructure of the LONG side
 *   hardGates = EMA7>EMA30 (trend) + spreadPct < spreadMax + ATR extension
 *               cap + both flow components positive + flowScore >= 20
 *   longSignal = dataOK AND hardGates AND noPosition
 * beat the shipped book, which is a compensating weighted score
 * (EMA + book + flow + funding + spread + spike terms vs minScore/minGap,
 * with the stretch + RSI(7) vetoes on top)?
 *
 * Method — same as the prior guard backtests (run-htf-gate-sweep etc.):
 *   1. bun convex run mining:exportSignals '{"sinceMs":...}' > /tmp/signals.json
 *      bun convex run mining:exportTrades > /tmp/trades-dump.json
 *   2. Join entered signals (entered=true, the decision-time snapshot of
 *      imbalance/flowBias/spreadPct/atrPct/EMA) to their closed trade
 *      (timestamp == entryTime) → ground truth PnL per signal.
 *   3. Score every signal with BOTH formulas (built from the logged
 *      decision-time inputs, mirroring computeLayer2Signal's terms), then
 *      compare book PnL / WR / PF / trade count / DD with the candidate's
 *      hard gates applied on top of, and instead of, the current model.
 *
 * The candidate's flowScore = 100×(0.5·imb + 0.5·flowBias) uses imb/flowBias
 * in [-1,1]; the live engine's weights (bookWeight=22, flowWeight=22) map to
 * flowScore ≈ 11·imb + 11·flowBias, so threshold 20 ⇔ (imb+flowBias) ≥ 0.2
 * ⇔ current longScore threshold contribution ≥ 2.2. The current model ALSO
 * requires minScore 8 + minGap 2 in raw points, which the ±22-weighted flow
 * can swing — that compensation is exactly what the candidate removes.
 *
 * Usage: bun run src/lib/run-flow-ab-replay.ts [signals.json] [trades-dump.json]
 */

import * as fs from "node:fs";

// ── Types ──

interface SignalRow {
  pair: string;
  side: string;
  entryPrice: number;
  longScore: number;
  shortScore: number;
  emaFast: number;
  emaSlow: number;
  imbalance: number;
  flowBias: number;
  spreadPct: number;
  atrPct: number;
  fundingRate: number;
  entered: boolean;
  timestamp: number;
}

interface TradeRow {
  book?: string;
  coin: string;
  type: string;
  status: string;
  entryTime: number;
  pnlUsd?: number;
  realizedR?: number;
}

// ── Load ──

const sigPath = process.argv[2] ?? "/tmp/signals.json";
const tradePath = process.argv[3] ?? "/tmp/trades-dump.json";

const signals: SignalRow[] = JSON.parse(fs.readFileSync(sigPath, "utf8")).signals;
const dump = JSON.parse(fs.readFileSync(tradePath, "utf8"));
const trades: TradeRow[] = (dump.trades as TradeRow[]).filter(
  (t) => (t.book ?? "main") === "layer2" && t.status === "closed",
);

const t0 = Math.min(...signals.map((s) => s.timestamp));
const t1 = Math.max(...signals.map((s) => s.timestamp));
console.log(
  `Stream: ${signals.length} signals · ${new Date(t0).toISOString().slice(0, 10)} → ${new Date(t1).toISOString().slice(0, 10)}`,
);
console.log(`Ledger: ${trades.length} closed layer2 trades\n`);

// ── Join: entered signals ↔ outcomes (coin + entryTime identity) ──
//
// BUGFIX (2026-09-10 audit): this used to key on entryTime ALONE. All pairs
// close their 15m bar at the same wall-clock second, so 66/183 timestamps
// carry 2-18 trades; the Map collapse assigned the SAME (last-written)
// trade's PnL to every signal on that timestamp, inflating the LONG baseline
// from the true $154.41 (204t) to a fake $392.02 (207t). Keying on
// coin|entryTime restores one-signal→one-trade attribution.

const outcomesByTime = new Map<string, TradeRow>();
for (const t of trades) outcomesByTime.set(`${t.coin}|${t.entryTime}`, t);

interface Joined extends SignalRow {
  pnl: number | null; // null = entered but not closed yet
  realizedR: number | null;
  coin: string;
}

const all: Joined[] = signals
  .filter((s) => s.entered)
  .map((s) => {
    const t = outcomesByTime.get(`${s.pair}|${s.timestamp}`);
    return {
      ...s,
      coin: t?.coin ?? s.pair,
      pnl: t ? (t.pnlUsd ?? 0) : null,
      realizedR: t ? (t.realizedR ?? 0) : null,
    };
  });

const unmatched = signals.filter((s) => s.entered).length - all.filter((s) => s.pnl !== undefined && s.pnl !== null).length;
const enteredCount = all.length;
const openCount = all.filter((s) => s.pnl === null).length;
const closed = all.filter((s) => s.pnl !== null) as (Joined & { pnl: number; realizedR: number })[];
console.log(
  `Joined: ${enteredCount} entered signals · ${closed.length} with outcomes · ${openCount} still open` +
    (unmatched > 0 ? ` · ${unmatched} unmatched` : "") +
    `\n`,
);

// ── Formula implementations ──

// Candidate hard gates (the proposal), computed from decision-time inputs.
// extensionMax 1.0 ATR; spreadMax illustrative 0.12% (current spreadWide);
// flowScore threshold 20; both components must be positive.
function candidateLongPasses(s: SignalRow, extensionMaxAtr = 1.0, spreadMax = 0.12, flowMin = 20): boolean {
  const trendOK = s.emaFast > s.emaSlow; // EMA7 > EMA30 in the proposal; emaFast/emaSlow are the logged live EMAs (7/30)
  const spreadOK = s.spreadPct < spreadMax;
  const extensionAtr = s.atrPct > 0 ? (s.entryPrice - s.emaFast) / s.emaFast / (s.atrPct / 100) : Infinity;
  const extensionOK = extensionAtr <= extensionMaxAtr;
  const imbOK = s.imbalance > 0;
  const flowOK = s.flowBias > 0;
  const flowScore = 100 * (0.5 * s.imbalance + 0.5 * s.flowBias);
  const scoreOK = flowScore >= flowMin;
  return trendOK && spreadOK && extensionOK && imbOK && flowOK && scoreOK;
}

// Current model: compensating score + stretch veto + RSI(7) veto, replayed
// from the logged decision-time numbers (weights bookWeight=22/flowWeight=22
// and DEFAULT_CONFIG constants; funding is "off" on paper).
function currentLongPasses(s: SignalRow): boolean {
  let longScore = 0;
  let shortScore = 0;
  if (s.emaFast > s.emaSlow) longScore += 16;
  else if (s.emaFast < s.emaSlow) shortScore += 16;
  const gapPct = s.emaSlow > 0 ? ((s.emaFast - s.emaSlow) / s.emaSlow) * 100 : 0;
  if (gapPct > 0.02) longScore += 6;
  else if (gapPct < -0.02) shortScore += 6;
  longScore += s.imbalance * 22;
  shortScore -= s.imbalance * 22;
  longScore += s.flowBias * 22;
  shortScore -= s.flowBias * 22;
  if (s.spreadPct < 0.04) longScore += 4;
  else if (s.spreadPct > 0.12) longScore -= 14;
  const spikeRatio = s.atrPct > 0 ? (/* candleRangePct not logged */ 0) / s.atrPct : 0;
  if (spikeRatio > 2.0) { /* not evaluable from the log */ }
  if (longScore >= 8 && longScore >= shortScore + 2) return true; // stretch/RSI vetoes ran on top in the engine; the engine's actual LONGs are the `entered` rows
  return false;
}

// ── Scenario runner ──

interface Stats {
  n: number;
  pnl: number;
  wins: number;
  wr: number;
  pf: number;
  avgR: number;
  worstR: number;
  maxDD_R: number;
}

function stats(trs: (Joined & { pnl: number; realizedR: number })[]): Stats {
  const pnl = trs.reduce((a, t) => a + t.pnl, 0);
  const wins = trs.filter((t) => t.pnl > 0).length;
  const grossWin = trs.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(trs.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0));
  let eq = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of trs) {
    eq += t.realizedR;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, peak - eq);
  }
  return {
    n: trs.length,
    pnl: +pnl.toFixed(2),
    wins,
    wr: trs.length ? +((wins / trs.length) * 100).toFixed(1) : 0,
    pf: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? Infinity : 0,
    avgR: trs.length ? +(trs.reduce((a, t) => a + t.realizedR, 0) / trs.length).toFixed(3) : 0,
    worstR: trs.length ? +Math.min(...trs.map((t) => t.realizedR)).toFixed(2) : 0,
    maxDD_R: +maxDD.toFixed(1),
  };
}

function show(name: string, s: Stats) {
  console.log(
    `${name.padEnd(34)} n=${String(s.n).padStart(3)}  PnL $${String(s.pnl).padStart(7)}  WR ${String(s.wr).padStart(5)}%  PF ${String(s.pf === Infinity ? "∞" : s.pf).padStart(5)}  avgR ${String(s.avgR).padStart(6)}  worstR ${String(s.worstR).padStart(6)}  DD ${String(s.maxDD_R).padStart(5)}R`,
  );
}

const longs = closed.filter((t) => t.side === "LONG");
console.log(`Closed LONG sample: ${longs.length} trades, PnL $${longs.reduce((a, t) => a + t.pnl, 0).toFixed(2)}\n`);

// ── Scenario 0: baseline (everything the engine took) ──
show("0. Baseline (engine as-shipped)", stats(longs));

// ── Scenario 1: current score model replayed (sanity check of the replay) ──
const cur = longs.filter((t) => currentLongPasses(t));
show("1. Current model replayed (sanity)", stats(cur));
console.log(
  `   (sanity: replay keeps ${cur.length}/${longs.length} — engine also had stretch/RSI vetoes + ATR-spike blocker not all evaluable from the log)\n`,
);

// ── Scenario 2: candidate hard gates as REPLACEMENT ──
show("2. Candidate gates as replacement", stats(longs.filter((t) => candidateLongPasses(t))));

// ── Scenario 3: candidate gates as ADD-ON to the current model ──
show("3. Candidate gates as add-on", stats(longs.filter((t) => currentLongPasses(t) && candidateLongPasses(t))));

// ── Gate-by-gate economics on the engine's actual LONG sample ──
console.log("\n── Gate-by-gate: what each filter would remove (LONG closed sample) ──");
console.log("(removed$ = PnL of blocked bucket; negative = losses avoided, positive = profits given up)");

function gateReport(name: string, passes: (t: Joined) => boolean) {
  const blocked = longs.filter((t) => !passes(t));
  const kept = longs.filter((t) => passes(t));
  const b = stats(blocked);
  const k = stats(kept);
  console.log(
    `${name.padEnd(26)} blocked n=${String(b.n).padStart(3)} $${String(b.pnl).padStart(7)} (WR ${String(b.wr).padStart(5)}%)  → kept n=${String(k.n).padStart(3)} $${String(k.pnl).padStart(7)} (WR ${String(k.wr).padStart(5)}%, PF ${k.pf === Infinity ? "∞" : k.pf})`,
  );
}

gateReport("trend EMAfast>EMAslow", (t) => t.emaFast > t.emaSlow);
gateReport("spread < 0.12%", (t) => t.spreadPct < 0.12);
gateReport("spread < 0.08%", (t) => t.spreadPct < 0.08);
gateReport("extension ≤ 1.0 ATR", (t) => {
  const ext = t.atrPct > 0 ? ((t.entryPrice - t.emaFast) / t.emaFast) / (t.atrPct / 100) : Infinity;
  return ext <= 1.0;
});
gateReport("extension ≤ 1.5 ATR", (t) => {
  const ext = t.atrPct > 0 ? ((t.entryPrice - t.emaFast) / t.emaFast) / (t.atrPct / 100) : Infinity;
  return ext <= 1.5;
});
gateReport("imb > 0", (t) => t.imbalance > 0);
gateReport("flowBias > 0", (t) => t.flowBias > 0);
gateReport("flowScore ≥ 20", (t) => 100 * (0.5 * t.imbalance + 0.5 * t.flowBias) >= 20);
gateReport("flowScore ≥ 10", (t) => 100 * (0.5 * t.imbalance + 0.5 * t.flowBias) >= 10);
gateReport("flowScore ≥ 0", (t) => 100 * (0.5 * t.imbalance + 0.5 * t.flowBias) >= 0);

// ── Per-day stability of the best combo ──
console.log("\n── Candidate add-on, per-day PnL (R) — persistence check ──");
const combo = longs.filter((t) => currentLongPasses(t) && candidateLongPasses(t));
const base = longs;
const days = [...new Set(base.map((t) => new Date(t.timestamp).toISOString().slice(0, 10)))].sort();
let persistDays = 0;
for (const day of days) {
  const b = base.filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === day);
  const c = combo.filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === day);
  const bR = b.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  const cR = c.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  if (cR > bR) persistDays++;
  console.log(
    `${day}  baseline n=${String(b.length).padStart(3)} ${bR >= 0 ? "+" : ""}${bR.toFixed(1)}R   candidate n=${String(c.length).padStart(3)} ${cR >= 0 ? "+" : ""}${cR.toFixed(1)}R`,
  );
}
console.log(`\nDays the candidate beats baseline: ${persistDays}/${days.length}`);

// ── Diagnostics ──
console.log("\n── Diagnostics ──");
const extOf = (t: Joined) => (t.atrPct > 0 ? (t.entryPrice - t.emaFast) / t.emaFast / (t.atrPct / 100) : Infinity);
const fsOf = (t: Joined) => 100 * (0.5 * t.imbalance + 0.5 * t.flowBias);
const cTrend = longs.filter((t) => t.emaFast > t.emaSlow);
const cExt = longs.filter((t) => extOf(t) <= 1.0);
const cFlow = longs.filter((t) => fsOf(t) >= 20 && t.imbalance > 0 && t.flowBias > 0);
console.log(
  `counts: trend ${cTrend.length} · ext≤1ATR ${cExt.length} · flow-conj ${cFlow.length} · trend∩ext ${longs.filter((t) => t.emaFast > t.emaSlow && extOf(t) <= 1).length} · trend∩ext∩flow ${longs.filter((t) => t.emaFast > t.emaSlow && extOf(t) <= 1 && fsOf(t) >= 20 && t.imbalance > 0 && t.flowBias > 0).length}`,
);
const extVals = longs.map(extOf).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
console.log(
  `extension ATR distribution: p10 ${extVals[Math.floor(extVals.length * 0.1)].toFixed(2)} · p25 ${extVals[Math.floor(extVals.length * 0.25)].toFixed(2)} · median ${extVals[Math.floor(extVals.length * 0.5)].toFixed(2)} · p75 ${extVals[Math.floor(extVals.length * 0.75)].toFixed(2)} · p90 ${extVals[Math.floor(extVals.length * 0.9)].toFixed(2)}`,
);

// EMA-gap bonus relevance (proposal: remove the +6 gap bonus)
const gapPctOf = (t: Joined) => (t.emaSlow > 0 ? ((t.emaFast - t.emaSlow) / t.emaSlow) * 100 : 0);
const noGap = longs.filter((t) => gapPctOf(t) <= 0.02);
const withGap = longs.filter((t) => gapPctOf(t) > 0.02);
console.log(
  `EMA-gap bonus bucket (>0.02%): n=${withGap.length} WR ${stats(withGap).wr}% $${stats(withGap).pnl} · no-bonus bucket: n=${noGap.length} WR ${stats(noGap).wr}% $${stats(noGap).pnl}`,
);

// Extension threshold sweep (as an add-on to the current model)
console.log("\n── Extension-cap sweep (add-on to current model) ──");
for (const cap of [0.5, 1.0, 1.5, 2.0, 3.0, 5.0]) {
  const kept = longs.filter((t) => extOf(t) <= cap);
  const blocked = longs.filter((t) => extOf(t) > cap);
  const s = stats(kept);
  console.log(
    `cap ${cap.toFixed(1)} ATR  kept n=${String(s.n).padStart(3)} $${String(s.pnl).padStart(7)} (WR ${s.wr}%) · blocked n=${String(blocked.length).padStart(3)} $${blocked.reduce((a, t) => a + t.pnl, 0).toFixed(2)}`,
  );
}

// Trend gate alone — per-day persistence (the only component that measured positive)
console.log("\n── Trend hard gate ONLY (add-on), per-day PnL (R) ──");
const trendOnly = longs.filter((t) => t.emaFast > t.emaSlow);
let tp = 0;
for (const day of days) {
  const b = base.filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === day);
  const c = trendOnly.filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === day);
  const bR = b.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  const cR = c.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  if (cR > bR) tp++;
  console.log(`${day}  baseline ${bR >= 0 ? "+" : ""}${bR.toFixed(1)}R   trend-gated ${cR >= 0 ? "+" : ""}${cR.toFixed(1)}R   (blocked ${b.length - c.length})`);
}
console.log(`\nDays trend-gate beats baseline: ${tp}/${days.length}`);

// ── SHORT MIRROR GATE (2026-09-10) — the hard EMA-trend gate mirrored to
// SHORT (emaFast < emaSlow required), measured on the same corrected join.
const shorts = closed.filter((t) => t.side === "SHORT");
console.log(`\nClosed SHORT sample: ${shorts.length} trades, PnL $${shorts.reduce((a, t) => a + t.pnl, 0).toFixed(2)}\n`);

show("S0. SHORT baseline (as-shipped)", stats(shorts));

const shortMirror = (t: Joined) => t.emaFast < t.emaSlow;
show("S1. SHORT with hard trend gate", stats(shorts.filter(shortMirror)));
const sBlocked = shorts.filter((t) => !shortMirror(t));
const sKept = shorts.filter((t) => shortMirror(t));
console.log(
  `   (mirror blocks ${sBlocked.length} shorts — blocked PnL $${sBlocked.reduce((a, t) => a + t.pnl, 0).toFixed(2)} at WR ${stats(sBlocked).wr}% · kept ${sKept.length} at WR ${stats(sKept).wr}% / PF ${sKept.length ? stats(sKept).pf : 0})\n`,
);

// Short mirror per-day persistence
console.log("── SHORT mirror, per-day PnL (R) ──");
const sDays = [...new Set(shorts.map((t) => new Date(t.timestamp).toISOString().slice(0, 10)))].sort();
let sp = 0;
for (const day of sDays) {
  const b = shorts.filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === day);
  const c = shorts.filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === day && shortMirror(t));
  const bR = b.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  const cR = c.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  if (cR > bR) sp++;
  console.log(`${day}  baseline n=${String(b.length).padStart(3)} ${bR >= 0 ? "+" : ""}${bR.toFixed(1)}R   gated n=${String(c.length).padStart(3)} ${cR >= 0 ? "+" : ""}${cR.toFixed(1)}R   (blocked ${b.length - c.length})`);
}
console.log(`\nDays SHORT mirror beats baseline: ${sp}/${sDays.length}`);

// ── Full book (LONG + SHORT) with BOTH hard trend gates — the current
// shipped strategy ──
console.log("\n── Full book (LONG + SHORT), with both hard trend gates ──");
show("F0. Full book baseline", stats(closed));
const bothGated = longs.filter((t) => t.emaFast > t.emaSlow).concat(shorts.filter((t) => t.emaFast < t.emaSlow));
show("F1. Full book with both gates", stats(bothGated));
console.log(
  `   (both gates block ${closed.length - bothGated.length} total trades)`,
);
