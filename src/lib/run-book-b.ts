/**
 * BOOK B LAB — does the structure book's entry actually fix the two measured
 * defects of the layer2 book?
 *
 * Book B is defined in src/lib/book-b-signal.ts. This harness replays it bar by
 * bar over the same Sep 2-11 window the layer2 book traded, so the two books
 * are compared on ONE market, and reports the metrics that name the defects:
 *
 *   late%        share of LOSERS whose best excursion was under 0.25R — the
 *                "we entered at the extreme" cohort (68 of 375 layer2 trades,
 *                29% of the book's total loss, mean time-to-peak 0.7 bars)
 *   bars->MFE    mean bars from entry to the best favorable price
 *   cost/trade   round-trip drag in R, from the canonical COSTS model
 *   NET          sum of R NET of that drag (the only honest total)
 *
 * The four variants exist to isolate the mechanisms rather than report one
 * number:
 *   market  = enter at the signal bar's close (what layer2 does)
 *   limit   = rest a limit at a retracement of the signal bar's range
 *   fixed   = fixed TP, no trail
 *   trail   = the settled exit (arm +0.5R, lock +0.5R, step 0.25R)
 * So `limit - market` isolates the entry mechanism and `trail - fixed` the exit
 * one, on an identical signal set.
 *
 * The variant table answers "which mechanism", so a second section then walks
 * the two levers TOGETHER — stop distance (1-4%) down the rows against exit
 * shape (4 fixed targets, 3 trails) across the columns — because the risk floor
 * binds on ~88% of this book's trades and drag is the whole gap between gross
 * and net. Result: 0 of 35 cells is net positive in sample, and the best cell
 * (3% stop + the settled .5/.5/.25 trail) still loses 0.020R per trade after
 * costs. That is the negative result the grid exists to settle: widening the
 * stop buys back drag (0.084R -> 0.044R) but gives up more gross edge than it
 * saves (0.057R -> 0.024R/trade), because R is normalised by the stop. The
 * entry has no positive expectancy in price terms on this window, and every
 * R-normalisation of it inherits that.
 *
 * CONVENTIONS (shared with run-ratchet-replay.ts — do not diverge):
 *   · within a bar, ADVERSE exits are tested before FAVOURABLE ones
 *   · the entry bar is EXCLUDED from the exit loop (we entered at its close, or
 *     on a limit that traded during it), so its high/low is not ours to claim
 *   · a pivot needs `pivotRight` bars to its right, so signals only exist on
 *     bars whose lookback is fully closed, and the 4H filter reads only 4H bars
 *     that closed before the signal bar OPENED
 *   · two intrabar assumptions are reported wherever a lock is involved
 *
 * IN-SAMPLE WARNING: this is the same 10-day book that has already inverted
 * several conclusions. This lab can show whether a MECHANISM does what it was
 * designed to do (does the limit entry actually remove the late cohort and cut
 * cost per trade?). It CANNOT establish an edge, and nothing here should be
 * used to pick a threshold.
 *
 * Usage: bun run src/lib/run-book-b.ts [trades-export.json]
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { COSTS } from "./costs";
import {
  DEFAULT_BOOK_B,
  computeBookBSignal,
  type BookBConfig,
  type Candle,
} from "./book-b-signal";

type K = Awaited<ReturnType<typeof fetchKlines>>[number];

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";
const K15M_CACHE = "/tmp/k15m-cache.json";
const K4H_CACHE = "/tmp/k4h-cache.json";
const K15M_BARS = 1500;
const MAX_BARS = 400;

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Exit variants (the settled result of the ratchet replay) ──
interface ExitSpec {
  key: string;
  label: string;
  armR: number; // Infinity = no lock at all (fixed TP)
  lockR: number;
  stepR: number;
}
const EXITS: ExitSpec[] = [
  { key: "fixed", label: "fixed TP", armR: Infinity, lockR: 0, stepR: 0 },
  { key: "trail", label: "trail .5/.5/.25", armR: 0.5, lockR: 0.5, stepR: 0.25 },
];

type Mode = "conservative" | "optimistic";

interface SimTrade {
  coin: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  entryPrice: number;
  stopPrice: number;
  tpPrice: number;
  riskDist: number;
  r: number; // gross R
  netR: number;
  reason: string;
  bars: number;
  mfeR: number;
  barsToMfe: number;
  /** True when the risk FLOOR bound instead of the structural pivot. */
  floored: boolean;
}

/**
 * Round-trip cost of ONE trade in R.
 *
 * costR = costPct / stopPct (both % of price), the identity roundTripCostR()
 * uses. The entry leg is MAKER when a resting limit filled and TAKER on a
 * market entry — that difference is a real part of the "better entries" claim,
 * so it is priced rather than assumed.
 */
function costR(entry: number, riskDist: number, makerEntry: boolean, reason: string, bars: number): number {
  const stopPct = (riskDist / entry) * 100;
  if (!(stopPct > 0)) return 0;
  const marketExit = reason !== "Take Profit";
  const entryFee = makerEntry ? COSTS.makerFeePct : COSTS.takerFeePct;
  const exitFee = marketExit ? COSTS.takerFeePct : COSTS.makerFeePct;
  const slip = marketExit ? COSTS.exitSlipPct : 0;
  const held8h = Math.floor((bars * 15 * 60_000) / (8 * 3_600_000));
  return (entryFee + exitFee + slip + held8h * COSTS.fundingPctPer8h) / stopPct;
}

/**
 * Did the risk FLOOR set the stop, rather than the structural pivot? A stop
 * pinned to the floor is exactly `minRiskPct`, so it is detectable exactly.
 */
function atFloor(entry: number, riskDist: number, minRiskPct: number): boolean {
  return Math.abs((riskDist / entry) * 100 - minRiskPct) < 1e-9;
}

/** Lock rung for a trail spec, exactly as backtest.ts's rlock computes it. */
function lockFor(spec: ExitSpec, peakR: number, entry: number, riskDist: number, long: boolean, current: number): number {
  if (spec.armR === Infinity || peakR < spec.armR) return current;
  const lockR =
    spec.lockR + Math.floor((peakR - spec.armR) / (spec.stepR || 1)) * spec.stepR;
  const px = long ? entry + riskDist * lockR : entry - riskDist * lockR;
  return long ? Math.max(current, px) : current === 0 ? px : Math.min(current, px);
}

/**
 * Walk the bars from `entryIdx + 1` and resolve the exit. Mirrors
 * run-ratchet-replay.ts's replay(): adverse before favourable, entry bar
 * excluded, `armR === Infinity` means the optimistic/conservative distinction
 * disappears (nothing to arm).
 */
function resolveExit(
  bars: K[],
  entryIdx: number,
  side: "LONG" | "SHORT",
  entryPrice: number,
  stopPrice: number,
  tpPrice: number,
  riskDist: number,
  spec: ExitSpec,
  mode: Mode,
): { r: number; reason: string; bars: number; mfeR: number; barsToMfe: number } {
  const long = side === "LONG";
  const dir = long ? 1 : -1;
  let peakR = 0;
  let peakBar = 0;
  let lockPrice = 0;

  for (let i = entryIdx + 1; i < bars.length; i++) {
    const bar = bars[i];
    const hold = i - entryIdx;
    if (hold >= MAX_BARS) break;

    // The peak is tracked UNCONDITIONALLY — it is what the `late%` metric reads,
    // and gating it on `armR !== Infinity` (as the ratchet replay does, where
    // nothing reads MFE) would report every loser as "never moved".
    if (mode === "optimistic") {
      const peakPx = long ? bar.high : bar.low;
      const barPeakR = (dir * (peakPx - entryPrice)) / riskDist;
      if (barPeakR > peakR) {
        peakR = barPeakR;
        peakBar = hold;
      }
      if (spec.armR !== Infinity) {
        lockPrice = lockFor(spec, peakR, entryPrice, riskDist, long, lockPrice);
      }
    }

    const effStop = lockPrice > 0 ? (long ? Math.max(stopPrice, lockPrice) : Math.min(stopPrice, lockPrice)) : stopPrice;

    // 1. ADVERSE first — a stop or a lock is a market exit.
    if (long ? bar.low <= effStop : bar.high >= effStop) {
      const reason = lockPrice > 0 && effStop === lockPrice ? "Trail Lock" : "Stop Loss";
      return {
        r: (dir * (effStop - entryPrice)) / riskDist,
        reason,
        bars: hold,
        mfeR: peakR,
        barsToMfe: peakBar,
      };
    }
    // 2. FAVOURABLE — TP is a resting limit fill.
    if (long ? bar.high >= tpPrice : bar.low <= tpPrice) {
      // The tp is a known level, so the peak is at least the target.
      if (peakR < (dir * (tpPrice - entryPrice)) / riskDist) {
        peakR = (dir * (tpPrice - entryPrice)) / riskDist;
        peakBar = hold;
      }
      return {
        r: (dir * (tpPrice - entryPrice)) / riskDist,
        reason: "Take Profit",
        bars: hold,
        mfeR: peakR,
        barsToMfe: peakBar,
      };
    }
    // 3. Conservative: arm off this bar's extreme only AFTER the tests.
    if (mode === "conservative") {
      const peakPx = long ? bar.high : bar.low;
      const barPeakR = (dir * (peakPx - entryPrice)) / riskDist;
      if (barPeakR > peakR) {
        peakR = barPeakR;
        peakBar = hold;
      }
      if (spec.armR !== Infinity) {
        lockPrice = lockFor(spec, peakR, entryPrice, riskDist, long, lockPrice);
      }
    }
  }
  // Unresolved — mark to the last close we saw (flagged by reason).
  const last = bars[Math.min(bars.length - 1, entryIdx + MAX_BARS)];
  return {
    r: (dir * (last.close - entryPrice)) / riskDist,
    reason: "Timeout",
    bars: MAX_BARS,
    mfeR: peakR,
    barsToMfe: peakBar,
  };
}

/**
 * Replay Book B over one coin's bars. One position at a time, one coin at a
 * time (the layer2 engine gates the same way per pair); portfolio-level caps
 * are deliberately NOT modelled here, so this measures the ENTRY, not the
 * portfolio.
 */
function replayCoin(
  coin: string,
  bars: K[],
  bars4h: K[],
  cfg: BookBConfig,
  useLimit: boolean,
  spec: ExitSpec,
  mode: Mode,
): { trades: SimTrade[]; signals: number; filled: number; expired: number } {
  const trades: SimTrade[] = [];
  let signals = 0;
  let filled = 0;
  let expired = 0;

  let pending: {
    side: "LONG" | "SHORT";
    limit: number;
    stop: number;
    tp: number;
    riskDist: number;
    expireIdx: number;
  } | null = null;
  // One position per coin at a time (the live engine gates the same way per
  // pair). Without this the market variant would restart on every bar and take
  // every setup while an earlier trade was still open — incomparable to the
  // limit variant, which is rate-limited by its own pending order.
  let busyUntil = -1;

  for (let i = 2; i < bars.length; i++) {
    // ── resolve a resting limit first: it was placed on an earlier bar.
    if (pending) {
      const bar = bars[i];
      const long = pending.side === "LONG";
      const touched = long ? bar.low <= pending.limit : bar.high >= pending.limit;
      if (touched) {
        filled++;
        // Adverse-first ON THE FILL BAR: a bar that traded through the limit
        // and on into the stop stopped us out the same bar.
        const stopped = long ? bar.low <= pending.stop : bar.high >= pending.stop;
        if (stopped) {
          trades.push({
            coin,
            side: pending.side,
            entryTime: bar.closeTime,
            entryPrice: pending.limit,
            stopPrice: pending.stop,
            tpPrice: pending.tp,
            riskDist: pending.riskDist,
            r: -1,
            netR: -1 - costR(pending.limit, pending.riskDist, true, "Stop Loss", 0),
            reason: "Stop Loss",
            bars: 0,
            mfeR: 0,
            barsToMfe: 0,
            floored: atFloor(pending.limit, pending.riskDist, cfg.minRiskPct),
          });
          busyUntil = i;
        } else {
          const res = resolveExit(
            bars,
            i,
            pending.side,
            pending.limit,
            pending.stop,
            pending.tp,
            pending.riskDist,
            spec,
            mode,
          );
          trades.push({
            coin,
            side: pending.side,
            entryTime: bar.closeTime,
            entryPrice: pending.limit,
            stopPrice: pending.stop,
            tpPrice: pending.tp,
            riskDist: pending.riskDist,
            ...res,
            netR: res.r - costR(pending.limit, pending.riskDist, true, res.reason, res.bars),
            floored: atFloor(pending.limit, pending.riskDist, cfg.minRiskPct),
          });
          busyUntil = i + res.bars;
        }
        pending = null;
      } else if (i > pending.expireIdx) {
        expired++;
        pending = null;
      }
      // Never hunt a new setup while a limit is resting — that order IS the
      // pending position.
      continue;
    }

    if (i <= busyUntil) continue;

    // ── evaluate a NEW setup at this bar (only closed bars: slice is causal).
    const sig = computeBookBSignal(bars.slice(0, i + 1), bars4h, cfg);
    if (!sig.side || sig.limitPrice == null || sig.stopPrice == null || sig.tpPrice == null) continue;
    signals++;

    if (useLimit) {
      pending = {
        side: sig.side,
        limit: sig.limitPrice,
        stop: sig.stopPrice,
        tp: sig.tpPrice,
        riskDist: sig.riskDist!,
        expireIdx: i + cfg.limitValidBars,
      };
    } else {
      // Market entry at the signal bar's close. Re-derive the geometry off that
      // fill so the ONLY change between variants is the entry mechanism.
      const entry = bars[i].close;
      const dir = sig.side === "LONG" ? 1 : -1;
      const rawRisk = sig.riskDist!;
      const pivot = sig.pivotPrice!;
      const buffer = (cfg.stopBufferPct / 100) * pivot;
      let stop = sig.side === "LONG" ? pivot - buffer : pivot + buffer;
      let riskDist = dir * (entry - stop);
      const minRisk = (cfg.minRiskPct / 100) * entry;
      const maxRisk = (cfg.maxRiskPct / 100) * entry;
      if (!(riskDist > 0) || riskDist < minRisk) riskDist = minRisk;
      else if (riskDist > maxRisk) riskDist = maxRisk;
      stop = entry - dir * riskDist;
      const tp = entry + dir * cfg.rewardRisk * riskDist;
      void rawRisk;
      const res = resolveExit(bars, i, sig.side, entry, stop, tp, riskDist, spec, mode);
      trades.push({
        coin,
        side: sig.side,
        entryTime: bars[i].closeTime,
        entryPrice: entry,
        stopPrice: stop,
        tpPrice: tp,
        riskDist,
        ...res,
        netR: res.r - costR(entry, riskDist, false, res.reason, res.bars),
        floored: atFloor(entry, riskDist, cfg.minRiskPct),
      });
      busyUntil = i + res.bars;
    }
  }

  return { trades, signals, filled, expired };
}

// ── recorded layer2 book, for context ──

interface Layer2Row {
  coin: string;
  type: string;
  status?: string;
  entryPrice?: number;
  slPrice?: number;
  tpPrice?: number;
  entryTime?: number;
  exitTime?: number;
  realizedR?: number;
  mfeR?: number;
  timeToMfe?: number;
  pnlUsd?: number;
  sizeCoin?: number;
  reason?: string;
}

function maxDrawdownR(rs: number[]): number {
  let peak = 0;
  let cum = 0;
  let dd = 0;
  for (const r of rs) {
    cum += r;
    if (cum > peak) peak = cum;
    if (cum - peak < dd) dd = cum - peak;
  }
  return dd;
}

interface Stats {
  n: number;
  wr: number;
  gross: number;
  net: number;
  costPer: number;
  dd: number;
  barsToMfe: number;
  latePct: number;
  barsHeld: number;
  riskPct: number;
}

function summarize(trades: SimTrade[]): Stats {
  if (trades.length === 0) {
    return { n: 0, wr: 0, gross: 0, net: 0, costPer: 0, dd: 0, barsToMfe: 0, latePct: 0, barsHeld: 0, riskPct: 0 };
  }
  const chrono = trades.slice().sort((a, b) => a.entryTime - b.entryTime);
  const net = trades.reduce((s, t) => s + t.netR, 0);
  const gross = trades.reduce((s, t) => s + t.r, 0);
  const losers = trades.filter((t) => t.r <= 0);
  const late = losers.filter((t) => t.mfeR < 0.25);
  return {
    n: trades.length,
    wr: (trades.filter((t) => t.netR > 0).length / trades.length) * 100,
    gross,
    net,
    costPer: (gross - net) / trades.length,
    dd: maxDrawdownR(chrono.map((t) => t.netR)),
    barsToMfe: trades.reduce((s, t) => s + t.barsToMfe, 0) / trades.length,
    latePct: losers.length ? (late.length / losers.length) * 100 : 0,
    barsHeld: trades.reduce((s, t) => s + t.bars, 0) / trades.length,
    riskPct: trades.reduce((s, t) => s + (t.riskDist / t.entryPrice) * 100, 0) / trades.length,
  };
}

function row(label: string, s: Stats, width = 26): string {
  return (
    "  " +
    label.padEnd(width) +
    String(s.n).padStart(5) +
    `${s.wr.toFixed(1)}%`.padStart(8) +
    s.gross.toFixed(1).padStart(9) +
    s.net.toFixed(1).padStart(9) +
    s.costPer.toFixed(3).padStart(9) +
    s.dd.toFixed(1).padStart(9) +
    s.barsToMfe.toFixed(1).padStart(10) +
    `${s.latePct.toFixed(0)}%`.padStart(7) +
    s.barsHeld.toFixed(1).padStart(8) +
    `${s.riskPct.toFixed(2)}%`.padStart(8)
  );
}

const HEADER =
  "  " +
  "variant".padEnd(26) +
  "n".padStart(5) +
  "WR".padStart(8) +
  "grossR".padStart(9) +
  "NET".padStart(9) +
  "cost/t".padStart(9) +
  "maxDD".padStart(9) +
  "bars->MFE".padStart(10) +
  "late%".padStart(7) +
  "barsHeld".padStart(8) +
  "risk%".padStart(8);

async function main() {
  const k15 = JSON.parse(fs.readFileSync(K15M_CACHE, "utf8")) as Record<string, K[]>;
  let k4h: Record<string, K[]> = {};
  try {
    k4h = JSON.parse(fs.readFileSync(K4H_CACHE, "utf8")) as Record<string, K[]>;
  } catch {
    console.log(`  (no 4H cache at ${K4H_CACHE} — fetching)`);
  }
  const coins = Object.keys(k15).filter((c) => Array.isArray(k15[c]) && k15[c].length > 300);

  const missing4h = coins.filter((c) => !Array.isArray(k4h[c]) || k4h[c].length < 100);
  if (missing4h.length) {
    console.log(`  fetching 4H klines for ${missing4h.length} coins (sequential)…`);
    for (const c of missing4h) {
      for (let a = 0; a < 3; a++) {
        try {
          const k = await fetchKlines(c, "4h", 400);
          if (k && k.length > 100) {
            k4h[c] = k;
            fs.writeFileSync(K4H_CACHE, JSON.stringify(k4h));
            break;
          }
        } catch {
          await sleepMs(900 * (a + 1));
        }
      }
      await sleepMs(300);
    }
  }

  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log("  BOOK B — structure entries, limit fills, structural stop");
  console.log(`  ${coins.length} coins · 15m bars from ${K15M_CACHE} · 4H filter from ${K4H_CACHE}`);
  console.log("═══════════════════════════════════════════════════════════════════════");

  const cfg = DEFAULT_BOOK_B;
  console.log(
    `  cfg: EMA${cfg.emaPeriod} break + confirmed ${cfg.pivotLeft}/${cfg.pivotRight} pivots · ` +
      `4H EMA${cfg.htfEmaPeriod} filter · limit ${cfg.limitRetracePct}% retrace (${cfg.limitValidBars} bars) · ` +
      `stop beyond pivot +${cfg.stopBufferPct}% · ${cfg.rewardRisk}R target · shorts ${cfg.allowShort ? "ON" : "OFF"}`,
  );
  console.log("");

  const modes: Mode[] = ["conservative", "optimistic"];
  const results = new Map<string, SimTrade[]>();
  let sigTotal = 0;
  let fillTotal = 0;
  let expTotal = 0;

  for (const useLimit of [false, true]) {
    for (let ei = 0; ei < EXITS.length; ei++) {
      const spec = EXITS[ei];
      for (const mode of modes) {
        // The fixed-TP variant cannot differ between intrabar assumptions.
        if (spec.armR === Infinity && mode === "optimistic") continue;
        const key = `${useLimit ? "limit" : "market"}|${spec.key}|${mode}`;
        const all: SimTrade[] = [];
        let sig = 0;
        let fil = 0;
        let exp = 0;
        for (const coin of coins) {
          const r = replayCoin(coin, k15[coin], k4h[coin] ?? [], cfg, useLimit, spec, mode);
          all.push(...r.trades);
          sig += r.signals;
          fil += r.filled;
          exp += r.expired;
        }
        results.set(key, all);
        if (useLimit && spec.key === "trail" && mode === "conservative") {
          sigTotal = sig;
          fillTotal = fil;
          expTotal = exp;
        }
      }
    }
  }

  console.log("  ENTRY MECHANICS");
  console.log(`    setups found: ${sigTotal}   limit filled: ${fillTotal} (${((fillTotal / Math.max(1, sigTotal)) * 100).toFixed(0)}%)   expired unfilled: ${expTotal}`);
  // Is the "structural stop" actually structural, or is the risk floor doing
  // all the work? If the floor binds on most trades then the pivot only sets
  // the stop's DIRECTION, and the book is really running a fixed stop.
  for (const spec of EXITS) {
    const t = results.get(`limit|${spec.key}|conservative`);
    if (!t || t.length === 0) continue;
    const floored = t.filter((x) => x.floored).length;
    console.log(
      `    risk floor (${DEFAULT_BOOK_B.minRiskPct}%) bound on ${floored}/${t.length} trades (${((floored / t.length) * 100).toFixed(0)}%) — on the rest the structural pivot set the stop`,
    );
    break;
  }
  console.log("");

  console.log("  VARIANT COMPARISON (NET of the validated cost model)");
  console.log(HEADER);
  for (const useLimit of [false, true]) {
    for (const spec of EXITS) {
      for (const mode of modes) {
        const t = results.get(`${useLimit ? "limit" : "market"}|${spec.key}|${mode}`);
        if (!t) continue;
        const label = `${useLimit ? "limit" : "market "} + ${spec.label}${spec.armR === Infinity ? "" : ` (${mode.slice(0, 4)})`}`;
        console.log(row(label, summarize(t)));
      }
    }
  }

  // ── STOP-DISTANCE × EXIT GRID (limit entry, conservative intrabar) ──
  //
  // The table above leaves the central decision open, and two facts from it
  // bound the question. (1) The risk floor binds on ~88% of trades, so on 15m
  // Book B is in practice running a FIXED stop and the pivot only sets its
  // direction. (2) Drag is the entire difference between the +31.7R the limit
  // entry earns gross and the -14.2R it keeps: cost/t is 0.084R against a gross
  // edge of ~0.058R/trade. Drag is costPct/stopPct, so a wider stop cuts it in
  // proportion — but the same wider stop changes which trades stop out and how
  // far winners run, so the two levers cannot be read off one at a time. This
  // grid walks BOTH together, because the earlier ratchet replay showed they
  // interact (a lock rung only pays if the stop is wide enough to survive the
  // retrace that arms it). Fixed-target cells move the target with `rewardRisk`;
  // trail cells hold it at 3R so the TRAIL, not the target, resolves the trade.
  // maxRiskPct is lifted to 8% here so the STRUCTURAL pivot, not the ceiling, is
  // what widens the stop above the floor — otherwise every cell would be reading
  // the same 3% clamp.
  //
  // Still in-sample, and still not a threshold picker: a cell that turns green
  // names a MECHANISM ("1.5% was inside 15m noise"), it does not license the
  // number. R is the unit because the engine sizes by risk, so a wider stop is
  // fewer dollars at the same R — cells compare like for like only in R.
  const GRID_STOPS = [1.0, 1.5, 2.0, 3.0, 4.0];
  const GRID_EXITS: { spec: ExitSpec; targetR: number }[] = [
    { spec: { key: "fixed1", label: "f 1R", armR: Infinity, lockR: 0, stepR: 0 }, targetR: 1 },
    { spec: { key: "fixed1.5", label: "f 1.5R", armR: Infinity, lockR: 0, stepR: 0 }, targetR: 1.5 },
    { spec: { key: "fixed2", label: "f 2R", armR: Infinity, lockR: 0, stepR: 0 }, targetR: 2 },
    { spec: { key: "fixed3", label: "f 3R", armR: Infinity, lockR: 0, stepR: 0 }, targetR: 3 },
    { spec: { key: "trail.5", label: "t .5/.5/.25", armR: 0.5, lockR: 0.5, stepR: 0.25 }, targetR: 3 },
    { spec: { key: "trail1", label: "t 1/1/.5", armR: 1, lockR: 1, stepR: 0.5 }, targetR: 3 },
    { spec: { key: "trail1.5", label: "t 1.5/1/.5", armR: 1.5, lockR: 1, stepR: 0.5 }, targetR: 3 },
  ];

  console.log("");
  console.log("  STOP-DISTANCE × EXIT GRID — limit entry · NET R (conservative intrabar)");
  console.log("  " + "stop".padEnd(12) + GRID_EXITS.map((g) => g.spec.label.padStart(12)).join(""));
  const gridNet = new Map<string, Stats>();
  const gridOpt = new Map<string, Stats>();
  let positiveCells = 0;
  for (const stopPct of GRID_STOPS) {
    const gcfg: BookBConfig = { ...cfg, minRiskPct: stopPct, maxRiskPct: 8.0 };
    const cells: string[] = [];
    for (const g of GRID_EXITS) {
      const ecfg: BookBConfig = { ...gcfg, rewardRisk: g.targetR };
      const cons: SimTrade[] = [];
      const opti: SimTrade[] = [];
      for (const coin of coins) {
        cons.push(...replayCoin(coin, k15[coin], k4h[coin] ?? [], ecfg, true, g.spec, "conservative").trades);
        // The optimistic leg is the intrabar bound on any lock, so it is carried
        // for every cell and reported next to the winner rather than silently
        // dropped (fixed-target cells are identical in both modes — no lock).
        opti.push(...replayCoin(coin, k15[coin], k4h[coin] ?? [], ecfg, true, g.spec, "optimistic").trades);
      }
      const sc = summarize(cons);
      gridNet.set(`${stopPct}|${g.spec.key}`, sc);
      gridOpt.set(`${stopPct}|${g.spec.key}`, summarize(opti));
      cells.push(sc.net.toFixed(1).padStart(12));
      if (sc.net > 0) positiveCells++;
    }
    console.log("  " + `${stopPct.toFixed(1)}%`.padEnd(12) + cells.join(""));
  }

  const ranked = [...gridNet.entries()].sort((a, b) => b[1].net - a[1].net).slice(0, 5);
  console.log("");
  console.log("  BEST CELLS by NET R (in sample — a mechanism name, not a setting)");
  console.log(
    "  " +
      "stop · exit".padEnd(24) +
      "n".padStart(5) +
      "WR".padStart(8) +
      "grossR".padStart(9) +
      "NET".padStart(9) +
      "NET(opti)".padStart(10) +
      "cost/t".padStart(9) +
      "maxDD".padStart(9) +
      "late%".padStart(7) +
      "risk%".padStart(8),
  );
  for (const [key, s] of ranked) {
    const [stop, exitKey] = key.split("|");
    const g = GRID_EXITS.find((x) => x.spec.key === exitKey)!;
    const o = gridOpt.get(key)!;
    console.log(
      "  " +
        `${stop}% · ${g.spec.label}`.padEnd(24) +
        String(s.n).padStart(5) +
        `${s.wr.toFixed(1)}%`.padStart(8) +
        s.gross.toFixed(1).padStart(9) +
        s.net.toFixed(1).padStart(9) +
        o.net.toFixed(1).padStart(10) +
        s.costPer.toFixed(3).padStart(9) +
        s.dd.toFixed(1).padStart(9) +
        `${s.latePct.toFixed(0)}%`.padStart(7) +
        `${s.riskPct.toFixed(2)}%`.padStart(8),
    );
  }
  console.log(
    `  ${positiveCells}/${GRID_STOPS.length * GRID_EXITS.length} cells are net positive in sample.` +
      (positiveCells === 0
        ? " Drag is not the whole story: widening the stop buys back cost but gives up the same edge, so the book stays cost-bound at every geometry tested."
        : " A positive cell means the stop distance was a real defect — confirm it on a fresh window before believing it."),
  );

  // ── context: the recorded layer2 book, same metrics ──
  try {
    const all = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Layer2Row[];
    const prod = all.filter((t) => {
      if (t.status !== "closed") return false;
      if (!t.entryPrice || !t.slPrice || t.entryTime == null) return false;
      return (Math.abs(t.slPrice - t.entryPrice) / t.entryPrice) * 10_000 >= 100;
    });
    const asSim: SimTrade[] = prod.map((t) => {
      const risk = Math.abs(t.entryPrice! - t.slPrice!);
      const riskUsd = risk * (t.sizeCoin ?? 0);
      const netR = t.pnlUsd != null && riskUsd > 0 ? t.pnlUsd / riskUsd : (t.realizedR ?? 0);
      return {
        coin: t.coin,
        side: t.type as "LONG" | "SHORT",
        entryTime: t.entryTime!,
        entryPrice: t.entryPrice!,
        stopPrice: t.slPrice!,
        tpPrice: t.tpPrice ?? 0,
        riskDist: risk,
        r: t.realizedR ?? 0,
        netR,
        reason: t.reason ?? "?",
        bars: 0,
        mfeR: t.mfeR ?? 0,
        barsToMfe: t.timeToMfe ?? 0,
        floored: false,
      };
    });
    console.log("  ── context ──");
    console.log(row("layer2 recorded (prod stop)", summarize(asSim)));
    console.log("");
    console.log("  layer2's entry-bar close IS the bar's extreme when the trigger is a");
    console.log("  momentum bar — that is the late% column above, on the same market.");
  } catch {
    console.log(`  (no layer2 export at ${TRADES_FILE} — skipping the context row)`);
  }

  console.log("");
  console.log("  Read `late%` and `cost/t` as mechanism checks, not as edge. This is the");
  console.log("  same 10-day in-sample book: it can show that the limit removes the late");
  console.log("  entries and cuts drag, and it cannot show that the book makes money.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
