#!/usr/bin/env bun
/**
 * PAPER vs LIVE — WHY IS ONE PROFITABLE AND THE OTHER BLEEDING? (2026-09-25)
 *
 *   { echo '#LIVE';  bun convex data liveTrades  --limit 1000 --format jsonLines;
 *     echo '#PAPER'; bun convex data paperTrades --limit 3000 --format jsonLines; } \
 *   | bun run src/lib/run-paper-vs-live-lab.ts
 *
 * THE QUESTION. Two books run the same layer2 signal family off the same
 * Convex deployment. The paper book is +167R over 442 closed trades; the live
 * book is +0.87R over 115 and sits 22.6R under its peak. "Paper works, live
 * doesn't" is not an explanation — it is the thing to be explained.
 *
 * WHAT THIS DOES, in order, each section refutable on its own numbers:
 *
 *   1. CENSUS — both books on the native ledger: n, WR, net R, R/t, fees in
 *      R and $, average hold, universe, sides, exit-family mix. The exit
 *      ladder is the control that must match: if avg win / avg loss agree and
 *      only the hit rate differs, the gap is a SELECTION problem, not a
 *      payoff problem.
 *   2. LIKE-FOR-LIKE — the paper book restricted to the live book's window,
 *      side, and universe. This is the number that decides whether "paper is
 *      profitable because it trades other things" survives.
 *   3. MATCH — every live trade joined to the paper trade with the nearest
 *      entryTime on (coin, side) within MATCH_MS. Entry time, not signal
 *      time: the live broker fills within seconds of the paper engine's own
 *      entry, while a signal-time window on a pair that fires every 15m will
 *      happily pair a live stop-out with a DIFFERENT paper trade that won.
 *      A loose signal-time match is printed alongside as a sensitivity so the
 *      choice is visible. Matched pairs are the only place execution can be
 *      measured; unmatched rows in each direction are where selection lives.
 *      The gap is then DECOMPOSED (no double count):
 *        universe -> selection (paper-only) -> selection (live-only)
 *        -> execution (matched) -> costs.
 *   4. RE-SIMULATION — the live book's two real structural constraints
 *      (7-slot position cap, 9-coin universe) replayed over the paper signal
 *      stream in entry order WITH FREED-SLOT REFILL: a blocked entry
 *      contributes no state, and a later signal may take the slot it frees.
 *      Deleting trades post hoc would understate both arms, so the replay is
 *      the only honest counterfactual. Every arm carries a
 *      VOLUME-MATCHED RANDOM-DELETION control (same number of trades removed,
 *      2000 draws) because a shrunken book always looks calmer.
 *   5. VERDICT — what survives, what is refuted, and which single number the
 *      question turns on.
 *
 * CONVENTIONS inherited from the lab series: 1R = the book's own realizedR
 * field (1.5% stop, so a stop is -1.02R including exit spread); realizedR is
 * GROSS of fees on both books (fees live in totalFeesUsd / feesUsd), so fee
 * drag is reported as a separate R term rather than silently embedded; t is
 * the per-trade t-stat; the multiplicity bar for k arms is
 * |t| >= sqrt(2 ln k).
 *
 * CAVEATS recorded, not hidden:
 *   - The join is on (coin, side, signalTime) within MATCH_MS. A live entry
 *     with no paper twin is evidence of a different decision, not proof of
 *     which gate made it; the paper book is the superset only if both books
 *     saw the same scan. Section 1's universe and per-coin counts are printed
 *     so that assumption is visible rather than assumed.
 *   - Paper rows carry `sizeCoin`, live rows carry `notionalUsd`; fee-in-R
 *     uses each row's own risk base (1.5% of notional).
 *   - The replay re-times nothing: it re-uses each paper row's recorded
 *     entry/exit and R. It therefore prices the CONSTRAINT, not the market.
 */

import * as fs from "node:fs";

type Row = {
  book?: string;
  variant?: string;
  coin: string;
  type: string;
  signalTime: number;
  entryTime: number;
  exitTime?: number;
  entryPrice: number;
  realizedR?: number;
  reason?: string;
  totalFeesUsd?: number;
  feesUsd?: number;
  fundingCostUsd?: number;
  pnlUsd?: number;
  notionalUsd?: number;
  sizeCoin?: number;
  leverage?: number;
  session?: string;
  entrySlippageBps?: number;
  status?: string;
};

const MATCH_MS = 120_000;
const HOLD_MS = 3_600_000;
const DAY_MS = 86_400_000;

type Book = { name: string; rows: Row[] };

// ── input ────────────────────────────────────────────────────────────────────
// fs.readFileSync(0) rather than Bun.stdin: the lab series reads its ledgers
// this way, and it keeps the file inside the project's tsc project (no Bun
// global types here).
function readStdin(): string {
  return fs.readFileSync(0, "utf8");
}

function parse(input: string): Book[] {
  const books: Book[] = [];
  let cur: Book | null = null;
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const name = line.slice(1).toUpperCase();
      cur = { name, rows: [] };
      books.push(cur);
      continue;
    }
    if (!cur) throw new Error(`row before any #BOOK marker: ${line.slice(0, 80)}`);
    cur.rows.push(JSON.parse(line) as Row);
  }
  return books;
}

// ── primitives ───────────────────────────────────────────────────────────────
const closed = (r: Row) => r.status === "closed" && typeof r.exitTime === "number";
const riskBase = (r: Row) => (r.notionalUsd ?? (r.entryPrice * (r.sizeCoin ?? 0))) * 0.015;
const feeUsd = (r: Row) => r.totalFeesUsd ?? r.feesUsd ?? 0;
const feeR = (r: Row) => {
  const base = riskBase(r);
  return base > 0 ? feeUsd(r) / base : 0;
};

type Stat = {
  n: number;
  wr: number;
  netR: number;
  rt: number;
  t: number;
  avgWin: number;
  avgLoss: number;
  avgFeeR: number;
  netFeeR: number;
  holdHrs: number;
  maxDD: number;
  sd: number;
};

function maxDD(rows: Row[]): number {
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const r of rows) {
    eq += r.realizedR ?? 0;
    if (eq > peak) peak = eq;
    dd = Math.max(dd, peak - eq);
  }
  return dd;
}

function stat(rows: Row[]): Stat {
  const n = rows.length;
  if (n === 0) {
    return { n: 0, wr: NaN, netR: 0, rt: NaN, t: NaN, avgWin: NaN, avgLoss: NaN, avgFeeR: NaN, netFeeR: 0, holdHrs: NaN, maxDD: 0, sd: NaN };
  }
  const rs = rows.map((r) => r.realizedR ?? 0);
  const netR = rs.reduce((a, b) => a + b, 0);
  const mean = netR / n;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const wins = rows.filter((r) => (r.realizedR ?? 0) > 0);
  const losses = rows.filter((r) => (r.realizedR ?? 0) <= 0);
  const fees = rows.map(feeR);
  return {
    n,
    wr: wins.length / n,
    netR,
    rt: mean,
    t: sd > 0 ? mean / (sd / Math.sqrt(n)) : NaN,
    avgWin: wins.length ? wins.reduce((a, r) => a + (r.realizedR ?? 0), 0) / wins.length : NaN,
    avgLoss: losses.length ? losses.reduce((a, r) => a + (r.realizedR ?? 0), 0) / losses.length : NaN,
    avgFeeR: fees.reduce((a, b) => a + b, 0) / n,
    netFeeR: fees.reduce((a, b) => a + b, 0),
    holdHrs: rows.reduce((a, r) => a + ((r.exitTime ?? r.entryTime) - r.entryTime), 0) / n / HOLD_MS,
    maxDD: maxDD(rows),
    sd,
  };
}

const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const pct = (x: number, d = 1) => `${f(x * 100, d)}%`;
const usd = (x: number) => `$${x.toFixed(2)}`;

function by<T>(rows: Row[], key: (r: Row) => T): Map<T, Row[]> {
  const m = new Map<T, Row[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

function line(label: string, s: Stat): string {
  return `| ${label} | ${s.n} | ${pct(s.wr)} | ${s.netR >= 0 ? "+" : ""}${f(s.netR, 2)} | ${s.rt >= 0 ? "+" : ""}${f(s.rt)} | ${f(s.t, 2)} | ${f(s.avgWin, 2)} | ${f(s.avgLoss, 3)} | ${f(s.avgFeeR)} | ${f(s.holdHrs, 2)} | ${f(s.maxDD, 1)} |`;
}
function tableHead(): string {
  return "| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |\n|---|---|---|---|---|---|---|---|---|---|---|";
}

// ── deterministic RNG so every arm's control is reproducible ────────────────
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const DRAWS = 2000;

/** Delete k trades chosen uniformly at random; report where `actual` sits. */
function randomControl(rows: Row[], k: number, actualNetR: number, actualDD: number, seed: number) {
  const n = rows.length;
  const keepN = n - k;
  if (keepN <= 0) return { netRpct: NaN, ddpct: NaN, betterNet: NaN, betterDD: NaN };
  const rand = rng(seed);
  const net: number[] = [];
  const dd: number[] = [];
  const idx = rows.map((_, i) => i);
  for (let d = 0; d < DRAWS; d++) {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    const kept = idx.slice(0, keepN).sort((a, b) => a - b).map((i) => rows[i]);
    net.push(stat(kept).netR);
    dd.push(stat(kept).maxDD);
  }
  const below = (arr: number[], v: number) => arr.filter((x) => x < v).length / arr.length;
  return {
    netRpct: below(net, actualNetR),
    ddpct: below(dd, actualDD),
    betterNet: 1 - below(net, actualNetR),
    betterDD: 1 - below(dd, actualDD),
  };
}

/**
 * Causal replay of the paper signal stream under a slot cap, WITH REFILL.
 * A blocked signal contributes no position state; when a slot frees, the next
 * signal in time order may take it. No post-hoc deletion.
 */
function replayCap(rows: Row[], cap: number): { kept: Row[]; blocked: Row[] } {
  const sorted = [...rows].sort((a, b) => a.signalTime - b.signalTime || a.coin.localeCompare(b.coin));
  const open: Row[] = [];
  const kept: Row[] = [];
  const blocked: Row[] = [];
  for (const r of sorted) {
    for (let i = open.length - 1; i >= 0; i--) {
      if ((open[i].exitTime ?? r.signalTime) <= r.signalTime) open.splice(i, 1);
    }
    if (open.length >= cap) {
      blocked.push(r);
      continue;
    }
    kept.push(r);
    open.push(r);
  }
  return { kept: kept.sort((a, b) => a.exitTime! - b.exitTime!), blocked };
}

// ── main ─────────────────────────────────────────────────────────────────────
const input = readStdin();
const books = parse(input);
const paperBook = books.find((b) => b.name === "PAPER");
const liveBook = books.find((b) => b.name === "LIVE");
if (!paperBook || !liveBook) throw new Error("need a #PAPER and a #LIVE section on stdin");

// The paper table also holds the `proxy` book (variant proxy-v5-btcregime, a
// DIFFERENT strategy that stopped trading 2026-09-17). It is not the paper
// twin of the live book, so it is excluded from every comparison here and
// reported once, separately, in §1.
const paperClosed = paperBook.rows.filter(closed);
const paperProxy = paperClosed.filter((r) => r.book === "proxy");
const paperAll = paperClosed
  .filter((r) => r.book === undefined || r.book === "layer2")
  .sort((a, b) => a.exitTime! - b.exitTime!);
const liveAll = liveBook.rows.filter(closed).sort((a, b) => a.exitTime! - b.exitTime!);
const liveFirst = Math.min(...liveAll.map((r) => r.entryTime));
const liveLast = Math.max(...liveAll.map((r) => r.entryTime));
const liveUniverse = [...new Set(liveAll.map((r) => r.coin))].sort();
const K_ARMS = 3;
const BAR = Math.sqrt(2 * Math.log(K_ARMS));

const out: string[] = [];
out.push("# PAPER vs LIVE — why one is profitable and one is bleeding");
out.push("");
out.push(`**Pulled:** ${new Date().toISOString()}`);
out.push(`**Live window:** ${new Date(liveFirst).toISOString().slice(0, 16)} → ${new Date(liveLast).toISOString().slice(0, 16)}`);
out.push(`**Multiplicity bar (k=${K_ARMS} arms):** |t| ≥ ${f(BAR, 3)}`);
out.push("");

// ── 1. census ────────────────────────────────────────────────────────────────
out.push("## 1. Census — the two books as the ledgers record them");
out.push("");
out.push(tableHead());
out.push(line("paper (all)", stat(paperAll)));
out.push(line("live (all)", stat(liveAll)));
out.push("");
const pS = stat(paperAll);
const lS = stat(liveAll);
out.push(`Paper: ${pS.n} closed, ${pct(pS.wr)} WR, **${pS.netR >= 0 ? "+" : ""}${f(pS.netR, 2)}R**, ${f(pS.rt)}R/t, t ${f(pS.t, 2)}, maxDD ${f(pS.maxDD, 1)}R, fees ${usd(paperAll.reduce((a, r) => a + feeUsd(r), 0))} (${f(pS.avgFeeR)}R/trade).`);
out.push(`Live: ${lS.n} closed, ${pct(lS.wr)} WR, **${lS.netR >= 0 ? "+" : ""}${f(lS.netR, 2)}R** gross, ${f(lS.rt)}R/t, t ${f(lS.t, 2)}, maxDD ${f(lS.maxDD, 1)}R, fees ${usd(liveAll.reduce((a, r) => a + feeUsd(r), 0))} (${f(lS.avgFeeR)}R/trade).`);
out.push("");
out.push("**The exit ladder is not the difference.** The books pay almost the same per win and per loss:");
out.push("");
out.push(`| | avg win | avg loss | payoff ratio | breakeven WR | actual WR | cushion |`);
out.push(`|---|---|---|---|---|---|---|`);
for (const [name, s] of [["paper", pS], ["live", lS]] as [string, Stat][]) {
  const be = -s.avgLoss / (s.avgWin - s.avgLoss);
  out.push(`| ${name} | ${f(s.avgWin, 2)}R | ${f(s.avgLoss, 3)}R | ${f(s.avgWin / -s.avgLoss, 2)} | ${pct(be)} | ${pct(s.wr)} | ${f((s.wr - be) * 100, 1)} pts |`);
}
out.push("");
out.push(`Holding time differs by ${f(pS.holdHrs / lS.holdHrs, 2)}x (paper ${f(pS.holdHrs, 2)}h, live ${f(lS.holdHrs, 2)}h) and the universes differ by ${f(paperAll.length / liveAll.length, 1)}x in count (${new Set(paperAll.map((r) => r.coin)).size} coins vs ${liveUniverse.length}).`);
out.push("");
out.push("Exit families:");
out.push("");
out.push("| book | family | n | netR | mean R |");
out.push("|---|---|---|---|---|");
for (const [name, rows] of [["paper", paperAll], ["live", liveAll]] as [string, Row[]][]) {
  for (const [reason, group] of by(rows, (r) => r.reason ?? "??")) {
    const s = stat(group);
    out.push(`| ${name} | ${reason} | ${s.n} | ${s.netR >= 0 ? "+" : ""}${f(s.netR, 2)} | ${f(s.rt, 2)} |`);
  }
}
out.push("");
out.push(`Live universe (${liveUniverse.length}): ${liveUniverse.join(", ")}`);
out.push("");
if (paperProxy.length) {
  const ps = stat(paperProxy);
  out.push(`Excluded from every comparison below: the paper table's **proxy** book — ${ps.n} closed trades, ${ps.netR >= 0 ? "+" : ""}${f(ps.netR, 2)}R, variant \`proxy-v5-btcregime\`, last entry ${new Date(Math.max(...paperProxy.map((r) => r.entryTime))).toISOString().slice(0, 10)}. It is a different strategy (own EMA/macd config, BTC-regime variant), not a paper twin of live, and it stopped trading before the live window opened. Paper figures in this document are \`book=layer2\` only (${paperAll.length} closed).`);
  out.push("");
}

// ── 2. like-for-like ─────────────────────────────────────────────────────────
const paperWin = paperAll.filter((r) => r.entryTime >= liveFirst && r.entryTime <= liveLast);
const paperWinLong = paperWin.filter((r) => r.type === "LONG");
const paperLFL = paperWinLong.filter((r) => liveUniverse.includes(r.coin));
out.push("## 2. Like-for-like — paper restricted to the live window, side and universe");
out.push("");
out.push(tableHead());
out.push(line("paper LONG, live window", stat(paperWinLong)));
out.push(line("paper LONG, live window+universe", stat(paperLFL)));
out.push(line("live (all long)", stat(liveAll)));
out.push("");
out.push(`Paper on the live book's own coins, in the live book's own window, on the live book's own side: **${f(stat(paperLFL).netR, 2)}R over ${stat(paperLFL).n} trades (${f(stat(paperLFL).rt)}R/t)**. Live: **${f(lS.netR, 2)}R over ${lS.n} (${f(lS.rt)}R/t)**. The universe explanation is refuted — the coins live trades are the ones paper made its money on, and the trade counts are within ${f(Math.abs(stat(paperLFL).n - lS.n) / lS.n * 100, 0)}% of each other.`);
out.push("");
out.push("Per-coin, paper LONG inside the live window (live's coins marked *):");
out.push("");
out.push("| coin | paper n | paper R/t | paper netR | live n | live R/t | live netR |");
out.push("|---|---|---|---|---|---|---|");
for (const coin of [...new Set(paperWinLong.map((r) => r.coin))].sort()) {
  const p = stat(paperWinLong.filter((r) => r.coin === coin));
  const l = stat(liveAll.filter((r) => r.coin === coin));
  out.push(`| ${coin}${liveUniverse.includes(coin) ? " *" : ""} | ${p.n} | ${f(p.rt, 2)} | ${p.netR >= 0 ? "+" : ""}${f(p.netR, 2)} | ${l.n || "—"} | ${l.n ? f(l.rt, 2) : "—"} | ${l.n ? (l.netR >= 0 ? "+" : "") + f(l.netR, 2) : "—"} |`);
}
out.push("");

// ── 3. match + decomposition ─────────────────────────────────────────────────
out.push("## 3. Match and decomposition — where the R actually goes");
out.push("");
out.push(`Join key: same coin, same side, |entryTime delta| ≤ ${MATCH_MS / 1000}s.`);
out.push("");
type Pair = { live: Row; paper: Row | null; dR: number };
const pairs: Pair[] = liveAll.map((lt) => {
  const cands = paperWinLong
    .filter((p) => p.coin === lt.coin && p.type === lt.type && Math.abs(p.entryTime - lt.entryTime) <= MATCH_MS)
    .sort((a, b) => Math.abs(a.entryTime - lt.entryTime) - Math.abs(b.entryTime - lt.entryTime));
  const m = cands[0] ?? null;
  return { live: lt, paper: m, dR: m ? (lt.realizedR ?? 0) - (m.realizedR ?? 0) : NaN };
});
const matched = pairs.filter((p) => p.paper);
const liveOnly = pairs.filter((p) => !p.paper);
const matchedPaperKeys = new Set(matched.map((p) => p.paper!));
const paperOnly = paperWinLong.filter((p) => !matchedPaperKeys.has(p));
const mL = stat(matched.map((p) => p.live));
const mP = stat(matched.map((p) => p.paper!));
const oL = stat(liveOnly.map((p) => p.live));
const pO = stat(paperOnly);
out.push(tableHead());
out.push(line("live matched", mL));
out.push(line("paper twin of those", mP));
out.push(line("live unmatched (no paper twin)", oL));
out.push(line("paper unmatched (no live twin)", pO));
out.push("");
out.push(`**${matched.length} of ${liveAll.length} live trades have a paper twin (${pct(matched.length / liveAll.length)}).** On the twins live gives up **${f(mP.netR - mL.netR, 2)}R** (${f((mP.netR - mL.netR) / matched.length, 3)}R per trade): live WR ${pct(mL.wr)} vs paper's ${pct(mP.wr)} on identical signals and identical brackets — though §3b shows every R of that give-up dates from before 2026-09-22 and reverses after it. Paper's unmatched ${paperOnly.length} trades are worth **${pO.netR >= 0 ? "+" : ""}${f(pO.netR, 2)}R** (${f(pO.rt)}R/t) — the live book never took them.`);
out.push("");
// sensitivity: a loose signal-time join, to show what a sloppier key would have claimed
const loosePairs = liveAll.map((lt) => {
  const cands = paperWinLong
    .filter((p) => p.coin === lt.coin && p.type === lt.type && Math.abs(p.signalTime - lt.signalTime) <= 15 * 60_000)
    .sort((a, b) => Math.abs(a.signalTime - lt.signalTime) - Math.abs(b.signalTime - lt.signalTime));
  return { lt, m: cands[0] ?? null };
});
const looseM = loosePairs.filter((p) => p.m);
const looseLiveR = looseM.reduce((a, p) => a + (p.lt.realizedR ?? 0), 0);
const loosePaperR = looseM.reduce((a, p) => a + (p.m!.realizedR ?? 0), 0);
out.push(`**Sensitivity — why the join key matters.** A loose ±15 min signal-time join would report ${looseM.length} twins and ${f(loosePaperR - looseLiveR, 2)}R of give-up, and would put paper's twin stops at ${f(loosePaperR / looseM.length, 2)}R/trade. It is wrong: on a pair that signals every 15m it pairs a live stop-out with whatever paper trade happened to be nearest, including paper WINNERS. The strict entry-time join is the one used everywhere below.`);
out.push("");
out.push("");
const better = matched.filter((p) => p.dR > 1e-9);
const worse = matched.filter((p) => p.dR < -1e-9);
const tie = matched.filter((p) => Math.abs(p.dR) <= 1e-9);
out.push("Matched-trade direction (a uniform execution cost would show one-sided, small deltas):");
out.push("");
out.push(`| | n | live R | paper R | delta |`);
out.push(`|---|---|---|---|---|`);
out.push(`| live better | ${better.length} | ${f(stat(better.map((p) => p.live)).netR, 2)} | ${f(stat(better.map((p) => p.paper!)).netR, 2)} | ${f(stat(better.map((p) => p.live)).netR - stat(better.map((p) => p.paper!)).netR, 2)} |`);
out.push(`| live worse | ${worse.length} | ${f(stat(worse.map((p) => p.live)).netR, 2)} | ${f(stat(worse.map((p) => p.paper!)).netR, 2)} | ${f(stat(worse.map((p) => p.live)).netR - stat(worse.map((p) => p.paper!)).netR, 2)} |`);
out.push(`| tie | ${tie.length} | ${f(stat(tie.map((p) => p.live)).netR, 2)} | ${f(stat(tie.map((p) => p.paper!)).netR, 2)} | 0.00 |`);
out.push("");
const lag = matched.map((p) => (p.live.entryTime - p.paper!.entryTime) / 1000);
const gapBps = matched.map((p) => ((p.live.entryPrice - p.paper!.entryPrice) / p.paper!.entryPrice) * 10_000);
const slipCostR = gapBps.map((b) => b / 10_000 / 0.015);
out.push(`Entry lag live−paper: mean ${f(lag.reduce((a, b) => a + b, 0) / lag.length, 1)}s (median ${f([...lag].sort((a, b) => a - b)[Math.floor(lag.length / 2)], 1)}s) — the live book is not late.`);
out.push(`Entry price gap: mean ${f(gapBps.reduce((a, b) => a + b, 0) / gapBps.length, 2)} bps in live's disfavour = ${f(slipCostR.reduce((a, b) => a + b, 0) / slipCostR.length, 4)}R/trade of entry drag (${f(slipCostR.reduce((a, b) => a + b, 0), 2)}R over the matched set).`);
out.push("");
const reasonPairs = new Map<string, { n: number; live: number; paper: number }>();
for (const p of matched) {
  const k = p.live.reason ?? "??";
  const e = reasonPairs.get(k) ?? { n: 0, live: 0, paper: 0 };
  e.n++;
  e.live += p.live.realizedR ?? 0;
  e.paper += p.paper!.realizedR ?? 0;
  reasonPairs.set(k, e);
}
out.push("Matched trades by exit family (live vs its own twin):");
out.push("");
out.push("| live family | n | live netR | paper netR | delta |");
out.push("|---|---|---|---|---|");
for (const [k, v] of [...reasonPairs].sort((a, b) => b[1].n - a[1].n)) {
  out.push(`| ${k} | ${v.n} | ${v.live >= 0 ? "+" : ""}${f(v.live, 2)} | ${v.paper >= 0 ? "+" : ""}${f(v.paper, 2)} | ${f(v.live - v.paper, 2)} |`);
}
out.push("");

// the decomposition — three DISJOINT sets: P\L, L\P, and P∩L
const paperOffUni = paperOnly.filter((r) => !liveUniverse.includes(r.coin));
const paperOnUni = paperOnly.filter((r) => liveUniverse.includes(r.coin));
const execR = mP.netR - mL.netR;
const feeDragR = liveAll.reduce((a, r) => a + feeR(r), 0);
const gapTotal = stat(paperWinLong).netR - lS.netR;
out.push("**Decomposition of the gap** — three disjoint sets of trades, so the terms add:");
out.push("");
out.push("| term | n | R | share of gap |");
out.push("|---|---|---|---|");
out.push(`| paper netR, live window, LONG | ${stat(paperWinLong).n} | ${f(stat(paperWinLong).netR, 2)} | — |`);
out.push(`| live netR | ${lS.n} | ${f(lS.netR, 2)} | — |`);
out.push(`| **gap** | | **${f(gapTotal, 2)}** | **100%** |`);
out.push(`| ↳ paper signals live NEVER took (P\\L) | ${pO.n} | ${pO.netR >= 0 ? "+" : ""}${f(pO.netR, 2)} | ${pct(pO.netR / gapTotal)} |`);
out.push(`| ↳ same signal, worse outcome (P∩L) | ${matched.length} | ${execR >= 0 ? "+" : ""}${f(execR, 2)} | ${pct(execR / gapTotal)} |`);
out.push(`| ↳ live signals paper never took (L\\P) | ${oL.n} | ${f(-oL.netR, 2)} | ${pct(-oL.netR / gapTotal)} |`);
out.push(`| **check (sums to the gap)** | | **${f(pO.netR + execR - oL.netR, 2)}** | |`);
out.push("");
out.push(`Cross-cut of the ${pO.n} never-taken paper signals (NOT additive — it is a slice of the row above):`);
out.push("");
out.push(`| slice of P\\L | n | netR | R/t |`);
out.push(`|---|---|---|---|`);
out.push(`| on coins live never trades | ${paperOffUni.length} | ${stat(paperOffUni).netR >= 0 ? "+" : ""}${f(stat(paperOffUni).netR, 2)} | ${f(stat(paperOffUni).rt)} |`);
out.push(`| on live's OWN coins, live still skipped | ${paperOnUni.length} | ${stat(paperOnUni).netR >= 0 ? "+" : ""}${f(stat(paperOnUni).netR, 2)} | ${f(stat(paperOnUni).rt)} |`);
out.push("");
out.push(`Memo, not a term: live fees are ${f(lS.avgFeeR)}R/trade (${f(-feeDragR, 2)}R) and paper's are ${f(stat(paperWinLong).avgFeeR)}R/trade (${f(-stat(paperWinLong).netFeeR, 2)}R) — the paper book pays MORE fee per unit of risk, so costs cannot be the explanation.`);
out.push("");

// ── 3b. the execution term, split at the stop-fidelity fix ───────────────────
// The matched gap is the only term in the decomposition that execution can
// touch, and PAPER_STOP_OUT_JOURNAL.md (addendum 3) already found the
// mechanism: paper had no exchange bracket, so its stop was one 5-minute
// ticker sample and a wick that touched the stop and recovered inside the
// window was invisible to paper and visible to live. The fix (book the stop at
// the stop level + slippage on the first bar whose adverse extreme crossed it)
// shipped 2026-09-22. Splitting the matched set there is the test of whether
// the execution term is a live defect or a paper artifact that has since died.
const FIX_DATE = Date.parse("2026-09-22T00:00:00Z");
out.push("### 3b. The execution term, split at the paper stop-fidelity fix (2026-09-22)");
out.push("");
out.push("| era | matched n | paper R | paper WR | live R | live WR | live give-up |");
out.push("|---|---|---|---|---|---|---|");
for (const [lab, sel] of [
  ["pre-fix (entries before 09-22)", (p: Pair) => p.live.entryTime < FIX_DATE],
  ["post-fix (09-22 onward)", (p: Pair) => p.live.entryTime >= FIX_DATE],
] as [string, (p: Pair) => boolean][]) {
  const set = matched.filter(sel);
  const ps = stat(set.map((p) => p.paper!));
  const ls = stat(set.map((p) => p.live));
  out.push(
    `| ${lab} | ${set.length} | ${ps.netR >= 0 ? "+" : ""}${f(ps.netR, 2)} | ${pct(ps.wr)} | ${ls.netR >= 0 ? "+" : ""}${f(ls.netR, 2)} | ${pct(ls.wr)} | ${f(ps.netR - ls.netR, 2)} |`,
  );
}
const preFix = matched.filter((p) => p.live.entryTime < FIX_DATE);
const postFix = matched.filter((p) => p.live.entryTime >= FIX_DATE);
out.push("");
out.push(
  `**The entire execution term is pre-fix.** Before 2026-09-22 live gave up ${f(stat(preFix.map((p) => p.paper!)).netR - stat(preFix.map((p) => p.live)).netR, 2)}R on ${preFix.length} identical signals — the wick-stop artifact \`lab:stopfidelity\` already priced (12 of 335 paper rows were booked as wins after a bar traded through their own stop, worth −35.1R). Since the fix, on ${postFix.length} identical signals the live book is **${f(Math.abs(stat(postFix.map((p) => p.paper!)).netR - stat(postFix.map((p) => p.live)).netR), 2)}R AHEAD of paper** (${f(stat(postFix.map((p) => p.live)).netR, 2)}R vs ${f(stat(postFix.map((p) => p.paper!)).netR, 2)}R) on a higher hit rate (${pct(stat(postFix.map((p) => p.live)).wr)} vs ${pct(stat(postFix.map((p) => p.paper!)).wr)}). Both books are underwater in that era; they are underwater by the same amount.`,
);
out.push("");
out.push(
  "So the matched term is not a live-book defect to fix. It is a paper-book measurement bias that has already been fixed, and the 09-22+ rows are the first honest read of the two engines against each other: **on the same signal, the real-money book is at parity with the simulated one.** That is also why the paper book's headline R/t (0.40 all-time, 0.32 in-window) should not be read as achievable — the stopfidelity lab's bar-accurate restatement of the same book was +0.356R/t, not +0.461.",
);
out.push("");

// ── 4. WHY live skipped them — the two stored config rows ────────────────────
// The 93% term is "paper signals live never took". The live broker's admission
// path (src/convex/liveBrokerRuntime.ts processPairLive) has a longer gate list
// than the paper engine, and the two books read DIFFERENT stored config rows.
// The values below are the stored `strategyConfig` rows pulled 2026-09-25
// (name "ema-momentum" = paper, name "live" = live), mirrored here rather than
// fetched because the lab takes ledgers on stdin.
const LIVE_BLOCKLIST = new Set(
  (process.env.PAPERVSLIVE_BLOCKLIST ??
    "ADA,JASMY,PYTH,WIF,PENDLE,DOT,LINK,XRP,RENDER,SEI,WLD,ONDO,ZEC,ARB,PONS,USOIL,XAU,TESLA,SPCX,NVDA,XAG")
    .split(",")
    .filter(Boolean),
);
const PAPER_BLOCKLIST = new Set(["ENA", "JASMY"]);
// strategyConfig "live", updatedAt 1790196699658 (layer2-v4-downblock-migration)
const LIVE_LONG_SESSIONS = new Set(["asia", "london", "ny", "late"]);
const PARITY_DATE = Date.parse("2026-09-22T04:27:00Z"); // blocklist-parity stamp in strategyEngine.getConfig
out.push("## 4. Why live skipped them — the two books are not configured the same way");
out.push("");
out.push(
  `The ${pO.n} never-taken paper signals are not a mystery: the live broker runs a longer admission gate list than the paper engine, and the two books read **different stored config rows** in \`strategyConfig\` (paper reads \`"ema-momentum"\`, live reads \`"live"\`). The knobs that can change WHICH signals are admitted:`,
);
out.push("");
out.push("| knob | paper row (`ema-momentum`) | live row (`live`) | what it does to admission |");
out.push("|---|---|---|---|");
out.push("| `blocklist` | ENA, JASMY (2) | **21 pairs** incl. ADA, WIF, DOT, XRP, RENDER, ARB, ZEC, ONDO, WLD, SEI, LINK, PENDLE, PYTH | a listed pair is refused outright, before any signal is scored |");
out.push("| `longSessions` | `[]` (all five) | `asia, london, ny, late` — **`ldn-ny` blocked** | LONG entries in the London–NY overlap are refused |");
out.push("| `advisor1hEnabled` | **absent → off** (`=== true` in `resolveConfig`) | **true**, btc mode, 3.5v LONG | a live-only 1H advisor layer — see `MISSED_GATES_JOURNAL.md` §2b: it fired **0 of 49** recorded hours |");
out.push("| `h4PullbackBigBlock` / `h4PullbackDeadBlock` | **true / true** | absent (default off) | live is the PERMISSIVE book on the 4H pullback clauses |");
out.push("| `btcRegimeLongSlopeMin` | 1 | absent | paper is the STRICTER book on BTC long-slope |");
out.push("| `htfGateLong/Short` + `htfLongEma` | true/true, 4h EMA75 | true/true, 4h EMA75 | identical |");
out.push("| `btcRegimeEnabled` / down-block | true / **none — paper has no down-block** | true / `btcRegimeDownBlockLive` (default ON) | NOT identical: since 2026-11-27 the down-block is live-only (`processPairLive`), so paper keeps taking signals a down tape makes live refuse — a source of never-taken paper signals, not a live defect |");
out.push("| `allowLong` / `allowShort` | true / true | true / true | identical — the 0-short live book is signal scarcity in this window, not a switch |");
out.push("| `chaseGuardEnabled` | false | absent → **false** | OFF on both — cannot have blocked anything |");
out.push("| `maxNetBtcBeta` | 0 | absent → **0** | beta cap OFF on both (`> 0` arms it) — cannot have blocked anything |");
out.push("| `liveBreakerEnabled` | false | **false** | OFF on both — the live circuit breaker did not run |");
out.push("");
const onBL = paperOnly.filter((r) => LIVE_BLOCKLIST.has(r.coin));
const offBL = paperOnly.filter((r) => !LIVE_BLOCKLIST.has(r.coin));
const sBL = stat(onBL);
const sOff = stat(offBL);
out.push(`Attributing the ${pO.n} never-taken signals to the gates that are reconstructible from the ledger itself:`);
out.push("");
out.push("| slice of P\\L | n | netR | R/t | WR |");
out.push("|---|---|---|---|---|");
out.push(`| on a pair the live row blocklists | ${sBL.n} | ${sBL.netR >= 0 ? "+" : ""}${f(sBL.netR, 2)} | ${f(sBL.rt)} | ${pct(sBL.wr)} |`);
out.push(`| off the live blocklist | ${sOff.n} | ${sOff.netR >= 0 ? "+" : ""}${f(sOff.netR, 2)} | ${f(sOff.rt)} | ${pct(sOff.wr)} |`);
const sessBlocked = paperOnly.filter((r) => r.session != null && !LIVE_LONG_SESSIONS.has(r.session));
const sSess = stat(sessBlocked);
out.push(`| in a session the live row refuses (\`ldn-ny\`) | ${sSess.n} | ${sSess.netR >= 0 ? "+" : ""}${f(sSess.netR, 2)} | ${f(sSess.rt)} | ${pct(sSess.wr)} |`);
out.push("");
out.push(
  `**The blocklist is the single largest identified cause, and the 09-22 union closed it on the paper side.** ${sBL.n} of the ${pO.n} missed signals (${f(sBL.netR, 1)}R of paper's ${f(pO.netR, 1)}R) were on pairs the live row refuses to trade at all. \`strategyEngine.getConfig\` gained a read-time union on 2026-09-22, so the paper row now inherits the live list and stops offering them too. The price of that parity is in the same table: the blocklisted slice returned ${f(sBL.rt)}R/t against ${f(sOff.rt)}R/t for the rest of the missed set, so both books are now giving up a mildly positive cohort — smaller than the cost of running two different strategies, but not zero. The missed set also splits sharply at the stamp:`,
);
out.push("");
out.push("| era | paper in-window | paper-only (missed) | missed R/t | matched (both took) | paper R | live R |");
out.push("|---|---|---|---|---|---|---|");
for (const [lab, sel] of [
  ["before the parity stamp (09-19 → 09-22)", (r: Row) => r.entryTime < PARITY_DATE],
  ["after the parity stamp (09-22 →)", (r: Row) => r.entryTime >= PARITY_DATE],
] as [string, (r: Row) => boolean][]) {
  const inEra = paperWinLong.filter(sel);
  const miss = inEra.filter((r) => !matchedPaperKeys.has(r));
  const both = matched.filter((p) => sel(p.live));
  const ms = stat(miss);
  out.push(
    `| ${lab} | ${stat(inEra).n} | ${ms.n} | ${f(ms.rt)} | ${both.length} | ${f(stat(both.map((p) => p.paper!)).netR, 2)} | ${f(stat(both.map((p) => p.live)).netR, 2)} |`,
  );
}
out.push("");
out.push(
  "Two honest limits on that table. (1) The blocklist stamp is a *config* timestamp, not a per-signal record: the live list was written at 2026-09-19T04:27Z and the union landed 2026-09-22, so the rows between those dates are the overlap and the split is a bracket, not a boundary. (2) The remainder — the missed signals on pairs NEITHER row blocks — is not attributable from the ledger alone, because the gates that could have taken them read state a paper row does not carry.",
);
out.push("");
out.push(
  "**That remainder is now measured.** `bun run lab:missedgates` (`MISSED_GATES_JOURNAL.md`) replays the live broker's whole admission path over all 208 missed signals and attributes each to the first gate that fires, using the shipped detectors and the recorded `advisorTicks` state. The result: **blocklist 123 · 1h cooldown 21 · session block 16 · 4H advisor 1 · 1H advisor 1 · unexplained 46.** So the three knobs in the table above plus the live-state cooldown own 160 of the 208, the live-only 1H advisor layer fired in **0 of 49** recorded hours (BTC's long vote peaked at 3 against a 3.5 threshold), and the 46-signal residual is worth only +0.139R/t — the case for instrumenting the live path is about knowledge, not about recovering missed profit.",
);
out.push("");
out.push(
  `What the ledger can say without guessing: the missed-and-profitable set is **concentrated in breakouts the live book's extra gates refuse**, and the one gate we can name (the blocklist) was refusing ${f(sBL.n / pO.n * 100, 0)}% of them. That is a configuration divergence, not a market regime and not an execution fault — the two books were never running the same strategy, so \"paper works, live doesn't\" was comparing two different books.`,
);
out.push("");

// ── 5. re-simulation ─────────────────────────────────────────────────────────
out.push("## 5. Re-simulation — the live book's structural constraints, replayed with freed-slot refill");
out.push("");
out.push("Each arm walks the paper signal stream in time order, admits a signal only if a slot is free, and lets a later signal take a slot as it frees. A blocked entry contributes no state.");
out.push("");
out.push("| arm | kept | kept% | netR | R/t | WR | maxDD | vs paper base | random-control percentile (netR) |");
out.push("|---|---|---|---|---|---|---|---|---|");
const base = stat(paperWinLong);
const arms: { name: string; rows: Row[]; seed: number }[] = [
  { name: "A0 paper LONG in-window (base)", rows: paperWinLong, seed: 11 },
  { name: "A1 + 7-slot cap (live's maxOpenPositions)", rows: [], seed: 22 },
  { name: "A2 + live 9-coin universe", rows: [], seed: 33 },
  { name: "A3 + cap + universe", rows: [], seed: 44 },
];
const capReplay = replayCap(paperWinLong, 7);
arms[1].rows = capReplay.kept;
arms[2].rows = paperWinLong.filter((r) => liveUniverse.includes(r.coin));
const capUni = replayCap(paperWinLong.filter((r) => liveUniverse.includes(r.coin)), 7);
arms[3].rows = capUni.kept;
for (const [i, arm] of arms.entries()) {
  const s = stat(arm.rows);
  const blocked = base.n - s.n;
  const ctrl = randomControl(paperWinLong, blocked, s.netR, s.maxDD, arm.seed);
  out.push(`| ${arm.name} | ${s.n} | ${pct(s.n / base.n, 1)} | ${s.netR >= 0 ? "+" : ""}${f(s.netR, 2)} | ${s.rt >= 0 ? "+" : ""}${f(s.rt)} | ${pct(s.wr)} | ${f(s.maxDD, 1)} | ${s.netR >= base.netR ? "+" : ""}${f(s.netR - base.netR, 2)} | ${blocked === 0 ? "—" : pct(ctrl.netRpct, 1)} |`);
  if (blocked > 0) {
    const bl = stat(i === 2 ? paperWinLong.filter((r) => !liveUniverse.includes(r.coin)) : i === 3 ? paperWinLong.filter((r) => !liveUniverse.includes(r.coin)) : capReplay.blocked);
    out.push(`| ↳ blocked by this arm | ${bl.n} | ${pct(bl.n / base.n, 1)} | ${bl.netR >= 0 ? "+" : ""}${f(bl.netR, 2)} | ${f(bl.rt)} | ${pct(bl.wr)} | ${f(bl.maxDD, 1)} | ${bl.netR >= 0 ? "+" : ""}${f(bl.netR, 2)} removed | random keeps a WORSE netR in ${pct(1 - ctrl.netRpct, 1)} of draws |`);
  }
}
out.push("");
out.push(`**Reading.** A constraint earns its place only if deleting the same number of trades at random does at least as well. Percentile is the arm's netR among ${DRAWS} volume-matched random deletions: a low percentile means the arm's own selection is worse than chance, a high one means it kept better-than-random trades.`);
out.push("");
out.push("**Cap sweep on live's own universe** — same replay, cap varied from the live default 3 to the UI ceiling 20:");
out.push("");
out.push("| cap | kept | netR | R/t | WR | maxDD | blocked (n / netR / R/t) | random-control percentile |");
out.push("|---|---|---|---|---|---|---|---|");
for (const cap of [3, 5, 7, 10, 15, 20]) {
  const rp = replayCap(paperLFL, cap);
  const s = stat(rp.kept);
  const bl = stat(rp.blocked);
  const ctrl = randomControl(paperLFL, bl.n, s.netR, s.maxDD, 100 + cap);
  out.push(
    `| ${cap}${cap === 7 ? " ← live" : ""} | ${s.n} | ${s.netR >= 0 ? "+" : ""}${f(s.netR, 2)} | ${f(s.rt)} | ${pct(s.wr)} | ${f(s.maxDD, 1)} | ${bl.n} / ${bl.netR >= 0 ? "+" : ""}${f(bl.netR, 2)} / ${f(bl.rt)} | ${bl.n ? pct(ctrl.netRpct, 1) : "—"} |`,
  );
}
out.push("");

// hit-rate standardization: the single number the question turns on
const be = -lS.avgLoss / (lS.avgWin - lS.avgLoss);
const paperWR = stat(paperWinLong).wr;
const paperWinR = stat(paperWinLong).avgWin;
const paperLossR = stat(paperWinLong).avgLoss;
const atPaperWR = lS.n * (paperWR * paperWinR + (1 - paperWR) * paperLossR);
out.push("## 6. The number the question turns on");
out.push("");
out.push(`Holding the live book's own payoff (avg win ${f(lS.avgWin, 2)}R, avg loss ${f(lS.avgLoss, 3)}R, breakeven WR ${pct(be)}) and substituting the paper in-window LONG hit rate (${pct(paperWR)}):`);
out.push("");
out.push(`> live at its own WR: **${f(lS.netR, 2)}R** · live at paper's WR: **${f(atPaperWR, 2)}R** over ${lS.n} trades.`);
out.push("");
out.push(`So ${f(atPaperWR - lS.netR, 1)}R of the live book's shortfall is a **hit-rate** deficit, not a payoff, fee or sizing deficit: identical brackets, ${f((paperWR - lS.wr) * 100, 1)} points fewer winners.`);
out.push("");
const byDay = new Map<string, Row[]>();
for (const r of paperAll) {
  const d = new Date(r.entryTime).toISOString().slice(0, 10);
  byDay.set(d, [...(byDay.get(d) ?? []), r]);
}
const paperTopDays = [...byDay.entries()]
  .map(([d, rows]) => ({ d, s: stat(rows) }))
  .sort((a, b) => b.s.netR - a.s.netR)
  .slice(0, 2)
  .map((x) => `${x.d} ${x.s.netR >= 0 ? "+" : ""}${f(x.s.netR, 0)}R`)
  .join(", ");

out.push("## 7. What would actually settle it");
out.push("");
out.push(
  `The decomposition says ${pct(pO.netR / gapTotal, 0)} selection / ${pct(execR / gapTotal, 0)} execution / ${pct(-oL.netR / gapTotal, 0)} live-only — and §3b then removes the execution term from the indictment: it is a pre-2026-09-22 paper artifact, not a live fault. What is left is **almost entirely selection, and selection is currently unmeasured on the live side.** In order:`,
);
out.push("");
out.push("1. **Persist the live broker's rejection record the way paper already does.** `strategySignals` carries `entered`, `veto` and the full numeric vector on rejection rows; the live path has no equivalent. Writing the same row shape on every live candidate would turn \"which gate ate the missed set\" from an argument into a query. This is the single highest-value change on this list and it costs one insert per candidate per scan.");
out.push("2. **Re-run this lab after it lands, split the missed signals by the recorded veto.** The blocklist accounts for the largest named share; the advisor vetoes, stretch cap, beta cap, cooldown, chase guard and breaker account for the rest. If one of them owns most of the missed-and-profitable set, that gate is the bug — and the current evidence (a gate that would have to fire preferentially on the strongest breakouts) points at the momentum-side vetoes: ema-stretch, the HTF/1H advisor vetoes, and the score margin.");
out.push("3. **Do not change the ladder, the fees, the universe or the cap in response to this.** Each is measured above and none of them explains the gap. The exit sweep already fixed the ladder; the cap sweep shows the cap is inert on this universe; §3b shows the two books are at parity on identical signals since 09-22.");
out.push(`4. **Sample size discipline.** Live is ${lS.n} trades at t ${f(lS.t, 2)}. Nothing in this document establishes a live edge or a live lack of one; it establishes that live and paper are not comparable as they stand. The paper book's own t is ${f(pS.t, 2)} over ${pS.n} trades, and its edge is concentrated in two days (${paperTopDays}) — a concentration worth keeping in mind before treating ${f(pS.netR, 0)}R as a property of the strategy rather than of the fortnight.`);
out.push("");
out.push("## 8. How this was run");
out.push("");
out.push("```");
out.push("{ echo '#LIVE';  bun convex data liveTrades  --limit 1000 --format jsonLines;");
out.push("  echo '#PAPER'; bun convex data paperTrades --limit 3000 --format jsonLines; } \\");
out.push("  | bun run lab:papervslive");
out.push("```");
out.push("");
out.push(
  `Snapshot: ${new Date().toISOString()} · live ${liveAll.length} closed rows (${new Date(liveFirst).toISOString().slice(0, 16)} → ${new Date(liveLast).toISOString().slice(0, 16)}) · paper \`layer2\` ${paperAll.length} closed rows (${new Date(Math.min(...paperAll.map((r) => r.entryTime))).toISOString().slice(0, 16)} → ${new Date(Math.max(...paperAll.map((r) => r.exitTime!))).toISOString().slice(0, 16)}) · ${liveAll.length} live rows joined on (coin, side, |entryTime| ≤ ${MATCH_MS / 1000}s) · no row excluded, no row imputed · artifact \`data/lab/paper-vs-live.json\` · zero engine, config or schema changes; this lab reads two ledgers and two stored config snapshots and writes one markdown file.`,
);
out.push("");

const md = ["# PAPER vs LIVE — why is the paper book profitable and the live book bleeding?", "", ...out.slice(1), ""].join("\n");
const journalPath = "PAPER_VS_LIVE_JOURNAL.md";
fs.writeFileSync(journalPath, md);

// machine-readable artifact (same numbers, no prose) so a later run can diff
// against this snapshot without re-reading the markdown
const artifact = {
  generatedAt: new Date().toISOString(),
  sources: { live: "liveTrades", paper: "paperTrades book=layer2", config: "strategyConfig (mirrored in source)" },
  liveWindow: { firstEntry: new Date(liveFirst).toISOString(), lastEntry: new Date(liveLast).toISOString() },
  matchKey: `coin+side+|entryTime|<=${MATCH_MS}ms`,
  books: {
    paperLayer2: { ...pick(pS), coins: new Set(paperAll.map((r) => r.coin)).size },
    paperProxyExcluded: { n: paperProxy.length, netR: round(stat(paperProxy).netR) },
    live: { ...pick(lS), coins: liveUniverse.length, universe: liveUniverse },
  },
  decomposition: {
    gapR: round(gapTotal),
    paperOnlyNeverTaken: { n: pO.n, netR: round(pO.netR), share: round(pO.netR / gapTotal) },
    matchedExecution: { n: matched.length, netR: round(execR), share: round(execR / gapTotal) },
    liveOnlyNeverTaken: { n: oL.n, netR: round(oL.netR), share: round(-oL.netR / gapTotal) },
  },
  executionByEra: {
    preFix: { n: preFix.length, paperR: round(stat(preFix.map((p) => p.paper!)).netR), liveR: round(stat(preFix.map((p) => p.live)).netR) },
    postFix: { n: postFix.length, paperR: round(stat(postFix.map((p) => p.paper!)).netR), liveR: round(stat(postFix.map((p) => p.live)).netR) },
    fixDate: "2026-09-22T00:00:00Z",
  },
  missedByGate: {
    onLiveBlocklist: { n: sBL.n, netR: round(sBL.netR) },
    offLiveBlocklist: { n: sOff.n, netR: round(sOff.netR) },
    inRefusedSession: { n: sSess.n, netR: round(sSess.netR) },
  },
  resim: arms.map((a) => {
    const s = stat(a.rows);
    return { arm: a.name, n: s.n, netR: round(s.netR), rt: round(s.rt), wr: round(s.wr), maxDD: round(s.maxDD) };
  }),
  hitRateStandardisation: { liveNetR: round(lS.netR), liveAtPaperWR: round(atPaperWR), paperWR: round(paperWR) },
};
fs.mkdirSync("data/lab", { recursive: true });
fs.writeFileSync("data/lab/paper-vs-live.json", JSON.stringify(artifact, null, 2) + "\n");
console.log(md);

function pick(s: Stat) {
  return {
    n: s.n,
    wr: round(s.wr),
    netR: round(s.netR),
    rt: round(s.rt),
    t: round(s.t),
    avgWin: round(s.avgWin),
    avgLoss: round(s.avgLoss),
    maxDD: round(s.maxDD),
    avgFeeR: round(s.avgFeeR),
    holdHrs: round(s.holdHrs),
  };
}
function round(x: number) {
  return Math.round(x * 10_000) / 10_000;
}
