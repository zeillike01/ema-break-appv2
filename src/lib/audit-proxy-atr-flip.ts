/**
 * AUDIT — the "flip": proxy book that trades ONLY when the signal candle's
 * ATR(14) is BELOW its SMA20 (tight volatility). (2026-09-13)
 *
 * Why this exists: the last lab printed the first non-losing whole-era book in
 * the project (1,694t · +11.4R · PF 1.013 · DD 67R) from inverting the cited
 * ATR veto. Before wiring it into the engine, this audit asks every question a
 * skeptical reviewer would, with code that does not share the lab's paths:
 *
 *   1. REPLICA      — rebuild the lab's book exactly; must reproduce 1,694t /
 *                     +11.361R to the cent, else the lab is not deterministic.
 *   2. ENGINE-EMUL  — a SECOND construction: emulate proxyTick's live shape
 *                     (bar-by-bar scan from a simulated watermark, evaluate
 *                     only the just-closed bar, engine occupancy/cooldown
 *                     rules). A different code path; the two books must agree
 *                     in sign and roughly in size.
 *   3. CONCENTRATION— leave-one-out by pair: is +11R one coin? Plus share of
 *                     net from the best pair.
 *   4. SHAPE        — monthly, per-side, per-quarter: sign stability without
 *                     cherry-picking a window.
 *   5. SENSITIVITY  — the rule has three free reads: ATR(14) (audited),
 *                     raw TR, ATR(10). A real effect should not hinge on one.
 *   6. ERROR BAR    — day-clustered SE on the engine book's per-trade R.
 *   7. NO-LOOKAHEAD — the gate reads the SIGNAL candle only (idx-1), the bar
 *                     closed before the entry bar opens. Asserted, not assumed:
 *                     recompute the gate from bars ≤ signal candle only.
 *
 * Promotion bar for wiring: replica == lab, engine-emul same sign, no pair
 * carries the book, majority of months ≥ 0, sensitivity arms same sign,
 * day-cluster |t| of net/t reported honestly either way.
 *
 * Usage: bun run src/lib/audit-proxy-atr-flip.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, macdHistogram, PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS, proxySignalAt } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const ATR_P = 14, ATR_AVG_P = 20;
const ENTRY_COST_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF15 = 15 * 60_000;
const TF_MS_H: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
// BUG FIXED: this file previously shadowed TF_MS as a bare number and then
// indexed it with ["4h"], which returned undefined → NaN fetch start → the
// 4h/1h data silently failed to load → every HTF gate failed open → the
// "replica" ran 4,597 raw flips instead of the lab's 1,694 gated ones. The
// parity check exists precisely to catch this.
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H" };
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p);
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";

/** ATR series + its SMA20, all causal. `period` parameterised for sensitivity. */
function atrReads(kl: Kline[], period: number) {
  const tr = new Array<number>(kl.length).fill(NaN);
  for (let i = 1; i < kl.length; i++) {
    const pc = kl[i - 1].close;
    tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
  }
  const atr = new Array<number>(kl.length).fill(NaN);
  if (kl.length > period) {
    let s = 0;
    for (let i = 1; i <= period; i++) s += tr[i];
    atr[period] = s / period;
    for (let i = period + 1; i < kl.length; i++) atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  }
  const sma = new Array<number>(kl.length).fill(NaN);
  for (let i = 0; i < kl.length; i++) {
    if (i - ATR_AVG_P + 1 < 0) continue;
    let s = 0, ok = true;
    for (let j = i - ATR_AVG_P + 1; j <= i; j++) { const v = atr[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; }
    if (ok) sma[i] = s / ATR_AVG_P;
  }
  const trSma = new Array<number>(kl.length).fill(NaN);
  for (let i = 0; i < kl.length; i++) {
    if (i - ATR_AVG_P + 1 < 0) continue;
    let s = 0, ok = true;
    for (let j = i - ATR_AVG_P + 1; j <= i; j++) { const v = tr[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; }
    if (ok) trSma[i] = s / ATR_AVG_P;
  }
  return { atr, atrSma: sma, tr, trSma };
}

/**
 * The incumbent LOCK exit AND the live engine's FIXED bracket (SL 1R / TP 2R /
 * 150-bar time stop, stop wins ties, NO ratchet — resolveProxyExit semantics,
 * which is what proxyExitTick actually runs). The 2×2 matters: the lab's +11R
 * was priced under the ratchet; the live book exits fixed. Wiring needs both.
 */
function exitFor(kl: Kline[], start: number, entry: number, side: Side, kind: "lock" | "fixed") {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    // LEVEL FIRST — once armed, the stop no longer exists; the ratchet IS the
    // protection. (A previous edit checked the raw stop every bar and stripped
    // the ratchet's floor, collapsing the replica from +11.4R to −274.8R.)
    const level = kind === "lock" && armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = ENTRY_COST_R + STOP_COST_R + fund;
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i, why: kind === "lock" && armed ? "LOCK" : "SL", cost };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = ENTRY_COST_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP", cost };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "TIME", cost };
}

interface BookTrade { pair: string; side: Side; t: number; exitTime: number; r: number; why: string; cost: number }
function stats(ts: BookTrade[]) {
  const n = ts.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN };
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const t of chrono) { cum += t.r; if (cum > peak) peak = cum; if (peak - cum > maxDD) maxDD = peak - cum; }
  const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return { n, wr: (ts.filter((t) => t.r > 0).length / n) * 100, net: cum, netPerT: cum / n, maxDD, pf: gp / (gl || 1) };
}
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "—");
const line = (label: string, s: ReturnType<typeof stats>) =>
  `${label.padEnd(34)}${String(s.n).padStart(5)}  ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "  —"}%  ${r3(s.net).padStart(8)}R  ${r3(s.netPerT).padStart(7)}  ${s.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}`;

async function main() {
  const t0 = Date.now();
  console.log("════════ AUDIT — proxy tight-ATR flip (keep ATR < SMA20) ════════");

  // ── data ──
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS_H["15m"], since1h = ERA_START - 600 * TF_MS_H["1h"], since4h = ERA_START - 300 * TF_MS_H["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  const buildAdv = (src: Map<string, Kline[]>, cfg: typeof CFG_4H, key: string) => {
    for (const [p, kl] of src) {
      const m = new Map<number, StoredAdvisorMetrics>();
      for (let i = 0; i < kl.length; i++) {
        const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
        if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
      }
      const keys = [...m.keys()].sort((a, b) => a - b);
      lookups.set(`${key}:${p}`, (t: number) => {
        let lo = 0, hi = keys.length - 1, best = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
        return best >= 0 ? m.get(keys[best]) : undefined;
      });
    }
  };
  buildAdv(k4h, CFG_4H, "4h");
  buildAdv(k1h, CFG_1H, "1h");
  console.log(`data + advisors in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair); if (!e) return true;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get(`4h:BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  /** Per-pair precompute shared by both constructions. */
  const ctx = new Map<string, { kl: Kline[]; reads: ReturnType<typeof atrReads>; hist: number[]; emaF: number[]; emaS: number[] }>();
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const from = ERA_START - (WARMUP + 60) * TF15;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    ctx.set(p, { kl, reads: atrReads(kl, ATR_P), hist: macdHistogram(closes), emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW) });
  }

  type Gate = (pair: string, iSig: number) => boolean;
  /** The audited gate: signal candle ATR(14) < SMA20(ATR14). NO-LOOKAHEAD: iSig
   *  is the bar BEFORE the entry bar, closed before the entry can exist. */
  const gateAtr14: Gate = (p, iSig) => {
    const r = ctx.get(p)!.reads;
    return Number.isFinite(r.atr[iSig]) && Number.isFinite(r.atrSma[iSig]) && r.atr[iSig] < r.atrSma[iSig];
  };
  const gateTr: Gate = (p, iSig) => {
    const r = ctx.get(p)!.reads;
    return Number.isFinite(r.tr[iSig]) && Number.isFinite(r.trSma[iSig]) && r.tr[iSig] < r.trSma[iSig];
  };
  const r10 = new Map<string, ReturnType<typeof atrReads>>();
  for (const [p, c] of ctx) r10.set(p, atrReads(c.kl, 10));
  const gateAtr10: Gate = (p, iSig) => {
    const r = r10.get(p)!;
    return Number.isFinite(r.atr[iSig]) && Number.isFinite(r.atrSma[iSig]) && r.atr[iSig] < r.atrSma[iSig];
  };

  // ── Construction 1: LAB REPLICA (signal-list, must reproduce the lab) ──
  function replica(gate: Gate, exitKind: "lock" | "fixed" = "lock"): BookTrade[] {
    const trades: BookTrade[] = [];
    for (const [p, c] of ctx) {
      const { kl, hist, emaF, emaS } = c;
      const closes = kl.map((k) => k.close); // hoisted — was O(n²) inside the loop
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!s || !allowed75(p, s.side, t) || !advisorOk(p, s.side, t)) continue;
        if (!gate(p, i)) continue;               // i = signal candle (idx of entry − 1)
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, s.side, exitKind);
        trades.push({ pair: p, side: s.side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, cost: ex.cost });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return trades;
  }

  // ── Construction 2: ENGINE EMULATION (tick loop from a watermark) ──
  // Simulates the live shape: every 15m tick, each eligible pair evaluates ONLY
  // its just-closed bar, gates cheapest-first, enters at the live price (next
  // open), and holds one position per pair with the engine's cooldown.
  function engineEmul(gate: Gate, exitKind: "lock" | "fixed"): BookTrade[] {
    const trades: BookTrade[] = [];
    const diag = { gapFail: 0, sigs: 0, gateFail: 0, entries: 0, exits: 0, stillOpen: 0 };
    const state = new Map<string, { flatFrom: number; open: null | { side: Side; entry: number; startIdx: number; armed: boolean }; checkedIdx: number }>();
    for (const p of DATA_PAIRS) state.set(p, { flatFrom: -Infinity, open: null, checkedIdx: -1 });
    const firstTick = ERA_START + TF15;
    const ticks = Math.floor((ERA_END - firstTick) / TF15);
    // Hoisted per-pair series — the tick loop must not allocate per call.
    const closesByPair = new Map<string, number[]>();
    for (const [p, c] of ctx) closesByPair.set(p, c.kl.map((k) => k.close));
    const firstOpen = new Map<string, number>();
    for (const [p, c] of ctx) firstOpen.set(p, c.kl[0].openTime);
    const seenUntil = new Map<string, number>();
    for (const p of ctx.keys()) seenUntil.set(p, ERA_START - TF15);
    for (let tick = 0; tick < ticks; tick++) {
      const now = firstTick + tick * TF15;
      // Exits: ADVANCE through newly-closed bars with per-trade ratchet state.
      for (const [p, c] of ctx) {
        const st = state.get(p)!;
        if (!st.open) continue;
        const { kl } = c;
        const o = st.open;
        const isLong = o.side === "LONG";
        const slDist = o.entry * SL_PCT;
        const stop = isLong ? o.entry - slDist : o.entry + slDist;
        const touch = isLong ? o.entry + slDist : o.entry - slDist;
        const tp = isLong ? o.entry + 2 * slDist : o.entry - 2 * slDist;
        const lock = isLong ? o.entry + 0.8 * slDist : o.entry - 0.8 * slDist;
        const cap = Math.min(kl.length, o.startIdx + MAX_HOLD);
        for (let i = st.checkedIdx + 1; i < cap; i++) {
          if (kl[i].closeTime > now) break;
          st.checkedIdx = i;
          const fund = (i - o.startIdx + 1) * FUNDING_PER_BAR_R;
          const level = exitKind === "lock" && o.armed ? lock : stop;
          let done: { r: number; why: string; cost: number } | null = null;
          if (isLong ? kl[i].low <= level : kl[i].high >= level) {
            const cost = ENTRY_COST_R + STOP_COST_R + fund;
            done = { r: (exitKind === "lock" && o.armed ? 0.8 : -1) - cost, why: exitKind === "lock" && o.armed ? "LOCK" : "SL", cost };
          } else {
            if (exitKind === "lock" && !o.armed && (isLong ? kl[i].high >= touch : kl[i].low <= touch)) o.armed = true;
            if (isLong ? kl[i].high >= tp : kl[i].low <= tp) {
              const cost = ENTRY_COST_R + TARGET_COST_R + fund;
              done = { r: 2 - cost, why: "TP", cost };
            }
          }
          if (done) {
            trades.push({ pair: p, side: o.side, t: kl[o.startIdx - 1].closeTime, exitTime: kl[i].closeTime, r: done.r, why: done.why, cost: done.cost });
            diag.exits++;
            st.open = null;
            st.flatFrom = kl[i].closeTime + COOLDOWN_MS;
            break;
          }
        }
        // time stop at the cap
        if (st.open && o.startIdx + MAX_HOLD - 1 < kl.length && kl[o.startIdx + MAX_HOLD - 1].closeTime <= now && st.checkedIdx >= o.startIdx + MAX_HOLD - 1) {
          const b = kl[o.startIdx + MAX_HOLD - 1];
          const runR = ((isLong ? b.close - o.entry : o.entry - b.close) / o.entry) / SL_PCT;
          const armedGr = exitKind === "lock" && o.armed ? Math.max(0.8, runR) : runR;
          trades.push({ pair: p, side: o.side, t: kl[o.startIdx - 1].closeTime, exitTime: b.closeTime, r: armedGr - (ENTRY_COST_R + STOP_COST_R + MAX_HOLD * FUNDING_PER_BAR_R), why: "TIME", cost: ENTRY_COST_R + STOP_COST_R + MAX_HOLD * FUNDING_PER_BAR_R });
          diag.exits++;
          st.open = null;
          st.flatFrom = b.closeTime + COOLDOWN_MS;
        }
      }
      // entries: evaluate ONLY the just-closed bar, once (watermark)
      for (const [p, c] of ctx) {
        const st = state.get(p)!;
        if (st.open) continue;
        const { kl, hist, emaF, emaS } = c;
        const iSig = Math.floor((now - firstOpen.get(p)!) / TF15) - 1;
        if (iSig < WARMUP || iSig >= kl.length - 1) continue;
        if (kl[iSig].closeTime !== now) { diag.gapFail++; continue; }
        if ((seenUntil.get(p) ?? 0) >= kl[iSig].closeTime) continue;
        seenUntil.set(p, kl[iSig].closeTime);
        const t = kl[iSig].closeTime;
        if (t < ERA_START || !universeAt(p, t)) continue;
        if (t < st.flatFrom) continue;
        const idx = iSig + 1;
        const s = proxySignalAt(closesByPair.get(p)!, iSig, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!s || !allowed75(p, s.side, t) || !advisorOk(p, s.side, t)) continue;
        diag.sigs++;
        if (!gate(p, iSig)) { diag.gateFail++; continue; }
        diag.entries++;
        st.open = { side: s.side, entry: kl[idx].open, startIdx: idx, armed: false };
        st.checkedIdx = idx - 1;
      }
    }
    console.log(`  emul diag: ${JSON.stringify(diag)}`);
    return trades;
  }

  // ── run everything ──
  console.log("\n── 1. REPLICA (must equal the lab: 1694t · +11.361R · −0.007 lab-printed +0.007) ──");
  const rep = replica(gateAtr14);
  console.log(line("replica tight-ATR · LOCK exit", stats(rep)));
  console.log(line("replica · LOCK vs FIXED exit", stats(replica(gateAtr14, "fixed"))));
  console.log(line("replica · no gate · FIXED exit", stats(replica(() => true, "fixed"))));

  console.log("\n── 2. ENGINE EMULATION (different code path) + the 2×2 with the exit kind ──");
  console.log("  live engine exits with a FIXED bracket (resolveProxyExit, no ratchet); the lab priced the ratchet. Both cells matter for wiring:");
  console.log(line("  emul · tight gate · LOCK exit", stats(engineEmul(gateAtr14, "lock"))));
  console.log(line("  emul · no gate · LOCK exit", stats(engineEmul(() => true, "lock"))));
  console.log(line("  emul · tight gate · FIXED exit", stats(engineEmul(gateAtr14, "fixed"))));
  console.log(line("  emul · no gate · FIXED exit", stats(engineEmul(() => true, "fixed"))));

  console.log("\n── 3. CONCENTRATION · leave-one-out by pair (replica) ──");
  const pairsIn = [...new Set(rep.map((t) => t.pair))];
  const nets = new Map<string, number>();
  for (const p of pairsIn) nets.set(p, rep.filter((t) => t.pair === p).reduce((a, t) => a + t.r, 0));
  const sorted = [...nets.entries()].sort((a, b) => b[1] - a[1]);
  const total = rep.reduce((a, t) => a + t.r, 0);
  console.log(`  total ${r3(total)}R across ${pairsIn.length} pairs · best ${sorted[0]?.[0]} ${r3(sorted[0]?.[1] ?? 0)}R (${((sorted[0]?.[1] ?? 0) / total * 100).toFixed(0)}% of net) · worst ${sorted[sorted.length - 1]?.[0]} ${r3(sorted[sorted.length - 1]?.[1] ?? 0)}R`);
  let worstDrop = 0, worstPair = "";
  for (const p of pairsIn) {
    const net = rep.filter((t) => t.pair !== p).reduce((a, t) => a + t.r, 0);
    if (net < worstDrop) { worstDrop = net; worstPair = p; }
  }
  console.log(`  leave-one-out: book stays above ${r3(worstDrop)}R (worst case drops ${worstPair}) · sign flips? ${worstDrop < 0 ? "YES — fragile" : "no"}`);

  console.log("\n── 4. SHAPE · months, sides, quarters (replica) ──");
  const months = new Map<string, BookTrade[]>();
  for (const t of rep) { const k = new Date(t.t).toISOString().slice(0, 7); const a = months.get(k); if (a) a.push(t); else months.set(k, [t]); }
  let pos = 0, neg = 0;
  for (const k of [...months.keys()].sort()) {
    const s = stats(months.get(k)!);
    if (s.net > 0) pos++; else neg++;
    console.log(`  ${k}  ${String(s.n).padStart(4)}t  ${r3(s.net).padStart(8)}R  ${r3(s.netPerT).padStart(7)}`);
  }
  console.log(`  months: ${pos} positive · ${neg} negative`);
  for (const side of ["LONG", "SHORT"] as const) {
    console.log(line(`  side ${side}`, stats(rep.filter((t) => t.side === side))));
  }
  const q = (lo: string, hi: string) => stats(rep.filter((t) => t.t >= Date.parse(lo) && t.t < Date.parse(hi)));
  console.log(`  quarters: Q1${line("", q("2026-03-01", "2026-04-01"))}`);
  console.log(`            Q2${line("", q("2026-04-01", "2026-05-01"))}`);
  console.log(`            Q3${line("", q("2026-05-01", "2026-06-01"))}`);
  console.log(`            Q4${line("", q("2026-06-01", "2026-07-01"))}`);
  console.log(`            Q5${line("", q("2026-07-01", "2026-08-01"))}`);
  console.log(`            Q6${line("", q("2026-08-01", "2026-09-01"))}`);

  console.log("\n── 5. SENSITIVITY · the rule's three free reads (replica) ──");
  console.log(line("  ATR(14) < SMA20(ATR14) [audit]", stats(replica(gateAtr14))));
  console.log(line("  raw TR < SMA20(TR)", stats(replica(gateTr))));
  console.log(line("  ATR(10) < SMA20(ATR10)", stats(replica(gateAtr10))));

  console.log("\n── 6. ERROR BAR · day-clustered SE on the replica book's per-trade R ──");
  {
    const byDay = new Map<number, number[]>();
    for (const t of rep) {
      const d = Math.floor(t.exitTime / 86_400_000);
      const a = byDay.get(d); if (a) a.push(t.r); else byDay.set(d, [t.r]);
    }
    const mean = rep.reduce((a, t) => a + t.r, 0) / (rep.length || 1);
    let acc = 0;
    for (const arr of byDay.values()) { const m = arr.reduce((x, y) => x + y, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
    const se = Math.sqrt(acc) / (rep.length || 1);
    const t = se > 0 ? mean / se : 0;
    console.log(`  net/t ${r3(mean)} ± ${se.toFixed(3)} (cluster, ${byDay.size} days) · t vs 0 = ${t.toFixed(2)} · |t|>=2 required to call it edge`);
  }

  console.log("\n── 7. NO-LOOKAHEAD assertion ──");
  {
    // Recompute the gate for 200 sampled trades from bars that CLOSE at or
    // before the signal candle. If any disagrees, the gate peeks.
    let checked = 0, bad = 0;
    for (let k = 0; k < rep.length; k += Math.max(1, Math.floor(rep.length / 200))) {
      const tr = rep[k];
      const c = ctx.get(tr.pair)!;
      const iSig = tr.t; // signal candle closeTime
      // bars available "now" (== signal candle close): everything with closeTime <= iSig
      const upto = c.kl.filter((b) => b.closeTime <= iSig);
      if (upto.length < WARMUP) continue;
      const rr = atrReads(upto, ATR_P);
      const last = upto.length - 1;
      const liveOk = Number.isFinite(rr.atr[last]) && Number.isFinite(rr.atrSma[last]) && rr.atr[last] < rr.atrSma[last];
      const seriesIdx = c.kl.findIndex((b) => b.closeTime === iSig);
      const labOk = gateAtr14(tr.pair, seriesIdx);
      checked++;
      if (liveOk !== labOk) bad++;
    }
    console.log(`  gate recomputed from a live-shaped window on ${checked} trades · disagreements ${bad} (must be 0)`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
main().catch((e) => { console.error(e); process.exit(1); });
