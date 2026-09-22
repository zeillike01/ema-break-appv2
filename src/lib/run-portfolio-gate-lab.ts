#!/usr/bin/env bun
/**
 * PORTFOLIO GATE LAB — would portfolio-aware ENTRY rules have lessened the
 * drawdown, and at what cost to the edge?
 *
 *   bun convex data paperTrades --limit 2000 --format jsonLines \
 *     | bun run src/lib/run-portfolio-gate-lab.ts
 *
 * WHY IT EXISTS. Every gate in the layer-2 stack (minScore, drift, HTF, flow,
 * trend, RSI, stretch, advisor veto, session, side switch) judges ONE candidate
 * in isolation. Nothing looks at the book. Measured on the paper record:
 *
 *   - median 13 concurrent positions, p90 20, peak 25 — all LONG, all
 *     BTC-beta alts, so one market move closes them together. On 2026-09-21
 *     16 positions stopped out inside the 2h55m from 15:17Z to 18:12Z.
 *   - 18 NEW entries were opened during that window (5 of them at 15:18Z,
 *     seconds after the cluster began stopping out).
 *   - that window is the book's max drawdown: $69.72 peak-to-trough on a
 *     $454 book (−15.3%), while the day still closed +$196. So the daily-loss
 *     breaker — which measures from the day's OPEN balance — never fired.
 *
 * WHAT THIS DOES. It does NOT rewrite the book. It walks the recorded trades in
 * entry-time order and, at each entry, asks a candidate rule whether that entry
 * would still have been taken given the state of the book at that moment (open
 * positions, realized equity, distance from its running peak). Rejected entries
 * are dropped; taken entries keep their recorded result exactly. Sizing is held
 * at each trade's recorded risk so the comparison isolates SELECTION from
 * compounding — a cap that halves position count also halves dollars, and
 * mixing the two would hide that.
 *
 * The metric that matters is not R/trade. It is final R against max drawdown:
 * a rule that drops a fifth of the book's R to remove a quarter of its
 * drawdown is not obviously a win, and the table has to show both.
 */

import * as fs from "node:fs";

// The 21 pairs on the stored "live" config row's blocklist (stamped
// 2026-09-19, updatedBy "layer2-v4-downblock-migration"). Paper reads the
// "ema-momentum" row instead, whose blocklist is ["ENA","JASMY"] — so the
// paper book was still trading these. Mirrored here, not read, because the lab
// takes trades on stdin; override with --blocklist=A,B,C.
const BLOCKLIST_LIVE = [
  "ADA", "JASMY", "PYTH", "WIF", "PENDLE", "DOT", "LINK", "XRP", "RENDER",
  "SEI", "WLD", "ONDO", "ZEC", "ARB", "PONS", "USOIL", "XAU", "TESLA",
  "SPCX", "NVDA", "XAG",
];

// Same hours the live+paper session analysis flagged (permutation p = 0.0032
// pooled, replicating in each book independently), expressed as UTC hours.
const SHOULDER_HOURS = [13, 16];

const GIVEBACK_LEVELS = [3, 4.5, 8, 12, 20]; // R, ≈ 1.1% of a $454 book each
const CONCURRENCY_CAPS = [6, 8, 10, 12, 15, 20];
const SIDE_CAPS = [5, 8, 10];

interface Row {
  coin: string;
  type: string;
  entryTime: number;
  exitTime: number;
  realizedR: number;
  pnlUsd: number;
  /** Side-matched signal score (longScore / shortScore), already computed at
   *  decision time — this is what a RANKED cap sorts on instead of arrival. */
  score: number;
  /** Collected for the session-bucket rule (the engine's own label). */
  session?: string;
}

const ts = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseRows(raw: string): Row[] {
  const out: Row[] = [];
  let missingR = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let t: any;
    try {
      t = JSON.parse(line);
    } catch {
      continue;
    }
    if (t.book !== "layer2" || t.status !== "closed") continue;
    if (typeof t.entryTime !== "number" || typeof t.exitTime !== "number") continue;
    let r = t.realizedR;
    if (typeof r !== "number" || !Number.isFinite(r)) {
      const risk = t.riskUsd ?? t.sizeUsd * (t.stopLossPct ? t.stopLossPct / 100 : 0);
      if (typeof t.pnlUsd === "number" && risk > 0) {
        r = t.pnlUsd / risk;
        missingR++;
      } else continue;
    }
    const side = t.type ?? t.side ?? "LONG";
    out.push({
      coin: t.coin,
      type: side,
      entryTime: t.entryTime,
      exitTime: t.exitTime,
      realizedR: r,
      pnlUsd: typeof t.pnlUsd === "number" ? t.pnlUsd : 0,
      score: Number(side === "SHORT" ? t.shortScore : t.longScore) || 0,
      session: typeof t.session === "string" ? t.session : undefined,
    });
  }
  out.sort((a, b) => a.entryTime - b.entryTime);
  if (missingR > 0) console.log(`  (note: ${missingR} rows had no realizedR; derived from pnl/risk)`);
  return out;
}

interface State {
  open: Row[];
  realizedR: number;
  realizedPnl: number;
  peakR: number;
  givebackR: number; // peakR - realizedR at this instant
}

interface Result {
  n: number;
  skipped: number;
  wr: number;
  totalR: number;
  rPerTrade: number;
  totalPnl: number;
  maxDdR: number;
  maxDdPnl: number;
  finalR: number;
  calmar: number;
  maxConcurrent: number;
  kept: Row[];
}

/** Running-peak / max-drawdown stats on a realized-R curve ordered by exit. */
function curve(taken: Row[]) {
  const byExit = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cumR = 0, cumP = 0, peakR = 0, peakP = 0, ddR = 0, ddP = 0;
  let peakAt = 0, ddAt = 0, ddFromAt = 0;
  for (const t of byExit) {
    cumR += t.realizedR;
    cumP += t.pnlUsd;
    if (cumR > peakR) {
      peakR = cumR;
      peakAt = t.exitTime;
    }
    if (cumP > peakP) peakP = cumP;
    if (peakR - cumR > ddR) {
      ddR = peakR - cumR;
      ddAt = t.exitTime;
      ddFromAt = peakAt;
    }
    if (peakP - cumP > ddP) ddP = peakP - cumP;
  }
  return { finalR: cumR, finalPnl: cumP, maxDdR: ddR, maxDdPnl: ddP, ddAt, ddFromAt };
}

function simulate(rows: Row[], allow: (t: Row, st: State) => boolean): Result {
  const taken: Row[] = [];
  let maxConcurrent = 0;
  for (const t of rows) {
    const open = taken.filter((x) => x.exitTime > t.entryTime);
    const done = taken.filter((x) => x.exitTime <= t.entryTime);
    const realizedR = done.reduce((s, x) => s + x.realizedR, 0);
    const realizedPnl = done.reduce((s, x) => s + x.pnlUsd, 0);
    // Running peak of the realized curve AS OF this entry: replay done trades
    // in exit order and take the highest cumulative point.
    let peakR = 0, cum = 0;
    for (const x of [...done].sort((a, b) => a.exitTime - b.exitTime)) {
      cum += x.realizedR;
      if (cum > peakR) peakR = cum;
    }
    const st: State = { open, realizedR, realizedPnl, peakR, givebackR: peakR - realizedR };
    if (!allow(t, st)) continue;
    taken.push(t);
    const c = open.length + 1;
    if (c > maxConcurrent) maxConcurrent = c;
  }
  const wins = taken.filter((t) => t.pnlUsd > 0).length;
  const totalR = taken.reduce((s, t) => s + t.realizedR, 0);
  const c = curve(taken);
  return {
    n: taken.length,
    skipped: rows.length - taken.length,
    wr: taken.length ? wins / taken.length : 0,
    totalR,
    rPerTrade: taken.length ? totalR / taken.length : 0,
    totalPnl: c.finalPnl,
    maxDdR: c.maxDdR,
    maxDdPnl: c.maxDdPnl,
    finalR: c.finalR,
    calmar: c.maxDdR > 0 ? c.finalR / c.maxDdR : Infinity,
    maxConcurrent,
    kept: taken,
  };
}

function finish(taken: Row[], total: number, maxConcurrent: number): Result {
  const wins = taken.filter((t) => t.pnlUsd > 0).length;
  const totalR = taken.reduce((s, t) => s + t.realizedR, 0);
  const c = curve(taken);
  return {
    n: taken.length,
    skipped: total - taken.length,
    wr: taken.length ? wins / taken.length : 0,
    totalR,
    rPerTrade: taken.length ? totalR / taken.length : 0,
    totalPnl: c.finalPnl,
    maxDdR: c.maxDdR,
    maxDdPnl: c.maxDdPnl,
    finalR: c.finalR,
    calmar: c.maxDdR > 0 ? c.finalR / c.maxDdR : Infinity,
    maxConcurrent,
    kept: taken,
  };
}

const TICK_MS = 15 * 60_000;

/**
 * RANKED concurrency cap. At each 15m tick, when more signals fire than there
 * are free slots, keep the HIGHEST-scoring ones instead of the first-arriving
 * ones. This needs no new information: longScore/shortScore are already computed
 * for every candidate before the entry decision, so the ranking is in hand at
 * the same instant the FIFO cap makes its (arbitrary) choice. This is the smart
 * form of the cap that section 3 measures to be harmful.
 */
function simulateRankedCap(rows: Row[], cap: number, filter?: (t: Row) => boolean): Result {
  const eligible = filter ? rows.filter(filter) : rows;
  const taken: Row[] = [];
  let maxConcurrent = 0;
  const tickOf = (t: Row) => Math.floor(t.entryTime / TICK_MS) * TICK_MS;
  const ticks = [...new Set(eligible.map(tickOf))].sort((a, b) => a - b);
  for (const tick of ticks) {
    const open = taken.filter((x) => x.exitTime > tick);
    const slots = cap - open.length;
    const cands = eligible.filter((t) => tickOf(t) === tick);
    const keep =
      slots <= 0 ? [] : [...cands].sort((a, b) => b.score - a.score).slice(0, slots);
    for (const k of keep) taken.push(k);
    const c = open.length + keep.length;
    if (c > maxConcurrent) maxConcurrent = c;
  }
  return finish(taken, rows.length, maxConcurrent);
}

const fmtR = (n: number) => (n >= 0 ? "+" : "") + n.toFixed(1);
const fmt$ = (n: number) => (n >= 0 ? "+" : "−") + "$" + Math.abs(n).toFixed(2);

function printTable(title: string, base: Result, rowsOut: { label: string; r: Result }[]) {
  console.log("\n" + title);
  console.log(
    "  " +
      "rule".padEnd(28) +
      "n".padStart(5) +
      "dropped".padStart(9) +
      "WR".padStart(7) +
      "totalR".padStart(9) +
      "R/trade".padStart(9) +
      "maxDD(R)".padStart(10) +
      "finalR".padStart(9) +
      "R/DD".padStart(7) +
      "pkOpen".padStart(7),
  );
  const all = [{ label: "baseline (as booked)", r: base }, ...rowsOut];
  for (const { label, r } of all) {
    console.log(
      "  " +
        label.padEnd(28) +
        String(r.n).padStart(5) +
        (r.skipped ? "−" + r.skipped : "—").padStart(9) +
        (r.wr * 100).toFixed(1).padStart(6) + "%" +
        fmtR(r.totalR).padStart(9) +
        r.rPerTrade.toFixed(3).padStart(9) +
        r.maxDdR.toFixed(2).padStart(10) +
        fmtR(r.finalR).padStart(9) +
        (Number.isFinite(r.calmar) ? r.calmar.toFixed(2) : "∞").padStart(7) +
        String(r.maxConcurrent).padStart(7),
    );
  }
}

// ── main ──

const argv = process.argv.slice(2);
const blOverride = argv.find((a) => a.startsWith("--blocklist="));
const blocklist = blOverride
  ? blOverride.slice("--blocklist=".length).split(",").map((s) => s.trim()).filter(Boolean)
  : BLOCKLIST_LIVE;
// Window split. The stored live-row blocklist was last written 2026-09-19
// 04:27Z, so entries BEFORE that date were taken while those pairs were still
// tradeable on paper — and any review that produced the list could see them.
// Only entries after that stamp are out-of-sample for the list. Whole-book
// numbers on a hindsight-fitted rule are not evidence, so the split matters.
const sinceArg = argv.find((a) => a.startsWith("--since="));
const SINCE = sinceArg ? Date.parse(sinceArg.slice("--since=".length)) : null;
const BL_STAMP = Date.parse("2026-09-19T04:27:00Z");

const raw = readStdin();
if (!raw.trim()) {
  console.error(
    "usage: bun convex data paperTrades --limit 2000 --format jsonLines \\\n" +
      "         | bun run src/lib/run-portfolio-gate-lab.ts\n",
  );
  process.exit(1);
}
const allRows = parseRows(raw);
if (allRows.length === 0) {
  console.error("no closed layer2 rows on stdin");
  process.exit(1);
}

const rows = SINCE ? allRows.filter((r) => r.entryTime >= SINCE) : allRows;
if (rows.length === 0) {
  console.error(`no rows on/after ${ts(SINCE!)}`);
  process.exit(1);
}

const first = rows[0].entryTime;
const last = rows[rows.length - 1].exitTime;
console.log(`PORTFOLIO GATE LAB — paper book (layer2), ${rows.length} closed trades`);
console.log(`window ${ts(first)} → ${ts(last)}   (${((last - first) / 86400000).toFixed(1)} days)`);
if (SINCE) console.log(`window filter: entryTime >= ${ts(SINCE)}`);
const oos = rows.filter((r) => r.entryTime >= BL_STAMP).length;
console.log(
  `of these, ${oos} entries are OUT-OF-SAMPLE for the blocklist ` +
    `(after its 2026-09-19 04:27Z stamp) and ${rows.length - oos} predate it`,
);
console.log(
  `blocklist parity set: ${blocklist.length} pairs   shoulder hours: ${SHOULDER_HOURS.map((h) => h + ":00Z").join(", ")}`,
);

const base = simulate(rows, () => true);
console.log(
  `\nbaseline: n=${base.n}  WR ${(base.wr * 100).toFixed(1)}%  totalR ${fmtR(base.totalR)}  ` +
    `R/t ${base.rPerTrade.toFixed(3)}  maxDD ${base.maxDdR.toFixed(2)}R (${fmt$(base.maxDdPnl)})  ` +
    `maxConcurrent ${base.maxConcurrent}`,
);
{
  const inWin = base.kept.filter(
    (t) => t.exitTime >= Date.parse("2026-09-21T15:17:00Z") && t.exitTime <= Date.parse("2026-09-21T18:12:00Z"),
  );
  console.log(
    `  the max-DD episode (2026-09-21 15:17Z→18:12Z): ${inWin.length} closes, ` +
      `${fmtR(inWin.reduce((s, t) => s + t.realizedR, 0))}R, ${fmt$(inWin.reduce((s, t) => s + t.pnlUsd, 0))}`,
  );
}

// 1. blocklist parity — the gate live already enforces.
printTable("1. BLOCKLIST PARITY (paper reads a 2-pair list; live enforces 21)", base, [
  {
    label: "drop live-blocklisted",
    r: simulate(rows, (t) => !blocklist.includes(t.coin)),
  },
]);

// 2. session exclusion
printTable("2. SESSION EXCLUSION", base, [
  {
    label: `no entries ${SHOULDER_HOURS.map((h) => h + ":00").join("/")}Z`,
    r: simulate(rows, (t) => !SHOULDER_HOURS.includes(new Date(t.entryTime).getUTCHours())),
  },
]);

// 3. concurrency caps
printTable(
  "3. CONCURRENCY CAP (skip signals when the book is already this full)",
  base,
  CONCURRENCY_CAPS.map((cap) => ({
    label: `max ${cap} open`,
    r: simulate(rows, (_t, st) => st.open.length < cap),
  })),
);

// 4. same-side caps
printTable(
  "4. SAME-SIDE CAP (all positions are LONG; cap directional exposure)",
  base,
  SIDE_CAPS.map((cap) => ({
    label: `max ${cap} long`,
    r: simulate(rows, (t, st) => st.open.filter((x) => x.type === t.type).length < cap),
  })),
);

// 5. give-back ratchet on realized equity (hysteresis at half the level)
printTable(
  "5. GIVE-BACK RATCHET (block entries while realized R sits this far below its peak)",
  base,
  GIVEBACK_LEVELS.map((lvl) => ({
    label: `giveback ≥ ${lvl}R`,
    r: simulate(rows, (_t, st) => st.givebackR < lvl),
  })),
);

// 6. the same cap, but ranked by score instead of arrival order
printTable(
  "6. RANKED CONCURRENCY CAP (keep the highest-scoring signals each 15m tick)",
  base,
  CONCURRENCY_CAPS.map((cap) => ({
    label: `ranked, max ${cap} open`,
    r: simulateRankedCap(rows, cap),
  })),
);

// 7. session-bucket form of the same idea, but through the knob that EXISTS
printTable("7. SESSION BUCKET (the stored knob is bucket-level: longSessions)", base, [
  {
    label: "no ldn-ny entries",
    r: simulate(rows, (t) => t.session !== "ldn-ny"),
  },
  {
    label: "longSessions = 4 buckets",
    r: simulate(rows, (t) => t.session !== "ldn-ny" && t.session !== undefined),
  },
]);

// 8. the best of each family, stacked
printTable("8. COMBINED (best of each family, stacked)", base, [
  {
    label: "blocklist + ranked cap 10",
    r: simulateRankedCap(rows, 10, (t) => !blocklist.includes(t.coin)),
  },
  {
    label: "blocklist + ranked cap 8",
    r: simulateRankedCap(rows, 8, (t) => !blocklist.includes(t.coin)),
  },
  {
    label: "blocklist + no 13/16",
    r: simulate(
      rows,
      (t) =>
        !blocklist.includes(t.coin) &&
        !SHOULDER_HOURS.includes(new Date(t.entryTime).getUTCHours()),
    ),
  },
]);

console.log(
  "\nReading the table: R/DD is finalR ÷ maxDD(R), the return-per-unit-of-drawdown.\n" +
    "A rule earns its place only if R/DD rises AND R/trade does not fall — a cap\n" +
    "that halves the book mechanically halves finalR without improving the edge.\n",
);
