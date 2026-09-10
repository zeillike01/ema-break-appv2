/**
 * STANDALONE 15M MACD HIST-FLIP + SHIPPED 4H ADVISOR LAB (2026-09-10)
 *
 * Question: the flip alone loses badly (run-15m-macd-standalone.ts). What
 * happens when the SAME naked flip entries are gated by the production 4H
 * advisor (RSI/OBV/A/D/CMF divergences + VWAP exhaustion + thin zones +
 * MACD(6,14,10) family, weighted votes, pair+BTC mode, L2/S1 thresholds)?
 *
 * Method (no lookahead):
 *   - Per pair: 4H klines → for each closed 4H bar, evaluateAdvisor() on the
 *     slice up to that bar's close (real shipped code path, cached per bar).
 *     Stored into the flat StoredAdvisorMetrics shape that advisorVetoForMode
 *     consumes, exactly like the advisor cron writes.
 *   - 15m walk identical to the standalone lab: histogram flip on a closed
 *     bar → candidate side at next bar open → advisorVetoForMode(pair, BTC,
 *     side, L=2/S=1, "both") → veto = no entry (shadow-simmed for reporting).
 *   - Exit geometry: SL 1.5% / TP 3% (2R), fees 0.08R, SL-first, 200-bar max
 *     hold, one position per pair. No cooldown/score/gates — advisor ONLY.
 *   - Second pass with advisorMacdEnabled:false attributes how much of the
 *     gating comes from the newly shipped MACD family.
 *
 * Usage: bun run src/lib/run-15m-macd-htf-lab.ts [signalsExport.json] [tf=15m|1h]
 *
 * Passes: raw (no gate) → + advisor (MACD on) → + advisor (MACD off).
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
const TF = process.argv[3] === "1h" ? "1h" : "15m";
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 200;
const WARMUP = 40;
const BARS_SIG = 1150; // 15m ≈ 12 days · 1h ≈ 48 days
const BARS_4H = 400;

const VARIANTS = [
  { label: "5/12/12", f: 5, s: 12, g: 12 },
  { label: "5/13/8", f: 5, s: 13, g: 8 },
  { label: "12/26/9", f: 12, s: 26, g: 9 },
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

function macdHist(closes: number[], f: number, s: number, g: number): number[] {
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

/** All closed-4H-bar advisor states for one coin, keyed by 4H closeTime. */
function advisorStates4h(k4: Kline[], macdOn: boolean): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  const cfg = { ...ADVISOR_CFG, advisorMacdEnabled: macdOn };
  // The advisor's Kline type (lib/types) carries extra bookkeeping fields the
  // fetcher doesn't emit; fill them from the nearest available data.
  const full = k4.map((k) => ({ ...k, quoteVolume: k.volume, trades: 0, isClosed: true }));
  for (let end = 140; end <= full.length; end++) {
    const st = evaluateAdvisor(full.slice(0, end), cfg);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

interface WalkResult {
  trades: { side: "LONG" | "SHORT"; r: number; entryTime: number; vetoed?: boolean; shadowR?: number }[];
  vetoes: number;
  shadowR: number;
}

/** Walk one pair: flips are entries unless the as-of advisor vetoes the side. */
function runPair(
  kl: Kline[],
  hist: number[],
  advByBar: Map<number, StoredAdvisorMetrics> | undefined,
  btcByBar: Map<number, StoredAdvisorMetrics> | undefined,
): WalkResult {
  const trades: WalkResult["trades"] = [];
  let pos: { side: "LONG" | "SHORT"; entryIdx: number; entry: number; sl: number; tp: number } | null = null;
  let vetoes = 0, shadowR = 0;
  const adv4hCloses = advByBar ? [...advByBar.keys()].sort((a, b) => a - b) : [];
  let advIdx = -1;

  const simExit = (start: number, side: "LONG" | "SHORT"): number | null => {
    if (start >= kl.length) return null;
    const e = kl[start].open;
    const sl = side === "LONG" ? e * (1 - SL_PCT) : e * (1 + SL_PCT);
    const tp = side === "LONG" ? e * (1 + TP_PCT) : e * (1 - TP_PCT);
    for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
      const b = kl[i];
      const hitSl = side === "LONG" ? b.low <= sl : b.high >= sl;
      const hitTp = side === "LONG" ? b.high >= tp : b.low <= tp;
      if (hitSl) return -1 - FEE_R;
      if (hitTp) return 2 - FEE_R;
    }
    const last = kl[Math.min(kl.length, start + MAX_HOLD) - 1].close;
    return ((side === "LONG" ? last - e : e - last) / e) / SL_PCT - FEE_R;
  };

  for (let i = WARMUP; i < kl.length; i++) {
    const b = kl[i];
    if (pos) {
      const hitSl = pos.side === "LONG" ? b.low <= pos.sl : b.high >= pos.sl;
      const hitTp = pos.side === "LONG" ? b.high >= pos.tp : b.low <= pos.tp;
      if (hitSl) { trades.push({ side: pos.side, r: -1 - FEE_R, entryTime: kl[pos.entryIdx].openTime }); pos = null; }
      else if (hitTp) { trades.push({ side: pos.side, r: 2 - FEE_R, entryTime: kl[pos.entryIdx].openTime }); pos = null; }
      else if (i - pos.entryIdx >= MAX_HOLD) {
        trades.push({ side: pos.side, r: ((pos.side === "LONG" ? b.close - pos.entry : pos.entry - b.close) / pos.entry) / SL_PCT - FEE_R, entryTime: kl[pos.entryIdx].openTime });
        pos = null;
      }
    }
    if (!pos && i >= 1 && i < kl.length - 1) {
      const h0 = hist[i - 1], h1 = hist[i];
      if (!Number.isFinite(h0) || !Number.isFinite(h1)) continue;
      const side = h0 < 0 && h1 >= 0 ? "LONG" : h0 > 0 && h1 <= 0 ? "SHORT" : null;
      if (!side) continue;
      // Advance the as-of advisor pointer to the newest closed 4H bar.
      while (advIdx + 1 < adv4hCloses.length && adv4hCloses[advIdx + 1] <= b.closeTime) advIdx++;
      if (advByBar && btcByBar) {
        const pairRow = advByBar.get(adv4hCloses[advIdx] ?? -1);
        const btcRow = btcByBar.get(adv4hCloses[advIdx] ?? -1);
        const threshold = side === "LONG" ? 2 : 1;
        const v = advisorVetoForMode(pairRow, btcRow, side, threshold, "both");
        if (v.status === "veto") {
          vetoes++;
          const sr = simExit(i + 1, side);
          if (sr != null) shadowR += sr;
          trades.push({ side, r: 0, entryTime: kl[i + 1].openTime, vetoed: true, shadowR: sr ?? undefined });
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
  if (!n) return console.log(`  ${name.padEnd(12)} — no trades`);
  const wr = (trades.filter((t) => t.r > 0).length / n) * 100;
  const r = trades.reduce((a, t) => a + t.r, 0);
  const L = trades.filter((t) => t.side === "LONG");
  const S = trades.filter((t) => t.side === "SHORT");
  const wrOf = (arr: typeof trades) => (arr.length ? ((arr.filter((t) => t.r > 0).length / arr.length) * 100).toFixed(0) : "—");
  const rOf = (arr: typeof trades) => { const x = arr.reduce((a, t) => a + t.r, 0); return (x >= 0 ? "+" : "") + x.toFixed(1) + "R"; };
  console.log(
    `  ${name.padEnd(12)} ${String(n).padStart(4)}t · WR ${wr.toFixed(1).padStart(4)}% · ${(r >= 0 ? "+" : "") + r.toFixed(1)}R (avg ${((r / n >= 0 ? "+" : "") + (r / n).toFixed(3))}R) | LONG ${String(L.length).padStart(4)}t ${wrOf(L).padStart(3)}% ${rOf(L).padStart(7)} | SHORT ${String(S.length).padStart(4)}t ${wrOf(S).padStart(3)}% ${rOf(S).padStart(7)} | vetoes ${String(w.vetoes).padStart(4)} (shadow ${(w.shadowR >= 0 ? "+" : "") + w.shadowR.toFixed(1)}R)`,
  );
}

async function main(): Promise<void> {
  const doc = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8"));
  const raw: any[] = doc.signals ?? doc;
  const pairs = [...new Set(raw.map((s) => s.pair).filter(Boolean))];
  console.log(
    `universe: ${pairs.length} pairs · last ${BARS_SIG} ${TF} bars (${TF === "1h" ? "~48d" : "~12d"}) · SL 1.5%/TP 3% (2R) · fees ${FEE_R}R · one position/pair · advisor L2/S1 both-mode`,
  );

  const kSig = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  for (const p of pairs) {
    try { kSig.set(p, await fetchKlines(p, TF, BARS_SIG)); } catch { /* skip */ }
    try { k4h.set(p, await fetchKlines(p, "4h", BARS_4H)); } catch { /* fail open */ }
  }
  let btc4h: Kline[] = [];
  try { btc4h = await fetchKlines("BTC", "4h", BARS_4H); } catch { /* fail open */ }

  const passes = [
    { label: "raw (no gate)", gate: false, macdOn: true },
    { label: "+ advisor", gate: true, macdOn: true },
    { label: "+ advisor, MACD off", gate: true, macdOn: false },
  ] as const;
  for (const pass of passes) {
    console.log(`\n══ flip(${TF}) ${pass.label} ══`);
    const btcStates = pass.gate && btc4h.length ? advisorStates4h(btc4h, pass.macdOn) : undefined;
    for (const v of VARIANTS) {
      const agg: WalkResult = { trades: [], vetoes: 0, shadowR: 0 };
      for (const p of pairs) {
        const kl = kSig.get(p);
        const k4 = k4h.get(p);
        if (!kl || kl.length < WARMUP + 10) continue;
        // Pairs without usable 4H history fail open (no gate), like production.
        const adv = pass.gate && k4 && k4.length >= 140 ? advisorStates4h(k4, pass.macdOn) : undefined;
        const hist = macdHist(kl.map((k) => k.close), v.f, v.s, v.g);
        const res = runPair(kl, hist, adv, btcStates);
        agg.trades.push(...res.trades);
        agg.vetoes += res.vetoes;
        agg.shadowR += res.shadowR;
      }
      summarize(v.label, agg);
    }
  }
  console.log("\n(shadow = R the vetoed flips would have made standalone; negative shadow = advisor saved real money)");
}

main();
