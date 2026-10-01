#!/usr/bin/env bun
/**
 * MIN-SCORE FORENSICS (2026-10-01).
 *
 * THE QUESTION (operator, verbatim): "What if we adjust the scoring. We will
 * make a minimum score for entering a trade. Check all the scores of the lost
 * trades and what are their scores. Let's see if we can dig something useful."
 *
 * WHAT THIS READS. The two REAL books, from the production deployment:
 *   - layer2 paper  (paperTrading.getAllTradesRaw, book "layer2")
 *   - live          (liveEngine.getLiveTradesRaw)
 * For every CLOSED row it extracts the entry-side DECISION SCORE the engine
 * recorded at entry — longScore for LONG rows, shortScore for SHORT rows —
 * and pairs it with the row's realized R. Missing readings stay missing:
 * live only carries these fields from 2026-09-23 (paper-parity block in the
 * schema), so earlier live rows are counted in coverage and excluded from
 * the analysis, never imputed.
 *
 * WHAT IT ANSWERS.
 *   1. coverage — how many closed rows carry score + realized R;
 *   2. the losers' scores — winner vs loser score stats and an exhaustive
 *      score-bucket table (n, W/L, net R, WR, R/t per bucket);
 *   3. the FLOOR SWEEP — for each candidate minimum score: trades kept,
 *      net R kept, net R of the refused pile, day-paired t of
 *      (filtered − actual) daily net R, and a chronological H1/H2 split;
 *   4. worst-trade spot check — the ten deepest losses and their scores.
 *
 * Output: console report + data/lab/min-score-forensics.json (every row).
 *
 * Usage:
 *   CONVEX_URL=https://<deployment>.convex.cloud bun run lab:minscore
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

type Side = "LONG" | "SHORT";

interface RawTrade {
  coin?: string;
  type?: string;
  side?: string;
  book?: string;
  status?: string;
  entryTime?: number;
  exitTime?: number;
  realizedR?: number;
  longScore?: number;
  shortScore?: number;
}

interface Row {
  book: "layer2" | "live";
  coin: string;
  side: Side;
  score: number | null;
  r: number | null;
  entryTime: number;
}

const FLOORS = [0, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28];
const BUCKETS: Array<[string, number, number]> = [
  ["< 0", -Infinity, 0],
  ["0–4", 0, 4],
  ["4–8", 4, 8],
  ["8–12", 8, 12],
  ["12–16", 12, 16],
  ["16–20", 16, 20],
  ["20–24", 20, 24],
  ["24–28", 24, 28],
  ["28–32", 28, 32],
  ["32–36", 32, 36],
  ["36–40", 36, 40],
  ["40–44", 40, 44],
  ["44+   ", 44, Infinity],
];

const fmtR = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
const pct = (v: number) => `${Math.round(v * 100)}%`;
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function stats(xs: number[]) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))];
  return {
    n: s.length,
    mean: s.reduce((a, b) => a + b, 0) / s.length,
    med: q(0.5),
    p25: q(0.25),
    p75: q(0.75),
  };
}

/** Two-sided paired t over per-day diffs (filtered − actual daily net R). */
function pairedT(diffs: number[]) {
  const n = diffs.length;
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const ss = diffs.reduce((a, b) => a + (b - mean) ** 2, 0);
  const sd = Math.sqrt(ss / Math.max(1, n - 1));
  return { mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0, n };
}

function normalize(raw: RawTrade[], book: "layer2" | "live"): Row[] {
  const out: Row[] = [];
  for (const t of raw) {
    if (t.status !== "closed") continue;
    if (book === "layer2" && (t.book ?? "") !== "layer2") continue;
    const side = String(t.type ?? t.side ?? "").toUpperCase();
    if (side !== "LONG" && side !== "SHORT") continue;
    const entryTime = t.entryTime;
    if (entryTime == null) continue;
    const rawScore = side === "LONG" ? t.longScore : t.shortScore;
    const rawR = t.realizedR;
    out.push({
      book,
      coin: t.coin ?? "?",
      side: side as Side,
      score: rawScore != null && Number.isFinite(rawScore) ? rawScore : null,
      r: rawR != null && Number.isFinite(rawR) ? rawR : null,
      entryTime,
    });
  }
  return out;
}

function summarize(rows: Row[]) {
  const res = rows.filter((x) => x.r != null) as Array<Row & { r: number }>;
  if (res.length === 0) return null;
  const net = res.reduce((a, x) => a + x.r, 0);
  const wins = res.filter((x) => x.r > 0).length;
  return { n: res.length, net, wr: wins / res.length, rT: net / res.length };
}

function rowsLine(
  label: string,
  rows: Array<Row & { r: number }>,
  dayDiffs?: number[],
): string {
  const s = summarize(rows)!;
  const tail =
    dayDiffs && dayDiffs.length > 0
      ? (() => {
          const { t, n } = pairedT(dayDiffs);
          return ` · day-t ${t >= 0 ? "+" : ""}${t.toFixed(2)} (${n}d)`;
        })()
      : "";
  return (
    `${label.padEnd(22)} n=${String(s.n).padStart(3)} · net ${fmtR(s.net).padStart(7)}R · ` +
    `WR ${String(Math.round(s.wr * 100)).padStart(2)}% · R/t ${(s.rT >= 0 ? "+" : "") + s.rT.toFixed(2)}${tail}`
  );
}

async function main() {
  const url = process.env.CONVEX_URL ?? process.env.VITE_CONVEX_URL;
  if (!url) {
    console.error("no CONVEX_URL / VITE_CONVEX_URL in env");
    process.exit(1);
  }
  const client = new ConvexHttpClient(url);

  const paper = (await client.query(api.paperTrading.getAllTradesRaw, {})) as unknown as RawTrade[];
  const live = (await client.query(api.liveEngine.getLiveTradesRaw, {})) as unknown as RawTrade[];
  const rows = [...normalize(paper, "layer2"), ...normalize(live, "live")];

  // ── coverage ────────────────────────────────────────────────────────────
  console.log(`deployment: ${url}`);
  console.log("── COVERAGE (closed rows only) ──");
  const cov = (name: string, rs: Row[]) => {
    const scored = rs.filter((x) => x.score != null).length;
    const resolved = rs.filter((x) => x.r != null).length;
    const both = rs.filter((x) => x.score != null && x.r != null).length;
    console.log(
      `  ${name.padEnd(8)} closed=${String(rs.length).padStart(4)} · score=${String(scored).padStart(4)} · ` +
        `R=${String(resolved).padStart(4)} · score+R (analysis set)=${both}`,
    );
  };
  cov("layer2", rows.filter((x) => x.book === "layer2"));
  cov("live", rows.filter((x) => x.book === "live"));
  cov("ALL", rows);

  const analysis = rows.filter(
    (x): x is Row & { score: number; r: number } => x.score != null && x.r != null,
  );
  if (analysis.length === 0) {
    console.log("no rows carry both score and realizedR — nothing to analyze");
    return;
  }
  const base = summarize(analysis)!;
  console.log(`\n── BASELINE (analysis set) ──\n  ${rowsLine("book as-is", analysis)}`);

  // ── winner / loser score stats ──────────────────────────────────────────
  const winners = analysis.filter((x) => x.r > 0);
  const losers = analysis.filter((x) => x.r <= 0);
  // Rank-based AUC: P(random winner scores higher than random loser), ties 0.5.
  let gt = 0;
  let eq = 0;
  for (const w of winners) {
    for (const l of losers) {
      if (w.score > l.score) gt++;
      else if (w.score === l.score) eq++;
    }
  }
  const auc = (gt + eq / 2) / (winners.length * losers.length);
  console.log("\n── SCORE STATS (entry-side score) ──");
  console.log(`  score→win AUC ${auc.toFixed(3)} (0.5 = no separation)`);
  for (const [name, set] of [
    ["winners", winners],
    ["losers", losers],
  ] as const) {
    const s = stats(set.map((x) => x.score))!;
    const r = stats(set.map((x) => x.r))!;
    console.log(
      `  ${name.padEnd(8)} n=${String(s.n).padStart(3)} · score mean ${s.mean.toFixed(1)} · ` +
        `med ${s.med.toFixed(1)} · p25 ${s.p25.toFixed(1)} · p75 ${s.p75.toFixed(1)} · ` +
        `R mean ${r.mean.toFixed(2)}`,
    );
  }
  for (const side of ["LONG", "SHORT"] as const) {
    const w = stats(winners.filter((x) => x.side === side).map((x) => x.score));
    const l = stats(losers.filter((x) => x.side === side).map((x) => x.score));
    if (w && l) {
      console.log(
        `  ${side.padEnd(6)} winners n=${w.n} med ${w.med.toFixed(1)} · losers n=${l.n} med ${l.med.toFixed(1)}`,
      );
    }
  }

  // ── exhaustive score buckets ────────────────────────────────────────────
  console.log("\n── SCORE BUCKETS (all closed scored trades) ──");
  console.log(
    `  ${"bucket".padEnd(8)} ${"n".padStart(4)} ${"W/L".padStart(7)} ${"netR".padStart(8)} ${"WR".padStart(4)} ${"R/t".padStart(6)}`,
  );
  const bucketRows: Array<{ bucket: string; n: number; wins: number; losses: number; net: number; wr: number; rT: number }> = [];
  for (const [label, lo, hi] of BUCKETS) {
    const set = analysis.filter((x) => x.score >= lo && x.score < hi);
    const s = summarize(set);
    const w = set.filter((x) => x.r > 0).length;
    if (!s) {
      console.log(`  ${label.padEnd(8)} ${String(set.length).padStart(4)} (no resolved R)`);
      continue;
    }
    bucketRows.push({ bucket: label, n: s.n, wins: w, losses: s.n - w, net: s.net, wr: s.wr, rT: s.rT });
    console.log(
      `  ${label.padEnd(8)} ${String(s.n).padStart(4)} ${`${w}/${s.n - w}`.padStart(7)} ` +
        `${fmtR(s.net).padStart(8)} ${String(Math.round(s.wr * 100)).padStart(3)}% ${(s.rT >= 0 ? "+" : "") + s.rT.toFixed(2)}`,
    );
  }

  // ── floor sweep ─────────────────────────────────────────────────────────
  const times = analysis.map((x) => x.entryTime).sort((a, b) => a - b);
  const mid = times[Math.floor(times.length / 2)];
  const daysAll = [...new Set(analysis.map((x) => dayKey(x.entryTime)))];
  const firstDay = new Date(daysAll[0] + "T00:00:00Z").getTime();
  const lastDay = new Date(daysAll[daysAll.length - 1] + "T00:00:00Z").getTime();
  const windowDays: string[] = [];
  for (let d = firstDay; d <= lastDay; d += 86_400_000) {
    windowDays.push(new Date(d).toISOString().slice(0, 10));
  }

  console.log("\n── FLOOR SWEEP (keep score ≥ t) ──");
  console.log(
    `  ${"t".padStart(4)} ${"kept".padStart(5)} ${"keep%".padStart(6)} ${"net kept".padStart(9)} ` +
      `${"refused".padStart(8)} ${"ref netR".padStart(9)} ${"diff".padStart(7)} ${"day-t".padStart(7)} ` +
      `${"H1 net".padStart(7)} ${"H2 net".padStart(7)}`,
  );
  const sweepRows: Array<Record<string, number | string | null>> = [];
  for (const t of FLOORS) {
    const kept = analysis.filter((x) => x.score >= t);
    const refused = analysis.filter((x) => x.score < t);
    const s = summarize(kept);
    const netRefused = refused.reduce((a, x) => a + x.r, 0);
    const diff = -(netRefused); // net kept − net all
    // Paired over ALL days in the window: a day with no refusals contributes
    // diff 0 (the filter changed nothing that day).
    const perDay = windowDays.map(
      (d) => -refused.filter((x) => dayKey(x.entryTime) === d).reduce((a, x) => a + x.r, 0),
    );
    const dt = perDay.length >= 2 ? pairedT(perDay) : null;
    const h1 = summarize(kept.filter((x) => x.entryTime < mid))?.net ?? 0;
    const h2 = summarize(kept.filter((x) => x.entryTime >= mid))?.net ?? 0;
    console.log(
      `  ${String(t).padStart(4)} ${String(s?.n ?? 0).padStart(5)} ${pct((s?.n ?? 0) / analysis.length).padStart(6)} ` +
        `${(s ? fmtR(s.net) : "—").padStart(9)} ${String(refused.length).padStart(8)} ${fmtR(netRefused).padStart(9)} ` +
        `${(diff >= 0 ? "+" : "") + diff.toFixed(1)}`.padStart(8) +
        ` ${(dt ? (dt.t >= 0 ? "+" : "") + dt.t.toFixed(2) : "—").padStart(7)} ` +
        `${fmtR(h1).padStart(7)} ${fmtR(h2).padStart(7)}`,
    );
    sweepRows.push({
      t,
      kept: s?.n ?? 0,
      keepPct: (s?.n ?? 0) / analysis.length,
      netKept: s?.net ?? 0,
      refused: refused.length,
      netRefused,
      diff,
      dayT: dt?.t ?? null,
      days: dt?.n ?? 0,
      h1Net: h1,
      h2Net: h2,
    });
  }

  // ── per-side sweep (the floor applies to both sides) ────────────────────
  console.log("\n── PER-SIDE FLOOR SWEEP (net kept R) ──");
  console.log(
    `  ${"t".padStart(4)} ${"LONG n".padStart(7)} ${"LONG net".padStart(9)} ${"SHORT n".padStart(8)} ${"SHORT net".padStart(10)}`,
  );
  for (const t of FLOORS) {
    const l = summarize(analysis.filter((x) => x.side === "LONG" && x.score >= t));
    const s = summarize(analysis.filter((x) => x.side === "SHORT" && x.score >= t));
    console.log(
      `  ${String(t).padStart(4)} ${String(l?.n ?? 0).padStart(7)} ${(l ? fmtR(l.net) : "—").padStart(9)} ` +
        `${String(s?.n ?? 0).padStart(8)} ${(s ? fmtR(s.net) : "—").padStart(10)}`,
    );
  }

  // ── worst trades ────────────────────────────────────────────────────────
  console.log("\n── WORST 10 TRADES (by realized R) ──");
  const worst = [...analysis].sort((a, b) => a.r - b.r).slice(0, 10);
  console.log(`  ${"coin".padEnd(8)} ${"book".padEnd(8)} ${"side".padEnd(6)} ${"score".padStart(6)} ${"R".padStart(7)}`);
  for (const x of worst) {
    console.log(
      `  ${x.coin.padEnd(8)} ${x.book.padEnd(8)} ${x.side.padEnd(6)} ${x.score.toFixed(1).padStart(6)} ${x.r.toFixed(2).padStart(7)}`,
    );
  }

  // ── live config anchor ──────────────────────────────────────────────────
  console.log("\n── CURRENT CONFIG (minScore anchor) ──");
  for (const book of ["paper", "live"] as const) {
    try {
      const cfg = (await client.query(api.strategyEngine.getConfig, { book })) as unknown as {
        minScore?: number;
        minGap?: number;
      };
      console.log(`  ${book.padEnd(6)} minScore=${cfg.minScore ?? "?"} minGap=${cfg.minGap ?? "?"}`);
    } catch (e) {
      console.log(`  ${book.padEnd(6)} config read failed: ${(e as Error).message}`);
    }
  }

  const out = {
    runAt: new Date().toISOString(),
    url,
    coverage: {
      layer2: rows.filter((x) => x.book === "layer2").length,
      live: rows.filter((x) => x.book === "live").length,
      analysis: analysis.length,
    },
    baseline: base,
    winnerScoreStats: stats(winners.map((x) => x.score)),
    loserScoreStats: stats(losers.map((x) => x.score)),
    buckets: bucketRows,
    sweep: sweepRows,
    worst: worst.map((x) => ({ ...x })),
    rows: analysis.map((x) => ({
      book: x.book,
      coin: x.coin,
      side: x.side,
      score: x.score,
      r: x.r,
      entryTime: x.entryTime,
      day: dayKey(x.entryTime),
    })),
  };
  const file = path.resolve("data/lab/min-score-forensics.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`\nraw rows + tables → ${file}`);
  console.log("NOTE: refusal rows are the same closed trades the books really took — this is a" +
    " within-window filter counterfactual on realized R, not a fresh backtest.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
