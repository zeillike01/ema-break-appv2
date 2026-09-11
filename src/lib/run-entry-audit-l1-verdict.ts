/**
 * ENTRY AUDIT v2 — OFFLINE VERDICT (2026-09-11).
 *
 * The companion to run-entry-audit-l1.ts. That lab calls the REAL
 * computeLayer2Signal / htfTrendFromCloses / evaluateAdvisor with the REAL
 * archived order-book imbalance + taker flow, then dumps one row per bar to
 * entry-audit-l1.csv. Running it again costs a Convex round-trip and a MEXC
 * fetch per pair; this file re-slices the SAME CSV with no network so the
 * verdict can be re-derived (and the analysis iterated) cheaply and
 * reproducibly.
 *
 * It adds the Step 3.3 / 4.x tests the inline lab does not print:
 *   - regime splits (volatility / trend-strength / direction)
 *   - chronological stability (first half vs second half, per-day)
 *   - threshold surface on the NON-degenerate score (real microstructure)
 *   - label placebo (permute the entry flag, same count)
 *   - per-pair concentration
 *   - explicit edge / no-edge verdict with the cost drag
 *
 * HONESTY CONSTRAINTS (inherited from the lab — do not relax):
 *   - orientation: SHORT edge = −forward_return − COST (price falls = profit).
 *   - the archive only covers the deployment's layer1Ticks retention, so the
 *     window is a handful of days and 1–2 pairs. That is a SAMPLE, not a
 *     regime. Every number below is a first read, never proof.
 *   - entry = qualified signal only; exits / sizing / execution are out of scope.
 *
 * Run:  bun src/lib/run-entry-audit-l1-verdict.ts
 */
import { readFile } from "node:fs/promises";
import { COSTS } from "./costs";
import { DEFAULT_CONFIG } from "./layer2-signal";

// Round-trip cost as a FRACTION: taker entry+exit + entry slip + exit slip.
const COST = (2 * COSTS.takerFeePct + COSTS.entrySlipPct + COSTS.exitSlipPct) / 100;
const MIN_SCORE = DEFAULT_CONFIG.minScore;
const MIN_GAP = DEFAULT_CONFIG.minGap;

interface Row {
  t: number; // candle close, ms UTC
  pair: string;
  price: number;
  imb: number;
  flow: number;
  spread: number;
  atr: number; // % of price
  range: number; // candle range, % of price
  funding: number;
  gap: number; // (emaFast - emaSlow) / emaSlow
  scoreShort: number;
  scoreLong: number;
  blockers: boolean;
  htf: boolean;
  veto: boolean;
  flowGate: boolean;
  signal: boolean;
  fwd1h: number;
  fwd4h: number;
  fwd24h: number;
  mae4h: number;
  mfe4h: number;
  rt24: number; // trailing 24h return (filled after load)
}

// ── stats ─────────────────────────────────────────────────────────────────────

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
  const mx = mean(x);
  const my = mean(y);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < x.length; i++) {
    num += (x[i] - mx) * (y[i] - my);
    dx += (x[i] - mx) ** 2;
    dy += (y[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}
function ranks(a: number[]): number[] {
  const idx = a.map((v, i) => [v, i] as const).sort((p, q) => p[0] - q[0]);
  const r = new Array<number>(a.length).fill(0);
  for (let i = 0; i < idx.length; i++) r[idx[i][1]] = i;
  return r;
}
const spearman = (x: number[], y: number[]) => pearson(ranks(x), ranks(y));
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Top-vs-bottom decile spread of `edge` along `xs`, two-sample t. */
function decileSpread(xs: number[], edge: number[]): { spread: number; t: number } {
  const order = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const d = Math.max(1, Math.floor(order.length / 10));
  const top = order.slice(order.length - d).map((i) => edge[i]);
  const bot = order.slice(0, d).map((i) => edge[i]);
  const se = Math.sqrt(std(top) ** 2 / top.length + std(bot) ** 2 / bot.length);
  const spread = mean(top) - mean(bot);
  return { spread, t: se > 0 ? spread / se : 0 };
}

const pct = (a: number) => `${(a * 100).toFixed(3)}%`;
const padL = (s: string, n: number) => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const padR = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

// ── load ──────────────────────────────────────────────────────────────────────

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
      price: +c[2],
      imb: +c[3],
      flow: +c[4],
      spread: +c[5],
      atr: +c[6],
      range: +c[7],
      funding: +c[8],
      gap: +c[9],
      scoreShort: +c[10],
      scoreLong: +c[11],
      blockers: c[12] === "true",
      htf: c[13] === "true",
      veto: c[14] === "true",
      flowGate: c[15] === "true",
      signal: c[16] === "true",
      fwd1h: +c[17],
      fwd4h: +c[18],
      fwd24h: +c[19],
      mae4h: +c[20],
      mfe4h: +c[21],
      rt24: NaN,
    });
  }
  // Trailing 24h return per pair (rows grouped by pair, ascending time).
  const byPair = new Map<string, Row[]>();
  for (const r of rows) {
    let arr = byPair.get(r.pair);
    if (!arr) {
      arr = [];
      byPair.set(r.pair, arr);
    }
    arr.push(r);
  }
  for (const arr of byPair.values()) {
    arr.sort((a, b) => a.t - b.t);
    for (let i = 0; i < arr.length; i++) {
      const j = i - 96;
      arr[i].rt24 = j >= 0 && arr[j].price > 0 ? arr[i].price / arr[j].price - 1 : NaN;
    }
  }
  return rows;
}

/** SHORT-orientation net edge of one bar (cost charged once per trade). */
const net = (r: Row, h: "fwd1h" | "fwd4h" | "fwd24h" = "fwd4h") => -r[h] - COST;
const eligible = (r: Row) => r.scoreShort >= MIN_SCORE && r.scoreShort - r.scoreLong >= MIN_GAP;

async function main() {
  const path = process.argv[2] ?? "entry-audit-l1.csv";
  let all: Row[];
  try {
    all = await load(path);
  } catch (e: any) {
    console.error(`Cannot read ${path}: ${e?.message ?? e}`);
    console.error("Run `bun src/lib/run-entry-audit-l1.ts` first (it writes the CSV).");
    process.exit(1);
  }
  // FORWARD-RETURN INTEGRITY (defence in depth, matches the lab's guard): a
  // row whose forward move is larger than any 1h/4h/24h crypto bar is a
  // contaminated lookup, not an edge. Drop it rather than average it in.
  const okFwd = (v: number) => Number.isFinite(v) && Math.abs(v) <= 0.5;
  const rows = all.filter((r) => okFwd(r.fwd1h) && okFwd(r.fwd4h) && okFwd(r.fwd24h));
  const dropped = all.length - rows.length;

  const pairs = [...new Set(rows.map((r) => r.pair))];
  const t0 = Math.min(...rows.map((r) => r.t));
  const t1 = Math.max(...rows.map((r) => r.t));
  const spanDays = (t1 - t0) / 86_400_000;
  const universe = rows.map((r) => net(r));
  const elig = rows.filter(eligible);
  const eligNet = elig.map((r) => net(r));
  const sigs = rows.filter((r) => r.signal);
  const sigNet = sigs.map((r) => net(r));

  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log("  ENTRY EDGE VERDICT v2 — offline re-slice, REAL microstructure");
  console.log(`  rows ${rows.length} · pairs ${pairs.length} (${pairs.join(", ")}) · span ${spanDays.toFixed(2)}d`);
  console.log(`  round-trip cost ${pct(COST)} · rule: scoreShort ≥ ${MIN_SCORE} AND scoreShort−scoreLong ≥ ${MIN_GAP}`);
  console.log("  SHORT orientation: net = −forward_return_4h − cost (price falls = profit)");
  console.log("═══════════════════════════════════════════════════════════════════════");
  if (dropped) console.log(`  ⚠ dropped ${dropped} rows with implausible forward returns (contaminated lookups)`);
  console.log("");

  if (rows.length < 500 || pairs.length < 3) {
    console.log("  ⚠ SAMPLE TOO NARROW for any durable claim:");
    console.log(`    ${rows.length} bars over ${spanDays.toFixed(1)} days across only ${pairs.length} pair(s).`);
    console.log("    Everything below is a diagnostic read on ONE short regime window.\n");
  }

  // ── pool accounting ────────────────────────────────────────────────────────
  console.log("── POOLS (net 4h, SHORT orientation) ──");
  const mr = mean(rows.map((r) => -r.fwd4h));
  console.log(`  universe     n=${padL(String(rows.length), 5)} gross ${padL(pct(mr), 10)} net ${padL(pct(mean(universe)), 10)}`);
  console.log(`  eligible     n=${padL(String(elig.length), 5)} gross ${padL(pct(mean(elig.map((r) => -r.fwd4h))), 10)} net ${padL(pct(mean(eligNet)), 10)} t=${tStat(eligNet).toFixed(2)}`);
  console.log(`  signals      n=${padL(String(sigs.length), 5)} gross ${padL(pct(mean(sigs.map((r) => -r.fwd4h))), 10)} net ${padL(pct(mean(sigNet)), 10)} t=${tStat(sigNet).toFixed(2)}`);
  if (sigs.length) {
    console.log(`  signal hit   ${pct(sigNet.filter((v) => v > 0).length / sigNet.length)} net-positive · avg MAE ${pct(mean(sigs.map((r) => r.mae4h)))} · avg MFE ${pct(mean(sigs.map((r) => r.mfe4h)))}`);
  }
  console.log(`  cost drag    ${pct(COST)} vs universe gross ${pct(mr)} → net-of-cost universe is ${pct(mean(universe))}`);

  // ── component IC (does each input rank outcomes?) ─────────────────────────
  console.log("\n── COMPONENT EDGE (IC vs SHORT net 4h · decile top−bottom) ──");
  const comps: Array<[string, (r: Row) => number]> = [
    ["imbalance", (r) => r.imb],
    ["flowBias", (r) => r.flow],
    ["scoreShort", (r) => r.scoreShort],
    ["scoreLong", (r) => r.scoreLong],
    ["scoreDiff", (r) => r.scoreShort - r.scoreLong],
    ["emaGap", (r) => r.gap],
    ["spread", (r) => r.spread],
    ["funding", (r) => r.funding],
  ];
  console.log(`  ${padR("component", 12)} ${padL("IC", 9)} ${padL("decile", 10)} ${padL("t", 7)} verdict`);
  for (const [name, f] of comps) {
    const xs = rows.map(f);
    const ic = spearman(xs, universe);
    const d = decileSpread(xs, universe);
    const verdict = Math.abs(ic) < 0.02 ? "noise" : Math.abs(ic) < 0.05 ? "weak" : "informative";
    console.log(`  ${padR(name, 12)} ${padL(ic.toFixed(4), 9)} ${padL(pct(d.spread), 10)} ${padL(d.t.toFixed(2), 7)} ${verdict}`);
  }

  // ── threshold surface (now NON-degenerate) ────────────────────────────────
  const scoreGrid = [MIN_SCORE, 12, 16, 20, 25, 30, 35];
  const diffGrid = [MIN_GAP, 4, 8, 12, 16, 24];
  console.log("\n── THRESHOLD SURFACE — net 4h by (scoreShort ≥ S, diff ≥ D) · cell = net / n ──");
  console.log(`  ${padR("score↓ diff→", 13)} ${diffGrid.map((d) => padR(String(d), 15)).join("")}`);
  const cells: Array<{ s: number; d: number; net: number; count: number }> = [];
  for (const s of scoreGrid) {
    const line = diffGrid
      .map((d) => {
        const sub = rows.filter((r) => r.scoreShort >= s && r.scoreShort - r.scoreLong >= d);
        if (sub.length < 10) return padR("·", 15);
        const cellNet = mean(sub.map((r) => net(r)));
        cells.push({ s, d, net: cellNet, count: sub.length });
        return padR(`${pct(cellNet)}/${sub.length}`, 15);
      })
      .join("");
    console.log(`  ${padR(String(s), 13)} ${line}`);
  }
  const best = cells.slice().sort((a, b) => b.net - a.net)[0];
  const shipped = cells.find((c) => c.s === MIN_SCORE && c.d === MIN_GAP);
  if (best) console.log(`  best populated: score≥${best.s} diff≥${best.d} net ${pct(best.net)} n=${best.count}`);
  console.log(`  shipped (≥${MIN_SCORE}, ≥${MIN_GAP}): net ${shipped ? pct(shipped.net) : "n/a"} n=${shipped?.count ?? 0}`);
  const plateau =
    best && shipped && cells.length > 3
      ? shipped.net >= best.net - 0.002
        ? "shipped region is a broad plateau, not an island"
        : "shipped region is NOT the max — do not chase the best cell (overfit)"
      : "too few populated cells to distinguish island from plateau";
  console.log(`  populated cells: ${cells.length} → ${plateau}`);

  // ── regime splits ─────────────────────────────────────────────────────────
  const atrMed = median(rows.map((r) => r.atr));
  const gapMed = median(rows.map((r) => Math.abs(r.gap)));
  const actMed = median(rows.filter((r) => r.atr > 0).map((r) => r.range / r.atr));
  const regimes: Array<{ dim: string; label: string; of: (r: Row) => boolean }> = [
    { dim: "volatility (ATR)", label: "high vol", of: (r) => r.atr >= atrMed },
    { dim: "volatility (ATR)", label: "low vol", of: (r) => r.atr < atrMed },
    { dim: "trend (|EMA gap|)", label: "trending", of: (r) => Math.abs(r.gap) >= gapMed },
    { dim: "trend (|EMA gap|)", label: "ranging", of: (r) => Math.abs(r.gap) < gapMed },
    { dim: "activity (rng/ATR)", label: "choppy", of: (r) => r.atr > 0 && r.range / r.atr >= actMed },
    { dim: "activity (rng/ATR)", label: "calm", of: (r) => r.atr > 0 && r.range / r.atr < actMed },
    { dim: "direction (24h)", label: "up", of: (r) => Number.isFinite(r.rt24) && r.rt24 > 0 },
    { dim: "direction (24h)", label: "down", of: (r) => Number.isFinite(r.rt24) && r.rt24 <= 0 },
  ];
  console.log("\n── REGIME SPLITS (eligible pool · net 4h) ──");
  console.log(`  ${padR("dimension", 18)} ${padR("bucket", 10)} ${padL("n", 6)} ${padL("gross", 10)} ${padL("net", 10)} ${padL("t", 7)} verdict`);
  for (const g of regimes) {
    const sub = elig.filter(g.of);
    const e = sub.map((r) => net(r));
    const verdict = sub.length < 20 ? "n/a (thin)" : mean(e) > 0 && tStat(e) > 2 ? "positive" : mean(e) > 0 ? "weak+" : "negative";
    console.log(
      `  ${padR(g.dim, 18)} ${padR(g.label, 10)} ${padL(String(sub.length), 6)} ${padL(pct(mean(sub.map((r) => -r.fwd4h))), 10)} ${padL(pct(mean(e)), 10)} ${padL(tStat(e).toFixed(2), 7)} ${verdict}`,
    );
  }
  const fits = elig.filter((r) => Number.isFinite(r.rt24));
  const up = fits.filter((r) => r.rt24 > 0).map((r) => net(r));
  const down = fits.filter((r) => r.rt24 <= 0).map((r) => net(r));
  if (up.length && down.length) console.log(`\n  up−down net spread: ${pct(mean(up) - mean(down))}`);

  // ── chronological stability ───────────────────────────────────────────────
  console.log("\n── CHRONOLOGICAL STABILITY (eligible pool) ──");
  const sorted = rows.slice().sort((a, b) => a.t - b.t);
  const cut = Math.floor(sorted.length / 2);
  for (const [label, part] of [
    ["1st half", sorted.slice(0, cut)],
    ["2nd half", sorted.slice(cut)],
  ] as Array<[string, Row[]]>) {
    const e = part.filter(eligible).map((r) => net(r));
    const s = part.filter((r) => r.signal).map((r) => net(r));
    console.log(`  ${padR(label, 9)} eligible n=${padL(String(e.length), 5)} net ${padL(pct(mean(e)), 10)} t=${tStat(e).toFixed(2)} | signals n=${padL(String(s.length), 4)} net ${padL(pct(mean(s)), 10)}`);
  }
  const byDay = new Map<string, Row[]>();
  for (const r of rows) {
    const k = new Date(r.t).toISOString().slice(0, 10);
    let arr = byDay.get(k);
    if (!arr) {
      arr = [];
      byDay.set(k, arr);
    }
    arr.push(r);
  }
  for (const [day, part] of [...byDay.entries()].sort()) {
    const e = part.filter(eligible).map((r) => net(r));
    const s = part.filter((r) => r.signal).length;
    console.log(`  ${day}  eligible n=${padL(String(e.length), 5)} net ${padL(pct(mean(e)), 10)} | signals ${s}`);
  }

  // ── label placebo ─────────────────────────────────────────────────────────
  const rand = mulberry32(20260911);
  const k = sigs.length;
  const realSig = mean(sigNet);
  const placebos: number[] = [];
  const flagIdx: number[] = rows.map((r) => (r.signal ? 1 : 0));
  for (let it = 0; it < 5000; it++) {
    const perm = flagIdx.slice();
    for (let i = perm.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [perm[i], perm[j]] = [perm[j], perm[i]];
    }
    let s = 0;
    let c = 0;
    for (let i = 0; i < perm.length; i++)
      if (perm[i]) {
        s += universe[i];
        c++;
      }
    placebos.push(s / Math.max(c, 1));
  }
  placebos.sort((a, b) => a - b);
  const share = k === 0 ? 1 : placebos.filter((v) => v >= realSig).length / placebos.length;
  console.log("\n── LABEL PLACEBO — permute the entry flag, same count (5000×) ──");
  console.log(`  real signals net       : ${pct(realSig)} (n=${k})`);
  console.log(`  placebo mean           : ${pct(mean(placebos))}`);
  console.log(`  placebo 5%–95%         : ${pct(placebos[Math.floor(placebos.length * 0.05)])} … ${pct(placebos[Math.floor(placebos.length * 0.95)])}`);
  console.log(`  share of placebos ≥ real: ${(share * 100).toFixed(1)}% → ${share <= 0.05 ? "flag carries timing info" : "flag is NO BETTER than a random placement of the same count"}`);

  // ── concentration ─────────────────────────────────────────────────────────
  console.log("\n── CONCENTRATION — eligible-pool net by pair ──");
  const perPair = pairs
    .map((p) => {
      const sub = elig.filter((r) => r.pair === p);
      return { p, n: sub.length, net: mean(sub.map((r) => net(r))), gross: mean(sub.map((r) => -r.fwd4h)) };
    })
    .sort((a, b) => b.net - a.net);
  for (const x of perPair)
    console.log(`  ${padR(x.p, 8)} n=${padL(String(x.n), 5)} gross ${padL(pct(x.gross), 10)} net ${padL(pct(x.net), 10)}`);
  const positives = perPair.filter((x) => x.net > 0).length;
  console.log(`  pairs positive: ${positives}/${perPair.length} → ${positives > perPair.length / 2 ? "BROAD" : "CONCENTRATED"}`);

  // ── verdict ───────────────────────────────────────────────────────────────
  const ci = 1.96 * (std(sigNet) / Math.sqrt(Math.max(sigNet.length, 1)));
  const strong = mean(sigNet) > 0 && tStat(sigNet) > 2 && share <= 0.05;
  const proven = strong && k >= 100 && pairs.length >= 10 && spanDays >= 30;
  console.log("\n═══════════════════════════════════════════════════════════════════════");
  console.log("  VERDICT — full entry function, real microstructure");
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log(`  window            : ${spanDays.toFixed(2)} days · ${pairs.length} pair(s) — archive-limited, ONE regime sample`);
  console.log(`  qualified signals : net ${pct(realSig)} ± ${pct(ci)} (95% CI), n=${k}, t=${tStat(sigNet).toFixed(2)}`);
  console.log(`  eligible pool     : net ${pct(mean(eligNet))} ± ${pct(1.96 * (std(eligNet) / Math.sqrt(Math.max(eligNet.length, 1))))}, n=${elig.length}, t=${tStat(eligNet).toFixed(2)}`);
  console.log(
    `  → ${proven ? "PASSES: net-positive, t>2, placebo-beating on a wide sample." : strong ? "Net-positive and placebo-beating ON THIS WINDOW, but the sample is far too narrow (few days, " + pairs.length + " pair(s)) to call a durable edge. Treat as provisional." : "FAILS / INCONCLUSIVE: net-of-cost expectancy ≤ 0, weak t, or the placebo is not beaten. Do NOT trade this as a proven edge."}`,
  );
  console.log("  Reminder: this validates the SHIPPED entry only on the retained");
  console.log("  archive window; re-run as the archive grows to add regime coverage.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
