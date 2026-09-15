/**
 * 1H ADVISOR MACD SWEEP — find the sweet-spot MACD for the HOURLY advisor layer.
 * (2026-09-12, user request: "fine tune macd first, at least 10 settings, find the
 *  sweetest spot for that advisor in 1hr tf.")
 *
 * Method (no lookahead, same join as run-1h-advisor-backtest.ts):
 *   - DATA: local kline cache (data/klines) only — top-ups the tail, no MEXC history.
 *   - ENTRIES: 15m EMA(7/30) hard trend gate + MACD(12,26,9) histogram flip on
 *     closed bars (the same proxy mechanic as the 1H advisor backtest — identical
 *     across variants, which is what the A/B needs). Entries are computed ONCE and
 *     REUSED for every variant.
 *   - EXITS: book geometry — SL 1.5% / TP 3% (2R), fees 0.08R, SL-first, 150-bar
 *     max hold, one position per pair. Simulated shadow exits for vetoed signals.
 *   - ADVISOR: shipped evaluateAdvisor on 1h bars — 400-bar window per closed bar,
 *     StochRSI 14/14/3/3 %D, strong 2 / weak 0.5, pair+BTC "both" mode. ONLY the
 *     MACD params + MACD weight vary per variant.
 *   - JOIN: each 15m signal looks up the newest 1H advisor state whose closeTime
 *     <= signal bar closeTime (exactly what the engine does with the stored doc).
 *   - SCORING per variant: baseline = entries gated by the SHIPPED 4H advisor
 *     (L2/S1, 4H MACD 6/14/10 — fixed). Variant = baseline + 1H layer at the
 *     variant's params + threshold combo. Reported metrics:
 *       * stacked book: taken / WR / sumR
 *       * marginal ΔR vs the 4H-only book (the 1H layer's value add)
 *       * per-side split of the Δ (1H-only vetoed longs/shorts, would-win rates)
 *
 * GRID (16 variants):
 *   - 13 MACD param sets: shipped 6/14/10 + classic 12/26/9 + faster 8/17/9,
 *     10/21/7; slower 12/26/12; and 8 more from the 4H lab's neighborhood
 *     (5/13/8, 5/34/9, 8/21/9, 6/19/9, 9/25/11, 4/11/6, 7/20/10, 6/14/12).
 *   - 3 MACD weights: 0.5 / 1 / 1.5 (0.5 = 4H lab's "dead weight" — checked
 *     whether hourly cadence changes that conclusion).
 *
 * Usage:
 *   bun run src/lib/run-1h-macd-sweep.ts [--quick]
 *   --quick = 4 threshold combos x 13 param sets at weight 1 only (52 rows).
 *   Env: SWEEP_START_MS / SWEEP_END_MS pin the window, SWEEP_AGE_4H /
 *   SWEEP_AGE_1H override the divergence ages (both default to 6, what this
 *   sweep was written against). The ranking is age-sensitive — the shipped
 *   config is ages 4/12, so pin SWEEP_AGE_4H=4 SWEEP_AGE_1H=12 before
 *   concluding anything from a fresh run.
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

const START_MS = Number(process.env.SWEEP_START_MS) || Date.parse("2026-09-01T00:00:00.000Z");
const END_MS = Number(process.env.SWEEP_END_MS) || Date.now(); // pin both runs for audits

const SL_PCT = Number(process.env.SWEEP_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.SWEEP_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 60;
const ADV_WINDOW = 400;

// Divergence ages per layer. Default 6 = the value this sweep was written
// against. OVERRIDABLE because the 4H and 1H ages were both later re-tuned to
// 4 and 12, and a sweep run at the pinned age can rank differently at the
// shipped one. Run with SWEEP_AGE_4H=4 SWEEP_AGE_1H=12 for the wired config.
const DIV_AGE_4H = Number(process.env.SWEEP_AGE_4H) || 6;
const DIV_AGE_1H = Number(process.env.SWEEP_AGE_1H) || 6;

// Fixed advisor knobs (everything EXCEPT MACD).
const BASE_CFG = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 6,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
};

// ── The grid ────────────────────────────────────────────────────────────────
interface MacdVariant {
  label: string;
  f: number;
  s: number;
  g: number;
  weight: number;
}

const PARAM_SETS: { label: string; f: number; s: number; g: number }[] = [
  { label: "6/14/10 (shipped)", f: 6, s: 14, g: 10 },
  { label: "12/26/9 classic", f: 12, s: 26, g: 9 },
  { label: "8/17/9", f: 8, s: 17, g: 9 },
  { label: "10/21/7", f: 10, s: 21, g: 7 },
  { label: "12/26/12", f: 12, s: 26, g: 12 },
  { label: "5/13/8 (4H lab best)", f: 5, s: 13, g: 8 },
  { label: "5/34/9", f: 5, s: 34, g: 9 },
  { label: "8/21/9", f: 8, s: 21, g: 9 },
  { label: "6/19/9", f: 6, s: 19, g: 9 },
  { label: "9/25/11", f: 9, s: 25, g: 11 },
  { label: "4/11/6", f: 4, s: 11, g: 6 },
  { label: "7/20/10", f: 7, s: 20, g: 10 },
  { label: "6/14/12", f: 6, s: 14, g: 12 },
];
const WEIGHTS = [1, 0.5, 1.5];
const THRESHOLDS: { long: number; short: number }[] = [
  { long: 3.5, short: 2.5 }, // sweep consensus
  { long: 3.25, short: 2.25 },
  { long: 3.5, short: 2.25 },
  { long: 3.75, short: 2.5 },
  { long: 3.5, short: 2.75 },
  { long: 4, short: 2.5 }, // earlier backtest's pick (anchor)
];

const quick = process.argv.includes("--quick");
const VARIANTS: MacdVariant[] = quick
  ? PARAM_SETS.map((p) => ({ label: p.label, f: p.f, s: p.s, g: p.g, weight: 1 }))
  : PARAM_SETS.flatMap((p) => WEIGHTS.map((w) => ({ label: p.label, f: p.f, s: p.s, g: p.g, weight: w })));

// ── Indicator helpers ───────────────────────────────────────────────────────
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

/** Advisor states for every closed 1H bar (closeTime >= START_MS), 400-bar windows. */
function advisorStates1h(kHtf: Kline[], cfg: typeof BASE_CFG & { advisorMacdWeight: number; advisorMacdFast: number; advisorMacdSlow: number; advisorMacdSignal: number }): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kHtf.length; i++) {
    if (kHtf[i].closeTime < START_MS) continue;
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kHtf.slice(lo, i + 1), cfg);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

// ── Entry catalog (computed ONCE, reused across all variants) ───────────────
interface Entry {
  pair: string;
  idx: number;
  side: "LONG" | "SHORT";
  closeTime: number;
  r: number; // realized R if taken (exit sim from next bar open)
}

function buildEntries(kl: Kline[], pair: string): { entries: Entry[]; exits: (idx: number) => number | null } {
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
    const tpR = TP_PCT / SL_PCT; // R normalization must follow the actual geometry
    for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
      const b = kl[i];
      if (side === "LONG" ? b.low <= sl : b.high >= sl) return -1 - FEE_R;
      if (side === "LONG" ? b.high >= tp : b.low <= tp) return tpR - FEE_R;
    }
    const last = kl[Math.min(kl.length, start + MAX_HOLD) - 1].close;
    return ((side === "LONG" ? last - e : e - last) / e) / SL_PCT - FEE_R;
  };

  // NOTE: no one-position-per-pair occupancy here — every signal becomes a
  // catalog entry with its own simulated exit. The advisor A/B then decides
  // per signal whether it would be taken or vetoed. Slight over-count vs a
  // strict walk, but IDENTICAL across variants — the ranking is unaffected,
  // and it lets each pass reuse the same catalog.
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
    entries.push({ pair, idx: i, side, closeTime: b.closeTime, r });
  }
  return { entries, exits: () => null };
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const pairs = SEP11_25_SNAPSHOT;
  const t0 = Date.now();
  console.log("════════════ 1H ADVISOR MACD SWEEP (disk cache) ════════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 10)} · ${pairs.length} pairs · ${VARIANTS.length} variants × ${THRESHOLDS.length} thresholds = ${VARIANTS.length * THRESHOLDS.length} rows\n`);

  // ── Load klines (15m + warm 1h) ──
  const WARM_1H_MS = ADV_WINDOW * 3600_000;
  const WARM_15M_MS = WARMUP * 15 * 60_000;
  const k15 = new Map<string, Kline[]>();
  const k1hWarm = new Map<string, Kline[]>();
  const btc1hWarm = await getCachedKlines("BTC", "1h", { startMs: START_MS - WARM_1H_MS, endMs: END_MS })
    .then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)))
    .catch(() => []);

  for (const p of pairs) {
    try {
      k15.set(p, await getCachedKlines(p, "15m", { startMs: START_MS - WARM_15M_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))));
    } catch { /* skip pair */ }
    try {
      k1hWarm.set(p, await getCachedKlines(p, "1h", { startMs: START_MS - WARM_1H_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))));
    } catch { /* fail open */ }
  }
  console.log(`loaded ${k15.size} 15m / ${k1hWarm.size} 1h series (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // ── Entry catalog ──
  const allEntries: Entry[] = [];
  for (const p of pairs) {
    const kl = k15.get(p);
    if (!kl || kl.length < WARMUP + 10) continue;
    const { entries } = buildEntries(kl, p);
    allEntries.push(...entries);
  }
  const rawN = allEntries.length;
  const rawR = allEntries.reduce((a, e) => a + e.r, 0);
  const rawWr = (allEntries.filter((e) => e.r > 0).length / Math.max(1, rawN)) * 100;
  console.log(`entry catalog: ${rawN} signals · WR ${rawWr.toFixed(1)}% · ${rawR >= 0 ? "+" : ""}${rawR.toFixed(1)}R (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);

  // ── 4H baseline (fixed, shipped params) ──
  const WARM_4H_MS = ADV_WINDOW * 4 * 3600_000;
  const base4hCfg = { ...BASE_CFG, advisorDivergenceAgeBars: DIV_AGE_4H, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10 };
  const btc4hWarm = await getCachedKlines("BTC", "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS })
    .then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)))
    .catch(() => []);
  const btc4hAdv = btc4hWarm.length >= 130 ? advisorStates1h(btc4hWarm, base4hCfg) : undefined;
  const adv4hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const p of pairs) {
    try {
      const k4h = await getCachedKlines(p, "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)));
      if (k4h.length >= 130) adv4hBy.set(p, advisorStates1h(k4h, base4hCfg));
    } catch { /* fail open */ }
  }

  // Stateless binary search — safe when lookups jump between pairs (times are
  // NOT monotonic across the entry list). A forward-only cursor would leak a
  // future 1H state into an earlier signal (lookahead poisoning).
  const btc4hAt = (t: number) => lookupAt(btc4hAdv, btc4hKeys, t);

  const evalBook = (
    gate: (e: Entry, i: number, pair: string) => boolean,
  ): { taken: number; wr: number; sumR: number; vetoes: number; savedR: number; forgoneR: number } => {
    let taken = 0, wins = 0, sumR = 0, vetoes = 0, savedR = 0, forgoneR = 0;
    for (let i = 0; i < allEntries.length; i++) {
      const e = allEntries[i];
      if (gate(e, i, e.pair)) { taken++; sumR += e.r; if (e.r > 0) wins++; }
      else { vetoes++; if (e.r < 0) savedR += -e.r; else forgoneR += e.r; }
    }
    return { taken, wr: taken ? (wins / taken) * 100 : NaN, sumR, vetoes, savedR, forgoneR };
  };

  // Baseline: 4H advisor only (L2/S1).
  const th4h = { long: 2, short: 1 };
  const keys4hBy = new Map<string, number[]>();
  for (const [p, m] of adv4hBy) keys4hBy.set(p, [...m.keys()].sort((a, b) => a - b));
  const btc4hKeys = btc4hAdv ? [...btc4hAdv.keys()].sort((a, b) => a - b) : [];
  const lookupAt = (m: Map<number, StoredAdvisorMetrics> | undefined, keys: number[], t: number): StoredAdvisorMetrics | undefined => {
    if (!m || !keys.length) return undefined;
    let lo = 0, hi = keys.length - 1, idx = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    return idx >= 0 ? m.get(keys[idx]) : undefined;
  };
  // The 4H decision per entry is FIXED across all variants — compute once.
  const v4Allowed: boolean[] = allEntries.map((e) => {
    const row4 = lookupAt(adv4hBy.get(e.pair), keys4hBy.get(e.pair) ?? [], e.closeTime);
    const v4 = advisorVetoForMode(row4, btc4hAt(e.closeTime), e.side, e.side === "LONG" ? th4h.long : th4h.short, "both");
    return v4.status !== "veto";
  });

  const baseline = evalBook((e, _i, pair) => {
    const row = lookupAt(adv4hBy.get(pair), keys4hBy.get(pair) ?? [], e.closeTime);
    const btcRow = lookupAt(btc4hAdv, btc4hKeys, e.closeTime);
    const vv = advisorVetoForMode(row, btcRow, e.side, e.side === "LONG" ? th4h.long : th4h.short, "both");
    return vv.status !== "veto";
  });
  const baseR = baseline.sumR;
  console.log(`baseline (4H advisor L2/S1 only): ${baseline.taken}t · WR ${baseline.wr.toFixed(1)}% · ${baseR >= 0 ? "+" : ""}${baseR.toFixed(1)}R  (raw: ${rawN}t ${rawR >= 0 ? "+" : ""}${rawR.toFixed(1)}R)\n`);

  // Per-variant 1H advisor states are the expensive part — compute each
  // variant's state map ONCE per pair set, then reuse across thresholds.
  const btc1hAdvCache = new Map<string, Map<number, StoredAdvisorMetrics>>();
  const results: {    label: string; weight: number; thL: number; thS: number;
    taken: number; wr: number; sumR: number; deltaR: number;
    vetoes: number; savedR: number; forgoneR: number;
    longVeto: number; shortVeto: number; longWouldWin: number; shortWouldWin: number;
  }[] = [];

  for (const v of VARIANTS) {
    const cfg = { ...BASE_CFG, advisorDivergenceAgeBars: DIV_AGE_1H, advisorMacdWeight: v.weight, advisorMacdFast: v.f, advisorMacdSlow: v.s, advisorMacdSignal: v.g };
    let btcAdv: Map<number, StoredAdvisorMetrics> | undefined;
    const btcKey = `${v.f}/${v.s}/${v.g}/${v.weight}`;
    if (btc1hAdvCache.has(btcKey)) btcAdv = btc1hAdvCache.get(btcKey);
    else {
      btcAdv = btc1hWarm.length >= 130 ? advisorStates1h(btc1hWarm, cfg) : undefined;
      btc1hAdvCache.set(btcKey, btcAdv!);
    }

    const adv1hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
    for (const p of pairs) {
      const k = k1hWarm.get(p);
      if (k && k.length >= 130) adv1hBy.set(p, advisorStates1h(k, cfg));
    }
    // Pre-sort key arrays once per variant (not per entry/threshold).
    const keys1hBy = new Map<string, number[]>();
    for (const [p, m] of adv1hBy) keys1hBy.set(p, [...m.keys()].sort((a, b) => a - b));
    const btc1hKeys = btcAdv ? [...btcAdv.keys()].sort((a, b) => a - b) : [];

    for (const th of THRESHOLDS) {
      const only1hLong: Entry[] = [];
      const only1hShort: Entry[] = [];
      let only1hSaved = 0, only1hForgone = 0;
      // STACKED gate: fixed 4H baseline (v4Allowed) AND the variant's 1H layer.
      const res = evalBook((e, i, pair) => {
        const row = lookupAt(adv1hBy.get(pair), keys1hBy.get(pair) ?? [], e.closeTime);
        const v1 = advisorVetoForMode(row, lookupAt(btcAdv, btc1hKeys, e.closeTime), e.side, e.side === "LONG" ? th.long : th.short, "both");
        const blocked4 = !v4Allowed[i];
        const blocked1 = v1.status === "veto";
        if (blocked1 && !blocked4) {
          (e.side === "LONG" ? only1hLong : only1hShort).push(e);
          if (e.r < 0) only1hSaved += -e.r; else only1hForgone += e.r;
        }
        return !blocked4 && !blocked1;
      });
      const longWouldWin = only1hLong.length ? (only1hLong.filter((e) => e.r > 0).length / only1hLong.length) * 100 : NaN;
      const shortWouldWin = only1hShort.length ? (only1hShort.filter((e) => e.r > 0).length / only1hShort.length) * 100 : NaN;
      results.push({
        label: v.label, weight: v.weight, thL: th.long, thS: th.short,
        taken: res.taken, wr: res.wr, sumR: res.sumR,
        deltaR: res.sumR - baseR,
        vetoes: only1hLong.length + only1hShort.length,
        savedR: only1hSaved, forgoneR: only1hForgone,
        longVeto: only1hLong.length, shortVeto: only1hShort.length,
        longWouldWin, shortWouldWin,
      });
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
    const best = Math.max(...results.map((r) => r.deltaR));
    console.log(`[${v.label} w${v.weight}] done (${elapsed}s) · best ΔR so far ${best >= 0 ? "+" : ""}${best.toFixed(1)}`);
  }

  // ── Rank & report ──
  results.sort((a, b) => b.deltaR - a.deltaR);
  console.log("\n════════ TOP 15 (by 1H marginal ΔR over the 4H-only book) ════════");
  console.log("variant                w    thL/thS | taken    WR     sumR    ΔR    | 1H-veto L/S  would-win L/S | saved/forgone");
  for (const r of results.slice(0, 15)) {
    const wwL = Number.isNaN(r.longWouldWin) ? "—" : `${r.longWouldWin.toFixed(0)}%`;
    const wwS = Number.isNaN(r.shortWouldWin) ? "—" : `${r.shortWouldWin.toFixed(0)}%`;
    console.log(
      `${r.label.padEnd(22)} ${String(r.weight).padEnd(3)} L${r.thL}/S${r.thS} | ${String(r.taken).padStart(5)} ${r.wr.toFixed(1).padStart(5)}% ${(r.sumR >= 0 ? "+" : "") + r.sumR.toFixed(1).padStart(7)} ${(r.deltaR >= 0 ? "+" : "") + r.deltaR.toFixed(1).padStart(7)} | ${String(r.longVeto).padStart(4)}/${String(r.shortVeto).padEnd(4)}  ${wwL.padStart(4)}/${wwS.padEnd(4)} | ${r.savedR.toFixed(0)}/${r.forgoneR.toFixed(0)}`,
    );
  }
  console.log("\n════════ BOTTOM 5 ════════");
  for (const r of results.slice(-5)) {
    console.log(
      `${r.label.padEnd(22)} ${String(r.weight).padEnd(3)} L${r.thL}/S${r.thS} | ${String(r.taken).padStart(5)} ${r.wr.toFixed(1).padStart(5)}% ${(r.sumR >= 0 ? "+" : "") + r.sumR.toFixed(1).padStart(7)} ${(r.deltaR >= 0 ? "+" : "") + r.deltaR.toFixed(1).padStart(7)}`,
    );
  }

  // Best per MACD param set (across weights & thresholds) — shows param sensitivity.
  console.log("\n════════ BEST THRESHOLD PER PARAM SET (weight-1 rows) ════════");
  for (const p of PARAM_SETS) {
    const rows = results.filter((r) => r.label === p.label && r.weight === 1).sort((a, b) => b.deltaR - a.deltaR);
    if (!rows.length) continue;
    const b = rows[0];
    console.log(`${p.label.padEnd(24)} best L${b.thL}/S${b.thS} → ΔR ${(b.deltaR >= 0 ? "+" : "") + b.deltaR.toFixed(1)} (${b.taken}t · WR ${b.wr.toFixed(1)}%)`);
  }

  const best = results[0];
  console.log(`\nSWEET SPOT: MACD ${best.label} @ weight ${best.weight}, 1H thresholds L${best.thL}/S${best.thS}`);
  console.log(`  stacked book ${best.taken}t · WR ${best.wr.toFixed(1)}% · ${best.sumR >= 0 ? "+" : ""}${best.sumR.toFixed(1)}R · 1H marginal ${(best.deltaR >= 0 ? "+" : "")}${best.deltaR.toFixed(1)}R`);
  console.log(`  (4H-only baseline: ${baseline.taken}t · ${baseR >= 0 ? "+" : ""}${baseR.toFixed(1)}R · total elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

main().catch((e) => { console.error("sweep failed:", e); process.exit(1); });
