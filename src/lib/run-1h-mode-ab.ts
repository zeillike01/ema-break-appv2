/**
 * 1H-MODE A/B — does the 1H advisor layer need BTC removed too?
 * (2026-09-12, user question: "So no need to add pair in 1hr advisor?")
 *
 * The 1H layer's validated marginal (+37.5R) was measured with the 1H gate in
 * mode "both" — i.e. BTC's 1H verdict was part of the stack. The 4H BTC A/B
 * (run-btc-gate-ab.ts) showed BTC is a net negative on the 4H layer. This lab
 * asks the same question of the 1H layer, and measures it per layer.
 *
 * Method — identical entry catalog + exit sim to the audited sweeps:
 *   - DATA: local kline cache (data/klines) only, no MEXC history.
 *   - ENTRIES: 15m EMA(7/30) trend gate + MACD(12,26,9) histogram flip, computed
 *     once and reused for every combination.
 *   - EXITS: SL 1.5% / TP 3% (2R), fees 0.08R, SL-first, 150-bar max hold.
 *   - 4H LAYER: shipped config (MACD 6/14/10 w1, StochRSI 14/14/3/3 %D, strong 2 /
 *     weak 0.5, age 6, VWAP 3%, RSI 70), thresholds L2/S1.
 *   - 1H LAYER: the WIRED swept config (MACD 6/14/10 w0.5, StochRSI 8/8/3/3 %D,
 *     divergence age 8), thresholds L3.5/S2.5.
 *   - JOIN: newest bar of the layer's own TF with closeTime <= signal closeTime.
 *
 * GRID: 4H mode {both, pair} x 1H mode {off, both, pair, btc} — so the question
 * "should the 1H layer drop BTC, and does that depend on what 4H is doing?" is
 * answered jointly rather than one layer at a time.
 *
 * VALIDATION ANCHOR: 4H=both + 1H=off must reproduce the audited 4H-only book
 * (664t · +115.1R), and 4H=both + 1H=both must reproduce the audited stacked
 * book (≈473t · +152.6R, marginal ≈+37.5R). If those two land, the BTC columns
 * are trustworthy.
 *
 * Usage: bun run src/lib/run-1h-mode-ab.ts   [AB_END_MS=<ms> to pin the tail]
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type AdvisorPairState,
  type StoredAdvisorMetrics,
} from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

const START_MS = Date.parse("2026-09-01T00:00:00.000Z");
const END_MS = Number(process.env.AB_END_MS) || Date.now();

const SL_PCT = Number(process.env.AB_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.AB_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 60;
const ADV_WINDOW = 400;

// ── Layer configs ───────────────────────────────────────────────────────────
// 4H: the shipped live setting.
const CFG_4H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 6,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorMacdWeight: 1,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const TH_4H = { long: 2, short: 1 };

// 1H: the wired swept sweet spot.
const CFG_1H = {
  ...CFG_4H,
  advisorDivergenceAgeBars: 8,
  advisorMacdWeight: 0.5,
  advisorStochRsiRsiPeriod: 8,
  advisorStochRsiStochPeriod: 8,
  advisorTfLabel: "1H",
};
const TH_1H = { long: 3.5, short: 2.5 };

type Mode = "off" | "both" | "pair" | "btc";
const MODES_4H: Mode[] = ["both", "pair"];
const MODES_1H: Mode[] = ["off", "both", "pair", "btc"];

// ── Helpers ─────────────────────────────────────────────────────────────────
function emaSeries(src: number[], period: number): number[] {
  const out = new Array(src.length).fill(NaN);
  if (src.length < period) return out;
  const k = 2 / (period + 1);
  let acc = 0;
  for (let i = 0; i < period; i++) acc += src[i];
  out[period - 1] = acc / period;
  for (let i = period; i < src.length; i++) out[i] = src[i] * k + out[i - 1] * (1 - k);
  return out;
}

function macdHist(closes: number[], f = 12, s = 26, g = 9): number[] {
  const fast = emaSeries(closes, f);
  const slow = emaSeries(closes, s);
  const line = fast.map((v, i) => v - slow[i]);
  const sig = emaSeries(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
  return line.map((v, i) => v - sig[i]);
}

function toStored(s: AdvisorPairState): StoredAdvisorMetrics {
  return {
    longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
    shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
  };
}

function advisorStates(kHtf: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kHtf.length; i++) {
    if (kHtf[i].closeTime < START_MS) continue;
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kHtf.slice(lo, i + 1), cfg);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

function mkLookup(m: Map<number, StoredAdvisorMetrics> | undefined): (t: number) => StoredAdvisorMetrics | undefined {
  const keys = m ? [...m.keys()].sort((a, b) => a - b) : [];
  return (t: number) => {
    if (!m || !keys.length) return undefined;
    let lo = 0, hi = keys.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return idx >= 0 ? m.get(keys[idx]) : undefined;
  };
}

interface Entry { pair: string; side: "LONG" | "SHORT"; closeTime: number; r: number }

function buildEntries(kl: Kline[], pair: string): Entry[] {
  const closes = kl.map((k) => k.close);
  const ema7 = emaSeries(closes, 7);
  const ema30 = emaSeries(closes, 30);
  const hist = macdHist(closes);
  const entries: Entry[] = [];

  const simExit = (start: number, side: "LONG" | "SHORT"): number | null => {
    if (start >= kl.length) return null;
    const e = kl[start].open;
    const sl = side === "LONG" ? e * (1 - SL_PCT) : e * (1 + SL_PCT);
    const tp = side === "LONG" ? e * (1 + TP_PCT) : e * (1 - TP_PCT);
    const tpR = TP_PCT / SL_PCT;
    for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
      const b = kl[i];
      if (side === "LONG" ? b.low <= sl : b.high >= sl) return -1 - FEE_R;
      if (side === "LONG" ? b.high >= tp : b.low <= tp) return tpR - FEE_R;
    }
    const last = kl[Math.min(kl.length, start + MAX_HOLD) - 1].close;
    return ((side === "LONG" ? last - e : e - last) / e) / SL_PCT - FEE_R;
  };

  for (let i = WARMUP; i < kl.length - 1; i++) {
    const b = kl[i];
    if (b.closeTime < START_MS) continue;
    const trendUp = ema7[i] > ema30[i];
    const trendDown = ema7[i] < ema30[i];
    const h0 = hist[i - 1], h1 = hist[i];
    if (!Number.isFinite(h0) || !Number.isFinite(h1)) continue;
    const side = h0 < 0 && h1 >= 0 && trendUp ? "LONG" : h0 > 0 && h1 <= 0 && trendDown ? "SHORT" : null;
    if (!side) continue;
    const r = simExit(i + 1, side);
    if (r == null) continue;
    entries.push({ pair, side, closeTime: b.closeTime, r });
  }
  return entries;
}

interface Book { n: number; wr: number; sumR: number; maxDD: number }

function summarize(taken: Entry[]): Book {
  const n = taken.length;
  const wins = taken.filter((e) => e.r > 0).length;
  const sumR = taken.reduce((a, e) => a + e.r, 0);
  const chrono = [...taken].sort((a, b) => a.closeTime - b.closeTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const e of chrono) {
    cum += e.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return { n, wr: n ? (wins / n) * 100 : NaN, sumR, maxDD };
}

const r0 = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}R`;
const pct = (v: number) => (Number.isNaN(v) ? "  —  " : `${v.toFixed(1)}%`);

// ── Main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const pairs = SEP11_25_SNAPSHOT;
  const t0 = Date.now();
  console.log("════════ 1H LAYER MODE A/B — does the 1H advisor need BTC removed? ════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 16).replace("T", " ")}Z · ${pairs.length} pairs`);
  console.log(`1H config: MACD 6/14/10 w0.5 · StochRSI 8/8/3/3 %D · age 8 · thresholds L${TH_1H.long}/S${TH_1H.short}\n`);

  const toK = (b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]) =>
    b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));

  const WARM_15M_MS = WARMUP * 15 * 60_000;
  const WARM_4H_MS = ADV_WINDOW * 4 * 3600_000;
  const WARM_1H_MS = ADV_WINDOW * 3600_000;

  const k15 = new Map<string, Kline[]>();
  const a4 = new Map<string, Map<number, StoredAdvisorMetrics>>();
  const a1 = new Map<string, Map<number, StoredAdvisorMetrics>>();
  let btc4: Map<number, StoredAdvisorMetrics> | undefined;
  let btc1: Map<number, StoredAdvisorMetrics> | undefined;

  try {
    const b = toK(await getCachedKlines("BTC", "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS }));
    if (b.length >= 130) btc4 = advisorStates(b, CFG_4H);
  } catch { /* fail open */ }
  try {
    const b = toK(await getCachedKlines("BTC", "1h", { startMs: START_MS - WARM_1H_MS, endMs: END_MS }));
    if (b.length >= 130) btc1 = advisorStates(b, CFG_1H);
  } catch { /* fail open */ }

  for (const p of pairs) {
    try {
      const b = await getCachedKlines(p, "15m", { startMs: START_MS - WARM_15M_MS, endMs: END_MS });
      if (b.length >= WARMUP + 10) k15.set(p, toK(b));
    } catch { /* skip */ }
    try {
      const b = await getCachedKlines(p, "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS });
      if (b.length >= 130) a4.set(p, advisorStates(toK(b), CFG_4H));
    } catch { /* fail open */ }
    try {
      const b = await getCachedKlines(p, "1h", { startMs: START_MS - WARM_1H_MS, endMs: END_MS });
      if (b.length >= 130) a1.set(p, advisorStates(toK(b), CFG_1H));
    } catch { /* fail open */ }
  }
  console.log(`loaded: ${k15.size} 15m · ${a4.size} pair-4H · ${a1.size} pair-1H · BTC 4H ${btc4 ? "ok" : "MISSING"} · BTC 1H ${btc1 ? "ok" : "MISSING"} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  const entries: Entry[] = [];
  for (const p of pairs) {
    const kl = k15.get(p);
    if (kl) entries.push(...buildEntries(kl, p));
  }
  const raw = summarize(entries);
  console.log(`entry catalog: ${raw.n} signals · WR ${pct(raw.wr)} · ${r0(raw.sumR)}\n`);

  const p4At = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of a4) p4At.set(p, mkLookup(m));
  const p1At = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of a1) p1At.set(p, mkLookup(m));
  const btc4At = mkLookup(btc4);
  const btc1At = mkLookup(btc1);

  const allowed = (e: Entry, mode: Mode, layer: "4h" | "1h"): boolean => {
    if (mode === "off") return true;
    const th = layer === "4h" ? (e.side === "LONG" ? TH_4H.long : TH_4H.short) : (e.side === "LONG" ? TH_1H.long : TH_1H.short);
    const row = layer === "4h" ? p4At.get(e.pair)?.(e.closeTime) : p1At.get(e.pair)?.(e.closeTime);
    const btc = layer === "4h" ? btc4At(e.closeTime) : btc1At(e.closeTime);
    return advisorVetoForMode(row, btc, e.side, th, mode).status !== "veto";
  };

  const grid: { m4: Mode; m1: Mode; book: Book; only4: Book }[] = [];
  for (const m4 of MODES_4H) {
    const only4 = summarize(entries.filter((e) => allowed(e, m4, "4h")));
    for (const m1 of MODES_1H) {
      const taken = entries.filter((e) => allowed(e, m4, "4h") && allowed(e, m1, "1h"));
      grid.push({ m4, m1, book: summarize(taken), only4 });
    }
  }

  console.log("════════ GRID (rows = 4H mode, cols = 1H mode) ════════");
  console.log("4H mode | 1H mode | taken    WR     sumR    maxDD   | 1H marginal vs that 4H book");
  for (const row of grid) {
    const d = row.book.sumR - row.only4.sumR;
    console.log(
      `${row.m4.padEnd(7)} | ${row.m1.padEnd(7)} | ${String(row.book.n).padStart(5)} ${pct(row.book.wr).padStart(6)} ${r0(row.book.sumR).padStart(8)} ${("−" + row.book.maxDD.toFixed(1) + "R").padStart(8)} | ${r0(d).padStart(8)}  (${row.book.n - row.only4.n >= 0 ? "+" : ""}${row.book.n - row.only4.n}t, ΔmaxDD ${(row.book.maxDD - row.only4.maxDD >= 0 ? "+" : "") + (row.book.maxDD - row.only4.maxDD).toFixed(1)}R)`,
    );
  }

  // ── Anchor validation ──
  const g = (m4: Mode, m1: Mode) => grid.find((x) => x.m4 === m4 && x.m1 === m1)!;
  const anchorA = g("both", "off").book;
  const anchorB = g("both", "both").book;
  const anchorBMarg = anchorB.sumR - g("both", "off").only4.sumR;
  console.log("\n════════ ANCHOR CHECK (vs the audited numbers) ════════");
  console.log(`4H=both + 1H=off  : ${anchorA.n}t · WR ${pct(anchorA.wr)} · ${r0(anchorA.sumR)}   [audited 664t · 41.6% · +115.1R]`);
  console.log(`4H=both + 1H=both : ${anchorB.n}t · WR ${pct(anchorB.wr)} · ${r0(anchorB.sumR)} · marginal ${r0(anchorBMarg)}   [audited ≈473t · 46.7% · +152.6R, marginal +37.5R]`);

  // ── The question: does the 1H layer want BTC? ──
  console.log("\n════════ DOES THE 1H LAYER WANT BTC? (4H fixed at each mode) ════════");
  for (const m4 of MODES_4H) {
    const base = g(m4, "off").only4;
    const off = g(m4, "off").book;
    const both = g(m4, "both").book;
    const pair = g(m4, "pair").book;
    const btc = g(m4, "btc").book;
    console.log(`\n── 4H = ${m4} (its own book: ${base.n}t · ${r0(base.sumR)}) ──`);
    for (const [nm, b] of [["1H off", off], ["1H both", both], ["1H pair (no BTC)", pair], ["1H btc only", btc]] as [string, Book][]) {
      console.log(`  ${nm.padEnd(19)} ${String(b.n).padStart(4)}t · WR ${pct(b.wr)} · ${r0(b.sumR).padStart(8)} · maxDD ${b.maxDD.toFixed(1)}R · marginal ${r0(b.sumR - base.sumR)}`);
    }
    // What BTC's 1H verdict alone blocks on top of a pair-only 1H layer.
    const pairTaken = new Set(entries.filter((e) => allowed(e, m4, "4h") && allowed(e, "pair", "1h")));
    const bothTaken = new Set(entries.filter((e) => allowed(e, m4, "4h") && allowed(e, "both", "1h")));
    const btcAlone = [...pairTaken].filter((e) => !bothTaken.has(e));
    const ba = summarize(btcAlone);
    console.log(`  1H BTC-alone blocks: ${ba.n}t · WR ${pct(ba.wr)} · ${r0(ba.sumR)} → BTC's net value in the 1H layer = ${r0(-ba.sumR)}`);
    for (const side of ["LONG", "SHORT"] as const) {
      const s = summarize(btcAlone.filter((e) => e.side === side));
      if (s.n) console.log(`      ${side}: ${s.n}t · WR ${pct(s.wr)} · ${r0(s.sumR)} → value ${r0(-s.sumR)}`);
    }
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("ab failed:", e); process.exit(1); });
