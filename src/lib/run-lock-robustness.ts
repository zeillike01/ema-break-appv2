/**
 * LOCK ROBUSTNESS — the frozen PURE LOCK config across the WHOLE cached era.
 * (2026-09-13, user: "Backtest it in the worst window in the era where there's
 * no volume or entering phase of a bear market. Then entering the bull market.
 * I wanna make sure it's robustness.")
 *
 * DISCIPLINE: windows are NOT hand-picked. The cache spans 2026-05-15 → now
 * (~120 days, CACHE_START_MS in kline-cache.ts). This lab walks EVERY rolling
 * 7-day window from 2026-06-01 (after the 4H EMA75 warm-up), labels each by
 * regime BEFORE showing results —
 *   · BTC vs its own 4H EMA75 (above = bull, below = bear — the era's own
 *     definition, and the same rule the strategy filters with), and
 *   · volume percentile within the era (a "no volume" window is measurable,
 *     not assumed) —
 * then reports the strategy's per-window result. The worst window and the
 * bull window fall out of the table instead of being chosen.
 *
 * THE FROZEN CONFIG under test (nothing tuned for this lab):
 *   trigger   proxy flip — 15m MACD(12,26,10) zero-cross + EMA7/30 agreement
 *   selection advisor gate (4H pair L2/S1, mode both) + 4H EMA75 price filter
 *   exit      PURE LOCK: after +1.0R touch move stop to entry+0.8R; TP 2R;
 *             150-bar cap; fees 0.08R; entry at next-bar open
 *   book      sequential: 1 position per pair, 1h cooldown from last exit
 * Baseline for comparison: the LIVE proxy book (same trigger + advisor gate,
 * NO EMA75, fixed 1.5%/3% bracket) — the book this would join.
 *
 * Usage:
 *   bun run src/lib/run-lock-robustness.ts
 *   ROB_DAYS=7 · ROB_START_MS · ROB_END_MS · ROB_GATES=4h,4h+1h
 */

import type { Kline } from "./types";
import { getCachedKlines, CACHE_START_MS } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { PROXY_WARMUP_BARS, emaSeeded, macdHistogram, proxySignalAt, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";

const END_MS = Number(process.env.ROB_END_MS) || Date.parse("2026-09-12T12:00:00.000Z");
const START_MS = Number(process.env.ROB_START_MS) || Date.parse("2026-06-01T00:00:00.000Z");
const WINDOW_DAYS = Number(process.env.ROB_DAYS ?? 7);
const GATES = (process.env.ROB_GATES ?? "4h").split(",").map((s) => s.trim());

const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 200;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

// Frozen PURE LOCK geometry.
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

function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

type Side = "LONG" | "SHORT";
interface Signal { barIdx: number; side: Side; signalTime: number }
interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number }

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

/** Fixed bracket (live proxy book). */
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

/** PURE LOCK (frozen): +TOUCH_R touch → stop to entry + LOCK_R·risk; TP 2R. */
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
    if (isLong ? b.low <= stop : b.high >= stop) {
      const r = locked ? LOCK_R - FEE_R : -1 - FEE_R;
      return { r, exitIdx: i };
    }
    if (!locked && (isLong ? b.high >= touch : b.low <= touch)) locked = true;
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - FEE_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - e : e - last) / e) / SL_PCT;
  return { r: locked ? Math.max(LOCK_R, runR) - FEE_R : runR - FEE_R, exitIdx: j };
}

function summarize(taken: Trade[]): { n: number; wr: number; sumR: number; maxDD: number } {
  const n = taken.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, maxDD: 0 };
  const wins = taken.filter((e) => e.r > 0).length;
  const sumR = taken.reduce((a, e) => a + e.r, 0);
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const e of chrono) { cum += e.r; if (cum > peak) peak = cum; if (peak - cum > maxDD) maxDD = peak - cum; }
  return { n, wr: (wins / n) * 100, sumR, maxDD };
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
  const pairs = SEP11_25_SNAPSHOT;

  console.log("════════ LOCK ROBUSTNESS — frozen config over the whole cached era ════════");
  console.log(`cache era starts ${new Date(CACHE_START_MS).toISOString().slice(0, 10)} · trading span ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 16)}Z · rolling ${WINDOW_DAYS}d windows · gate ${GATES.join("+")}`);
  console.log(`frozen config: PROXY flip + advisor + EMA75(4H) · PURE LOCK touch ${TOUCH_R}R → lock ${LOCK_R}R → TP 2R · fees ${FEE_R}R\n`);

  const k15raw = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = START_MS - (WARMUP + 50) * TF_MS["15m"];
  const sinceAdv = (tf: string) => START_MS - ADV_WINDOW * TF_MS[tf];
  // 4H WARM-UP (audit 2026-09-13): the array must be deep enough that the
  // advisor's own MIN_BARS=120 gate is satisfied BEFORE the first tested
  // window — otherwise the first ~4 days of the era run with the per-pair 4H
  // advisor failing open (BTC's branch still votes, so the gate is partial) —
  // and that the SMA-seeded 4H EMA75 (~200 bars to converge) is settled.
  // 260 bars ≈ 43 days of run-up, so the cache is head-fetched back past
  // CACHE_START_MS on the first run and every later window is evenly gated.
  const since4h = START_MS - 260 * TF_MS["4h"];
  for (const p of pairs) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: Math.max(since15, CACHE_START_MS), endMs: END_MS })); if (b.length >= WARMUP + 10) k15raw.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: END_MS })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ }
  }
  try { const b = toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: END_MS })); if (b.length >= 100) k4h.set("BTC", b); } catch { /* */ }
  try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set("BTC", b); } catch { /* */ }
  console.log(`loaded ${k15raw.size} 15m · ${k1h.size} 1h · ${k4h.size} 4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  if (GATES.includes("4h+1h")) for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states computed in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  // 4H EMA75 per pair (frozen selection filter).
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
  /** BTC regime at time t: +1 above its 4H EMA75, −1 below, 0 unknown. */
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

  // Rolling windows.
  const winMs = WINDOW_DAYS * 86_400_000;
  const windows: { start: number; end: number }[] = [];
  for (let s = START_MS; s + winMs <= END_MS + 1; s += winMs) windows.push({ start: s, end: Math.min(s + winMs, END_MS) });
  console.log(`${windows.length} rolling windows of ${WINDOW_DAYS}d\n`);

  function sliceWindow(kl: Kline[], w: { start: number; end: number }): Kline[] {
    const from = w.start - WARMUP * TF_MS["15m"];
    return kl.filter((b) => b.openTime >= from && b.closeTime <= w.end);
  }

  type Arm = "LOCK" | "PROXY";
  function runArm(arm: Arm, w: { start: number; end: number }, gate: string): Trade[] {
    const ok = makeAllowed(gate);
    const taken: Trade[] = [];
    for (const p of pairs) {
      const raw = k15raw.get(p);
      if (!raw) continue;
      const kl = sliceWindow(raw, w);
      if (kl.length < WARMUP + 10) continue;
      const ctx = buildCtx(kl);
      let flatFrom = -Infinity, busyUntilIdx = -1;
      for (const s of proxySignals(kl, ctx)) {
        if (s.signalTime < w.start) continue;
        if (s.barIdx <= busyUntilIdx) continue;
        if (s.signalTime < flatFrom) continue;
        if (!ok(p, s.side, s.signalTime)) continue;
        if (arm === "LOCK" && !allowed75(p, s.side, s.signalTime)) continue;
        const ex = arm === "LOCK" ? exitLock(kl, s.barIdx + 1, s.side) : exitFixed(kl, s.barIdx + 1, s.side);
        if (!ex) continue;
        taken.push({ pair: p, side: s.side, signalTime: s.signalTime, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busyUntilIdx = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return taken;
  }

  // Era volume profile per window — CROSS-PAIR COMPARABLE.
  //
  // MEXC's kline `vol` is denominated in CONTRACTS and contract size differs
  // per pair (BTC 0.0001, ETH 0.01, SOL 0.1, …), so raw `vol × close` is
  // proportional to quote turnover WITHIN a pair but not comparable ACROSS
  // pairs. Averaging the raw values made BTC 99.5% of the metric, turning the
  // "volume" terciles into a BTC-activity proxy (audit 2026-09-13).
  // Normalizing each pair by its own era median makes the metric unit-free and
  // gives every pair equal weight. Verified the cached `vol` really is the
  // contract count (not quote turnover) by diffing against MEXC's `amount`.
  const pairRef = new Map<string, number>();
  for (const [p, kl] of k15raw) {
    const vals: number[] = [];
    for (const b of kl) if (b.closeTime >= START_MS && b.closeTime <= END_MS) vals.push(b.volume * b.close);
    if (!vals.length) continue;
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    if (med > 0) pairRef.set(p, med);
  }
  function windowVolume(w: { start: number; end: number }): number {
    let tot = 0, n = 0;
    for (const [p, kl] of k15raw) {
      const ref = pairRef.get(p);
      if (!ref) continue;
      const from = kl.findIndex((b) => b.closeTime >= w.start);
      if (from < 0) continue;
      const to = kl.findIndex((b) => b.closeTime > w.end);
      const seg = kl.slice(from, to < 0 ? kl.length : to);
      if (!seg.length) continue;
      let v = 0;
      for (const b of seg) v += b.volume * b.close;
      tot += (v / seg.length) / ref; n++;
    }
    return n ? tot / n : 0;
  }

  const gate = GATES[0];
  const rows: { w: { start: number; end: number }; volPct: number; regime: number; lock: ReturnType<typeof summarize>; proxy: ReturnType<typeof summarize> }[] = [];
  const vols: number[] = [];
  for (const w of windows) vols.push(windowVolume(w));
  const sortedVols = [...vols].sort((a, b) => a - b);
  const volPctile = (v: number) => (sortedVols.length ? (sortedVols.findIndex((x) => x >= v) / Math.max(1, sortedVols.length - 1)) * 100 : 0);

  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const mid = (w.start + w.end) / 2;
    rows.push({
      w,
      volPct: volPctile(vols[i]),
      regime: btcRegimeAt(mid),
      lock: summarize(runArm("LOCK", w, gate)),
      proxy: summarize(runArm("PROXY", w, gate)),
    });
  }

  console.log(`════════ PER-WINDOW (gate ${gate}) — regimes labeled FIRST ════════`);
  console.log(`window            BTC4H   vol%    LOCK: n/WR/sumR/DD          PROXY: n/WR/sumR/DD`);
  for (const r of rows) {
    const d = new Date(r.w.start).toISOString().slice(5, 10);
    const e = new Date(r.w.end).toISOString().slice(5, 10);
    const reg = r.regime > 0 ? "above" : r.regime < 0 ? "BELOW" : "  ?  ";
    console.log(
      `${d}→${e}        ${reg}   ${String(r.volPct.toFixed(0)).padStart(3)}%    ${String(r.lock.n).padStart(4)}/${pct1(r.lock.wr)}/${r0(r.lock.sumR).padStart(7)}/${r.lock.maxDD.toFixed(0).padStart(3)}R     ${String(r.proxy.n).padStart(4)}/${pct1(r.proxy.wr)}/${r0(r.proxy.sumR).padStart(7)}/${r.proxy.maxDD.toFixed(0).padStart(3)}R`,
    );
  }

  // Regime aggregates.
  function agg(filter: (r: (typeof rows)[number]) => boolean): { label: string; lock: ReturnType<typeof summarize>; proxy: ReturnType<typeof summarize>; wins: number; n: number } {
    const sel = rows.filter(filter);
    let lockSum = 0, proxySum = 0, wins = 0, n = 0;
    const lockTrades: Trade[] = [], proxyTrades: Trade[] = [];
    for (const r of sel) { lockSum += r.lock.sumR; proxySum += r.proxy.sumR; n++; if (r.lock.sumR > r.proxy.sumR) wins++; }
    void lockTrades; void proxyTrades;
    return {
      label: "", lock: { n: 0, wr: NaN, sumR: lockSum, maxDD: 0 }, proxy: { n: 0, wr: NaN, sumR: proxySum, maxDD: 0 }, wins, n,
    };
  }

  console.log(`\n════════ REGIME AGGREGATES (window sumR added across windows) ════════`);
  const bear = rows.filter((r) => r.regime < 0);
  const bull = rows.filter((r) => r.regime > 0);
  const lowVol = rows.filter((r) => r.volPct <= 33);
  const highVol = rows.filter((r) => r.volPct >= 66);
  for (const [label, sel] of [
    ["BEAR (BTC below 4H EMA75)", bear],
    ["BULL (BTC above 4H EMA75)", bull],
    ["LOW-VOL tercile", lowVol],
    ["HIGH-VOL tercile", highVol],
    ["ALL windows", rows],
  ] as const) {
    const lockSum = sel.reduce((a, r) => a + r.lock.sumR, 0);
    const proxySum = sel.reduce((a, r) => a + r.proxy.sumR, 0);
    const wins = sel.filter((r) => r.lock.sumR > r.proxy.sumR).length;
    const lockPos = sel.filter((r) => r.lock.sumR > 0).length;
    console.log(`  ${label.padEnd(30)} windows ${String(sel.length).padStart(2)} · LOCK ${r0(lockSum).padStart(8)} (positive ${lockPos}/${sel.length}) · PROXY ${r0(proxySum).padStart(8)} · LOCK wins ${wins}/${sel.length}`);
  }

  // The extremes, named by the data.
  const worst = [...rows].sort((a, b) => a.lock.sumR - b.lock.sumR)[0];
  const best = [...rows].sort((a, b) => b.lock.sumR - a.lock.sumR)[0];
  const worstProxy = [...rows].sort((a, b) => a.proxy.sumR - b.proxy.sumR)[0];
  for (const [label, r] of [["WORST LOCK window", worst], ["BEST LOCK window", best], ["WORST PROXY window", worstProxy]] as const) {
    const d = new Date(r.w.start).toISOString().slice(5, 10);
    const e = new Date(r.w.end).toISOString().slice(5, 10);
    console.log(`\n  ${label}: ${d}→${e} · BTC ${r.regime > 0 ? "above" : "below"} 4H EMA75 · vol ${r.volPct.toFixed(0)}th pct`);
    console.log(`    LOCK  n ${r.lock.n} WR ${pct1(r.lock.wr)} ${r0(r.lock.sumR)} DD ${r.lock.maxDD.toFixed(1)}R`);
    console.log(`    PROXY n ${r.proxy.n} WR ${pct1(r.proxy.wr)} ${r0(r.proxy.sumR)} DD ${r.proxy.maxDD.toFixed(1)}R`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("robustness lab failed:", e); process.exit(1); });
