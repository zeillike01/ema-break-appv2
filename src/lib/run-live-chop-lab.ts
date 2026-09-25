/**
 * LIVE CHOP LAB — `bun run lab:livechop`
 *
 *   bun convex data liveTrades --limit 1000 --format jsonLines | bun run lab:livechop
 *
 * THE QUESTION (asked 2026-09-25, mid-drawdown): the live book lost 19.55R over
 * four consecutive losing days (09-22 → 09-25) and the operator asks the obvious
 * one — "were we caught in a choppy market, and how do we avoid trading it?"
 *
 * Two chop-avoidance mechanisms already exist in this tree and both were REFUTED
 * on the 6-month grid:
 *   - `chop-gate.ts` (4H Kaufman ER floor, ships OFF): floors at 0.25/0.30/0.35
 *     bought a wash — the ER < 0.20 band, the cohort a floor is built to remove,
 *     was the WEAKEST bleed (+0.014 R/t over 1,176 trades) while 0.25–0.30 was
 *     the negative band (−0.039). Δ net R was negative at every floor.
 *   - `displacement.ts` (structure-shift confirmation, NOT armed): the metric is
 *     aimed at the right cohort (setups that never displaced the prior pivot run
 *     −0.951 R/t at 6.1% WR, 19.4% of the book) but every way of ACTING on it
 *     was worse (Δ −0.073 R/t break timing, −0.097 confirm timing).
 *
 * What neither lab can answer is whether THIS drawdown was chop and what the
 * gates would have done to THESE rows. That is this lab's whole job: classify
 * the live window with the shipped readings and join every live row to them.
 *
 *   - ER(10) on closed 4H bars, computed with the SHIPPED `efficiencyRatio`
 *     (imported from chop-gate.ts, so the lab cannot drift from the gate);
 *   - UBI(t) — the Universe Breadth Index from the dd-reduction lab
 *     (#pairs with 15m EMA50 rising over 4h − falling) / n;
 *   - both read at the entry bar on CLOSED candles only, fail-open on missing
 *     history, exactly like the shipped gate.
 *
 * READ THE VERDICT CAREFULLY: any counterfactual over 115 live rows is an
 * in-sample lower bound on one window (the same caveat class as the rung table
 * in LIVE_BOOK_TRADE_JOURNAL §2) — it diagnoses, it does not promote.
 */
import fs from "node:fs";
import path from "node:path";

import { efficiencyRatio } from "./chop-gate";

const KLINE_DIR = path.join(process.cwd(), "data", "klines");
const BAR_15M = 15 * 60_000;
const BAR_4H = 4 * 3_600_000;
const UBI_LOOKBACK = 16; // 4h of 15m bars — the dd-reduction lab's definition

type Series = {
  pair: string;
  t15: number[];
  c15: number[];
  ema50: number[];
  t4: number[];
  c4: number[];
};

/** Last index whose bar has CLOSED at or before `t` (closed candles only). */
function lastClosed(ts: number[], barMs: number, t: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid]! + barMs <= t) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function loadSeries(): Map<string, Series> {
  const out = new Map<string, Series>();
  for (const f of fs.readdirSync(KLINE_DIR)) {
    const m = /^(.+)-15m\.json$/.exec(f);
    if (!m) continue;
    const pair = m[1]!;
    const j = JSON.parse(fs.readFileSync(path.join(KLINE_DIR, f), "utf8")) as {
      time: number[];
      close: number[];
    };
    const k4 = path.join(KLINE_DIR, `${pair}-4h.json`);
    const j4 = fs.existsSync(k4)
      ? (JSON.parse(fs.readFileSync(k4, "utf8")) as { time: number[]; close: number[] })
      : { time: [], close: [] };
    const k = 2 / 51;
    let e = j.close[0]!;
    const ema50 = j.close.map((c, i) => {
      e = i === 0 ? c : c * k + e * (1 - k);
      return e;
    });
    out.set(pair, { pair, t15: j.time, c15: j.close, ema50, t4: j4.time, c4: j4.close });
  }
  return out;
}

/**
 * Data-coverage guards. The kline cache holds legacy pairs from an older
 * universe (BTC, ETH and nine others stop in mid-September — they are NOT in
 * LAYER1_PAIRS, so `fetch-kline-cache.ts` deliberately will not refresh them).
 * A reading that silently included them would be a frozen vote inside every
 * UBI and a constant ER in every tape column, so a pair only counts once its
 * series actually reaches the read time.
 */
function covers15(s: Series, t: number): boolean {
  const last = s.t15.length > 0 ? s.t15[s.t15.length - 1]! + BAR_15M : 0;
  return t - last < 2 * BAR_15M; // data must reach within two bars of the read
}
function covers4h(s: Series, t: number): boolean {
  const last = s.t4.length > 0 ? s.t4[s.t4.length - 1]! + BAR_4H : 0;
  return t - last < 2 * BAR_4H;
}

/** ER(10) on the pair's closed 4H closes at `t` (undefined = fail open). */
function erAt(s: Series, t: number): number | undefined {
  if (!covers4h(s, t)) return undefined;
  const i = lastClosed(s.t4, BAR_4H, t);
  if (i < 0) return undefined;
  return efficiencyRatio(s.c4.slice(0, i + 1), 10);
}

/** Median ER(10) across every pair whose 4H data reaches `t` — the tape itself. */
function medianEr(series: Series[], t: number): number | undefined {
  const vals = series.map((s) => erAt(s, t)).filter((x): x is number => x !== undefined);
  if (vals.length === 0) return undefined;
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)];
}

/** UBI(t): breadth of the tracked universe at `t` (the dd-reduction definition). */
function ubiAt(series: Map<string, Series>, t: number): { ubi: number; n: number } {
  let up = 0;
  let down = 0;
  let n = 0;
  for (const s of series.values()) {
    if (!covers15(s, t)) continue;
    const i = lastClosed(s.t15, BAR_15M, t);
    if (i < UBI_LOOKBACK) continue;
    n++;
    const a = s.ema50[i]!;
    const b = s.ema50[i - UBI_LOOKBACK]!;
    if (a > b) up++;
    else if (a < b) down++;
  }
  return { ubi: n > 0 ? (up - down) / n : NaN, n };
}

type LiveRow = {
  coin: string;
  type: string;
  status: string;
  entryTime: number;
  exitTime?: number;
  realizedR?: number;
  pnlUsd?: number;
  session?: string;
  btcTrendAtEntry?: string;
  htfTrend1h?: string;
};

type Trade = LiveRow & {
  r: number;
  day: string;
  er?: number;
  ubi: number;
};

type Band = { label: string; test: (x: number) => boolean };

const ER_BANDS: Band[] = [
  { label: "< 0.20 (pure weave)", test: (x) => x < 0.2 },
  { label: "0.20 – 0.25", test: (x) => x >= 0.2 && x < 0.25 },
  { label: "0.25 – 0.30", test: (x) => x >= 0.25 && x < 0.3 },
  { label: ">= 0.30 (trending)", test: (x) => x >= 0.3 },
];

const UBI_BANDS: Band[] = [
  { label: "<= -0.5 (broad down)", test: (x) => x <= -0.5 },
  { label: "-0.5 .. -0.2", test: (x) => x > -0.5 && x < -0.2 },
  { label: "-0.2 .. +0.2 (chop)", test: (x) => x >= -0.2 && x <= 0.2 },
  { label: "+0.2 .. +0.5", test: (x) => x > 0.2 && x <= 0.5 },
  { label: ">= +0.5 (broad up)", test: (x) => x > 0.5 },
];

function stats(rows: Trade[]): { n: number; netR: number; rPerTrade: number; wr: number } {
  const n = rows.length;
  const netR = rows.reduce((a, t) => a + t.r, 0);
  const wins = rows.filter((t) => t.r > 0).length;
  return { n, netR, rPerTrade: n ? netR / n : NaN, wr: n ? (wins / n) * 100 : NaN };
}

function main(): void {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) throw new Error("no liveTrades JSONL on stdin — see the header for the pipe command");
  const rows = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as LiveRow);
  const closed = rows.filter((r) => typeof r.realizedR === "number" && r.exitTime);
  const series = loadSeries();

  const trades: Trade[] = closed.map((r) => {
    const s = series.get(r.coin);
    return {
      ...r,
      r: r.realizedR!,
      day: new Date(r.entryTime).toISOString().slice(0, 10),
      er: s ? erAt(s, r.entryTime) : undefined,
      ubi: ubiAt(series, r.entryTime).ubi,
    };
  });
  trades.sort((a, b) => a.entryTime - b.entryTime);

  const w = (s = ""): void => console.log(s);
  const withEr = trades.filter((t) => t.er !== undefined);
  const warm = [...series.values()][0]!;
  const allSeries = [...series.values()];
  const head = trades.length ? trades[trades.length - 1]!.entryTime : Date.now();
  const live = allSeries.filter((s) => covers15(s, head));
  const span = trades.length
    ? `${new Date(trades[0]!.entryTime).toISOString().slice(0, 16)} -> ${new Date(trades[trades.length - 1]!.entryTime).toISOString().slice(0, 16)} UTC`
    : "no trades";

  w("=".repeat(96));
  w("LIVE CHOP LAB — was the drawdown chop, and what would the chop rules have done to it?");
  w("=".repeat(96));
  w(`${trades.length} closed live rows · ${span} · ER from data/klines (4h) · UBI over the fresh universe`);
  w(
    `data head (${warm.pair}): 15m ${new Date(warm.t15[warm.t15.length - 1]! + BAR_15M).toISOString().slice(0, 16)}Z · 4h ${new Date(warm.t4[warm.t4.length - 1]! + BAR_4H).toISOString().slice(0, 16)}Z`,
  );
  w(`rows with a 4H ER read: ${withEr.length}/${trades.length} (missing/stale pair cache = fail-open, not zero)`);
  w(
    `pairs whose data covers the window: ${live.length}/${allSeries.length} — the other ${allSeries.length - live.length} are legacy pairs outside LAYER1_PAIRS (stale mid-September, never refreshed), excluded from UBI and from the tape column`,
  );
  w();

  // ── Daily tape classification ─────────────────────────────────────────────
  w("── THE TAPE BY DAY (UTC) — was it chop? ──");
  w("  day        n    netR   median 4H ER   UBI mean   live R/t");
  const days = [...new Set(trades.map((t) => t.day))].sort();
  for (const d of days) {
    const dayTrades = trades.filter((t) => t.day === d);
    // UBI sampled hourly + the 4H ER of BTC at each sample, so the day gets a
    // tape reading that does not depend on where the trades happened to fall.
    const t0 = Date.parse(`${d}T00:00:00Z`);
    const samples: number[] = [];
    const ers: number[] = [];
    for (let h = 0; h < 24; h++) {
      const t = t0 + h * 3_600_000;
      if (t > Date.now()) break;
      const u = ubiAt(series, t).ubi;
      if (Number.isFinite(u)) samples.push(u);
      const e = medianEr(live, t);
      if (e !== undefined) ers.push(e);
    }
    const ubiMean = samples.reduce((a, b) => a + b, 0) / (samples.length || 1);
    const erMean = ers.reduce((a, b) => a + b, 0) / (ers.length || 1);
    const m = stats(dayTrades);
    w(
      `  ${d} ${String(dayTrades.length).padStart(3)} ${m.netR.toFixed(2).padStart(8)} ${erMean.toFixed(3).padStart(11)} ${ubiMean.toFixed(3).padStart(11)} ${m.rPerTrade.toFixed(2).padStart(10)}`,
    );
  }
  w();

  // ── Live rows by chop reading ─────────────────────────────────────────────
  const bandTable = (name: string, bands: Band[], pick: (t: Trade) => number | undefined): void => {
    w(`── LIVE ROWS BY ${name} AT ENTRY ──`);
    w("  band                       n    netR    R/t     WR%");
    for (const b of bands) {
      const rowsB = trades.filter((t) => {
        const x = pick(t);
        return x !== undefined && Number.isFinite(x) && b.test(x);
      });
      const m = stats(rowsB);
      w(
        `  ${b.label.padEnd(24)} ${String(m.n).padStart(4)} ${m.netR.toFixed(2).padStart(8)} ${m.rPerTrade.toFixed(2).padStart(6)} ${m.wr.toFixed(1).padStart(6)}`,
      );
    }
    w();
  };
  bandTable("4H EFFICIENCY RATIO (the chop gate's own reading)", ER_BANDS, (t) => t.er);
  bandTable("UNIVERSE BREADTH (UBI)", UBI_BANDS, (t) => t.ubi);

  // ── Counterfactuals: the two shipped/refuted rules, on these rows ─────────
  w("── WHAT THE ALREADY-BUILT RULES WOULD HAVE DONE TO THESE ROWS ──");
  w("  (in-sample over one window — the same caveat class as the ledger's counterfactuals)");
  const cf = (label: string, blocked: (t: Trade) => boolean): void => {
    const blk = trades.filter(blocked);
    const keep = trades.filter((t) => !blocked(t));
    const mb = stats(blk);
    const mk = stats(keep);
    w(
      `  ${label.padEnd(38)} blocked ${String(mb.n).padStart(3)} (${mb.netR.toFixed(2)}R) · kept ${String(mk.n).padStart(3)} net ${mk.netR.toFixed(2)}R R/t ${mk.rPerTrade.toFixed(2)} · vs book ${stats(trades).rPerTrade.toFixed(2)}`,
    );
  };
  cf("chop gate ER<0.25 (both sides)", (t) => t.er !== undefined && t.er < 0.25);
  cf("chop gate ER<0.20", (t) => t.er !== undefined && t.er < 0.2);
  cf("chop gate ER<0.30", (t) => t.er !== undefined && t.er < 0.3);
  cf("UBI < -0.2 (block all)", (t) => t.ubi < -0.2);
  cf("UBI < -0.2 (block LONGs only)", (t) => t.type === "LONG" && t.ubi < -0.2);
  cf("UBI < 0 (block LONGs only)", (t) => t.type === "LONG" && t.ubi < 0);
  w();

  // ── The cohorts the drawdown actually came from ───────────────────────────
  const streakFrom = Date.parse("2026-09-22T00:00:00Z");
  const streak = trades.filter((t) => t.entryTime >= streakFrom);
  const before = trades.filter((t) => t.entryTime < streakFrom);
  const ms = stats(streak);
  const mb = stats(before);
  w("── WHERE THE DRAWDOWN CAME FROM ──");
  w(
    `  before 09-22: n=${mb.n} net ${mb.netR.toFixed(2)}R R/t ${mb.rPerTrade.toFixed(2)} WR ${mb.wr.toFixed(1)}%`,
  );
  w(
    `  from   09-22: n=${ms.n} net ${ms.netR.toFixed(2)}R R/t ${ms.rPerTrade.toFixed(2)} WR ${ms.wr.toFixed(1)}%`,
  );
  const sides = streak.reduce<Record<string, number>>((a, t) => {
    a[t.type] = (a[t.type] ?? 0) + 1;
    return a;
  }, {});
  w(`  sides in the drawdown: ${JSON.stringify(sides)}`);
  const streaksEr = streak.filter((t) => t.er !== undefined);
  w(
    `  ER at entry inside the drawdown: min ${Math.min(...streaksEr.map((t) => t.er!)).toFixed(3)} · median ${[...streaksEr.map((t) => t.er!).filter(Number.isFinite)].sort((a, b) => a - b)[Math.floor(streaksEr.length / 2)]!.toFixed(3)} · max ${Math.max(...streaksEr.map((t) => t.er!)).toFixed(3)}`,
  );
  const ubiChopShare = streak.filter((t) => t.ubi <= 0.2 && t.ubi >= -0.2).length;
  w(
    `  UBI inside the drawdown: mean ${(streak.reduce((a, t) => a + t.ubi, 0) / (streak.length || 1)).toFixed(3)} · rows in the -0.2..+0.2 band: ${ubiChopShare}/${streak.length}`,
  );
  w();
}

main();
