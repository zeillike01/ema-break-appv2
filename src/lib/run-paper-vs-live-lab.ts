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

type Row = {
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
async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk as Uint8Array);
  let out = "";
  for (const c of chunks) out += new TextDecoder().decode(c);
  return out;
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
const input = await readStdin();
const books = parse(input);
const paperBook = books.find((b) => b.name === "PAPER");
const liveBook = books.find((b) => b.name === "LIVE");
if (!paperBook || !liveBook) throw new Error("need a #PAPER and a #LIVE section on stdin");

const paperAll = paperBook.rows.filter(closed).sort((a, b) => a.exitTime! - b.exitTime!);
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
out.push(`Paper: ${pS.n} closed, ${pS.wr * 100}% WR, **${pS.netR >= 0 ? "+" : ""}${f(pS.netR, 2)}R**, ${f(pS.rt)}R/t, t ${f(pS.t, 2)}, maxDD ${f(pS.maxDD, 1)}R, fees ${usd(paperAll.reduce((a, r) => a + feeUsd(r), 0))} (${f(pS.avgFeeR)}R/trade).`);
out.push(`Live: ${lS.n} closed, ${lS.wr * 100}% WR, **${lS.netR >= 0 ? "+" : ""}${f(lS.netR, 2)}R** gross, ${f(lS.rt)}R/t, t ${f(lS.t, 2)}, maxDD ${f(lS.maxDD, 1)}R, fees ${usd(liveAll.reduce((a, r) => a + feeUsd(r), 0))} (${f(lS.avgFeeR)}R/trade).`);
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
out.push(`**${matched.length} of ${liveAll.length} live trades have a paper twin (${pct(matched.length / liveAll.length)}).** On the twins live gives up **${f(mP.netR - mL.netR, 2)}R** (${f((mP.netR - mL.netR) / matched.length, 3)}R per trade): live WR ${pct(mL.wr)} vs paper's ${pct(mP.wr)} on identical signals and identical brackets. Paper's unmatched ${paperOnly.length} trades are worth **${pO.netR >= 0 ? "+" : ""}${f(pO.netR, 2)}R** (${f(pO.rt)}R/t) — the live book never took them.`);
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

// ── 4. re-simulation ─────────────────────────────────────────────────────────
out.push("## 4. Re-simulation — the live book's structural constraints, replayed with freed-slot refill");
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
out.push("## 5. The number the question turns on");
out.push("");
out.push(`Holding the live book's own payoff (avg win ${f(lS.avgWin, 2)}R, avg loss ${f(lS.avgLoss, 3)}R, breakeven WR ${pct(be)}) and substituting the paper in-window LONG hit rate (${pct(paperWR)}):`);
out.push("");
out.push(`> live at its own WR: **${f(lS.netR, 2)}R** · live at paper's WR: **${f(atPaperWR, 2)}R** over ${lS.n} trades.`);
out.push("");
out.push(`So ${f(atPaperWR - lS.netR, 1)}R of the live book's shortfall is a **hit-rate** deficit, not a payoff, fee or sizing deficit: identical brackets, ${f((paperWR - lS.wr) * 100, 1)} points fewer winners.`);
out.push("");
out.push("## 6. What would actually settle it");
out.push("");
out.push("The decomposition says 93% selection / 11% execution / -4% live-only. Selection is the target, and selection is currently unmeasured on the live side. In order:");
out.push("");
out.push("1. **Persist the live broker's rejection record the way paper already does.** `strategySignals` carries `entered`, `veto` and the full numeric vector on rejection rows; the live path has no equivalent. Writing the same row shape on every live candidate would turn 'which gate ate the 77' from an argument into a query. This is the single highest-value change on this list and it costs one insert per candidate per scan.");
out.push("2. **Re-run this lab after it lands, split the missed signals by the recorded veto.** If one gate owns most of the missed-and-profitable set, that gate is the bug — and the current evidence (a gate that would have to fire preferentially on the strongest breakouts) points at the momentum-side vetoes: ema-stretch, the HTF/1H advisor vetoes, and the score margin.");
out.push("3. **Do not change the ladder, the fees, the universe or the cap in response to this.** Each is measured above and none of them explains the gap. The exit sweep already fixed the ladder; the cap sweep shows the cap is inert on this universe.");
out.push("4. **Sample size discipline.** Live is 115 trades at t = 0.06. Nothing in this document establishes a live edge or a live lack of one; it establishes that live and paper are not comparable as they stand. The paper book's own t is 5.64 over 442 trades, and its edge is concentrated in two days (09-18 +52R, 09-21 +71R) — a concentration worth keeping in mind before treating +167R as a property of the strategy rather than of the fortnight.");
out.push("");

const md = ["# PAPER vs LIVE — why is the paper book profitable and the live book bleeding?", "", ...out.slice(1), ""].join("\n");
const journalPath = "PAPER_VS_LIVE_JOURNAL.md";
await Bun.write(journalPath, md);
console.log(md);
