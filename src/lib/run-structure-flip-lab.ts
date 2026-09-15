/**
 * STRUCTURE-FLIP LAB — a strategy built to tackle the measured flaws of the
 * scoring system (2026-09-12, user: "create a strategy tackling these flaws
 * and backtest it again").
 *
 * THE FLAWS IT TACKLES (each rule maps to one):
 *   1. STATE-NOT-EVENT      → trigger is a pure EVENT: MACD(12,26,10) histogram
 *                             zero-cross with EMA(7/30) agreement — the proxy
 *                             mechanic's proven core, kept because it measured
 *                             better than every scored alternative.
 *   2. VACUOUS MARGIN       → NO numeric score anywhere. Every rule is a
 *                             boolean structural test that can be logged.
 *   3. DOUBLE-COUNTING      → each fact used exactly once: EMA = trend
 *                             context, MACD flip = momentum event, flip count
 *                             = event quality, ATR = exit sizing only.
 *   4. GUARD ZOO            → exactly ONE new veto (chop), and the overlays
 *                             that measured HARMFUL on this trigger (volume-z,
 *                             stretch) are deliberately absent. A 2³ FACTORIAL
 *                             table measures every rule jointly, not one
 *                             ledger at a time.
 *   5. NO EXIT AWARENESS    → the entry knows its exit:
 *                               · SL = clamp(1×ATR14, 0.8%, 2.2%) — structure-
 *                                 scaled, not a fixed % that a wick erases in
 *                                 high-ATR names;
 *                               · TP = 2R of that stop (measured-good geometry);
 *                               · THESIS EXIT: opposite histogram flip or EMA
 *                                 disagreement closes the trade at that bar's
 *                                 close — the thesis is dead before the stop;
 *                               · 150-bar cap kept as the disaster backstop.
 *
 * METHOD — the audited harness conventions (run-book-comparison.ts), so the
 * anchors reproduce and deltas are attributable: kline cache only, sequential/
 * independent books, 1h cooldown from last exit, next-bar-open entry, SL-first
 * tie-break, advisor gate 4H pair L2/S1 age 4 (+1H btc L3.5/S2.5 age 12).
 *
 * Tables:
 *   A  TRIGGER test under the COMMON exits (SL 1.5%/TP 3%/150 cap): PROXY vs
 *      STRUCTURE-FLIP (chop veto) vs ENGINE — isolates the chop veto's worth.
 *   B  EXIT upgrade: PROXY vs PROXY+thesis vs SF+thesis vs SF+thesis+ATR —
 *      isolates each exit change.
 *   C  2³ FACTORIAL across all three windows (chop × thesis × atrsl) — the
 *      joint-measurement answer to the guard-zoo flaw.
 *   D  REMOVED-BOOK diagnostic: the flips the chop veto refused, traded as if
 *      it hadn't. sumR must be negative or the veto is harmful.
 *   E  BUCKET sign test: SF(best) vs PROXY over 6 independent 7-day buckets.
 *
 * Usage:
 *   bun run src/lib/run-structure-flip-lab.ts
 *   SF_WINDOW=sep|aug20|aug1|all · SF_GATES=4h,4h+1h · SF_END_MS to pin end
 *   SF_CHOP_K / SF_CHOP_L to override the chop veto (0 disables)
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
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
import { computeLayer2Signal, resolvePaperConfig, type StrategyConfig } from "./layer2-signal";

const PINNED_END = Number(process.env.SF_END_MS) || Date.parse("2026-09-12T12:00:00.000Z");
const ALL_WINDOWS = [
  { key: "sep", label: "Sep 1→12 ", start: Date.parse("2026-09-01T00:00:00.000Z"), end: PINNED_END },
  { key: "aug20", label: "Aug20→Sep1", start: Date.parse("2026-08-20T00:00:00.000Z"), end: Date.parse("2026-09-01T00:00:00.000Z") },
  { key: "aug1", label: "Aug 1→Sep1", start: Date.parse("2026-08-01T00:00:00.000Z"), end: Date.parse("2026-09-01T00:00:00.000Z") },
];
const SELECT = process.env.SF_WINDOW ?? "all";
const WINDOWS = SELECT === "all" ? ALL_WINDOWS : ALL_WINDOWS.filter((w) => w.key === SELECT);
const GATES = (process.env.SF_GATES ?? "4h,4h+1h").split(",").map((s) => s.trim());

// Strategy knobs (defaults fixed; env only for the sweep diagnostic).
const CHOP_K = Number(process.env.SF_CHOP_K ?? 3);   // flips within…
const CHOP_L = Number(process.env.SF_CHOP_L ?? 20);  // …this many bars veto the entry

// Common harness constants.
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 200;
const ADV_WINDOW = 400;
const ENGINE_BARS = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

// Structural exits.
const ATR_SL_MIN = 0.008; // floor 0.8%
const ATR_SL_MAX = 0.022; // cap 2.2%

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

/** ATR(14) absolute, at bar i (Wilder). */
function atrAbsAt(kl: Kline[], i: number, period = 14): number {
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
  return atr;
}

function atrPctAt(kl: Kline[], i: number, period = 14): number {
  const c = kl[i].close;
  return c > 0 ? (atrAbsAt(kl, i, period) / c) * 100 : 0;
}

function vol24hAt(kl: Kline[], i: number): number {
  let v = 0;
  for (let j = Math.max(0, i - 95); j <= i; j++) v += kl[j].volume * kl[j].close;
  return v;
}

type Side = "LONG" | "SHORT";
interface Signal { barIdx: number; side: Side; signalTime: number }
interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number }

/** Precomputed per-pair series shared by every mechanic. */
interface Ctx {
  closes: number[];
  hist: number[];
  emaF: number[];
  emaS: number[];
  /** Bars where the histogram crosses zero (raw events, both directions). */
  flipBars: number[];
}
function buildCtx(kl: Kline[]): Ctx {
  const closes = kl.map((k) => k.close);
  const hist = macdHistogram(closes);
  const emaF = emaSeeded(closes, PROXY_EMA_FAST);
  const emaS = emaSeeded(closes, PROXY_EMA_SLOW);
  const flipBars: number[] = [];
  for (let i = PROXY_WARMUP_BARS; i < closes.length; i++) {
    const a = hist[i - 1], b = hist[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if ((a < 0 && b >= 0) || (a > 0 && b <= 0)) flipBars.push(i);
  }
  return { closes, hist, emaF, emaS, flipBars };
}

/** Chop veto: how many histogram flips in the last L bars ending at i. */
function flipsInLookback(ctx: Ctx, i: number, L: number): number {
  let n = 0;
  for (let j = ctx.flipBars.length - 1; j >= 0; j--) {
    const b = ctx.flipBars[j];
    if (b <= i - L) break;
    if (b < i) n++; // the current bar's own flip (b === i) doesn't count against itself
  }
  return n;
}

/** PROXY trigger — the incumbent mechanic, via the shared module maths. */
function proxySignals(kl: Kline[], ctx: Ctx, startMs: number): Signal[] {
  const out: Signal[] = [];
  for (let i = PROXY_WARMUP_BARS; i < kl.length - 1; i++) {
    if (kl[i].closeTime < startMs) continue;
    const s = proxySignalAt(ctx.closes, i, { hist: ctx.hist, emaFastArr: ctx.emaF, emaSlowArr: ctx.emaS });
    if (!s) continue;
    out.push({ barIdx: i, side: s.side, signalTime: kl[i].closeTime });
  }
  return out;
}

/** STRUCTURE-FLIP trigger — proxy core + the chop veto (the ONE new rule). */
function sfSignals(kl: Kline[], ctx: Ctx, startMs: number, chopK: number, chopL: number): { taken: Signal[]; blocked: Signal[] } {
  const taken: Signal[] = [];
  const blocked: Signal[] = [];
  for (const s of proxySignals(kl, ctx, startMs)) {
    if (chopK > 0 && flipsInLookback(ctx, s.barIdx, chopL) >= chopK) blocked.push(s);
    else taken.push(s);
  }
  return { taken, blocked };
}

/** ENGINE trigger — the shipped signal, price-only (comparison arm). */
function engineSignals(kl: Kline[], cfg: StrategyConfig, startMs: number): Signal[] {
  const closesAll = kl.map((k) => k.close);
  const out: Signal[] = [];
  for (let i = WARMUP; i < kl.length - 1; i++) {
    if (kl[i].closeTime < startMs) continue;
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

// ── exits ───────────────────────────────────────────────────────────────────
interface ExitOpts { thesis: boolean; atrSl: boolean }

/**
 * COMMON exits (the harness default): fixed SL 1.5% / TP 3%, 150-bar cap.
 * STRUCTURAL exits (opts): ATR-scaled bracket and/or the thesis exit.
 * Order per bar is pessimistic-consistent with the lab: SL touch, then TP
 * touch, then thesis-on-close.
 */
function simExit(kl: Kline[], ctx: Ctx, start: number, side: Side, opts: ExitOpts): { r: number; exitIdx: number; how: string } | null {
  if (start >= kl.length) return null;
  const e = kl[start].open;
  let slDist = SL_PCT * e;
  let tpR = TP_PCT / SL_PCT;
  if (opts.atrSl) {
    const atr = atrAbsAt(kl, start - 1); // ATR of the signal bar (last closed before entry)
    const d = Math.min(Math.max(atr, ATR_SL_MIN * e), ATR_SL_MAX * e);
    if (d > 0) { slDist = d; tpR = 2; } // TP = 2R of the structural stop
  }
  const sl = side === "LONG" ? e - slDist : e + slDist;
  const tp = side === "LONG" ? e + tpR * slDist : e - tpR * slDist;
  const isLong = side === "LONG";
  const thesisDead = (i: number) =>
    isLong ? ctx.hist[i] < 0 || ctx.emaF[i] <= ctx.emaS[i]
           : ctx.hist[i] > 0 || ctx.emaF[i] >= ctx.emaS[i];
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= sl : b.high >= sl) return { r: -1 - FEE_R, exitIdx: i, how: "SL" };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: tpR - FEE_R, exitIdx: i, how: "TP" };
    if (opts.thesis && thesisDead(i)) {
      const r = ((isLong ? b.close - e : e - b.close) / e) / (slDist / e) - FEE_R;
      return { r, exitIdx: i, how: "thesis" };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const r = ((isLong ? last - e : e - last) / e) / (slDist / e) - FEE_R;
  return { r, exitIdx: j, how: "time" };
}

type Allowed = (pair: string, side: Side, signalTime: number) => boolean;

function independentBook(kl: Kline[], ctx: Ctx, pair: string, sigs: Signal[], ok: Allowed, opts: ExitOpts): Trade[] {
  const out: Trade[] = [];
  for (const s of sigs) {
    if (!ok(pair, s.side, s.signalTime)) continue;
    const ex = simExit(kl, ctx, s.barIdx + 1, s.side, opts);
    if (!ex) continue;
    out.push({ pair, side: s.side, signalTime: s.signalTime, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
  }
  return out;
}

function sequentialBook(kl: Kline[], ctx: Ctx, pair: string, sigs: Signal[], ok: Allowed, opts: ExitOpts): Trade[] {
  const out: Trade[] = [];
  let flatFrom = -Infinity;
  let busyUntilIdx = -1;
  for (const s of sigs) {
    if (s.barIdx <= busyUntilIdx) continue;
    if (s.signalTime < flatFrom) continue;
    if (!ok(pair, s.side, s.signalTime)) continue;
    const ex = simExit(kl, ctx, s.barIdx + 1, s.side, opts);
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

const r0 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}R`;
const pct = (v: number) => (Number.isNaN(v) ? "  —  " : `${v.toFixed(1)}%`);
function row(label: string, b: Book): string {
  const avg = b.n ? b.sumR / b.n : 0;
  return `${label.padEnd(34)} n ${String(b.n).padStart(5)} WR ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(9)} avg ${avg.toFixed(3)} maxDD −${b.maxDD.toFixed(1)}R`;
}

function factorial(n: number): number { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; }

async function main(): Promise<void> {
  const t0 = Date.now();
  const pairs = SEP11_25_SNAPSHOT;
  const unionStart = Math.min(...WINDOWS.map((w) => w.start));
  const globalStart = unionStart - WARMUP * TF_MS["15m"];
  const sinceAdv = (tf: string) => unionStart - ADV_WINDOW * TF_MS[tf];

  const storedCfg: Record<string, any> | null = process.env.ENGINE_CFG_JSON
    ? JSON.parse(process.env.ENGINE_CFG_JSON)
    : null;
  const engineCfg: StrategyConfig = { ...resolvePaperConfig(storedCfg), shortFlowGate: false };

  console.log("════════ STRUCTURE-FLIP LAB — strategy built against the measured flaws ════════");
  console.log(`windows: ${WINDOWS.map((w) => w.label.trim()).join(" · ")} (end pinned ${new Date(PINNED_END).toISOString().slice(0, 16)}Z)`);
  console.log(`trigger: MACD(12,26,10) flip + EMA7/30 + chop veto (≥${CHOP_K} flips in ${CHOP_L} bars)`);
  console.log(`common exits: SL 1.5%/TP 3% · structural: ATR stop clamp(1×ATR14, 0.8–2.2%) + TP 2R + thesis exit · fees ${FEE_R}R\n`);

  const k15raw = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  for (const p of pairs) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: globalStart, endMs: PINNED_END })); if (b.length >= WARMUP + 10) k15raw.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: sinceAdv("4h"), endMs: PINNED_END })); if (b.length >= 130) k4h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: sinceAdv("1h"), endMs: PINNED_END })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ }
  }
  try { const b = toK(await getCachedKlines("BTC", "4h", { startMs: sinceAdv("4h"), endMs: PINNED_END })); if (b.length >= 130) k4h.set("BTC", b); } catch { /* */ }
  try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceAdv("1h"), endMs: PINNED_END })); if (b.length >= 130) k1h.set("BTC", b); } catch { /* */ }
  console.log(`loaded ${k15raw.size} 15m · ${k1h.size} 1h · ${k4h.size} 4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states computed in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  function makeAllowed(gate: string): Allowed {
    return (pair, side, signalTime) => {
      const th4 = side === "LONG" ? 2 : 1;
      const v4 = advisorVetoForMode(
        lookups.get(`4h:${pair}`)?.(signalTime), lookups.get("4h:BTC")?.(signalTime),
        side, th4, "both",
      );
      if (v4.status === "veto") return false;
      if (gate === "4h+1h") {
        const th1 = side === "LONG" ? 3.5 : 2.5;
        const v1 = advisorVetoForMode(
          lookups.get(`1h:${pair}`)?.(signalTime), lookups.get("1h:BTC")?.(signalTime),
          side, th1, "btc",
        );
        if (v1.status === "veto") return false;
      }
      return true;
    };
  }

  function sliceWindow(kl: Kline[], w: { start: number; end: number }): Kline[] {
    const from = w.start - WARMUP * TF_MS["15m"];
    return kl.filter((b) => b.openTime >= from && b.closeTime <= w.end);
  }

  // Per-pair, per-window contexts (recomputed per window — cheap vs advisor).
  function ctxFor(p: string, w: { start: number; end: number }): { kl: Kline[]; ctx: Ctx } | null {
    const raw = k15raw.get(p);
    if (!raw) return null;
    const kl = sliceWindow(raw, w);
    if (kl.length < WARMUP + 10) return null;
    return { kl, ctx: buildCtx(kl) };
  }

  const COMMON: ExitOpts = { thesis: false, atrSl: false };

  /** Collect trades for a (trigger, opts, gate, window, style) cell. */
  function collect(
    trigger: "proxy" | "sf" | "engine",
    w: { start: number; end: number },
    gate: string,
    style: "seq" | "ind",
    opts: ExitOpts,
  ): { trades: Trade[]; blocked: Signal[] } {
    const ok = makeAllowed(gate);
    const trades: Trade[] = [];
    const blockedAll: Signal[] = [];
    for (const p of pairs) {
      const c = ctxFor(p, w);
      if (!c) continue;
      let sigs: Signal[];
      let blocked: Signal[] = [];
      if (trigger === "proxy") sigs = proxySignals(c.kl, c.ctx, w.start);
      else if (trigger === "sf") { const r = sfSignals(c.kl, c.ctx, w.start, CHOP_K, CHOP_L); sigs = r.taken; blocked = r.blocked; }
      else sigs = engineSignals(c.kl, engineCfg, w.start);
      blockedAll.push(...blocked);
      trades.push(...(style === "seq"
        ? sequentialBook(c.kl, c.ctx, p, sigs, ok, opts)
        : independentBook(c.kl, c.ctx, p, sigs, ok, opts)));
    }
    return { trades, blocked: blockedAll };
  }

  // ── TABLE A: trigger test under COMMON exits ──
  console.log("════ A · TRIGGER TEST (common exits SL1.5/TP3, sequential) ════");
  for (const gate of GATES) {
    for (const w of WINDOWS) {
      const lines: string[] = [];
      lines.push(`  [${gate} · ${w.label.trim()}]`);
      for (const trig of ["proxy", "sf", "engine"] as const) {
        if (trig === "engine" && gate !== GATES[0]) continue; // engine arm is expensive; primary gate only
        const { trades } = collect(trig, w, gate, "seq", COMMON);
        lines.push(row(`    ${trig.toUpperCase()}`, summarize(trades)));
      }
      console.log(lines.join("\n"));
    }
  }

  // ── TABLE B: exit upgrade, isolated (primary gate, Sep window) ──
  const primary = GATES[0];
  const isW = WINDOWS[0];
  console.log(`\n════ B · EXIT UPGRADE (sequential, gated(${primary}), ${isW.label.trim()}) ════`);
  {
    const proxyW = collect("proxy", isW, primary, "seq", COMMON);
    console.log(row("  PROXY (common exits)", summarize(proxyW.trades)));
    const proxyTh = collect("proxy", isW, primary, "seq", { thesis: true, atrSl: false });
    console.log(row("  PROXY + thesis exit", summarize(proxyTh.trades)));
    const sfTh = collect("sf", isW, primary, "seq", { thesis: true, atrSl: false });
    console.log(row("  SF + thesis exit", summarize(sfTh.trades)));
    const sfFull = collect("sf", isW, primary, "seq", { thesis: true, atrSl: true });
    console.log(row("  SF + thesis + ATR stop", summarize(sfFull.trades)));
  }

  // ── TABLE C: 2³ factorial — chop × thesis × atrSl, all windows ──
  console.log(`\n════ C · 2³ FACTORIAL (sequential, gated(${primary})) — joint rule measurement ════`);
  {
    const combos: { label: string; chop: boolean; thesis: boolean; atrSl: boolean }[] = [];
    for (const chop of [false, true]) for (const thesis of [false, true]) for (const atrSl of [false, true]) {
      combos.push({ label: `chop=${+chop} thesis=${+thesis} atr=${+atrSl}`, chop, thesis, atrSl });
    }
    const header = `${"variant".padEnd(34)}${WINDOWS.map((w) => w.label.trim().padStart(12)).join("")}   worst`;
    console.log(header);
    const results = combos.map((cmb) => {
      const books = WINDOWS.map((w) => {
        const ok = makeAllowed(primary);
        const trades: Trade[] = [];
        for (const p of pairs) {
          const c = ctxFor(p, w);
          if (!c) continue;
          const sigs = cmb.chop ? sfSignals(c.kl, c.ctx, w.start, CHOP_K, CHOP_L).taken : proxySignals(c.kl, c.ctx, w.start);
          trades.push(...sequentialBook(c.kl, c.ctx, p, sigs, ok, { thesis: cmb.thesis, atrSl: cmb.atrSl }));
        }
        return summarize(trades);
      });
      return { label: cmb.label, books, worst: Math.min(...books.map((b) => b.sumR)) };
    });
    for (const r of results) {
      console.log(`${r.label.padEnd(34)}${r.books.map((b) => r0(b.sumR).padStart(12)).join("")}${r0(r.worst).padStart(9)}`);
    }
    console.log(`${"".padEnd(34)}${WINDOWS.map(() => "n/WR/DD".padStart(12)).join("")}`);
    for (const r of results) {
      console.log(`${r.label.padEnd(34)}${r.books.map((b) => `${b.n}/${b.wr.toFixed(0)}%/${b.maxDD.toFixed(0)}`.padStart(12)).join("")}`);
    }
    const best = [...results].sort((a, b) => b.worst - a.worst)[0];
    const base = results.find((r) => r.label === "chop=0 thesis=0 atr=0");
    console.log(`\nBEST max-min: ${best.label} — worst ${r0(best.worst)}${base ? ` vs no-rules baseline ${r0(base.worst)}` : ""}`);
    if (base) {
      const deltas = best.books.map((b, i) => b.sumR - base.books[i].sumR);
      console.log(`  per-window Δ vs baseline: ${deltas.map((d) => r0(d)).join(" · ")}`);
    }
  }

  // ── TABLE D: removed-book diagnostic (the flips the chop veto refused) ──
  console.log(`\n════ D · REMOVED-BOOK (chop-vetoed flips, traded as if allowed; independent) ════`);
  for (const w of WINDOWS) {
    const blockedTrades: Trade[] = [];
    for (const p of pairs) {
      const c = ctxFor(p, w);
      if (!c) continue;
      const { blocked } = sfSignals(c.kl, c.ctx, w.start, CHOP_K, CHOP_L);
      blockedTrades.push(...independentBook(c.kl, c.ctx, p, blocked, () => true, COMMON));
    }
    console.log(`  [${w.label.trim()}] ${row("refused flips", summarize(blockedTrades))}`);
  }

  // ── TABLE F: the ORIGINAL spec's 4H EMA75 filter, on the CURRENT stack ──
  // The user's founding spec says: longs only while 4H price is ABOVE the 4H
  // EMA75, shorts only BELOW (closed 4h candles, fail-open when missing). It
  // shipped in strategy.ts and was tested once on NAKED macd flips
  // (run-15m-macd-standalone.ts) — but the live stack replaced it with the
  // advisor votes, and it has never been measured ON the proxy trigger under
  // the advisor gate. This table asks: does it still add anything today?
  console.log(`\n════ F · ORIGINAL-SPEC 4H EMA75 FILTER on the current stack (sequential) ════`);
  // EMA75 series over each pair's full loaded 4h series; as-of read by the
  // bar's CLOSE time (closed candles only — the spec's own rule). Hoisted so
  // the F2 sign test can share it.
  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue; // the spec filter is per traded pair, not macro
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean | undefined => {
    const e = ema75.get(pair);
    if (!e) return undefined; // fail-open, matching the standalone lab
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (best < 0 || !Number.isFinite(e.ema[best])) return undefined;
    // Strict per the spec: long needs close ABOVE, short needs close BELOW;
    // an exact tie blocks both (measure-zero in practice).
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };
  {
    for (const gate of ["4h", "4h+1h"]) {
      const ok = makeAllowed(gate);
      for (const w of WINDOWS) {
        const lines: string[] = [`  [${gate} · ${w.label.trim()}]`];
        for (const [label, mode] of [["advisor only       ", "adv"], ["advisor + EMA75    ", "both"], ["EMA75 only (spec)  ", "spec"], ["EMA75 + 1H advisor ", "spec1h"]] as const) {
          const taken: Trade[] = [];
          let removed = 0, removedR = 0;
          const ok1hOnly = makeAllowed("4h+1h"); // reads 4h verdicts too — filtered below by mode
          for (const p of pairs) {
            const c = ctxFor(p, w);
            if (!c) continue;
            const sigs = proxySignals(c.kl, c.ctx, w.start).filter((s) => {
              if (mode === "spec") {
                const a = allowed75(p, s.side, s.signalTime);
                if (a === false) { removed++; const ex = simExit(c.kl, c.ctx, s.barIdx + 1, s.side, COMMON); if (ex) removedR += ex.r; return false; }
                return true;
              }
              if (mode === "spec1h") {
                // 4H advisor REPLACED by the spec EMA75 filter; 1H layer kept.
                const a = allowed75(p, s.side, s.signalTime);
                if (a === false) { removed++; const ex = simExit(c.kl, c.ctx, s.barIdx + 1, s.side, COMMON); if (ex) removedR += ex.r; return false; }
                const th1 = s.side === "LONG" ? 3.5 : 2.5;
                const v1 = advisorVetoForMode(
                  lookups.get(`1h:${p}`)?.(s.signalTime), lookups.get("1h:BTC")?.(s.signalTime),
                  s.side, th1, "btc",
                );
                if (v1.status === "veto") { removed++; const ex = simExit(c.kl, c.ctx, s.barIdx + 1, s.side, COMMON); if (ex) removedR += ex.r; return false; }
                return true;
              }
              if (!ok(p, s.side, s.signalTime)) return false;
              if (mode === "both") {
                const a = allowed75(p, s.side, s.signalTime);
                if (a === false) { removed++; const ex = simExit(c.kl, c.ctx, s.barIdx + 1, s.side, COMMON); if (ex) removedR += ex.r; return false; }
              }
              return true;
            });
            taken.push(...sequentialBook(c.kl, c.ctx, p, sigs, () => true, COMMON));
          }
          const b = summarize(taken);
          const avg = b.n ? b.sumR / b.n : 0;
          lines.push(`    ${label} n ${String(b.n).padStart(5)} WR ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(9)} avg ${avg.toFixed(3)} maxDD −${b.maxDD.toFixed(1)}R${mode !== "adv" ? ` · removed ${removed}t ${r0(removedR)}` : ""}`);
        }
        console.log(lines.join("\n"));
      }
    }
  }

  // Bucket sign test for the one surviving rule: advisor+EMA75 vs advisor-only
  // at the 4h gate — 6 independent 7-day buckets over the union span. "Wins 3
  // overlapping windows" has been wrong before (StochRSI 28/28); this is the bar.
  console.log(`\n════ F2 · EMA75 SIGN TEST · sequential · gated(4h) · 6 × 7-day buckets ════`);
  {
    const span = { start: Date.parse("2026-08-01T00:00:00.000Z"), end: PINNED_END };
    const NB = 6;
    const bucketMs = (span.end - span.start) / NB;
    const j = (t: number) => Math.min(NB - 1, Math.max(0, Math.floor((t - span.start) / bucketMs)));
    const okF2 = makeAllowed("4h");
    const perVar: { label: string; bucket: number[]; book: Book }[] = [];
    for (const mode of ["adv", "both"] as const) {
      const taken: Trade[] = [];
      for (const p of pairs) {
        const c = ctxFor(p, span);
        if (!c) continue;
        const sigs = proxySignals(c.kl, c.ctx, span.start).filter((s) => {
          if (!okF2(p, s.side, s.signalTime)) return false;
          if (mode === "both") {
            const a = allowed75(p, s.side, s.signalTime);
            if (a === false) return false;
          }
          return true;
        });
        taken.push(...sequentialBook(c.kl, c.ctx, p, sigs, () => true, COMMON));
      }
      const bucket = new Array<number>(NB).fill(0);
      for (const t of taken) bucket[j(t.exitTime)] += t.r;
      perVar.push({ label: mode === "adv" ? "advisor only" : "advisor+EMA75", bucket, book: summarize(taken) });
    }
    console.log(`${"span".padEnd(16)}${perVar.map((v) => v.label.padStart(15)).join("")}`);
    for (let b = 0; b < NB; b++) {
      const from = new Date(span.start + b * bucketMs).toISOString().slice(5, 10);
      console.log(`${("  " + from).padEnd(16)}${perVar.map((v) => r0(v.bucket[b]).padStart(15))}`);
    }
    console.log(`${"TOTAL".padEnd(16)}${perVar.map((v) => r0(v.book.sumR).padStart(15))}`);
    console.log(`${"n/WR/maxDD".padEnd(16)}${perVar.map((v) => `${v.book.n}/${v.book.wr.toFixed(0)}%/${v.book.maxDD.toFixed(0)}`.padStart(15))}`);
    const wins = perVar[1].bucket.filter((v, i) => v > perVar[0].bucket[i]).length;
    let c = 0; for (let k = wins; k <= NB; k++) c += factorial(NB) / (factorial(k) * factorial(NB - k));
    console.log(`\nadvisor+EMA75 beats advisor-only in ${wins}/${NB} buckets (p≈${(c / 2 ** NB).toFixed(3)}, ties count against)`);
  }

  // ── TABLE E: bucket sign test — SF(full) vs PROXY over 6×7-day buckets ──
  console.log(`\n════ E · SIGN TEST · sequential · gated(${primary}) · 6 × 7-day buckets ════`);
  {
    const span = { start: Date.parse("2026-08-01T00:00:00.000Z"), end: PINNED_END };
    const NB = 6;
    const bucketMs = (span.end - span.start) / NB;
    const j = (t: number) => Math.min(NB - 1, Math.max(0, Math.floor((t - span.start) / bucketMs)));
    const vars: { label: string; opts: ExitOpts; chop: boolean }[] = [
      { label: "PROXY (common exits)", opts: COMMON, chop: false },
      { label: "SF (chop+thesis+ATR)", opts: { thesis: true, atrSl: true }, chop: true },
      { label: "SF (common exits)", opts: COMMON, chop: true }, // isolates the trigger alone
    ];
    const perVar: { label: string; bucket: number[]; book: Book }[] = [];
    for (const v of vars) {
      const ok = makeAllowed(primary);
      const taken: Trade[] = [];
      for (const p of pairs) {
        const raw = k15raw.get(p);
        if (!raw) continue;
        const c = ctxFor(p, span);
        if (!c) continue;
        const sigs = v.chop ? sfSignals(c.kl, c.ctx, span.start, CHOP_K, CHOP_L).taken : proxySignals(c.kl, c.ctx, span.start);
        taken.push(...sequentialBook(c.kl, c.ctx, p, sigs, ok, v.opts));
      }
      const bucket = new Array<number>(NB).fill(0);
      for (const t of taken) bucket[j(t.exitTime)] += t.r;
      perVar.push({ label: v.label, bucket, book: summarize(taken) });
    }
    console.log(`${"span".padEnd(30)}${perVar.map((v) => v.label.slice(0, 18).padStart(20)).join("")}`);
    for (let b = 0; b < NB; b++) {
      const from = new Date(span.start + b * bucketMs).toISOString().slice(5, 10);
      console.log(`${("  " + from).padEnd(30)}${perVar.map((v) => r0(v.bucket[b]).padStart(20))}`);
    }
    console.log(`${"TOTAL".padEnd(30)}${perVar.map((v) => r0(v.book.sumR).padStart(20))}`);
    console.log(`${"n / WR / maxDD".padEnd(30)}${perVar.map((v) => `${v.book.n}/${v.book.wr.toFixed(0)}%/${v.book.maxDD.toFixed(0)}`.padStart(20))}`);
    const [base, full, trigOnly] = perVar;
    const pWin = (a: { bucket: number[] }, b: { bucket: number[] }) => {
      const wins = b.bucket.filter((v, i) => v > a.bucket[i]).length;
      let c = 0; for (let k = wins; k <= NB; k++) c += factorial(NB) / (factorial(k) * factorial(NB - k));
      return { wins, p: c / 2 ** NB };
    };
    const r1 = pWin(base, full);
    const r2 = pWin(base, trigOnly);
    console.log(`\nSF(full) beats PROXY in ${r1.wins}/${NB} buckets (p≈${r1.p.toFixed(3)}) · SF(trigger-only) ${r2.wins}/${NB} (p≈${r2.p.toFixed(3)})`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("structure flip lab failed:", e); process.exit(1); });
