/**
 * S/R ROOM-TO-MOVE VETO — 1H pivot levels vs the proxy book's 3% TP. (2026-09-14)
 *
 * Motivation (user): "an advisor looking back up to 25 bars on 1H, detecting
 * support and resistance; if a signal is close to the zone, veto it — e.g.
 * SHORT near support 2.5% away gets vetoed since the TP target is 3%"
 * (proxy TP = 2.0 × 1.5% SL = 3%). A wall between entry and target
 * structurally caps the runner: the trade can't pay its full 2R.
 *
 * Mechanism (exact): for each signal (15m bar closing at t), read the pair's
 * 1H klines. Pivot highs/lows over the FULL 1H series (tie-tolerant: a level
 * holds on retests), but only pivots CONFIRMED by lr later closed bars
 * (i + lr ≤ j) and FORMED within the last `win` closed 1H bars
 * (i ≥ j − win + 1) count as live levels — j = last 1H bar with
 * closeTime ≤ t (closed bars only, no lookahead). The wall distance is
 * computed from the SIGNAL BAR'S CLOSE (the price known at decision time —
 * live-implementable):
 *   LONG : distance to the nearest pivot HIGH above = level/close − 1
 *   SHORT: distance to the nearest pivot LOW below  = 1 − level/close
 * Veto the entry when that distance < th. No level on the target side →
 * trade keeps its room → allowed. Missing 1H data → fail-open (allow).
 *
 * PASS A (study, no veto): bucket the ANCHOR book's trades by target-side
 * wall distance (<1%, 1–2%, 2–3%, 3–4.5%, ≥4.5%, none) — does proximity to
 * the wall actually predict worse outcomes before any arm is built?
 * PASS B (arms): grid th ∈ {2.0, 2.5, 3.0}% × pivot lr ∈ {2, 3} × win ∈
 * {20, 25, 30}. PRIMARY (user's numbers): th=2.5%, lr=2, win=25.
 * PASS C (the INVERSE, discovered by PASS A): "no wall" trades (price
 * already beyond all recent 1H structure) are the poison — veto LONG when
 * the room above exceeds th or no overhead pivot exists (overextension
 * veto). Shorts untouched (their no-wall bucket is profitable).
 *
 * PRE-REGISTERED selection rule (fixed before the grid is printed):
 *   choose the cell with the LOWEST era maxDD among cells with era net
 *   ≥ +140.0R (anchor −3.3R) AND null t ≥ +0.90. Only that cell (plus the
 *   anchor and the primary for reference) may proceed to holdout.
 *
 * Rails: the shipped proxy book bit-for-bit (MACD 15/26/11 core, 4H EMA75,
 * tight-ATR, regime P ±0.5%/18b, armed 4H+1H advisors, fixed exit SL 1.5% /
 * TP 2R / MAX_HOLD 150 / funding, cooldown 1h, per-pair lock, evolving
 * universe). Anchor must reproduce 1,022t/+0.140 exactly before anything
 * else is read.
 *
 * ── RESULT (era 2026-03-01 → 2026-09-12, anchor parity ✓ 1022t/0.140) ──
 *   PASS A (correlation): the near-wall hypothesis is INVERTED on this book.
 *     Near-wall trades are fine-to-great: <1% +0.133/t, 1–2% +0.422/t (the
 *     BEST bucket, WR 51.5%). The poison is the opposite end: NO-wall trades
 *     (price already beyond all recent 1H structure) −0.056/t overall,
 *     LONGs −0.216/t WR 30.8%; SHORT no-wall is fine (+0.266/t).
 *     Interpretation: entries near structure sit INSIDE the range where this
 *     book's edge lives (walls break on MACD-cross momentum); entries with
 *     no overhead 1H structure are late chases into thin air.
 *   PASS B (near-wall veto, the user's ask): NO ELIGIBLE CELL. Every cell
 *     deletes profit — primary (2.5%/2/25) vetoes 826t worth +147.3R
 *     (LONG +59.7R, SHORT +87.6R). DD improves (42.1 → 19.6–27.9R) but
 *     only by amputating the book (n 183–340, net ≈ −28…+19R).
 *   PASS C (inverse overextension veto, LONG-only): all 16 cells lift net
 *     (+159…+171R, net/t up to +0.189, Δ up to +0.049) and DD eases to
 *     40.2R, removing ~110–135 late-chase LONGs worth ≈ −21…−28R — but
 *     null t is negative on every cell (−1.9…−2.6) → fails the
 *     pre-registered ≥ +0.90 bar. WATCH, not shipped: mechanism is real
 *     (PASS A bucket monotonicity), sample is not proven.
 *   VERDICT: the near-wall S/R veto is measured-negative — the wall is
 *     where the profit lives, not where it dies. The overextension veto is
 *     the forward-watch candidate if a future era grows the no-wall LONG
 *     cohort (pre-registered next steps: neighborhood stability + one-shot
 *     holdout, same discipline as the E12/gateL watch cells).
 *   EXT=1 EXTENDED era (2025-10-01 → 2026-02-27, LAYER1 universe):
 *     the near-wall correlation FLIPS — <1% ALL −0.093/t, LONGs −0.517/t
 *     WR 20.8%; no-wall LONGs +0.161/t. "Maybe in this era" confirmed:
 *     near-wall profitability is regime-conditional, not structural.
 *   PASS D (stop-hunt theory, both eras): the hunt signature EXISTS in the
 *     tape — 69–71% of <1% near-wall losers swept THROUGH the wall before
 *     their own stop hit (identical both eras) — but the theory FAILS its
 *     causal test: (D1) winner MAE is FLAT across wall distances (med
 *     0.31R near vs 0.40–0.56R no-wall; shipped era identical) — near-wall
 *     winners carry NO flush-survival premium, which the hunt mechanism
 *     requires; (D2) 100% winner breach is definitional (TP sits beyond a
 *     <1–2% wall). The sweep behavior is tape-invariant microstructure;
 *     the PnL is not. The hunt is not the engine — regime direction
 *     persistence decides whether a swept level runs or snaps back.
 *     Near-wall win-rate premium is a REGIME fact, not an MM-stop fact.
 * Usage: bun run src/lib/run-proxy-sr-veto-lab.ts
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const EXT = process.env.EXT === "1";
const ERA_START = EXT ? Date.parse("2025-10-01T00:00:00Z") : Date.parse("2026-03-01T00:00:00Z");
const ERA_END = EXT ? Date.parse("2026-02-27T12:00:00Z") : Date.parse("2026-09-12T12:00:00Z");
const IS_START = EXT ? Date.parse("2025-12-15T00:00:00Z") : Date.parse("2026-06-01T00:00:00Z");
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = EXT ? SEP11_25_SNAPSHOT : [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => (EXT ? true : (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p)));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
interface Cell { th: number; lr: number; win: number; mode: "near" | "stretch" }
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const f2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;

function exitFor(kl: Kline[], start: number, entry: number, side: Side) {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (TAKER_ENTRY_R + STOP_COST_R + fund), exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund), exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: runR - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j };
}
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; dist: number; entry: number; ei: number; xi: number; lvl: number }
function stats(ts: BT[]) {
  const n = ts.length || 1;
  const net = ts.reduce((a, t) => a + t.r, 0);
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pk = 0, dd = 0;
  for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd };
}
function nullT(trades: BT[]): number {
  const strata = new Map<string, BT[]>();
  for (const t of trades) {
    const day = new Date(t.t).toISOString().slice(0, 10);
    const key = `${day}|${t.side}`;
    (strata.get(key) ?? strata.set(key, []).get(key)!).push(t);
  }
  const daySum = new Map<string, number>();
  for (const [, arr] of strata) {
    if (arr.length < 2) continue;
    const mean = arr.reduce((a, x) => a + x.r, 0) / arr.length;
    for (const t of arr) {
      const day = new Date(t.t).toISOString().slice(0, 10);
      daySum.set(day, (daySum.get(day) ?? 0) + (t.r - mean));
    }
  }
  const ds = [...daySum.values()];
  if (ds.length < 2) return NaN;
  const m = ds.reduce((a, x) => a + x, 0) / ds.length;
  const sd = Math.sqrt(ds.reduce((a, x) => a + (x - m) ** 2, 0) / (ds.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
}

/** Pivot indices over the full 1H series (tie-tolerant: a level holds on
 * retests — a pivot high survives if no neighbor bar has a STRICTLY higher
 * high; a pivot low if none has a strictly lower low). */
function pivots(kl: Kline[], lr: number): { highs: number[]; lows: number[] } {
  const highs: number[] = [], lows: number[] = [];
  for (let i = lr; i < kl.length - lr; i++) {
    let okH = true, okL = true;
    for (let j = i - lr; j <= i + lr; j++) {
      if (j === i) continue;
      if (kl[j].high > kl[i].high) okH = false;
      if (kl[j].low < kl[i].low) okL = false;
    }
    if (okH) highs.push(i);
    if (okL) lows.push(i);
  }
  return { highs, lows };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ S/R ROOM-TO-MOVE VETO — ${EXT ? "EXTENDED era 2025-10-01 → 2026-02-27 (LAYER1 universe)" : "era 2026-03-01 → 2026-09-12"} — proxy rails ════════`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  const since1h = ERA_START - (ADV_WINDOW + 60) * H1;
  const since4h = ERA_START - 300 * H4;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k1h.size}×1h · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of k4h) base4h.set(p, advisorStates(kl, CFG_4H));
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  const base1hBtc = advisorStates(btc1hKl, CFG_1H);

  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  const armed4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
  const base1hBtcAt = mkLookup(base1hBtc);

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

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, 75);
  const btcT = btcKl.map((k) => k.closeTime);
  const regimeOk = (side: Side, t: number): boolean => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 18 || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - 18])) return side === "SHORT";
    const slope = (btcEma75[best] - btcEma75[best - 18]) / btcEma75[best - 18];
    const reg = slope > 0.005 ? "up" : slope < -0.005 ? "down" : "chop";
    return side === "LONG" ? reg !== "chop" : reg !== "up";
  };

  // 1H pivot tables per pair (both lr variants), computed once.
  const piv = new Map<string, Map<number, { highs: number[]; lows: number[] }>>();
  const kl1hT = new Map<string, number[]>();
  for (const [p, kl] of k1h) {
    kl1hT.set(p, kl.map((k) => k.closeTime));
    const m = new Map<number, { highs: number[]; lows: number[] }>();
    for (const lr of [2, 3]) m.set(lr, pivots(kl, lr));
    piv.set(p, m);
  }
  /** Wall distance for a signal at time t with reference price ref:
   * LONG → distance to the nearest confirmed pivot HIGH above ref within the
   * last `win` closed 1H bars; SHORT → nearest pivot LOW below. +Infinity =
   * no wall (full room). */
  const wallDist = (p: string, t: number, side: Side, ref: number, lr: number, win: number): number => {
    const ts = kl1hT.get(p), pv = piv.get(p)?.get(lr);
    if (!ts || !pv) return Infinity;
    let lo = 0, hi = ts.length - 1, j = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (ts[mid] <= t) { j = mid; lo = mid + 1; } else hi = mid - 1; }
    if (j < 0) return Infinity;
    const from = Math.max(0, j - win + 1);
    const idxs = side === "LONG" ? pv.highs : pv.lows;
    let bestDist = Infinity;
    for (const i of idxs) {
      if (i < from) continue;
      if (i > j - lr) break; // not yet confirmed by lr closed bars at time t
      const level = side === "LONG" ? k1h.get(p)![i].high : k1h.get(p)![i].low;
      const d = side === "LONG" ? level / ref - 1 : 1 - level / ref;
      if (d > 0 && d < bestDist) bestDist = d;
    }
    return bestDist;
  };

  interface PC { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[] }
  const S = new Map<string, PC>();
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const tr = new Array<number>(kl.length).fill(NaN);
    for (let i = 1; i < kl.length; i++) {
      const pc = kl[i - 1].close;
      tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
    }
    const atr = new Array<number>(kl.length).fill(NaN);
    if (kl.length > 14) {
      let s = 0;
      for (let i = 1; i <= 14; i++) s += tr[i];
      atr[14] = s / 14;
      for (let i = 15; i < kl.length; i++) atr[i] = (atr[i - 1] * 13 + tr[i]) / 14;
    }
    const atrSma = new Array<number>(kl.length).fill(NaN);
    for (let i = 19; i < kl.length; i++) {
      let s = 0, ok = true;
      for (let j = i - 19; j <= i; j++) { const v = atr[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; }
      if (ok) atrSma[i] = s / 20;
    }
    const fA = emaSeeded(closes, 15), sA = emaSeeded(closes, 26);
    const line = fA.map((v, i) => v - sA[i]);
    const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), 11);
    S.set(p, { kl, hist: line.map((v, i) => v - sig[i]), emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma });
  }
  console.log(`pairs with data: ${S.size} · 1H pivots in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const book = (cell: Cell): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const hp = hist[i - 1], hc = hist[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        const ef = emaF[i], es = emaS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
        else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        if (!side) continue;
        if (!allowed75(p, side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        if (!regimeOk(side, t)) continue;
        const th4 = side === "LONG" ? 2 : 1;
        if (advisorVetoForMode(armed4hAt.get(p)?.(t), armed4hAt.get("BTC")?.(t), side, th4, "both").status === "veto") continue;
        const th1 = side === "LONG" ? 3.5 : 2.5;
        if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") continue;
        // S/R room-to-move: distance from the SIGNAL close (decision-time price).
        // th = Infinity (anchor) vetoes nothing.
        const dist = wallDist(p, t, side, kl[i].close, cell.lr, cell.win);
        if (cell.mode === "stretch") {
          // Inverse veto (LONG-only): too much room = price beyond all recent
          // 1H structure = overextension. SHORT untouched by measurement.
          if (side === "LONG" && (!Number.isFinite(dist) || dist > cell.th)) continue;
        } else if (Number.isFinite(cell.th) && dist < cell.th) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side);
        const lvl = Number.isFinite(dist) ? (side === "LONG" ? kl[i].close * (1 + dist) : kl[i].close * (1 - dist)) : NaN;
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, dist, entry: kl[idx].open, ei: idx, xi: ex.exitIdx, lvl });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── Parity (anchor: th = Infinity → no S/R veto) ──
  const ANCHOR: Cell = { th: Infinity, lr: 2, win: 25, mode: "near" };
  const anchor = book(ANCHOR);
  const a0 = stats(anchor);
  if (!EXT) {
    const parityOk = a0.n === 1022 && Math.abs(a0.netPerT - 0.140) <= 0.0006 + 1e-9;
    console.log(`  PARITY anchor got ${a0.n}t/${a0.netPerT.toFixed(3)} exp 1022t/0.140 ${parityOk ? "✓" : "✗"}`);
    if (!parityOk) { console.log("PARITY FAILED — aborting."); return; }
  } else {
    console.log(`  EXT mode: extended era — correlation replication only (no era parity anchor, no parameter fits).`);
  }
  const r0 = a0.netPerT;

  const isOos = (ts: BT[]) => {
    const is = ts.filter((t) => t.t < IS_START), oos = ts.filter((t) => t.t >= IS_START);
    const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    return `${mp(is).toFixed(3)}→${mp(oos).toFixed(3)}`;
  };

  // ── PASS A: does wall proximity predict worse outcomes? (anchor trades) ──
  console.log(`\n── PASS A · wall distance vs outcome (anchor, dist from signal close) ──`);
  const bkt = (lbl: string, lo: number, hi: number, pool: BT[]) => {
    const arr = pool.filter((t) => t.dist >= lo && t.dist < hi);
    const s = stats(arr);
    console.log(`  ${lbl.padEnd(14)} ${String(s.n).padStart(5)}t  ${r3(s.netPerT).padStart(8)}/t  net ${f2(s.net).padStart(8)}  WR ${s.wr.toFixed(1).padStart(5)}%`);
  };
  for (const [sd, pool] of [["ALL", anchor], ["LONG", anchor.filter((t) => t.side === "LONG")], ["SHORT", anchor.filter((t) => t.side === "SHORT")]] as const) {
    console.log(`  — ${sd} (wall = resistance above for LONG / support below for SHORT) —`);
    bkt("<1%", 0, 0.01, pool);
    bkt("1–2%", 0.01, 0.02, pool);
    bkt("2–3%", 0.02, 0.03, pool);
    bkt("3–4.5%", 0.03, 0.045, pool);
    bkt("≥4.5%", 0.045, Infinity, pool);
    const none = pool.filter((t) => !Number.isFinite(t.dist));
    const sN = stats(none);
    console.log(`  ${"no wall".padEnd(14)} ${String(sN.n).padStart(5)}t  ${r3(sN.netPerT).padStart(8)}/t  net ${f2(sN.net).padStart(8)}  WR ${sN.wr.toFixed(1).padStart(5)}%`);
  }

  // ── PASS D: the stop-hunt theory — "market makers hunt the stops resting
  // beyond near walls, which is why near-wall entries win." Two falsifiable
  // predictions, both measurable from closed 15m bars already in memory:
  //   D1 MAE: near-wall WINNERS should survive DEEPER adverse excursions
  //      (the stop-flush) than far/no-wall winners. If walls merely mark
  //      "good levels", winner MAE should be flat or shallower nearby.
  //   D2 breach: the wall level should get CROSSED during near-wall trades
  //      (break-and-run for winners; sweep-then-reverse for losers that
  //      breach the wall BEFORE their own stop is hit — the hunt signature).
  //      A wall that simply rejects would show low breach rates.
  {
    const klOf = (tr: BT) => S.get(tr.pair)!.kl;
    const mae = (tr: BT): number => {
      let worst = 0;
      const kl = klOf(tr);
      for (let k = tr.ei; k <= tr.xi; k++) {
        const b = kl[k];
        const adverse = tr.side === "LONG" ? (tr.entry - b.low) / tr.entry : (b.high - tr.entry) / tr.entry;
        if (adverse > worst) worst = adverse;
      }
      return worst / SL_PCT;
    };
    const breached = (tr: BT): boolean => {
      if (!Number.isFinite(tr.lvl)) return false;
      const kl = klOf(tr);
      for (let k = tr.ei; k <= tr.xi; k++) {
        const b = kl[k];
        if (tr.side === "LONG" ? b.high >= tr.lvl : b.low <= tr.lvl) return true;
      }
      return false;
    };
    const breachBeforeStop = (tr: BT): boolean => {
      if (!Number.isFinite(tr.lvl)) return false;
      const kl = klOf(tr);
      const isLong = tr.side === "LONG";
      const stop = isLong ? tr.entry * (1 - SL_PCT) : tr.entry * (1 + SL_PCT);
      for (let k = tr.ei; k <= tr.xi; k++) {
        const b = kl[k];
        if (isLong ? b.high >= tr.lvl : b.low <= tr.lvl) return true;
        if (isLong ? b.low <= stop : b.high >= stop) return false;
      }
      return false;
    };
    const med = (a: number[]) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN; };
    const p90 = (a: number[]) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[Math.floor(0.9 * (b.length - 1))] : NaN; };
    console.log(`\n── PASS D · stop-hunt anatomy${EXT ? " (EXTENDED era)" : ""} ──`);
    const winners = anchor.filter((t) => t.r > 0);
    console.log(`  D1 · winner MAE (max adverse excursion, R) by wall distance — hunt theory: deeper near the wall`);
    for (const [lbl, lo, hi] of [["<0.5%", 0, 0.005], ["0.5–1%", 0.005, 0.01], ["1–2%", 0.01, 0.02], ["2–3%", 0.02, 0.03], ["≥3%", 0.03, 0.999], ["no wall", 0.999, Infinity]] as const) {
      const arr = hi === Infinity ? winners.filter((t) => t.dist >= lo) : winners.filter((t) => t.dist >= lo && t.dist < hi);
      if (!arr.length) { console.log(`    ${lbl.padEnd(8)} 0t`); continue; }
      const maes = arr.map(mae);
      console.log(`    ${lbl.padEnd(8)} ${String(arr.length).padStart(5)}t  med MAE ${med(maes).toFixed(2).padStart(5)}R  p90 ${p90(maes).toFixed(2).padStart(5)}R  net/t ${r3(stats(arr).netPerT)}`);
    }
    console.log(`  D2 · wall BREACH during trade (level crossed at least once) — break-and-run vs rejection`);
    for (const [lbl, lo, hi] of [["<1%", 0, 0.01], ["1–2%", 0.01, 0.02], ["2–3%", 0.02, 0.03]] as const) {
      const near = anchor.filter((t) => Number.isFinite(t.dist) && t.dist >= lo && t.dist < hi);
      const w = near.filter((t) => t.r > 0), l = near.filter((t) => t.r <= 0);
      const pct = (a: BT[]) => (a.length ? (100 * a.filter(breached).length) / a.length : NaN);
      console.log(`    ${lbl.padEnd(8)} winners ${String(w.length).padStart(4)}t breached ${(Number.isFinite(pct(w)) ? pct(w).toFixed(0) : "—").padStart(3)}%  ·  losers ${String(l.length).padStart(4)}t breached ${(Number.isFinite(pct(l)) ? pct(l).toFixed(0) : "—").padStart(3)}%`);
    }
    console.log(`  D2b · near-wall LOSERS that swept THROUGH the wall BEFORE their own stop (hunt signature)`);
    for (const [lbl, lo, hi] of [["<1%", 0, 0.01], ["1–2%", 0.01, 0.02], ["2–3%", 0.02, 0.03]] as const) {
      const l = anchor.filter((t) => t.r <= 0 && Number.isFinite(t.dist) && t.dist >= lo && t.dist < hi);
      const pct = l.length ? (100 * l.filter(breachBeforeStop).length) / l.length : NaN;
      console.log(`    ${lbl.padEnd(8)} losers ${String(l.length).padStart(4)}t sweep-first ${Number.isFinite(pct) ? pct.toFixed(0) : "—"}%`);
    }
  }

  if (!EXT) {
  // ── PASS B: the near-wall grid (the user's hypothesis) ──
  const rows: { c: Cell; s: ReturnType<typeof stats>; nt: number }[] = [];
  for (const th of [0.02, 0.025, 0.03]) {
    for (const lr of [2, 3]) {
      for (const win of [20, 25, 30]) {
        const ts = book({ th, lr, win, mode: "near" });
        rows.push({ c: { th, lr, win, mode: "near" }, s: stats(ts), nt: nullT(ts) });
      }
    }
  }
  console.log(`\n── PASS B · near-wall grid th × lr × win (era) ──`);
  console.log(`th      lr win |    n   |  net R  |  net/t  |   WR   |   DD   | null t | IS/OOS`);
  for (const r of [...rows].sort((a, b) => a.s.maxDD - b.s.maxDD)) {
    const prim = r.c.th === 0.025 && r.c.lr === 2 && r.c.win === 25;
    console.log(`${(r.c.th * 100).toFixed(1)}%   ${String(r.c.lr).padStart(2)} ${String(r.c.win).padStart(3)} | ${String(r.s.n).padStart(5)}t | ${f2(r.s.net).padStart(7)} | ${r.s.netPerT.toFixed(3).padStart(7)}${prim ? "*" : " "} | ${r.s.wr.toFixed(1).padStart(5)}% | ${r.s.maxDD.toFixed(1).padStart(5)}R | ${(Number.isFinite(r.nt) ? r.nt.toFixed(2) : "—").padStart(6)} | ${isOos(book(r.c))}  (Δ ${r.s.netPerT - r0 >= 0 ? "+" : "−"}${Math.abs(r.s.netPerT - r0).toFixed(3)})`);
  }
  const eligible = rows.filter((r) => r.s.net >= 140.0 && r.nt >= 0.90);
  const pick = [...eligible].sort((a, b) => a.s.maxDD - b.s.maxDD)[0];
  console.log(`PRE-REGISTERED RULE: lowest DD among era net ≥ +140.0R & null ≥ +0.90 → ${pick ? `th=${pick.c.th * 100}% lr=${pick.c.lr} win=${pick.c.win} (DD ${pick.s.maxDD.toFixed(1)}R, net ${f2(pick.s.net)}, ${pick.s.n}t)` : "NO ELIGIBLE CELL"}`);

  // ── PASS C: the inverse — "too much room" (overextension) veto ──
  // PASS A found the poison sits where the user's hypothesis doesn't: trades
  // with NO nearby wall (price beyond all recent 1H structure) lose, LONGs
  // worst (−0.216/t, WR 30.8%). Thresholds around the 4.5% bucket boundary
  // where the ALL bucket turns negative; neighbors for stability.
  console.log(`\n── PASS C · inverse veto: LONG with room > th or no wall (overextension) ──`);
  console.log(`th      lr win |    n   |  net R  |  net/t  |   WR   |   DD   | null t | IS/OOS`);
  const invRows: { c: Cell; s: ReturnType<typeof stats>; nt: number }[] = [];
  for (const th of [0.03, 0.035, 0.045, 0.06]) {
    for (const [lr, win] of [[2, 20], [2, 25], [2, 30], [3, 25]] as const) {
      const ts = book({ th, lr, win, mode: "stretch" });
      invRows.push({ c: { th, lr, win, mode: "stretch" }, s: stats(ts), nt: nullT(ts) });
    }
  }
  for (const r of [...invRows].sort((a, b) => b.s.net - a.s.net)) {
    console.log(`${(r.c.th * 100).toFixed(1)}%   ${String(r.c.lr).padStart(2)} ${String(r.c.win).padStart(3)} | ${String(r.s.n).padStart(5)}t | ${f2(r.s.net).padStart(7)} | ${r.s.netPerT.toFixed(3).padStart(7)}  | ${r.s.wr.toFixed(1).padStart(5)}% | ${r.s.maxDD.toFixed(1).padStart(5)}R | ${(Number.isFinite(r.nt) ? r.nt.toFixed(2) : "—").padStart(6)} | ${isOos(book(r.c))}  (Δ ${r.s.netPerT - r0 >= 0 ? "+" : "−"}${Math.abs(r.s.netPerT - r0).toFixed(3)})`);
  }
  const invElig = invRows.filter((r) => r.s.net >= 140.0 && r.nt >= 0.90);
  const invPick = [...invElig].sort((a, b) => a.s.maxDD - b.s.maxDD)[0];
  console.log(`PRE-REGISTERED RULE: lowest DD among era net ≥ +140.0R & null ≥ +0.90 → ${invPick ? `th=${(invPick.c.th * 100).toFixed(1)}% lr=${invPick.c.lr} win=${invPick.c.win} (DD ${invPick.s.maxDD.toFixed(1)}R, net ${f2(invPick.s.net)}, ${invPick.s.n}t)` : "NO ELIGIBLE CELL"}`);

  // ── Vetoed-cohort anatomy (PRIMARY near cell + the inverse pick) ──
  const cohort = (lbl: string, armTs: BT[]) => {
    const keep = new Set(armTs.map((t) => `${t.pair}|${t.t}|${t.side}`));
    const rem = anchor.filter((t) => !keep.has(`${t.pair}|${t.t}|${t.side}`));
    const s = stats(rem);
    console.log(`  ${lbl}: ${s.n}t  ${f2(s.net)}R  (${r3(s.netPerT)}/t)  WR ${s.wr.toFixed(1)}%`);
    for (const sd of ["LONG", "SHORT"] as const) {
      const s2 = stats(rem.filter((t) => t.side === sd));
      console.log(`    ${sd}: ${s2.n}t  ${f2(s2.net)}R  (${r3(s2.netPerT)}/t)  WR ${s2.wr.toFixed(1)}%`);
    }
  };
  console.log(`\n── vetoed cohorts ──`);
  cohort(`PRIMARY near th=2.5% lr=2 win=25`, book({ th: 0.025, lr: 2, win: 25, mode: "near" }));
  if (invPick) cohort(`INVERSE th=${(invPick.c.th * 100).toFixed(1)}% lr=${invPick.c.lr} win=${invPick.c.win}`, book(invPick.c));

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
