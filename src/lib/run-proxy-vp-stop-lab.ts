/**
 * PROXY BOOK · VOLUME-PROFILE STOP LAB — pre-registered (2026-09-15)
 *
 * ORIGIN: the JASMY stop-out post-mortem. Measured profile read (72h window):
 * the −1.5% stop sat INSIDE the value area, 0.36% below the POC, with only
 * 5.4% of window volume between stop and POC (63% buy-initiated) — the flush
 * traversed thin air INTO the fat shelf and died at the shelf's top HVN.
 * Hypothesis: the fixed 1.5% stop sometimes points INTO the value area (a
 * rotation stops you out at the shelf) and sometimes points INTO AIR — and
 * the book's per-trade quality differs between those two worlds.
 *
 * PRE-REGISTRATION (fixed before running):
 *   Profile: 288×15m bars (72h) ending at the SIGNAL bar (point-in-time, no
 *   fill leakage — features use the signal CLOSE, not the next-bar open),
 *   96 bins, each bar's volume spread uniformly across its range.
 *   Heavy node = bin ≥ 1.5× mean bin volume. Value = POC.
 *   Features at each era trade:
 *     F1 PRIMARY   towardValue — SHORT: signal close BELOW the POC (the stop
 *                  corridor points UP into value) vs above (points away).
 *                  LONG mirrored (close above POC = toward value).
 *     F2 SECONDARY corridor density ratio — share of profile volume inside
 *                  the entry→stop corridor ÷ the corridor's width share.
 *                  1.0 = profile average. Buckets <0.7 air · 0.7–1.3 · >1.3 heavy.
 *     F3 TERTIARY  shelfInsideRisk — a heavy node exists within the 1.5% risk
 *                  corridor before the stop.
 *     F4 QUATERNARY targetMapped — a heavy node exists within 2R in the
 *                  PROFIT direction (target in mapped volume vs vacuum).
 *   VERDICT RULE: F1 is a candidate only if the toward/away spread ≥ 0.05 R/t
 *   AND the direction holds in BOTH temporal halves (Mar→Jun 6, Jun 6→Sep 12).
 *   Otherwise: NULL — recorded, not shipped. No threshold is tuned post hoc.
 *
 * RAILS: byte-identical to the audited era engine (MACD 15/26/11 flip +
 * EMA7/30 state, 4H EMA75 gate, tight-ATR, BTC regime, 4H pair+BTC advisors
 * th 2/1, 1H BTC advisor th 3.5/2.5, SL 1.5%/TP 2R, 150-bar max hold, costs).
 * PARITY GATE: must reproduce 1,022t / +0.140 exactly before any bucket is
 * read — otherwise the lab prints the miss and refuses to report.
 *
 * Usage: bun run src/lib/run-proxy-vp-stop-lab.ts
 * 12-MONTH UPDATE (run-proxy-vp-longera-lab.ts): SHORT F1 FAILED out-of-sample
 * on the Sep-2025→Mar-2026 fresh window — the CANDIDATE above was
 * window-specific and is killed. See the long-era lab header for verdicts.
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
const ERA_START = Date.parse("2026-03-01T00:00:00Z");
const ERA_END = Date.parse("2026-09-12T12:00:00Z");
const HALF_T = Date.parse("2026-06-06T00:00:00Z");
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
// VP pre-registration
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
const universeAt = (p: string, t: number) => (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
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

/** The pre-registered profile features at signal index i (uses kl[i].close —
 * point-in-time; the fill on the next bar's open is never read). */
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
  // F1 — toward value
  const towardValue = isLong ? entry > poc : entry < poc;
  // F2 — corridor density ratio
  const stop = isLong ? entry * (1 - SL_PCT) : entry * (1 + SL_PCT);
  const cA = Math.min(entry, stop), cB = Math.max(entry, stop);
  let corr = 0;
  for (let j = binOf(cA); j <= binOf(cB); j++) corr += tot[j];
  const density = (corr / total) / Math.max((cB - cA) / (hi - lo), 1e-9);
  // F3/F4 — first heavy node walking risk / profit direction (R units)
  const rPerBin = step / (entry * SL_PCT); // R per bin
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
  console.log(`════════ PROXY VP-STOP LAB — pre-registered · era ${new Date(ERA_START).toISOString().slice(0, 10)} → ${new Date(ERA_END).toISOString().slice(0, 10)} ════════`);

  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  const since1h = ERA_START - (ADV_WINDOW + 60) * H1;
  const since4h = ERA_START - 300 * H4;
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
    const from = ERA_START - (WARMUP + 60) * TF_MS;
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

  // PARITY GATE
  const net = book.reduce((a, t) => a + t.r, 0);
  const npt = net / (book.length || 1);
  const parityOk = book.length === 1022 && Math.abs(npt - 0.140) <= 0.0006 + 1e-9;
  console.log(`\nPARITY anchor got ${book.length}t/${npt.toFixed(3)} expected 1022t/0.140 ${parityOk ? "✓" : "✗ — VP buckets below are NOT trustworthy"}`);
  if (!parityOk) return;

  const stat = (ts: BT[]) => {
    const n = ts.length || 1;
    const s = ts.reduce((a, t) => a + t.r, 0);
    return { n: ts.length, net: s, npt: s / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n };
  };
  const row = (lbl: string, ts: BT[]) => {
    const s = stat(ts);
    console.log(`  ${lbl.padEnd(36)} ${String(s.n).padStart(5)}t  ${r2(s.npt).padStart(7)}/t  net ${r2(s.net).padStart(8)}R  WR ${s.wr.toFixed(1).padStart(5)}%`);
    return s;
  };

  const withVp = book.filter((t) => t.vp !== null) as (BT & { vp: VpFeat })[];
  console.log(`\nVP coverage: ${withVp.length}/${book.length} trades had a full 72h window (${book.length - withVp.length} excluded)`);

  const halves = (lbl: string, f: (t: BT & { vp: VpFeat }) => boolean) => {
    const all = withVp.filter(f);
    const h1 = all.filter((t) => t.t < HALF_T), h2 = all.filter((t) => t.t >= HALF_T);
    const s = row(lbl, all);
    row(`    ↳ half 1 (< Jun 06)`, h1);
    row(`    ↳ half 2 (≥ Jun 06)`, h2);
    return s;
  };

  console.log(`\n── F1 PRIMARY · stop corridor vs the 72h POC (toward value = risk points INTO the value area) ──`);
  halves(`SHORT toward value (close < POC)`, (t) => t.side === "SHORT" && t.vp.towardValue);
  halves(`SHORT away (close ≥ POC)`, (t) => t.side === "SHORT" && !t.vp.towardValue);
  halves(`LONG toward value (close > POC)`, (t) => t.side === "LONG" && t.vp.towardValue);
  halves(`LONG away (close ≤ POC)`, (t) => t.side === "LONG" && !t.vp.towardValue);

  console.log(`\n── F2 SECONDARY · corridor density ratio (<0.7 air · 0.7–1.3 average · >1.3 heavy) ──`);
  halves(`density < 0.7 (corridor in air)`, (t) => t.vp.density < 0.7);
  halves(`density 0.7–1.3`, (t) => t.vp.density >= 0.7 && t.vp.density <= 1.3);
  halves(`density > 1.3 (corridor heavy)`, (t) => t.vp.density > 1.3);

  console.log(`\n── F3 TERTIARY · heavy shelf (≥1.5× mean bin) inside the 1.5% risk corridor ──`);
  halves(`shelf INSIDE risk corridor`, (t) => t.vp.shelfInside);
  halves(`no shelf in risk corridor`, (t) => !t.vp.shelfInside);

  console.log(`\n── F4 QUATERNARY · profit direction mapped (heavy node within 2R toward TP) ──`);
  halves(`target side MAPPED (shelf ≤ 2R)`, (t) => t.vp.targetMapped);
  halves(`target side VACUUM`, (t) => !t.vp.targetMapped);

  // ── verdict per the pre-registered rule (no post-hoc tuning) ──
  const shortToward = stat(withVp.filter((t) => t.side === "SHORT" && t.vp.towardValue));
  const shortAway = stat(withVp.filter((t) => t.side === "SHORT" && !t.vp.towardValue));
  const longToward = stat(withVp.filter((t) => t.side === "LONG" && t.vp.towardValue));
  const longAway = stat(withVp.filter((t) => t.side === "LONG" && !t.vp.towardValue));
  const h1s = withVp.filter((t) => t.t < HALF_T), h2s = withVp.filter((t) => t.t >= HALF_T);
  const dir = (h: (BT & { vp: VpFeat })[], toward: boolean, side: Side) => {
    const a = stat(h.filter((t) => t.side === side && t.vp.towardValue === toward)).npt;
    const b = stat(h.filter((t) => t.side === side && t.vp.towardValue !== toward)).npt;
    return toward ? a - b : b - a; // spread in the toward-vs-away direction
  };
  const shortSpread = shortToward.npt - shortAway.npt;
  const longSpread = longToward.npt - longAway.npt;
  const shortConsistent = dir(h1s, true, "SHORT") > 0 === dir(h2s, true, "SHORT") > 0;
  const longConsistent = dir(h1s, false, "LONG") > 0 === dir(h2s, false, "LONG") > 0;
  console.log(`\n═══ PRE-REGISTERED VERDICT ═══`);
  console.log(`  SHORT toward−away spread ${r2(shortSpread)}/t (|Δ| ≥ 0.05? ${Math.abs(shortSpread) >= 0.05}) · halves consistent? ${shortConsistent}`);
  console.log(`  LONG  toward−away spread ${r2(longSpread)}/t (|Δ| ≥ 0.05? ${Math.abs(longSpread) >= 0.05}) · halves consistent? ${longConsistent}`);
  const shortCandidate = Math.abs(shortSpread) >= 0.05 && shortConsistent;
  const longCandidate = Math.abs(longSpread) >= 0.05 && longConsistent;
  console.log(`  → SHORT F1: ${shortCandidate ? "CANDIDATE (passes pre-registered bar — neighborhood + null next)" : "NULL (recorded, not shipped)"}`);
  console.log(`  → LONG  F1: ${longCandidate ? "CANDIDATE (passes pre-registered bar — neighborhood + null next)" : "NULL (recorded, not shipped)"}`);
  console.log(`  (F2–F4 are descriptive splits only — they generate hypotheses, they are not shipped from this lab.)`);

  // ── EXPLORATORY cross-tab (post-hoc, NOT part of the pre-registered verdict):
  // is F3 (shelf-in-corridor) independent of F1 (toward-value)? Decides whether
  // a corridor-cleanliness gate adds anything beyond a POC-side gate. ──
  if (process.env.XTAB === "1") {
    console.log(`\n── EXPLORATORY F1×F3 cross-tab (post-hoc; generates hypotheses only) ──`);
    for (const side of ["SHORT", "LONG"] as const) {
      for (const tv of [true, false]) {
        for (const sh of [true, false]) {
          const cell = withVp.filter((t) => t.side === side && t.vp.towardValue === tv && t.vp.shelfInside === sh);
          const lbl = `${side} ${tv ? "toward" : "away"} + ${sh ? "shelf-IN" : "clean"}`;
          row(`  ${lbl}`, cell);
        }
      }
    }
  }
}

await main();
