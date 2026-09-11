/**
 * ENTRY EDGE VERDICT — the remaining Steps 3.3 & 4.2–4.4 of the 2026-09-11
 * entry-logic audit, computed ENTIRELY OFFLINE from the instrumented CSV that
 * `run-entry-audit.ts` writes. No network, no re-scoring: the audit already
 * called the REAL computeLayer2Signal / htfTrendFromCloses / evaluateAdvisor,
 * so this file only re-slices its output.
 *
 * Steps covered:
 *   3.3  Regime splits   — does the (reconstructable) edge survive bull/bear,
 *                          high/low vol, trend/range, calm/choppy activity?
 *   4.2  Spread surface  — net edge over a (score_short, score_short−score_long)
 *                          grid, to answer "island or broad plateau?".
 *   4.4  Label placebo   — permute the entry_signal flag (same signal count)
 *                          5000× and ask how often a random placement beats
 *                          the real one. If the flag carries no timing
 *                          information, the real edge sits mid-distribution.
 *   +   Concentration    — per-pair contribution (the red-team test: is the
 *                          whole edge one pair?).
 *   +   Verdict          — explicit edge / no-edge call with the cost drag.
 *
 * Honesty constraints inherited from the audit (do not relax them):
 *   - orientation: SHORT edge = −forward_return − COST (price falls = profit).
 *   - the score is computed with imbalance = flow = 0 and a NEUTRAL spread, so
 *     the two 22-point microstructure terms are DROPPED (no historical
 *     archive). score_short is therefore near-binary and the threshold surface
 *     below is degenerate BY CONSTRUCTION — that is a finding, not a bug.
 *   - entry_signal here = the RECONSTRUCTABLE SUBSET (score + blockers + 1H
 *     HTF gate + 4H advisor). It is necessary, not sufficient, for a live
 *     short.
 *
 * Run:  bun src/lib/run-entry-verdict.ts
 */
import { readFile } from "node:fs/promises";

// Round-trip cost as a FRACTION: taker entry+exit, entry slip, exit slip.
const COST = (2 * 0.06 + 0.03 + 0.05) / 100; // 0.20%
const H4 = 16; // 4h horizon in 15m bars (trailing-return window too)

interface Row {
  t: number;
  pair: string;
  emaFast: number;
  emaSlow: number;
  gap: number; // (fast - slow) / slow
  funding: number;
  atr: number; // % of price
  range: number; // candle range, % of price
  price: number;
  scoreShort: number;
  scoreLong: number;
  preFlight: boolean;
  blockers: boolean;
  htf: boolean;
  veto: boolean;
  signal: boolean;
  fwd1h: number;
  fwd4h: number;
  fwd24h: number;
  mae4h: number;
  mfe4h: number;
  rt24: number; // trailing 24h return (set after load)
}

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
function std(a: number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}
function tStat(a: number[]): number {
  const s = std(a);
  return s > 0 ? mean(a) / (s / Math.sqrt(a.length)) : 0;
}
function median(a: number[]): number {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[s.length >> 1];
}
function pearson(x: number[], y: number[]): number {
  const mx = mean(x), my = mean(y);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < x.length; i++) {
    num += (x[i] - mx) * (y[i] - my);
    dx += (x[i] - mx) ** 2;
    dy += (y[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}
function ranks(a: number[]): number[] {
  const idx = a.map((v, i) => [v, i] as const).sort((p, q) => p[0] - q[0]);
  const r = new Array(a.length).fill(0);
  for (let i = 0; i < idx.length; i++) r[idx[i][1]] = i;
  return r;
}
function spearman(x: number[], y: number[]): number {
  return pearson(ranks(x), ranks(y));
}
/** Top-vs-bottom decile spread of `edge` along `xs`, with a two-sample t. */
function decileSpread(xs: number[], edge: number[]): { spread: number; t: number } {
  const order = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const d = Math.max(1, Math.floor(order.length / 10));
  const top = order.slice(order.length - d).map((i) => edge[i]);
  const bot = order.slice(0, d).map((i) => edge[i]);
  const se = Math.sqrt(std(top) ** 2 / top.length + std(bot) ** 2 / bot.length);
  const spread = mean(top) - mean(bot);
  return { spread, t: se > 0 ? spread / se : 0 };
}
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pct = (a: number) => `${(a * 100).toFixed(3)}%`;
const pctR = (a: number) => `${a.toFixed(3)}`;
const padL = (s: string, n: number) => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const padR = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

async function load(path: string): Promise<Row[]> {
  const text = await readFile(path, "utf8");
  const lines = text.split("\n");
  const rows: Row[] = [];
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l) continue;
    const c = l.split(",");
    rows.push({
      t: Date.parse(c[0]),
      pair: c[1],
      emaFast: +c[2],
      emaSlow: +c[3],
      gap: +c[4],
      funding: +c[7],
      atr: +c[9],
      range: +c[10],
      price: +c[11],
      scoreShort: +c[12],
      scoreLong: +c[13],
      preFlight: c[14] === "true",
      blockers: c[15] === "true",
      htf: c[16] === "true",
      veto: c[17] === "true",
      signal: c[18] === "true",
      fwd1h: +c[19],
      fwd4h: +c[20],
      fwd24h: +c[21],
      mae4h: +c[22],
      mfe4h: +c[23],
      rt24: 0,
    });
  }
  // Trailing 24h return per pair (rows are grouped by pair, ascending time).
  const byPair = new Map<string, Row[]>();
  for (const r of rows) {
    let arr = byPair.get(r.pair);
    if (!arr) { arr = []; byPair.set(r.pair, arr); }
    arr.push(r);
  }
  for (const arr of byPair.values()) {
    for (let i = 0; i < arr.length; i++) {
      const j = i - 96;
      arr[i].rt24 = j >= 0 && arr[j].price > 0 ? arr[i].price / arr[j].price - 1 : NaN;
    }
  }
  return rows;
}

/** SHORT-orientation net edge of one candle (cost charged once per trade). */
const net = (r: Row, h: keyof Row = "fwd4h") => -(r[h] as number) - COST;

async function main() {
  const path = "entry-audit.csv";
  let rows: Row[];
  try {
    rows = await load(path);
  } catch (e: any) {
    console.error(`Cannot read ${path}: ${e?.message ?? e}`);
    console.error("Run `bun src/lib/run-entry-audit.ts` first (it fetches and writes the CSV).");
    process.exit(1);
  }

  const universe = rows.map((r) => net(r));
  const elig = rows.filter((r) => r.scoreShort >= 8 && r.scoreShort - r.scoreLong >= 2);
  const eligNet = elig.map((r) => net(r));
  const sigs = rows.filter((r) => r.signal);

  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log("  ENTRY EDGE VERDICT — offline re-slice of the instrumented audit");
  console.log(`  rows ${rows.length} · pairs ${new Set(rows.map((r) => r.pair)).size} · round-trip cost ${pct(COST)}`);
  console.log("  SHORT orientation: net = −forward_return_4h − cost (price falls = profit)");
  console.log("═══════════════════════════════════════════════════════════════════════\n");

  console.log(`  score_short values present : ${[...new Set(rows.map((r) => r.scoreShort))].sort((a, b) => a - b).join(", ")}`);
  console.log(`  score−long (diff) median   : ${median(rows.map((r) => r.scoreShort - r.scoreLong)).toFixed(1)}`);
  console.log(`  eligible pool (score≥8, diff≥2) : n=${elig.length}`);
  console.log(`  reconstructable signals         : n=${sigs.length}`);
  console.log(`  → the score is near-binary because the 44 microstructure points are`);
  console.log("    DROPPED (imbalance/flow have no archive). Threshold GRID is degenerate.\n");

  // ── 3.3 REGIME SPLITS ────────────────────────────────────────────────────
  const atrMed = median(rows.map((r) => r.atr));
  const gapMed = median(rows.map((r) => Math.abs(r.gap)));
  const actMed = median(rows.filter((r) => r.atr > 0).map((r) => r.range / r.atr));
  const regimes: Array<{ name: string; of: (r: Row) => boolean; label: string }> = [
    { name: "direction (trailing 24h)", of: (r) => Number.isFinite(r.rt24) && r.rt24 > 0, label: "bull/trend-up" },
    { name: "direction (trailing 24h)", of: (r) => Number.isFinite(r.rt24) && r.rt24 <= 0, label: "bear/trend-dn" },
    { name: "volatility (ATR)", of: (r) => r.atr >= atrMed, label: "high vol" },
    { name: "volatility (ATR)", of: (r) => r.atr < atrMed, label: "low vol" },
    { name: "trend strength (|EMA gap|)", of: (r) => Math.abs(r.gap) >= gapMed, label: "trending" },
    { name: "trend strength (|EMA gap|)", of: (r) => Math.abs(r.gap) < gapMed, label: "ranging" },
    { name: "activity (range/ATR)", of: (r) => r.atr > 0 && r.range / r.atr >= actMed, label: "choppy" },
    { name: "activity (range/ATR)", of: (r) => r.atr > 0 && r.range / r.atr < actMed, label: "calm" },
  ];
  console.log("── 3.3 REGIME SPLITS (eligible pool; net 4h, SHORT orientation) ──");
  console.log(`  ${padR("regime", 26)} ${padR("bucket", 14)} ${padL("n", 7)} ${padL("gross", 10)} ${padL("net", 10)} ${padL("t", 7)} IC(gap→net)  verdict`);
  for (const g of regimes) {
    const sub = elig.filter(g.of);
    const e = sub.map((r) => net(r));
    const gross = mean(sub.map((r) => -r.fwd4h));
    const ic = sub.length > 30 ? spearman(sub.map((r) => r.gap), e) : 0;
    const verdict = sub.length < 30 ? "n/a" : mean(e) > 0 && tStat(e) > 2 ? "positive" : mean(e) > 0 ? "weak+" : "negative";
    console.log(
      `  ${padR(g.name, 26)} ${padR(g.label, 14)} ${padL(String(sub.length), 7)} ${padL(pct(gross), 10)} ${padL(pct(mean(e)), 10)} ${padL(tStat(e).toFixed(2), 7)} ${padL(ic.toFixed(3), 11)}  ${verdict}`,
    );
  }
  const fits = elig.filter((r) => Number.isFinite(r.rt24));
  const bull = fits.filter((r) => r.rt24 > 0).map((r) => net(r));
  const bear = fits.filter((r) => r.rt24 <= 0).map((r) => net(r));
  console.log(`\n  bull−bear net spread: ${pct(mean(bull) - mean(bear))} (bull ${pct(mean(bull))} vs bear ${pct(mean(bear))})`);

  // ── 4.2 THRESHOLD SURFACE (island vs plateau) ────────────────────────────
  const scoreGrid = [8, 10, 12, 14, 16, 18, 20, 22];
  const diffGrid = [2, 4, 6, 8, 12, 16, 24];
  console.log("\n── 4.2 THRESHOLD SURFACE — net 4h by (score_short ≥ S, diff ≥ D) ──");
  console.log("     cell = net edge / n · '·' = no observations");
  console.log(`  ${padR("score↓ diff→", 13)} ${diffGrid.map((d) => padR(String(d), 15)).join("")}`);
  for (const s of scoreGrid) {
    const cells = diffGrid.map((d) => {
      const sub = rows.filter((r) => r.scoreShort >= s && r.scoreShort - r.scoreLong >= d);
      if (sub.length === 0) return padR("·", 15);
      return padR(`${pct(mean(sub.map((r) => net(r))))}/${padL(String(sub.length), 6)}`, 15);
    });
    console.log(`  ${padR(String(s), 13)} ${cells.join("")}`);
  }
  const shipped = elig;
  console.log(`\n  shipped region (≥8, ≥2): net ${pct(mean(shipped.map((r) => net(r))))} n=${shipped.length} t=${tStat(eligNet).toFixed(2)}`);
  console.log("  NOTE: every populated cell is the SAME rows — the score has no");
  console.log("        resolution once microstructure is removed, so this surface");
  console.log("        cannot distinguish an island from a plateau. That test is");
  console.log("        UNTESTABLE without a historical order-book/flow archive.");

  // ── 4.4 LABEL PLACEBO ────────────────────────────────────────────────────
  const rand = mulberry32(20260911);
  const k = sigs.length;
  const realSig = mean(sigs.map((r) => net(r)));
  const placebos: number[] = [];
  const flagIdx: number[] = rows.map((r) => (r.signal ? 1 : 0));
  for (let it = 0; it < 5000; it++) {
    const perm = flagIdx.slice();
    for (let i = perm.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [perm[i], perm[j]] = [perm[j], perm[i]];
    }
    let s = 0, c = 0;
    for (let i = 0; i < perm.length; i++) if (perm[i]) { s += universe[i]; c++; }
    placebos.push(s / Math.max(c, 1));
  }
  placebos.sort((a, b) => a - b);
  const share = placebos.filter((v) => v >= realSig).length / placebos.length;
  console.log(`\n── 4.4 LABEL PLACEBO — permute the entry flag, same count (5000×) ──`);
  console.log(`  real signals net      : ${pct(realSig)} (n=${k})`);
  console.log(`  placebo mean          : ${pct(mean(placebos))}`);
  console.log(`  placebo 5%–95%        : ${pct(placebos[Math.floor(placebos.length * 0.05)])} … ${pct(placebos[Math.floor(placebos.length * 0.95)])}`);
  console.log(`  share of placebos ≥ real: ${(share * 100).toFixed(1)}%  → ${share <= 0.05 ? "flag carries timing info" : "flag is NO BETTER than a random placement of the same count"}`);

  // ── PER-PAIR CONCENTRATION ───────────────────────────────────────────────
  console.log("\n── CONCENTRATION — eligible-pool net by pair (red-team: is it one pair?) ──");
  const pairs = [...new Set(elig.map((r) => r.pair))];
  const perPair = pairs
    .map((p) => {
      const sub = elig.filter((r) => r.pair === p);
      return { p, n: sub.length, net: mean(sub.map((r) => net(r))), gross: mean(sub.map((r) => -r.fwd4h)) };
    })
    .sort((a, b) => b.net - a.net);
  for (const x of perPair) {
    console.log(`  ${padR(x.p, 8)} n=${padL(String(x.n), 5)} gross ${padL(pct(x.gross), 10)} net ${padL(pct(x.net), 10)}`);
  }
  const positives = perPair.filter((x) => x.net > 0);
  const top = perPair[0];
  console.log(`  pairs positive: ${positives.length}/${perPair.length} · best ${top.p} net ${pct(top.net)}`);
  console.log(`  edge is ${positives.length > perPair.length / 2 ? "BROAD (majority of pairs positive)" : "CONCENTRATED (minority of pairs positive)"}`);

  // ── VERDICT ──────────────────────────────────────────────────────────────
  const ci = 1.96 * (std(eligNet) / Math.sqrt(Math.max(eligNet.length, 1)));
  const hitRate = eligNet.filter((v) => v > 0).length / Math.max(eligNet.length, 1);
  console.log("\n═══════════════════════════════════════════════════════════════════════");
  console.log("  VERDICT — reconstructable entry subset");
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log(`  eligible pool net 4h : ${pct(mean(eligNet))} ± ${pct(ci)} (95% CI), n=${eligNet.length}, t=${tStat(eligNet).toFixed(2)}`);
  console.log(`  gross before cost    : ${pct(mean(elig.map((r) => -r.fwd4h)))} → cost drag ≈ ${pct(COST)} per round trip`);
  console.log(`  hit rate (net>0)     : ${(hitRate * 100).toFixed(1)}%`);
  const edge = mean(eligNet) > 0 && tStat(eligNet) > 2 && share <= 0.05 && positives.length > perPair.length / 2;
  console.log(`  → ${edge
    ? "SURVIVES the offline tests as a weak positive edge — but it is the SUBSET without microstructure, so it is necessary-not-sufficient for a live short. Validate on live/paper fill data before trusting it."
    : "DOES NOT clear the bar as an independent edge on this sample: either the net-of-cost mean is ≤ 0, the t-stat is weak, the label placebo is indistinguishable, or the PnL concentrates in a minority of pairs. Treat it as unproven, not as a signal."}`);
  console.log("  Reminder: microstructure terms (order-book imbalance, taker flow,");
  console.log("  shortFlowGate, live spread) are absent here; this cannot confirm the");
  console.log("  shipped live entry, only falsify the reconstructable skeleton.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
