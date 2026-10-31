#!/usr/bin/env bun
/**
 * DEFERRED-ENTRY REPLAY ON THE REAL SIGNAL LOG (2026-10-24).
 *
 * The harness lab measured a proxy engine. This replays the signals the LIVE
 * book actually produced (strategySignals decision rows, both entered and
 * vetoed) against the cached 15m bars, so the over-extension test lands on the
 * exact bar the engine decided on.
 *
 * For every logged signal:
 *   control  — enter at the next bar's open (what the engine does)
 *   deferred — if price is stretched at the signal bar, park and enter when the
 *              rule confirms (lower high + green histogram peak fading 2-3
 *              bars); cancelled if the former higher low breaks first
 *
 * BOTH paths use ONE exit model (1 ATR stop, 2 ATR target, 24h timeout) so the
 * comparison isolates TIMING. The exit model is not the bot's own exit engine —
 * it is deliberately plain and identical on both sides.
 *
 * Usage:
 *   bun tmp/sig-pull.ts 14            # writes tmp/signals.json from the deployment
 *   bun run src/lib/run-deferred-replay.ts
 */
import { readFileSync } from "node:fs";
import { getCachedKlines } from "./kline-cache";
import {
  advanceParked,
  buildDeferralSeries,
  DEFERRAL_DEFAULTS,
  parkSetup,
  stretchAt,
  type DeferralConfig,
} from "./deferred-entry";
import type { Kline } from "./types";

const STOP_BARS = 96; // 24h maximum hold (15m bars)
const TP_R = 2;
const SL_R = 1;

type Sig = {
  pair: string;
  side: "LONG" | "SHORT";
  signalBarClose: number;
  timestamp: number;
  entered: boolean;
  veto?: string | null;
};

const cfg: DeferralConfig = { ...DEFERRAL_DEFAULTS };
const signals: Sig[] = JSON.parse(readFileSync("tmp/signals.json", "utf8"));

const byPair = new Map<string, Sig[]>();
for (const s of signals) {
  const arr = byPair.get(s.pair) ?? [];
  arr.push(s);
  byPair.set(s.pair, arr);
}

function atr14(bars: Kline[], idx: number): number {
  if (idx < 15) return NaN;
  let sum = 0;
  for (let i = idx - 13; i <= idx; i++) {
    const prev = bars[i - 1].close;
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - prev),
      Math.abs(bars[i].low - prev),
    );
    sum += tr;
  }
  return sum / 14;
}

/** One plain exit model, used by BOTH arms. */
function simulateExit(
  bars: Kline[],
  entryIdx: number,
  side: "LONG" | "SHORT",
  entry: number,
  risk: number,
): { r: number; reason: string; bars: number } {
  if (!(risk > 0) || !Number.isFinite(risk)) return { r: 0, reason: "no-risk", bars: 0 };
  const sl = side === "LONG" ? entry - SL_R * risk : entry + SL_R * risk;
  const tp = side === "LONG" ? entry + TP_R * risk : entry - TP_R * risk;
  for (let i = entryIdx; i < bars.length && i < entryIdx + STOP_BARS; i++) {
    const b = bars[i];
    // Conservative within-bar ordering: the stop is assumed to print first.
    if (side === "LONG" ? b.low <= sl : b.high >= sl) {
      return { r: -SL_R, reason: "SL", bars: i - entryIdx + 1 };
    }
    if (side === "LONG" ? b.high >= tp : b.low <= tp) {
      return { r: TP_R, reason: "TP", bars: i - entryIdx + 1 };
    }
  }
  const last = bars[Math.min(bars.length - 1, entryIdx + STOP_BARS - 1)];
  const r = ((side === "LONG" ? last.close - entry : entry - last.close) / risk) as number;
  return { r, reason: "timeout", bars: Math.min(bars.length - 1, entryIdx + STOP_BARS - 1) - entryIdx };
}

interface Row {
  r: number;
  reason: string;
  bars: number;
}

let considered = 0;
let noBar = 0;
let notStretched = 0;
let stretched = 0;
let confirmed = 0;
let cancelled = 0;
let lateSignal = 0;

const controlAll: Row[] = [];
const controlStretched: Row[] = [];
/** Control arm restricted to the SAME signals the deferred arm entered (paired). */
const controlConfirmed: Row[] = [];
const deferredStretched: Row[] = [];
/** Paired (control, deferred) rows for signals the rule actually re-timed. */
const pairs: { control: number; deferred: number }[] = [];
const waits: number[] = [];
const cancelReasons = new Map<string, number>();

for (const [pair, list] of byPair) {
  let bars: Kline[];
  try {
    bars = (await getCachedKlines(pair, "15m")) as unknown as Kline[];
  } catch {
    continue;
  }
  if (!bars?.length) continue;
  const series = buildDeferralSeries(bars, cfg);
  const closeIdx = new Map<number, number>();
  for (let i = 0; i < bars.length; i++) closeIdx.set(bars[i].closeTime, i);

  for (const sig of list) {
    const idx = closeIdx.get(sig.signalBarClose);
    if (idx == null) {
      noBar++;
      continue;
    }
    considered++;
    const entryIdx = idx + 1;
    if (entryIdx >= bars.length) continue;

    const controlRisk = atr14(bars, idx);
    const control = simulateExit(bars, entryIdx, sig.side, bars[entryIdx].open, controlRisk);
    controlAll.push(control);

    const read = stretchAt(bars, series, idx, sig.side, cfg);
    if (!read.extended) {
      notStretched++;
      continue;
    }
    stretched++;
    controlStretched.push(control);

    const setup = parkSetup(bars, sig.side, idx, cfg);
    if (!setup) {
      // No guard level → nothing to wait on; the engine's own entry stands.
      cancelled++;
      cancelReasons.set("no guard level", (cancelReasons.get("no guard level") ?? 0) + 1);
      // Unchanged by the rule → not part of the paired timing comparison.
      continue;
    }
    let resolved = false;
    for (let j = idx + 1; j < bars.length; j++) {
      const step = advanceParked(bars, series, setup, j, cfg);
      if (step.action === "wait") continue;
      resolved = true;
      if (step.action === "cancel") {
        cancelled++;
        cancelReasons.set(step.reason, (cancelReasons.get(step.reason) ?? 0) + 1);
        break;
      }
      const confirmEntryIdx = j + 1;
      if (confirmEntryIdx >= bars.length) {
        lateSignal++;
        cancelled++;
        break;
      }
      confirmed++;
      waits.push(j - idx);
      const risk = atr14(bars, j);
      const late = simulateExit(bars, confirmEntryIdx, sig.side, bars[confirmEntryIdx].open, risk);
      // PAIRED: the same signal, taken at the signal bar vs taken on the turn,
      // so the difference is timing alone rather than two populations.
      controlConfirmed.push(control);
      deferredStretched.push(late);
      pairs.push({ control: control.r, deferred: late.r });
      break;
    }
    if (!resolved) {
      cancelled++;
      cancelReasons.set("never confirmed before data ended", (cancelReasons.get("never confirmed before data ended") ?? 0) + 1);
    }
  }
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const wr = (rows: Row[]) => (rows.length ? (100 * rows.filter((r) => r.r > 0).length) / rows.length : NaN);
const wins = (rows: Row[]) => rows.filter((r) => r.reason === "TP").length;
const fmt = (rows: Row[], label: string) =>
  `${label.padEnd(30)} n=${String(rows.length).padStart(5)}  meanR=${mean(rows.map((r) => r.r)).toFixed(3).padStart(6)}  ` +
  `medianR=${median(rows.map((r) => r.r)).toFixed(2).padStart(5)}  TP=${String(wins(rows)).padStart(4)}  WR=${wr(rows).toFixed(1)}%`;

console.log(`DEFERRED-ENTRY REPLAY — real logged signals, cached 15m bars`);
console.log(`signals: ${signals.length} · matched to a bar: ${considered} · no bar: ${noBar}`);
console.log(`stretch gate (${cfg.overExtendVwapPct}% from VWAP & RSI7≥${cfg.overExtendRsi}): ${stretched} stretched, ${notStretched} not\n`);
console.log(fmt(controlAll, "control (all signals)"));
console.log(fmt(controlStretched, "control (stretched only)"));
console.log(fmt(controlConfirmed, "control (same confirmed setups)"));
console.log(fmt(deferredStretched, "deferred (same confirmed setups)"));
console.log(
  `\nstretched outcomes: confirmed=${confirmed} cancelled=${cancelled} · wait mean=${mean(waits).toFixed(1)} bars, max=${waits.length ? Math.max(...waits) : 0}`,
);
if (cancelReasons.size) console.log("cancel reasons:", [...cancelReasons.entries()]);
const pairedDeltas = pairs.map((p) => p.deferred - p.control);
console.log(
  `\nPAIRED timing effect (n=${pairedDeltas.length}): ΔmeanR = ${mean(pairedDeltas).toFixed(3)} · ` +
    `better in ${pairedDeltas.filter((d) => d > 0).length}, worse in ${pairedDeltas.filter((d) => d < 0).length}, flat ${pairedDeltas.filter((d) => d === 0).length}`,
);
