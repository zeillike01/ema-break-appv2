/**
 * ENTRY SCORE LAB — backtests the redesigned entry scorer (entry-score.ts)
 * against BOTH incumbents on identical bars, exits, and gates.
 * (2026-09-12, user: "flag the flaws of the scoring system, create your own
 * formula and backtest it.")
 *
 * METHOD — deliberately identical to run-book-comparison.ts so the anchors
 * reproduce and any delta is attributable to the entry rule alone:
 *   · DATA: local kline cache (data/klines) only. 25 tracked pairs, 15m bars;
 *     advisor states from the same 4H/1H series the audited labs use.
 *   · SIGNALS: three mechanics over the same bars —
 *       PROXY  (incumbent #1) — EMA7/30 gate + MACD 12/26/10 flip (EVENT)
 *       ENGINE (incumbent #2) — shipped computeLayer2Signal, price-only (STATE)
 *       SCORE  (new)          — entry-score.decideEntry (STATE), price-only arm:
 *            imbalance = flowBias = 0 (live L1, unavailable offline — same
 *            limitation as the engine arm), volumeZ/rangeSurprise from klines.
 *   · EXITS: SL 1.5% / TP 3% (2R), fees 0.08R, SL-first tie-break, 150-bar cap,
 *     entry at next-bar open — the book's own geometry.
 *   · BOOKS: `sequential` (production rules: one position per pair, 1h cooldown
 *     from last exit) and `independent` (lab convention, anchors).
 *   · GATE: the shipped advisor stack — 4H pair L2/S1 age 4 (+1H btc L3.5/S2.5
 *     age 12 in the 4h+1h rows), identical for every mechanic.
 *   · WINDOWS: Sep 1→12 (IS), Aug20→Sep1, Aug 1→Sep1 (OOS, one = the bleed),
 *     pinned end 2026-09-12T12:00Z; plus 6 × 7-day bucket sign test vs PROXY.
 *
 * Price-only honesty: with imbalance/flow at 0 the new score's momentum term
 * degenerates to the noisy-OR of two dead sources → 0 (by design it degrades
 * gracefully, unlike layer2's ADD where the same outage zeroes two terms).
 * So the offline arm leans on trend + MACD confirm + participation − context.
 * LIVE, the momentum term is the added value this lab cannot see.
 *
 * Usage:
 *   bun run src/lib/run-entry-score-lab.ts
 *   SCORE_START_MS / SCORE_END_MS to pin a window · SCORE_GATE=off|4h|4h+1h
 *   SCORE_GRID=1 to sweep the new score's threshold/weights
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import {
  computeLayer2Signal,
  resolvePaperConfig,
  type StrategyConfig,
} from "./layer2-signal";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type StoredAdvisorMetrics,
} from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import {
  PROXY_WARMUP_BARS,
  emaSeeded,
  macdHistogram,
  proxySignalAt,
  PROXY_EMA_FAST,
  PROXY_EMA_SLOW,
} from "./proxy-signal";
import {
  decideEntry,
  entryScore,
  DEFAULT_ENTRY_PARAMS,
  type EntryScoreParams,
} from "./entry-score";

const START_MS = Number(process.env.SCORE_START_MS) || Date.parse("2026-09-01T00:00:00.000Z");
const END_MS = Number(process.env.SCORE_END_MS) || Date.parse("2026-09-12T12:00:00.000Z");

const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 200;
const ADV_WINDOW = 400;
const ENGINE_BARS = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
const GATE = (process.env.SCORE_GATE ?? "4h") as "off" | "4h" | "4h+1h";
const RUN_GRID = process.env.SCORE_GRID === "1";

// The shipped advisor operating points (stored rows, read 2026-09-12).
const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
  advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const CFG_1H = {
  ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5,
  advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H",
};

// ── helpers (mirroring run-book-comparison.ts) ─────────────────────────────
function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

/** ATR(14) as % of close, Wilder, at bar i. */
function atrPctAt(kl: Kline[], i: number, period = 14): number {
  if (i < period + 1) return 0;
  let atr = 0;
  for (let j = i - period + 1; j <= i; j++) {
    const tr = Math.max(
      kl[j].high - kl[j].low,
      Math.abs(kl[j].high - kl[j - 1].close),
      Math.abs(kl[j].low - kl[j - 1].close),
    );
    atr = j === i - period + 1 ? tr : (atr * (period - 1) + tr) / period;
  }
  const c = kl[i].close;
  return c > 0 ? (atr / c) * 100 : 0;
}

/** 24h quote volume (96 × 15m bars). */
function vol24hAt(kl: Kline[], i: number): number {
  let v = 0;
  for (let j = Math.max(0, i - 95); j <= i; j++) v += kl[j].volume * kl[j].close;
  return v;
}

/**
 * Volume z-score at bar i: log(vol24h) vs its trailing 30-day (2880-bar)
 * median, scaled by MAD. Captures "participation is abnormal for THIS coin"
 * without an absolute USD threshold.
 */
function volumeZAt(kl: Kline[], i: number): number {
  const N = 2880;
  if (i < 200) return 0;
  const logs: number[] = [];
  for (let j = Math.max(0, i - N + 1); j <= i; j += 4) { // sample every 4th bar for speed
    const v = vol24hAt(kl, j);
    if (v > 0) logs.push(Math.log(v));
  }
  if (logs.length < 50) return 0;
  const sorted = [...logs].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const dev = logs.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = dev[Math.floor(dev.length / 2)] || 1e-9;
  const cur = Math.log(Math.max(vol24hAt(kl, i), 1e-9));
  return (cur - med) / (1.4826 * mad);
}

type Side = "LONG" | "SHORT";
interface Signal { barIdx: number; side: Side; signalTime: number }
interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number }

function simExit(kl: Kline[], start: number, side: Side): { r: number; exitIdx: number } | null {
  if (start >= kl.length) return null;
  const e = kl[start].open;
  const sl = side === "LONG" ? e * (1 - SL_PCT) : e * (1 + SL_PCT);
  const tp = side === "LONG" ? e * (1 + TP_PCT) : e * (1 - TP_PCT);
  const tpR = TP_PCT / SL_PCT;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (side === "LONG" ? b.low <= sl : b.high >= sl) return { r: -1 - FEE_R, exitIdx: i };
    if (side === "LONG" ? b.high >= tp : b.low <= tp) return { r: tpR - FEE_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  return { r: ((side === "LONG" ? last - e : e - last) / e) / SL_PCT - FEE_R, exitIdx: j };
}

type Allowed = (pair: string, side: Side, signalTime: number) => boolean;

function independentBook(kl: Kline[], pair: string, sigs: Signal[], ok: Allowed): Trade[] {
  const out: Trade[] = [];
  for (const s of sigs) {
    if (!ok(pair, s.side, s.signalTime)) continue;
    const ex = simExit(kl, s.barIdx + 1, s.side);
    if (!ex) continue;
    out.push({ pair, side: s.side, signalTime: s.signalTime, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
  }
  return out;
}

function sequentialBook(kl: Kline[], pair: string, sigs: Signal[], ok: Allowed): Trade[] {
  const out: Trade[] = [];
  let flatFrom = -Infinity;
  let busyUntilIdx = -1;
  for (const s of sigs) {
    if (s.barIdx <= busyUntilIdx) continue;
    if (s.signalTime < flatFrom) continue;
    if (!ok(pair, s.side, s.signalTime)) continue;
    const ex = simExit(kl, s.barIdx + 1, s.side);
    if (!ex) continue;
    out.push({ pair, side: s.side, signalTime: s.signalTime, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
    busyUntilIdx = ex.exitIdx;
    flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
  }
  return out;
}

interface Book { n: number; wr: number; sumR: number; maxDD: number }
function summarize(taken: Trade[]): Book {
  const n = taken.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, maxDD: 0 };
  const wins = taken.filter((e) => e.r > 0).length;
  const sumR = taken.reduce((a, e) => a + e.r, 0);
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const e of chrono) {
    cum += e.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return { n, wr: (wins / n) * 100, sumR, maxDD };
}

function advisorStates(kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kl.slice(lo, i + 1), cfg);
    if (st) {
      m.set(st.barTime, {
        longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons,
        shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons,
      });
    }
  }
  return m;
}

/** Newest stored verdict with barTime <= t. Stateless (shared across books). */
function mkLookup(m: Map<number, StoredAdvisorMetrics>) {
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number) => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return best >= 0 ? m.get(keys[best]) : undefined;
  };
}

// ── the three mechanics ────────────────────────────────────────────────────

function proxySignals(kl: Kline[]): Signal[] {
  const closes = kl.map((k) => k.close);
  const hist = macdHistogram(closes);
  const emaFastArr = emaSeeded(closes, PROXY_EMA_FAST);
  const emaSlowArr = emaSeeded(closes, PROXY_EMA_SLOW);
  const out: Signal[] = [];
  for (let i = PROXY_WARMUP_BARS; i < kl.length - 1; i++) {
    if (kl[i].closeTime < START_MS) continue;
    const s = proxySignalAt(closes, i, { hist, emaFastArr, emaSlowArr });
    if (!s) continue;
    out.push({ barIdx: i, side: s.side, signalTime: kl[i].closeTime });
  }
  return out;
}

function engineSignals(kl: Kline[], cfg: StrategyConfig): Signal[] {
  const closesAll = kl.map((k) => k.close);
  const out: Signal[] = [];
  for (let i = WARMUP; i < kl.length - 1; i++) {
    if (kl[i].closeTime < START_MS) continue;
    const from = Math.max(0, i + 1 - ENGINE_BARS);
    const candleRangePct = kl[i].close > 0 ? ((kl[i].high - kl[i].low) / kl[i].close) * 100 : 0;
    const sig = computeLayer2Signal(
      closesAll.slice(from, i + 1),
      0, 0, null,
      atrPctAt(kl, i),
      candleRangePct,
      0,
      vol24hAt(kl, i),
      cfg,
    );
    if (!sig.side) continue;
    out.push({ barIdx: i, side: sig.side, signalTime: kl[i].closeTime });
  }
  return out;
}

/** EMA series + MACD hist as % of price, precomputed once per pair. */
interface ScoreContext { emaF: number[]; emaS: number[]; histPct: number[]; closes: number[] }
function scoreContext(kl: Kline[]): ScoreContext {
  const closes = kl.map((k) => k.close);
  const emaF = emaSeeded(closes, 7);
  const emaS = emaSeeded(closes, 30);
  const hist = macdHistogram(closes);
  const histPct = hist.map((h, i) => (closes[i] > 0 ? (h / closes[i]) * 100 : 0));
  return { emaF, emaS, histPct, closes };
}

/**
 * The new scorer in BOTH modes:
 *   state — decideEntry on every bar (comparable to the shipped engine)
 *   event — only bars where a side's score CROSSES minScore from below
 *           (comparable to the proxy mechanic's MACD flip)
 * The event mode is the honest version of this formula: a state scorer
 * re-asserts the trend on most bars and dilutes its per-trade edge to zero.
 */
function scoreSignals(kl: Kline[], ctx: ScoreContext, p: EntryScoreParams, mode: "state" | "event"): Signal[] {
  const out: Signal[] = [];
  let prev: { longScore: number; shortScore: number } | null = null;
  for (let i = WARMUP; i < kl.length - 1; i++) {
    if (kl[i].closeTime < START_MS) continue;
    const ef = ctx.emaF[i], es = ctx.emaS[i], close = ctx.closes[i];
    if (!Number.isFinite(ef) || !Number.isFinite(es) || ef <= 0 || close <= 0) continue;
    const inp = {
      emaGapPct: ((ef - es) / es) * 100,
      imbalance: 0,   // live L1, unavailable offline (same as the engine arm)
      flowBias: 0,    // live L1, unavailable offline
      macdHistFrac: ctx.histPct[i] / 100,
      volumeZ: volumeZAt(kl, i),
      stretchPct: ((close - ef) / ef) * 100, // RAW signed gap; scorer applies the side sign
      rangeSurprise: atrPctAt(kl, i) > 0
        ? (((kl[i].high - kl[i].low) / kl[i].close) * 100) / atrPctAt(kl, i) - 1
        : 0,
    };
    const d = decideEntry(inp, p, mode === "event" ? prev : undefined);
    prev = { longScore: d.longScore, shortScore: d.shortScore };
    if (!d.side) continue;
    out.push({ barIdx: i, side: d.side, signalTime: kl[i].closeTime });
  }
  return out;
}

const r0 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}R`;
const pct = (v: number) => (Number.isNaN(v) ? "  —  " : `${v.toFixed(1)}%`);

async function main(): Promise<void> {
  const t0 = Date.now();
  const pairs = SEP11_25_SNAPSHOT;

  const storedCfg: Record<string, any> | null = process.env.ENGINE_CFG_JSON
    ? JSON.parse(process.env.ENGINE_CFG_JSON)
    : null;
  const cfg: StrategyConfig = resolvePaperConfig(storedCfg);
  const engineCfg: StrategyConfig = { ...cfg, shortFlowGate: false };

  console.log("════════ ENTRY SCORE LAB — new formula vs both incumbents ════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 16).replace("T", " ")}Z · ${pairs.length} pairs · gate ${GATE}`);
  console.log(`exits: SL ${(SL_PCT * 100).toFixed(2)}% / TP ${(TP_PCT * 100).toFixed(2)}% (2R) · fees ${FEE_R}R · 150-bar cap · next-bar-open entry`);
  console.log(`sequential rules: 1 open position per pair · 60min cooldown from previous exit\n`);

  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = START_MS - WARMUP * TF_MS["15m"] - 2880 * TF_MS["15m"]; // extra for the volume z window
  const sinceAdv = (tf: string) => START_MS - ADV_WINDOW * TF_MS[tf];
  for (const p of pairs) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: END_MS })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: sinceAdv("4h"), endMs: END_MS })); if (b.length >= 130) k4h.set(p, b); } catch { /* */ }
  }
  try { const b = toK(await getCachedKlines("BTC", "4h", { startMs: sinceAdv("4h"), endMs: END_MS })); if (b.length >= 130) k4h.set("BTC", b); } catch { /* */ }
  try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set("BTC", b); } catch { /* */ }
  console.log(`loaded ${k15.size} 15m · ${k1h.size} 1h · ${k4h.size} 4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  if (GATE === "4h+1h") for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states computed in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const allowed: Allowed = (pair, side, signalTime) => {
    if (GATE === "off") return true;
    const th4 = side === "LONG" ? 2 : 1;
    const v4 = advisorVetoForMode(
      lookups.get(`4h:${pair}`)?.(signalTime), lookups.get("4h:BTC")?.(signalTime),
      side, th4, "both",
    );
    if (v4.status === "veto") return false;
    if (GATE === "4h+1h") {
      const th1 = side === "LONG" ? 3.5 : 2.5;
      const v1 = advisorVetoForMode(
        lookups.get(`1h:${pair}`)?.(signalTime), lookups.get("1h:BTC")?.(signalTime),
        side, th1, "btc",
      );
      if (v1.status === "veto") return false;
    }
    return true;
  };

  // Precompute per-pair contexts for the score mechanic.
  const ctxs = new Map<string, ScoreContext>();
  for (const p of pairs) {
    const kl = k15.get(p);
    if (kl) ctxs.set(p, scoreContext(kl));
  }

  function buildAll(p: EntryScoreParams, mode: "state" | "event"): { name: string; sigs: Map<string, Signal[]> }[] {
    const proxy = new Map<string, Signal[]>();
    const engine = new Map<string, Signal[]>();
    const score = new Map<string, Signal[]>();
    for (const p2 of pairs) {
      const kl = k15.get(p2);
      if (!kl) continue;
      proxy.set(p2, proxySignals(kl));
      engine.set(p2, engineSignals(kl, engineCfg));
      const ctx = ctxs.get(p2);
      if (ctx) score.set(p2, scoreSignals(kl, ctx, p, mode));
    }
    return [
      { name: "PROXY", sigs: proxy },
      { name: "ENGINE", sigs: engine },
      { name: `SCORE(${mode})`, sigs: score },
    ];
  }

  type Row = { name: string; book: Book; long: Book; short: Book; trades: Trade[] };
  function runBooks(mechanics: { name: string; sigs: Map<string, Signal[]> }[]): Row[] {
    const rows: Row[] = [];
    for (const m of mechanics) {
      for (const style of ["independent", "sequential"] as const) {
        for (const gated of [false, true]) {
          const taken: Trade[] = [];
          for (const p of pairs) {
            const kl = k15.get(p), sigs = m.sigs.get(p);
            if (!kl || !sigs) continue;
            const ok: Allowed = gated ? allowed : () => true;
            taken.push(...(style === "independent" ? independentBook(kl, p, sigs, ok) : sequentialBook(kl, p, sigs, ok)));
          }
          rows.push({
            name: `${m.name.padEnd(6)} ${style.padEnd(11)} ${gated ? `gated(${GATE})` : "raw      "}`,
            book: summarize(taken),
            long: summarize(taken.filter((e) => e.side === "LONG")),
            short: summarize(taken.filter((e) => e.side === "SHORT")),
            trades: taken,
          });
        }
      }
    }
    return rows;
  }

  function printRows(rows: Row[]) {
    console.log("mechanic  book style  gate              n      WR      sumR    avgR     maxDD");
    for (const r of rows) {
      const avg = r.book.n ? r.book.sumR / r.book.n : 0;
      console.log(
        `${r.name.padEnd(36)} ${String(r.book.n).padStart(6)} ${pct(r.book.wr).padStart(7)} ${r0(r.book.sumR).padStart(9)} ${avg.toFixed(3).padStart(7)} ${("−" + r.book.maxDD.toFixed(1) + "R").padStart(9)}`,
      );
    }
    console.log("\nper side (sequential, gated):");
    for (const r of rows.filter((x) => x.name.includes("sequential") && x.name.includes("gated"))) {
      console.log(`  ${r.name.padEnd(36)} LONG ${String(r.long.n).padStart(5)}t ${pct(r.long.wr).padStart(6)} ${r0(r.long.sumR).padStart(9)} | SHORT ${String(r.short.n).padStart(5)}t ${pct(r.short.wr).padStart(6)} ${r0(r.short.sumR).padStart(9)}`);
    }
  }

  // ── headline run ──
  const params: EntryScoreParams = { ...DEFAULT_ENTRY_PARAMS };
  for (const mode of ["event", "state"] as const) {
    const mechanics = buildAll(params, mode);
    const rows = runBooks(mechanics);
    console.log(`════════ HEAD-TO-HEAD — SCORE mode ${mode.toUpperCase()} ════════`);
    printRows(rows);
    // Overlap: SCORE vs PROXY (sequential, gated) — is it the same book?
    const seqGated = rows.filter((x) => x.name.includes("sequential") && x.name.includes("gated"));
    if (seqGated.length === 3) {
      const key = (e: Trade) => `${e.pair}|${e.side}|${e.signalTime}`;
      const [pr, en, sc] = seqGated;
      const pS = new Set(pr.trades.map(key)), eS = new Set(en.trades.map(key)), sS = new Set(sc.trades.map(key));
      const inter = (a: Set<string>, b: Set<string>) => { let n = 0; for (const k of a) if (b.has(k)) n++; return n; };
      console.log(`\nOVERLAP (sequential, gated): proxy∩score ${inter(pS, sS)} of proxy ${pS.size} · engine∩score ${inter(eS, sS)} of engine ${eS.size} · all three ${[...pS].filter((k) => eS.has(k) && sS.has(k)).length}`);
      const scoreOnly = sc.trades.filter((e) => !pS.has(key(e)));
      const sh = summarize(scoreOnly);
      console.log(`  score-only trades (not in proxy book): ${sh.n}t · WR ${pct(sh.wr)} · ${r0(sh.sumR)} · maxDD −${sh.maxDD.toFixed(1)}R`);
    }
    console.log("");
  }

  // ── OVERLAY TEST — do the new formula's TERMS add value on the better incumbent?
  // The full score loses to the proxy mechanic offline; the targeted question is
  // whether its participation (volumeZ) and context (rangeSurprise) terms work
  // as VETOES layered on the proxy's signals. Each overlay is a veto the proxy
  // book does not have today.
  {
    console.log("════════ TERM OVERLAYS ON THE PROXY MECHANIC (sequential, gated) ════════");
    const variants: { label: string; keep: (z: number, rs: number, stretch: number) => boolean }[] = [
      { label: "proxy (no overlay)          ", keep: () => true },
      { label: "+ volumeZ ≥ 0 (live tape)     ", keep: (z) => z >= 0 },
      { label: "+ volumeZ ≥ 1 (active tape)    ", keep: (z) => z >= 1 },
      { label: "+ rangeSurprise ≤ 1 (≤2× ATR)   ", keep: (_z, rs) => rs <= 1 },
      { label: "+ stretch ≤ 1.2% (anti-chase)   ", keep: (_z, _rs, st) => st <= 1.2 },
      { label: "+ volZ≥0 AND surprise≤1         ", keep: (z, rs) => z >= 0 && rs <= 1 },
      { label: "+ volZ≥0 AND stretch≤1.2        ", keep: (z, _rs, st) => z >= 0 && st <= 1.2 },
    ];
    for (const p2 of pairs) {
      const kl = k15.get(p2);
      if (!kl) continue;
      const sigs = proxySignals(kl);
      const out: Signal[] = [];
      for (const s of sigs) {
        const z = volumeZAt(kl, s.barIdx);
        const atr = atrPctAt(kl, s.barIdx);
        const rs = atr > 0 ? (((kl[s.barIdx].high - kl[s.barIdx].low) / kl[s.barIdx].close) * 100) / atr - 1 : 0;
        const ef = ctxs.get(p2)?.emaF[s.barIdx] ?? kl[s.barIdx].close;
        const st = Math.abs(((kl[s.barIdx].close - ef) / ef) * 100);
        if (!variants.every(() => true) ) continue; // no-op guard
        out.push(s); // stash raw; filtering happens per variant below
      }
      // annotate signals with their term values once
      (kl as unknown as { __ann?: Map<number, { z: number; rs: number; st: number }> }).__ann = new Map(
        sigs.map((s) => {
          const z = volumeZAt(kl, s.barIdx);
          const atr = atrPctAt(kl, s.barIdx);
          const rs = atr > 0 ? (((kl[s.barIdx].high - kl[s.barIdx].low) / kl[s.barIdx].close) * 100) / atr - 1 : 0;
          const ef = ctxs.get(p2)?.emaF[s.barIdx] ?? kl[s.barIdx].close;
          return [s.barIdx, { z, rs, st: Math.abs(((kl[s.barIdx].close - ef) / ef) * 100) }];
        }),
      );
    }
    for (const v of variants) {
      const taken: Trade[] = [];
      for (const p2 of pairs) {
        const kl = k15.get(p2);
        if (!kl) continue;
        const ann = (kl as unknown as { __ann?: Map<number, { z: number; rs: number; st: number }> }).__ann;
        const sigs = proxySignals(kl).filter((s) => {
          const a = ann?.get(s.barIdx);
          if (!a) return false;
          return v.keep(a.z, a.rs, a.st);
        });
        taken.push(...sequentialBook(kl, p2, sigs, allowed));
      }
      const b = summarize(taken);
      const avg = b.n ? b.sumR / b.n : 0;
      console.log(`  ${v.label} n ${String(b.n).padStart(5)} WR ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(9)} avg ${avg.toFixed(3)} maxDD −${b.maxDD.toFixed(1)}R`);
    }
    console.log("");
  }

  // ── parameter grid for the new score ──
  if (RUN_GRID) {
    console.log("\n════════ SCORE PARAMETER GRID (sequential, gated) ════════");
    const variants: { label: string; p: EntryScoreParams; mode: "state" | "event" }[] = [
      { label: "default (min 30/margin 8)", p: { ...params }, mode: "event" },
      { label: "default · STATE mode", p: { ...params }, mode: "state" },
      { label: "minScore 24", p: { ...params, minScore: 24 }, mode: "event" },
      { label: "minScore 36", p: { ...params, minScore: 36 }, mode: "event" },
      { label: "minScore 42", p: { ...params, minScore: 42 }, mode: "event" },
      { label: "minScore 50", p: { ...params, minScore: 50 }, mode: "event" },
      { label: "margin 4", p: { ...params, minMargin: 4 }, mode: "event" },
      { label: "margin 15", p: { ...params, minMargin: 15 }, mode: "event" },
      { label: "trend-heavy wT .55", p: { ...params, wTrend: 0.55, wMomentum: 0.2, wConfirm: 0.15, wParticipation: 0.1 }, mode: "event" },
      { label: "confirm-heavy wC .35", p: { ...params, wConfirm: 0.35, wTrend: 0.3, wMomentum: 0.2, wParticipation: 0.15 }, mode: "event" },
      { label: "tight context (x0 .4/λ1.2)", p: { ...params, ctxStretch0: 0.4, ctxStretchScale: 1.2 }, mode: "event" },
      { label: "loose context (x0 1.0/λ3)", p: { ...params, ctxStretch0: 1.0, ctxStretchScale: 3.0 }, mode: "event" },
      { label: "no participation", p: { ...params, wParticipation: 0, wTrend: 0.45, wMomentum: 0.25, wConfirm: 0.3 }, mode: "event" },
      { label: "gap τ .10 (faster trend)", p: { ...params, tauGap: 0.1 }, mode: "event" },
      { label: "gap τ .25 (slower trend)", p: { ...params, tauGap: 0.25 }, mode: "event" },
    ];
    for (const v of variants) {
      const sigs = new Map<string, Signal[]>();
      for (const p2 of pairs) {
        const kl = k15.get(p2), ctx = ctxs.get(p2);
        if (kl && ctx) sigs.set(p2, scoreSignals(kl, ctx, v.p, v.mode));
      }
      for (const style of ["seq", "ind"] as const) {
        const taken: Trade[] = [];
        for (const p2 of pairs) {
          const kl = k15.get(p2), s = sigs.get(p2);
          if (!kl || !s) continue;
          taken.push(...(style === "seq" ? sequentialBook(kl, p2, s, allowed) : independentBook(kl, p2, s, allowed)));
        }
        const b = summarize(taken);
        const avg = b.n ? b.sumR / b.n : 0;
        console.log(`  ${v.label.padEnd(30)} ${style.padEnd(4)} n ${String(b.n).padStart(5)} WR ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(9)} avg ${avg.toFixed(3)} maxDD −${b.maxDD.toFixed(1)}R`);
      }
    }
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("entry score lab failed:", e); process.exit(1); });
