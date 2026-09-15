/**
 * COST LAB — is the binding constraint the TRIGGER or the FEE?
 * (2026-09-13, after REGIME LAB returned a clean negative on regime routing.)
 *
 * ── WHAT THE REGIME LAB PROVED, AND WHAT IT EXPOSED ───────────────────────
 * Regime routing is dead, and it died the right way: the inverse assignment
 * (TREND→fade, CHOP→momentum) BEAT the routed book in the OOS half, all 36
 * threshold×lookback cells failed to be positive in both halves, and the
 * per-regime book-quality table came out backwards in both directions
 * (momentum was better in CHOP than in TREND; fade was less bad in TREND than
 * in CHOP). No new label will fix that.
 *
 * But across every table this project has produced, one number never moves:
 *
 *     gross/t ≈ +0.10R        fee = 0.08R        net/t ≈ +0.02R
 *
 * 80% of the incumbent's gross edge is paid to the exchange. Every conditioning
 * experiment we have run — ER quartiles, 4H slope, counter-slope, trigger swap,
 * timeframe, stop/target grid, confluence, regime routing — is trying to SORT a
 * population whose gross-per-trade spread is only ~0.10R wide, with a fixed
 * 0.08R cost sitting inside that spread. That is why every subset sign-flips
 * between the two halves: no subset is far enough from 0.08 to survive sampling.
 * This is arithmetic, not a strategy flaw. So this lab attacks the COST TERM.
 *
 * ── THE CLAIM UNDER TEST ──────────────────────────────────────────────────
 * The proxy flip is announced at a 15m bar CLOSE. The incumbent enters at the
 * NEXT bar's open = a marketable (taker) fill on both legs = 0.08R.
 * If we instead post a resting limit at the signal bar's close and let price
 * come back to it, the entry leg is a maker fill.
 *
 *     mode        entry leg   exit leg          round-trip
 *     taker       0.04R       0.04R (stop/mkt)  0.08R   ← reproduces incumbent
 *     makerIn     0.01R       0.04R             0.05R
 *     makerInOut  0.01R       0.01R (if TP)     0.02R
 *
 * The `taker` row is a SELF-CHECK: if the harness is faithful it must reproduce
 * the incumbent's +0.023R net/t and 52% WR from the regime lab. If it does not,
 * the difference is harness drift and every other row is suspect.
 *
 * ── THE FLAW THIS LAB IS BUILT TO NOT REPEAT ──────────────────────────────
 * A maker entry CHANGES THE POPULATION. It only fills where price trades back
 * through the signal close, so it is not "the same trades, cheaper" — it is a
 * different, self-selected subset, and the strategy's own premise is that price
 * does NOT come back ("no retest required"). Measuring the fee saving while
 * ignoring the selection is exactly the trap that produced every earlier false
 * positive. So the lab must report BOTH:
 *     1. the fill rate (how many gated signals actually got filled), and
 *     2. the fill-window plateau (W = 1,2,4,8,16 bars) — a cost saving that
 *        only exists at one W is a spike, same as any other parameter.
 *
 * Other controls, unchanged from the incumbent harness: causal only (orders live
 * from the close of the signal bar, never before), continuous sequential book
 * per pair, 1h cooldown, point-in-time universe, PURE LOCK exit, closed candles
 * only.
 *
 * ── THE DELIBERATE PESSIMISM ──────────────────────────────────────────────
 * On the fill bar the stop is allowed to trigger (we cannot know whether the bar
 * filled us and then extended, or extended then filled us). This is the
 * conservative read of intrabar order and it can only understate maker modes.
 * A no-fill CANCELS the order (W-bar timeout) — we never sit in the book.
 *
 * Usage: bun run src/lib/run-cost-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, proxySignalAt, macdHistogram, PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS } from "./proxy-signal";

// ── Harness constants (identical to run-regime-lab.ts) ────────────────────
const SL_PCT = 0.015;
const MAX_HOLD = 150;
const TOUCH_R = 1.0;
const LOCK_R = 0.8;
const TP_R = 2;
const WARMUP = PROXY_WARMUP_BARS;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

/** Per-leg cost in R. Taker 0.04R ≈ 0.06% of price; maker 0.01R ≈ 0.015%. */
const TAKER_LEG_R = 0.04;
const MAKER_LEG_R = 0.01;
/** Incumbent round trip, for the self-check print. */
const INCUMBENT_FEE_R = TAKER_LEG_R * 2;

/** Default maker fill window, in 15m bars (4 bars = 1 hour). */
const LIMIT_WINDOW_BARS = 4;

const PERIODS = [
  { label: "OOS Mar01→Jun01", start: Date.parse("2026-03-01T00:00:00Z"), end: Date.parse("2026-06-01T00:00:00Z") },
  { label: "IS  Jun01→Sep12", start: Date.parse("2026-06-01T00:00:00Z"), end: Date.parse("2026-09-12T12:00:00Z") },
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

// ── Point-in-time universe (tracked-pairs.ts changelog) ───────────────────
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
type EntryMode = "taker" | "makerIn" | "makerInOut";

interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number; fee: number; why: string }
interface Stats { n: number; wr: number; sumR: number; maxDD: number; grossPerT: number; netPerT: number }

/**
 * Walk the tape from `start` with an entry at `entry`. Returns GROSS R (before
 * any fee) so the caller can apply the mode's own cost. Same PURE LOCK geometry
 * as the incumbent: 1R stop, ratchet to +0.8R on a 1R touch, +2R target,
 * 150-bar time stop.
 */
function exitFrom(kl: Kline[], start: number, entry: number, side: Side): { gr: number; exitIdx: number; why: string } | null {
  if (start >= kl.length) return null;
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const initStop = isLong ? entry - slDist : entry + slDist;
  const lockStop = isLong ? entry + LOCK_R * slDist : entry - LOCK_R * slDist;
  const touch = isLong ? entry + TOUCH_R * slDist : entry - TOUCH_R * slDist;
  const tp = isLong ? entry + TP_R * slDist : entry - TP_R * slDist;
  let locked = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const stop = locked ? lockStop : initStop;
    if (isLong ? b.low <= stop : b.high >= stop) return { gr: locked ? LOCK_R : -1, exitIdx: i, why: locked ? "LOCK" : "SL" };
    if (!locked && (isLong ? b.high >= touch : b.low <= touch)) locked = true;
    if (isLong ? b.high >= tp : b.low <= tp) return { gr: TP_R, exitIdx: i, why: "TP" };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - entry : entry - last) / entry) / SL_PCT;
  return { gr: locked ? Math.max(LOCK_R, runR) : runR, exitIdx: j, why: "TIME" };
}

/** Round-trip cost in R for a mode given how the trade actually exited. */
function feeFor(mode: EntryMode, why: string): number {
  if (mode === "taker") return INCUMBENT_FEE_R;
  const exitLeg = mode === "makerInOut" && why === "TP" ? MAKER_LEG_R : TAKER_LEG_R;
  return MAKER_LEG_R + exitLeg;
}

function curve(taken: Trade[]): Stats {
  const n = taken.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, maxDD: 0, grossPerT: NaN, netPerT: NaN };
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0, gross = 0;
  for (const t of chrono) {
    cum += t.r; gross += t.r + t.fee;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return { n, wr: (taken.filter((t) => t.r > 0).length / n) * 100, sumR: cum, maxDD, grossPerT: gross / n, netPerT: cum / n };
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
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const pct1 = (v: number) => (Number.isNaN(v) ? " — " : `${v.toFixed(0)}%`);

interface Sig { pair: string; idx: number; side: Side; t: number; sigClose: number }

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ COST LAB — trigger or fee? ════════");
  console.log("Maker entry = resting limit at the signal bar's close, live from the NEXT bar.");
  console.log(`per-leg cost: taker ${TAKER_LEG_R}R · maker ${MAKER_LEG_R}R · incumbent round trip ${INCUMBENT_FEE_R}R`);
  console.log("taker row must reproduce the incumbent, or the harness has drifted\n");

  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = PERIODS[0].start - (WARMUP + 60) * TF_MS["15m"];
  const since1h = PERIODS[0].start - 600 * TF_MS["1h"];
  const since4h = PERIODS[0].start - 300 * TF_MS["4h"];
  const end = PERIODS[1].end;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: end })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: end })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: end })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    if (!e) return true;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get("4h:BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get("1h:BTC")?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  /** Signals that ALREADY pass the incumbent gates — so only cost differs. */
  function buildSignals(period: { start: number; end: number }): Map<string, { kl: Kline[]; sigs: Sig[] }> {
    const out = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
    const from = period.start - (WARMUP + 60) * TF_MS["15m"];
    for (const p of DATA_PAIRS) {
      const raw = k15.get(p);
      if (!raw) continue;
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= period.end);
      if (kl.length < WARMUP + 10) continue;
      const closes = kl.map((k) => k.close);
      const hist = macdHistogram(closes);
      const emaF = emaSeeded(closes, PROXY_EMA_FAST);
      const emaS = emaSeeded(closes, PROXY_EMA_SLOW);
      const sigs: Sig[] = [];
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!s) continue;
        const t = kl[i].closeTime;
        if (t < period.start || t > period.end) continue;
        if (!universeAt(p, t)) continue;
        if (!allowed75(p, s.side, t)) continue;
        if (!advisorOk(p, s.side, t)) continue;
        sigs.push({ pair: p, idx: i + 1, side: s.side, t, sigClose: kl[i].close });
      }
      out.set(p, { kl, sigs });
    }
    return out;
  }

  /**
   * Run one entry mode. Returns the taken trades plus the fill accounting so the
   * selection effect of a maker order cannot hide behind the fee saving.
   */
  function run(mode: EntryMode, windowBars: number, books: Map<string, { kl: Kline[]; sigs: Sig[] }>): { trades: Trade[]; gated: number; fills: number } {
    const trades: Trade[] = [];
    let gated = 0, fills = 0;
    for (const { kl, sigs } of books.values()) {
      let flatFrom = -Infinity, busyUntilIdx = -1;
      for (const s of sigs) {
        if (s.idx >= kl.length - 1) continue;
        if (s.idx <= busyUntilIdx) continue;
        if (s.t < flatFrom) continue;
        gated++;
        // ── entry: taker takes the next open, maker rests at the signal close
        let entryIdx = s.idx, entry = kl[s.idx].open, fee = feeFor(mode, "SL");
        if (mode !== "taker") {
          let filled = -1;
          for (let j = s.idx; j < Math.min(kl.length - 1, s.idx + windowBars); j++) {
            const b = kl[j];
            if (s.side === "LONG" ? b.low <= s.sigClose : b.high >= s.sigClose) { filled = j; break; }
          }
          if (filled < 0) continue; // order cancelled — nothing occupied
          entryIdx = filled; entry = s.sigClose; fills++;
        } else {
          fills++;
        }
        const ex = exitFrom(kl, entryIdx, entry, s.side);
        if (!ex) continue;
        fee = feeFor(mode, ex.why);
        trades.push({ pair: s.pair, side: s.side, signalTime: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.gr - fee, fee, why: ex.why });
        busyUntilIdx = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return { trades, gated, fills };
  }

  const bars = { oos: buildSignals(PERIODS[0]), is: buildSignals(PERIODS[1]) };
  const both = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
  for (const [p, v] of bars.oos) {
    const other = bars.is.get(p);
    both.set(p, other ? { kl: v.kl, sigs: [...v.sigs, ...other.sigs] } : v);
  }
  const gatedTotal = [...both.values()].reduce((a, v) => a + v.sigs.length, 0);
  console.log(`gated signals (proxy flip + 4H EMA75 + advisor, both halves): ${gatedTotal}\n`);

  // ── 1. Entry-mode comparison, same signals, same exits, only cost differs
  const MODES: { key: EntryMode; label: string }[] = [
    { key: "taker", label: "taker next-open (incumbent)" },
    { key: "makerIn", label: "maker in / taker out" },
    { key: "makerInOut", label: "maker in / maker out on TP" },
  ];
  console.log("════════ ENTRY MODE · same gates, same exits, only the cost changes ════════");
  console.log(`maker fill window = ${LIMIT_WINDOW_BARS} bars\n`);
  console.log("mode                                fill%   OOS net/DD/WR         IS net/DD/WR        BOTH?   n    WR   gross/t  fee/t  net/t");
  const results = new Map<EntryMode, { oos: Stats; is: Stats; all: Stats; fill: number }>();
  for (const { key, label } of MODES) {
    const o = run(key, LIMIT_WINDOW_BARS, bars.oos);
    const i = run(key, LIMIT_WINDOW_BARS, bars.is);
    const a = run(key, LIMIT_WINDOW_BARS, both);
    const oos = curve(o.trades), is = curve(i.trades), all = curve(a.trades);
    const fill = (a.fills / (a.gated || 1)) * 100;
    results.set(key, { oos, is, all, fill });
    const bothPos = oos.sumR > 0 && is.sumR > 0;
    const feePerT = all.n ? all.grossPerT - all.netPerT : NaN;
    console.log(
      label.padEnd(36) +
      `${pct1(fill).padStart(5)}  ` +
      `${r0(oos.sumR).padStart(7)}/${oos.maxDD.toFixed(0).padStart(4)}R/${pct1(oos.wr).padStart(4)}` +
      `${r0(is.sumR).padStart(12)}/${is.maxDD.toFixed(0).padStart(4)}R/${pct1(is.wr).padStart(4)}` +
      `  ${bothPos ? " YES  " : "  —   "}` +
      `${String(all.n).padStart(5)}  ${pct1(all.wr).padStart(4)}  ${r3(all.grossPerT).padStart(7)}  ${r3(feePerT).padStart(6)}  ${r3(all.netPerT).padStart(6)}`,
    );
  }

  const tk = results.get("taker");
  console.log(`\nself-check: taker net/t ${r3(tk!.all.netPerT)} · WR ${pct1(tk!.all.wr)} · n ${tk!.all.n}`);
  console.log("regime lab printed the same book at net/t +0.023 · WR 52% · n 1587 — any gap is harness drift, not cost.\n");

  // ── 2. Fill-window plateau — a cost saving that exists at one W is a spike
  console.log("════════ PLATEAU · maker fill window (bars) ════════");
  console.log("W    mode        fill%   OOS net/DD          IS net/DD         BOTH?   n     WR    net/t");
  const survivors: string[] = [];
  for (const w of [1, 2, 4, 8, 16]) {
    for (const key of ["makerIn", "makerInOut"] as const) {
      const o = curve(run(key, w, bars.oos).trades);
      const i = curve(run(key, w, bars.is).trades);
      const a = run(key, w, both);
      const all = curve(a.trades);
      const bothPos = o.sumR > 0 && i.sumR > 0;
      if (bothPos) survivors.push(`W${w}·${key}`);
      console.log(
        `${String(w).padEnd(5)}${key.padEnd(12)}${pct1((a.fills / (a.gated || 1)) * 100).padStart(5)}  ` +
        `  ${r0(o.sumR).padStart(7)}/${o.maxDD.toFixed(0).padStart(4)}R   ${r0(i.sumR).padStart(7)}/${i.maxDD.toFixed(0).padStart(4)}R` +
        `  ${bothPos ? " YES  " : "  —   "}` +
        `${String(all.n).padStart(5)}  ${pct1(all.wr).padStart(4)}  ${r3(all.netPerT).padStart(6)}`,
      );
    }
  }
  console.log(survivors.length ? `\nsurvivors (positive in both halves): ${survivors.join(" · ")}` : "\nno maker window is positive in both halves");

  // ── 3. The arithmetic — how much headroom the fee actually eats
  console.log("\n════════ WHERE THE EDGE GOES ════════");
  for (const { key, label } of MODES) {
    const s = results.get(key)!.all;
    if (!s.n) continue;
    const share = (s.grossPerT - s.netPerT) / (s.grossPerT || 1);
    console.log(`${label.padEnd(36)} gross ${r3(s.grossPerT)}R → fee ${r3(s.grossPerT - s.netPerT)}R → net ${r3(s.netPerT)}R   (fee eats ${(share * 100).toFixed(0)}% of gross)`);
  }

  // ── 4. GROSS per trade, split by half — is the TRIGGER gross-positive in both?
  // A fee problem shows up as a positive gross in both halves that the cost
  // kills. A trigger with no edge shows up as one half at gross ≈ 0, and no
  // cost work can repair it.
  console.log("\n════════ GROSS PER TRADE BY HALF (fee removed) — the decisive table ════════");
  console.log("mode                                 half   n     WR    gross/t  fee/t  net/t    sumR");
  for (const { key, label } of MODES) {
    for (const [nm, s] of [["OOS ", results.get(key)!.oos], ["IS  ", results.get(key)!.is]] as const) {
      if (!s.n) continue;
      console.log(
        `${label.padEnd(36)} ${nm}${String(s.n).padStart(5)}  ${pct1(s.wr).padStart(4)}  ${r3(s.grossPerT).padStart(7)}  ${r3(s.grossPerT - s.netPerT).padStart(6)}  ${r3(s.netPerT).padStart(6)}  ${r0(s.sumR).padStart(8)}`,
      );
    }
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("cost lab failed:", e); process.exit(1); });
