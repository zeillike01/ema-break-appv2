/**
 * PROXY BOOK · VP-STOP LONG-ERA LAB — the 6-month study extended to ~12
 * months (2026-09-15). Answers: does the volume-profile confluence value
 * HOLD over a longer period?
 *
 * WINDOW: trades 2025-09-20 → 2026-09-12 (11.8 months). The kline cache's
 * 15m depth starts 2025-09-17; WARMUP=200 consumes the first 2 days.
 *   · 2025-09-20 → 2026-03-01  FRESH WINDOW — true out-of-sample for every
 *     prior proxy study (all of them start 2026-03-01). This doubles as the
 *     holdout the toward-value candidate owes.
 *   · 2026-03-01 → 2026-09-12  SHIPPED ERA — internal consistency check:
 *     this segment must reproduce the audited anchor (1,022t / +0.140 npt,
 *     tolerance ±0.003 for float-path drift from the longer indicator
 *     warm-up). If it misses, the lab fails closed and reports nothing.
 *
 * UNIVERSE: shipped rails exactly for the shipped era (PRE_0903 → SEP07_20
 * → SEP11_25_SNAPSHOT). For the fresh window (no shipped book existed) the
 * universe is the full DATA_PAIRS union, auto-trimmed by data guards — i.e.
 * what the strategy COULD have traded. Documented caveat: union-selection
 * is mildly survivorship-biased optimistic (pairs that later died are
 * included while they had data; nothing excluded retroactively).
 *
 * PRE-REGISTRATION for the long era (fixed before running; the 6-month lab
 * already passed F1-short at |spread| ≥ 0.05 + both halves):
 *   F1-SHORT holds on 12 months iff overall toward−away spread ≥ +0.05 R/t
 *   AND toward > away in at least 3 of the 4 quarters
 *   (L1 Sep→Dec · L2 Dec→Mar · L3 Mar→Jun · L4 Jun→Sep).
 *   F1-LONG re-tested under the same rule.
 *   F3 (shelf-in-risk-corridor) and the F1×F3 star cell remain EXPLORATORY —
 *   reported with per-quarter signs, never shipped from this run.
 *
 * RAILS: identical to run-proxy-vp-stop-lab.ts (MACD 15/26/11 + EMA7/30,
 * 4H EMA75, tight-ATR, BTC regime, 4H/1H advisors, SL1.5%/TP2R/150-bar cap,
 * costs). VP features identical: 288×15m/96 bins, heavy = ≥1.5× mean bin.
 *
 * Usage: bun run src/lib/run-proxy-vp-longera-lab.ts
 *
 * ── RESULT (run 2026-09-15, consistency gate ✓ 1022t/0.140, long book 1,854t +77.8R) ──
 *   F1-SHORT: FAILS ✗ — spread −0.09/t (toward +0.10 vs away +0.19), 2/4
 *     quarters. OOS fresh window INVERTS the 6-month finding (toward −0.03
 *     vs away +0.25). The 6-month candidate was window-specific. KILLED.
 *   F1-LONG: passes the letter of the rule (+0.20 spread, 3/4 quarters) but
 *     both cells are ≤0 (toward −0.02) — loss-reduction, not edge — and it
 *     contradicts the 6-month null (LONG-away was +0.04 there). Fragile →
 *     recorded as INCONCLUSIVE, not shippable either way.
 *   F3 clean-vs-shelf: direction survives 12 months (+0.20 vs −0.02, 3/4
 *     quarters) but OOS the gap thins to +0.09/t and L2 inverts. Alive,
 *     thin. The shelf-aware-stop idea stays on the bench pending a dedicated
 *     pre-registered design that survives quarters, not halves.
 *   Star cell (SHORT toward + clean): 12m +0.40/t (141t) · OOS +0.19/t (92t)
 *     · quarterly −0.05/+0.62/+0.22/+1.10 — the only VP cell positive OOS.
 *     EXPLORATORY hypothesis for the forward record, never shipped from here.
 *   META (the biggest finding): the ENTIRE book is net-negative in the fresh
 *     window — 832t ≈ −65R (−0.078/t) for Sep 2025→Mar 2026. Every era-tuned
 *     parameter (E10·f3, stretch caps, all gates) inherits this caveat: the
 *     audited edge is so far era-specific, which raises the value of the
 *     forward record over any further backtest tuning.
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { btcRegimeFromKlines, btcRegimeBlocks, BTC_REGIME_MIN_BARS } from "./btc-regime";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

type Side = "LONG" | "SHORT";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const SERIES_START = Date.parse("2025-09-17T00:00:00Z");   // cache 15m depth
const LONG_START = Date.parse("2025-09-20T00:00:00Z");     // first tradeable
const ERA_END = Date.parse("2026-09-12T12:00:00Z");
const SHIPPED_START = Date.parse("2026-03-01T00:00:00Z");
const Q = [Date.parse("2025-12-20T00:00:00Z"), Date.parse("2026-03-01T00:00:00Z"), Date.parse("2026-06-06T00:00:00Z"), Date.parse("2026-09-12T12:00:00Z")];
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const VP_BARS = 288, VP_BINS = 96, HEAVY_MULT = 1.5, TARGET_R = 2.0;
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => (t < SHIPPED_START ? DATA_PAIRS.includes(p) : t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
const r2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;

function atrSeries(kl: Kline[]): { atr: number[]; sma: number[] } {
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
  const sma = new Array<number>(kl.length).fill(NaN);
  for (let i = 19; i < kl.length; i++) {
    let acc = 0, ok = true;
    for (let j = i - 19; j <= i; j++) { const v = atr[j]; if (!Number.isFinite(v)) { ok = false; break; } acc += v; }
    if (ok) sma[i] = acc / 20;
  }
  return { atr, sma };
}

interface VpFeat { towardValue: boolean; density: number; shelfInside: boolean; targetMapped: boolean }

function vpAt(kl: Kline[], i: number, side: Side): VpFeat | null {
  if (i + 1 < VP_BARS) return null;
  const win = kl.slice(i + 1 - VP_BARS, i + 1);
  let lo = Infinity, hi = -Infinity;
  for (const b of win) { if (b.low < lo) lo = b.low; if (b.high > hi) hi = b.high; }
  if (!(hi > lo)) return null;
  const step = (hi - lo) / VP_BINS;
  const tot = new Float64Array(VP_BINS);
  for (const b of win) {
    const i0 = Math.max(0, Math.floor((b.low - lo) / step));
    const i1 = Math.min(VP_BINS - 1, Math.floor((b.high - lo) / step));
    const v = b.volume / (i1 - i0 + 1);
    for (let j = i0; j <= i1; j++) tot[j] += v;
  }
  let total = 0, pocIdx = 0, pocV = -1;
  for (let j = 0; j < VP_BINS; j++) { total += tot[j]; if (tot[j] > pocV) { pocV = tot[j]; pocIdx = j; } }
  if (!(total > 0)) return null;
  const poc = lo + (pocIdx + 0.5) * step;
  const mean = total / VP_BINS;
  const entry = kl[i].close;
  const isLong = side === "LONG";
  const binOf = (x: number) => Math.max(0, Math.min(VP_BINS - 1, Math.floor((x - lo) / step)));
  const towardValue = isLong ? entry > poc : entry < poc;
  const stop = isLong ? entry * (1 - SL_PCT) : entry * (1 + SL_PCT);
  const cA = Math.min(entry, stop), cB = Math.max(entry, stop);
  let corr = 0;
  for (let j = binOf(cA); j <= binOf(cB); j++) corr += tot[j];
  const density = (corr / total) / Math.max((cB - cA) / (hi - lo), 1e-9);
  const rPerBin = step / (entry * SL_PCT);
  const eIdx = binOf(entry);
  const dirRisk = isLong ? -1 : 1, dirProf = isLong ? 1 : -1;
  let shelfInside = false;
  for (let d = 1; d <= Math.floor(1.0 / rPerBin) && d < VP_BINS; d++) {
    const j = eIdx + dirRisk * d;
    if (j < 0 || j >= VP_BINS) break;
    if (tot[j] >= HEAVY_MULT * mean) { shelfInside = true; break; }
  }
  let targetMapped = false;
  for (let d = 1; d <= Math.floor(TARGET_R / rPerBin) && d < VP_BINS; d++) {
    const j = eIdx + dirProf * d;
    if (j < 0 || j >= VP_BINS) break;
    if (tot[j] >= HEAVY_MULT * mean) { targetMapped = true; break; }
  }
  return { towardValue, density, shelfInside, targetMapped };
}

async function main(): Promise<void> {
  console.log(`════════ PROXY VP-STOP LONG-ERA LAB — ${new Date(LONG_START).toISOString().slice(0, 10)} → ${new Date(ERA_END).toISOString().slice(0, 10)} (11.8 months) ════════`);

  const since15 = SERIES_START;
  const since1h = Date.parse("2025-07-01T00:00:00Z");
  const since4h = Date.parse("2025-07-01T00:00:00Z");
  const ke15 = new Map<string, Kline[]>(), ke1h = new Map<string, Kline[]>(), ke4h = new Map<string, Kline[]>();
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) ke15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) ke1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) ke4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${ke15.size}×15m · ${ke1h.size}×1h · ${ke4h.size}×4h`);

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of ke4h) base4h.set(p, advisorStates(kl, CFG_4H));
  const btc1hKl = ke1h.get("BTC")!;
  const base1hBtc = advisorStates(btc1hKl, CFG_1H);
  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => { let lo = 0, hi = keys.length - 1, b = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { b = mid; lo = mid + 1; } else hi = mid - 1; } return b >= 0 ? m.get(keys[b]) : undefined; };
  };
  const armed4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
  const armed4hBtcAt = armed4hAt.get("BTC")!;
  const base1hBtcAt = mkLookup(base1hBtc);

  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of ke4h) {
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

  const btcKl = ke4h.get("BTC")!;
  const btcRegimeAt = (() => {
    const m = new Map<number, ReturnType<typeof btcRegimeFromKlines>>();
    for (let i = BTC_REGIME_MIN_BARS - 2; i < btcKl.length; i++) m.set(btcKl[i].closeTime, btcRegimeFromKlines(btcKl.slice(0, i + 2)));
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number) => { let lo = 0, hi = keys.length - 1, b = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { b = mid; lo = mid + 1; } else hi = mid - 1; } return b >= 0 ? m.get(keys[b]) : undefined; };
  })();

  interface BT { pair: string; side: Side; t: number; r: number; vp: VpFeat | null }
  const exitFor = (kl: Kline[], start: number, entry: number, side: Side) => {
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
  };

  const S = new Map<string, { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[] }>();
  for (const p of DATA_PAIRS) {
    const raw = ke15.get(p); if (!raw) continue;
    const from = SERIES_START;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const { atr, sma } = atrSeries(kl);
    const fA = emaSeeded(closes, 15), sA = emaSeeded(closes, 26);
    const line = fA.map((v, i) => v - sA[i]);
    const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), 11);
    S.set(p, { kl, hist: line.map((v, i) => v - sig[i]), emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma: sma });
  }

  const book: BT[] = [];
  for (const [p, pc] of S) {
    const { kl, hist, emaF, emaS, atr, atrSma } = pc;
    let busy = -1, flatFrom = -Infinity;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < LONG_START || t > ERA_END || !universeAt(p, t)) continue;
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
      const reg = btcRegimeAt(t);
      if (!reg || btcRegimeBlocks(reg.regime, side)) continue;
      const th4 = side === "LONG" ? 2 : 1;
      if (advisorVetoForMode(armed4hAt.get(p)?.(t), armed4hBtcAt(t), side, th4, "both").status === "veto") continue;
      const th1 = side === "LONG" ? 3.5 : 2.5;
      if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") continue;
      const idx = i + 1;
      if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
      const ex = exitFor(kl, idx, kl[idx].open, side);
      book.push({ pair: p, side, t, r: ex.r, vp: vpAt(kl, i, side) });
      busy = ex.exitIdx;
      flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
    }
  }

  // ── consistency check: shipped-era segment must reproduce the anchor ──
  const ship = book.filter((t) => t.t >= SHIPPED_START);
  const shipNet = ship.reduce((a, t) => a + t.r, 0);
  const shipNpt = shipNet / (ship.length || 1);
  const shipOk = ship.length === 1022 && Math.abs(shipNpt - 0.140) <= 0.003 + 1e-9;
  console.log(`\nSHIPPED-ERA consistency: got ${ship.length}t/${shipNpt.toFixed(3)} expected 1022t/0.140 (±0.003 float-path tolerance) ${shipOk ? "✓" : "✗"}`);
  if (!shipOk) { console.log("FAIL-CLOSED: rails drifted — no VP buckets reported."); return; }

  const withVp = book.filter((t) => t.vp !== null) as (BT & { vp: VpFeat })[];
  console.log(`long book: ${book.length}t · net ${r2(book.reduce((a, t) => a + t.r, 0))}R · VP coverage ${withVp.length}/${book.length}`);
  console.log(`fresh window (OOS): ${book.filter((t) => t.t < SHIPPED_START).length}t · shipped era: ${ship.length}t`);

  const stat = (ts: BT[]) => {
    const n = ts.length || 1;
    const s = ts.reduce((a, t) => a + t.r, 0);
    return { n: ts.length, net: s, npt: s / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n };
  };
  const row = (lbl: string, ts: BT[]) => {
    const s = stat(ts);
    console.log(`  ${lbl.padEnd(38)} ${String(s.n).padStart(5)}t  ${r2(s.npt).padStart(7)}/t  net ${r2(s.net).padStart(8)}R  WR ${s.wr.toFixed(1).padStart(5)}%`);
    return s;
  };
  const qOf = (t: number) => (t < Q[0] ? 0 : t < Q[1] ? 1 : t < Q[2] ? 2 : 3);
  const QLBL = ["L1 Sep→Dec", "L2 Dec→Mar", "L3 Mar→Jun", "L4 Jun→Sep"];

  const split = (lbl: string, f: (t: BT & { vp: VpFeat }) => boolean) => {
    const all = withVp.filter(f);
    const s = row(lbl, all);
    const signs: number[] = [];
    for (let qi = 0; qi < 4; qi++) {
      const qs = all.filter((t) => qOf(t.t) === qi);
      const st = stat(qs);
      signs.push(st.n === 0 ? NaN : st.npt);
      row(`    ↳ ${QLBL[qi]}`, qs);
    }
    return { s, signs };
  };

  console.log(`\n── F1 · toward value vs away (pre-registered: spread ≥ +0.05/t AND ≥3/4 quarters) ──`);
  const shortT = split(`SHORT toward value`, (t) => t.side === "SHORT" && t.vp.towardValue);
  const shortA = split(`SHORT away`, (t) => t.side === "SHORT" && !t.vp.towardValue);
  const longT = split(`LONG toward value`, (t) => t.side === "LONG" && t.vp.towardValue);
  const longA = split(`LONG away`, (t) => t.side === "LONG" && !t.vp.towardValue);

  const quartersWon = (signs: number[], positive: boolean) => signs.filter((v) => Number.isFinite(v) && (positive ? v > 0 : v < 0)).length;
  const shortSpread = shortT.s.npt - shortA.s.npt;
  const longSpread = longT.s.npt - longA.s.npt;
  const shortQ = quartersWon(shortT.signs.map((v, i) => v - shortA.signs[i]), true);
  const longQ = quartersWon(longT.signs.map((v, i) => v - longA.signs[i]), true);
  console.log(`\n═══ PRE-REGISTERED VERDICT (12-month rule) ═══`);
  console.log(`  SHORT: spread ${r2(shortSpread)}/t (need ≥ +0.05) · toward>away in ${shortQ}/4 quarters (need ≥3) → ${shortSpread >= 0.05 && shortQ >= 3 ? "HOLDS ✓" : "FAILS ✗"}`);
  console.log(`  LONG : spread ${r2(longSpread)}/t (need ≥ +0.05) · toward>away in ${longQ}/4 quarters (need ≥3) → ${longSpread >= 0.05 && longQ >= 3 ? "HOLDS ✓" : "FAILS ✗"}`);

  console.log(`\n── EXPLORATORY · shelf in the 1.5% risk corridor (never shipped from this run) ──`);
  split(`shelf INSIDE risk corridor`, (t) => t.vp.shelfInside);
  split(`clean corridor`, (t) => !t.vp.shelfInside);

  console.log(`\n── EXPLORATORY · F1×F3 star cells with quarterly signs ──`);
  const star = split(`SHORT toward + clean corridor`, (t) => t.side === "SHORT" && t.vp.towardValue && !t.vp.shelfInside);
  split(`SHORT toward + shelf-IN`, (t) => t.side === "SHORT" && t.vp.towardValue && t.vp.shelfInside);
  split(`LONG toward + clean corridor`, (t) => t.side === "LONG" && t.vp.towardValue && !t.vp.shelfInside);
  split(`LONG toward + shelf-IN`, (t) => t.side === "LONG" && t.vp.towardValue && t.vp.shelfInside);

  console.log(`\n── EXPLORATORY · fresh-window (OOS) read of the two leads ──`);
  row(`F1 SHORT toward (OOS only)`, withVp.filter((t) => t.t < SHIPPED_START && t.side === "SHORT" && t.vp.towardValue));
  row(`F1 SHORT away   (OOS only)`, withVp.filter((t) => t.t < SHIPPED_START && t.side === "SHORT" && !t.vp.towardValue));
  row(`F3 clean corridor (OOS only)`, withVp.filter((t) => t.t < SHIPPED_START && !t.vp.shelfInside));
  row(`F3 shelf-IN       (OOS only)`, withVp.filter((t) => t.t < SHIPPED_START && t.vp.shelfInside));
  row(`star SHORT toward+clean (OOS)`, withVp.filter((t) => t.t < SHIPPED_START && t.side === "SHORT" && t.vp.towardValue && !t.vp.shelfInside));
  console.log(`  star cell quarterly signs: ${star.signs.map((v, i) => `${QLBL[i].slice(0, 2)} ${Number.isFinite(v) ? r2(v) : "n/a"}`).join(" · ")}`);
}

await main();
