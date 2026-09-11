/**
 * 5M EMA BREAKOUT + 1H ADVISOR LAB (2026-09-11)
 *
 * Question: does the book's signal concept work one timeframe faster? The
 * 15m book is +65.9R/40% WR; a 5m version trades ~3x more often, so even a
 * thinner per-trade edge could add up — IF the 1H advisor can still veto the
 * losers. This is the pre-flight: does a 5m entry TF + 1H advisor clear
 * fee-adjusted break-even BEFORE building a new paper book.
 *
 * Entry signal (mirrors the book's core mechanic, scaled to 5m):
 *   EMA(7/30) hard trend gate + MACD(12,26,9) histogram flip on CLOSED 5m
 *   bars (the flip is a fast momentum trigger; the EMA gate keeps sides
 *   aligned with trend, like the shipped long/short trend gates).
 * Higher-TF advisor: the SHIPPED evaluateAdvisor on 1H bars (all families:
 * RSI/OBV/A/D/CMF divergences, VWAP exhaustion, thin zones, MACD(6,14,10)),
 * pair+BTC "both" mode, L2/S1 thresholds — the exact production code path.
 * Exits: book geometry — SL 1.5% / TP 3% (2R), fees 0.08R, SL-first,
 * 150-bar max hold, one position per pair.
 *
 * Passes: raw (no advisor) → + 1H advisor → + 4H advisor (comparison).
 *
 * Usage: bun run src/lib/run-5m-advisor-lab.ts [bars5m=1500]
 */

import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type AdvisorPairState,
  type StoredAdvisorMetrics,
} from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";

const BARS_5M = Number(process.argv[2] ?? 1500); // 1500 × 5m ≈ 5.2 days
const BARS_HTF = 400;
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150; // 150 × 5m ≈ 12.5h
const WARMUP = 60; // MACD 26/9 + EMA30 warmup on 5m

const ADVISOR_CFG = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 6,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorLongThreshold: 2,
  advisorShortThreshold: 1,
  advisorMacdEnabled: true,
  advisorMacdWeight: 1,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
};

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

/** Advisor states per closed HTF bar for one coin (real evaluateAdvisor path). */
function advisorStates(kHtf: Kline[]): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  const full = kHtf.map((k) => ({ ...k, quoteVolume: k.volume, trades: 0, isClosed: true }));
  for (let end = 140; end <= full.length; end++) {
    const st = evaluateAdvisor(full.slice(0, end), ADVISOR_CFG);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

interface WalkResult {
  trades: { side: "LONG" | "SHORT"; r: number; vetoed?: boolean; shadowR?: number }[];
  vetoes: number;
  shadowR: number;
}

function runPair(
  kl: Kline[],
  htf: "1h" | "4h",
  advByBar: Map<number, StoredAdvisorMetrics> | undefined,
  btcByBar: Map<number, StoredAdvisorMetrics> | undefined,
): WalkResult {
  const trades: WalkResult["trades"] = [];
  let pos: { side: "LONG" | "SHORT"; entryIdx: number; entry: number; sl: number; tp: number } | null = null;
  let vetoes = 0, shadowR = 0;
  const closes = kl.map((k) => k.close);
  const ema7 = emaSeries(closes, 7);
  const ema30 = emaSeries(closes, 30);
  const hist = macdHist(closes);
  const advCloses = advByBar ? [...advByBar.keys()].sort((a, b) => a - b) : [];
  let advIdx = -1;

  const simExit = (start: number, side: "LONG" | "SHORT"): number | null => {
    if (start >= kl.length) return null;
    const e = kl[start].open;
    const sl = side === "LONG" ? e * (1 - SL_PCT) : e * (1 + SL_PCT);
    const tp = side === "LONG" ? e * (1 + TP_PCT) : e * (1 - TP_PCT);
    for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
      const b = kl[i];
      if (side === "LONG" ? b.low <= sl : b.high >= sl) return -1 - FEE_R;
      if (side === "LONG" ? b.high >= tp : b.low <= tp) return 2 - FEE_R;
    }
    const last = kl[Math.min(kl.length, start + MAX_HOLD) - 1].close;
    return ((side === "LONG" ? last - e : e - last) / e) / SL_PCT - FEE_R;
  };

  for (let i = WARMUP; i < kl.length; i++) {
    const b = kl[i];
    if (pos) {
      const hitSl = pos.side === "LONG" ? b.low <= pos.sl : b.high >= pos.sl;
      const hitTp = pos.side === "LONG" ? b.high >= pos.tp : b.low <= pos.tp;
      if (hitSl) { trades.push({ side: pos.side, r: -1 - FEE_R }); pos = null; }
      else if (hitTp) { trades.push({ side: pos.side, r: 2 - FEE_R }); pos = null; }
      else if (i - pos.entryIdx >= MAX_HOLD) {
        trades.push({ side: pos.side, r: ((pos.side === "LONG" ? b.close - pos.entry : pos.entry - b.close) / pos.entry) / SL_PCT - FEE_R });
        pos = null;
      }
    }
    if (!pos && i >= 1 && i < kl.length - 1) {
      // EMA trend gate (book's hard gates): LONG needs ema7>ema30, SHORT needs ema7<ema30.
      const trendUp = ema7[i] > ema30[i];
      const trendDown = ema7[i] < ema30[i];
      const h0 = hist[i - 1], h1 = hist[i];
      if (!Number.isFinite(h0) || !Number.isFinite(h1)) continue;
      const side = h0 < 0 && h1 >= 0 && trendUp ? "LONG" : h0 > 0 && h1 <= 0 && trendDown ? "SHORT" : null;
      if (!side) continue;
      while (advIdx + 1 < advCloses.length && advCloses[advIdx + 1] <= b.closeTime) advIdx++;
      if (advByBar && btcByBar) {
        const pairRow = advByBar.get(advCloses[advIdx] ?? -1);
        const btcRow = btcByBar.get(advCloses[advIdx] ?? -1);
        const threshold = side === "LONG" ? 2 : 1;
        const v = advisorVetoForMode(pairRow, btcRow, side, threshold, "both");
        if (v.status === "veto") {
          vetoes++;
          const sr = simExit(i + 1, side);
          if (sr != null) shadowR += sr;
          trades.push({ side, r: 0, vetoed: true, shadowR: sr ?? undefined });
          continue;
        }
      }
      const nb = kl[i + 1];
      pos = {
        side, entryIdx: i + 1, entry: nb.open,
        sl: side === "LONG" ? nb.open * (1 - SL_PCT) : nb.open * (1 + SL_PCT),
        tp: side === "LONG" ? nb.open * (1 + TP_PCT) : nb.open * (1 - TP_PCT),
      };
    }
  }
  return { trades, vetoes, shadowR };
}

function summarize(name: string, w: WalkResult): void {
  const trades = w.trades.filter((t) => !t.vetoed);
  const n = trades.length;
  if (!n) return console.log(`  ${name.padEnd(14)} — no trades`);
  const wr = (trades.filter((t) => t.r > 0).length / n) * 100;
  const r = trades.reduce((a, t) => a + t.r, 0);
  const L = trades.filter((t) => t.side === "LONG");
  const S = trades.filter((t) => t.side === "SHORT");
  const wrOf = (arr: typeof trades) => (arr.length ? ((arr.filter((t) => t.r > 0).length / arr.length) * 100).toFixed(0) : "—");
  const rOf = (arr: typeof trades) => { const x = arr.reduce((a, t) => a + t.r, 0); return (x >= 0 ? "+" : "") + x.toFixed(1) + "R"; };
  console.log(
    `  ${name.padEnd(14)} ${String(n).padStart(5)}t · WR ${wr.toFixed(1).padStart(4)}% · ${(r >= 0 ? "+" : "") + r.toFixed(1)}R (avg ${((r / n >= 0 ? "+" : "") + (r / n).toFixed(3))}R) | L ${String(L.length).padStart(4)} ${wrOf(L).padStart(3)}% ${rOf(L).padStart(7)} | S ${String(S.length).padStart(4)} ${wrOf(S).padStart(3)}% ${rOf(S).padStart(7)} | vetoes ${String(w.vetoes).padStart(5)} (shadow ${(w.shadowR >= 0 ? "+" : "") + w.shadowR.toFixed(1)}R)`,
  );
}

async function main(): Promise<void> {
  const pairs = LAYER1_PAIRS;
  console.log(
    `5m EMA-gated MACD-flip entries · advisor = shipped evaluateAdvisor, L2/S1 both-mode · SL 1.5%/TP 3% (2R) · fees ${FEE_R}R · one pos/pair · ${BARS_5M}×5m bars (~${(BARS_5M / 288).toFixed(1)}d)\n`,
  );

  const k5 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  for (const p of pairs) {
    try { k5.set(p, await fetchKlines(p, "5m", BARS_5M)); } catch { /* skip */ }
    try { k1h.set(p, await fetchKlines(p, "1h", BARS_HTF)); } catch { /* fail open */ }
    try { k4h.set(p, await fetchKlines(p, "4h", BARS_HTF)); } catch { /* fail open */ }
  }
  let btc1h: Kline[] = [], btc4h: Kline[] = [];
  try { btc1h = await fetchKlines("BTC", "1h", BARS_HTF); } catch { /* fail open */ }
  try { btc4h = await fetchKlines("BTC", "4h", BARS_HTF); } catch { /* fail open */ }

  const passes = [
    { label: "raw (no gate)", gate: false, htf: "1h" as const },
    { label: "+ 1H advisor", gate: true, htf: "1h" as const },
    { label: "+ 4H advisor", gate: true, htf: "4h" as const },
  ];
  for (const pass of passes) {
    console.log(`══ ${pass.label} ══`);
    const btcStates = pass.gate
      ? advisorStates(pass.htf === "1h" ? btc1h : btc4h)
      : undefined;
    const agg: WalkResult = { trades: [], vetoes: 0, shadowR: 0 };
    for (const p of pairs) {
      const kl = k5.get(p);
      if (!kl || kl.length < WARMUP + 10) continue;
      const kHtf = pass.htf === "1h" ? k1h.get(p) : k4h.get(p);
      const adv = pass.gate && kHtf && kHtf.length >= 140 ? advisorStates(kHtf) : undefined;
      const res = runPair(kl, pass.htf, adv, btcStates);
      agg.trades.push(...res.trades);
      agg.vetoes += res.vetoes;
      agg.shadowR += res.shadowR;
    }
    summarize(pass.label, agg);
  }
  console.log("\n(break-even ≈ 36% WR at 2R geometry with fees; shadow < 0 means the advisor removed real losses)");
}

main();
