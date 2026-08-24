/**
 * 5-MINUTE TUNING LAB v2 — pure price action + market structure, no EMA.
 *
 * Self-contained research script. NOTHING here touches the live bot.
 *
 * New in v2: mode "structure" — the entry trigger is a raw market
 * structure shift (MSS/CHoCH), no EMA anywhere in the signal path:
 *
 *   LONG : failed lower low forms (HL) → enter when a bar CLOSES above
 *          the last swing high (the LH between the lows). SL at the HL.
 *   SHORT: failed higher high forms (LH) → enter when a bar CLOSES below
 *          the last swing low (the HL between the highs). SL at the LH.
 *
 * Optional gates still testable: 4H MACD filter, 3m EMA31 confirm.
 * Reference rows include the live 15m EMA config for apples-to-apples.
 *
 * Runs on the 5 pairs with full 30d 5m history.
 *
 * Usage: bun run src/lib/run-5m-lab.ts
 */

import { scanReversalSignals, checkEma3mFilter, detectPivots, calculateMACD } from "./strategy";
import type { Kline, Signal, Pivot } from "./types";
import * as fs from "fs";
import * as path from "path";

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR"];
const CACHE_TAG = new Date().toISOString().slice(0, 10);
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const LOCK_STEP_R = 1.5;
const MAX_TARGET_R = 20;
const SLIP_PCT = 0.05;
const FUNDING_PER_8H = 0.0001;

const FEE_MAP: Record<string, { taker: number }> = {
  SOL: { taker: 0.04 }, ADA: { taker: 0.06 }, PEPE: { taker: 0.06 },
  AVAX: { taker: 0.04 }, NEAR: { taker: 0.06 },
};

function loadTf(coin: string, tf: string): Kline[] {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  const f = fs.existsSync(p) ? p : sp;
  return JSON.parse(fs.readFileSync(f, "utf-8")) as Kline[];
}

/* ── Pure market-structure signal generator (no EMA) ─────────────── */

function scanPureStructure(
  k: Kline[],
  k4h: Kline[],
  lb: number,
  maxAge: number,
  use4hFilter: boolean,
): Signal[] {
  const pivots = detectPivots(k, lb, 0);
  const closes = k.map((x) => x.close);

  // 4H MACD filter (optional)
  const h4 = new Map<number, { long: boolean; short: boolean }>();
  if (use4hFilter) {
    const macd = calculateMACD(k4h.map((x) => x.close), 8, 17, 9);
    for (let i = 0; i < k4h.length; i++) {
      if (isNaN(macd.histogram[i])) continue;
      h4.set(k4h[i].openTime, { long: macd.histogram[i] > 0, short: macd.histogram[i] < 0 });
    }
  }
  const h4Allow = (barOpenTime: number, dir: "long" | "short") => {
    if (!use4hFilter) return true;
    let best = -1;
    for (const t of h4.keys()) if (t <= barOpenTime && t > best) best = t;
    if (best < 0) return false;
    return h4.get(best)![dir];
  };

  const signals: Signal[] = [];
  const lowHist: Pivot[] = [];
  const highHist: Pivot[] = [];
  let pi = 0;
  let longBroken = false, shortBroken = false;
  let firedLow = -1, firedHigh = -1;

  for (let i = 1; i < k.length; i++) {
    while (pi < pivots.length && pivots[pi].index <= i) {
      const p = pivots[pi];
      if (p.type === "low") { lowHist.push(p); if (lowHist.length > 3) lowHist.shift(); longBroken = false; }
      else { highHist.push(p); if (highHist.length > 3) highHist.shift(); shortBroken = false; }
      pi++;
    }
    const close = closes[i];
    const lastLow = lowHist[lowHist.length - 1] ?? null;
    const lastHigh = highHist[highHist.length - 1] ?? null;
    if (lastLow && close < lastLow.price) longBroken = true;
    if (lastHigh && close > lastHigh.price) shortBroken = true;

    // LONG: failed lower low (HL) + close above the last swing high (LH break)
    if (
      lastLow && lastHigh &&
      lastLow.index > firedLow &&
      !longBroken &&
      i - lastLow.index <= maxAge &&
      lowHist.length >= 2 &&
      lastLow.price > lowHist[lowHist.length - 2].price && // HL — failed to make new low
      (lowHist.length < 3 || lowHist[lowHist.length - 2].price < lowHist[lowHist.length - 3].price) && // downtrend context
      close > lastHigh.price && // structure break: reclaim the LH
      h4Allow(k[i].openTime, "long")
    ) {
      signals.push({
        type: "LONG", time: k[i].closeTime, price: close, index: i,
        ema50: 0, ema75_4h: 0,
        structurePrice: lastLow.price,
        reason: `PURE-PA LONG: HL @ ${lastLow.price} + close above LH @ ${lastHigh.price}`,
      });
      firedLow = lastLow.index;
    }

    // SHORT: failed higher high (LH) + close below the last swing low (HL break)
    if (
      lastLow && lastHigh &&
      lastHigh.index > firedHigh &&
      !shortBroken &&
      i - lastHigh.index <= maxAge &&
      highHist.length >= 2 &&
      lastHigh.price < highHist[highHist.length - 2].price && // LH — failed to make new high
      (highHist.length < 3 || highHist[highHist.length - 2].price > highHist[highHist.length - 3].price) && // uptrend context
      close < lastLow.price && // structure break: lose the HL
      h4Allow(k[i].openTime, "short")
    ) {
      signals.push({
        type: "SHORT", time: k[i].closeTime, price: close, index: i,
        ema50: 0, ema75_4h: 0,
        structurePrice: lastHigh.price,
        reason: `PURE-PA SHORT: LH @ ${lastHigh.price} + close below HL @ ${lastLow.price}`,
      });
      firedHigh = lastHigh.index;
    }
  }
  return signals;
}

/* ── Configs ──────────────────────────────────────────────────────── */

interface LabConfig {
  label: string;
  entryTf: string;
  mode: "ema" | "structure";
  lb: number;
  ema: number;      // mode "ema" only
  maxAge: number;
  confirmTf: string | null;
  filter4h: boolean;
}

const CONFIGS: LabConfig[] = [
  // Reference: live 15m EMA config (same lab walker, apples-to-apples)
  { label: "REF 15m EMA41 (live)", entryTf: "15m", mode: "ema", lb: 10, ema: 41, maxAge: 12, confirmTf: "3m", filter4h: true },
  { label: "REF 15m pure-PA LB10", entryTf: "15m", mode: "structure", lb: 10, ema: 0, maxAge: 12, confirmTf: null, filter4h: true },
  // 5m pure price action
  { label: "5m PA LB10 4Hfilt", entryTf: "5m", mode: "structure", lb: 10, ema: 0, maxAge: 12, confirmTf: null, filter4h: true },
  { label: "5m PA LB30 4Hfilt", entryTf: "5m", mode: "structure", lb: 30, ema: 0, maxAge: 36, confirmTf: null, filter4h: true },
  { label: "5m PA LB30 + 3m conf", entryTf: "5m", mode: "structure", lb: 30, ema: 0, maxAge: 36, confirmTf: "3m", filter4h: true },
  { label: "5m PA LB20 4Hfilt", entryTf: "5m", mode: "structure", lb: 20, ema: 0, maxAge: 24, confirmTf: null, filter4h: true },
  { label: "5m PA LB40 4Hfilt", entryTf: "5m", mode: "structure", lb: 40, ema: 0, maxAge: 48, confirmTf: null, filter4h: true },
  { label: "5m PA LB30 NO filter", entryTf: "5m", mode: "structure", lb: 30, ema: 0, maxAge: 36, confirmTf: null, filter4h: false },
];

/* ── Walker ───────────────────────────────────────────────────────── */

interface Trade {
  coin: string; type: "LONG" | "SHORT";
  r: number; pnlUsd: number; fees: number; holdMs: number;
}

function runConfig(cfg: LabConfig): { trades: Trade[]; final: number; maxDD: number } {
  const trades: Trade[] = [];
  let equity = STARTING_CAPITAL;
  let peak = equity, maxDD = 0;

  interface Pending {
    coin: string; type: "LONG" | "SHORT"; time: number; entryIdx: number;
    entry: number; sl: number;
  }
  const all: Pending[] = [];

  for (const coin of PAIRS) {
    const k = loadTf(coin, cfg.entryTf);
    const k4h = loadTf(coin, "4h");
    const kc = cfg.confirmTf ? loadTf(coin, cfg.confirmTf) : [];

    const sigs = cfg.mode === "ema"
      ? scanReversalSignals(k, k4h, cfg.lb, "macd", cfg.ema, cfg.maxAge)
      : scanPureStructure(k, k4h, cfg.lb, cfg.maxAge, cfg.filter4h);

    for (const sig of sigs) {
      if (!sig.structurePrice) continue;
      if (kc.length) {
        const upTo = kc.filter((x) => x.closeTime <= sig.time);
        if (upTo.length >= 40) {
          const c = checkEma3mFilter(upTo, sig.type, 31);
          if (!c.confirmed) continue;
        }
      }
      const slip = sig.price * (SLIP_PCT / 100);
      const entry = sig.type === "LONG" ? sig.price + slip : sig.price - slip;
      all.push({
        coin, type: sig.type as "LONG" | "SHORT", time: sig.time,
        entryIdx: k.findIndex((x) => x.openTime >= sig.time),
        entry, sl: sig.structurePrice,
      });
    }
  }
  all.sort((a, b) => a.time - b.time);

  let busyUntil = 0;
  for (const sig of all) {
    if (sig.time < busyUntil) continue;
    const k = loadTf(sig.coin, cfg.entryTf);
    const risk = Math.abs(sig.entry - sig.sl);
    if (risk <= 0 || sig.entryIdx < 0) continue;
    const size = (equity * RISK_PCT) / risk;
    const notional = size * sig.entry;
    const feeRate = (FEE_MAP[sig.coin]?.taker ?? 0.05) / 100;
    const entryFee = notional * feeRate;

    let exitPrice = 0, exitTime = 0;
    for (let i = sig.entryIdx + 1; i < k.length; i++) {
      const bar = k[i];
      const fav = sig.type === "LONG" ? bar.high : bar.low;
      const adv = sig.type === "LONG" ? bar.low : bar.high;
      const rOf = (px: number) => ((px - sig.entry) * (sig.type === "LONG" ? 1 : -1)) / risk;

      if (sig.type === "LONG" ? adv <= sig.sl : adv >= sig.sl) {
        exitPrice = sig.sl; exitTime = bar.closeTime; break;
      }
      const peakR = rOf(fav);
      if (peakR >= 3) {
        const lock = Math.min(3 + Math.floor((peakR - 3) / LOCK_STEP_R) * LOCK_STEP_R, MAX_TARGET_R);
        if (lock >= MAX_TARGET_R) {
          exitPrice = sig.entry * (1 + (sig.type === "LONG" ? 1 : -1) * MAX_TARGET_R * (risk / sig.entry));
          exitTime = bar.closeTime; break;
        }
        const lockPx = sig.entry + (sig.type === "LONG" ? 1 : -1) * lock * risk;
        if (sig.type === "LONG" ? adv <= lockPx : adv >= lockPx) {
          exitPrice = lockPx; exitTime = bar.closeTime; break;
        }
      }
      exitPrice = bar.close; exitTime = bar.closeTime;
    }
    if (!exitTime) { exitPrice = k[k.length - 1].close; exitTime = k[k.length - 1].closeTime; }

    const exitSlip = exitPrice * (SLIP_PCT / 100);
    const exitAdj = sig.type === "LONG" ? exitPrice - exitSlip : exitPrice + exitSlip;
    const grossPnl = (exitAdj - sig.entry) * size * (sig.type === "LONG" ? 1 : -1);
    const exitFee = size * exitAdj * feeRate;
    const funding = notional * FUNDING_PER_8H * (Math.max(0, exitTime - sig.time) / (8 * 3600_000));
    const fees = entryFee + exitFee + funding;
    const pnl = grossPnl - fees;

    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
    busyUntil = exitTime;

    const r = pnl / (equity * RISK_PCT > 0 ? equity * RISK_PCT : 1);
    trades.push({ coin: sig.coin, type: sig.type, r, pnlUsd: pnl, fees, holdMs: exitTime - sig.time });
  }

  return { trades, final: equity, maxDD };
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  5M LAB v2 — pure price action vs EMA  (5 pairs, 30d, $150, friction)");
  console.log("  Pairs: " + PAIRS.join(", "));
  console.log("═══════════════════════════════════════════════════════════════════");

  const results = CONFIGS.map((cfg) => ({ cfg, ...runConfig(cfg) }));

  console.log("\n  " + "Config".padEnd(24) + "Trades".padStart(7) + "WR%".padStart(7) + "PF".padStart(6) + "AvgR".padStart(8) + "Fees".padStart(8) + "Final".padStart(8) + "Return".padStart(9) + "MaxDD".padStart(7));
  for (const { cfg, trades, final, maxDD } of results) {
    const wins = trades.filter((t) => t.pnlUsd > 0);
    const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(trades.filter((t) => t.pnlUsd <= 0).reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
    const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
    const fees = trades.reduce((s, t) => s + t.fees, 0);
    console.log(
      "  " + cfg.label.padEnd(24) +
      String(trades.length).padStart(7) +
      (trades.length ? (wins.length / trades.length * 100).toFixed(0) + "%" : "—").padStart(7) +
      (pf === Infinity ? "∞" : pf.toFixed(2)).padStart(6) +
      ((avgR >= 0 ? "+" : "") + avgR.toFixed(2) + "R").padStart(8) +
      ("$" + fees.toFixed(1)).padStart(8) +
      ("$" + final.toFixed(0)).padStart(8) +
      ((final / STARTING_CAPITAL - 1 >= 0 ? "+" : "") + ((final / STARTING_CAPITAL - 1) * 100).toFixed(1) + "%").padStart(9) +
      ("-" + maxDD.toFixed(1) + "%").padStart(7)
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
