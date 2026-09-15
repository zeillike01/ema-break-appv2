/**
 * 1H ADVISOR VWAP-EXHAUSTION SWEEP — sweet spot for advisorVwapExtremePct
 * (3%) and advisorRsiExtreme (70), the two knobs gating the VWAP-exhaustion
 * votes (stretch beyond ±pct vs rolling VWAP + oscillator beyond extreme +
 * CMF disagreement). (2026-09-12, audited methodology.)
 *
 * Fixed at the wired 1H operating point: MACD 6/14/10 @ w0.5, StochRSI 8/8/3/3
 * %D, divergence age 8, weights 2/0.5, pair+BTC "both".
 * Baseline: 4H advisor L2/S1 (live params, fixed). Score: 1H marginal ΔR.
 *
 * NOTE: the exhaust gates read the same oscillator line as the divergence
 * detector (%D by default). The two knobs interact through the AND, hence
 * the 2D grid.
 *
 * GRID: stretch ∈ {2,2.5,3,3.5,4,5,6} × extreme ∈ {60,65,70,75,80} = 35 cells
 * × 6 threshold pairs. Anchor: (3, 70) @ L3.5/S2.5 must reproduce +44.0R.
 *
 * Usage: bun run src/lib/run-1h-vwap-sweep.ts
 *   (env: SWEEP_END_MS pin, SWEEP_SL_PCT/SWEEP_TP_PCT geometry)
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
const END_MS = Number(process.env.SWEEP_END_MS) || Date.now();

const SL_PCT = Number(process.env.SWEEP_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.SWEEP_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 60;
const ADV_WINDOW = 400;

const BASE_CFG = {
  advisorVetoThreshold: 2,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdWeight: 0.5,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 8,
  advisorStochRsiStochPeriod: 8,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
  advisorDivergenceAgeBars: 8, // wired 1H-only age
};

const STRETCHES = [2, 2.5, 3, 3.5, 4, 5, 6];
const EXTREMES = [60, 65, 70, 75, 80];
const THRESHOLDS: { long: number; short: number }[] = [
  { long: 3.5, short: 2.5 }, // current
  { long: 3.5, short: 2 },
  { long: 3, short: 2.5 },
  { long: 3, short: 2 },
  { long: 4, short: 2.5 },
  { long: 4, short: 3 },
];

// ── Identical helpers to the audited sweeps ─────────────────────────────────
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

type SweepCfg = typeof BASE_CFG & { advisorVwapExtremePct: number; advisorRsiExtreme: number };

function statesFor(kHtf: Kline[], cfg: SweepCfg): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kHtf.length; i++) {
    if (kHtf[i].closeTime < START_MS) continue;
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kHtf.slice(lo, i + 1), cfg);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

interface Entry {
  pair: string;
  side: "LONG" | "SHORT";
  closeTime: number;
  r: number;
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

async function main(): Promise<void> {
  const pairs = SEP11_25_SNAPSHOT;
  const t0 = Date.now();
  console.log("════════ 1H ADVISOR VWAP-EXHAUSTION SWEEP (disk cache) ════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 10)} · ${pairs.length} pairs · ${STRETCHES.length * EXTREMES.length} cells × ${THRESHOLDS.length} thresholds`);
  console.log(`fixed: MACD w0.5 · StochRSI 8/8/3/3 %D · age 8 · weights 2/0.5 · geometry SL ${(SL_PCT * 100).toFixed(1)}%/TP ${(TP_PCT * 100).toFixed(1)}%\n`);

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

  const allEntries: Entry[] = [];
  for (const p of pairs) {
    const kl = k15.get(p);
    if (!kl || kl.length < WARMUP + 10) continue;
    allEntries.push(...buildEntries(kl, p));
  }
  const rawN = allEntries.length;
  const rawR = allEntries.reduce((a, e) => a + e.r, 0);
  console.log(`entry catalog: ${rawN} signals · ${rawR >= 0 ? "+" : ""}${rawR.toFixed(1)}R (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);

  // ── 4H baseline (fixed, live params) ──
  const WARM_4H_MS = ADV_WINDOW * 4 * 3600_000;
  const base4hCfg: SweepCfg = {
    ...BASE_CFG,
    advisorMacdWeight: 1,
    advisorStochRsiRsiPeriod: 14,
    advisorStochRsiStochPeriod: 14,
    advisorDivergenceAgeBars: 6,
    advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70,
  };
  const btc4hWarm = await getCachedKlines("BTC", "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS })
    .then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)))
    .catch(() => []);
  const btc4hAdv = btc4hWarm.length >= 130 ? statesFor(btc4hWarm, base4hCfg) : undefined;
  const adv4hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const p of pairs) {
    try {
      const k4h = await getCachedKlines(p, "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)));
      if (k4h.length >= 130) adv4hBy.set(p, statesFor(k4h, base4hCfg));
    } catch { /* fail open */ }
  }

  const lookupAt = (m: Map<number, StoredAdvisorMetrics> | undefined, keys: number[], t: number): StoredAdvisorMetrics | undefined => {
    if (!m || !keys.length) return undefined;
    let lo = 0, hi = keys.length - 1, idx = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    return idx >= 0 ? m.get(keys[idx]) : undefined;
  };
  const keys4hBy = new Map<string, number[]>();
  for (const [p, m] of adv4hBy) keys4hBy.set(p, [...m.keys()].sort((a, b) => a - b));
  const btc4hKeys = btc4hAdv ? [...btc4hAdv.keys()].sort((a, b) => a - b) : [];

  const evalBook = (gate: (e: Entry, i: number) => boolean): { taken: number; wr: number; sumR: number; savedR: number; forgoneR: number } => {
    let taken = 0, wins = 0, sumR = 0, savedR = 0, forgoneR = 0;
    for (let i = 0; i < allEntries.length; i++) {
      const e = allEntries[i];
      if (gate(e, i)) { taken++; sumR += e.r; if (e.r > 0) wins++; }
      else { if (e.r < 0) savedR += -e.r; else forgoneR += e.r; }
    }
    return { taken, wr: taken ? (wins / taken) * 100 : NaN, sumR, savedR, forgoneR };
  };

  const th4h = { long: 2, short: 1 };
  const v4Allowed: boolean[] = allEntries.map((e) => {
    const row4 = lookupAt(adv4hBy.get(e.pair), keys4hBy.get(e.pair) ?? [], e.closeTime);
    const v4 = advisorVetoForMode(row4, lookupAt(btc4hAdv, btc4hKeys, e.closeTime), e.side, e.side === "LONG" ? th4h.long : th4h.short, "both");
    return v4.status !== "veto";
  });
  const baseline = evalBook((e, i) => v4Allowed[i]);
  const baseR = baseline.sumR;
  console.log(`baseline (4H advisor L2/S1, live params): ${baseline.taken}t · WR ${baseline.wr.toFixed(1)}% · ${baseR >= 0 ? "+" : ""}${baseR.toFixed(1)}R  (raw: ${rawN}t ${rawR >= 0 ? "+" : ""}${rawR.toFixed(1)}R)\n`);

  // ── 2D sweep ──
  const results: {
    stretch: number; extreme: number; thL: number; thS: number;
    taken: number; wr: number; sumR: number; deltaR: number;
    longVeto: number; shortVeto: number; savedR: number; forgoneR: number;
  }[] = [];

  for (const stretch of STRETCHES) {
    for (const extreme of EXTREMES) {
      const cfg: SweepCfg = { ...BASE_CFG, advisorVwapExtremePct: stretch, advisorRsiExtreme: extreme };
      const btcAdv = btc1hWarm.length >= 130 ? statesFor(btc1hWarm, cfg) : undefined;
      const adv1hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
      for (const p of pairs) {
        const k = k1hWarm.get(p);
        if (k && k.length >= 130) adv1hBy.set(p, statesFor(k, cfg));
      }
      const keys1hBy = new Map<string, number[]>();
      for (const [p, m] of adv1hBy) keys1hBy.set(p, [...m.keys()].sort((a, b) => a - b));
      const btc1hKeys = btcAdv ? [...btcAdv.keys()].sort((a, b) => a - b) : [];

      for (const th of THRESHOLDS) {
        let oSaved = 0, oForgone = 0, oLong = 0, oShort = 0;
        const res = evalBook((e, i) => {
          const row = lookupAt(adv1hBy.get(e.pair), keys1hBy.get(e.pair) ?? [], e.closeTime);
          const v1 = advisorVetoForMode(row, lookupAt(btcAdv, btc1hKeys, e.closeTime), e.side, e.side === "LONG" ? th.long : th.short, "both");
          const blocked4 = !v4Allowed[i];
          const blocked1 = v1.status === "veto";
          if (blocked1 && !blocked4) {
            if (e.side === "LONG") oLong++; else oShort++;
            if (e.r < 0) oSaved += -e.r; else oForgone += e.r;
          }
          return !blocked4 && !blocked1;
        });
        results.push({
          stretch, extreme, thL: th.long, thS: th.short,
          taken: res.taken, wr: res.wr, sumR: res.sumR,
          deltaR: res.sumR - baseR,
          longVeto: oLong, shortVeto: oShort, savedR: oSaved, forgoneR: oForgone,
        });
      }
      console.log(`[stretch ${stretch} / extreme ${extreme}] done (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    }
  }

  // ── Rank & report ──
  results.sort((a, b) => b.deltaR - a.deltaR);
  console.log("\n════════ TOP 15 (by 1H marginal ΔR) ════════");
  console.log("stretch/extreme   thL/thS | taken    WR     sumR    ΔR    | 1H-veto L/S | saved/forgone");
  for (const r of results.slice(0, 15)) {
    console.log(
      `${String(r.stretch).padStart(4)} /${String(r.extreme).padStart(4)}    L${r.thL}/S${r.thS} | ${String(r.taken).padStart(5)} ${r.wr.toFixed(1).padStart(5)}% ${(r.sumR >= 0 ? "+" : "") + r.sumR.toFixed(1).padStart(7)} ${(r.deltaR >= 0 ? "+" : "") + r.deltaR.toFixed(1).padStart(7)} | ${String(r.longVeto).padStart(4)}/${String(r.shortVeto).padEnd(4)} | ${r.savedR.toFixed(0)}/${r.forgoneR.toFixed(0)}`,
    );
  }
  console.log("\n════════ BOTTOM 5 ════════");
  for (const r of results.slice(-5)) {
    console.log(`${String(r.stretch).padStart(4)} /${String(r.extreme).padStart(4)}    L${r.thL}/S${r.thS} | ${String(r.taken).padStart(5)} ${r.wr.toFixed(1).padStart(5)}% ${(r.sumR >= 0 ? "+" : "") + r.sumR.toFixed(1).padStart(7)} ${(r.deltaR >= 0 ? "+" : "") + r.deltaR.toFixed(1).padStart(7)}`);
  }

  const anchor = results.find((r) => r.stretch === 3 && r.extreme === 70 && r.thL === 3.5 && r.thS === 2.5);
  console.log(`\nANCHOR CHECK (3% / 70 @ L3.5/S2.5): ΔR ${anchor ? (anchor.deltaR >= 0 ? "+" : "") + anchor.deltaR.toFixed(1) : "?"} (expect +44.0)`);

  console.log("\n════════ BEST THRESHOLD PER CELL (vs anchor best) ════════");
  const anchorBest = Math.max(...results.filter((r) => r.stretch === 3 && r.extreme === 70).map((r) => r.deltaR));
  for (const s of STRETCHES) {
    for (const x of EXTREMES) {
      const rows = results.filter((r) => r.stretch === s && r.extreme === x).sort((a, b) => b.deltaR - a.deltaR);
      if (!rows.length) continue;
      const b = rows[0];
      const vs = b.deltaR - anchorBest;
      console.log(`stretch ${String(s).padStart(4)} / extreme ${String(x).padStart(3)}  best L${b.thL}/S${b.thS} → ΔR ${(b.deltaR >= 0 ? "+" : "") + b.deltaR.toFixed(1)}  (${vs >= 0 ? "+" : ""}${vs.toFixed(1)} vs anchor${vs > 0.5 ? "  ← BEATS ANCHOR" : ""})`);
    }
  }
  const best = results[0];
  console.log(`\nSWEET SPOT: stretch ${best.stretch}% / extreme ${best.extreme} @ L${best.thL}/S${best.thS} → ΔR ${(best.deltaR >= 0 ? "+" : "") + best.deltaR.toFixed(1)} · stacked ${best.taken}t · WR ${best.wr.toFixed(1)}% · ${best.sumR >= 0 ? "+" : ""}${best.sumR.toFixed(1)}R`);
  console.log(`(4H-only baseline: ${baseline.taken}t · ${baseR >= 0 ? "+" : ""}${baseR.toFixed(1)}R · elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

main().catch((e) => { console.error("sweep failed:", e); process.exit(1); });
