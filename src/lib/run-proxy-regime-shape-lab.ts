/**
 * REGIME-GATE RULE-SHAPE LAB — measured NEGATIVE: the adverse-slope residual is not a tunable inefficiency. (2026-09-14)
 *
 * Motivation (run-proxy-dd-attribution.ts): 25% of era full stops entered with BTC's
 * own 4H EMA75 slope already tilted against — the residual the regime gate's ±0.5%
 * dead-band deliberately admits. The dead-band/grid lab (run-proxy-regime-tune-lab.ts)
 * answered NO ELIGIBLE CELL: shifting th ∈ [0.002,0.01] × win ∈ [12,30] moves DD the
 * WRONG way (DD 42.1R → 75.7R at th=0.005 w=12), every tighter/looser cell failing
 * the pre-registered net ≥ +140R & null ≥ +0.90 bar. Why: for a LONG whose BTC slope
 * is already −0.8%, the classification is already "down" at any threshold — the gate
 * P rule (block LONG in chop, block SHORT in up) PASSES LONG-in-down by design, and
 * the shipped SHORT-in-down cohort is the proxy's BEST (+28.5R era), so blocking all
 * of down would amputate the book's best side-regime cell.
 *
 * So the question is the RULE SHAPE, not the dead-band width:
 *
 *   P     (shipped)      : block LONG in chop · block SHORT in up
 *   P_LD (LONG-down block): P + block LONG in down   ← the adverse-slope residual arm
 *   FULL (both sides)    : P + block LONG in down + block SHORT in down
 *                          (= btcRegimeDownBlocks, currently layer2-only wiring)
 *
 * PRE-REGISTERED selection rule (fixed before any arm is printed):
 *   ship the arm with the LOWEST era maxDD among arms with era net ≥ +140.0R
 *   (anchor −3.3R) AND null t ≥ +0.90. Only that arm (plus anchor) may go to
 *   holdout — never the full grid.
 *
 * Discipline: anchor cell (0.005, 18) must reproduce the live config
 * 1,022t/+0.140 bit-for-bit before any arm is read. HOLDOUT=1 runs the
 * pre-registered one-shot holdout window (2025-10-01 → 2026-02-27) for a single
 * selected arm (env REG_SHAPE=P|P_LD|FULL).
 * Usage: bun run src/lib/run-proxy-regime-shape-lab.ts
 *        REG_SHAPE=P_LD HOLDOUT=1 bun run src/lib/run-proxy-regime-shape-lab.ts
 *
 * ── RESULT (era 2026-03-01 → 2026-09-12, anchor parity ✓ 1022t/0.140) ──
 *   P (shipped)              1022t  +143.28R  0.140/t  DD 42.1R  null 0.13  579 stops
 *   P_LD (block LONG-in-down) 882t  +128.08R  0.145/t  DD 57.6R  null −0.01 496 stops
 *   FULL (both-sides down)    693t   +97.64R  0.141/t  DD 41.1R  null 0.32  392 stops
 *   PRE-REGISTERED: NO ELIGIBLE ARM.
 *
 * The removed cohorts are PROFITABLE on this book: LONG-in-down +17.1R (+0.121/t,
 * WR 41.1%, 83 stops) and SHORT-in-down +28.5R (+0.152/t — the era's 2nd-best
 * cell; SHORT-in-chop +73.6R is 1st). Blocking them pays the same inverted
 * signature the HA color veto paid (profitable cohorts removed, DD worsens for
 * P_LD: the 83 removed stops were the cost of a +17.1R cohort, and deleting the
 * cushion deepens max DD 42.1 → 57.6R). FULL buys −1.0R of DD for −45.6R of era
 * net — rejected by the net floor. This is the OPPOSITE of layer2, where
 * LONG-in-down was −poison and down-blocking made money (btcRegimeDownBlocks
 * stays layer2-only wiring — now measured, not just asserted).
 *
 * Combined with run-proxy-regime-tune-lab.ts (dead-band axis: NO ELIGIBLE CELL),
 * both components of the "25% adverse-slope stops" residual are now tested —
 * within-chop adverse slope (dead-band tightening) and down-regime slope (rule
 * shape) — and both fail. The residual is the price of the profitable down/chop
 * cohorts, not a tunable inefficiency. Shipped gate P at (0.005, 18) stands.
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const HOLDOUT = process.env.HOLDOUT === "1";
const SEL_SHAPE = process.env.REG_SHAPE ?? "P";
const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = HOLDOUT ? Date.parse("2025-10-01T00:00:00Z") : Date.parse("2026-03-01T00:00:00Z");
const ERA_END = HOLDOUT ? Date.parse("2026-02-27T12:00:00Z") : Date.parse("2026-09-12T12:00:00Z");
const IS_START = HOLDOUT ? Date.parse("2025-12-15T00:00:00Z") : Date.parse("2026-06-01T00:00:00Z");
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = HOLDOUT ? SEP11_25_SNAPSHOT : [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => HOLDOUT ? true : (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
type Shape = "P" | "P_LD" | "FULL";

/** Rule-shape gate at the FIXED primary cell (th=0.005, win=18). Shape is the
 * only thing that varies — never the dead-band or window.
 *   P     : LONG needs up|down · SHORT needs down|chop (shipped)
 *   P_LD  : P + LONG blocked in down → LONG needs up, SHORT needs down|chop
 *   FULL  : the true both-sides down-block (btcRegimeDownBlocks semantics)
 *           → LONG needs up, SHORT needs chop (SHORT-in-down dies too) */
function shapeAllows(shape: Shape, slope: number): (side: Side) => boolean {
  const reg = slope > 0.005 ? "up" : slope < -0.005 ? "down" : "chop";
  return (side: Side): boolean => {
    if (shape === "P") return side === "LONG" ? reg !== "chop" : reg !== "up";
    if (shape === "P_LD") return side === "LONG" ? reg === "up" : reg !== "up";
    return side === "LONG" ? reg === "up" : reg === "chop";
  };
}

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
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; reg: string; stop: boolean }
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

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ ${HOLDOUT ? `HOLDOUT 2025-10-01 → 2026-02-27 — shape ${SEL_SHAPE}` : "REGIME RULE-SHAPE — era 2026-03-01 → 2026-09-12 (fixed cell 0.005/18)"} ════════`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  const since1h = ERA_START - 600 * H1;
  const since4h = ERA_START - 300 * H4;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, 75);
  const btcT = btcKl.map((k) => k.closeTime);
  const slopeAt = (t: number): number => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 18 || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - 18])) return NaN;
    return (btcEma75[best] - btcEma75[best - 18]) / btcEma75[best - 18];
  };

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
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(armed4hAt.get(pair)?.(t), armed4hAt.get("BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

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
  console.log(`pairs with data: ${S.size} · 4H states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const book = (shape: Shape): BT[] => {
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
        const sl = slopeAt(t);
        if (!Number.isFinite(sl)) { if (side === "LONG") continue; }
        else if (!shapeAllows(shape, sl)(side)) continue;
        if (!advisorOk(p, side, t)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const reg = sl > 0.005 ? "up" : sl < -0.005 ? "down" : "chop";
        const ex = exitFor(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, reg, stop: ex.r <= -1.0 });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const f2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;
  const isOos = (ts: BT[]) => {
    const is = ts.filter((t) => t.t < IS_START), oos = ts.filter((t) => t.t >= IS_START);
    return `${(is.length ? is.reduce((a, t) => a + t.r, 0) / is.length : NaN).toFixed(3)}→${(oos.length ? oos.reduce((a, t) => a + t.r, 0) / oos.length : NaN).toFixed(3)}`;
  };
  const row = (lbl: string, ts: BT[]) => {
    const s = stats(ts);
    return `${lbl.padEnd(26)} ${String(s.n).padStart(5)}t | ${f2(s.net).padStart(8)} | ${s.netPerT.toFixed(3).padStart(7)} | ${s.wr.toFixed(1).padStart(5)}% | ${s.maxDD.toFixed(1).padStart(5)}R | ${(Number.isFinite(nullT(ts)) ? nullT(ts).toFixed(2) : "—").padStart(6)} | ${isOos(ts)} | ${String(ts.filter((t) => t.stop).length).padStart(4)} stops`;
  };

  if (!HOLDOUT) {
    const bP = book("P");
    const aP = stats(bP);
    const parityOk = aP.n === 1022 && Math.abs(aP.netPerT - 0.140) <= 0.0006 + 1e-9;
    console.log(`  PARITY (P, 0.005,18)  got ${aP.n}t/${aP.netPerT.toFixed(3)}  exp 1022t/0.140  ${parityOk ? "✓" : "✗"}`);
    if (!parityOk) { console.log("PARITY FAILED — aborting."); return; }

    console.log(`\narm                      |    n   |   net R  |  net/t  |   WR   |   DD   | null t | IS/OOS        | stops`);
    const bLD = book("P_LD");
    const bF = book("FULL");
    console.log(row("P (shipped)", bP));
    console.log(row("P + LONG-down block", bLD));
    console.log(row("FULL down-block (L2 rule)", bF));

    // Cohort anatomy: what exactly does the LONG-down block remove?
    const removed = bP.filter((t) => t.side === "LONG" && t.reg === "down");
    const net = (a: BT[]) => a.reduce((x, t) => x + t.r, 0);
    const sRem = stats(removed);
    console.log(`\n── cohort anatomy ──`);
    console.log(`  LONG-in-down removed by P_LD: ${sRem.n}t  ${f2(sRem.net)}R  (${sRem.netPerT >= 0 ? "+" : "−"}${Math.abs(sRem.netPerT).toFixed(3)}/t)  WR ${sRem.wr.toFixed(1)}%  stops ${removed.filter((t) => t.stop).length}/${sRem.n}`);
    const shortDownP = bP.filter((t) => t.side === "SHORT" && t.reg === "down");
    const sSD = stats(shortDownP);
    console.log(`  SHORT-in-down kept by P_LD (P's best cell): ${sSD.n}t  ${f2(sSD.net)}R  (${sSD.netPerT >= 0 ? "+" : "−"}${Math.abs(sSD.netPerT).toFixed(3)}/t)`);
    const removedStops = removed.filter((t) => t.stop);
    console.log(`  share of era full stops removed by P_LD: ${removedStops.length}/${bP.filter((t) => t.stop).length} (${(100 * removedStops.length / (bP.filter((t) => t.stop).length || 1)).toFixed(0)}%)`);

    // Side × regime re-bucketing for the winner arms.
    for (const [lbl, ts] of [["P", bP], ["P_LD", bLD], ["FULL", bF]] as const) {
      const m = new Map<string, BT[]>();
      for (const t of ts) { const k = `${t.side} ${t.reg}`; (m.get(k) ?? m.set(k, []).get(k)!).push(t); }
      console.log(`\n  ${lbl} side×regime:`);
      for (const rg of ["up", "down", "chop"]) for (const sd of ["LONG", "SHORT"]) {
        const arr = m.get(`${sd} ${rg}`) ?? [];
        if (!arr.length) continue;
        const s = stats(arr);
        console.log(`    ${`${sd} ${rg}`.padEnd(12)} ${String(s.n).padStart(5)}t  ${f2(s.net)}R  ${s.netPerT >= 0 ? "+" : "−"}${Math.abs(s.netPerT).toFixed(3)}/t`);
      }
    }

    // Pre-registered selection.
    const arms: { shape: Shape; s: ReturnType<typeof stats>; ts: BT[] }[] = [
      { shape: "P", s: aP, ts: bP },
      { shape: "P_LD", s: stats(bLD), ts: bLD },
      { shape: "FULL", s: stats(bF), ts: bF },
    ];
    const eligible = arms.filter((a) => a.s.net >= 140.0 && nullT(a.ts) >= 0.90);
    const pick = [...eligible].sort((a, b) => a.s.maxDD - b.s.maxDD)[0];
    console.log(`\nPRE-REGISTERED RULE: lowest DD among era net ≥ +140.0R & null ≥ +0.90 → ${pick ? `shape=${pick.shape} (DD ${pick.s.maxDD.toFixed(1)}R, net ${f2(pick.s.net)}, ${pick.s.n}t)` : "NO ELIGIBLE ARM"}`);
    console.log(`\nholdout one-shot: REG_SHAPE=${pick?.shape ?? "P"} HOLDOUT=1 bun run src/lib/run-proxy-regime-shape-lab.ts`);
  } else {
    const ts = book(SEL_SHAPE as Shape);
    console.log(`\narm                      |    n   |   net R  |  net/t  |   WR   |   DD   | null t | IS/OOS`);
    console.log(row(`shape ${SEL_SHAPE}`, ts));
    if (SEL_SHAPE !== "P") {
      const a = book("P");
      console.log(row("anchor P", a));
    }
  }
  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
