/**
 * STOCHASTIC RSI ENTRY LAB — 15M, PARAM SWEEP (2026-09-10)
 *
 * Question: is there a StochRSI "sweet spot" setting that works as a 15m
 * entry on this book — raw and/or gated by the shipped 4H advisor?
 *
 * Signal modes per config:
 *   kd   — %K crosses %D (classic momentum cross; up = LONG, down = SHORT)
 *   zone — %K exits oversold (crosses back above OS) = LONG, exits
 *          overbought (crosses back below OB) = SHORT (classic trigger)
 *
 * Grid (rsiLen / stochLen / kSmooth / dSmooth / os / ob) around the classic
 * 14/14/3/3 + 20/80: faster and slower variants, plus 10/90 zone extremes.
 *
 * Method (no lookahead): signal on a CLOSED 15m bar, entry next-bar open,
 * SL 1.5% / TP 3% (2R), fees 0.08R RT, SL-first same-bar, 200-bar max hold,
 * one position per pair. Advisor pass = shipped evaluateAdvisor path, as-of
 * 4H slices, pair+BTC, L2/S1 both-mode, MACD family on. Same 31-pair
 * universe, ~12 days.
 *
 * Usage: bun run src/lib/run-stochrsi-lab.ts [signalsExport.json]
 */

import * as fs from "fs";
import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type AdvisorPairState,
  type StoredAdvisorMetrics,
} from "./htf-advisor";

const SIGNALS_FILE = process.argv[2] ?? "/tmp/signals-export.json";
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 200;
const BARS_15M = 1150;
const BARS_4H = 400;

const GRID: { label: string; rsi: number; stoch: number; k: number; d: number; os: number; ob: number }[] = [
  { label: "14/14/3/3 20-80", rsi: 14, stoch: 14, k: 3, d: 3, os: 0.2, ob: 0.8 },
  { label: "14/14/1/3 20-80", rsi: 14, stoch: 14, k: 1, d: 3, os: 0.2, ob: 0.8 },
  { label: "14/14/5/5 20-80", rsi: 14, stoch: 14, k: 5, d: 5, os: 0.2, ob: 0.8 },
  { label: "7/14/3/3 20-80", rsi: 7, stoch: 14, k: 3, d: 3, os: 0.2, ob: 0.8 },
  { label: "14/7/3/3 20-80", rsi: 14, stoch: 7, k: 3, d: 3, os: 0.2, ob: 0.8 },
  { label: "14/21/3/3 20-80", rsi: 14, stoch: 21, k: 3, d: 3, os: 0.2, ob: 0.8 },
  { label: "21/14/3/3 20-80", rsi: 21, stoch: 14, k: 3, d: 3, os: 0.2, ob: 0.8 },
  { label: "7/7/3/3 20-80", rsi: 7, stoch: 7, k: 3, d: 3, os: 0.2, ob: 0.8 },
  { label: "14/14/3/3 10-90", rsi: 14, stoch: 14, k: 3, d: 3, os: 0.1, ob: 0.9 },
];

/** Production advisor config (mirrors DEFAULT_CONFIG in layer2-signal.ts). */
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

function rsiSeries(closes: number[], period: number): number[] {
  const out = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const ch = closes[i] - closes[i - 1];
    avgGain += Math.max(ch, 0) / period;
    avgLoss += Math.max(-ch, 0) / period;
  }
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(ch, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function smaSeries(src: number[], period: number): number[] {
  const out = new Array(src.length).fill(NaN);
  for (let i = period - 1; i < src.length; i++) {
    let s = 0, ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      if (!Number.isFinite(src[j])) { ok = false; break; }
      s += src[j];
    }
    if (ok) out[i] = s / period;
  }
  return out;
}

function stochRsiRaw(rsi: number[], len: number): number[] {
  const out = new Array(rsi.length).fill(NaN);
  for (let i = len - 1; i < rsi.length; i++) {
    let lo = Infinity, hi = -Infinity, ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      const v = rsi[j];
      if (!Number.isFinite(v)) { ok = false; break; }
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (ok && hi > lo) out[i] = (rsi[i] - lo) / (hi - lo);
  }
  return out;
}

interface WalkResult {
  trades: { side: "LONG" | "SHORT"; r: number }[];
  vetoes: number;
  shadowR: number;
}

function toStored(s: AdvisorPairState): StoredAdvisorMetrics {
  return {
    longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
    shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
  };
}

/** Advisor states for all closed 4H bars of one coin, keyed by closeTime. */
function advisorStates4h(k4: Kline[]): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  const full = k4.map((k) => ({ ...k, quoteVolume: k.volume, trades: 0, isClosed: true }));
  for (let end = 140; end <= full.length; end++) {
    const st = evaluateAdvisor(full.slice(0, end), ADVISOR_CFG);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

function runPair(
  kl: Kline[],
  K: number[],
  D: number[],
  mode: "kd" | "zone",
  os: number,
  ob: number,
  warmup: number,
  advByBar: Map<number, StoredAdvisorMetrics> | undefined,
  btcByBar: Map<number, StoredAdvisorMetrics> | undefined,
): WalkResult {
  const trades: WalkResult["trades"] = [];
  let pos: { side: "LONG" | "SHORT"; entryIdx: number; entry: number; sl: number; tp: number } | null = null;
  let vetoes = 0, shadowR = 0;
  const adv4hCloses = advByBar ? [...advByBar.keys()].sort((a, b) => a - b) : [];
  let advIdx = -1;
  const gate = advByBar != null && btcByBar != null;
  const fin = (x: number) => Number.isFinite(x);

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

  for (let i = warmup; i < kl.length; i++) {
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
      const k0 = K[i - 1], k1 = K[i], d0 = D[i - 1], d1 = D[i];
      if (!fin(k0) || !fin(k1) || !fin(d0) || !fin(d1)) continue;
      let side: "LONG" | "SHORT" | null = null;
      if (mode === "kd") {
        if (k0 <= d0 && k1 > d1) side = "LONG";
        else if (k0 >= d0 && k1 < d1) side = "SHORT";
      } else {
        if (k0 < os && k1 >= os) side = "LONG";
        else if (k0 > ob && k1 <= ob) side = "SHORT";
      }
      if (!side) continue;
      if (gate) {
        while (advIdx + 1 < adv4hCloses.length && adv4hCloses[advIdx + 1] <= b.closeTime) advIdx++;
        const pairRow = advByBar!.get(adv4hCloses[advIdx] ?? -1);
        const btcRow = btcByBar!.get(adv4hCloses[advIdx] ?? -1);
        const threshold = side === "LONG" ? 2 : 1;
        const v = advisorVetoForMode(pairRow, btcRow, side, threshold, "both");
        if (v.status === "veto") {
          vetoes++;
          const sr = simExit(i + 1, side);
          if (sr != null) shadowR += sr;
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

interface Row { cfg: string; mode: string; pass: string; n: number; wr: number; r: number; vetoes: number; shadowR: number }

function summarize(row: Row): void {
  const avg = row.n ? row.r / row.n : 0;
  console.log(
    `  ${row.cfg.padEnd(16)} ${row.mode.padEnd(5)} ${row.pass.padEnd(10)} ${String(row.n).padStart(5)}t · WR ${row.wr.toFixed(1).padStart(4)}% · ${(row.r >= 0 ? "+" : "") + row.r.toFixed(1)}R (avg ${((avg >= 0 ? "+" : "") + avg.toFixed(3))}R) | vetoes ${String(row.vetoes).padStart(4)} (shadow ${(row.shadowR >= 0 ? "+" : "") + row.shadowR.toFixed(1)}R)`,
  );
}

async function main(): Promise<void> {
  const doc = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8"));
  const raw: any[] = doc.signals ?? doc;
  const pairs = [...new Set(raw.map((s) => s.pair).filter(Boolean))];
  console.log(
    `universe: ${pairs.length} pairs · 15m · last ${BARS_15M} bars (~12d) · SL 1.5%/TP 3% (2R) · fees ${FEE_R}R (break-even ≈ 36% WR) · one position/pair`,
  );

  const k15 = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  for (const p of pairs) {
    try { k15.set(p, await fetchKlines(p, "15m", BARS_15M)); } catch { /* skip */ }
    try { k4h.set(p, await fetchKlines(p, "4h", BARS_4H)); } catch { /* fail open */ }
  }
  const btc4h: Kline[] = await fetchKlines("BTC", "4h", BARS_4H).catch(() => []);
  const btcStates = btc4h.length ? advisorStates4h(btc4h) : undefined;

  // Advisor states computed once per pair, reused by every grid cell.
  const advCache = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const p of pairs) {
    const k4 = k4h.get(p);
    if (k4 && k4.length >= 140) advCache.set(p, advisorStates4h(k4));
  }

  const rows: Row[] = [];
  for (const g of GRID) {
    const warmup = g.rsi + g.stoch + g.k + g.d + 10;
    for (const mode of ["kd", "zone"] as const) {
      for (const pass of ["raw", "+ advisor"] as const) {
        const agg: WalkResult = { trades: [], vetoes: 0, shadowR: 0 };
        for (const p of pairs) {
          const kl = k15.get(p);
          if (!kl || kl.length < warmup + 10) continue;
          const closes = kl.map((k) => k.close);
          const rsi = rsiSeries(closes, g.rsi);
          const kRaw = stochRsiRaw(rsi, g.stoch);
          const K = smaSeries(kRaw, g.k);
          const D = smaSeries(K, g.d);
          const adv = pass === "+ advisor" ? advCache.get(p) : undefined;
          const res = runPair(kl, K, D, mode, g.os, g.ob, warmup, adv, btcStates);
          agg.trades.push(...res.trades);
          agg.vetoes += res.vetoes;
          agg.shadowR += res.shadowR;
        }
        const n = agg.trades.length;
        rows.push({
          cfg: g.label, mode, pass, n,
          wr: n ? (agg.trades.filter((t) => t.r > 0).length / n) * 100 : 0,
          r: agg.trades.reduce((a, t) => a + t.r, 0),
          vetoes: agg.vetoes, shadowR: agg.shadowR,
        });
      }
      for (const row of rows.slice(-2)) summarize(row);
    }
  }

  console.log("\n── top cells by net R ──");
  for (const row of [...rows].sort((a, b) => b.r - a.r).slice(0, 5)) summarize(row);
}

main();
