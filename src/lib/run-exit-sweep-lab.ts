/**
 * EXIT SWEEP LAB — `bun run lab:exit`
 *
 * THE QUESTION. The live book's ledger is flat (+2.90R, −$0.38 after fees) and
 * its biggest documented defect is not where it enters: 10 stopped rows had
 * already reached +1R before giving it back (−10.27R), while 59 of 69 stops
 * never reached +1R at all (LIVE_BOOK_TRADE_JOURNAL §2). Over those same 111
 * rows the audit's counterfactual says moving the R-lock's arming rung from
 * 1.5R down to 0.75R turns +2.90R into +34.38R.
 *
 * That counterfactual is an in-sample lower bound on 111 LONG-only trades from
 * one five-day window — and 0.75R sits *outside* the startR 1.0–2.0 plateau the
 * shipped lock was validated on (layer2-signal DEFAULT_CONFIG). So this lab asks
 * the question properly: hold the SHIPPED entry sequence fixed, vary only the
 * exit, and read it on the full archive.
 *
 * WHAT IS UNDER TEST: exactly the three numbers the exit actually is —
 * arming rung (`trailLockStartR`), ratchet step (`trailLockStepR`) and full-exit
 * level (`trailLockMaxR`) — plus two reference shapes (break-even stop, no lock
 * at all). No new mechanism is invented; the live broker places its TP at
 * `lockMaxR` when the lock is on (liveBrokerRuntime.ts:1575), so `maxR` IS the
 * take-profit level.
 *
 * HOW IT IS HELD HONEST:
 *   - entries are the shipped sequence (`guardedEntries`: guards ON + freshness),
 *     so no variant sees a trade the book would not have taken, and the number
 *     of trades is identical across variants — the comparison is per-trade, not
 *     per-filter;
 *   - the baseline variant must REPRODUCE the shipped exits the harness already
 *     computed (r and reason, every entry) or the run throws: a lab-local
 *     simulator that drifts from `simulateExit` would poison the read;
 *   - every variant is paired against the baseline **by day** (identical trade
 *     counts per day), and reported per half of the window, with the
 *     look-elsewhere bar `sqrt(2 ln k)` for k variants;
 *   - gross R, like every lab here — then the live book's own measured cost
 *     ($0.010091/trade ÷ $0.1221/R = 0.083R/trade) is applied as a level shift,
 *     because at that cost level the book is trading for the exchange.
 */
import fs from "node:fs";
import path from "node:path";

import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  buildBaseBars,
  dayPairedT,
  f1,
  f2,
  FWD_BARS,
  guardedEntries,
  iso,
  metrics,
} from "./lab-replay";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "exit-sweep-lab.json");

/**
 * The live book's measured round-trip cost, from its own journal (§0):
 * fees $1.1201 over 111 trades = $0.010091 per trade, and $0.1221 per R
 * (row 1: −1.00R = −$0.1221) → 0.083R per trade. Fees do not depend on the
 * exit, so they shift every variant's level by the same amount: they cannot
 * change the RANKING, only whether the book is worth running at this size.
 */
const LIVE_FEE_R = 1.1201 / 111 / 0.1221;

export type Variant = {
  name: string;
  /** R at which the trailing lock arms; null = no trail (stop + target only) */
  startR: number | null;
  stepR: number;
  maxR: number;
  /** move the stop to break-even once the peak reaches this R (null = never) */
  beR?: number | null;
  /**
   * Scale-out arm (M1 revisit shape, 2026-10-06): bank `frac` of the position
   * at `takeR` once a survived bar's excursion reaches it, and let the
   * remainder (1 - frac) ride the runner defined by startR/stepR/maxR above.
   * This is the ONLY 1.0R shape the journal leaves open — the full move of
   * the rung to 1.0R is BLOCKED (R/t 0.158 vs shipped 0.203, t=−1.39, worse
   * in both halves). The partial does not alter the runner's path, so the
   * comparison stays per-trade against the same shipped sequence.
   */
  scaleOut?: { takeR: number; frac: number };
};

/** Declared before any number is printed. `shipped` is the book as it runs. */
const VARIANTS: Variant[] = [
  { name: "shipped 1.5/0.25/6", startR: 1.5, stepR: 0.25, maxR: 6 },
  { name: "rung 1.25", startR: 1.25, stepR: 0.25, maxR: 6 },
  { name: "rung 1.0", startR: 1.0, stepR: 0.25, maxR: 6 },
  { name: "rung 0.75", startR: 0.75, stepR: 0.25, maxR: 6 },
  { name: "rung 0.5", startR: 0.5, stepR: 0.25, maxR: 6 },
  { name: "rung 2.0 (looser)", startR: 2.0, stepR: 0.25, maxR: 6 },
  { name: "step 0.5", startR: 1.5, stepR: 0.5, maxR: 6 },
  { name: "target 3R", startR: 1.5, stepR: 0.25, maxR: 3 },
  { name: "target 2R (TP=2R)", startR: 1.5, stepR: 0.25, maxR: 2 },
  { name: "target 12R", startR: 1.5, stepR: 0.25, maxR: 12 },
  { name: "break-even at +1R", startR: null, stepR: 0.25, maxR: 6, beR: 1.0 },
  { name: "no lock (SL + 6R TP)", startR: null, stepR: 0.25, maxR: 6 },
  {
    name: "scale 50% @1.0R + runner",
    startR: 1.5,
    stepR: 0.25,
    maxR: 6,
    scaleOut: { takeR: 1.0, frac: 0.5 },
  },
  {
    name: "scale 25% @1.0R + runner",
    startR: 1.5,
    stepR: 0.25,
    maxR: 6,
    scaleOut: { takeR: 1.0, frac: 0.25 },
  },
];

export type Entry = {
  t: number;
  day: string;
  pair: string;
  side: "LONG" | "SHORT";
  entry: number;
  sl: number;
  riskDist: number;
  /** truncated forward window, flattened [high, low, close] per bar */
  fwd: Float64Array;
  fwdN: number;
  /** the harness's own shipped exit, for the baseline equivalence check */
  shippedR: number;
  shippedReason: string;
};

type ExitOut = { r: number; reason: string };

/**
 * `simulateExit` (src/lib/lab-replay.ts) verbatim, plus three options the sweep
 * needs: `startR: null` (no trail), `beR` (break-even stop), and `scaleOut`
 * (bank a fraction at takeR, remainder rides the runner). Adverse-first,
 * lock before target, peak advanced only on bars the trade survived.
 *
 * The partial never alters the runner's path (same stop/lock/target on the
 * full forward window), so the blended R is exact under the bar-granular
 * convention: a bar that hits the stop books the stop with NO partial
 * (adverse-first), while a bar that survives the stop/lock checks and reaches
 * takeR fires the partial — including the bar that exits at the max target.
 */
export function simulateVariant(e: Entry, v: Variant): ExitOut {
  const long = e.side === "LONG";
  const sign = long ? 1 : -1;
  const { entry, sl, riskDist } = e;
  const maxPrice = entry + sign * riskDist * v.maxR;
  let peakR = 0;
  let partialFired = false;
  const done = (price: number, reason: string): ExitOut => {
    const runnerR = ((price - entry) * sign) / riskDist;
    if (v.scaleOut != null && partialFired) {
      const { takeR, frac } = v.scaleOut;
      return { r: frac * takeR + (1 - frac) * runnerR, reason: `ScaleOut ${frac * 100}% @${takeR}R + ${reason}` };
    }
    return { r: runnerR, reason };
  };

  let lockPrice = 0;
  for (let k = 0; k < e.fwdN; k++) {
    const high = e.fwd[k * 3]!;
    const low = e.fwd[k * 3 + 1]!;
    if (long ? low <= sl : high >= sl) return done(sl, "Stop Loss");
    if (lockPrice !== 0 && (long ? low <= lockPrice : high >= lockPrice)) {
      return done(lockPrice, "Trail Lock");
    }
    const barPeakR = long ? (high - entry) / riskDist : (entry - low) / riskDist;
    if (v.scaleOut != null && !partialFired && barPeakR >= v.scaleOut.takeR) partialFired = true;
    if (long ? high >= maxPrice : low <= maxPrice) return done(maxPrice, "Max Target");
    if (barPeakR > peakR) peakR = barPeakR;
    if (v.startR != null && peakR >= v.startR) {
      const lockR = v.startR + Math.floor((peakR - v.startR) / v.stepR) * v.stepR;
      const newLock = entry + sign * riskDist * lockR;
      if (lockPrice === 0 || (long ? newLock > lockPrice : newLock < lockPrice)) lockPrice = newLock;
    }
    if (v.beR != null && peakR >= v.beR && lockPrice === 0) lockPrice = entry;
  }
  const last = e.fwdN > 0 ? e.fwd[(e.fwdN - 1) * 3 + 2]! : null;
  return done(last ?? entry, "End of data");
}

type Row = { t: number; day: string; r: number; side: "LONG" | "SHORT"; reason: string };

export function runVariant(entries: Entry[], v: Variant): Row[] {
  return entries.map((e) => {
    const out = simulateVariant(e, v);
    return { t: e.t, day: e.day, r: out.r, side: e.side, reason: out.reason };
  });
}

/** First/second half of the window by distinct UTC day. */
function splitDays(rows: Row[]): { first: Row[]; second: Row[] } {
  const days = [...new Set(rows.map((r) => r.day))].sort();
  const cut = days[Math.floor(days.length / 2)]!;
  return { first: rows.filter((r) => r.day < cut), second: rows.filter((r) => r.day >= cut) };
}

/** Index of the bar whose closeTime is `t` (klines are time-ordered). */
function indexOfCloseTime(bars: CachedKline[], t: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const ct = bars[mid]!.closeTime;
    if (ct === t) return mid;
    if (ct < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

async function main(): Promise<void> {
  const w = (s = ""): void => console.log(s);
  const t0 = Date.now();

  const rep = await buildBaseBars();
  const { cfg } = rep;
  const days = (rep.t1 - rep.t0) / 86_400_000;

  w("=".repeat(94));
  w("EXIT SWEEP LAB — how to take profit, with the entry sequence held fixed");
  w("=".repeat(94));
  w(
    `config: stop ${cfg.stopLossPct}% · shipped lock ${cfg.trailLockStartR}R / ${cfg.trailLockStepR} / ${cfg.trailLockMaxR}R · risk ${cfg.riskPct}%/trade`,
  );
  w(
    `entries: SHIPPED sequence (guards ON + freshness) · gates as shipped · gross R · ${rep.ticks} L1 ticks · ${rep.seriesSize} pairs · ${iso(rep.t0)} -> ${iso(rep.t1)} UTC (${days.toFixed(1)} d)`,
  );
  w();

  // ── Entries + compact forward windows ─────────────────────────────────────
  const seq = guardedEntries(rep.bars, cfg);
  const pairs = [...new Set(seq.map((b) => b.pair))];
  const barsByPair = new Map<string, CachedKline[]>();
  for (const pair of pairs) barsByPair.set(pair, await getCachedKlines(pair, "15m", { localOnly: true }));

  const riskDistPct = cfg.stopLossPct / 100;
  const entries: Entry[] = [];
  for (const b of seq) {
    const side = b.baseSide!;
    const pairBars = barsByPair.get(b.pair)!;
    const i = indexOfCloseTime(pairBars, b.t);
    if (i < 0) throw new Error(`signal bar not found in klines: ${b.pair} ${iso(b.t)}`);
    const rest = pairBars.slice(i + 1);
    const n = Math.min(rest.length, FWD_BARS);
    const flat = new Float64Array(n * 3);
    for (let k = 0; k < n; k++) {
      flat[k * 3] = rest[k]!.high;
      flat[k * 3 + 1] = rest[k]!.low;
      flat[k * 3 + 2] = rest[k]!.close;
    }
    const entry = b.lastClose;
    const riskDist = entry * riskDistPct;
    const ex = side === "LONG" ? b.long : b.short;
    entries.push({
      t: b.t,
      day: b.day,
      pair: b.pair,
      side,
      entry,
      sl: side === "LONG" ? entry - riskDist : entry + riskDist,
      riskDist,
      fwd: flat,
      fwdN: n,
      shippedR: ex.r,
      shippedReason: ex.reason,
    });
  }
  const longs = entries.filter((e) => e.side === "LONG").length;
  w(
    `entries: ${entries.length} (${longs} LONG / ${entries.length - longs} SHORT) over ${new Set(entries.map((e) => e.day)).size} days`,
  );

  // ── Equivalence: the lab's simulator must reproduce the shipped exits ─────
  const base = VARIANTS[0]!;
  let mismatch = 0;
  for (const e of entries) {
    const out = simulateVariant(e, base);
    if (Math.abs(out.r - e.shippedR) > 1e-9 || out.reason !== e.shippedReason) mismatch++;
  }
  if (mismatch > 0) {
    throw new Error(
      `baseline variant disagrees with the harness's shipped exit on ${mismatch}/${entries.length} entries — refusing to report a sweep from a drifted simulator`,
    );
  }
  w(`  baseline check: reproduced the shipped exit on ${entries.length}/${entries.length} entries (r + reason)`);
  w();

  // ── Sweep ─────────────────────────────────────────────────────────────────
  const results = VARIANTS.map((v) => {
    const rows = runVariant(entries, v);
    const m = metrics(rows);
    const halves = splitDays(rows);
    const mFirst = metrics(halves.first);
    const mSecond = metrics(halves.second);
    const paired = dayPairedT(rows, runVariant(entries, base));
    return { variant: v, m, mFirst, mSecond, t: paired.t, blocks: paired.blocks };
  });
  const baseRow = results[0]!;
  const kBar = Math.sqrt(2 * Math.log(VARIANTS.length));

  w("── THE SWEEP — same entries, different exit ──");
  w(
    "  variant                    n     netR    R/t    WR%     PF   maxDD  net/DD  stops%   t vs shipped",
  );
  for (const r of results) {
    const m = r.m;
    w(
      `  ${r.variant.name.padEnd(24)} ${String(m.n).padStart(5)} ${f2(m.net).padStart(8)} ${f2(m.rPerTrade).padStart(6)} ${f1(m.wr).padStart(6)} ${f2(m.pf).padStart(6)} ${f2(m.maxDD).padStart(7)} ${f2(m.netDD).padStart(7)} ${f1(m.stopShare).padStart(7)} ${r.variant.name.startsWith("shipped") ? "     (base)" : f2(r.t).padStart(12)}`,
    );
  }
  w();
  w(
    `  look-elsewhere bar for k=${VARIANTS.length} variants: |t| must clear ${f2(kBar)} for a single winning cell to mean anything;`,
  );
  w("  a flat, monotone family is the stronger read (that is how the shipped lock was chosen).");
  w();

  w("── BOTH HALVES OF THE WINDOW (days split at the median) ──");
  w("  variant                    first-half R/t   second-half R/t");
  for (const r of results) {
    w(
      `  ${r.variant.name.padEnd(24)} ${f2(r.mFirst.rPerTrade).padStart(14)} ${f2(r.mSecond.rPerTrade).padStart(17)}`,
    );
  }
  w();

  w("── WHAT THE LIVE BOOK'S COSTS DO TO EACH EXIT ──");
  w(
    `  measured live cost: $${(1.1201 / 111).toFixed(5)}/trade ÷ $0.1221/R = ${LIVE_FEE_R.toFixed(3)}R per trade`,
  );
  w("  variant                    R/t       net R/t after fees   wins needed to pay fees");
  for (const r of results) {
    const net = r.m.rPerTrade - LIVE_FEE_R;
    w(
      `  ${r.variant.name.padEnd(24)} ${f2(r.m.rPerTrade).padStart(6)} ${f2(net).padStart(21)} ${`${(LIVE_FEE_R / r.m.rPerTrade).toFixed(2)}× R/t`.padStart(26)}`,
    );
  }
  w();

  const best = [...results].sort((a, b) => b.m.rPerTrade - a.m.rPerTrade)[0]!;
  const worst = [...results].sort((a, b) => a.m.rPerTrade - b.m.rPerTrade)[0]!;
  w("── VERDICT ──");
  w(
    `  shipped (base): netR ${f2(baseRow.m.net)} · R/t ${f2(baseRow.m.rPerTrade)} · maxDD ${f2(baseRow.m.maxDD)} · stops ${f1(baseRow.m.stopShare)}%`,
  );
  w(
    `  best cell: ${best.variant.name} · R/t ${f2(best.m.rPerTrade)} · maxDD ${f2(best.m.maxDD)} · t vs base ${f2(best.t)}`,
  );
  w(
    `  worst cell: ${worst.variant.name} · R/t ${f2(worst.m.rPerTrade)} · maxDD ${f2(worst.m.maxDD)} · t vs base ${f2(worst.t)}`,
  );
  const clearing = results.filter((r) => r.variant !== base && Math.abs(r.t) > kBar && r.m.n >= 200);
  w(
    clearing.length === 0
      ? `  no variant clears |t| > ${f2(kBar)} vs the shipped exit`
      : `  clearing |t| > ${f2(kBar)}: ${clearing.map((r) => `${r.variant.name} (t ${f2(r.t)})`).join(", ")}`,
  );
  w();

  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sample: { entries: entries.length, longs, days: new Set(entries.map((e) => e.day)).size, windowDays: days },
        config: { stopLossPct: cfg.stopLossPct, shipped: [cfg.trailLockStartR, cfg.trailLockStepR, cfg.trailLockMaxR] },
        liveFeeR: LIVE_FEE_R,
        kBar,
        variants: results.map((r) => ({
          name: r.variant.name,
          params: r.variant,
          metrics: r.m,
          firstHalfRPerTrade: r.mFirst.rPerTrade,
          secondHalfRPerTrade: r.mSecond.rPerTrade,
          pairedT: r.t,
          blocks: r.blocks,
        })),
      },
      null,
      1,
    ),
  );
  w(`wrote ${path.relative(process.cwd(), OUT_JSON)} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

// Guarded so unit tests can import the simulator without launching the sweep.
if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
