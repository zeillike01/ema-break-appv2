#!/usr/bin/env bun
/**
 * FULL-STACK 15m EMA TREND GATE — 3 MONTHS  (`bun run lab:fullstack`)
 *
 * THE ASK (user, 2026-09-25): "How about 100 and 75 EMA in 15mins. When you
 * backtest it, bring the whole stack with it — advisors and other gates."
 *
 * So this lab does not price the gate against the bare spec engine (lab:ema200
 * did that). It rebuilds THE WHOLE KLINE-DERIVABLE STACK, in the order the live
 * engine applies it, and then asks whether an EMA75 / EMA100 / EMA200 positional
 * gate adds anything ON TOP of it.
 *
 * WHAT "THE WHOLE STACK" MEANS HERE — the layers that are default-ON in
 * `DEFAULT_CONFIG` (src/lib/layer2-signal.ts) and derivable from klines:
 *
 *   L0 spec        EMA50 break + HL/LH, 4H EMA75 regime, confirmLag ON, costs,
 *                  shipped R-lock exit 1.5R/0.25/6R                [anchor]
 *   L1 h4gates     h4GateBlocks ALL ON: 4H volume climax (≥4× median), big
 *                  pullback (≥4%), dead pullback (≤1%), RSI(7) heat ≥80
 *                  → MUST reproduce lab:gate3m's "ALL ON" arm, to the digit
 *   L2 advisor     4H divergence/exhaustion veto, mode "both" (pair + BTC),
 *                  thresholds LONG 2 / SHORT 1 — the replay-validated config
 *                  (identical CFG to run-1h-migration-lab / run-4h-ema75-sweep)
 *   L3 trend       hard EMA5 vs EMA20 gate on 15m: LONG needs EMA5 > EMA20,
 *                  SHORT needs EMA5 < EMA20, ties block (the live `longTrendGate`)
 *   L4 stretch     EMA-stretch ceiling: block when the signal candle is >1.5%
 *                  from EMA5 (live `maxEmaStretchPct: 1.5`)
 *   L5 rsiWick     RSI(7) wick guard: LONG blocked above 78 (live `maxRsiLong`)
 *
 * NOT reconstructible (no historical L1 order book) and therefore NOT in the
 * stack: the book/flow score terms (weight 22/22), funding, spread, minScore/
 * minGap, and the L1-only blockers. Entry selection is held constant across
 * every arm — the layers are the only variable.
 *
 * CAUSALITY: every layer reads the signal candle and earlier only. The gate and
 * the L3/L4/L5 layers read at the signal candle's CLOSE; the 4H layers read the
 * last 4H bar that closed at or before the signal candle's OPEN (the convention
 * the h4gate-3month lab validated by reproducing the audited books).
 *
 * TWO CONVENTIONS, BOTH REPORTED (same as lab:ema200): static deletion prices
 * the gate over a frozen book; the re-simulation (`entryVeto`) lets a blocked
 * candidate free its slot for the next signal. They disagree, and the split of
 * Δ net R into "deleted" vs "refill" is printed for exactly that reason.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import { ema } from "./layer2-signal";
import {
  advisorVetoForMode,
  evaluateAdvisor,
  rsiSeries,
  type StoredAdvisorMetrics,
} from "./htf-advisor";
import {
  extAtrApprox,
  h4GateBlocks,
  h4ShadowFromKlines,
  rsi7FromCloses,
  type H4GateCfg,
} from "./h4-shadow";
import { computeAtrPct } from "./mexc/indicators";
import { ema200GateReadAt, ema200Series, type Ema200GateCfg, type Ema200Side } from "./ema200-structure";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const H = 3_600_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 700;
const ADV_WINDOW = 400;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;
const OUT = path.join(process.cwd(), "data", "lab", "fullstack-ema-3month.json");

/** Identical to lab:ema200 / lab:gate3m BASE. */
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
};

/** Live 4H gate defaults (h4VolClimaxBlock / PullbackBig / PullbackDead / rsiHeatMax). */
const H4_CFG: H4GateCfg = {
  h4VolClimaxBlock: true,
  h4PullbackBigBlock: true,
  h4PullbackDeadBlock: true,
  rsiHeatMax: 80,
};

/** The live advisor config, copied from DEFAULT_CONFIG / run-1h-migration-lab. */
const ADVISOR_CFG_4H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdWeight: 1,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
/** Per-side veto thresholds: LONG 2 (confluence), SHORT 1 (every flagged short lost). */
const ADV_THR_LONG = 2;
const ADV_THR_SHORT = 1;

/** EMA-stretch ceiling / RSI wick guard, live defaults. */
const MAX_STRETCH_PCT = 1.5;
const MAX_RSI_LONG = 78;
const EMA_FAST = 5;
const EMA_SLOW = 20;
/** extAtr proxy used by lab:gate3m (what makes the L1 anchor reproduce). */
const EXT_ATR_EMA = 21;

const GATE_PERIODS = [75, 100, 200];
const GATE_TOL = 1.0; // loose role arm: within 1% of the EMA…
const GATE_AGE = 10; // …in the last 10 candles (~2.5h)
type Arm = { key: "P" | "P+T"; label: string };
const ARMS: Arm[] = [
  { key: "P", label: "P" },
  { key: "P+T", label: "P+T" },
];
const FDR_BAR = Math.sqrt(2 * Math.log(GATE_PERIODS.length * ARMS.length));

const gateCfg = (period: number, arm: Arm): Ema200GateCfg => ({
  period,
  slopeLookbackBars: 0,
  touchLookbackBars: arm.key === "P+T" ? 30 : 0,
  touchTolerancePct: GATE_TOL,
  maxTouchAgeBars: GATE_AGE,
  maxExtensionPct: 0,
});

type Side = Ema200Side;
type Row = {
  pair: string;
  side: Side;
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
  sigTime: number;
};
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number };
type PairData = {
  k15: Kline[];
  k4h: Kline[];
  ema5: number[];
  ema20: number[];
  emaExt: number[];
  rsi7: number[];
  gate: Record<number, number[]>;
};

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN };
  let cum = 0, peak = 0, maxDDr = 0, gp = 0, gl = 0, wins = 0, net = 0;
  for (const t of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += t.r;
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
    if (t.r > 0) { wins++; gp += t.r; } else if (t.r < 0) gl -= t.r;
  }
  return { n, wr: (wins / n) * 100, net, netPerT: net / n, maxDDr, pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN };
}

/** Paired-day diff in mean R/trade (a − b) over shared days. */
function pairedDayDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number; better: number } {
  const mean = (rows: Row[]) => {
    const m = new Map<number, { sum: number; n: number }>();
    for (const t of rows) { const x = m.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; m.set(t.day, x); }
    return m;
  };
  const A = mean(a), B = mean(b), diffs: number[] = [];
  let better = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    const da = x.sum / x.n, db = y.sum / y.n;
    diffs.push(da - db);
    if (da > db) better++;
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0, better: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, better };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : "—");
const line = (label: string, s: Stats) =>
  `${label.padEnd(26)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)}`;

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

/** Advisor state over a bar series, sampled by time (port of run-1h-migration-lab). */
function advisorLookup(kl: Kline[], cfg: typeof ADVISOR_CFG_4H) {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (st) {
      m.set(st.barTime, {
        longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons,
        shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons,
      });
    }
  }
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number): StoredAdvisorMetrics | undefined => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid]! <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]!) : undefined;
  };
}

// ── Stack layers ─────────────────────────────────────────────────────────────
type LayerId = "h4gates" | "advisor" | "trend" | "stretch" | "rsiWick";
const LAYERS: { id: LayerId; label: string; note: string }[] = [
  { id: "h4gates", label: "+H4 gates", note: "vol-climax / big-pb / dead-pb / rsi-heat-80" },
  { id: "advisor", label: "+4H advisor", note: "divergence+exhaustion, mode both, thr L2/S1" },
  { id: "trend", label: "+EMA5/20 gate", note: "15m hard trend gate, ties block" },
  { id: "stretch", label: "+stretch 1.5%", note: "max distance from EMA5" },
  { id: "rsiWick", label: "+RSI7 wick 78", note: "long-side wick guard" },
];

type Feat = {
  h4: string | null;
  advisor: boolean;
  trend: boolean;
  stretch: boolean;
  rsiWick: boolean;
  gate: Record<string, { allow: boolean; distPct: number }>; // key = `${period}|${arm}`
};
const blocks = (f: Feat, on: Set<LayerId>): string | null => {
  if (on.has("h4gates") && f.h4) return `h4:${f.h4}`;
  if (on.has("advisor") && f.advisor) return "advisor";
  if (on.has("trend") && f.trend) return "trend";
  if (on.has("stretch") && f.stretch) return "stretch";
  if (on.has("rsiWick") && f.rsiWick) return "rsiWick";
  return null;
};

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ FULL-STACK 15m EMA TREND GATE · 3 MONTHS · 2026-06-19 → 2026-09-19 ═══");
  console.log(`engine : backtest.ts (audited) · EMA50 break + HL/LH · 4H EMA75 · confirmLag ON`);
  console.log(`exit   : shipped R-lock 1.5R/0.25/6 · SL 1.5% · costs ${COSTS.takerFeePct}/${COSTS.makerFeePct}/${COSTS.entrySlipPct}/${COSTS.exitSlipPct} bp-model`);
  console.log(`stack  : H4 gates (live defaults) → 4H advisor (both, L2/S1) → EMA5/20 trend → stretch 1.5% → RSI7 wick 78`);
  console.log(`gate   : 15m EMA 75/100/200 positional gate on top · role arm = touched within ${GATE_TOL}% in ${GATE_AGE} candles`);
  console.log(`test   : blocked−kept paired-day t, bar |t| ≥ ${num(FDR_BAR)} (k=${GATE_PERIODS.length * ARMS.length} cells)\n`);

  // ── Load ───────────────────────────────────────────────────────────────────
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * H;
  const since4hAdv = WINDOW_START - ADV_WINDOW * 4 * H;
  const data = new Map<string, PairData>();
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < WARMUP_15M_BARS + 96 || k4h.length < 90) { skipped++; continue; }
      const closes = k15.map((k) => k.close);
      const gate: Record<number, number[]> = {};
      for (const p of GATE_PERIODS) gate[p] = ema200Series(k15, p);
      data.set(pair, {
        k15, k4h,
        ema5: ema(closes, EMA_FAST),
        ema20: ema(closes, EMA_SLOW),
        emaExt: ema(closes, EXT_ATR_EMA),
        rsi7: rsiSeries(closes, 7),
        gate,
      });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) · ${[...data.values()].reduce((a, d) => a + d.k15.length, 0).toLocaleString()} 15m bars · ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ── 4H advisor state (pair layer + the BTC market layer) ───────────────────
  const advPairs = new Map<string, ReturnType<typeof advisorLookup>>();
  for (const [pair, d] of data) {
    const kl = d.k4h.filter((b) => b.openTime >= since4hAdv);
    advPairs.set(pair, advisorLookup(kl, ADVISOR_CFG_4H));
  }
  let btcLookup = advisorLookup([], ADVISOR_CFG_4H);
  try {
    const btc = toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }));
    btcLookup = advisorLookup(btc.filter((b) => b.openTime >= since4hAdv), ADVISOR_CFG_4H);
    console.log(`advisor: ${advPairs.size} pair legs + BTC market leg · window ${new Date(btc[0]!.openTime).toISOString().slice(0, 10)}→${new Date(btc[btc.length - 1]!.openTime).toISOString().slice(0, 10)}`);
  } catch {
    console.log("advisor: BTC leg unavailable — the market layer fails OPEN (as the live stack does)");
  }
  console.log(`advisor state built · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── L0: every candidate the spec engine can produce (no vetoes) ────────────
  const candidates: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      candidates.push({
        pair,
        side: t.entrySignal.type as Side,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
      });
    }
  }
  candidates.sort((a, b) => a.entryTime - b.entryTime);
  const sSpec = stats(candidates);
  console.log("── ANCHOR 1 · L0 must reproduce lab:ema200 / lab:gate3m baseline ──");
  console.log(`${line("L0 spec (+4H EMA75)", sSpec)}   documented: 1618t / +49.100R / +0.030346`);

  // ── Per-candidate layer features (computed ONCE; vetoes are lookups) ───────
  const feats = new Map<Row, Feat>();
  for (const row of candidates) {
    const d = data.get(row.pair)!;
    const sigIdx = Math.floor((row.sigTime - d.k15[0]!.openTime) / BAR_MS);
    const b = d.k15[sigIdx];
    if (!b) { feats.set(row, { h4: null, advisor: false, trend: false, stretch: false, rsiWick: false, gate: {} }); continue; }
    const close = b.close;
    // 4H shadow as of the last 4H bar closed at/before the signal candle's OPEN.
    let ptr = 0;
    while (ptr + 1 < d.k4h.length && d.k4h[ptr + 1]!.closeTime <= b.openTime) ptr++;
    const h4 = h4ShadowFromKlines(d.k4h.slice(0, ptr + 1), b.openTime);
    const extAtr = extAtrApprox(row.side, close, d.emaExt[sigIdx] ?? close, computeAtrPct(d.k15.slice(Math.max(0, sigIdx - 20), sigIdx + 1)));
    const rsi7 = rsi7FromCloses(d.k15.slice(0, sigIdx + 1).map((x) => x.close)) ?? d.rsi7[sigIdx] ?? null;
    const h4Block = h4GateBlocks({ h4, extAtr, rsi7, side: row.side, cfg: H4_CFG });
    // Advisor at the signal candle's open (4H layer → the closed 4H bar).
    const pairState = advPairs.get(row.pair)?.(b.openTime);
    const veto = advisorVetoForMode(
      pairState, btcLookup(b.openTime), row.side,
      row.side === "LONG" ? ADV_THR_LONG : ADV_THR_SHORT, "both",
    ).status === "veto";
    // 15m EMA5/EMA20 hard trend gate — ties block, same as the live gate.
    const e5 = d.ema5[sigIdx]!, e20 = d.ema20[sigIdx]!;
    const trendBlocked = e5 == null || e20 == null ? false : row.side === "LONG" ? e5 <= e20 : e5 >= e20;
    const stretchBlocked = e5 ? (Math.abs(close - e5) / e5) * 100 > MAX_STRETCH_PCT : false;
    const rsiWickBlocked = row.side === "LONG" && rsi7 != null && rsi7 > MAX_RSI_LONG;
    const gate: Record<string, { allow: boolean; distPct: number }> = {};
    const at = row.sigTime + BAR_MS;
    for (const p of GATE_PERIODS) {
      for (const arm of ARMS) {
        const read = ema200GateReadAt(d.k15, at, row.side, gateCfg(p, arm), d.gate[p]);
        gate[`${p}|${arm.key}`] = { allow: read ? read.allow : true, distPct: read ? read.distPct : NaN };
      }
    }
    feats.set(row, { h4: h4Block, advisor: veto, trend: trendBlocked, stretch: stretchBlocked, rsiWick: rsiWickBlocked, gate });
  }
  const fired = (id: LayerId) => candidates.filter((r) => { const f = feats.get(r)!; return id === "h4gates" ? !!f.h4 : id === "advisor" ? f.advisor : id === "trend" ? f.trend : id === "stretch" ? f.stretch : f.rsiWick; });
  console.log(`layer features computed for ${feats.size} candidates · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const cumulative = (n: number): Row[] => {
    const on = new Set(LAYERS.slice(0, n).map((l) => l.id));
    return candidates.filter((r) => blocks(feats.get(r)!, on) == null);
  };

  // ── The stack, layer by layer ─────────────────────────────────────────────
  console.log("── THE STACK · cumulative, identical entries (L1 is the gate3m ALL-ON anchor) ──");
  console.log("layer                      n     WR      net R   net/t     PF   maxDD(R)  removed   its net R   its R/t  flags");
  const stackOut: Record<string, unknown>[] = [];
  for (let n = 0; n <= LAYERS.length; n++) {
    const rows = cumulative(n);
    const s = stats(rows);
    const label = n === 0 ? "L0 spec" : LAYERS[n - 1]!.label;
    // REMOVED = what this layer takes out of the book the previous layers left.
    // (A layer's raw flag count is larger: it also flags rows earlier layers
    // had already removed, so the two numbers must never be mixed up.)
    const removed = n === 0 ? [] : cumulative(n - 1).filter((r) => !new Set(rows).has(r));
    const sR = stats(removed);
    const flags = n === 0 ? 0 : fired(LAYERS[n - 1]!.id).length;
    console.log(
      `${label.padEnd(26)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)} ${String(removed.length).padStart(8)} ${r3(sR.net).padStart(11)} ${r3(sR.netPerT).padStart(10)} ${String(flags).padStart(6)}`,
    );
    stackOut.push({ layer: label, id: n === 0 ? null : LAYERS[n - 1]!.id, stats: s, removed: removed.length, removedNet: sR.net, removedNetPerT: sR.netPerT, flags });
  }
  const full = cumulative(LAYERS.length);
  const sFull = stats(full);
  console.log(`\nANCHOR 2 · the H4-gate layer alone must reproduce gate3m "ALL ON": 1384t / +46.944R / +0.033919 / maxDD 79.106`);
  {
    const l1 = stats(cumulative(1));
    const ok = l1.n === 1384 && Math.abs(l1.net - 46.94419564847834) < 0.01;
    console.log(`ANCHOR 2 · L1 measured: ${l1.n}t / ${r3(l1.net)} / ${r3(l1.netPerT)} / maxDD ${num(l1.maxDDr, 3)}  → ${ok ? "PARITY OK" : "PARITY FAILED — the stack below is not the audited stack"}`);
    if (!ok) return;
  }
  const pdFull = pairedDayDiff(full, candidates);
  console.log(`FULL STACK vs spec: paired-day ${r3(pdFull.diff)} ± — t = ${num(pdFull.t, 2)} over ${pdFull.days} days · better on ${pdFull.better}/${pdFull.days}`);
  console.log(`  R/t ${r3(sSpec.netPerT)} → ${r3(sFull.netPerT)} · maxDD ${num(sSpec.maxDDr, 1)} → ${num(sFull.maxDDr, 1)} · keeps ${pct((full.length / candidates.length) * 100)} of the book\n`);

  // ── The gate on top of the FULL STACK ─────────────────────────────────────
  const gateBlocked = (period: number, arm: Arm): Row[] =>
    full.filter((r) => !feats.get(r)!.gate[`${period}|${arm.key}`]!.allow);
  console.log("── 15m EMA GATE ON TOP OF THE FULL STACK · static deletion ──");
  console.log("cell            nBlk  WR      net R    R/t   | kept R/t   kept DD │ blocked−kept R/t (paired-day t)");
  const gateOut: Record<string, unknown>[] = [];
  for (const p of GATE_PERIODS) {
    for (const arm of ARMS) {
      const blocked = gateBlocked(p, arm);
      const set = new Set(blocked);
      const kept = full.filter((r) => !set.has(r));
      const sB = stats(blocked), sK = stats(kept);
      const pd = pairedDayDiff(blocked, kept);
      const clears = Math.abs(pd.t) >= FDR_BAR;
      console.log(
        `EMA${String(p).padEnd(3)} ${arm.label.padEnd(3)} ${String(sB.n).padStart(6)} ${pct(sB.wr).padStart(6)} ${r3(sB.net).padStart(9)} ${r3(sB.netPerT).padStart(7)} │ ${r3(sK.netPerT).padStart(8)} ${num(sK.maxDDr, 1).padStart(7)} │ ${r3(pd.diff).padStart(8)} (t ${num(pd.t, 2)}, ${pd.days}d) ${clears ? "CLEARS" : ""}`,
      );
      gateOut.push({
        period: p, arm: arm.key, blocked: sB, kept: sK, blockedVsKept: pd, clearsFdrBar: clears,
        blockedLongs: blocked.filter((r) => r.side === "LONG").length,
        blockedShorts: blocked.filter((r) => r.side === "SHORT").length,
      });
    }
  }

  // ── Per-side, because the live book trades longs only ─────────────────────
  console.log("\n── PER-SIDE · blocked cohort R/t on each side ──");
  for (const p of GATE_PERIODS) {
    for (const arm of ARMS) {
      const blocked = gateBlocked(p, arm);
      const L = blocked.filter((r) => r.side === "LONG");
      const S = blocked.filter((r) => r.side === "SHORT");
      console.log(`EMA${String(p).padEnd(3)} ${arm.label.padEnd(3)} LONG ${String(L.length).padStart(4)} (${r3(stats(L).netPerT)})   SHORT ${String(S.length).padStart(4)} (${r3(stats(S).netPerT)})`);
    }
  }

  // ── Where do these EMAs sit? The distance gradient, per period ────────────
  // This is the question the period choice really asks: EMA75/100 are closer to
  // price than EMA200, and lab:ema200 found R/t rising with distance on longs.
  console.log("\n── DISTANCE FROM EACH EMA AT ENTRY · full-stack book ──");
  console.log("period   |close−EMA|/EMA   n     WR      net R     R/t   (longs / shorts R/t)");
  const BUCKETS = [0.5, 1, 2, 4] as const;
  const gradOut: Record<string, unknown>[] = [];
  for (const p of GATE_PERIODS) {
    for (const row of [
      { lo: 0, hi: BUCKETS[0]!, label: `<${BUCKETS[0]}%` },
      { lo: BUCKETS[0]!, hi: BUCKETS[1]!, label: `${BUCKETS[0]}–${BUCKETS[1]}%` },
      { lo: BUCKETS[1]!, hi: BUCKETS[2]!, label: `${BUCKETS[1]}–${BUCKETS[2]}%` },
      { lo: BUCKETS[2]!, hi: BUCKETS[3]!, label: `${BUCKETS[2]}–${BUCKETS[3]}%` },
      { lo: BUCKETS[3]!, hi: Infinity, label: `≥${BUCKETS[3]}%` },
    ]) {
      const inB = full.filter((r) => {
        const d = Math.abs(feats.get(r)!.gate[`${p}|P`]!.distPct);
        return d >= row.lo && d < row.hi;
      });
      const s = stats(inB);
      const L = inB.filter((r) => r.side === "LONG"), S = inB.filter((r) => r.side === "SHORT");
      console.log(`EMA${String(p).padEnd(4)} ${row.label.padEnd(9)} ${String(s.n).padStart(6)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)}   (${r3(stats(L).netPerT)} / ${r3(stats(S).netPerT)})`);
      gradOut.push({ period: p, bucket: row.label, stats: s, longs: L.length, shorts: S.length });
    }
  }

  // ── Honest book: re-simulate so blocked candidates free their slot ────────
  // Feature maps are keyed by (pair, side, sigTime); the unvetoed run produced
  // EVERY candidate the engine can offer, so a re-sim only needs lookups.
  const key = (pair: string, side: Side, t: number) => `${pair}|${side}|${t}`;
  const stackBlockedKeys = new Set<string>();
  const gateBlockedKeys = new Map<string, Set<string>>();
  for (const r of candidates) {
    const f = feats.get(r)!;
    const k = key(r.pair, r.side, r.sigTime);
    if (blocks(f, new Set(LAYERS.map((l) => l.id))) != null) stackBlockedKeys.add(k);
    for (const p of GATE_PERIODS) for (const arm of ARMS) {
      const gk = `${p}|${arm.key}`;
      if (!f.gate[gk]!.allow) {
        if (!gateBlockedKeys.has(gk)) gateBlockedKeys.set(gk, new Set());
        gateBlockedKeys.get(gk)!.add(k);
      }
    }
  }
  const runEngine = (veto: (pair: string, side: Side, sigTime: number) => boolean): Row[] => {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const res = runBacktest(d.k15, d.k4h, { ...BASE, entryVeto: (c) => veto(pair, c.side, c.signalTime) });
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        rows.push({
          pair, side: t.entrySignal.type as Side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
          reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
        });
      }
    }
    return rows;
  };
  console.log("\n── RE-SIMULATED · Δ net R split into the deletion and the freed-slot refill ──");
  console.log("arm                        n     WR      net R   net/t     PF   maxDD(R)   Δ net R  = deleted + refill   (vs FULL STACK)");
  const fullRe = runEngine((pair, side, t) => stackBlockedKeys.has(key(pair, side, t)));
  const sFullRe = stats(fullRe);
  console.log(`${line("FULL STACK (re-sim)", sFullRe)}   ${r3(sFullRe.net - sSpec.net).padStart(9)}  ${r3(sFullRe.net - sFull.net).padStart(9)}`);
  const reOut: Record<string, unknown>[] = [];
  for (const p of GATE_PERIODS) {
    for (const arm of ARMS) {
      const gk = `${p}|${arm.key}`;
      const vetoed = runEngine((pair, side, t) => {
        const k = key(pair, side, t);
        if (stackBlockedKeys.has(k)) return true;
        return gateBlockedKeys.get(gk)?.has(k) ?? false;
      });
      const s = stats(vetoed);
      // deleted = the cohort the gate removes from the full-stack book (static)
      const deletedNet = stats(gateBlocked(p, arm)).net;
      const total = s.net - sFullRe.net;
      console.log(`${line(`EMA${p} ${arm.label}`, s)}   ${r3(total).padStart(9)}  ${r3(deletedNet).padStart(9)} ${r3(total - deletedNet).padStart(9)}`);
      reOut.push({ period: p, arm: arm.key, stats: s, deltaNetR: total, deletedCohortNetR: deletedNet, refillNetR: total - deletedNet });
    }
  }

  // ── Matched-random-deletion control on the strongest cell ─────────────────
  const ranked = [...gateOut].sort((a, b) => Math.abs((b.blockedVsKept as { t: number }).t) - Math.abs((a.blockedVsKept as { t: number }).t));
  const best = ranked[0] as { period: number; arm: "P" | "P+T" };
  const bestArm = ARMS.find((a) => a.key === best.arm)!;
  const bestBlocked = gateBlocked(best.period, bestArm);
  const bestKept = full.filter((r) => !new Set(bestBlocked).has(r));
  const kNet = stats(bestKept).net, kRt = stats(bestKept).netPerT, kDd = stats(bestKept).maxDDr;
  const draws = 500;
  const rng = mulberry32(0x5eed21);
  let netBetter = 0, rtBetter = 0, ddBetter = 0;
  for (let d = 0; d < draws; d++) {
    const idx = new Set<number>();
    while (idx.size < bestBlocked.length) idx.add(Math.floor(rng() * full.length));
    const kept = full.filter((_, i) => !idx.has(i));
    const s = stats(kept);
    if (s.net >= kNet) netBetter++;
    if (s.netPerT >= kRt) rtBetter++;
    if (s.maxDDr <= kDd) ddBetter++;
  }
  console.log(`\nmatched-random-deletion control (delete ${bestBlocked.length} of ${full.length} at random, ${draws} draws) · strongest cell = EMA${best.period} ${best.arm}:`);
  console.log(`  kept netR ${num(kNet, 1)} → random beats it ${pct((netBetter / draws) * 100)} of the time · kept R/t ${r3(kRt)} → ${pct((rtBetter / draws) * 100)} · kept maxDD ${num(kDd, 1)}R → random lands ≤ it ${pct((ddBetter / draws) * 100)}`);

  const payload = {
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: 92 },
    pairs: data.size, skipped,
    layers: LAYERS.map((l) => ({ id: l.id, note: l.note })),
    fdrBar: FDR_BAR,
    spec: sSpec, fullStack: sFull, fullStackReSim: sFullRe,
    stack: stackOut, gate: gateOut, gradient: gradOut, reSimulated: reOut,
    randomControl: { period: best.period, arm: best.arm, nDeleted: bestBlocked.length, draws, netBeatPct: (netBetter / draws) * 100, rtBeatPct: (rtBetter / draws) * 100, ddMatchPct: (ddBetter / draws) * 100 },
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
