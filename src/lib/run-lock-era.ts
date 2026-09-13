/**
 * LOCK ERA — the continuous whole-era book, and the point-in-time universe.
 * (2026-09-13, user: "learn from this mistakes again, think outside box.
 * Tackle issues 1 by 1.")
 *
 * Built after the kline-cache purity audit (audit-kline-cache.ts) PASSED on
 * the raw data (52/52 live OHLCV parity, zero era gaps, no look-ahead) but
 * flagged two METHODOLOGY impurities in run-lock-robustness.ts. Each one is
 * measured here in isolation, so its size is visible instead of bundled:
 *
 * ── ISSUE 2 · FRAGMENTED 7-DAY REPLAYS ────────────────────────────────────
 * The robustness lab ran FOURTEEN independent 7-day books and summed their R.
 * Every window started flat and force-marked whatever was open at the
 * boundary, so (a) trades straddling a boundary were truncated at an
 * arbitrary mark and (b) the same signal could be re-taken in the next window,
 * and (c) no real drawdown was computable — the aggregate helper literally
 * reported maxDD 0. FIX: ONE sequential book per pair over the whole era,
 * trades concatenated into a single equity curve ordered by exit time. Same
 * runner, same exits, same gates — only the *segmentation* changed, so the
 * windowed number can be reproduced from this file as a parity anchor.
 *
 * ── ISSUE 1 · UNIVERSE HINDSIGHT ──────────────────────────────────────────
 * LAYER1_PAIRS is TODAY's 25-pair list applied retroactively, but the tracked
 * universe changed during the era (tracked-pairs.ts changelog):
 *     ≤ 2026-09-03   29 pairs = the 18 core + SUI, JTO + ARB, ENA, PEPE,
 *                    NEAR, FET, FLOKI, OP, GRASS, FARTCOIN
 *     2026-09-03     trimmed to 20 — those last 9 removed
 *     2026-09-07     JTO, SUI out · ONDO, ZEC in
 *     2026-09-11     ARB, TAO, SUI in · PONS, PUMP in (25 today)
 * So the era backtest (1) traded ONDO/ZEC — added on 09-07 from a 90-day
 * backtest check, i.e. selected using the very period being tested — before
 * they were ever tracked, and (2) silently OMITTED the 9 pairs that were
 * removed, nearly all of them removed FOR LOSING. Both flatter the result.
 * FIX: `universeAt(pair, t)` gates every entry on membership at the signal's
 * own timestamp, and the 9 removed pairs are fetched into the cache so they
 * can actually trade.
 *
 * ── ISSUE 3 · quoteVolume MISLABEL ────────────────────────────────────────
 * toK() below sets `quoteVolume` from the cache's `vol`, which the audit
 * proved is MEXC's CONTRACT count (BTC contract 0.0001, ETH 0.01, SOL 0.1 —
 * verified against the exchange's `amount` field), not quote turnover. No lab
 * reads the field; it is marked here and left as a carrier, not a metric,
 * because inventing a conversion would need per-pair contract sizes.
 *
 * Usage:
 *   bun run src/lib/run-lock-era.ts
 *   ERA_GATES=4h,4h+1h · ERA_START_MS · ERA_END_MS
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { PROXY_WARMUP_BARS, emaSeeded, macdHistogram, proxySignalAt, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";

const START_MS = Number(process.env.ERA_START_MS) || Date.parse("2026-06-01T00:00:00.000Z");
const END_MS = Number(process.env.ERA_END_MS) || Date.parse("2026-09-12T12:00:00.000Z");
const GATES = (process.env.ERA_GATES ?? "4h,4h+1h").split(",").map((s) => s.trim());
const WINDOW_DAYS = Number(process.env.ERA_WINDOW_DAYS ?? 7);

const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = PROXY_WARMUP_BARS; // 200 bars kept per segment as run-up
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

// Frozen PURE LOCK geometry (nothing tuned here).
const TOUCH_R = 1.0;
const LOCK_R = 0.8;

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
  advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const CFG_1H = {
  ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5,
  advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H",
};

// ── Universe timeline (tracked-pairs.ts changelog) ──────────────────────────
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
/** Pairs that were in the universe at the era's start and were later dropped —
 *  most of them dropped FOR LOSING. Deliberately fetched so they can trade. */
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903]; // 29
const SEP03_20 = [...CORE_18, "SUI", "JTO"];                  // 20
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];                 // 20
const SEP11_25 = LAYER1_PAIRS;                                // 25 today
const T_SEP03 = Date.parse("2026-09-03T00:00:00.000Z");
const T_SEP07 = Date.parse("2026-09-07T00:00:00.000Z");
const T_SEP11 = Date.parse("2026-09-11T00:00:00.000Z");

/** Every pair any run touches: the union of the timeline's lists (34). */
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP11_25, ...SEP03_20, ...SEP07_20])];

/** Membership at a moment in time. */
function universeAt(pair: string, t: number): boolean {
  if (t < T_SEP03) return PRE_0903.includes(pair);
  if (t < T_SEP07) return SEP03_20.includes(pair);
  if (t < T_SEP11) return SEP07_20.includes(pair);
  return SEP11_25.includes(pair);
}
/** Today's list applied to the whole era — the hindsight baseline. */
function todayAt(pair: string): boolean {
  return LAYER1_PAIRS.includes(pair);
}
type UniverseFn = (pair: string, t: number) => boolean;

function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  // `vol` is MEXC's CONTRACT count (see ISSUE 3 in the header). quoteVolume is
  // intentionally carried, not consumed — no lab reads it.
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

type Side = "LONG" | "SHORT";
interface Signal { barIdx: number; side: Side; signalTime: number }
interface Trade {
  pair: string; side: Side; signalTime: number; exitTime: number; r: number;
  regime: number;      // BTC vs its own 4H EMA75 at signal: +1 above, -1 below
  hindsight: boolean;  // pair was added to the universe AFTER 2026-09-07
}
interface Ctx { closes: number[]; hist: number[]; emaF: number[]; emaS: number[] }
function buildCtx(kl: Kline[]): Ctx {
  const closes = kl.map((k) => k.close);
  return { closes, hist: macdHistogram(closes), emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW) };
}
function proxySignals(kl: Kline[], ctx: Ctx): Signal[] {
  const out: Signal[] = [];
  for (let i = PROXY_WARMUP_BARS; i < kl.length - 1; i++) {
    const s = proxySignalAt(ctx.closes, i, { hist: ctx.hist, emaFastArr: ctx.emaF, emaSlowArr: ctx.emaS });
    if (!s) continue;
    out.push({ barIdx: i, side: s.side, signalTime: kl[i].closeTime });
  }
  return out;
}

/** Live proxy book exit: fixed 1.5%/3% bracket, SL first-touch, then TP. */
function exitFixed(kl: Kline[], start: number, side: Side): { r: number; exitIdx: number } | null {
  if (start >= kl.length) return null;
  const e = kl[start].open;
  const isLong = side === "LONG";
  const sl = isLong ? e * (1 - SL_PCT) : e * (1 + SL_PCT);
  const tp = isLong ? e * (1 + TP_PCT) : e * (1 - TP_PCT);
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= sl : b.high >= sl) return { r: -1 - FEE_R, exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  return { r: ((isLong ? last - e : e - last) / e) / SL_PCT - FEE_R, exitIdx: j };
}

/** PURE LOCK: +1R touch → stop to entry + 0.8R; TP 2R; 150-bar cap. */
function exitLock(kl: Kline[], start: number, side: Side): { r: number; exitIdx: number } | null {
  if (start >= kl.length) return null;
  const e = kl[start].open;
  const isLong = side === "LONG";
  const slDist = e * SL_PCT;
  const initStop = isLong ? e - slDist : e + slDist;
  const lockStop = isLong ? e + LOCK_R * slDist : e - LOCK_R * slDist;
  const touch = isLong ? e + TOUCH_R * slDist : e - TOUCH_R * slDist;
  const tp = isLong ? e + 2 * slDist : e - 2 * slDist;
  let locked = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const stop = locked ? lockStop : initStop;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: locked ? LOCK_R - FEE_R : -1 - FEE_R, exitIdx: i };
    if (!locked && (isLong ? b.high >= touch : b.low <= touch)) locked = true;
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - FEE_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - e : e - last) / e) / SL_PCT;
  return { r: (locked ? Math.max(LOCK_R, runR) : runR) - FEE_R, exitIdx: j };
}

interface Stats { n: number; wr: number; sumR: number; maxDD: number }
/** Real equity curve over trades ordered by EXIT time. */
function curve(taken: Trade[]): Stats {
  const n = taken.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, maxDD: 0 };
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return { n, wr: (taken.filter((t) => t.r > 0).length / n) * 100, sumR: cum, maxDD };
}

function advisorStates(kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kl.slice(lo, i + 1), cfg);
    if (st) m.set(st.barTime, {
      longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons,
      shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons,
    });
  }
  return m;
}
function mkLookup(m: Map<number, StoredAdvisorMetrics>) {
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number) => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]) : undefined;
  };
}

const r0 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}R`;
const pct1 = (v: number) => (Number.isNaN(v) ? " — " : `${v.toFixed(0)}%`);

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ LOCK ERA — continuous book + point-in-time universe ════════");
  console.log(`era ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 10)} · gates ${GATES.join("+")}`);
  console.log(`data pairs ${DATA_PAIRS.length} (25 today + ${REMOVED_0903.length} removed: ${REMOVED_0903.join(" ")})`);
  console.log(`frozen config: PROXY flip + advisor + EMA75(4H) · PURE LOCK touch ${TOUCH_R}R → lock ${LOCK_R}R → TP 2R\n`);

  // ── load ────────────────────────────────────────────────────────────────
  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = START_MS - (WARMUP + 50) * TF_MS["15m"];
  const since4h = START_MS - 260 * TF_MS["4h"];
  const sinceAdv = (tf: string) => START_MS - ADV_WINDOW * TF_MS[tf];
  const failed: string[] = [];
  for (const p of DATA_PAIRS) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: END_MS })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: END_MS })); if (b.length >= 100) k4h.set(p, b); else failed.push(p + ":4h"); } catch { failed.push(p + ":4h"); }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ }
  }
  try { const b = toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: END_MS })); if (b.length >= 100) k4h.set("BTC", b); } catch { /* */ }
  try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set("BTC", b); } catch { /* */ }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const missing = DATA_PAIRS.filter((p) => !k15.has(p));
  if (missing.length) console.log(`  ⚠ no 15m data (not listed in the era): ${missing.join(" ")}`);
  if (failed.length) console.log(`  ⚠ thin 4h data: ${failed.join(" ")}`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  // 4H EMA75 per pair + BTC regime.
  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const asOf4h = (pair: string, t: number): number => {
    const e = ema75.get(pair);
    if (!e) return -1;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best;
  };
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    const i = asOf4h(pair, t);
    if (!e || i < 0 || !Number.isFinite(e.ema[i])) return true; // fail-open
    return side === "LONG" ? e.close[i] > e.ema[i] : e.close[i] < e.ema[i];
  };
  const btcRegimeAt = (t: number): number => {
    const e = ema75.get("BTC");
    const i = asOf4h("BTC", t);
    if (!e || i < 0 || !Number.isFinite(e.ema[i])) return 0;
    return e.close[i] > e.ema[i] ? 1 : e.close[i] < e.ema[i] ? -1 : 0;
  };

  function makeAllowed(gate: string) {
    return (pair: string, side: Side, signalTime: number) => {
      const th4 = side === "LONG" ? 2 : 1;
      const v4 = advisorVetoForMode(lookups.get(`4h:${pair}`)?.(signalTime), lookups.get("4h:BTC")?.(signalTime), side, th4, "both");
      if (v4.status === "veto") return false;
      if (gate === "4h+1h") {
        const th1 = side === "LONG" ? 3.5 : 2.5;
        const v1 = advisorVetoForMode(lookups.get(`1h:${pair}`)?.(signalTime), lookups.get("1h:BTC")?.(signalTime), side, th1, "btc");
        if (v1.status === "veto") return false;
      }
      return true;
    };
  }

  type Arm = "LOCK" | "PROXY";
  type Segment = { start: number; end: number };

  /** ONE runner. `segments` + `universeFn` are the only things that vary:
   *  windowed vs continuous, hindsight vs point-in-time. */
  function runBook(arm: Arm, gate: string, segments: Segment[], universeFn: UniverseFn): Trade[] {
    const ok = makeAllowed(gate);
    const taken: Trade[] = [];
    for (const p of DATA_PAIRS) {
      const raw = k15.get(p);
      if (!raw) continue;
      for (const seg of segments) {
        const from = seg.start - WARMUP * TF_MS["15m"];
        const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= seg.end);
        if (kl.length < WARMUP + 10) continue;
        const ctx = buildCtx(kl);
        let flatFrom = -Infinity, busyUntilIdx = -1;
        for (const s of proxySignals(kl, ctx)) {
          if (s.signalTime < seg.start || s.signalTime > seg.end) continue;
          if (!universeFn(p, s.signalTime)) continue;
          if (s.barIdx <= busyUntilIdx) continue;
          if (s.signalTime < flatFrom) continue;
          if (!ok(p, s.side, s.signalTime)) continue;
          if (arm === "LOCK" && !allowed75(p, s.side, s.signalTime)) continue;
          const ex = arm === "LOCK" ? exitLock(kl, s.barIdx + 1, s.side) : exitFixed(kl, s.barIdx + 1, s.side);
          if (!ex) continue;
          taken.push({
            pair: p, side: s.side, signalTime: s.signalTime,
            exitTime: kl[ex.exitIdx].closeTime, r: ex.r,
            regime: btcRegimeAt(s.signalTime),
            hindsight: !PRE_0903.includes(p),
          });
          busyUntilIdx = ex.exitIdx;
          flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
        }
      }
    }
    return taken;
  }

  // Segment sets: the old fragmentation vs one continuous book.
  const winMs = WINDOW_DAYS * 86_400_000;
  const windows: Segment[] = [];
  for (let s = START_MS; s + winMs <= END_MS + 1; s += winMs) windows.push({ start: s, end: Math.min(s + winMs, END_MS) });
  const continuous: Segment[] = [{ start: START_MS, end: END_MS }];

  const todayUni: UniverseFn = (p) => todayAt(p);
  const pitUni: UniverseFn = (p, t) => universeAt(p, t);

  const runs: { label: string; segs: Segment[]; uni: UniverseFn; note: string }[] = [
    { label: "A · windowed + today's 25", segs: windows, uni: todayUni, note: "parity anchor for run-lock-robustness.ts" },
    { label: "B · continuous + today's 25", segs: continuous, uni: todayUni, note: "ISSUE 2 fixed (fragmentation only)" },
    { label: "C · continuous + point-in-time", segs: continuous, uni: pitUni, note: "ISSUES 1+2 fixed" },
    { label: "D · windowed + point-in-time", segs: windows, uni: pitUni, note: "ISSUE 1 fixed (fragmentation only, for isolation)" },
  ];

  const results = new Map<string, Map<string, Trade[]>>();
  for (const r of runs) {
    const perGate = new Map<string, Trade[]>();
    for (const g of GATES) {
      const lock = runBook("LOCK", g, r.segs, r.uni);
      const proxy = runBook("PROXY", g, r.segs, r.uni);
      perGate.set(`LOCK|${g}`, lock);
      perGate.set(`PROXY|${g}`, proxy);
    }
    results.set(r.label, perGate);
  }

  console.log("════════════════════ CONTINUOUS EQUITY CURVES ════════════════════");
  console.log("run                            gate    arm      n     WR      sumR      maxDD");
  for (const r of runs) {
    for (const g of GATES) {
      for (const arm of ["PROXY", "LOCK"] as const) {
        const s = curve(results.get(r.label)!.get(`${arm}|${g}`)!);
        console.log(
          `${r.label.padEnd(30)} ${g.padEnd(7)} ${arm.padEnd(6)} ${String(s.n).padStart(4)}  ${pct1(s.wr).padStart(4)}  ${r0(s.sumR).padStart(8)}  ${s.maxDD.toFixed(1).padStart(6)}R`,
        );
      }
    }
    console.log(`  ↳ ${r.note}`);
  }

  // ── Regime split by TRADE (not by window) for the fully-fixed run ───────
  console.log("\n════════ TRADE-LEVEL REGIME SPLIT (run C · continuous + point-in-time) ════════");
  for (const g of GATES) {
    for (const arm of ["PROXY", "LOCK"] as const) {
      const tr = results.get(runs[2].label)!.get(`${arm}|${g}`)!;
      const bear = tr.filter((t) => t.regime < 0);
      const bull = tr.filter((t) => t.regime > 0);
      const bh = curve(bear), bu = curve(bull);
      console.log(
        `  ${g.padEnd(7)} ${arm.padEnd(6)} BEAR(below) n${String(bh.n).padStart(4)} ${pct1(bh.wr).padStart(4)} ${r0(bh.sumR).padStart(8)}  ·  BULL(above) n${String(bu.n).padStart(4)} ${pct1(bu.wr).padStart(4)} ${r0(bu.sumR).padStart(8)}`,
      );
    }
  }

  // ── Side × regime: which half of the book is leaking ───────────────────
  console.log("\n════════ SIDE × REGIME, run C (continuous + point-in-time) ════════");
  for (const g of GATES) {
    for (const arm of ["PROXY", "LOCK"] as const) {
      const tr = results.get(runs[2].label)!.get(`${arm}|${g}`)!;
      for (const side of ["LONG", "SHORT"] as const) {
        const s = tr.filter((t) => t.side === side);
        const a = curve(s), b = curve(s.filter((t) => t.regime < 0)), c = curve(s.filter((t) => t.regime > 0));
        console.log(
          `  ${g.padEnd(7)} ${arm.padEnd(6)} ${side.padEnd(6)} ALL n${String(a.n).padStart(4)} ${pct1(a.wr).padStart(4)} ${r0(a.sumR).padStart(8)}  ·  BEAR n${String(b.n).padStart(4)} ${pct1(b.wr).padStart(4)} ${r0(b.sumR).padStart(8)}  ·  BULL n${String(c.n).padStart(4)} ${pct1(c.wr).padStart(4)} ${r0(c.sumR).padStart(8)}`,
        );
      }
    }
  }

  // ── Which pairs actually carried the era (run C) ────────────────────────
  for (const g of GATES) {
    const tr = results.get(runs[2].label)!.get(`LOCK|${g}`)!;
    const byPair = new Map<string, Trade[]>();
    for (const t of tr) {
      const arr = byPair.get(t.pair);
      if (arr) arr.push(t);
      else byPair.set(t.pair, [t]);
    }
    const rows = [...byPair.entries()].map(([p, ts]) => ({ p, ...curve(ts) })).sort((a, b) => a.sumR - b.sumR);
    console.log(`\n════════ PER-PAIR, run C · LOCK · gate ${g} (worst → best) ════════`);
    for (const r of rows) {
      const tag = PRE_0903.includes(r.p) ? "     " : "(late add)";
      console.log(`  ${r.p.padEnd(8)}${tag} n${String(r.n).padStart(4)}  ${pct1(r.wr).padStart(4)}  ${r0(r.sumR).padStart(8)}`);
    }
    const removed = rows.filter((r) => REMOVED_0903.includes(r.p));
    const lateAdd = rows.filter((r) => !PRE_0903.includes(r.p));
    const remSum = removed.reduce((a, r) => a + r.sumR, 0);
    const lateSum = lateAdd.reduce((a, r) => a + r.sumR, 0);
    console.log(`  → the 9 removed pairs contribute ${r0(remSum)} over ${removed.reduce((a, r) => a + r.n, 0)}t`);
    console.log(`  → the late-added pairs (ONDO ZEC TAO PONS PUMP) contribute ${r0(lateSum)} over ${lateAdd.reduce((a, r) => a + r.n, 0)}t`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("lock era lab failed:", e); process.exit(1); });
