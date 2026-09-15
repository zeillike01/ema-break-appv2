/**
 * TRIGGER LAB — the original spec's trigger vs the proxy flip, same everything else.
 * (2026-09-13, user: "Think other solutions to address the issues don't stop
 * until we see good book.")
 *
 * WHY THIS LAB. The era book's gross edge is +0.02–0.11R/trade against a 0.08R
 * round-trip fee, so it hovers on the break-even line and its sign is decided
 * by the regime. Every *selection* idea tried so far (ER, slope alignment,
 * counter-slope) sign-flipped out of sample. The untouched axis is the TRIGGER
 * itself: the proxy is a 15m MACD zero-cross, which fires ~1,900 times per 3
 * months across 34 pairs — far too often for its per-event edge to clear the
 * fee. The original strategy spec (prompt v1) specified a much rarer, STRUCTURE
 * event instead:
 *
 *     "price must break and close above the 15m EMA 50 … then wait for the
 *      market structure to form a Higher Low (a swing low higher than the
 *      previous swing low) … enter long when the Higher Low is confirmed.
 *      Price does not need to retest the EMA 50. 4H filter: only long above
 *      the 4H EMA 75, only short below it."
 *
 * That is `scanForSignals` in strategy.ts — implemented on 2026-09-10, audited
 * for causality on 2026-09-11 (pivot confirmation lag), and never measured
 * against the proxy book on this harness. It fires far less often, and every
 * rule in it is the user's own spec rather than a fitted filter.
 *
 * HARNESS (identical for both triggers, so the ONLY variable is the trigger):
 *   · continuous sequential book per pair, 1 position, 1h cooldown
 *   · PURE LOCK exit (touch +1R → stop to entry+0.8R → TP 2R → 150-bar cap), fee 0.08R
 *   · point-in-time universe (29 pairs through 09-03, then 20, then 25)
 *   · both periods: OOS 2026-03-01→06-01 and IS 2026-06-01→09-12
 *   · causality: STRUCTURE entries are `signal.index + 1 + pivotLookback` =
 *     +5 bars, entered at that bar's OPEN (backtest.ts convention)
 *
 * OUTCOME (2026-09-13, all five axes closed):
 *   · TRIGGER — STRUCTURE is strictly WORSE than the proxy in both halves
 *     (OOS +16.4R vs +41.7R; IS −95.4R vs −68.8R, gross/t −0.007).
 *   · TIMEFRAME — the same trigger on 1h bars is worse (gross/t 0.02–0.03 vs
 *     0.07, WR 48%): a coarser bar loses the move, not the cost.
 *   · GEOMETRY — decoupled stop×target grid: NO cell positive in both halves,
 *     and the gross edge collapses once the stop exceeds 1.5× (0.069→0.016→neg),
 *     so a wider stop cannot buy cost efficiency on this signal.
 *   · CONFLUENCE — requiring the structure event to agree *looked* like the
 *     breakthrough (+126.4R OOS / +49.0R IS, gross/t 0.134) until the filter was
 *     made causal. `|Δbrk| ≤ W` admits events that occur AFTER the entry — pure
 *     look-ahead. Requiring the event to be pivot-confirmed BEFORE the flip
 *     (se.brk + PIVOT_LB ≤ pe.brk) collapses the same cell to +16.5R/−18.5R and
 *     removes the sweep's monotone rise. The project's third causality catch and
 *     by far its largest false positive.
 *   · EXECUTION COST — the only lever that is neither regime-dependent nor
 *     fitted. Measured exit mix × real fee tiers: identical trades, only the
 *     entry order type changes → net swings from −26.3R to +87.0R (1.5% stop) and
 *     +40.8R to +104.3R (2.25% stop) over the 6 months. Maker fills carry adverse
 *     selection the harness cannot model, so these are bounds, not measurements.
 *
 * The one cell positive in both halves after the fix: CONFLUENCE W=20 bars back
 * at the 2.25% stop (OOS +15.5R / IS +3.6R, n 937, WR 53%, net +0.020R/trade,
 * maxDD 52R vs the incumbent's 155R) — 4/8 buckets vs the incumbent, 6/8 positive.
 * Better on aggregate and on risk, not statistically established.
 *
 * Usage: bun run src/lib/run-trigger-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, proxySignalAt, macdHistogram, PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS } from "./proxy-signal";
import { scanForSignals } from "./strategy";

const SL_PCT = 0.015;
const TP_PCT = 0.03;
/** FEE_R = round-trip cost % ÷ stop %. 0.08 = 0.12% ÷ 1.5% — i.e. taker both sides. */
const FEE_R = 0.08;
/** MEXC USDT-perp fee tiers (regular tier). Maker post-only entry is the lever. */
const FEE_TAKER_PCT = 0.06;
const FEE_MAKER_PCT = 0.01;
const MAX_HOLD = 150;
const WARMUP = PROXY_WARMUP_BARS;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const WARMUP_1H = 200;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
const TOUCH_R = 1.0;
const LOCK_R = 0.8;

/**
 * Bracket geometry. `scale` stretches the stop/target in PRICE terms while the
 * R-multiples stay fixed — which changes exactly one thing that matters:
 * fee_R = roundTripCost% ÷ stopPct. At 1.5% and ~0.12% round trip, fee_R = 0.08;
 * at 3% it is 0.04. This is the one lever whose mechanism is pure cost rather
 * than a chart pattern, and it is not fitted to anything.
 */
type Geo = { sl: number; fee: number; hold: number; tpR: number; touchR: number; lockR: number };
function mkGeo(scale: number, holdScale = true, tpR = 2, touchR = TOUCH_R, lockR = LOCK_R): Geo {
  return {
    sl: SL_PCT * scale,
    fee: FEE_R / scale,
    hold: holdScale ? Math.round(MAX_HOLD * scale) : MAX_HOLD,
    tpR,
    touchR,
    lockR,
  };
}
let GEO: Geo = mkGeo(1);

const PERIODS = [
  { label: "OOS  Mar01→Jun01", start: Date.parse("2026-03-01T00:00:00Z"), end: Date.parse("2026-06-01T00:00:00Z") },
  { label: "IS   Jun01→Sep12", start: Date.parse("2026-06-01T00:00:00Z"), end: Date.parse("2026-09-12T12:00:00Z") },
];

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
  advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };

// ── Universe timeline (tracked-pairs.ts changelog) ─────────────────────────
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z");
const T_SEP07 = Date.parse("2026-09-07T00:00:00Z");
const T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
function universeAt(pair: string, t: number): boolean {
  if (t < T_SEP03) return PRE_0903.includes(pair);
  if (t < T_SEP07) return SEP03_20.includes(pair);
  if (t < T_SEP11) return SEP07_20.includes(pair);
  return SEP11_25.includes(pair);
}

function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

type Side = "LONG" | "SHORT";
interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number; why: string }
interface Stats { n: number; wr: number; sumR: number; maxDD: number; grossR: number }

/** PURE LOCK — the frozen exit (identical for both triggers). */
function exitLock(kl: Kline[], start: number, side: Side): { r: number; exitIdx: number; why: string } | null {
  if (start >= kl.length) return null;
  const e = kl[start].open;
  const isLong = side === "LONG";
  const slDist = e * GEO.sl;
  const initStop = isLong ? e - slDist : e + slDist;
  const lockStop = isLong ? e + GEO.lockR * slDist : e - GEO.lockR * slDist;
  const touch = isLong ? e + GEO.touchR * slDist : e - GEO.touchR * slDist;
  const tp = isLong ? e + GEO.tpR * slDist : e - GEO.tpR * slDist;
  let locked = false;
  for (let i = start; i < Math.min(kl.length, start + GEO.hold); i++) {
    const b = kl[i];
    const stop = locked ? lockStop : initStop;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: locked ? GEO.lockR - GEO.fee : -1 - GEO.fee, exitIdx: i, why: locked ? "LOCK" : "SL" };
    if (!locked && (isLong ? b.high >= touch : b.low <= touch)) locked = true;
    if (isLong ? b.high >= tp : b.low <= tp) return { r: GEO.tpR - GEO.fee, exitIdx: i, why: "TP" };
  }
  const j = Math.min(kl.length, start + GEO.hold) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - e : e - last) / e) / GEO.sl;
  return { r: (locked ? Math.max(GEO.lockR, runR) : runR) - GEO.fee, exitIdx: j, why: "TIME" };
}

function curve(taken: Trade[]): Stats {
  const n = taken.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, maxDD: 0, grossR: 0 };
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const t of chrono) { cum += t.r; if (cum > peak) peak = cum; if (peak - cum > maxDD) maxDD = peak - cum; }
  return { n, wr: (taken.filter((t) => t.r > 0).length / n) * 100, sumR: cum, maxDD, grossR: cum + n * GEO.fee };
}

function advisorStates(kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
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
  console.log("════════ TRIGGER LAB — structure event vs proxy flip, all else equal ════════");
  console.log("STRUCTURE = original spec: 15m EMA50 break → pivot-confirmed HL/LH → 4H EMA75 filter");
  console.log("PROXY     = 15m EMA7/30 + MACD(12,26,10) zero-cross (event)");
  console.log("identical: PURE LOCK exit, fee 0.08R, point-in-time universe, continuous book\n");

  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = PERIODS[0].start - (WARMUP + 60) * TF_MS["15m"];
  const since1h = PERIODS[0].start - ADV_WINDOW * TF_MS["1h"];
  const since4h = PERIODS[0].start - 300 * TF_MS["4h"];
  const end = PERIODS[1].end;
  /** The full span, both halves concatenated. */
  const ALL = { start: PERIODS[0].start, end: PERIODS[1].end };
  for (const p of DATA_PAIRS) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: end })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: end })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: end })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ }
  }
  try { k4h.set("BTC", toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: end }))); } catch { /* */ }
  try { k1h.set("BTC", toK(await getCachedKlines("BTC", "1h", { startMs: since1h, endMs: end }))); } catch { /* */ }
  console.log(`loaded 15m ${k15.size} · 4h ${k4h.size} · 1h ${k1h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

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
    if (!e || i < 0 || !Number.isFinite(e.ema[i])) return true;
    return side === "LONG" ? e.close[i] > e.ema[i] : e.close[i] < e.ema[i];
  };
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get("4h:BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get("1h:BTC")?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  type Trigger = "STRUCTURE" | "PROXY" | "CONFLUENCE";
  const PIVOT_LB = 4;
  /** Bars BACK that a confirmed structure event may sit before a proxy flip. */
  let CONFLUENCE_W = 12;

  function run(trigger: Trigger, period: { start: number; end: number }, withAdvisor: boolean, tf: "15m" | "1h" = "15m"): Trade[] {
    const taken: Trade[] = [];
    const bars = tf === "15m" ? k15 : k1h;
    const warm = tf === "15m" ? WARMUP : WARMUP_1H;
    for (const p of DATA_PAIRS) {
      const raw = bars.get(p);
      if (!raw) continue;
      const from = period.start - warm * TF_MS[tf];
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= period.end);
      if (kl.length < warm + 10) continue;
      const k4 = k4h.get(p);
      const wantProxy = trigger === "PROXY" || trigger === "CONFLUENCE";
      const wantStruct = trigger === "STRUCTURE" || trigger === "CONFLUENCE";
      const proxyEntries: { idx: number; side: Side; t: number; brk: number }[] = [];
      if (wantProxy) {
        const closes = kl.map((k) => k.close);
        const hist = macdHistogram(closes);
        const emaF = emaSeeded(closes, PROXY_EMA_FAST);
        const emaS = emaSeeded(closes, PROXY_EMA_SLOW);
        for (let i = warm; i < kl.length - 1; i++) {
          const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
          if (s) proxyEntries.push({ idx: i + 1, side: s.side, t: kl[i].closeTime, brk: i });
        }
      }
      const structEntries: { idx: number; side: Side; t: number; brk: number }[] = [];
      if (wantStruct) {
        if (!k4) continue;
        const k4s = k4.filter((b) => b.openTime >= period.start - 300 * TF_MS["4h"] && b.closeTime <= period.end);
        if (k4s.length < 100) continue;
        for (const s of scanForSignals(kl, k4s, PIVOT_LB, "ema", 50)) {
          // CAUSALITY: the pivot is only knowable pivotLookback bars later, so
          // the entry bar is signal.index + 1 + lag (backtest.ts convention).
          structEntries.push({ idx: s.index + 1 + PIVOT_LB, side: s.type, t: kl[s.index].closeTime, brk: s.index });
        }
      }
      // CONFLUENCE — a structure event sets the direction, the proxy flip times
      // the entry. Two independent descriptions of the same turn: the proxy is a
      // momentum flip, the structure signal is an EMA50 break + confirmed pivot.
      // Kept trades are the PROXY ones (same entry timing as the incumbent
      // book) — only the SET is narrowed, so any difference is attributable to
      // the extra requirement, not to a re-timed entry.
      //
      // ⚠ CAUSALITY. The structure event at bar `se.brk` is only KNOWABLE at
      // `se.brk + PIVOT_LB` (the pivot needs `PIVOT_LB` right-side bars to
      // confirm), and the proxy entry bar is `pe.brk + 1`. So the event must be
      // both CONFIRMED BEFORE the entry (`se.brk + PIVOT_LB <= pe.brk`) and
      // within the recency window (`pe.brk - se.brk <= CONFLUENCE_W`). A
      // symmetric |Δbrk| test would admit events that happen AFTER the flip,
      // which is look-ahead — the exact bug class this project audits for.
      let entries: { idx: number; side: Side; t: number }[] = [];
      if (trigger === "CONFLUENCE") {
        entries = proxyEntries
          .filter((pe) => structEntries.some((se) => se.side === pe.side && se.brk + PIVOT_LB <= pe.brk && pe.brk - se.brk <= CONFLUENCE_W))
          .map(({ idx, side, t }) => ({ idx, side, t }));
      } else {
        entries = (trigger === "PROXY" ? proxyEntries : structEntries).map(({ idx, side, t }) => ({ idx, side, t }));
      }
      let flatFrom = -Infinity, busyUntilIdx = -1;
      for (const s of entries) {
        if (s.t < period.start || s.t > period.end) continue;
        if (s.idx >= kl.length - 1) continue;
        if (!universeAt(p, s.t)) continue;
        if (s.idx <= busyUntilIdx) continue;
        if (s.t < flatFrom) continue;
        if (trigger !== "STRUCTURE" && !allowed75(p, s.side, s.t)) continue;
        if (withAdvisor && !advisorOk(p, s.side, s.t)) continue;
        const ex = exitLock(kl, s.idx, s.side);
        if (!ex) continue;
        taken.push({ pair: p, side: s.side, signalTime: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why });
        busyUntilIdx = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return taken;
  }

  console.log("period          trigger     selection        n     WR      net      gross   gross/t   maxDD");
  for (const per of PERIODS) {
    for (const trig of ["STRUCTURE", "PROXY", "CONFLUENCE"] as const) {
      for (const adv of [false, true]) {
        const s = curve(run(trig, per, adv));
        console.log(
          `${per.label.padEnd(15)} ${trig.padEnd(11)} ${(adv ? "+ advisor(4h+1h)" : "spec (EMA75 only)").padEnd(16)} ${String(s.n).padStart(4)}  ${pct1(s.wr).padStart(4)}  ${r0(s.sumR).padStart(8)}  ${r0(s.grossR).padStart(8)}  ${(s.grossR / (s.n || 1)).toFixed(3).padStart(7)}  ${s.maxDD.toFixed(1).padStart(6)}R`,
        );
      }
    }
    console.log("");
  }

  // ── CONFLUENCE WINDOW SWEEP ─────────────────────────────────────────────
  // The table above uses ±3 bars. A real event should not depend on that exact
  // number: sweeping it shows whether agreement is a mechanism or a coincidence.
  console.log("════════ CONFLUENCE ±W sweep · PROXY flip + structure event must agree ════════");
  console.log("W   selection          OOS net/DD        IS net/DD        positive both?   n     WR    gross/t");
  for (const w of [4, 6, 8, 10, 12, 16, 20, 24, 32, 48, 96]) {
    for (const adv of [false, true]) {
      CONFLUENCE_W = w;
      const oos = curve(run("CONFLUENCE", PERIODS[0], adv));
      const is = curve(run("CONFLUENCE", PERIODS[1], adv));
      console.log(
        `${String(w).padEnd(3)} ${(adv ? "+ advisor(4h+1h)" : "spec (EMA75 only)").padEnd(19)}` +
        `  ${r0(oos.sumR).padStart(7)}/${oos.maxDD.toFixed(0).padStart(4)}R` +
        `  ${r0(is.sumR).padStart(7)}/${is.maxDD.toFixed(0).padStart(4)}R` +
        `  ${(oos.sumR > 0 && is.sumR > 0 ? "      YES     " : "       —      ")}` +
        `  ${String(is.n + oos.n).padStart(4)}  ${pct1((is.n + oos.n) ? (oos.n * oos.wr + is.n * is.wr) / (is.n + oos.n) : NaN).padStart(4)}  ${((oos.grossR + is.grossR) / (is.n + oos.n || 1)).toFixed(3)}`,
      );
    }
  }
  CONFLUENCE_W = 12;

  // ── CONFLUENCE × COST ───────────────────────────────────────────────────
  // Two levers that are independent by construction: confluence RAISES the gross
  // edge per trade (two independent descriptions of the same turn must agree),
  // and a wider stop LOWERS fee_R = cost% ÷ stop% without touching the signal.
  // Neither alone made the book positive in both halves; whether their product
  // does is a real question, and this grid answers it without new assumptions.
  console.log("\n════════ CONFLUENCE × COST · both halves, PROXY flip + structure agree + advisor ════════");
  console.log("W    stop%   OOS net/DD        IS net/DD       BOTH?   n     WR    gross/t   net/t   maxDD(both)");
  const ccSurvivors: string[] = [];
  for (const w of [8, 12, 16, 20, 24, 32]) {
    for (const stopScale of [1, 1.5, 2]) {
      CONFLUENCE_W = w;
      const geo = mkGeo(stopScale, true, 2);
      GEO = geo;
      const oos = curve(run("CONFLUENCE", PERIODS[0], true));
      const is = curve(run("CONFLUENCE", PERIODS[1], true));
      const all = curve(run("CONFLUENCE", ALL, true));
      const both = oos.sumR > 0 && is.sumR > 0;
      if (both) ccSurvivors.push(`W${w}·${(1.5 * stopScale).toFixed(2)}%`);
      console.log(
        `${String(w).padEnd(4)} ${(1.5 * stopScale).toFixed(2) + "%"}`.padEnd(11) +
        `  ${r0(oos.sumR).padStart(7)}/${oos.maxDD.toFixed(0).padStart(4)}R` +
        `  ${r0(is.sumR).padStart(7)}/${is.maxDD.toFixed(0).padStart(4)}R` +
        `  ${(both ? " YES  " : "  —   ")}` +
        `  ${String(all.n).padStart(4)}  ${pct1(all.wr).padStart(4)}  ${(all.grossR / (all.n || 1)).toFixed(3).padStart(7)}  ${(all.sumR / (all.n || 1)).toFixed(3).padStart(6)}  ${all.maxDD.toFixed(0).padStart(6)}R`,
      );
    }
  }
  console.log(ccSurvivors.length ? `\nsurvivors: ${ccSurvivors.join(" · ")}` : "\nno confluence×cost cell positive in both halves");
  CONFLUENCE_W = 12;
  GEO = mkGeo(1);
  console.log("");

  // ── THE COST LEVER ──────────────────────────────────────────────────────
  // Whichever trigger runs, the advisor-gated book's GROSS edge is positive in
  // BOTH periods (+0.034 IS, +0.107 OOS) and averages ~+0.07R/trade — i.e. it
  // sits just under the 0.08R fee. If that reading is right, the book's sign is
  // decided by COST PER UNIT OF RISK, and widening the bracket (same R
  // multiples, smaller fee_R) should flip it without adding any signal.
  console.log("════════ COST LEVER · refined bracket scale, PROXY + advisor (the current best book) ════════");
  console.log("scale  stop/tgt      OOS net/DD        IS net/DD        6-MONTH net/DD     n     WR    gross/t");
  for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
    GEO = mkGeo(scale);
    const oos = curve(run("PROXY", PERIODS[0], true));
    const is = curve(run("PROXY", PERIODS[1], true));
    const all = curve(run("PROXY", ALL, true));
    console.log(
      `${String(scale).padEnd(6)} ${(1.5 * scale).toFixed(2) + "%/" + (3 * scale).toFixed(2) + "%"}`.padEnd(14) +
      `  ${r0(oos.sumR).padStart(7)}/${oos.maxDD.toFixed(0).padStart(4)}R` +
      `  ${r0(is.sumR).padStart(7)}/${is.maxDD.toFixed(0).padStart(4)}R` +
      `  ${r0(all.sumR).padStart(7)}/${all.maxDD.toFixed(0).padStart(4)}R` +
      `  ${String(all.n).padStart(5)}  ${pct1(all.wr).padStart(4)}  ${(all.grossR / all.n).toFixed(3)}`,
    );
  }

  // ── DECOUPLED GRID: stop width sets fee_R, target distance sets achievability.
  // The cost lever above coupled them (scale moved both). The grid splits them:
  // a WIDE stop cuts fee_R without dragging the target into unreachable territory
  // — but only if the time cap is stretched to match (the trade needs more bars
  // to travel a wider stop's worth of R). A cell is only interesting if it is
  // net POSITIVE IN BOTH PERIODS; that is the filter we apply before any
  // significance talk.
  console.log("\n════════ DECOUPLED GRID · wide stop × short target, PROXY + advisor ════════");
  console.log("stopScale  stop%    tpR   OOS net/DD      IS net/DD      BOTH?   n     WR    gross/t");
  type Cell = { key: string; oos: Stats; is: Stats; all: Stats; geo: Geo };
  const survivors: Cell[] = [];
  for (const stopScale of [1, 1.5, 2, 2.5, 3]) {
    for (const tpR of [1, 1.5, 2]) {
      // hold is stretched by stopScale so a wider stop's R-distance stays reachable
      const geo = mkGeo(stopScale, true, tpR);
      GEO = geo;
      const oos = curve(run("PROXY", PERIODS[0], true));
      const is = curve(run("PROXY", PERIODS[1], true));
      const all = curve(run("PROXY", ALL, true));
      const both = oos.sumR > 0 && is.sumR > 0 && all.grossR / (all.n || 1) > 0.05;
      if (both) survivors.push({ key: `${stopScale}×·${tpR}R`, oos, is, all, geo });
      console.log(
        `${String(stopScale).padEnd(10)} ${(1.5 * stopScale).toFixed(2) + "%"}`.padEnd(18) +
        `${String(tpR).padEnd(6)}` +
        `  ${r0(oos.sumR).padStart(7)}/${oos.maxDD.toFixed(0).padStart(4)}R` +
        `  ${r0(is.sumR).padStart(7)}/${is.maxDD.toFixed(0).padStart(4)}R` +
        `  ${(both ? " YES  " : "  —   ")}` +
        `  ${String(all.n).padStart(5)}  ${pct1(all.wr).padStart(4)}  ${(all.grossR / (all.n || 1)).toFixed(3)}`,
      );
    }
  }
  console.log(survivors.length ? `\nsurvivors (positive in BOTH periods, gross/t > 0.05): ${survivors.map((s) => s.key).join(" · ")}` : "\nno cell positive in both periods");

  // ── TIMEFRAME LEVER
  // The decoupled grid failed for a precise reason: widening the stop on the
  // SAME 15m signal drags the target out of reach, so gross/t collapses as fast
  // as fee_R falls. A higher entry timeframe is the honest version of the same
  // hypothesis — the natural move per signal is genuinely larger, so the stop
  // is bigger in % terms WITHOUT starving the target, and fee_R = cost%/stop%
  // falls with no geometry trickery. Same trigger family, same exit, same
  // universe, same gates; only the bar granularity changes.
  console.log("\n════════ TIMEFRAME LEVER · proxy trigger on 1h entry bars vs 15m (Mar01→Sep12) ════════");
  console.log("tf    stop%    selection          n     WR      net      gross   gross/t  fee_R   maxDD");
  const tfRows: { tf: string; scale: number; adv: boolean; both: boolean; all: Stats; oos: Stats; is: Stats }[] = [];
  for (const tf of ["15m", "1h"] as const) {
    for (const stopScale of [1, 1.5, 2, 3]) {
      for (const adv of [false, true]) {
        const geo = mkGeo(stopScale, true, 2);
        GEO = geo;
        const all = curve(run("PROXY", ALL, adv, tf));
        const oos = curve(run("PROXY", PERIODS[0], adv, tf));
        const is = curve(run("PROXY", PERIODS[1], adv, tf));
        const bothPos = oos.sumR > 0 && is.sumR > 0;
        tfRows.push({ tf, scale: stopScale, adv, both: bothPos, all, oos, is });
        console.log(
          `${tf.padEnd(6)} ${(1.5 * stopScale).toFixed(2) + "%"}`.padEnd(14) +
          `${(adv ? "+ advisor(4h+1h)" : "spec (EMA75 only)").padEnd(19)}` +
          ` ${String(all.n).padStart(4)}  ${pct1(all.wr).padStart(4)}  ${r0(all.sumR).padStart(8)}  ${r0(all.grossR).padStart(8)}  ${(all.grossR / (all.n || 1)).toFixed(3).padStart(7)}  ${(geo.fee).toFixed(3).padStart(5)}  ${all.maxDD.toFixed(0).padStart(5)}R` +
          (bothPos ? "  ← positive in BOTH halves" : ""),
        );
      }
    }
  }
  const tfSurvivors = tfRows.filter((r) => r.both && r.all.grossR / (r.all.n || 1) > 0.03);
  console.log(
    tfSurvivors.length
      ? `\nTF survivors (positive in BOTH halves, gross/t > 0.03): ${tfSurvivors.map((r) => `${r.tf}·${r.scale}×${r.adv ? "+adv" : "spec"}`).join(" · ")}`
      : "\nno timeframe cell is positive in both halves",
  );
  GEO = mkGeo(1);

  // ── EXECUTION COST MODEL
  // Every axis that selects WHICH trades to take has now sign-flipped across the
  // two halves (trigger, selection, timeframe, geometry). Cost is the only input
  // that is not regime-dependent and not fitted to anything. Its magnitude is
  // exact and measurable: fee_R = roundTripCost% ÷ stopPct, and the round trip is
  // not fixed — a TP is a resting limit (MAKER), while an SL / lock-stop / time
  // exit is a stop or market order (TAKER). So the blended cost depends on the
  // book's own measured exit mix. This recomputes net R under real fee tiers,
  // using nothing but the trade ledger we already produce.
  console.log("\n════════ EXECUTION COST MODEL · measured exit mix × fee tiers (Mar01→Sep12, PROXY + advisor) ════════");
  console.log("entry is a POST-ONLY limit (maker) in the alt models; TP is a resting limit (maker);");
  console.log("SL / lock-stop / time exit are stop-market (taker). taker 0.06% · maker 0.01% per side.\n");
  console.log("stop%   mix (TP/SL/LOCK/TIME)        gross/t  taker-enter  maker-enter  maker/maker     net(taker)  net(maker-entry)");
  for (const scale of [1, 1.5] as const) {
    const geo = mkGeo(scale, true, 2);
    GEO = geo;
    const stopPct = geo.sl * 100;
    const tr = run("PROXY", ALL, true);
    const n = tr.length;
    const mix = (w: string) => tr.filter((t) => t.why === w).length;
    const gross = tr.reduce((a, t) => a + t.r, 0) + n * geo.fee;
    const grossPer = gross / n;
    const netFeeR = (w: string) => {
      const exit = w === "TP" ? FEE_MAKER_PCT : FEE_TAKER_PCT;
      return (FEE_TAKER_PCT + exit) / stopPct;
    };
    const altFeeR = (w: string) => (FEE_MAKER_PCT + (w === "TP" ? FEE_MAKER_PCT : FEE_TAKER_PCT)) / stopPct;
    const makerMakerFeeR = (2 * FEE_MAKER_PCT) / stopPct;
    const netTaker = tr.reduce((a, t) => a + t.r, 0);
    const netMakerEntry = tr.reduce((a, t) => a + (t.r + geo.fee) - altFeeR(t.why), 0);
    const netMakerMaker = tr.reduce((a, t) => a + (t.r + geo.fee) - makerMakerFeeR, 0);
    const wr = (tr.filter((t) => t.r > 0).length / n) * 100;
    console.log(
      `${stopPct.toFixed(2) + "%"}`.padEnd(8) +
      `${`${mix("TP")}/${mix("SL")}/${mix("LOCK")}/${mix("TIME")}`}`.padEnd(28) +
      `${grossPer.toFixed(3).padStart(7)}  ${(FEE_TAKER_PCT * 2 / stopPct).toFixed(3).padStart(11)}  ${altFeeR("SL").toFixed(3).padStart(11)}  ${makerMakerFeeR.toFixed(3).padStart(11)}  ${r0(netTaker).padStart(11)}  ${r0(netMakerEntry).padStart(16)}  ${r0(netMakerMaker).padStart(16)}
      n=${n}  WR=${wr.toFixed(0)}%  per-trade: taker ${(netTaker / n).toFixed(3)}R · maker-entry ${(netMakerEntry / n).toFixed(3)}R · maker/maker ${(netMakerMaker / n).toFixed(3)}R`,
    );
  }
  GEO = mkGeo(1);

  // ── 8-bucket sign test on the strongest survivor vs the incumbent ──────
  // The candidate is the ONLY cell in the whole search that stayed positive in
  // both halves after the causality fix: confluence ±20 bars back, 2.25% stop,
  // advisor-gated. The incumbent is the proxy flip alone at the book's own stop.
  const REF = mkGeo(1);
  const CC_W_FINAL = 20;
  CONFLUENCE_W = CC_W_FINAL;
  const CAND = mkGeo(1.5, true, 2);
  console.log(`\n════════ 8-BUCKET SIGN TEST over Mar01→Sep12 — confluence W${CC_W_FINAL}·2.25% vs incumbent proxy · 1.50% ════════`);
  GEO = REF;
  const t1 = run("PROXY", ALL, true);
  GEO = CAND;
  const tC = run("CONFLUENCE", ALL, true);
  const NB = 8;
  const span = (ALL.end - ALL.start) / NB;
  let wins = 0, pos = 0;
  const cells: string[] = [];
  for (let b = 0; b < NB; b++) {
    const a = ALL.start + b * span, z = ALL.start + (b + 1) * span;
    const c1 = curve(t1.filter((t) => t.signalTime >= a && t.signalTime < z));
    const cc = curve(tC.filter((t) => t.signalTime >= a && t.signalTime < z));
    if (cc.sumR > c1.sumR) wins++;
    if (cc.sumR > 0) pos++;
    cells.push(`b${b + 1} ${r0(cc.sumR)}/${r0(c1.sumR)}`);
  }
  console.log(`  candidate ≥ incumbent in ${wins}/${NB} buckets · candidate positive in ${pos}/${NB}`);
  console.log(`  ${cells.join("  ")}`);
  console.log(`  combined: incumbent ${r0(t1.reduce((a, t) => a + t.r, 0))} (${t1.length}t) · candidate ${r0(tC.reduce((a, t) => a + t.r, 0))} (${tC.length}t)`);
  GEO = mkGeo(1);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("trigger lab failed:", e); process.exit(1); });
