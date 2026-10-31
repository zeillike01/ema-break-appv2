#!/usr/bin/env bun
/**
 * GATE SAVER LAB (2026-10-24) — what did each gate actually refuse, and was the
 * refusal worth money?
 *
 * Fire counts say a gate is busy; they say nothing about value. This prices the
 * refused population directly: every decision row the gates blocked is entered
 * counterfactually on the exact bar the engine decided on, using the cached 15m
 * bars and ONE plain exit model, so gates are compared on the same terms.
 *
 * Feed: `bun tmp/sig-pull.ts <days>` → tmp/signals.json (strategySignals paged
 * backwards, deduped per pair|side|signalBar, entered row preferred).
 *
 * Arms:
 *   kept    — rows the book actually took (context for the refused arms)
 *   per gate — rows whose `veto` text names that gate
 *
 * Attribution is by the engine's own words, and only the FIRST gate to fire is
 * recorded, so the arms are ordered as h4GateBlocks checks them.
 *
 * Exit model — deliberately plain and identical everywhere: 1 ATR(14) stop,
 * 2R target, 24h time stop, no costs. This is NOT the book's R-lock exit; it is
 * the same yardstick the deferred-entry replay used, so numbers are comparable.
 *
 * Reads tmp/signals.json + the kline cache. Writes nothing.
 */
import { readFileSync } from "node:fs";
import { getCachedKlines } from "./kline-cache";
import type { Kline } from "./types";

const STOP_BARS = 96; // 24h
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

const GATES: { label: string; re: RegExp }[] = [
  { label: "h4 volume climax", re: /volume climax/i },
  { label: "4h big candle pullback", re: /candle-size gate/i },
  { label: "4h dead candle pullback", re: /dead-candle/i },
  { label: "RSI heat ceiling", re: /RSI heat/i },
  { label: "4h EMA75 (short-only)", re: /ema75/i },
  { label: "short flow (short-only)", re: /flow/i },
  { label: "btc regime (long-only)", re: /regime/i },
  { label: "session breaker", re: /session/i },
  { label: "advisor 4h", re: /advisor/i },
  { label: "stretch veto", re: /stretch/i },
];

function atr14(bars: Kline[], idx: number): number {
  if (idx < 15) return NaN;
  let sum = 0;
  for (let i = idx - 13; i <= idx; i++) {
    const prev = bars[i - 1]!.close;
    const tr = Math.max(
      bars[i]!.high - bars[i]!.low,
      Math.abs(bars[i]!.high - prev),
      Math.abs(bars[i]!.low - prev),
    );
    sum += tr;
  }
  return sum / 14;
}

function simulateExit(
  bars: Kline[],
  entryIdx: number,
  side: "LONG" | "SHORT",
  entry: number,
  risk: number,
): { r: number; reason: string } {
  if (!(risk > 0) || !Number.isFinite(risk)) return { r: 0, reason: "no-risk" };
  const sl = side === "LONG" ? entry - SL_R * risk : entry + SL_R * risk;
  const tp = side === "LONG" ? entry + TP_R * risk : entry - TP_R * risk;
  for (let i = entryIdx; i < bars.length && i < entryIdx + STOP_BARS; i++) {
    const b = bars[i]!;
    if (side === "LONG" ? b.low <= sl : b.high >= sl) return { r: -SL_R, reason: "SL" };
    if (side === "LONG" ? b.high >= tp : b.low <= tp) return { r: TP_R, reason: "TP" };
  }
  const last = bars[Math.min(bars.length - 1, entryIdx + STOP_BARS - 1)]!;
  return { r: (side === "LONG" ? last.close - entry : entry - last.close) / risk, reason: "timeout" };
}

const signals: Sig[] = JSON.parse(readFileSync("tmp/signals.json", "utf8"));

const byPair = new Map<string, Sig[]>();
for (const s of signals) {
  const arr = byPair.get(s.pair) ?? [];
  arr.push(s);
  byPair.set(s.pair, arr);
}

type Row = { r: number; side: "LONG" | "SHORT"; day: string };
const arms = new Map<string, Row[]>();
const push = (k: string, r: Row): void => {
  const a = arms.get(k) ?? [];
  a.push(r);
  arms.set(k, a);
};

let priced = 0;
let unpriced = 0;

for (const [pair, list] of byPair) {
  let bars: Kline[];
  try {
    bars = (await getCachedKlines(pair, "15m")) as unknown as Kline[];
  } catch {
    unpriced += list.length;
    continue;
  }
  if (!bars?.length) {
    unpriced += list.length;
    continue;
  }
  const closeTimes = bars.map((b) => b.closeTime);

  for (const s of list) {
    // Signal bar index by closeTime; enter on the NEXT bar's open.
    let i = closeTimes.length - 1;
    while (i >= 0 && closeTimes[i]! > s.signalBarClose) i--;
    if (i < 0) {
      unpriced++;
      continue;
    }
    const entryIdx = i + 1;
    if (entryIdx >= bars.length - 1) {
      unpriced++;
      continue;
    }
    const risk = atr14(bars, i);
    const entry = bars[entryIdx]!.open;
    const res = simulateExit(bars, entryIdx, s.side, entry, risk);
    if (res.reason === "no-risk") {
      unpriced++;
      continue;
    }
    priced++;
    const day = new Date(bars[entryIdx]!.openTime).toISOString().slice(0, 10);
    const row: Row = { r: res.r, side: s.side, day };

    if (s.entered) {
      push("kept (actually taken)", row);
      continue;
    }
    const v = s.veto ?? "";
    let matched = false;
    for (const g of GATES) {
      if (g.re.test(v)) {
        push(g.label, row);
        matched = true;
        break;
      }
    }
    if (!matched) push("other / unlabelled", row);
  }
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f2 = (x: number): string => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "  -  ");

function line(label: string, rows: Row[]): string {
  if (!rows.length) return `${label.padEnd(26)} n=   0`;
  const sum = rows.reduce((a, b) => a + b.r, 0);
  const wr = (rows.filter((r) => r.r > 0).length / rows.length) * 100;
  const L = rows.filter((r) => r.side === "LONG");
  const S = rows.filter((r) => r.side === "SHORT");
  return (
    `${label.padEnd(26)} n=${String(rows.length).padStart(4)}  ΣR=${f2(sum).padStart(8)}  ` +
    `R/t=${f2(mean(rows.map((r) => r.r))).padStart(6)}  WR=${wr.toFixed(0).padStart(3)}%  ` +
    `LONG n=${String(L.length).padStart(4)} ${f2(mean(L.map((r) => r.r))).padStart(6)}  ` +
    `SHORT n=${String(S.length).padStart(4)} ${f2(mean(S.map((r) => r.r))).padStart(6)}`
  );
}

const span = signals.map((s) => s.signalBarClose);
console.log("GATE SAVER LAB — refused populations priced on the cached 15m bars");
console.log(
  `signals ${signals.length} · window ${new Date(Math.min(...span)).toISOString().slice(0, 10)} → ` +
    `${new Date(Math.max(...span)).toISOString().slice(0, 10)} · priced ${priced} · unpriced ${unpriced}`,
);
console.log("(R/t < 0 means the gate refused losers — it saved that much per trade)\n");

const hdr =
  "arm                        n      ΣR      R/t   WR                 LONG              SHORT";
console.log(hdr);
console.log("-".repeat(hdr.length));

const kept = arms.get("kept (actually taken)") ?? [];
console.log(line("kept (actually taken)", kept));
console.log("");
for (const g of GATES) {
  const rows = arms.get(g.label) ?? [];
  if (!rows.length) continue;
  console.log(line(g.label, rows));
}
const other = arms.get("other / unlabelled") ?? [];
if (other.length) console.log(line("other / unlabelled", other));

console.log("\nrefused totals: " + line("ALL refused", [...GATES.flatMap((g) => arms.get(g.label) ?? []), ...other]).trim());
