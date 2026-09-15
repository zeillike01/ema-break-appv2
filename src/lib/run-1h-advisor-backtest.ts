/**
 * 1H ADVISOR BACKTEST — does the hourly advisor layer ADD on top of 4H?
 * (2026-09-12, user request: "add a 1hr advisor, same scoring as the 4H,
 * then run the backtest — we already have the cache on disk, no MEXC data.")
 *
 * Method (no lookahead, mirrors run-5m-advisor-lab.ts / run-advisor-backtest.ts):
 *   - DATA: the local kline cache (data/klines, seeded 2026-05-15 → now,
 *     daily `cache:update`). getCachedKlines only fetches the missing tail,
 *     so a re-run costs a couple of requests per pair — never the history.
 *   - ENTRIES: the book's core mechanic scaled as in the 5m lab — EMA(7/30)
 *     hard trend gate + MACD(12,26,9) histogram flip on CLOSED 15m bars.
 *     (The real engine's flow/funding scores need live L1 snapshots the
 *     cache doesn't hold; this proxy is identical across all passes, which
 *     is what the A/B needs.)
 *   - ADVISOR: the SHIPPED evaluateAdvisor — same detector, weights
 *     (strong 2 / weak 0.5 / MACD w1), StochRSI %D oscillator, per-side
 *     thresholds L2/S1, BTC+pair "both" mode — on 1h and 4h bars. States
 *     are recomputed per closed HTF bar over a 400-bar window (exactly what
 *     the production cron fetches) and joined to entries by closeTime.
 *   - EXITS: book geometry — SL 1.5% / TP 3% (2R), fees 0.08R, SL-first,
 *     150×15m max hold (~37.5h), one position per pair.
 *
 * Passes: raw → +4H (shipped) → +1H → STACKED (either layer vetoes).
 * The STACKED − 4H delta is the 1H layer's marginal value.
 *
 * Usage: bun run src/lib/run-1h-advisor-backtest.ts [start=2026-09-01]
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
import { toMexcSymbol } from "./tracked-pairs";

const START_MS = process.argv[2] ? Date.parse(`${process.argv[2]}T00:00:00.000Z`) : Date.parse("2026-09-01T00:00:00.000Z");
if (Number.isNaN(START_MS)) throw new Error("bad start date");
const END_MS = Date.now();

const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150; // 150 × 15m ≈ 37.5h
const WARMUP = 60; // MACD 26/9 + EMA30 warmup on 15m
const ADV_WINDOW = 400; // bars per advisor state — the production fetch size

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
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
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

/**
 * Advisor states for every closed HTF bar whose closeTime >= START_MS, each
 * computed over the trailing ADV_WINDOW bars — byte-identical to what the
 * production cron computes for that bar (it fetches ADVISOR_4H_BARS=400
 * closed bars and evaluates the tail).
 */
function advisorStates(kHtf: Kline[]): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kHtf.length; i++) {
    if (kHtf[i].closeTime < START_MS) continue;
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kHtf.slice(lo, i + 1), ADVISOR_CFG);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

interface Trade {
  side: "LONG" | "SHORT";
  r: number;
  vetoed?: boolean;
  vetoSource?: "4h" | "1h";
  shadowR?: number;
}

interface WalkResult {
  trades: Trade[];
  vetoes4h: number;
  vetoes1h: number;
  shadow4h: number;
  shadow1h: number;
}

function runPair(
  kl: Kline[],
  adv4h: Map<number, StoredAdvisorMetrics> | undefined,
  adv1h: Map<number, StoredAdvisorMetrics> | undefined,
  btc4h: Map<number, StoredAdvisorMetrics> | undefined,
  btc1h: Map<number, StoredAdvisorMetrics> | undefined,
  th4h: { long: number; short: number } = { long: 2, short: 1 },
  th1h: { long: number; short: number } = { long: 2, short: 1 },
): WalkResult {
  const trades: Trade[] = [];
  let pos: { side: "LONG" | "SHORT"; entryIdx: number; entry: number; sl: number; tp: number } | null = null;
  let vetoes4h = 0, vetoes1h = 0, shadow4h = 0, shadow1h = 0;
  const closes = kl.map((k) => k.close);
  const ema7 = emaSeries(closes, 7);
  const ema30 = emaSeries(closes, 30);
  const hist = macdHist(closes);

  // Advisor lookup helpers: newest state whose closeTime <= bar close.
  const mkLookup = (m?: Map<number, StoredAdvisorMetrics>) => {
    if (!m) return () => undefined as StoredAdvisorMetrics | undefined;
    const keys = [...m.keys()].sort((a, b) => a - b);
    let idx = -1;
    return (closeTime: number) => {
      while (idx + 1 < keys.length && keys[idx + 1] <= closeTime) idx++;
      return idx >= 0 ? m.get(keys[idx]) : undefined;
    };
  };
  const pair4hAt = mkLookup(adv4h), pair1hAt = mkLookup(adv1h);
  const btc4hAt = mkLookup(btc4h), btc1hAt = mkLookup(btc1h);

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
    if (!pos && i >= 1 && i < kl.length - 1 && b.closeTime >= START_MS) {
      const trendUp = ema7[i] > ema30[i];
      const trendDown = ema7[i] < ema30[i];
      const h0 = hist[i - 1], h1 = hist[i];
      if (!Number.isFinite(h0) || !Number.isFinite(h1)) continue;
      const side = h0 < 0 && h1 >= 0 && trendUp ? "LONG" : h0 > 0 && h1 <= 0 && trendDown ? "SHORT" : null;
      if (!side) continue;

      const threshold4 = side === "LONG" ? th4h.long : th4h.short;
      const threshold1 = side === "LONG" ? th1h.long : th1h.short;
      const v4 = adv4h
        ? advisorVetoForMode(pair4hAt(b.closeTime), btc4hAt(b.closeTime), side, threshold4, "both")
        : null;
      const v1 = adv1h
        ? advisorVetoForMode(pair1hAt(b.closeTime), btc1hAt(b.closeTime), side, threshold1, "both")
        : null;

      // Pass semantics come from which maps were passed in; here the walk is
      // run once per pass configuration, so vetoes record the source layer.
      const pass4h = !!adv4h && !adv1h;
      const pass1h = !adv4h && !!adv1h;
      const passStacked = !!adv4h && !!adv1h;

      let vetoed = false, source: "4h" | "1h" | undefined;
      if (pass4h && v4?.status === "veto") { vetoed = true; source = "4h"; }
      else if (pass1h && v1?.status === "veto") { vetoed = true; source = "1h"; }
      else if (passStacked) {
        if (v4?.status === "veto") { vetoed = true; source = "4h"; }
        else if (v1?.status === "veto") { vetoed = true; source = "1h"; }
      }

      if (vetoed) {
        const sr = simExit(i + 1, side);
        if (source === "4h") { vetoes4h++; if (sr != null) shadow4h += sr; }
        else { vetoes1h++; if (sr != null) shadow1h += sr; }
        trades.push({ side, r: 0, vetoed: true, vetoSource: source, shadowR: sr ?? undefined });
        continue;
      }

      const nb = kl[i + 1];
      pos = {
        side, entryIdx: i + 1, entry: nb.open,
        sl: side === "LONG" ? nb.open * (1 - SL_PCT) : nb.open * (1 + SL_PCT),
        tp: side === "LONG" ? nb.open * (1 + TP_PCT) : nb.open * (1 - TP_PCT),
      };
    }
  }
  return { trades, vetoes4h, vetoes1h, shadow4h, shadow1h };
}

function summarize(name: string, w: WalkResult): void {
  const taken = w.trades.filter((t) => !t.vetoed);
  const n = taken.length;
  const wr = n ? (taken.filter((t) => t.r > 0).length / n) * 100 : NaN;
  const r = taken.reduce((a, t) => a + t.r, 0);
  const L = taken.filter((t) => t.side === "LONG");
  const S = taken.filter((t) => t.side === "SHORT");
  const wrOf = (arr: typeof taken) => (arr.length ? ((arr.filter((t) => t.r > 0).length / arr.length) * 100).toFixed(0) : "—");
  const rOf = (arr: typeof taken) => { const x = arr.reduce((a, t) => a + t.r, 0); return (x >= 0 ? "+" : "") + x.toFixed(1) + "R"; };
  const vetoes = w.vetoes4h + w.vetoes1h;
  const shadow = w.shadow4h + w.shadow1h;
  console.log(
    `  ${name.padEnd(12)} ${String(n).padStart(5)}t · WR ${Number.isNaN(wr) ? "  —" : wr.toFixed(1).padStart(4)}% · ${(r >= 0 ? "+" : "") + r.toFixed(1)}R (avg ${n ? (r / n >= 0 ? "+" : "") + (r / n).toFixed(3) : "—"}R) | L ${String(L.length).padStart(4)} ${wrOf(L).padStart(3)}% ${rOf(L).padStart(7)} | S ${String(S.length).padStart(4)} ${wrOf(S).padStart(3)}% ${rOf(S).padStart(7)} | vetoes ${String(vetoes).padStart(4)} (4H ${w.vetoes4h} · 1H ${w.vetoes1h}) shadow ${(shadow >= 0 ? "+" : "") + shadow.toFixed(1)}R`,
  );
}

async function loadKlines(pair: string, interval: "15m" | "1h" | "4h"): Promise<Kline[]> {
  const bars = await getCachedKlines(toMexcSymbol(pair) ? pair : pair, interval, {
    startMs: START_MS,
    endMs: END_MS,
  });
  // getCachedKlines returns cached bars from its stored start; slice to the window.
  return bars
    .filter((b) => b.openTime >= START_MS && b.closeTime <= END_MS)
    .map((b) => ({ ...b, quoteVolume: b.volume, trades: 0, isClosed: true }));
}

async function main(): Promise<void> {
  const pairs = SEP11_25_SNAPSHOT;
  const days = ((END_MS - START_MS) / 86400000).toFixed(1);
  console.log("════════════════ 1H ADVISOR BACKTEST (disk cache) ════════════════");
  console.log(
    `window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 10)} (${days}d) · ${pairs.length} pairs · 15m EMA7/30+MACD-flip entries · SL 1.5%/TP 3% · fees ${FEE_R}R · one pos/pair\n`,
  );

  // ── Load data (cache top-ups the tail only) ──
  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  for (const p of pairs) {
    try { k15.set(p, await loadKlines(p, "15m")); } catch { /* skip pair */ }
    try { k1h.set(p, await getCachedKlines(p, "1h", { startMs: START_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)))); } catch { /* fail open */ }
    try { k4h.set(p, await getCachedKlines(p, "4h", { startMs: START_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline)))); } catch { /* fail open */ }
  }
  const btc1h = await getCachedKlines("BTC", "1h", { startMs: START_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))).catch(() => []);
  const btc4h = await getCachedKlines("BTC", "4h", { startMs: START_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))).catch(() => []);

  // Warm-up bars BEFORE the window so the advisor has its 400-bar context:
  // re-pull each HTF series from (START - 400 bars) for state computation.
  const WARM_4H_MS = ADV_WINDOW * 4 * 3600_000;
  const WARM_1H_MS = ADV_WINDOW * 1 * 3600_000;
  const k1hWarm = new Map<string, Kline[]>();
  const k4hWarm = new Map<string, Kline[]>();
  for (const p of [...pairs, "BTC"]) {
    try {
      k1hWarm.set(p, await getCachedKlines(p, "1h", { startMs: START_MS - WARM_1H_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))));
    } catch { /* fail open */ }
    try {
      k4hWarm.set(p, await getCachedKlines(p, "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))));
    } catch { /* fail open */ }
  }

  // Precompute advisor state maps once (shared across passes).
  console.log("computing advisor states (400-bar windows per closed HTF bar)…");
  const adv4hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
  const adv1hBy = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const p of pairs) {
    const k4 = k4hWarm.get(p);
    const k1 = k1hWarm.get(p);
    if (k4 && k4.length >= 130) adv4hBy.set(p, advisorStates(k4));
    if (k1 && k1.length >= 130) adv1hBy.set(p, advisorStates(k1));
  }
  const btc4hAdv = btc4h.length >= 130 ? advisorStates(k4hWarm.get("BTC") ?? btc4h) : undefined;
  const btc1hAdv = btc1h.length >= 130 ? advisorStates(k1hWarm.get("BTC") ?? btc1h) : undefined;
  console.log(`  4H states: ${adv4hBy.size}/${pairs.length} pairs · 1H states: ${adv1hBy.size}/${pairs.length}\n`);

  // 15m entry bars need warmup before START too — load from WARMUP bars earlier.
  const WARM_15M_MS = WARMUP * 15 * 60_000;
  const k15Warm = new Map<string, Kline[]>();
  for (const p of pairs) {
    try {
      k15Warm.set(p, await getCachedKlines(p, "15m", { startMs: START_MS - WARM_15M_MS, endMs: END_MS }).then((b) => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline))));
    } catch { /* skip pair */ }
  }

  // 1H threshold sweep: hourly flags fire ~3x more often than 4H, so the
  // shipped L2/S1 over-vetoes there. A/B stricter 1H-only thresholds — the
  // 4H layer keeps its shipped L2/S1 in every pass.
  const thArg = process.argv[3];
  const th1hCfg = thArg
    ? (() => { const [l, s] = thArg.split("/").map(Number); return { long: l, short: s }; })()
    : { long: 2, short: 1 };
  console.log(`1H thresholds: L${th1hCfg.long}/S${th1hCfg.short} (4H fixed at L2/S1)\n`);

  const passes: { label: string; adv4h: boolean; adv1h: boolean }[] = [
    { label: "raw (no gate)", adv4h: false, adv1h: false },
    { label: "+ 4H advisor", adv4h: true, adv1h: false },
    { label: "+ 1H advisor", adv4h: false, adv1h: true },
    { label: "STACKED 4H+1H", adv4h: true, adv1h: true },
  ];
  const results = new Map<string, WalkResult>();
  for (const pass of passes) {
    const agg: WalkResult = { trades: [], vetoes4h: 0, vetoes1h: 0, shadow4h: 0, shadow1h: 0 };
    for (const p of pairs) {
      const kl = k15Warm.get(p);
      if (!kl || kl.length < WARMUP + 10) continue;
      const res = runPair(
        kl,
        pass.adv4h ? adv4hBy.get(p) : undefined,
        pass.adv1h ? adv1hBy.get(p) : undefined,
        pass.adv4h ? btc4hAdv : undefined,
        pass.adv1h ? btc1hAdv : undefined,
        { long: 2, short: 1 },
        th1hCfg,
      );
      agg.trades.push(...res.trades);
      agg.vetoes4h += res.vetoes4h;
      agg.vetoes1h += res.vetoes1h;
      agg.shadow4h += res.shadow4h;
      agg.shadow1h += res.shadow1h;
    }
    results.set(pass.label, agg);
  }

  console.log("══ results ══");
  for (const pass of passes) summarize(pass.label, results.get(pass.label)!);

  // ── Marginal analysis: what the 1H layer ADDS on top of the shipped 4H ──
  const stacked = results.get("STACKED 4H+1H")!;
  const fourH = results.get("+ 4H advisor")!;
  const raw = results.get("raw (no gate)")!;
  const rOfArr = (ts: Trade[]) => ts.reduce((a, t) => a + t.r, 0);
  const taken = (ts: Trade[]) => ts.filter((t) => !t.vetoed);
  const baseR = rOfArr(taken(raw.trades));
  const fourR = rOfArr(taken(fourH.trades));
  const stackR = rOfArr(taken(stacked.trades));
  console.log("\n══ 1H marginal value (STACKED vs 4H-only) ══");
  console.log(`  4H-only book:    ${taken(fourH.trades).length}t · ${fourR >= 0 ? "+" : ""}${fourR.toFixed(1)}R  (advisor effect vs raw: ${fourR - baseR >= 0 ? "+" : ""}${(fourR - baseR).toFixed(1)}R)`);
  console.log(`  STACKED book:    ${taken(stacked.trades).length}t · ${stackR >= 0 ? "+" : ""}${stackR.toFixed(1)}R  (advisor effect vs raw: ${stackR - baseR >= 0 ? "+" : ""}${(stackR - baseR).toFixed(1)}R)`);
  console.log(`  1H layer delta:  ${stackR - fourR >= 0 ? "+" : ""}${(stackR - fourR).toFixed(1)}R over ${(stacked.vetoes1h)} 1H vetoes (shadow ${(stacked.shadow1h >= 0 ? "+" : "") + stacked.shadow1h.toFixed(1)}R)`);
  const only1h = stacked.trades.filter((t) => t.vetoed && t.vetoSource === "1h");
  const saved1h = -only1h.filter((t) => (t.shadowR ?? 0) < 0).reduce((a, t) => a + (t.shadowR ?? 0), 0);
  const forgone1h = only1h.filter((t) => (t.shadowR ?? 0) > 0).reduce((a, t) => a + (t.shadowR ?? 0), 0);
  console.log(`  1H-only vetoes:  ${only1h.length}t · saved ${saved1h.toFixed(1)}R on losers · forgone ${forgone1h.toFixed(1)}R on winners`);
  const l1 = only1h.filter((t) => t.side === "LONG");
  const s1 = only1h.filter((t) => t.side === "SHORT");
  const wrOfShadow = (arr: Trade[]) => (arr.length ? `${((arr.filter((t) => (t.shadowR ?? 0) > 0).length / arr.length) * 100).toFixed(0)}%` : "—");
  console.log(`    LONG ${l1.length}t (would-win ${wrOfShadow(l1)}) · SHORT ${s1.length}t (would-win ${wrOfShadow(s1)})`);
  console.log("\nverdict: keep the 1H layer ON only if the STACKED delta is clearly positive with shadow1h dominated by saved losses; else leave advisor1hEnabled off.");
  console.log("(break-even ≈ 36% WR at 2R geometry with fees)");
}

main().catch((e) => { console.error("backtest failed:", e); process.exit(1); });
