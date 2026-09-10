/**
 * TRIX ENTRY LAB (2026-09-10)
 *
 * Question: does TRIX (triple-EMA slope) work as an ENTRY signal where the
 * MACD histogram flip failed? Unlike the flip, TRIX zero-crosses ride
 * momentum (smoothed), so this is a trend-following entry test.
 *
 * Signal definitions tested:
 *   zero — TRIX crosses the zero line (classic momentum-shift signal)
 *   sig  — TRIX crosses its signal line (EMA9 of TRIX; earlier, noisier)
 * Params: 15/9 (classic) and 8/5 (fast crypto adaptation).
 *
 * Method (no lookahead): signal fires on a CLOSED bar, entry at next bar
 * open, SL 1.5% / TP 3% (2R), fees 0.08R round trip, SL-first same-bar,
 * 200-bar max hold, one position per pair. Passes: raw → + shipped 4H
 * advisor (real evaluateAdvisor path, as-of slices, L2/S1 both-mode).
 * Timeframes: 15m (~12d) and 1h (~48d).
 *
 * Usage: bun run src/lib/run-trix-lab.ts [signalsExport.json]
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
const BARS_4H = 400;

const VARIANTS = [
  { label: "TRIX 15/9 zero", n: 15, m: 9, mode: "zero" as const },
  { label: "TRIX 15/9 sig", n: 15, m: 9, mode: "sig" as const },
  { label: "TRIX 8/5 zero", n: 8, m: 5, mode: "zero" as const },
  { label: "TRIX 8/5 sig", n: 8, m: 5, mode: "sig" as const },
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

/** TRIX = 1-bar % change of the triple-EMA of close. */
function trixSeries(closes: number[], n: number): number[] {
  const e1 = emaSeries(closes, n);
  const e2 = emaSeries(e1.map((v) => (Number.isFinite(v) ? v : 0)), n);
  const e3 = emaSeries(e2.map((v) => (Number.isFinite(v) ? v : 0)), n);
  return e3.map((v, i) =>
    i > 0 && Number.isFinite(v) && Number.isFinite(e3[i - 1]) && e3[i - 1] !== 0
      ? (v - e3[i - 1]) / e3[i - 1]
      : NaN,
  );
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

/** All closed-4H-bar advisor states for one coin, keyed by 4H closeTime. */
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
  trix: number[],
  sig: number[],
  mode: "zero" | "sig",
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

  const crosses = (a: number, b: number, level: number) =>
    Number.isFinite(a) && Number.isFinite(b) && ((a <= 0 && b > 0) || (a >= 0 && b < 0));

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
      const t0 = trix[i - 1], t1 = trix[i];
      if (!Number.isFinite(t0) || !Number.isFinite(t1)) continue;
      let side: "LONG" | "SHORT" | null = null;
      if (mode === "zero") {
        if (crosses(t0, t1, 0)) side = t1 > 0 ? "LONG" : "SHORT";
      } else {
        const s0 = sig[i - 1], s1 = sig[i];
        if (!Number.isFinite(s0) || !Number.isFinite(s1)) continue;
        if (t0 <= s0 && t1 > s1) side = "LONG";
        else if (t0 >= s0 && t1 < s1) side = "SHORT";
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

function summarize(name: string, w: WalkResult): void {
  const n = w.trades.length;
  if (!n) return console.log(`  ${name.padEnd(15)} — no trades`);
  const wr = (w.trades.filter((t) => t.r > 0).length / n) * 100;
  const r = w.trades.reduce((a, t) => a + t.r, 0);
  const L = w.trades.filter((t) => t.side === "LONG");
  const S = w.trades.filter((t) => t.side === "SHORT");
  const wrOf = (arr: typeof w.trades) => (arr.length ? ((arr.filter((t) => t.r > 0).length / arr.length) * 100).toFixed(0) : "—");
  const rOf = (arr: typeof w.trades) => { const x = arr.reduce((a, t) => a + t.r, 0); return (x >= 0 ? "+" : "") + x.toFixed(1) + "R"; };
  console.log(
    `  ${name.padEnd(15)} ${String(n).padStart(5)}t · WR ${wr.toFixed(1).padStart(4)}% · ${(r >= 0 ? "+" : "") + r.toFixed(1)}R (avg ${((r / n >= 0 ? "+" : "") + (r / n).toFixed(3))}R) | L ${String(L.length).padStart(4)}t ${wrOf(L).padStart(3)}% ${rOf(L).padStart(7)} | S ${String(S.length).padStart(4)}t ${wrOf(S).padStart(3)}% ${rOf(S).padStart(7)} | vetoes ${String(w.vetoes).padStart(4)} (shadow ${(w.shadowR >= 0 ? "+" : "") + w.shadowR.toFixed(1)}R)`,
  );
}

async function main(): Promise<void> {
  const doc = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8"));
  const raw: any[] = doc.signals ?? doc;
  const pairs = [...new Set(raw.map((s) => s.pair).filter(Boolean))];
  const btc4h: Kline[] = await fetchKlines("BTC", "4h", BARS_4H).catch(() => []);
  const btcStates = btc4h.length ? advisorStates4h(btc4h) : undefined;

  for (const tf of ["15m", "1h"] as const) {
    const kSig = new Map<string, Kline[]>();
    const k4h = new Map<string, Kline[]>();
    for (const p of pairs) {
      try { kSig.set(p, await fetchKlines(p, tf, 1150)); } catch { /* skip */ }
      try { k4h.set(p, await fetchKlines(p, "4h", BARS_4H)); } catch { /* fail open */ }
    }
    console.log(`\n══════ TRIX on ${tf} (${tf === "1h" ? "~48d" : "~12d"}) ══════`);
    for (const v of VARIANTS) {
      const warmup = 3 * v.n + v.m + 5;
      const passes = [
        { label: "raw", gate: false },
        { label: "+ advisor", gate: true },
      ] as const;
      for (const pass of passes) {
        const agg: WalkResult = { trades: [], vetoes: 0, shadowR: 0 };
        for (const p of pairs) {
          const kl = kSig.get(p);
          const k4 = k4h.get(p);
          if (!kl || kl.length < warmup + 10) continue;
          const closes = kl.map((k) => k.close);
          const trix = trixSeries(closes, v.n);
          const sig = emaSeries(trix.map((x) => (Number.isFinite(x) ? x : 0)), v.m);
          const adv = pass.gate && k4 && k4.length >= 140 ? advisorStates4h(k4) : undefined;
          const res = runPair(kl, trix, sig, v.mode, warmup, adv, btcStates);
          agg.trades.push(...res.trades);
          agg.vetoes += res.vetoes;
          agg.shadowR += res.shadowR;
        }
        summarize(`${v.label} ${pass.label}`, agg);
      }
    }
  }
  console.log("\n(break-even ≈ 36% WR at 2R with 0.08R fees; shadow = R vetoed entries would have made raw)");
}

main();
