#!/usr/bin/env bun
/**
 * DEFERRED-ENTRY LAB (2026-10-23) — does waiting for the turn beat entering?
 *
 * Prices the operator's rule against the shipped engine on the SAME bars,
 * costs, sizing and exits. The ONLY difference is timing:
 *
 *   baseline  — signals are taken where the scanner emits them
 *   deferred  — a signal that fires while price is stretched is parked and
 *               re-issued at the bar where a lower high (short) plus a fading
 *               histogram peak confirms, with the stop anchored to the parked
 *               extreme; if the former higher low breaks first, the setup is
 *               cancelled and the trade never happens
 *
 * Then it sweeps the MACD parameters that drive the histogram confirmation
 * (the operator asked for the "perfect" one for THIS rule), reporting the top
 * arms by return per trade with a trade-count floor.
 *
 * Usage:
 *   bun run src/lib/run-deferred-entry-lab.ts
 *   bun run src/lib/run-deferred-entry-lab.ts --days 90 --pairs BTC,ETH
 *
 * Reads data/klines (see fetch-kline-cache.ts). Nothing is armed here.
 */
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest } from "./backtest";
import { DEFERRAL_DEFAULTS, type DeferralConfig } from "./deferred-entry";
import { LAYER1_PAIRS } from "./tracked-pairs";
import type { Kline } from "./types";

// ── args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const argValue = (flag: string) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
};
const DAYS = Number(argValue("--days") ?? 90);
const PAIR_FILTER = argValue("--pairs")?.split(",").map((p) => p.trim().toUpperCase());
const pairs = (PAIR_FILTER ?? ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI", "ARB", "NEAR"]).filter((p) =>
  LAYER1_PAIRS.includes(p),
);

const NOW = Date.now();
const FROM = NOW - DAYS * 86_400_000;
const STOP_PCT = 0.3; // DEFAULT_CONFIG.stopLossPercent
const LEVERAGE = 50; // DEFAULT_CONFIG.leverage

interface Arm {
  label: string;
  trades: number;
  wins: number;
  sumPnlPct: number;
  /** Leveraged P&L / the 1R that default sizing risks (0.3% × 50x = 15%). */
  sumR: number;
  worstPairDd: number;
  parked: number;
  cancelled: number;
  waitMean: number;
  waitMax: number;
}

const emptyArm = (label: string): Arm => ({
  label,
  trades: 0,
  wins: 0,
  sumPnlPct: 0,
  sumR: 0,
  worstPairDd: 0,
  parked: 0,
  cancelled: 0,
  waitMean: 0,
  waitMax: 0,
});

async function load(pair: string) {
  const [m15, h4] = await Promise.all([getCachedKlines(pair, "15m"), getCachedKlines(pair, "4h")]);
  const cut = (bars: CachedKline[]) => bars.filter((b) => b.openTime >= FROM) as unknown as Kline[];
  return { m15: cut(m15), h4: cut(h4) };
}

function addRun(arm: Arm, res: ReturnType<typeof runBacktest>) {
  const closed = res.trades.filter((t) => t.status === "closed" && t.pnlPercent != null);
  arm.trades += closed.length;
  arm.wins += closed.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const sum = closed.reduce((a, t) => a + (t.pnlPercent ?? 0), 0);
  arm.sumPnlPct += sum;
  arm.sumR += sum / (STOP_PCT * LEVERAGE);
  arm.worstPairDd = Math.max(arm.worstPairDd, res.maxDrawdown);
}

function fmt(arm: Arm): string {
  const wr = arm.trades ? ((100 * arm.wins) / arm.trades).toFixed(1) : "—";
  const perTrade = arm.trades ? (arm.sumR / arm.trades).toFixed(3) : "—";
  return (
    `${arm.label.padEnd(26)} trades=${String(arm.trades).padStart(4)}  WR=${String(wr).padStart(5)}%  ` +
    `R=${arm.sumR.toFixed(1).padStart(8)}  R/trade=${String(perTrade).padStart(7)}  ` +
    `worstDD=${arm.worstPairDd.toFixed(1).padStart(6)}%  deferred=${String(arm.parked).padStart(2)} ` +
    `wait≈${arm.waitMean.toFixed(1)}b${arm.waitMax ? ` (max ${arm.waitMax})` : ""}`
  );
}

const data = new Map<string, { m15: Kline[]; h4: Kline[] }>();
for (const p of pairs) data.set(p, await load(p));
const bars = [...data.values()].reduce((a, d) => a + d.m15.length, 0);
console.log(
  `window: last ${DAYS}d · pairs ${pairs.join(",")} · ${bars} 15m bars · ` +
    `sizing default (stop ${STOP_PCT}% × ${LEVERAGE}x = 1R) · nothing armed\n`,
);

// ── 1. baseline ─────────────────────────────────────────────────────────────
const baseline = emptyArm("BASELINE (shipped)");
for (const [, d] of data) addRun(baseline, runBacktest(d.m15, d.h4, {}));

// ── 2. deferred, default MACD (6/14/10) ─────────────────────────────────────
const baseCfg: DeferralConfig = { ...DEFERRAL_DEFAULTS };
const deferred = emptyArm("DEFERRED 6/14/10");
{
  let waitSum = 0;
  let waitCount = 0;
  let waitMax = 0;
  for (const [, d] of data) {
    const res = runBacktest(d.m15, d.h4, { entryDeferral: baseCfg });
    addRun(deferred, res);
    for (const t of res.trades) {
      const w = t.entrySignal.deferral?.waitedBars;
      if (w == null) continue;
      waitSum += w;
      waitCount += 1;
      waitMax = Math.max(waitMax, w);
    }
  }
  deferred.parked = waitCount;
  deferred.waitMean = waitCount ? waitSum / waitCount : 0;
  deferred.waitMax = waitMax;
}

console.log(fmt(baseline));
console.log(fmt(deferred));

// ── 2b. defer ALWAYS (diagnostic) ───────────────────────────────────────────
// The harness's signals are pullback confirmations: they almost never fire
// while price is stretched above the 24-bar VWAP, so the stretch-gated arm
// above barely engages on this data. Forcing every signal through the timing
// rule is what actually prices "wait for the lower high + fading histogram".
const alwaysCfg: DeferralConfig = { ...DEFERRAL_DEFAULTS, requireStretch: false };
const always = emptyArm("DEFER-ALWAYS 6/14/10");
{
  let waitSum = 0;
  let waitCount = 0;
  let waitMax = 0;
  for (const [, d] of data) {
    const res = runBacktest(d.m15, d.h4, { entryDeferral: alwaysCfg });
    addRun(always, res);
    for (const t of res.trades) {
      const w = t.entrySignal.deferral?.waitedBars;
      if (w == null) continue;
      waitSum += w;
      waitCount += 1;
      waitMax = Math.max(waitMax, w);
    }
  }
  always.parked = waitCount;
  always.waitMean = waitCount ? waitSum / waitCount : 0;
  always.waitMax = waitMax;
}
console.log(fmt(always));
console.log(
  `\nΔ deferred − baseline: R ${(deferred.sumR - baseline.sumR).toFixed(1)} · ` +
    `R/trade ${(deferred.trades ? deferred.sumR / deferred.trades : 0).toFixed(3)} vs ` +
    `${(baseline.trades ? baseline.sumR / baseline.trades : 0).toFixed(3)} · ` +
    `trades ${deferred.trades - baseline.trades}\n`,
);

// ── 3. MACD sweep for the confirmation histogram ────────────────────────────
const FAST = [5, 6, 8, 12];
const SLOW = [13, 14, 17, 21, 26];
const SIGNAL = [5, 9, 10];
const arms: Arm[] = [];
for (const fast of FAST) {
  for (const slow of SLOW) {
    if (slow <= fast + 2) continue; // MACD needs a real spread
    for (const signal of SIGNAL) {
      const cfg: DeferralConfig = {
        ...DEFERRAL_DEFAULTS,
        requireStretch: false, // see 2b: the timing rule is what is being tuned
        macdFast: fast,
        macdSlow: slow,
        macdSignal: signal,
      };
      const arm = emptyArm(`deferred ${fast}/${slow}/${signal}`);
      for (const [, d] of data) {
        const res = runBacktest(d.m15, d.h4, { entryDeferral: cfg });
        addRun(arm, res);
        arm.parked += res.trades.filter((t) => t.entrySignal.deferral).length;
      }
      arms.push(arm);
    }
  }
}

const MIN_TRADES = Math.max(20, Math.round(baseline.trades * 0.2));
const ranked = arms
  .filter((a) => a.trades >= MIN_TRADES)
  .sort((a, b) => b.sumR / b.trades - a.sumR / a.trades)
  .slice(0, 10);

console.log(`MACD SWEEP — ${arms.length} arms, top 10 by R/trade (min ${MIN_TRADES} trades):`);
for (const a of ranked) console.log("  " + fmt(a));

// ── 4. out-of-sample split ──────────────────────────────────────────────────
// 54 arms were tried, so the top row is a ranking, not a result. Split the
// window in half and ask whether the winner is still the winner in the half
// that did not choose it.
const mid = FROM + (DAYS * 86_400_000) / 2;
function halves(cfg?: DeferralConfig): { h1: string; h2: string } {
  const bucket = (label: "h1" | "h2") => {
    let trades = 0;
    let sum = 0;
    for (const [, d] of data) {
      const res = runBacktest(d.m15, d.h4, cfg ? { entryDeferral: cfg } : {});
      for (const t of res.trades) {
        if (t.status !== "closed" || t.pnlPercent == null || t.entryTime == null) continue;
        const inFirst = t.entryTime < mid;
        if ((label === "h1") !== inFirst) continue;
        trades += 1;
        sum += t.pnlPercent;
      }
    }
    void trades;
    return { trades, r: sum / (STOP_PCT * LEVERAGE) };
  };
  const a = bucket("h1");
  const b = bucket("h2");
  const f = (x: { trades: number; r: number }) =>
    `${x.trades} trades · ${(x.trades ? x.r / x.trades : 0).toFixed(3)} R/trade`;
  return { h1: f(a), h2: f(b) };
}

console.log(`\nOUT-OF-SAMPLE SPLIT (first ${DAYS / 2}d | second ${DAYS / 2}d):`);
console.log(`  baseline              ${JSON.stringify(halves())}`);
console.log(`  defer-always 6/14/10  ${JSON.stringify(halves({ ...DEFERRAL_DEFAULTS, requireStretch: false }))}`);
for (const arm of ranked.slice(0, 3)) {
  const m = arm.label.match(/deferred (\d+)\/(\d+)\/(\d+)/);
  if (!m) continue;
  const cfg: DeferralConfig = {
    ...DEFERRAL_DEFAULTS,
    requireStretch: false,
    macdFast: Number(m[1]),
    macdSlow: Number(m[2]),
    macdSignal: Number(m[3]),
  };
  console.log(`  ${arm.label.padEnd(21)} ${JSON.stringify(halves(cfg))}`);
}

const best = ranked[0];
if (best) {
  console.log(
    `\nbest: ${best.label} → R/trade ${(best.sumR / best.trades).toFixed(3)} ` +
      `vs baseline ${(baseline.sumR / baseline.trades).toFixed(3)} ` +
      `(${(((best.sumR / best.trades) / (baseline.sumR / baseline.trades) - 1) * 100).toFixed(0)}% ${best.sumR / best.trades >= baseline.sumR / baseline.trades ? "better" : "worse"})`,
  );
}
