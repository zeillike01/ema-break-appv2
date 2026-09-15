/**
 * MAE / MFE LAB — how deep does every trade go against the entry? (2026-09-13)
 *
 * The request: check the MAE and MFE of ALL trades — how deep in R each trade
 * goes against the entry. This is the exit-geometry question the last two labs
 * kept hitting (same trades, opposite sign under different exits): before
 * proposing exit changes, measure the actual path every trade walks.
 *
 * Method — the audited rails, no new ideas:
 *   · shipped stack (flip × 4H EMA75 × advisors × tight-ATR), sequential book,
 *     PIT universe, costs.ts pricing — the parity anchor must reproduce
 *     1,694t/+11.361R (LOCK) and 1,609t/−19.349R (FIXED) to the cent;
 *   · every trade path-traced bar by bar from its entry to its actual exit:
 *       MAE = max adverse excursion  = deepest move AGAINST entry, in R
 *       MFE = max favorable excursion = deepest move IN FAVOR,  in R
 *     (interim MAE within bars that touch both sides counts — same convention
 *     the engine's resolveProxyExit already uses for its mfeR/maeR tags);
 *   · distributions overall and sliced by exit reason, side, and LOCK vs
 *     FIXED — plus the two conditional numbers that decide exit design:
 *       P(final win | MAE ≤ xR) and MFE of trades that never went negative;
 *   · then the counterfactuals the shapes motivate, measured as whole books:
 *       CF1 2R→1.5R target · CF2 breakeven stop after +0.5R · CF3 arm at
 *       +0.5R/lock +0.3R (earlier, tighter ratchet) · CF4 = shipped.
 *
 * Usage: bun run src/lib/run-mae-mfe-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, macdHistogram, PROXY_WARMUP_BARS, proxySignalAt, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const ENTRY_COST_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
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
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const r2 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}` : "  — ");

/** Full bracket + path trace. Returns the trade's R, exit reason, and excursions. */
function tradeTrace(
  kl: Kline[], start: number, side: Side, kind: "lock" | "fixed",
  cfg: { tgt: number; beAfter: number; armAt: number; lockAt: number },
) {
  const isLong = side === "LONG";
  const slDist = kl[start].open * SL_PCT;
  const entry = kl[start].open;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + cfg.armAt * slDist : entry - cfg.armAt * slDist; // arming level
  const tp = isLong ? entry + cfg.tgt * slDist : entry - cfg.tgt * slDist;
  const beLv = isLong ? entry + cfg.beAfter * slDist : entry - cfg.beAfter * slDist;
  const lock = isLong ? entry + cfg.lockAt * slDist : entry - cfg.lockAt * slDist;
  let armed = false, beArmed = false;
  let mae = 0, mfe = 0;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    // excursions first (interim, both sides of the bar counted)
    const fav = (isLong ? b.high - entry : entry - b.low) / slDist;
    const adv = (isLong ? entry - b.low : b.high - entry) / slDist;
    if (fav > mfe) mfe = fav;
    if (adv > mae) mae = adv;
    if (cfg.beAfter > 0 && !beArmed && (isLong ? b.high >= beLv : b.low <= beLv)) beArmed = true;
    // LEVEL PRIORITY: an armed ratchet lock is the tightest protective level
    // (for a long: +0.8R above entry, hit before BE at entry, before −1R stop).
    const level = kind === "lock" && armed ? lock : beArmed ? entry : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = ENTRY_COST_R + STOP_COST_R + fund;
      if (kind === "lock" && armed) return { r: cfg.lockAt - cost, exitIdx: i, why: "LOCK", mae, mfe, cost };
      if (beArmed) return { r: 0 - cost, exitIdx: i, why: "BE", mae, mfe, cost };
      return { r: -1 - cost, exitIdx: i, why: "SL", mae, mfe, cost };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = ENTRY_COST_R + TARGET_COST_R + fund;
      return { r: cfg.tgt - cost, exitIdx: i, why: "TP", mae, mfe, cost };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = kind === "lock" && armed, be2 = beArmed;
  if (kind === "lock" && !armed2) for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  if (cfg.beAfter > 0 && !be2) for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= beLv : b.low <= beLv) { be2 = true; break; } }
  const floor = kind === "lock" && armed2 ? cfg.lockAt : be2 ? 0 : Number.NEGATIVE_INFINITY;
  const gr = Math.max(floor, runR);
  const cost = ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "TIME", mae, mfe, cost };
}

interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; why: string; mae: number; mfe: number }

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ MAE / MFE LAB — path of every executed trade ════════");

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  const advisorStates = (kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const mkLookup = (m: Map<number, StoredAdvisorMetrics>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number) => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));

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
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get(`4h:BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  interface PairCtx { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; closes: number[]; tr: number[]; atr: number[]; atrSma: number[] }
  const ctx = new Map<string, PairCtx>();
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS["15m"];
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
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
    const closes = kl.map((k) => k.close);
    ctx.set(p, { kl, hist: macdHistogram(closes), emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), closes, tr, atr, atrSma });
  }

  interface Sig { pair: string; idx: number; side: Side; t: number }
  const sigs: Sig[] = [];
  for (const [p, c] of ctx) {
    const { kl, hist, emaF, emaS, closes, atr, atrSma } = c;
    let busy = -1, flatFrom = -Infinity;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
      if (!s || !allowed75(p, s.side, t) || !advisorOk(p, s.side, t)) continue;
      if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
      const idx = i + 1;
      if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
      sigs.push({ pair: p, idx, side: s.side, t });
      // sequencing under the SHIPPED (lock, 2R) exit — anchor parity
      const ex = tradeTrace(kl, idx, s.side, "lock", { tgt: 2, beAfter: 0, armAt: 1, lockAt: 0.8 });
      busy = ex.exitIdx;
      flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
    }
  }

  const runBook = (kind: "lock" | "fixed", cfg: { tgt: number; beAfter: number; armAt: number; lockAt: number }): BT[] => {
    const out: BT[] = [];
    for (const s of sigs) {
      const kl = ctx.get(s.pair)!.kl;
      const ex = tradeTrace(kl, s.idx, s.side, kind, cfg);
      out.push({ pair: s.pair, side: s.side, t: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, mae: ex.mae, mfe: ex.mfe });
    }
    return out;
  };

  const SHIPPED = { tgt: 2, beAfter: 0, armAt: 1, lockAt: 0.8 };
  const lockTrades = runBook("lock", SHIPPED);
  const fixedTrades = runBook("fixed", SHIPPED);
  const st = (ts: BT[]) => {
    const n = ts.length || 1;
    const cum = ts.reduce((a, t) => a + t.r, 0);
    const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
    const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
    return { n: ts.length, net: cum, netPerT: cum / n, maxDD: dd, pf: gp / (gl || 1) };
  };
  console.log(`\nPARITY: LOCK ${st(lockTrades).n}t/${r3(st(lockTrades).net)}R (anchor 1694/+11.361) · FIXED ${st(fixedTrades).n}t/${r3(st(fixedTrades).net)}R (anchor 1609/−19.349)`);

  // ── distributions ──
  const q = (arr: number[], p: number) => {
    const s = [...arr].sort((a, b) => a - b);
    if (!s.length) return NaN;
    const i = Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)));
    return s[i];
  };
  const distLine = (label: string, vals: number[]) => {
    if (!vals.length) return;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    console.log(`  ${label.padEnd(30)} n=${String(vals.length).padStart(5)}  mean ${r2(mean)}  p50 ${r2(q(vals, 0.5))}  p75 ${r2(q(vals, 0.75))}  p90 ${r2(q(vals, 0.9))}  p99 ${r2(q(vals, 0.99))}  max ${r2(Math.max(...vals))}`);
  };

  for (const [kind, ts] of [["LOCK (lab)", lockTrades], ["FIXED (live engine)", fixedTrades]] as const) {
    console.log(`\n── ${kind} · MAE (depth against entry, R) ──`);
    distLine("ALL trades · MAE", ts.map((t) => t.mae));
    for (const why of ["SL", "LOCK", "TP", "TIME"] as const) {
      const sub = ts.filter((t) => t.why === why);
      if (sub.length) distLine(`  exited ${why} · MAE`, sub.map((t) => t.mae));
    }
    for (const side of ["LONG", "SHORT"] as const) {
      const sub = ts.filter((t) => t.side === side);
      if (sub.length) distLine(`  ${side} · MAE`, sub.map((t) => t.mae));
    }
    console.log(`  ── MFE (depth in favor, R) ──`);
    distLine("ALL trades · MFE", ts.map((t) => t.mfe));
    for (const why of ["SL", "LOCK", "TP", "TIME"] as const) {
      const sub = ts.filter((t) => t.why === why);
      if (sub.length) distLine(`  exited ${why} · MFE`, sub.map((t) => t.mfe));
    }
    // the conditional structure that decides exit design
    const n = ts.length;
    for (const x of [0.2, 0.4, 0.6, 0.8, 1.0]) {
      const sub = ts.filter((t) => t.mae <= x);
      const wr = sub.length ? (100 * sub.filter((t) => t.r > 0).length) / sub.length : NaN;
      console.log(`  P(win | MAE ≤ ${x.toFixed(1)}R) = ${Number.isFinite(wr) ? wr.toFixed(0) : "—"}%  (n=${sub.length}, ${(100 * sub.length / n).toFixed(0)}% of trades)`);
    }
    const neverNeg = ts.filter((t) => t.mae < 0.05);
    const neverNegWin = neverNeg.filter((t) => t.mfe >= 1);
    console.log(`  never-in-red trades (MAE<0.05R): n=${neverNeg.length} (${(100 * neverNeg.length / n).toFixed(0)}%) · of them reached +1R: ${(100 * neverNegWin.length / (neverNeg.length || 1)).toFixed(0)}%`);
    const gave = ts.filter((t) => t.mfe >= 1 && t.r <= 0);
    console.log(`  reached +1R but still lost/scratch: n=${gave.length} (${(100 * gave.length / n).toFixed(0)}% of all)`);
    const mfeHist = [0.25, 0.5, 0.75, 1.0, 1.5, 2.0].map((x) => ts.filter((t) => t.mfe >= x).length);
    console.log(`  MFE ≥ 0.25/0.5/0.75/1.0/1.5/2.0R: ${mfeHist.map((v) => `${(100 * v / n).toFixed(0)}%`).join(" / ")}`);
    const maeHist = [0.1, 0.2, 0.3, 0.5, 0.8, 1.0].map((x) => ts.filter((t) => t.mae >= x).length);
    console.log(`  MAE ≥ 0.1/0.2/0.3/0.5/0.8/1.0R: ${maeHist.map((v) => `${(100 * v / n).toFixed(0)}%`).join(" / ")}`);
  }

  // ── counterfactual books (whole-era, both exits where relevant) ──
  console.log("\n── COUNTERFACTUALS (whole-era sequential books) ──");
  const rows: { label: string; kind: "lock" | "fixed"; cfg: typeof SHIPPED }[] = [
    { label: "CF4 shipped 2R (LOCK)", kind: "lock", cfg: SHIPPED },
    { label: "CF4 shipped 2R (FIXED)", kind: "fixed", cfg: SHIPPED },
    { label: "CF1 target 1.5R (FIXED)", kind: "fixed", cfg: { tgt: 1.5, beAfter: 0, armAt: 1, lockAt: 0.8 } },
    { label: "CF1 target 1.5R (LOCK)", kind: "lock", cfg: { tgt: 1.5, beAfter: 0, armAt: 1, lockAt: 0.8 } },
    { label: "CF2 BE after +0.5R (FIXED)", kind: "fixed", cfg: { tgt: 2, beAfter: 0.5, armAt: 1, lockAt: 0.8 } },
    { label: "CF3 arm 0.5/lock 0.3 (LOCK)", kind: "lock", cfg: { tgt: 2, beAfter: 0, armAt: 0.5, lockAt: 0.3 } },
  ];
  for (const row of rows) {
    const ts = runBook(row.kind, row.cfg);
    const s = st(ts);
    const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    console.log(
      `  ${row.label.padEnd(30)} ${String(s.n).padStart(5)}t  ${r3(s.net).padStart(8)}R  net/t ${r3(s.netPerT).padStart(8)}  maxDD ${s.maxDD.toFixed(0).padStart(4)}R  PF ${s.pf.toFixed(3)}  OOS ${r3(mp(ts.filter((t) => t.t < IS_START)))}  IS ${r3(mp(ts.filter((t) => t.t >= IS_START)))}`,
    );
  }
  // error bar on the most promising CF (cluster by day)
  const clus = (ts: BT[]) => {
    const byDay = new Map<number, number[]>();
    for (const t of ts) { const d = Math.floor(t.t / 86_400_000); const a = byDay.get(d); if (a) a.push(t.r); else byDay.set(d, [t.r]); }
    const mean = ts.reduce((a, t) => a + t.r, 0) / (ts.length || 1);
    let acc = 0;
    for (const arr of byDay.values()) { const m = arr.reduce((x, y) => x + y, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
    const se = Math.sqrt(acc) / (ts.length || 1);
    return { mean, se, t: se > 0 ? mean / se : 0 };
  };
  for (const row of rows.slice(2)) {
    const ts = runBook(row.kind, row.cfg);
    const c = clus(ts);
    console.log(`  error bar ${row.label}: net/t ${r3(c.mean)} ±${c.se.toFixed(3)} (day-cluster) · t = ${c.t.toFixed(2)}`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
