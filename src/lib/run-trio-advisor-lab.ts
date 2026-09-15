/**
 * TRIO ADVISOR LAB — a THIRD advisor layer on 15m, plus per-layer sweet-spot
 * sweeps, measured against the September window.
 * (2026-09-12, user request: "let's make another advisor in 15 mins same as
 * 1 hour, sweep all, find the sweetest spot in each advisor, backtest Sep 1 →
 * now — let's see if the trio can veto more losing trades.")
 *
 * Method — identical harness to run-1h-mode-ab.ts so the numbers are directly
 * comparable to the audited 4H/1H books:
 *   - DATA: local kline cache only (data/klines), no MEXC history fetches.
 *   - ENTRIES: 15m EMA(7/30) trend gate + MACD(12,26,9) histogram flip,
 *     computed ONCE and reused by every configuration (the A/B property).
 *   - EXITS: SL 1.5% / TP 3% (2R), fees 0.08R, SL-first, 150-bar (~37.5h) cap.
 *   - LAYERS: the SHIPPED detector (evaluateAdvisor) on 15m / 1h / 4h, each
 *     with its OWN detector config, per-side thresholds and INPUT MODE. A
 *     signal is taken only when every enabled layer allows it.
 *   - JOIN: newest bar of the layer's own TF with closeTime <= signal close,
 *     exactly the lookup the live engines do.
 *
 * PINNED STACK (the requested "current stack"): 4H = mode "pair", 1H = mode
 * "btc" — the best cell of run-1h-mode-ab.ts. The 15m layer is the variable.
 *
 * WHY THE SWEEPS ARE SHAPED LIKE THIS: recomputing a layer's per-bar state is
 * the only expensive step (400-bar trailing window per closed bar, per pair).
 * A detector variant (age / MACD weight / StochRSI) changes those states; the
 * vote→veto step (per-side thresholds + input mode) does NOT — it re-reads the
 * same stored votes. So each detector variant computes its states once and then
 * evaluates the whole threshold × mode grid for free.
 *
 * OUTPUT: for every variant, the 2-layer baseline book, the trio book, the
 * layer's marginal ΔR and ΔmaxDD, plus the trades the new layer blocked
 * (count · WR · R) — i.e. "did it veto losers". Rows print AS THEY FINISH, so
 * a timeout still leaves the completed variants.
 *
 * Usage:
 *   bun run src/lib/run-trio-advisor-lab.ts                 # default trio run
 *   TRIO_SWEEP=1 bun run src/lib/run-trio-advisor-lab.ts    # sweep the 15m layer
 *   TRIO_SWEEP_LAYER=1h TRIO_SWEEP=1 bun run ...            # sweep the 1H layer
 *   shards: TRIO_SHARD=0/3 (index/count over the variant list)
 *   pinning: TRIO_END_MS, TRIO_SL_PCT, TRIO_TP_PCT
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

// Window. Both ends are overridable so a configuration found on the sweep
// window can be re-checked OUT OF SAMPLE (e.g. TRIO_START_MS=2026-08-20
// TRIO_END_MS=<Sep 1 ms>) — an in-sample sweep over ~200 combinations on 12
// days of data will always produce a flattering winner, and only a window it
// never saw can tell an edge from curve-fitting.
const START_MS = process.env.TRIO_START_MS
  ? Date.parse(`${process.env.TRIO_START_MS}T00:00:00.000Z`)
  : Date.parse("2026-09-01T00:00:00.000Z");
if (Number.isNaN(START_MS)) throw new Error("bad TRIO_START_MS");
const END_MS = Number(process.env.TRIO_END_MS) || Date.now();

const SL_PCT = Number(process.env.TRIO_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.TRIO_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150; // 150 × 15m ≈ 37.5h
const WARMUP = 60; // MACD 26/9 + EMA30 warmup on 15m
const ADV_WINDOW = 400; // bars per advisor state — the production fetch size

type Tf = "15m" | "1h" | "4h";
type Mode = "pair" | "btc" | "both";
type AdvisorCfg = Parameters<typeof evaluateAdvisor>[1];
type Thresholds = { long: number; short: number };

const TF_MS: Record<Tf, number> = { "15m": 15 * 60_000, "1h": 3600_000, "4h": 4 * 3600_000 };

// ── Layer configs ───────────────────────────────────────────────────────────
// 4H: the shipped live setting (thresholds L2/S1).
const CFG_4H: AdvisorCfg = {
  advisorVetoThreshold: 2,
  // WIRED 4 (2026-09-12) — the lab is pinned to the shipped detector, so a
  // future sweep starts from what actually runs instead of the old default.
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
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
  advisorTfLabel: "4H",
};
const TH_4H: Thresholds = { long: 2, short: 1 };

// 1H: the wired swept sweet spot (see run-1h-*-sweep.ts).
const CFG_1H: AdvisorCfg = {
  ...CFG_4H,
  // WIRED 12 (2026-09-12), was 8.
  advisorDivergenceAgeBars: 12,
  advisorMacdWeight: 0.5,
  advisorStochRsiRsiPeriod: 8,
  advisorStochRsiStochPeriod: 8,
  advisorTfLabel: "1H",
};
const TH_1H: Thresholds = { long: 3.5, short: 2.5 };

// 15m: the NEW layer. Starts from the 1H operating point and is swept below —
// 15m bars are 4x denser, so flags fire more often and the vote distribution
// shifts (the same reason the 1H layer needed w0.5 and higher thresholds).
const CFG_15M: AdvisorCfg = {
  ...CFG_1H,
  advisorDivergenceAgeBars: 8,
  advisorMacdWeight: 0.5,
  advisorTfLabel: "15M",
};
const TH_15M: Thresholds = { long: 3.5, short: 2.5 };

// Pinned stack modes. Overridable because the LAB'S assumption and the STORED
// config can differ — audited 2026-09-12: both books actually have
// advisorMode="both" and advisor1hEnabled unset (1H layer OFF), i.e. the live
// stack is 4H(both) alone, NOT the 4H(pair)+1H(btc) pair these experiments were
// tuned against. TRIO_MODE_4H / TRIO_MODE_1H / TRIO_1H_OFF let a run reproduce
// the real book so a change can be justified against what is actually live.
const MODE_4H: Mode = (process.env.TRIO_MODE_4H as Mode) ?? "pair";
const MODE_1H: Mode = (process.env.TRIO_MODE_1H as Mode) ?? "btc";
const MODE_15M: Mode = "btc";
const LAYER_1H_OFF = process.env.TRIO_1H_OFF === "1";

// ── Helpers ─────────────────────────────────────────────────────────────────
function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

function toStored(s: AdvisorPairState): StoredAdvisorMetrics {
  return {
    longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
    shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
  };
}

/**
 * Advisor state per closed HTF bar over the trailing ADV_WINDOW bars
 * (production parity: the cron fetches 400 closed bars and evaluates the tail).
 *
 * LEADING-EDGE NOTE (audit, 2026-09-12): by default states are only emitted for
 * bars at/after START_MS, so the first hours of every window trade with NO
 * verdict from the slower layers (a 4H state cannot exist until the first 4H
 * close after the window opens). Live, that gap does not exist — the advisor
 * doc is continuous, so an entry at 00:15 already reads the 20:00 4H bar. The
 * gap is therefore a measurement artifact, not leakage (nothing after the
 * signal bar is ever read), and it is IDENTICAL across every arm compared, so
 * marginal deltas are unaffected. TRIO_ARM_LEADING=1 arms the leading edge by
 * emitting states for the whole loaded window (the lookup still only ever
 * returns the newest state <= the signal's closeTime, so no future bar can be
 * read) — used to quantify the artifact rather than assume it's negligible.
 */
function advisorStates(kHtf: Kline[], cfg: AdvisorCfg): Map<number, StoredAdvisorMetrics> {
  const armLeading = process.env.TRIO_ARM_LEADING === "1";
  const map = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kHtf.length; i++) {
    if (!armLeading && kHtf[i].closeTime < START_MS) continue;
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

interface Entry { pair: string; side: "LONG" | "SHORT"; closeTime: number; r: number }

function buildEntries(kl: Kline[], pair: string): Entry[] {
  const closes = kl.map((k) => k.close);
  const ema7 = emaSeries(closes, 7);
  const ema30 = emaSeries(closes, 30);
  const hist = macdHist(closes);
  const entries: Entry[] = [];
  const tpR = TP_PCT / SL_PCT;

  const simExit = (start: number, side: "LONG" | "SHORT"): number | null => {
    if (start >= kl.length) return null;
    const e = kl[start].open;
    const sl = side === "LONG" ? e * (1 - SL_PCT) : e * (1 + SL_PCT);
    const tp = side === "LONG" ? e * (1 + TP_PCT) : e * (1 - TP_PCT);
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
    const h0 = hist[i - 1], h1 = hist[i];
    if (!Number.isFinite(h0) || !Number.isFinite(h1)) continue;
    const side = h0 < 0 && h1 >= 0 && ema7[i] > ema30[i] ? "LONG"
      : h0 > 0 && h1 <= 0 && ema7[i] < ema30[i] ? "SHORT" : null;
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

// ── Layer instances ─────────────────────────────────────────────────────────
interface Layer {
  tf: Tf;
  cfg: AdvisorCfg;
  th: Thresholds;
  mode: Mode;
  pair: Map<string, Map<number, StoredAdvisorMetrics>>;
  btc?: Map<number, StoredAdvisorMetrics>;
  pairAt: Map<string, (t: number) => StoredAdvisorMetrics | undefined>;
  btcAt: (t: number) => StoredAdvisorMetrics | undefined;
}

function indexLayer(l: Layer): Layer {
  const pairAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of l.pair) pairAt.set(p, mkLookup(m));
  return { ...l, pairAt, btcAt: mkLookup(l.btc) };
}

function allows(l: Layer, e: Entry): boolean {
  const th = e.side === "LONG" ? l.th.long : l.th.short;
  return advisorVetoForMode(l.pairAt.get(e.pair)?.(e.closeTime), l.btcAt(e.closeTime), e.side, th, l.mode).status !== "veto";
}

function applyStack(entries: Entry[], layers: Layer[]): Entry[] {
  return entries.filter((e) => layers.every((l) => allows(l, e)));
}

// ── Sweep grids ─────────────────────────────────────────────────────────────
// Detector variants: each one recomputes the swept layer's states. Kept tight
// because every variant costs a full 400-bar trailing-window pass per pair.
interface DetectorVariant { label: string; cfg: Partial<AdvisorCfg> }

function detectiveVariants(layer: Tf): DetectorVariant[] {
  if (layer === "15m") {
    return [
      { label: "12 · w0.25 · 8/8", cfg: { advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.25, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "12 · w0.5 · 8/8", cfg: { advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "8 · w0.25 · 8/8", cfg: { advisorDivergenceAgeBars: 8, advisorMacdWeight: 0.25, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "8 · w0.5 · 8/8", cfg: { advisorDivergenceAgeBars: 8, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "16 · w0.25 · 8/8", cfg: { advisorDivergenceAgeBars: 16, advisorMacdWeight: 0.25, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "16 · w0.5 · 8/8", cfg: { advisorDivergenceAgeBars: 16, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "24 · w0.25 · 8/8", cfg: { advisorDivergenceAgeBars: 24, advisorMacdWeight: 0.25, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
      { label: "12 · w0.25 · 14/14", cfg: { advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.25, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14 } },
      { label: "12 · w1 · 8/8", cfg: { advisorDivergenceAgeBars: 12, advisorMacdWeight: 1, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8 } },
    ];
  }
  if (layer === "1h") {
    return [
      { label: "8 · w0.5 · 8/8 (shipped)", cfg: {} },
      { label: "8 · w0.25 · 8/8", cfg: { advisorMacdWeight: 0.25 } },
      { label: "12 · w0.5 · 8/8", cfg: { advisorDivergenceAgeBars: 12 } },
      { label: "6 · w0.5 · 8/8", cfg: { advisorDivergenceAgeBars: 6 } },
      { label: "8 · w0.5 · 14/14", cfg: { advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14 } },
    ];
  }
  return [
    { label: "6 · w1 · 14/14 (shipped)", cfg: {} },
    { label: "6 · w0.5 · 14/14", cfg: { advisorMacdWeight: 0.5 } },
    { label: "10 · w1 · 14/14", cfg: { advisorDivergenceAgeBars: 10 } },
    { label: "4 · w1 · 14/14", cfg: { advisorDivergenceAgeBars: 4 } },
  ];
}

// Threshold grid. The upper rows matter: on 15m the flag families fire so
// often that the veto is nearly always satisfied, so the sweep has to reach
// the top of the reachable vote range (with weights 2/0.5/1 the maximum is
// ~8 votes) before "this layer can't help" is a real conclusion rather than
// a truncated search.
const TH_GRID: Thresholds[] = [
  { long: 2, short: 1 },
  { long: 2.5, short: 1.5 },
  { long: 3, short: 2 },
  { long: 3.5, short: 2.5 },
  { long: 4, short: 3 },
  { long: 5, short: 4 },
  { long: 6, short: 5 },
  { long: 7, short: 6 },
];
const MODE_GRID: Mode[] = ["btc", "both", "pair"];

// ── Main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  const pairs = SEP11_25_SNAPSHOT;
  const sweepLayer = (process.env.TRIO_SWEEP_LAYER as Tf | undefined) ?? "15m";
  const shard = process.env.TRIO_SHARD ?? "";
  const [shardIdx, shardCount] = shard.includes("/")
    ? shard.split("/").map(Number)
    : [0, 1];

  console.log("════════ TRIO ADVISOR LAB — 4H(pair) + 1H(btc) + 15m layer ════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 16).replace("T", " ")}Z · ${pairs.length} pairs`);
  console.log(`geometry SL ${(SL_PCT * 100).toFixed(2)}% / TP ${(TP_PCT * 100).toFixed(2)}% (${(TP_PCT / SL_PCT).toFixed(1)}R) · fees ${FEE_R}R · hold cap ${MAX_HOLD}×15m`);
  console.log(`pinned: 4H mode=${MODE_4H} L${TH_4H.long}/S${TH_4H.short} · 1H ${LAYER_1H_OFF ? "OFF" : `mode=${MODE_1H} L${TH_1H.long}/S${TH_1H.short}`}\n`);

  // ── Load ──
  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  let btc1h: Kline[] | undefined;
  let btc4h: Kline[] | undefined;
  let btc15m: Kline[] | undefined;

  const sinceOf = (tf: Tf) => START_MS - ADV_WINDOW * TF_MS[tf];
  try {
    const b = toK(await getCachedKlines("BTC", "4h", { startMs: sinceOf("4h"), endMs: END_MS }));
    if (b.length >= 130) btc4h = b;
  } catch { /* fail open */ }
  try {
    const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceOf("1h"), endMs: END_MS }));
    if (b.length >= 130) btc1h = b;
  } catch { /* fail open */ }
  // BTC's 15m series — the 15m layer scores BTC on ITS OWN timeframe, exactly
  // like the 4H layer reads BTC 4H and the 1H layer reads BTC 1H. Reusing the
  // 1H series here would silently feed 1H pivots into a 15m vote.
  try {
    const b = toK(await getCachedKlines("BTC", "15m", { startMs: sinceOf("15m"), endMs: END_MS }));
    if (b.length >= 130) btc15m = b;
  } catch { /* fail open */ }

  for (const p of pairs) {
    try {
      const b = toK(await getCachedKlines(p, "15m", { startMs: START_MS - WARMUP * TF_MS["15m"], endMs: END_MS }));
      if (b.length >= WARMUP + 10) k15.set(p, b);
    } catch { /* skip */ }
    try {
      const b = toK(await getCachedKlines(p, "1h", { startMs: sinceOf("1h"), endMs: END_MS }));
      if (b.length >= 130) k1h.set(p, b);
    } catch { /* skip */ }
    try {
      const b = toK(await getCachedKlines(p, "4h", { startMs: sinceOf("4h"), endMs: END_MS }));
      if (b.length >= 130) k4h.set(p, b);
    } catch { /* skip */ }
  }
  console.log(`loaded: ${k15.size} 15m · ${k1h.size} 1h · ${k4h.size} 4h · BTC 15m ${btc15m ? "ok" : "MISSING"} · BTC 1H ${btc1h ? "ok" : "MISSING"} · BTC 4H ${btc4h ? "ok" : "MISSING"} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // ── Entries (computed once) ──
  const entries: Entry[] = [];
  for (const p of pairs) {
    const kl = k15.get(p);
    if (kl) entries.push(...buildEntries(kl, p));
  }
  const raw = summarize(entries);
  console.log(`entry catalog: ${raw.n} signals · WR ${pct(raw.wr)} · ${r0(raw.sumR)}\n`);

  // ── ENTRY PURITY AUDIT (opt-in) ──
  // Same truncation-invariance test the advisor layers get: rebuild the entry
  // catalog from a 60%-truncated series and require that every signal the
  // short run produced also exists in the long run (a signal that appears or
  // disappears when future bars are removed would be reading the future), and
  // that R matches exactly for trades whose whole exit path lies inside the
  // truncated data. Runs on the LAB'S OWN buildEntries so it tests the real
  // code path rather than an audit-only reimplementation.
  if (process.env.TRIO_AUDIT_PREFIX === "1") {
    let signalsChecked = 0, missingSignals = 0, rChecked = 0, rMismatch = 0;
    for (const p of pairs) {
      const kl = k15.get(p);
      if (!kl) continue;
      const cut = Math.floor(kl.length * 0.6);
      const full = buildEntries(kl, p);
      const trunc = buildEntries(kl.slice(0, cut), p);
      const fullByKey = new Map(full.map((e) => [`${e.side}|${e.closeTime}`, e]));
      const idxByClose = new Map(kl.map((b, i) => [b.closeTime, i]));
      for (const e of trunc) {
        signalsChecked++;
        const f = fullByKey.get(`${e.side}|${e.closeTime}`);
        if (!f) { missingSignals++; continue; }
        const i = idxByClose.get(e.closeTime);
        // Exit path fully inside the truncated data → R must be identical.
        if (i != null && i + 1 + MAX_HOLD <= cut) {
          rChecked++;
          if (Math.abs(f.r - e.r) > 1e-9) rMismatch++;
        }
      }
    }
    console.log(`ENTRY PURITY: ${signalsChecked} truncated-run signals · missing from full run: ${missingSignals} · R compared: ${rChecked} · R mismatches: ${rMismatch}`);
    console.log(
      missingSignals === 0 && rMismatch === 0
        ? "  PASS — signal set and completed-trade R are unchanged when future bars are removed.\n"
        : "  FAIL — entry generation depends on future bars.\n",
    );
  }

  // ── Fixed 4H + 1H layers ──
  const buildLayer = (tf: Tf, cfg: AdvisorCfg, th: Thresholds, mode: Mode, btc?: Kline[]): Layer => {
    const src = tf === "15m" ? k15 : tf === "1h" ? k1h : k4h;
    const pair = new Map<string, Map<number, StoredAdvisorMetrics>>();
    for (const [p, kl] of src) pair.set(p, advisorStates(kl, cfg));
    return { tf, cfg, th, mode, pair, btc: btc ? advisorStates(btc, cfg) : undefined, pairAt: new Map(), btcAt: () => undefined };
  };

  const l4h = indexLayer(buildLayer("4h", CFG_4H, TH_4H, MODE_4H, btc4h));
  const l1h = indexLayer(buildLayer("1h", CFG_1H, TH_1H, MODE_1H, btc1h));
  const baseLayers = LAYER_1H_OFF ? [l4h] : [l4h, l1h];
  const baseBook = applyStack(entries, baseLayers);
  const b0 = summarize(baseBook);
  console.log(`BASELINE (${LAYER_1H_OFF ? `4H ${MODE_4H} only` : `4H ${MODE_4H} + 1H ${MODE_1H}`}): ${b0.n}t · WR ${pct(b0.wr)} · ${r0(b0.sumR)} · maxDD ${b0.maxDD.toFixed(1)}R`);
  console.log(`  (raw catalog ${raw.n}t · ${r0(raw.sumR)} → the 2 layers removed ${raw.n - b0.n}t · ${r0(raw.sumR - b0.sumR)} of PnL, ${r0(-(raw.sumR - b0.sumR))} net value)\n`);

  // ── One-shot trio run (no sweep) ──
  if (!process.env.TRIO_SWEEP) {
    const l15 = indexLayer(buildLayer("15m", CFG_15M, TH_15M, MODE_15M, btc15m));
    const trio = applyStack(entries, [l4h, l1h, l15]);
    const b1 = summarize(trio);
    const baseSet = new Set(baseBook);
    const blocked = baseBook.filter((e) => !new Set(trio).has(e));
    const bl = summarize(blocked);
    console.log(`TRIO (adds 15m mode=${MODE_15M} L${TH_15M.long}/S${TH_15M.short}, age ${CFG_15M.advisorDivergenceAgeBars}, MACD w${CFG_15M.advisorMacdWeight}):`);
    console.log(`  ${b1.n}t · WR ${pct(b1.wr)} · ${r0(b1.sumR)} · maxDD ${b1.maxDD.toFixed(1)}R`);
    console.log(`  marginal vs 2-layer: ${r0(b1.sumR - b0.sumR)} · ΔmaxDD ${(b1.maxDD - b0.maxDD >= 0 ? "+" : "") + (b1.maxDD - b0.maxDD).toFixed(1)}R · Δn ${b1.n - b0.n}t`);
    console.log(`  15m layer blocked ${bl.n}t · WR ${pct(bl.wr)} · ${r0(bl.sumR)} → value ${r0(-bl.sumR)}`);
    for (const side of ["LONG", "SHORT"] as const) {
      const s = summarize(blocked.filter((e) => e.side === side));
      if (s.n) console.log(`      ${side}: ${s.n}t · WR ${pct(s.wr)} · ${r0(s.sumR)} → value ${r0(-s.sumR)}`);
    }
    // Also: a 15m layer on the pair arm, and on both, for side-by-side.
    for (const m of ["both", "pair"] as Mode[]) {
      const alt = indexLayer({ ...l15, mode: m });
      const bk = summarize(applyStack(entries, [l4h, l1h, alt]));
      console.log(`  [alt] 15m mode=${m}: ${bk.n}t · WR ${pct(bk.wr)} · ${r0(bk.sumR)} · maxDD ${bk.maxDD.toFixed(1)}R · marginal ${r0(bk.sumR - b0.sumR)}`);
    }
    console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    return;
  }

  // ── Sweep ──
  const variants = detectiveVariants(sweepLayer).filter((_, i) => i % shardCount === shardIdx);
  console.log(`SWEEP: layer ${sweepLayer.toUpperCase()} · ${variants.length} detector variant(s)${shardCount > 1 ? ` (shard ${shardIdx}/${shardCount})` : ""}`);
  console.log(`grid per variant: ${TH_GRID.length} threshold pairs × ${MODE_GRID.length} modes\n`);

  const baseTh = sweepLayer === "15m" ? TH_15M : sweepLayer === "1h" ? TH_1H : TH_4H;

  for (const v of variants) {
    const vt0 = Date.now();
    const cfg: AdvisorCfg = { ...((sweepLayer === "15m" ? CFG_15M : sweepLayer === "1h" ? CFG_1H : CFG_4H)), ...v.cfg };
    const btcSrc = sweepLayer === "4h" ? btc4h : sweepLayer === "1h" ? btc1h : btc15m;
    const baseMode = sweepLayer === "15m" ? MODE_15M : sweepLayer === "1h" ? MODE_1H : MODE_4H;
    const built = buildLayer(sweepLayer, cfg, baseTh, baseMode, btcSrc);
    // The fixed layers for this stack: 4H pair + 1H btc, but when the SWEPT
    // layer is one of those two, it is replaced by the variant.
    const fixed: Layer[] = (LAYER_1H_OFF ? [l4h] : [l4h, l1h]).filter((l) => l.tf !== sweepLayer);
    const baseForSweep = summarize(applyStack(entries, fixed));

    const rows: { th: Thresholds; mode: Mode; book: Book }[] = [];
    for (const th of TH_GRID) {
      for (const mode of MODE_GRID) {
        const layer = indexLayer({ ...built, th, mode });
        rows.push({ th, mode, book: summarize(applyStack(entries, [...fixed, layer])) });
      }
    }
    const sorted = [...rows].sort((a, b) => b.book.sumR - a.book.sumR);
    const best = sorted[0];
    const baseRow = rows.find((r) => r.th.long === baseTh.long && r.th.short === baseTh.short && r.mode === baseMode);

    console.log(`── ${v.label}  (states in ${((Date.now() - vt0) / 1000).toFixed(1)}s)`);
    console.log(`   pinned-book: ${baseForSweep.n}t · ${r0(baseForSweep.sumR)} · maxDD ${baseForSweep.maxDD.toFixed(1)}R`);
    if (baseRow) {
      const d = baseRow.book.sumR - baseForSweep.sumR;
      console.log(`   at L${baseRow.th.long}/S${baseRow.th.short} mode=${baseRow.mode}: ${baseRow.book.n}t · WR ${pct(baseRow.book.wr)} · ${r0(baseRow.book.sumR)} · maxDD ${baseRow.book.maxDD.toFixed(1)}R · marginal ${r0(d)}`);
    }
    for (const r of sorted.slice(0, 3)) {
      const d = r.book.sumR - baseForSweep.sumR;
      console.log(`   top: L${r.th.long}/S${r.th.short} mode=${r.mode.padEnd(4)} → ${String(r.book.n).padStart(4)}t · WR ${pct(r.book.wr)} · ${r0(r.book.sumR).padStart(8)} · maxDD ${r.book.maxDD.toFixed(1)}R · marginal ${r0(d).padStart(8)}`);
    }
    // Loser-veto evidence for the best row.
    {
      const layer = indexLayer({ ...built, th: best.th, mode: best.mode });
      const kept = new Set(applyStack(entries, [...fixed, layer]));
      const blocked = applyStack(entries, fixed).filter((e) => !kept.has(e));
      const bl = summarize(blocked);
      const shorts = summarize(blocked.filter((e) => e.side === "SHORT"));
      const longs = summarize(blocked.filter((e) => e.side === "LONG"));
      console.log(`   blocked by ${sweepLayer}: ${bl.n}t · WR ${pct(bl.wr)} · ${r0(bl.sumR)} → value ${r0(-bl.sumR)}  (LONG ${longs.n}t/${r0(longs.sumR)} · SHORT ${shorts.n}t/${r0(shorts.sumR)})`);
    }
    console.log("");
  }

  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error("trio lab failed:", e);
  process.exit(1);
});
