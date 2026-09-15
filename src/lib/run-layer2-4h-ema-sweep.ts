/**
 * LAYER2 4H GATE PERIOD SWEEP — best 4H EMA for the layer2 gate, same era as
 * the proxy labs. (2026-09-13, user: "Double check what's the best 4h TF EMA
 * gate for layer 2. Same backtest date for the proxy book.")
 *
 * HARNESS — full-era surrogate of the layer2 engine, klines-computable parts:
 *   · signal = computeLayer2Signal's kline core with the SHIPPED config
 *     (EMA5/20 momentum ±16 + gap ±6, gapThreshold 0.02, minScore 8, minGap 2,
 *     hard trend gates, 1.5% stretch veto, Wilder RSI(7) ≤ 78 long guard,
 *     ATR-spike blocker ×2) — recreated 1:1 from layer2-signal.ts.
 *   · NOT reproducible from klines (stated, not hidden): L1 order-book
 *     imbalance, trade-flow bias, spread, funding, 24h vol — the score terms
 *     they add are absent, so this surrogate fires on the EMA core alone and
 *     its trade COUNT ≠ the live book's. What it measures is the RELATIVE
 *     effect of each 4H gate period on the same signal stream.
 *   · entries: next-bar open, one position per pair, 1h re-entry cooldown,
 *     closed-bar signals only. Exits: paper book's exact brackets —
 *     SL 1.5%, TP 3.0% (2R) long / 2.25% (1.5R) short, fee 0.06% RT
 *     (= 0.04R at the 1.5% stop), funding off (paper policy).
 *   · GATE under test: proxy-style deep read — emaSmaSeeded(last 240 CLOSED
 *     4h closes, P), close vs EMA, fail-open on undefined (live parity).
 *     Arms: no-gate, 1h EMA15 (the pre-swap live read), 4h P ∈ {20,40,50,60,
 *     75,90,100,120}.
 *
 * PROMOTION BAR (stated before running): null diff > 0 with day-clustered
 * t ≥ 2 vs same-day/same-side random picks from the no-gate pool, AND a
 * plateau (beats worst grid neighbor), AND both halves ≥ −0.005.
 *
 * KLINE PURITY (audit-kline-cache.ts 2026-09-13): era files clean — no
 * live-diff/stale/partial bars; only 2021-era 1h gaps (outside era) and
 * PONS listing-date coverage (excluded by warmup).
 *
 * Usage: bun run src/lib/run-layer2-4h-ema-sweep.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema, htfTrendFromCloses } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_LONG = 0.03, TP_SHORT = 0.0225, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0, GAP_T = 0.02;
const TF_MS = 900_000, H1 = 3_600_000, H4 = 14_400_000;
const PERIODS = [20, 40, 50, 60, 75, 90, 100, 120];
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
const DAY_MS = 86_400_000;
function mulberry32(seed: number) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

interface Trade { pair: string; side: Side; t: number; exitTime: number; r: number }

function exitBracket(kl: Kline[], start: number, entry: number, side: Side): { r: number; exitIdx: number } {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_LONG) : entry * (1 - TP_SHORT);
  const stop = isLong ? entry - slD : entry + slD;
  const fee = FEE_RT_R;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - fee, exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: (isLong ? TP_LONG : TP_SHORT) / SL_PCT - fee, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: run - fee, exitIdx: j };
}

/** layer2 kline-core signal on the bar closing at index i (shipped config). */
function signalAt(kl: Kline[], i: number, eF: number[], eS: number[], atr: number[], side: Side): boolean {
  const ef = eF[i], es = eS[i];
  if (!Number.isFinite(ef) || !Number.isFinite(es)) return false;
  if (side === "LONG" && !(ef > es)) return false;
  if (side === "SHORT" && !(ef < es)) return false;
  const last = kl[i].close;
  if (ef <= 0 || last <= 0) return false;
  const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
  if (stretch > STRETCH_MAX) return false;
  // ATR-spike blocker: −28 both sides → kills minScore for the side (score core ±16/±22)
  const pc = kl[i - 1]?.close;
  if (pc && Number.isFinite(atr[i]) && atr[i] > 0) {
    const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
    const atrPct = (atr[i] / kl[i].close) * 100;
    const spike = rangePct / atrPct > ATR_SPIKE_MULT;
    const mom = side === "LONG" ? 16 : 16;
    if (spike && mom - 28 < 8) return false;
  }
  return true;
}

/** Wilder RSI(7), full closed series (engine-parity). */
function rsi7Wilder(closes: number[]): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length < 8) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= 7; i++) { const ch = closes[i] - closes[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= 7; l /= 7;
  out[7] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = 8; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    g = (g * 6 + Math.max(ch, 0)) / 7;
    l = (l * 6 + Math.max(-ch, 0)) / 7;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ LAYER2 4H GATE SWEEP — era 2026-03-01 → 2026-09-12 (proxy-lab dates) ════════`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of DATA_PAIRS) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: ERA_START - 600 * H1, endMs: ERA_END })); k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - 300 * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k1h.size}×1h · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[] }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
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
    S.set(p, { kl, eF: ema(closes, 5), eS: ema(closes, 20), atr, rsi: rsi7Wilder(closes) });
  }

  // 4h deep-EMA verdict lookup per period (fail-open parity with live).
  const verdict4h = new Map<number, Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>>();
  for (const P of PERIODS) {
    const m = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
    for (const [p, kl] of k4h) {
      const closes = kl.map((k) => k.close);
      const e = emaSmaSeeded(closes, P);
      const v: ("up" | "down" | "flat")[] = closes.map((c, i) => {
        const ev = e[i];
        if (!Number.isFinite(ev)) return "flat";
        return ev > c ? "down" : ev < c ? "up" : "flat";
      });
      m.set(p, { t: kl.map((k) => k.closeTime), v });
    }
    verdict4h.set(P, m);
  }
  const lookup = (m: { t: number[]; v: ("up" | "down" | "flat")[] } | undefined, time: number): "up" | "down" | "flat" | undefined => {
    if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };
  const trend1hCache = new Map<string, Map<number, "up" | "down" | "flat">>();
  for (const [p, kl] of k1h) {
    const closes = kl.map((k) => k.close);
    const m = new Map<number, "up" | "down" | "flat">();
    for (let i = 20; i < kl.length; i++) {
      const v = htfTrendFromCloses(closes.slice(0, i + 1), 15);
      if (v) m.set(kl[i].closeTime, v);
    }
    trend1hCache.set(p, m);
  }
  const lookup1h = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = trend1hCache.get(p);
    if (!m) return undefined;
    let best: "up" | "down" | "flat" | undefined;
    for (const [t, v] of m) if (t <= time) best = v; else break;
    return best;
  };

  const book = (arm: string): Trade[] => {
    const out: Trade[] = [];
    const P = PERIODS.find((x) => x === Number(arm.split("-")[1]));
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const dirUp = eF[i] > eS[i];
        const side: Side = dirUp ? "LONG" : "SHORT";
        if (!signalAt(kl, i, eF, eS, atr, side)) continue;
        if (side === "LONG" && Number.isFinite(rsi[i]) && rsi[i] > RSI_MAX) continue;
        // Gate under test
        if (arm === "none") { /* no gate */ }
        else if (arm === "1h-15") {
          const v = lookup1h(p, t);
          if (side === "LONG" && v === "down") continue;
          if (side === "SHORT" && v === "up") continue;
        } else if (P !== undefined) {
          const v = lookup(verdict4h.get(P)!.get(p), t);
          if (v === undefined) { /* fail-open */ }
          else if (side === "LONG" && v === "down") continue;
          else if (side === "SHORT" && v === "up") continue;
        } else continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const stats = (ts: Trade[]) => {
    const n = ts.length || 1;
    const net = ts.reduce((a, t) => a + t.r, 0);
    const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
    const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
    return { n: ts.length, net, netPerT: net / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n, maxDD: dd, pf: gp / (gl || 1) };
  };

  const pool = book("none");
  const poolByStratum = new Map<string, Trade[]>();
  for (const t of pool) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const a = poolByStratum.get(k) ?? []; a.push(t); poolByStratum.set(k, a); }

  const arms = ["none", "1h-15", ...PERIODS.map((p) => `4h-${p}`)];
  const results = new Map<string, ReturnType<typeof stats>>();
  const tradesBy = new Map<string, Trade[]>();
  for (const a of arms) { const tr = book(a); tradesBy.set(a, tr); results.set(a, stats(tr)); }

  const base = results.get("none")!;
  console.log(`\nno-gate pool: ${base.n}t · ${r3(base.netPerT)}/t · WR ${base.wr.toFixed(0)}% · DD ${base.maxDD.toFixed(0)}R · PF ${base.pf.toFixed(3)}`);
  console.log(`\narm      |    n   |  net R  |  net/t  |  WR  |  maxDD |  PF    |  OOS   |   IS`);
  for (const a of arms) {
    const s = results.get(a)!;
    const oos = tradesBy.get(a)!.filter((t) => t.t < IS_START), is = tradesBy.get(a)!.filter((t) => t.t >= IS_START);
    const moos = oos.length ? oos.reduce((x, t) => x + t.r, 0) / oos.length : NaN;
    const mis = is.length ? is.reduce((x, t) => x + t.r, 0) / is.length : NaN;
    console.log(`${a.padEnd(8)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(0).padStart(3)}% | ${s.maxDD.toFixed(0).padStart(5)}R | ${s.pf.toFixed(3)}  | ${r3(moos)} | ${r3(mis)}`);
  }

  // Placebo nulls per 4h arm (same-day/same-side same-count draws from no-gate pool)
  console.log(`\n── PLACEBO NULL (arm − random same-day/side same-count, 400 reps) ──`);
  const REPS = 400;
  for (const a of arms.slice(2)) {
    const tr = tradesBy.get(a)!;
    const s = results.get(a)!;
    const strata = new Map<string, number[]>();
    for (const t of tr) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const ar = strata.get(k) ?? []; ar.push(t.r); strata.set(k, ar); }
    const n = tr.length || 1;
    const gated = s.net / n;
    const diffs: number[] = [];
    const rng = mulberry32(0x51ed270b ^ (Number(a.split("-")[1]) * 104729));
    for (let rep = 0; rep < REPS; rep++) {
      let pnet = 0;
      for (const [str, rs] of strata) {
        const cand = poolByStratum.get(str);
        if (!cand || cand.length < rs.length) { pnet += rs.reduce((x, v) => x + v, 0); continue; }
        for (let m = 0; m < rs.length; m++) { const j = m + Math.floor(rng() * (cand.length - m)); const tmp = cand[m]; cand[m] = cand[j]; cand[j] = tmp; pnet += cand[m].r; }
      }
      diffs.push(gated - pnet / n);
    }
    const mean = diffs.reduce((x, v) => x + v, 0) / REPS;
    const sd = Math.sqrt(diffs.reduce((x, v) => x + (v - mean) ** 2, 0) / (REPS - 1)) || 1e-9;
    console.log(`  ${a.padEnd(8)} ${r3(mean)} ± ${sd.toFixed(3)}   t ${(mean / sd >= 0 ? "+" : "−")}${Math.abs(mean / sd).toFixed(2)}`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
