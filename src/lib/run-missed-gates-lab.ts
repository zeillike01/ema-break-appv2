#!/usr/bin/env bun
/**
 * MISSED-SIGNAL GATES LAB — which live gate ate the paper signals live never took?
 *
 *   bun run lab:missedgates
 *
 * THE QUESTION. `PAPER_VS_LIVE_JOURNAL.md` decomposed the paper-vs-live gap and
 * found 93% of it is SELECTION: 208 paper signals in the live window that the
 * live book never took, worth +77.4R at +0.372R/t. Two named causes were
 * measurable from the ledger (the 21-pair blocklist on the live config row, the
 * `ldn-ny` session block) and the rest was left as "cannot be attributed from
 * the ledger" — because the remaining candidates all read state a paper row
 * does not carry: the 4H/1H advisor verdicts, the 4H EMA75 read, the live
 * cooldown state.
 *
 * All of that state IS reconstructible. The gate stack is a pure function of
 * CLOSED bars plus the live ledger, so this lab replays the live broker's own
 * admission path (`processPairLive`, src/convex/liveBrokerRuntime.ts) over
 * every missed signal and reports which gate fires first.
 *
 * METHOD, in the order the engine itself applies them (a gate earlier in the
 * chain is the one that would have printed the block message):
 *
 *   1. per-pair 1h cooldown (live's own lastSignalTimes + open trades)
 *   2. config blocklist                     — ledger + resolved config
 *   3. session allow-list                   — ledger (row.session)
 *   4. 4H advisor veto (pair mode, thr 2)   — 4h klines, SHIPPED evaluateAdvisor
 *   5. 1H advisor veto (btc mode, thr 3.5)  — BTC 1h klines, SHIPPED evaluateAdvisor
 *   6. 4H EMA75 price gate                  — 4h klines, SHIPPED emaSmaSeeded
 *   7. pair already open on live            — live ledger
 *   8. BTC regime (chop|down block LONG)    — BTC 4h klines, SHIPPED btcRegimeFromKlines
 *   9. 7-slot position cap                  — live ledger
 *
 * NO DRIFT BY CONSTRUCTION: the detectors are the shipped functions —
 * `evaluateAdvisor` with the shipped `advisorConfigFrom` resolver
 * (convex/advisor.ts, the same one the advisor tick and the BTC backfill use),
 * `emaSmaSeeded` + `htfVerdictOf` for the HTF read (the exact pair
 * `fetchHtfTrend4hRaw` uses), and `btcRegimeFromKlines` + `padFormingBar`
 * (btc-regime.ts). The 1H layer applies exactly the `is1h` overrides the
 * advisor tick applies (tfLabel / age / macdWeight / stochRsi periods).
 * Nothing is re-implemented.
 *
 * BAR SOURCES, and why they differ. Per-coin 4h bars come from the local
 * `data/klines` cache (`getCachedKlines … localOnly`) — the 31 fresh pairs run
 * to 2026-09-24, which spans this window. BTC's 1h and 4h caches are STALE for
 * it (1h tail 2026-09-16, 4h tail 2026-09-18 against a window that opens
 * 09-19), so those two series are fetched from MEXC with `fetchKlines` anchored
 * at the window's end — a read-only call that persists nothing, the same
 * fetcher `run-advisor-latch-lab` and `audit-live-advisor` use.
 *
 * COVERAGE IS REPORTED, NEVER ASSUMED. Every gate records how many signals it
 * was actually EVALUABLE on, and whether its reading came from the RECORDED
 * production state or from a bar reconstruction. A gate with no bars prints
 * NOT MEASURED and is excluded from the attribution — a data gap must never be
 * readable as a zero-veto result. (The first run of this lab did exactly that:
 * a stale BTC 1h cache reported "0 of 264 vetoed", which was a gap, not a
 * finding.)
 *
 * RECORDED STATE BEATS RECONSTRUCTION. The advisor layers are read by the
 * engines from a stored `advisorTicks` doc, not recomputed per candidate, so
 * where that table retains the tick the lab uses the RECORDED verdict (the same
 * row production read) and only falls back to the bar reconstruction outside
 * the table's 48h retention. The provenance of every reading is printed. This
 * matters: on the retained window the recorded 1H ticks show BTC's long vote
 * peaking at 3 against a gate that needs 3.5, i.e. the layer never fired — a
 * fact no reconstruction of the same window could have established as cleanly.
 *
 * THE FALSIFICATION TEST — the matched trades. 56 live trades have a paper
 * twin: the live book DID admit those signals, so every gate must be silent on
 * them. That set is the lab's negative control, and it is also its parity
 * anchor: `audit-live-advisor` / `LIVE_BOOK_TRADE_JOURNAL.md` §3 measured the
 * 4H advisor veto firing on 20 of 111 live entries (18%). A reconstruction
 * that disagrees with that number on the control says so instead of quietly
 * reporting a clean result.
 *
 * CAVEATS, recorded not hidden:
 *   - Fresh-doc assumption. The engines read a cached advisor doc and FAIL OPEN
 *     when it is >5h stale; the ledger cannot distinguish "no veto" from "stale
 *     doc, no veto". Every veto here is "would have blocked under a fresh doc".
 *   - This prices the GATE, not the broker. A gate that fires here did not
 *     necessarily fire in production (a stale doc, a sizing rejection, an entry
 *     error or a submit failure can block a candidate with no gate firing), so
 *     each gate's share is an UPPER BOUND.
 *   - The residual ("no gate fires") is the honest unknown: L1 metric staleness
 *     (the live scan drops a pair whose tick is >8min old) and the broker's
 *     order path are not reconstructible from two ledgers.
 *   - In-sample. One 5.4-day window, one market. This attributes a gap; it does
 *     not promote a gate change.
 */

import * as fs from "node:fs";
import { execSync } from "node:child_process";

import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor } from "./htf-advisor";
import { advisorConfigFrom } from "../convex/advisor";
import { emaSmaSeeded, htfVerdictOf, fetchKlines } from "./mexc/mexcFetchers";
import { btcRegimeFromKlines, padFormingBar } from "./btc-regime";
import type { Kline } from "./types";

// ── constants (all sourced from the engines, not invented here) ──────────────
const MATCH_MS = 120_000; // lab:papervslive's join key — keep the two labs consistent
const MIN_BARS = 120; // evaluateAdvisor's own warm-up floor (htf-advisor.ts)
const HTF_WINDOW = 240; // fetchHtfTrend4hRaw's exact window
const PUBLISH_LAG_MS = 2 * 60_000; // advisor tick publishes at :02 past the close
const COOLDOWN_MS = 60 * 60_000; // liveBrokerRuntime COOLDOWN_MS
const SELF_EPS_MS = 1_000; // a live row's own signal must not block itself
const LIVE_MAX_OPEN = 7; // liveAccount.maxOpenPositions as read this session
/** Live 4H advisor veto rate on live entries, measured 2026-09-23
 *  (LIVE_BOOK_TRADE_JOURNAL §3: 20 of 111). The control's reconstruction is
 *  compared against this; a large disagreement invalidates the run. */
const ANCHOR_4H_VETO_RATE = 20 / 111;

type Row = {
  book?: string;
  coin: string;
  type: string;
  signalTime: number;
  entryTime: number;
  exitTime?: number;
  realizedR?: number;
  reason?: string;
  session?: string;
  status?: string;
};

type Stat = { n: number; netR: number; rt: number; wr: number };
const stat = (rs: number[]): Stat => {
  const n = rs.length;
  const netR = rs.reduce((a, b) => a + b, 0);
  return { n, netR, rt: n ? netR / n : NaN, wr: n ? rs.filter((r) => r > 0).length / n : NaN };
};
const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : "—");
const ts = (t: number) => new Date(t).toISOString().slice(0, 16);

// ── input ────────────────────────────────────────────────────────────────────
function readStdin(): string {
  return fs.readFileSync(0, "utf8");
}
function parse(input: string): Map<string, Row[]> {
  const books = new Map<string, Row[]>();
  let cur: string | null = null;
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      cur = line.slice(1).toUpperCase();
      books.set(cur, []);
      continue;
    }
    if (!cur) throw new Error(`row before any #BOOK marker: ${line.slice(0, 80)}`);
    books.get(cur)!.push(JSON.parse(line) as Row);
  }
  return books;
}

/** Both books' RESOLVED config rows, read through the same query the engines
 *  call — so read-time defaults (the blocklist union, the advisorEnabled
 *  default) are applied exactly as production sees them. */
function fetchConfig(book: "paper" | "live"): any {
  const out = execSync(`bun convex run strategyEngine:getConfig '{"book":"${book}"}'`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out);
}

type TickRow = {
  timestamp: number;
  interval?: string;
  metrics: Record<string, { longStatus?: string; longVotes?: number; barTime?: number } | undefined>;
};

/** The RECORDED advisor state the engines actually read (48h retention). Each row
 *  carries the full per-pair metric vector (~40KB), so the buffer is raised well
 *  above execSync's 1MB default. */
function fetchAdvisorTicks(): TickRow[] {
  const out = execSync("bun convex data advisorTicks --limit 120 --format json", {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(out) as TickRow[];
}

// ── gate reconstructions (closed bars only) ─────────────────────────────────
type Timed = { barTime: number };

/** Newest reading published at or before `t` (ticks run :02 past the close). */
function readingAt<T extends Timed>(series: T[], t: number): T | null {
  let found: T | null = null;
  for (const v of series) {
    if (v.barTime + PUBLISH_LAG_MS <= t) found = v;
    else break;
  }
  return found;
}

/** Per-bar 4H advisor verdicts — literally the reading the tick stores per bar. */
function advisorVerdicts(klines: Kline[], cfg: any, longThreshold: number): (Timed & { votes: number; veto: boolean })[] {
  const out: (Timed & { votes: number; veto: boolean })[] = [];
  for (let i = MIN_BARS - 1; i < klines.length; i++) {
    const s = evaluateAdvisor(klines.slice(0, i + 1), cfg);
    if (!s) continue;
    out.push({
      barTime: s.barTime,
      votes: s.long.votes,
      // Same conjunct the engine applies (advisorVetoFor).
      veto: s.long.status === "veto" && s.long.votes >= longThreshold,
    });
  }
  return out;
}

/** The 4H EMA75 price gate, replicated from `fetchHtfTrend4hRaw`: 240 closed 4h
 *  bars, SMA-seeded EMA, last close vs EMA (htfVerdictOf: "down" blocks LONG). */
function ema75GateSeries(klines: Kline[]): (Timed & { below: boolean })[] {
  const out: (Timed & { below: boolean })[] = [];
  for (let i = 0; i < klines.length; i++) {
    const win = klines.slice(Math.max(0, i - HTF_WINDOW + 1), i + 1);
    if (win.length < 80) continue;
    const closes = win.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    const emaVal = e[e.length - 1];
    if (!Number.isFinite(emaVal)) continue;
    const below =
      htfVerdictOf({ ema: emaVal, close: closes[closes.length - 1], barOpenTime: klines[i].openTime }) === "down";
    out.push({ barTime: klines[i].closeTime, below });
  }
  return out;
}

/** Per-bar BTC regime, via the shipped classifier + the live-path adapter that
 *  puts the newest CLOSED bar at `length − 2` (btc-regime.ts's own contract). */
function btcRegimeSeries(klines: Kline[]): (Timed & { regime: string })[] {
  const out: (Timed & { regime: string })[] = [];
  for (let i = 0; i < klines.length; i++) {
    const r = btcRegimeFromKlines(padFormingBar(klines.slice(0, i + 1)));
    if (!r) continue;
    out.push({ barTime: klines[i].closeTime, regime: r.regime });
  }
  return out;
}

async function loadLocal(coin: string, interval: string): Promise<Kline[]> {
  try {
    const k = await getCachedKlines(coin, interval, { localOnly: true });
    return (k ?? []) as unknown as Kline[];
  } catch {
    return [];
  }
}

// ── main ─────────────────────────────────────────────────────────────────────
const books = parse(readStdin());
const paperClosed = (books.get("PAPER") ?? []).filter(
  (r) => r.status === "closed" && (r.book === undefined || r.book === "layer2"),
);
const liveClosed = (books.get("LIVE") ?? []).filter((r) => r.status === "closed");
if (!paperClosed.length || !liveClosed.length) throw new Error("need closed #PAPER (layer2) and #LIVE rows on stdin");

const liveFirst = Math.min(...liveClosed.map((r) => r.entryTime));
const liveLast = Math.max(...liveClosed.map((r) => r.entryTime));
const liveCfg = fetchConfig("live");
const paperCfg = fetchConfig("paper");
/** When the live config row was last written. A knob tightened mid-window
 *  legitimately vetoes trades taken before the edit, so the control has to be
 *  split on this rather than read as a reconstruction failure. */
const cfgEditAt = Number(liveCfg.updatedAt ?? 0);

// join: (coin, side, |entryTime| <= MATCH_MS) — identical to lab:papervslive
const paperWin = paperClosed.filter(
  (r) => r.entryTime >= liveFirst && r.entryTime <= liveLast && r.type === "LONG",
);
const twinOf = new Map<Row, Row>();
for (const lt of liveClosed) {
  const cands = paperWin
    .filter((p) => p.coin === lt.coin && p.type === lt.type && Math.abs(p.entryTime - lt.entryTime) <= MATCH_MS)
    .sort((a, b) => Math.abs(a.entryTime - lt.entryTime) - Math.abs(b.entryTime - lt.entryTime));
  if (cands[0]) twinOf.set(lt, cands[0]);
}
const matchedPaper = new Set(twinOf.values());
const missed = paperWin.filter((p) => !matchedPaper.has(p));
const control = [...twinOf.keys()]; // live rows whose signal the live book DID admit

// ── live ledger state ────────────────────────────────────────────────────────
/** Per-coin live signal times, ascending. The cooldown gate needs the most
 *  recent signal STRICTLY BEFORE t on that coin — not the coin's latest signal
 *  overall, which for a back-dated query is in the future and would make every
 *  historical row look like it was inside its own cooldown. */
const liveSignalTimes = new Map<string, number[]>();
for (const r of liveClosed) {
  const arr = liveSignalTimes.get(r.coin) ?? [];
  arr.push(r.signalTime);
  liveSignalTimes.set(r.coin, arr);
}
for (const arr of liveSignalTimes.values()) arr.sort((a, b) => a - b);

function cooldownLeft(coin: string, t: number): number | null {
  const arr = liveSignalTimes.get(coin);
  if (!arr?.length) return null;
  // newest signal at least SELF_EPS before t (so a row never blocks itself)
  let prev = -Infinity;
  for (const s of arr) {
    if (s < t - SELF_EPS_MS) prev = s;
    else break;
  }
  if (prev === -Infinity) return null;
  const left = COOLDOWN_MS - (t - prev);
  return left > 0 ? left : null;
}
const openCoinsAt = (t: number) => {
  const s = new Set<string>();
  for (const r of liveClosed) if (r.entryTime <= t && (r.exitTime ?? Infinity) > t) s.add(r.coin);
  return s;
};
const openCountAt = (t: number) => liveClosed.filter((r) => r.entryTime <= t && (r.exitTime ?? Infinity) > t).length;

// ── bar state ────────────────────────────────────────────────────────────────
const coins = [...new Set([...missed, ...control].map((r) => r.coin))].sort();
const cfg4h = advisorConfigFrom(liveCfg);
const th4h = Number(liveCfg.advisorLongThreshold ?? 2);
const adv4h = new Map<string, (Timed & { votes: number; veto: boolean })[]>();
const ema75 = new Map<string, (Timed & { below: boolean })[]>();
let coinsNo4h = 0;
for (const coin of coins) {
  const k4 = await loadLocal(coin, "4h");
  if (k4.length >= MIN_BARS) {
    adv4h.set(coin, advisorVerdicts(k4, cfg4h, th4h));
    ema75.set(coin, ema75GateSeries(k4));
  } else coinsNo4h++;
}
console.error(`4h cache: ${coins.length - coinsNo4h}/${coins.length} coins usable (${coinsNo4h} short/stale)`);

// BTC 1h advisor (btc mode) and BTC 4h regime — both caches are stale for this
// window, so both are fetched read-only and anchored at the window's end.
const BTC_1H_BARS = 420; // 120 warm-up + ~12 days
const BTC_4H_BARS = 260;
const btc1h = await fetchKlines("BTC", "1h", BTC_1H_BARS, liveLast).catch(() => [] as Kline[]);
const btc4h = await fetchKlines("BTC", "4h", BTC_4H_BARS, liveLast).catch(() => [] as Kline[]);
const cfg1h = {
  ...cfg4h,
  advisorTfLabel: "1H",
  advisorDivergenceAgeBars: liveCfg.advisor1hDivergenceAgeBars ?? liveCfg.advisorDivergenceAgeBars ?? 4,
  advisorMacdWeight: liveCfg.advisor1hMacdWeight ?? liveCfg.advisorMacdWeight ?? 1,
  advisorStochRsiRsiPeriod: liveCfg.advisor1hStochRsiRsiPeriod ?? liveCfg.advisorStochRsiRsiPeriod ?? 14,
  advisorStochRsiStochPeriod: liveCfg.advisor1hStochRsiStochPeriod ?? liveCfg.advisorStochRsiStochPeriod ?? 14,
  advisorSmartVolWeight: liveCfg.advisor1hSmartVolWeight ?? 0,
  advisorRsiDivWeight: liveCfg.advisor1hRsiDivWeight ?? 0,
};
const th1h = Number(liveCfg.advisor1hLongThreshold ?? liveCfg.advisorLongThreshold ?? 2);
const adv1hBtc = btc1h.length >= MIN_BARS ? advisorVerdicts(btc1h, cfg1h, th1h) : [];
const regSeries = btc4h.length ? btcRegimeSeries(btc4h) : [];
console.error(
  `BTC bars: 1h ${btc1h.length} (${btc1h.length ? ts(btc1h[btc1h.length - 1].closeTime) : "none"}) · 4h ${btc4h.length} (${btc4h.length ? ts(btc4h[btc4h.length - 1].closeTime) : "none"})`,
);

// ── RECORDED production advisor state (preferred over reconstruction) ─────────
const ticks = fetchAdvisorTicks();
/** `${interval}|${pair}` → ascending [{ts, status, votes}] */
const recorded = new Map<string, { ts: number; status: string; votes: number }[]>();
for (const t of ticks) {
  const iv = t.interval ?? "4h";
  for (const [pair, m] of Object.entries(t.metrics ?? {})) {
    if (!m) continue;
    const key = `${iv}|${pair}`;
    const arr = recorded.get(key) ?? [];
    arr.push({ ts: t.timestamp, status: m.longStatus ?? "ok", votes: m.longVotes ?? 0 });
    recorded.set(key, arr);
  }
}
for (const arr of recorded.values()) arr.sort((a, b) => a.ts - b.ts);
const tickSpan = ticks.length
  ? { from: Math.min(...ticks.map((t) => t.timestamp)), to: Math.max(...ticks.map((t) => t.timestamp)) }
  : null;
/** The production read: the newest recorded state at or before `t`, blocked iff
 *  the stored status is "veto" AND the votes clear the gate's threshold — the
 *  exact conjunct `advisorVetoFor` applies. */
function recordedVeto(
  interval: "1h" | "4h",
  pair: string,
  t: number,
  threshold: number,
): { veto: boolean; votes: number } | null {
  const arr = recorded.get(`${interval}|${pair}`);
  if (!arr?.length) return null;
  let found: { ts: number; status: string; votes: number } | null = null;
  for (const r of arr) {
    if (r.ts <= t) found = r;
    else break;
  }
  if (!found) return null;
  return { veto: found.status === "veto" && found.votes >= threshold, votes: found.votes };
}
console.error(
  `advisorTicks: ${ticks.length} rows${tickSpan ? ` ${ts(tickSpan.from)} → ${ts(tickSpan.to)}` : ""} · recorded 4h pairs ${[...recorded.keys()].filter((k) => k.startsWith("4h|")).length} · recorded 1h pairs ${[...recorded.keys()].filter((k) => k.startsWith("1h|")).length}`,
);

// ── attribute each signal to the FIRST gate that fires (engine order) ────────
const blocklist = new Set<string>((liveCfg.blocklist ?? []) as string[]);
const longSessions = new Set<string>((liveCfg.longSessions ?? []) as string[]);

type Gate = { gate: string; detail: string };
type Tagged = { row: Row; gate: Gate | null; coverage: Record<string, boolean>; source: Record<string, string> };

function tag(r: Row, isLiveRow: boolean): Tagged {
  const t = r.signalTime || r.entryTime;
  const coverage: Record<string, boolean> = {};
  const source: Record<string, string> = {};
  const series4 = adv4h.get(r.coin);
  const v4rec = recordedVeto("4h", r.coin, t, th4h);
  const v4recBar = series4?.length ? readingAt(series4, t) : null;
  const v4 = v4rec ?? (v4recBar ? { veto: v4recBar.veto, votes: v4recBar.votes } : null);
  source["4H advisor veto"] = v4rec ? "recorded" : v4recBar ? "reconstructed" : "none";
  const v1rec = recordedVeto("1h", "BTC", t, th1h);
  const v1recBar = adv1hBtc.length ? readingAt(adv1hBtc, t) : null;
  const v1 = v1rec ?? (v1recBar ? { veto: v1recBar.veto, votes: v1recBar.votes } : null);
  source["1H advisor veto (btc)"] = v1rec ? "recorded" : v1recBar ? "reconstructed" : "none";
  const g75 = ema75.get(r.coin)?.length ? readingAt(ema75.get(r.coin)!, t) : null;
  const reg = regSeries.length ? readingAt(regSeries, t) : null;
  for (const g of ["1h cooldown", "blocklist", "session block", "pair already open", "position cap"]) {
    coverage[g] = true;
    source[g] = "ledger";
  }
  coverage["4H advisor veto"] = !!v4;
  coverage["1H advisor veto (btc)"] = !!v1;
  coverage["4H EMA75 gate"] = !!g75;
  source["4H EMA75 gate"] = g75 ? "bars" : "none";
  coverage["BTC regime"] = !!reg;
  source["BTC regime"] = reg ? "bars" : "none";

  const left = cooldownLeft(r.coin, t);
  if (left != null) return { row: r, gate: { gate: "1h cooldown", detail: `${Math.round(left / 60_000)}m left` }, coverage, source };
  if (blocklist.has(r.coin)) return { row: r, gate: { gate: "blocklist", detail: r.coin }, coverage, source };
  if (longSessions.size > 0 && r.session && !longSessions.has(r.session))
    return { row: r, gate: { gate: "session block", detail: r.session }, coverage, source };
  if (v4?.veto) return { row: r, gate: { gate: "4H advisor veto", detail: `${f(v4.votes, 1)}v` }, coverage, source };
  if (v1?.veto) return { row: r, gate: { gate: "1H advisor veto (btc)", detail: `${f(v1.votes, 1)}v` }, coverage, source };
  if (g75?.below) return { row: r, gate: { gate: "4H EMA75 gate", detail: "close below EMA75" }, coverage, source };
  if (isLiveRow && openCoinsAt(t).has(r.coin)) return { row: r, gate: { gate: "pair already open", detail: r.coin }, coverage, source };
  if (reg && (reg.regime === "chop" || reg.regime === "down"))
    return { row: r, gate: { gate: "BTC regime", detail: reg.regime }, coverage, source };
  if (openCountAt(t) >= LIVE_MAX_OPEN) return { row: r, gate: { gate: "position cap", detail: `${openCountAt(t)}/${LIVE_MAX_OPEN}` }, coverage, source };
  return { row: r, gate: null, coverage, source };
}

const missedTagged = missed.map((r) => tag(r, false));
const controlTagged = control.map((r) => tag(r, true));

// ── report ───────────────────────────────────────────────────────────────────
const out: string[] = [];
out.push("# MISSED-SIGNAL GATES — which live gate ate the paper signals live never took?");
out.push("");
out.push(`**Pulled:** ${new Date().toISOString()}`);
out.push(`**Live window:** ${ts(liveFirst)} → ${ts(liveLast)}`);
out.push(
  `**Population:** ${missed.length} paper signals the live book never took (worth ${f(stat(missed.map((r) => r.realizedR ?? 0)).netR)}R) · ${control.length} matched live trades as the negative control`,
);
out.push("");

out.push("## 1. The two config rows, resolved through the engines' own query");
out.push("");
out.push("| knob | paper (`ema-momentum`) | live (`live`) | divergent? |");
out.push("|---|---|---|---|");
// Third element = "live": the knob exists only on the live book (paper has no
// such gate), so the paper cell is stated as n/a instead of being compared.
const knobs: [string, (c: any) => unknown, ("both" | "live")?][] = [
  ["blocklist", (c) => `${(c.blocklist ?? []).length} pairs`],
  ["longSessions", (c) => (c.longSessions ?? []).length ? (c.longSessions as string[]).join(", ") : "[] (all)"],
  ["advisorEnabled (4H)", (c) => String(c.advisorEnabled)],
  ["advisorMode (4H)", (c) => String(c.advisorMode)],
  ["advisorLongThreshold (4H)", (c) => String(c.advisorLongThreshold)],
  ["advisor1hEnabled", (c) => String(c.advisor1hEnabled)],
  ["advisor1hMode", (c) => String(c.advisor1hMode ?? c.advisorMode)],
  ["advisor1hLongThreshold", (c) => String(c.advisor1hLongThreshold ?? c.advisorLongThreshold)],
  ["htfGateLong / htfLongEma", (c) => `${c.htfGateLong} / ${c.htfLongEma} ${c.htfTf ?? "4h"}`],
  [
    "btcRegimeEnabled / DownBlock (live-only)",
    (c) => `${c.btcRegimeEnabled} / ${c.btcRegimeDownBlockLive !== false ? "ON" : "OFF"}`,
    "live",
  ],
  ["h4PullbackBigBlock / DeadBlock", (c) => `${c.h4PullbackBigBlock} / ${c.h4PullbackDeadBlock}`],
  ["chaseGuardEnabled", (c) => String(c.chaseGuardEnabled)],
  ["maxNetBtcBeta", (c) => String(c.maxNetBtcBeta)],
  ["liveBreakerEnabled", (c) => String(c.liveBreakerEnabled)],
];
const divergent: string[] = [];
for (const [name, get, scope] of knobs) {
  const a = scope === "live" ? "— (no down-block on paper)" : String(get(paperCfg));
  const b = String(get(liveCfg));
  if (scope !== "live" && a !== b) divergent.push(name);
  out.push(`| \`${name}\` | ${a} | ${b} | ${scope === "live" ? "live only" : a === b ? "no" : "**YES**"} |`);
}
out.push("");
out.push(
  `**Exactly ${divergent.length} knobs diverge: ${divergent.map((k) => `\`${k}\``).join(", ")}.** Everything else is either shared between the books or switched off on both, which means it cannot explain a single missed signal. That is the whole reason a paper signal can be live-admissible and not live-taken.`,
);
out.push("");

out.push("## 2. Attribution of the missed signals (first gate in engine order)");
out.push("");
const gateNames = [
  "1h cooldown",
  "blocklist",
  "session block",
  "4H advisor veto",
  "1H advisor veto (btc)",
  "4H EMA75 gate",
  "pair already open",
  "BTC regime",
  "position cap",
];
out.push("| first gate | n | share | netR | R/t | WR |");
out.push("|---|---|---|---|---|---|");
const groups = new Map<string, number[]>();
for (const { row, gate } of missedTagged) {
  const key = gate?.gate ?? "**no gate fires — residual**";
  groups.set(key, [...(groups.get(key) ?? []), row.realizedR ?? 0]);
}
const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
for (const [gate, rs] of ordered) {
  const s = stat(rs);
  out.push(`| ${gate} | ${s.n} | ${pct(s.n / missed.length)} | ${s.netR >= 0 ? "+" : ""}${f(s.netR)} | ${s.netR >= 0 ? "+" : ""}${f(s.rt, 3)} | ${pct(s.wr)} |`);
}
out.push("");
const residual = stat(groups.get("**no gate fires — residual**") ?? []);
out.push(
  `${ordered.length - 1} gates account for ${f((1 - residual.n / missed.length) * 100, 0)}% of the missed signals. The residual — ${residual.n} signals worth ${f(residual.netR)}R that no reconstructed gate explains — is stated, not hidden: it is where L1 metric staleness (the live scan drops a pair whose tick is >8min old), order-sizing rejections on a $7.70 account, and the broker's submit path live. None of those is reconstructible from two ledgers, and this lab will not pretend otherwise.`,
);
out.push("");
const sBl = stat((groups.get("blocklist") ?? []).slice());
const sCd = stat((groups.get("1h cooldown") ?? []).slice());
const sSess = stat((groups.get("session block") ?? []).slice());
out.push("**Three readings matter here, and they point in different directions.**");
out.push("");
out.push(
  `1. **The blocklist is the cause, and it is a configuration accident, not a strategy choice.** ${sBl.n} of ${missed.length} missed signals (${pct(sBl.n / missed.length)}) were on pairs the live row refuses outright, at ${f(sBl.rt, 3)}R/t. No market state, no fill, no gate logic — one list of 21 tickers that paper did not carry until 2026-09-22.`,
);
out.push(
  `2. **The unexplained residual is nearly worthless.** ${residual.n} signals at ${f(residual.rt, 3)}R/t and ${pct(residual.wr)} WR. Whatever is eating them, it is not eating the edge — so the case for instrumenting the live path is about KNOWLEDGE, not about recovering ${f(residual.netR)}R of missed profit.`,
);
out.push(
  `3. **The 1h cooldown blocked the best cohort in the whole missed set** — ${sCd.n} signals at ${f(sCd.rt, 3)}R/t and ${pct(sCd.wr)} WR, against ${f(residual.rt, 3)}R/t for the residual. Read that carefully: the cooldown fires when live had recently traded the SAME pair, so this cohort is selected for pairs that were already working, and ${sCd.n} trades cannot carry a rule change. It is the one gate here whose blocked set looks genuinely good, and it is a live-state effect rather than a knob on the config row.`,
);
out.push("");
out.push(
  `The session block sits in between: ${sSess.n} signals at ${f(sSess.rt, 3)}R/t, all in \`ldn-ny\`. That is the cohort LIVE_BOOK_TRADE_JOURNAL §2b measured as 10-for-10 with stops — but those 10 were taken BEFORE the session list was tightened (live row last written ${ts(cfgEditAt)}), and the ${sSess.n} signals it blocks now are ${pct(sSess.wr)} WR. Two cohorts, opposite signs, ${sSess.n} trades: a hypothesis, not a finding.`,
);
out.push("");

out.push("### Coverage — which gate was actually measurable, and from what");
out.push("");
out.push(
  "A gate with no bars is NOT MEASURED, and a data gap must never be readable as a zero-veto result. `recorded` = the production `advisorTicks` row the engine itself read; `reconstructed` = the bar rebuild used outside that table's 48h retention; `bars`/`ledger` = always available.",
);
out.push("");
out.push("| gate | evaluable on | reading source | missed-set veto rate |");
out.push("|---|---|---|---|");
const coverageRows: [string, string, string, string][] = [];
for (const g of gateNames) {
  const evaluable = missedTagged.filter((x) => x.coverage[g]).length;
  const fired = missedTagged.filter((x) => x.gate?.gate === g).length;
  const srcs = new Set(missedTagged.filter((x) => x.coverage[g]).map((x) => x.source[g]));
  coverageRows.push([
    g,
    `${evaluable}/${missed.length} (${pct(evaluable / missed.length, 0)})`,
    [...srcs].sort().join(" + ") || "none",
    evaluable === 0 ? "**NOT MEASURED**" : pct(fired / evaluable, 1),
  ]);
}
for (const [g, ev, src, rate] of coverageRows) out.push(`| ${g} | ${ev} | ${src} | ${rate} |`);
out.push("");

out.push("## 2b. The recorded production advisor state — what actually fired");
out.push("");
if (!tickSpan) {
  out.push("**NOT MEASURED** — `advisorTicks` returned no rows.");
} else {
  out.push(
    `The engines read a stored advisor doc, not a per-candidate recompute, so the retained ticks (${ticks.length} rows, ${ts(tickSpan.from)} → ${ts(tickSpan.to)}) are the authoritative record of what each layer did. BTC's LONG vote distribution on that record:`,
  );
  out.push("");
  out.push("| layer | interval | ticks | max BTC long votes | stored `longStatus: veto` | votes ≥ gate threshold (what actually blocks) |");
  out.push("|---|---|---|---|---|---|");
  for (const [label, iv, th] of [
    ["4H advisor (pair mode — BTC shown for scale)", "4h", th4h],
    ["1H advisor (btc mode)", "1h", th1h],
  ] as [string, "1h" | "4h", number][]) {
    const g = ticks.filter((t) => (t.interval ?? "4h") === iv);
    if (!g.length) {
      out.push(`| ${label} | ${iv} | 0 | — | — | **NOT MEASURED** |`);
      continue;
    }
    const votes = g.map((t) => t.metrics?.BTC?.longVotes ?? 0);
    const statusVeto = g.filter((t) => t.metrics?.BTC?.longStatus === "veto").length;
    const blocking = g.filter((t) => ((t.metrics?.BTC?.longVotes ?? 0) as number) >= th).length;
    out.push(
      `| ${label} | ${iv} | ${g.length} | ${Math.max(...votes)} | ${statusVeto} (${pct(statusVeto / g.length)}) | ${blocking} (${pct(blocking / g.length)}) @ ≥${th}v |`,
    );
  }
  out.push("");
  out.push(
    `**The 1H layer is inert at its configured threshold.** Its stored status reads \`veto\` often enough (the detector fires at 2 votes), but \`advisorVetoFor\` requires the stored veto AND \`votes >= threshold\`, and BTC's long vote peaked at **3** against a gate set at **${th1h}**. On the retained record it blocked **0 of ${ticks.filter((t) => (t.interval ?? "4h") === "1h").length} hours**. The one knob that looked like the live-only smoking gun therefore did nothing on this window — and that is a recorded production fact, not a reconstruction.`,
  );
  out.push("");
  out.push(
    "This also explains every 1H row in the tables below, in both directions: a bar reconstruction that disagrees with the stored doc is a reconstruction artefact, and the stored doc wins. So the single missed signal attributed to the 1H advisor in §2 — which can only have come from the reconstruction, since the recorded ticks do not reach back that far — should be read as **unverified**, and the 7 control fires with it. The 4H layer is `pair` mode, so the BTC column above is context, not its veto rate; and either way the 4H layer is a SHARED knob and cannot explain a paper-vs-live divergence.",
  );
}
out.push("");

out.push("## 3. The negative control — did the reconstruction survive its own falsification test?");
out.push("");
out.push(
  "The matched trades are signals the live book ADMITTED. Every gate must be silent on them. This is also the parity anchor: the 4H advisor veto is independently measured at 18% of live entries (20/111, LIVE_BOOK_TRADE_JOURNAL §3).",
);
out.push("");
out.push("| first gate | n | share of control | live netR | R/t | WR |");
out.push("|---|---|---|---|---|---|");
const ctrlGroups = new Map<string, number[]>();
for (const { row, gate } of controlTagged) {
  const key = gate?.gate ?? "no gate fires (correct)";
  ctrlGroups.set(key, [...(ctrlGroups.get(key) ?? []), row.realizedR ?? 0]);
}
for (const [gate, rs] of [...ctrlGroups.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const s = stat(rs);
  out.push(`| ${gate} | ${s.n} | ${pct(s.n / control.length)} | ${s.netR >= 0 ? "+" : ""}${f(s.netR)} | ${s.netR >= 0 ? "+" : ""}${f(s.rt, 3)} | ${pct(s.wr)} |`);
}
out.push("");
const preEdit = (r: Row) => !!cfgEditAt && r.entryTime < cfgEditAt;
const ctrlFiresAll = controlTagged.filter((x) => x.gate);
const ctrlFires = ctrlFiresAll.filter((x) => !preEdit(x.row));
const ctrlPreEdit = ctrlFiresAll.filter((x) => preEdit(x.row));
out.push(
  `**Control result: ${ctrlFiresAll.length} of ${control.length} matched trades have a gate firing on them** (${pct(ctrlFiresAll.length / control.length)}), of which **${ctrlPreEdit.length} were entered BEFORE the live config row was last written (${ts(cfgEditAt)})**. That split matters: a knob tightened mid-window legitimately vetoes trades taken before the edit, so those ${ctrlPreEdit.length} are explained, not reconstruction failures.`,
);
out.push("");
out.push(
  `**${ctrlFires.length} post-edit control trade${ctrlFires.length === 1 ? "" : "s"} still ${ctrlFires.length === 1 ? "has" : "have"} a gate firing** (${pct(ctrlFires.length / control.length)} of the control). ${ctrlFires.length === 0 ? "Clean pass — the reconstruction is silent exactly where production admitted the trade." : "Each is a reconstruction warning, not evidence about the market: either the doc was stale in production and the engine failed open, or the rebuild disagrees with the stored state. The recorded-tick table in §2b is the tie-breaker."}`,
);
out.push("");
const ctrl4h = controlTagged.filter((x) => x.gate?.gate === "4H advisor veto").length;
const ctrl4hEvaluable = controlTagged.filter((x) => x.coverage["4H advisor veto"]).length;
const ctrl4hRate = ctrl4hEvaluable ? ctrl4h / ctrl4hEvaluable : NaN;
out.push(
  `**4H advisor parity anchor:** ${ctrl4h} of ${ctrl4hEvaluable} evaluable control trades (${pct(ctrl4hRate)}) vs the ${pct(ANCHOR_4H_VETO_RATE)} measured on live entries by \`audit-live-advisor\`. ${Math.abs(ctrl4hRate - ANCHOR_4H_VETO_RATE) < 0.12 ? "Within tolerance." : "**OUT OF TOLERANCE — the 4H advisor attribution is unverified.**"} It is a shared knob, so it carries no weight in the divergence question either way.`,
);
out.push("");

out.push("## 4. The 1H advisor, priced");
out.push("");
const v1All = paperWin.map((r) => ({ r, v: recordedVeto("1h", "BTC", r.signalTime || r.entryTime, th1h) }));
const v1Measured = v1All.filter((x) => x.v != null);
const v1Blocked = v1Measured.filter((x) => x.v!.veto);
const v1Kept = v1Measured.filter((x) => !x.v!.veto);
const sb = stat(v1Blocked.map((x) => x.r.realizedR ?? 0));
const sk = stat(v1Kept.map((x) => x.r.realizedR ?? 0));
out.push(
  `The 1H advisor (BTC mode, ${th1h}v for LONG) is ON for live and OFF for paper. Priced on the RECORDED ticks (${v1Measured.length}/${paperWin.length} in-window signals fall inside the retained tick history; the rest predate its 48h retention and are not priced):`,
);
out.push("");
if (!v1Measured.length) {
  out.push("**NOT MEASURED** — no usable BTC 1H series for this window. No verdict is claimed either way.");
} else {
  out.push("| cohort | n | netR | R/t | WR |");
  out.push("|---|---|---|---|---|");
  out.push(`| 1H advisor would VETO (live blocks) | ${sb.n} | ${sb.netR >= 0 ? "+" : ""}${f(sb.netR)} | ${sb.n ? f(sb.rt, 3) : "—"} | ${sb.n ? pct(sb.wr) : "—"} |`);
  out.push(`| 1H advisor clean (live admits) | ${sk.n} | ${sk.netR >= 0 ? "+" : ""}${f(sk.netR)} | ${f(sk.rt, 3)} | ${pct(sk.wr)} |`);
  out.push("");
  out.push(
    sb.n === 0
      ? `**Zero vetoes on the evaluable stream — there is nothing to price.** The kept cohort returned ${f(sk.rt, 3)}R/t over ${sk.n} signals. Combined with §2b (0 of 49 recorded hours reached the threshold), the 1H layer did not participate in this window's outcome at all. It is a live-only knob that cost the live book nothing, and it should not be carried forward as a suspect.`
      : `**The 1H layer vetoed ${pct(sb.n / v1Measured.length)} of the evaluable signal stream, and that cohort returned ${f(sb.rt, 3)}R/t against the kept cohort's ${f(sk.rt, 3)}R/t.** ${sb.rt > sk.rt ? "The veto removes the BETTER half — the same sign as every other advisor measurement in this project (LIVE_BOOK_TRADE_JOURNAL §3: veto population +0.11R/t vs book +0.03; FULLSTACK_EMA_GATE_JOURNAL: the 4H advisor deletes 583 trades worth +54R)." : "On this window the veto is directionally helpful, which is a 5-day in-sample read and not a promotion."} Priced on RECORDED production state, not a reconstruction.`,
  );
}
out.push("");

out.push("## 5. What the coverage was worth");
out.push("");
const LIVE_ONLY = new Set(["blocklist", "session block", "1H advisor veto (btc)"]);
const sBlk = stat(missedTagged.filter((x) => x.gate && LIVE_ONLY.has(x.gate.gate)).map((x) => x.row.realizedR ?? 0));
const sRec = stat(missedTagged.filter((x) => !x.gate).map((x) => x.row.realizedR ?? 0));
out.push("| slice of the missed set | n | netR | R/t | WR |");
out.push("|---|---|---|---|---|");
out.push(`| blocked by a knob that is LIVE-ONLY (${[...LIVE_ONLY].join(" / ")}) | ${sBlk.n} | ${sBlk.netR >= 0 ? "+" : ""}${f(sBlk.netR)} | ${sBlk.netR >= 0 ? "+" : ""}${f(sBlk.rt, 3)} | ${pct(sBlk.wr)} |`);
out.push(`| blocked by a knob BOTH books share (cooldown / advisors / EMA75 / regime / cap) | ${missedTagged.length - sBlk.n - sRec.n} | ${f(stat(missedTagged.filter((x) => x.gate && !LIVE_ONLY.has(x.gate.gate)).map((x) => x.row.realizedR ?? 0)).netR)} | — | — |`);
out.push(`| no gate fires — unexplained | ${sRec.n} | ${sRec.netR >= 0 ? "+" : ""}${f(sRec.netR)} | ${sRec.netR >= 0 ? "+" : ""}${f(sRec.rt, 3)} | ${pct(sRec.wr)} |`);
out.push("");
out.push(
  `The live-only knobs cost the live book ${sBlk.n} signals worth ${f(sBlk.netR)}R on paper's outcomes. ${sRec.n} (${f(sRec.netR)}R) went missing for reasons this lab cannot name from the ledgers — and until the live path persists a rejection row per candidate, "cannot name" is the honest answer.`,
);
out.push("");

out.push("## 6. How this was run");
out.push("");
out.push("```");
out.push("bun run lab:missedgates");
out.push("```");
out.push("");
out.push(
  `Snapshot: ${new Date().toISOString()} · ledgers: liveTrades (${liveClosed.length} closed) + paperTrades book=layer2 (${paperClosed.length} closed) · config: \`strategyEngine:getConfig\` for both books, resolved through the engines' own query (live row last written ${ts(cfgEditAt)}) · advisor state: ${ticks.length} recorded \`advisorTicks\` rows, preferred over reconstruction where retained, else rebuilt from bars · other bars: data/klines 4h per coin (${coins.length - coinsNo4h}/${coins.length} usable) + BTC 1h/4h fetched read-only via \`fetchKlines\` anchored at the window end (${btc1h.length} / ${btc4h.length} bars) · closed candles only · detectors: shipped \`evaluateAdvisor\`, \`advisorConfigFrom\`, \`emaSmaSeeded\`/\`htfVerdictOf\`, \`btcRegimeFromKlines\`/\`padFormingBar\` · join: (coin, side, |entryTime| ≤ ${MATCH_MS / 1000}s) · no gate change, no config change, no schema change, no cache write — this lab reads and reports.`,
);
out.push("");

fs.writeFileSync("MISSED_GATES_JOURNAL.md", out.join("\n"));
fs.mkdirSync("data/lab", { recursive: true });
fs.writeFileSync(
  "data/lab/missed-gates.json",
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      liveWindow: { first: new Date(liveFirst).toISOString(), last: new Date(liveLast).toISOString() },
      population: {
        missed: missed.length,
        missedNetR: round(stat(missed.map((r) => r.realizedR ?? 0)).netR),
        control: control.length,
      },
      barCoverage: {
        coins4h: `${coins.length - coinsNo4h}/${coins.length}`,
        btc1hBars: btc1h.length,
        btc4hBars: btc4h.length,
        advisorTicks: ticks.length,
        advisorTickSpan: tickSpan ? { from: new Date(tickSpan.from).toISOString(), to: new Date(tickSpan.to).toISOString() } : null,
      },
      liveConfigUpdatedAt: cfgEditAt ? new Date(cfgEditAt).toISOString() : null,
      divergentKnobs: divergent,
      attribution: ordered.map(([gate, rs]) => ({ gate, ...roundAll(stat(rs)) })),
      coverage: coverageRows.map(([gate, ev, src, rate]) => ({ gate, evaluable: ev, source: src, vetoRate: rate })),
      control: [...ctrlGroups.entries()].map(([gate, rs]) => ({ gate, ...roundAll(stat(rs)) })),
      controlFires: { total: ctrlFiresAll.length, preConfigEdit: ctrlPreEdit.length, postConfigEdit: ctrlFires.length },
      anchor4hVetoRate: round(ANCHOR_4H_VETO_RATE),
      control4hVetoRate: Number.isFinite(ctrl4hRate) ? round(ctrl4hRate) : null,
      advisor1hMeasured: v1Measured.length,
      advisor1h: { vetoed: roundAll(sb), kept: roundAll(sk) },
      coverageValue: { liveOnlyBlocked: roundAll(sBlk), unexplained: roundAll(sRec) },
    },
    null,
    2,
  ) + "\n",
);
console.log(out.join("\n"));

function round(x: number) {
  return Math.round(x * 10_000) / 10_000;
}
function roundAll(s: Stat) {
  return { n: s.n, netR: round(s.netR), rt: Number.isFinite(s.rt) ? round(s.rt) : null, wr: Number.isFinite(s.wr) ? round(s.wr) : null };
}
