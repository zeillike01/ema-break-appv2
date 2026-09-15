/**
 * 1H ADVISOR STOCHRSI SWEEP — find the sweet-spot StochRSI for the HOURLY
 * advisor layer. (2026-09-12, follows the MACD sweep's validated methodology:
 * pinned-END disk cache, no-lookahead join, fixed 4H baseline gate, marginal
 * ΔR scoring. All of that survived an independent re-audit on 2026-09-12.)
 *
 * Fixed at the 1H operating point measured by the MACD sweep:
 *   - MACD 6/14/10 @ weight 0.5 (the 1H-only advisor1hMacdWeight)
 *   - 1H thresholds swept around the L3.5/S2.5 sweet spot
 * Everything else (weights 2/0.5, div age 6, VWAP ±3%, pair+BTC "both" mode)
 * matches the shipped config.
 *
 * GRID — 15 settings (14 param sets + 1 kill switch):
 *   - shipped 14/14/3/3 %D as the IN-RUN ANCHOR row (its best ΔR is the bar
 *     every other variant must clear to justify wiring per-side fields)
 *   - %K vs %D read (the 4H lab showed smoothing sensitivity)
 *   - slower/faster RSI periods (8/14/21/28), stoch periods, heavier/lighter
 *     K/D smoothing (2..8) — hourly cadence may want different smoothing
 *   - kill-switch row: StochRSI OFF → detector reads RSI(14) divergence
 *
 * NOTE on advisorRsiExtreme (70): the VWAP-exhaustion gate reads the same
 * oscillator, so changing StochRSI params also moves that gate — the sweep
 * measures the COMBINED effect, exactly what would ship.
 *
 * Usage: bun run src/lib/run-1h-stochrsi-sweep.ts
 *   Env: SWEEP_START_MS / SWEEP_END_MS pin the window, SWEEP_AGE_4H /
 *   SWEEP_AGE_1H override the divergence ages (both default to 6, what this
 *   sweep was written against). RANKING IS AGE-SENSITIVE: at the shipped ages
 *   (4/12) the top in-sample row changes to 28/28 and the shipped 14/14
 *   anchor's own margin drops from +26.0R to +16.1R, so always re-run with
 *   SWEEP_AGE_4H=4 SWEEP_AGE_1H=12 and an out-of-sample window before wiring
 *   anything from a single run (8/8 is the setting that survives all three).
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
const END_MS = Number(process.env.SWEEP_END_MS) || Date.now(); // pin for audits

const SL_PCT = Number(process.env.SWEEP_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.SWEEP_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 60;
const ADV_WINDOW = 400;

// Divergence ages for each layer. Default 6 = the value this sweep was written
// against (so its recorded anchor rows stay reproducible), but OVERRIDABLE:
// the 4H and 1H ages were both later re-tuned to 4 and 12, and the StochRSI
// ranking was never re-checked at the shipped ages. Run with
// SWEEP_AGE_4H=4 SWEEP_AGE_1H=12 to re-derive at the wired operating point.
const DIV_AGE_4H = Number(process.env.SWEEP_AGE_4H) || 6;
const DIV_AGE_1H = Number(process.env.SWEEP_AGE_1H) || 6;

// Fixed advisor knobs (everything EXCEPT StochRSI; MACD at the 1H operating pt).
const BASE_CFG = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 6,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdWeight: 0.5, // 1H-only sweet spot from the MACD sweep
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
};

// ── The grid ────────────────────────────────────────────────────────────────
interface StochVariant {
  label: string;
  enabled: boolean;
  rsi: number;
  stoch: number;
  k: number;
  d: number;
  useD: boolean;
}

const VARIANTS: StochVariant[] = [
  { label: "14/14/3/3 %D (shipped)", enabled: true, rsi: 14, stoch: 14, k: 3, d: 3, useD: true },
  { label: "14/14/3/3 %K", enabled: true, rsi: 14, stoch: 14, k: 3, d: 3, useD: false },
  { label: "14/14/5/3 %D", enabled: true, rsi: 14, stoch: 14, k: 5, d: 3, useD: true },
  { label: "14/14/5/5 %D", enabled: true, rsi: 14, stoch: 14, k: 5, d: 5, useD: true },
  { label: "14/14/8/5 %D", enabled: true, rsi: 14, stoch: 14, k: 8, d: 5, useD: true },
  { label: "14/14/3/5 %D", enabled: true, rsi: 14, stoch: 14, k: 3, d: 5, useD: true },
  { label: "14/14/2/2 %D", enabled: true, rsi: 14, stoch: 14, k: 2, d: 2, useD: true },
  { label: "21/21/3/3 %D", enabled: true, rsi: 21, stoch: 21, k: 3, d: 3, useD: true },
  { label: "21/14/5/5 %D", enabled: true, rsi: 21, stoch: 14, k: 5, d: 5, useD: true },
  { label: "21/21/8/8 %D", enabled: true, rsi: 21, stoch: 21, k: 8, d: 8, useD: true },
  { label: "8/8/3/3 %D", enabled: true, rsi: 8, stoch: 8, k: 3, d: 3, useD: true },
  { label: "8/8/5/3 %D", enabled: true, rsi: 8, stoch: 8, k: 5, d: 3, useD: true },
  { label: "7/7/3/3 %D", enabled: true, rsi: 7, stoch: 7, k: 3, d: 3, useD: true },
  { label: "28/28/5/5 %D", enabled: true, rsi: 28, stoch: 28, k: 5, d: 5, useD: true },
  { label: "OFF → RSI(14) (kill switch)", enabled: false, rsi: 14, stoch: 14, k: 3, d: 3, useD: true },
];

const THRESHOLDS: { long: number; short: number }[] = [
  { long: 3.5, short: 2.5 }, // MACD-sweep consensus
  { long: 3.25, short: 2.25 },
  { long: 3.75, short: 2.5 },
  { long: 3.5, short: 2.75 },
  { long: 4, short: 2.5 },
  { long: 3, short: 2 },
];

// ── Indicator helpers (identical to the MACD sweep) ─────────────────────────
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
function advisorStates1h(kHtf: Kline[], cfg: typeof BASE_CFG & { advisorStochRsiEnabled: boolean; advisorStochRsiRsiPeriod: number; advisorStochRsiStochPeriod: number; advisorStochRsiKSmooth: number; advisorStochRsiDSmooth: number; advisorStochRsiUseD: boolean }): Map<number, StoredAdvisorMetrics> {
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
  side: "LONG" | "SHORT";
  closeTime: number;
  r: number; // realized R if taken (exit sim from next bar open)
}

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

// ── Main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const pairs = SEP11_25_SNAPSHOT;
  const t0 = Date.now();
  console.log("════════ 1H ADVISOR STOCHRSI SWEEP (disk cache) ════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 10)} · ${pairs.length} pairs · ${VARIANTS.length} settings × ${THRESHOLDS.length} thresholds = ${VARIANTS.length * THRESHOLDS.length} rows`);
  console.log(`fixed: MACD 6/14/10 @ w0.5 · geometry SL ${(SL_PCT * 100).toFixed(1)}%/TP ${(TP_PCT * 100).toFixed(1)}%\n`);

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
    allEntries.push(...buildEntries(kl, p));
  }
  const rawN = allEntries.length;
  const rawR = allEntries.reduce((a, e) => a + e.r, 0);
  const rawWr = (allEntries.filter((e) => e.r > 0).length / Math.max(1, rawN)) * 100;
  console.log(`entry catalog: ${rawN} signals · WR ${rawWr.toFixed(1)}% · ${rawR >= 0 ? "+" : ""}${rawR.toFixed(1)}R (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);

  // ── 4H baseline (fixed, shipped params incl. shipped StochRSI) ──
  const WARM_4H_MS = ADV_WINDOW * 4 * 3600_000;
  const base4hCfg = { ...BASE_CFG, advisorDivergenceAgeBars: DIV_AGE_4H, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true };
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

  // Stateless binary search — no monotonic-cursor lookahead (audited pattern).
  const lookupAt = (m: Map<number, StoredAdvisorMetrics> | undefined, keys: number[], t: number): StoredAdvisorMetrics | undefined => {
    if (!m || !keys.length) return undefined;
    let lo = 0, hi = keys.length - 1, idx = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    return idx >= 0 ? m.get(keys[idx]) : undefined;
  };
  const keys4hBy = new Map<string, number[]>();
  for (const [p, m] of adv4hBy) keys4hBy.set(p, [...m.keys()].sort((a, b) => a - b));
  const btc4hKeys = btc4hAdv ? [...btc4hAdv.keys()].sort((a, b) => a - b) : [];
  const btc4hAt = (t: number) => lookupAt(btc4hAdv, btc4hKeys, t);

  const evalBook = (
    gate: (e: Entry, i: number, pair: string) => boolean,
  ): { taken: number; wr: number; sumR: number; savedR: number; forgoneR: number } => {
    let taken = 0, wins = 0, sumR = 0, savedR = 0, forgoneR = 0;
    for (let i = 0; i < allEntries.length; i++) {
      const e = allEntries[i];
      if (gate(e, i, e.pair)) { taken++; sumR += e.r; if (e.r > 0) wins++; }
      else { if (e.r < 0) savedR += -e.r; else forgoneR += e.r; }
    }
    return { taken, wr: taken ? (wins / taken) * 100 : NaN, sumR, savedR, forgoneR };
  };

  // Baseline: 4H advisor only (L2/S1) — fixed across all variants.
  const th4h = { long: 2, short: 1 };
  const v4Allowed: boolean[] = allEntries.map((e) => {
    const row4 = lookupAt(adv4hBy.get(e.pair), keys4hBy.get(e.pair) ?? [], e.closeTime);
    const v4 = advisorVetoForMode(row4, btc4hAt(e.closeTime), e.side, e.side === "LONG" ? th4h.long : th4h.short, "both");
    return v4.status !== "veto";
  });
  const baseline = evalBook((e, i) => v4Allowed[i]);
  const baseR = baseline.sumR;
  console.log(`baseline (4H advisor L2/S1 only): ${baseline.taken}t · WR ${baseline.wr.toFixed(1)}% · ${baseR >= 0 ? "+" : ""}${baseR.toFixed(1)}R  (raw: ${rawN}t ${rawR >= 0 ? "+" : ""}${rawR.toFixed(1)}R)\n`);

  // ── Variants ──
  const results: {
    label: string; thL: number; thS: number;
    taken: number; wr: number; sumR: number; deltaR: number;
    longVeto: number; shortVeto: number; longWouldWin: number; shortWouldWin: number;
    savedR: number; forgoneR: number;
  }[] = [];

  for (const v of VARIANTS) {
    const cfg = {
      ...BASE_CFG,
      advisorDivergenceAgeBars: DIV_AGE_1H,
      advisorStochRsiEnabled: v.enabled,
      advisorStochRsiRsiPeriod: v.rsi,
      advisorStochRsiStochPeriod: v.stoch,
      advisorStochRsiKSmooth: v.k,
      advisorStochRsiDSmooth: v.d,
      advisorStochRsiUseD: v.useD,
    };
    const btcAdv = btc1hWarm.length >= 130 ? advisorStates1h(btc1hWarm, cfg) : undefined;
    const adv1hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
    for (const p of pairs) {
      const k = k1hWarm.get(p);
      if (k && k.length >= 130) adv1hBy.set(p, advisorStates1h(k, cfg));
    }
    const keys1hBy = new Map<string, number[]>();
    for (const [p, m] of adv1hBy) keys1hBy.set(p, [...m.keys()].sort((a, b) => a - b));
    const btc1hKeys = btcAdv ? [...btcAdv.keys()].sort((a, b) => a - b) : [];

    for (const th of THRESHOLDS) {
      const only1hLong: Entry[] = [];
      const only1hShort: Entry[] = [];
      let only1hSaved = 0, only1hForgone = 0;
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
        label: v.label, thL: th.long, thS: th.short,
        taken: res.taken, wr: res.wr, sumR: res.sumR,
        deltaR: res.sumR - baseR,
        longVeto: only1hLong.length, shortVeto: only1hShort.length,
        longWouldWin, shortWouldWin,
        savedR: only1hSaved, forgoneR: only1hForgone,
      });
    }
    console.log(`[${v.label}] done (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }

  // ── Rank & report ──
  results.sort((a, b) => b.deltaR - a.deltaR);
  console.log("\n════════ TOP 12 (by 1H marginal ΔR over the 4H-only book) ════════");
  console.log("setting                       thL/thS | taken    WR     sumR    ΔR    | 1H-veto L/S  would-win L/S | saved/forgone");
  for (const r of results.slice(0, 12)) {
    const wwL = Number.isNaN(r.longWouldWin) ? "—" : `${r.longWouldWin.toFixed(0)}%`;
    const wwS = Number.isNaN(r.shortWouldWin) ? "—" : `${r.shortWouldWin.toFixed(0)}%`;
    console.log(
      `${r.label.padEnd(28)} L${r.thL}/S${r.thS} | ${String(r.taken).padStart(5)} ${r.wr.toFixed(1).padStart(5)}% ${(r.sumR >= 0 ? "+" : "") + r.sumR.toFixed(1).padStart(7)} ${(r.deltaR >= 0 ? "+" : "") + r.deltaR.toFixed(1).padStart(7)} | ${String(r.longVeto).padStart(4)}/${String(r.shortVeto).padEnd(4)}  ${wwL.padStart(4)}/${wwS.padEnd(4)} | ${r.savedR.toFixed(0)}/${r.forgoneR.toFixed(0)}`,
    );
  }
  console.log("\n════════ BOTTOM 5 ════════");
  for (const r of results.slice(-5)) {
    console.log(
      `${r.label.padEnd(28)} L${r.thL}/S${r.thS} | ${String(r.taken).padStart(5)} ${r.wr.toFixed(1).padStart(5)}% ${(r.sumR >= 0 ? "+" : "") + r.sumR.toFixed(1).padStart(7)} ${(r.deltaR >= 0 ? "+" : "") + r.deltaR.toFixed(1).padStart(7)}`,
    );
  }

  // Best threshold per setting + anchor comparison + verdict.
  console.log("\n════════ BEST PER SETTING (vs shipped anchor) ════════");
  const anchorBest = Math.max(...results.filter((r) => r.label === VARIANTS[0].label).map((r) => r.deltaR));
  let wireCandidate: { label: string; deltaR: number } | null = null;
  for (const v of VARIANTS) {
    const rows = results.filter((r) => r.label === v.label).sort((a, b) => b.deltaR - a.deltaR);
    if (!rows.length) continue;
    const b = rows[0];
    const vs = b.deltaR - anchorBest;
    if (v.label === VARIANTS[0].label) {
      console.log(`${v.label.padEnd(28)} best L${b.thL}/S${b.thS} → ΔR ${(b.deltaR >= 0 ? "+" : "") + b.deltaR.toFixed(1)}  (ANCHOR)`);
      continue;
    }
    const better = vs > 0.5;
    if (better && !wireCandidate) wireCandidate = { label: v.label, deltaR: b.deltaR };
    console.log(`${v.label.padEnd(28)} best L${b.thL}/S${b.thS} → ΔR ${(b.deltaR >= 0 ? "+" : "") + b.deltaR.toFixed(1)}  (${vs >= 0 ? "+" : ""}${vs.toFixed(1)} vs anchor${better ? "  ← BEATS ANCHOR" : ""})`);
  }
  const kill = results.filter((r) => r.label === VARIANTS[VARIANTS.length - 1].label).sort((a, b) => b.deltaR - a.deltaR)[0];
  if (kill) console.log(`\nkill switch (RSI(14) fallback) best ΔR: ${(kill.deltaR >= 0 ? "+" : "") + kill.deltaR.toFixed(1)} (${kill.deltaR - anchorBest >= 0 ? "+" : ""}${(kill.deltaR - anchorBest).toFixed(1)} vs anchor)`);
  console.log(`\nVERDICT: ${wireCandidate ? `WIRE — "${wireCandidate.label}" beats the shipped anchor (best ΔR ${(wireCandidate.deltaR >= 0 ? "+" : "") + wireCandidate.deltaR.toFixed(1)} vs ${(anchorBest >= 0 ? "+" : "") + anchorBest.toFixed(1)})` : "SKIP — no StochRSI setting beats the shipped 14/14/3/3 %D by a meaningful margin"}`);
  console.log(`(4H-only baseline: ${baseline.taken}t · ${baseR >= 0 ? "+" : ""}${baseR.toFixed(1)}R · total elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

main().catch((e) => { console.error("sweep failed:", e); process.exit(1); });
