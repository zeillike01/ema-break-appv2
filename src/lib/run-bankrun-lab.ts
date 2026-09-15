/**
 * BANK-RUN LAB — WR-targeting strategy: selection + bank-and-run ladder + ghost
 * limit entry. (2026-09-13, user: "Think outside the box targeting the flaws.
 * Learned from your mistakes. Target is at least 50% winrate and a better +R
 * than the two books running now.")
 *
 * THE MISTAKES THIS DESIGN LEARNED FROM:
 *   · thesis/ATR exits FAILED (0/6 buckets, −27.4/−32.9R): cutting winners
 *     early is fatal at 2R geometry. So NOTHING here exits a trade before its
 *     stop except at the stop itself; the only "early" event is taking HALF
 *     off at 1R — the trade keeps running after TP1 (the thesis exit's fatal
 *     flaw was killing the WHOLE position).
 *   · overlays that removed winners (volumeZ, chop veto) FAILED: vetoes must
 *     have a negative removed-book to deserve existence. The one filter that
 *     ever passed that test is the ORIGINAL SPEC's 4H EMA75 trend filter
 *     (removed-book −72R/−80R, 5/6 buckets, maxDD 80→41R) — so it's in.
 *   · continuous scores dilute per-trade edge (STATE re-asserts on 93% of
 *     bars): the trigger stays the PROVEN EVENT (MACD 12/26/10 flip + EMA7/30),
 *     untouched.
 *
 * THE TARGETS (user-spec): WR ≥ 50% AND sumR > both live books
 * (proxy ~+43.5R, engine ~+36.5R on Sep/4h).
 *
 * HOW IT TARGETS WR WITHOUT SHRINKING EXPECTANCY — the classic mechanical
 * raises, none tried in this project before:
 *   1. SELECTION   — advisor + 4H EMA75 (measured: higher WR, half the DD).
 *   2. LADDER      — TP1 = 1R banks HALF the position, stop → breakeven,
 *                    TP2 = 2R runner. THREE ways to win (TP1, BE-stop, TP2)
 *                    vs ONE in a fixed bracket. TP2 stays 2R so the 1R/2R
 *                    geometry that measured well is preserved per half.
 *   3. GHOST LIMIT — instead of market-buying the next open (chasing the very
 *                    bar that caused the flip), rest a LIMIT at the flip bar's
 *                    CLOSE for up to GHOST_BARS bars. A pullback entry has a
 *                    structurally higher WR at the SAME stop distance (stop is
 *                    GHOST_SL_D below the limit fill, so it scales with the
 *                    better price). Missed entries (limit unfilled) just stay
 *                    out — no chase.
 *   4. FEES        — the ladder takes profit on part of the position (fee on
 *                    TP1 half + eventual exit half), and selection cuts entries
 *                    ~30-40%; the 0.08R/trade cost is modeled per fill.
 *
 * FILL ACCOUNTING (honest OHLC mechanics, no assumptions beyond the bars):
 *   · market arm: entry = next bar OPEN; SL-first tie-break inside a bar.
 *   · ghost arm: limit at the flip close fills when a bar's low ≤ limit
 *     (LONG); GHOST_CANCEL_BARS window, from the bar AFTER the flip; if the
 *     entry bar spans both stop and target, the STOP wins (pessimistic, same
 *     as the harness).
 *   · ladder: TP1 fills at high ≥ TP1 (LONG); from the NEXT bar the stop is
 *     breakeven; TP2 at high ≥ TP2. Fees: each half pays 0.04R round-trip
 *     (FEE_R/2) at its exit.
 *
 * ARM MATRIX — every combination is measured so nothing is assumed:
 *   entry: market | ghost   ×   exits: fixed 1.5/3 bracket | ladder
 *   selection: advisor-only | advisor+EMA75   (gate: 4h | 4h+1h)
 *
 * OUTCOME (run 2026-09-13, pinned end 09-12T12:00Z, corrected accounting):
 *   · WR ≥ 50% — ACHIEVED, robustly: BANKRUN (TP1 1R banks half → BE stop →
 *     2R runner) + the spec's 4H EMA75 filter prints 55–57% WR in every
 *     window at both gates (fixed-bracket proxy: 39–44%).
 *   · sumR — the two targets are in REAL TENSION on this trigger. The ladder
 *     converts the "touched +1R then reversed" bucket from −1.08R losses into
 *     ≈+0.42R outcomes (that is where the WR comes from) but caps the tail:
 *     at the LIVE stack (4h+1h) the proxy's fat 2R winners still out-earn it
 *     (Sep +77.3 vs +26.5). At the 4h-only gate it wins the union span
 *     (+36.1 vs +16.8) with a THIRD of the drawdown (28R vs 80R) and beats
 *     the engine everywhere. Dead ends measured: TP2 2–3.5R (inert — the BE
 *     stop dominates the runner), trail peak−1R (worse, exits the big
 *     bucket), pullback entries (fewer trades, no WR gain), BE-only bank 0
 *     (+41.6R union but WR collapses to 29% — the BANK, not the BE move,
 *     creates the win rate).
 *   · Sign tests 4/6 buckets (p≈0.344) — below the project's bar; research,
 *     not wired.
 *
 * Tables: A anchors (parity) · B the matrix · C TP1×TP2 sweep · D bucket
 * sign test incl. the ENGINE book.
 *
 * Usage:
 *   bun run src/lib/run-bankrun-lab.ts
 *   BR_WINDOW=sep|aug20|aug1|all · BR_GATES=4h,4h+1h · BR_END_MS pins the end
 *   BR_TP1_R (default 1.0) · BR_GHOST_BARS (default 3) · BR_MATRIX=0 to skip B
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

const PINNED_END = Number(process.env.BR_END_MS) || Date.parse("2026-09-12T12:00:00.000Z");
const ALL_WINDOWS = [
  { key: "sep", label: "Sep 1→12 ", start: Date.parse("2026-09-01T00:00:00.000Z"), end: PINNED_END },
  { key: "aug20", label: "Aug20→Sep1", start: Date.parse("2026-08-20T00:00:00.000Z"), end: Date.parse("2026-09-01T00:00:00.000Z") },
  { key: "aug1", label: "Aug 1→Sep1", start: Date.parse("2026-08-01T00:00:00.000Z"), end: Date.parse("2026-09-01T00:00:00.000Z") },
];
const SELECT = process.env.BR_WINDOW ?? "all";
const WINDOWS = SELECT === "all" ? ALL_WINDOWS : ALL_WINDOWS.filter((w) => w.key === SELECT);
const GATES = (process.env.BR_GATES ?? "4h,4h+1h").split(",").map((s) => s.trim());
const TP1_R = Number(process.env.BR_TP1_R ?? 1.0);
const GHOST_BARS = Number(process.env.BR_GHOST_BARS ?? 3);
const RUN_MATRIX = process.env.BR_MATRIX !== "0";

// Common harness constants (run-book-comparison.ts conventions).
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 200;
const ADV_WINDOW = 400;
const ENGINE_BARS = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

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

function vol24hAt(kl: Kline[], i: number): number {
  let v = 0;
  for (let j = Math.max(0, i - 95); j <= i; j++) v += kl[j].volume * kl[j].close;
  return v;
}

type Side = "LONG" | "SHORT";
interface Signal { barIdx: number; side: Side; signalTime: number }
interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number; how: string }

interface Ctx { closes: number[]; hist: number[]; emaF: number[]; emaS: number[] }
function buildCtx(kl: Kline[]): Ctx {
  const closes = kl.map((k) => k.close);
  return {
    closes,
    hist: macdHistogram(closes),
    emaF: emaSeeded(closes, PROXY_EMA_FAST),
    emaS: emaSeeded(closes, PROXY_EMA_SLOW),
  };
}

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

// ── exit engines ────────────────────────────────────────────────────────────

interface FixedOpts { slPct: number; tpPct: number }

/**
 * FIXED bracket (the harness default): full position, SL-first tie-break,
 * 150-bar cap. `entryPrice = null` → enter at kl[start].open (market arm);
 * a price means the ghost limit already filled there.
 */
function exitFixed(kl: Kline[], start: number, side: Side, entryPrice: number | null, o: FixedOpts): { r: number; exitIdx: number; how: string } | null {
  if (start >= kl.length) return null;
  const e = entryPrice ?? kl[start].open;
  const isLong = side === "LONG";
  const sl = isLong ? e * (1 - o.slPct) : e * (1 + o.slPct);
  const tp = isLong ? e * (1 + o.tpPct) : e * (1 - o.tpPct);
  const tpR = o.tpPct / o.slPct;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= sl : b.high >= sl) return { r: -1 - FEE_R, exitIdx: i, how: "SL" };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: tpR - FEE_R, exitIdx: i, how: "TP" };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  return { r: ((isLong ? last - e : e - last) / e) / o.slPct - FEE_R, exitIdx: j, how: "fixed" };
}

/**
 * BANK-AND-RUN LADDER — correct HALF-POSITION accounting.
 *
 * The position risks 1R total (1% of balance). Split in halves:
 *   · half A exits at TP1 = TP1_R × risk → contributes 0.5·TP1_R − 0.5·FEE_R
 *   · half B runs to TP2 = 2R (or BE stop / time cap) → 0.5·run − 0.5·FEE_R
 * so a FULL win (TP1+TP2) = 0.5·TP1_R + 1 − FEE_R ≈ 1.42R at TP1=1 — LOWER
 * than the fixed bracket's 1.92R. The ladder's edge is not bigger wins; it is
 * converting the "touched +1R then reversed" bucket from −1.08R losses into
 * ≈+0.42R BE outcomes. (The first draft banked the HALF at full-position R —
 * a 2× double-count that printed +280R. Caught by reading, fixed here.)
 *   · from the bar AFTER TP1 the stop is BREAKEVEN (half B exits at ~−fee);
 *   · 150-bar cap closes any remaining half at the last close (runner floored
 *     at 0 — the BE stop already protects it);
 *   · SL-first tie-break per bar, pessimistic like the harness.
 */
function exitLadder(kl: Kline[], start: number, side: Side, entryPrice: number | null, tp1R = TP1_R, tp2R = 2, trail = false, bankFrac = 0.5, lockR = 0): { r: number; exitIdx: number; how: string } | null {
  if (start >= kl.length) return null;
  const e = entryPrice ?? kl[start].open;
  const isLong = side === "LONG";
  const slDist = e * SL_PCT;
  const initStop = isLong ? e - slDist : e + slDist;
  const tp1 = isLong ? e + tp1R * slDist : e - tp1R * slDist;
  const tp2 = isLong ? e + tp2R * slDist : e - tp2R * slDist;
  const HALF = bankFrac;                 // fraction banked at TP1
  const feeHalf = bankFrac * FEE_R;      // its fee share
  const bankA = bankFrac > 0 ? HALF * tp1R - feeHalf : 0; // half A realized at TP1
  let banked = false;
  let peakR = 0; // runner's best favorable excursion, in R (pessimistic: updated AFTER the bar's checks)
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    // stop first: initial until TP1 fills; after, BE-parked or TRAILING at
    // (peak − 1R) floored at entry — the trail locks 0.5·(peak−1R)·… as the
    // runner extends instead of giving every post-TP1 pullback back to BE.
    // Post-TP1 stop: BREAKEVEN, or a PROFIT LOCK at entry + lockR·risk (the
    // fee-cliff fix — "bank nothing, lock a hair of profit" keeps the full
    // runner while making the scratch outcome a counted WIN), optionally
    // trailing at (peak − 1R) if `trail`.
    const insured = e + lockR * slDist;
    const stop = banked
      ? (trail ? Math.max(insured, e + (peakR - 1) * slDist) : insured)
      : initStop;
    if (isLong ? b.low <= stop : b.high >= stop) {
      if (banked) {
        // Runner half exits at `stop`: r = (stop − e)/risk − its fee share.
        const runGross = lockR > 0 ? lockR : 0;
        const r = bankFrac > 0
          ? bankA + (runGross * (1 - bankFrac) - (1 - bankFrac) * FEE_R)
          : runGross - FEE_R;
        const how = runGross > 0 ? "lock-stop" : "BE-stop";
        return { r, exitIdx: i, how: trail && peakR > 1 ? "trail-stop" : how };
      }
      return { r: -1 - FEE_R, exitIdx: i, how: "SL" };
    }
    if (!banked && (isLong ? b.high >= tp1 : b.low <= tp1)) banked = true;
    if (banked && (isLong ? b.high >= tp2 : b.low <= tp2)) {
      const runShare = bankFrac > 0 ? (1 - bankFrac) * tp2R - (1 - bankFrac) * FEE_R : tp2R - FEE_R;
      return { r: bankA + runShare, exitIdx: i, how: "TP2" };
    }
    const fav = (isLong ? b.high - e : e - b.low) / slDist;
    if (fav > peakR) peakR = fav;
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - e : e - last) / e) / SL_PCT;
  if (banked) {
    const r = bankFrac > 0
      ? bankA + Math.max(0, runR) * (1 - bankFrac) - (1 - bankFrac) * FEE_R
      : Math.max(0, runR) - FEE_R;
    return { r, exitIdx: j, how: "time(runner≥BE)" };
  }
  return { r: runR - FEE_R, exitIdx: j, how: "time" };
}

/**
 * Ghost limit, with an ATR-denominated PULLBACK offset.
 *
 * off = 0 (limit at the flip close) is PROVABLY identical to a market entry
 * in continuous crypto markets: bar n+1 opens exactly at bar n's close, and
 * every bar's low ≤ its own open (long) / high ≥ its own open (short), so the
 * limit always fills on the first bar at the market price. The first run's
 * byte-identical GHOST/MARKET rows document that equivalence — not a bug, a
 * property of 24/7 markets. Keep off = 0 out of the matrix.
 *
 * off > 0 is the honest version: for a LONG rest the limit off·ATR14 BELOW
 * the flip close (SHORT: above). It fills only on a real pullback — better
 * price, tighter stop distance in absolute terms — at the cost of missed
 * entries when price never returns (no chase, by design).
 */
function ghostFill(kl: Kline[], signalBar: number, side: Side, off: number, cancelBars = GHOST_BARS): { fillIdx: number; price: number } | null {
  const isLong = side === "LONG";
  const close = kl[signalBar].close;
  let limit = close;
  if (off > 0) {
    const atrPct = atrPctAt(kl, signalBar);
    if (atrPct <= 0) return null;
    const atrAbs = (atrPct / 100) * close;
    limit = isLong ? close - off * atrAbs : close + off * atrAbs;
  }
  for (let i = signalBar + 1; i < Math.min(kl.length, signalBar + 1 + cancelBars); i++) {
    const b = kl[i];
    if (isLong ? b.low <= limit : b.high >= limit) return { fillIdx: i, price: limit };
  }
  return null;
}

type Allowed = (pair: string, side: Side, signalTime: number) => boolean;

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
  return `${label.padEnd(36)} n ${String(b.n).padStart(5)} WR ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(9)} avg ${avg.toFixed(3)} maxDD −${b.maxDD.toFixed(1)}R`;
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

  console.log("════════ BANK-RUN LAB — WR ≥ 50% target · selection + ladder + ghost entry ════════");
  console.log(`windows: ${WINDOWS.map((w) => w.label.trim()).join(" · ")} (end pinned ${new Date(PINNED_END).toISOString().slice(0, 16)}Z)`);
  console.log(`ladder: TP1 ${TP1_R}R banks half → BE stop → TP2 2R runner · ghost limit: flip-close for ${GHOST_BARS} bars · fees ${FEE_R}R round-trip\n`);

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

  // 4H EMA75 (the original spec filter — hoisted, shared).
  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    if (!e) return true; // fail-open, matching the standalone lab
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };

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

  function ctxFor(p: string, w: { start: number; end: number }): { kl: Kline[]; ctx: Ctx } | null {
    const raw = k15raw.get(p);
    if (!raw) return null;
    const kl = sliceWindow(raw, w);
    if (kl.length < WARMUP + 10) return null;
    return { kl, ctx: buildCtx(kl) };
  }

  const COMMON: FixedOpts = { slPct: SL_PCT, tpPct: TP_PCT };

  /**
   * One arm of the matrix: trigger → selection → entry style → exit style,
   * with production's sequential rules (1 position/pair, 1h cooldown).
   */
  function runArm(
    w: { start: number; end: number },
    gate: string,
    sel75: boolean,
    entry: "market" | "ghost",
    ladder: boolean,
    tp1R = TP1_R,
    ghostOff = 0,
    tp2R = 2,
    bank = 0.5,
    lockR = 0,
  ): Book {
    const ok = makeAllowed(gate);
    const taken: Trade[] = [];
    for (const p of pairs) {
      const c = ctxFor(p, w);
      if (!c) continue;
      const trades: Trade[] = [];
      let flatFrom = -Infinity;
      let busyUntilIdx = -1;
      for (const s of proxySignals(c.kl, c.ctx, w.start)) {
        if (s.barIdx <= busyUntilIdx) continue;
        if (s.signalTime < flatFrom) continue;
        if (!ok(p, s.side, s.signalTime)) continue;
        if (sel75 && !allowed75(p, s.side, s.signalTime)) continue;

        if (entry === "ghost") {
          const fill = ghostFill(c.kl, s.barIdx, s.side, ghostOff);
          if (!fill) continue; // missed = no chase
          if (fill.fillIdx <= busyUntilIdx) continue;
          const ex = ladder
            ? exitLadder(c.kl, fill.fillIdx, s.side, fill.price, tp1R)
            : exitFixed(c.kl, fill.fillIdx, s.side, fill.price, COMMON);
          if (!ex) continue;
          trades.push({ pair: p, side: s.side, signalTime: s.signalTime, exitTime: c.kl[ex.exitIdx].closeTime, r: ex.r, how: ex.how });
          busyUntilIdx = ex.exitIdx;
          flatFrom = c.kl[ex.exitIdx].closeTime + COOLDOWN_MS;
        } else {
          const ex = ladder
            ? exitLadder(c.kl, s.barIdx + 1, s.side, null, tp1R, tp2R, false, bank, lockR)
            : exitFixed(c.kl, s.barIdx + 1, s.side, null, COMMON);
          if (!ex) continue;
          trades.push({ pair: p, side: s.side, signalTime: s.signalTime, exitTime: c.kl[ex.exitIdx].closeTime, r: ex.r, how: ex.how });
          busyUntilIdx = ex.exitIdx;
          flatFrom = c.kl[ex.exitIdx].closeTime + COOLDOWN_MS;
        }
      }
      taken.push(...trades);
    }
    return summarize(taken);
  }

  // ── TABLE A: anchors (parity with the audited harness) ──
  console.log("════ A · ANCHORS (must reproduce the audited books) ════");
  for (const w of WINDOWS) {
    if (w.key !== "sep") continue;
    const proxy = runArm(w, "4h", false, "market", false);
    console.log(row(`  PROXY anchor (Sep/4h)`, proxy));
  }

  // ── TABLE B: the arm matrix ──
  if (RUN_MATRIX) {
    console.log(`\n════ B · ARM MATRIX (sequential) ════`);
    const header = `${"arm".padEnd(40)}${WINDOWS.map((w) => w.label.trim().padStart(12)).join("")}   worst`;
    console.log(header);
    const arms: { label: string; sel75: boolean; entry: "market" | "ghost"; ladder: boolean; off?: number }[] = [
      { label: "market + fixed (harness default)", sel75: false, entry: "market", ladder: false },
      { label: "market + fixed + EMA75", sel75: true, entry: "market", ladder: false },
      { label: "market + LADDER", sel75: false, entry: "market", ladder: true },
      { label: "market + LADDER + EMA75", sel75: true, entry: "market", ladder: true },
      { label: "PULLBACK .3ATR + fixed", sel75: false, entry: "ghost", ladder: false, off: 0.3 },
      { label: "PULLBACK .3ATR + fixed + EMA75", sel75: true, entry: "ghost", ladder: false, off: 0.3 },
      { label: "PULLBACK .3ATR + LADDER", sel75: false, entry: "ghost", ladder: true, off: 0.3 },
      { label: "PULLBACK .3ATR + LADDER + EMA75", sel75: true, entry: "ghost", ladder: true, off: 0.3 },
      { label: "PULLBACK .6ATR + LADDER + EMA75", sel75: true, entry: "ghost", ladder: true, off: 0.6 },
    ];
    for (const gate of GATES) {
      console.log(`  [${gate}]`);
      const results = arms.map((a) => {
        const books = WINDOWS.map((w) => runArm(w, gate, a.sel75, a.entry, a.ladder, TP1_R, a.off ?? 0));
        return { label: a.label, books, worst: Math.min(...books.map((b) => b.sumR)) };
      });
      for (const r of results) {
        console.log(`${("  " + r.label).padEnd(40)}${r.books.map((b) => r0(b.sumR).padStart(12)).join("")}${r0(r.worst).padStart(9)}`);
      }
      console.log(`${"".padEnd(40)}${WINDOWS.map(() => "n/WR/DD".padStart(12)).join("")}`);
      for (const r of results) {
        console.log(`${("  " + r.label).padEnd(40)}${r.books.map((b) => `${b.n}/${b.wr.toFixed(0)}%/${b.maxDD.toFixed(0)}`.padStart(12)).join("")}`);
      }
      console.log("");
    }
  }

  // ── TABLE C: TP1 × TP2 sweep at the best entry/selection combo ──
  console.log(`\n════ C · TP1 × TP2 SWEEP (market + LADDER + EMA75, sequential) ════`);
  for (const gate of GATES) {
    const line: string[] = [`  [${gate}]`];
    for (const tp1 of [0.75, 1.0, 1.25]) {
      for (const tp2 of [2, 2.5, 3, 3.5]) {
        const books = WINDOWS.map((w) => runArm(w, gate, true, "market", true, tp1, tp2));
        const wrAvg = books.map((b) => b.wr.toFixed(0)).join("/");
        const sums = books.map((b) => r0(b.sumR)).join(" ");
        const dd = books.map((b) => b.maxDD.toFixed(0)).join("/");
        line.push(`    TP1=${tp1}R TP2=${tp2}R  ${sums}  WR ${wrAvg}%  DD ${dd}`);
      }
    }
    console.log(line.join("\n"));
  }

  // ── TABLE C2: the FEE-CLIFF sweep — minimum bank / profit-lock ──
  // Theory: a TP1-then-scratch outcome nets b·TP1R − FEE_R, which is a WIN
  // only while b > FEE_R/TP1R (cliff ≈ 0.08 at TP1=1R). Choose the smallest b
  // above it (or b=0 + a stop locked at lockR > FEE_R) and every non-stop
  // outcome counts as a win while the runner keeps its full size.
  console.log(`\n════ C2 · FEE-CLIFF: minimum bank × profit-lock (market + EMA75, sequential) ════`);
  {
    const cells: { label: string; bank: number; lock: number }[] = [
      { label: "b=0    lock=0    (BE-only)", bank: 0, lock: 0 },
      { label: "b=0    lock=0.08 (at cliff)", bank: 0, lock: 0.08 },
      { label: "b=0    lock=0.10", bank: 0, lock: 0.1 },
      { label: "b=0    lock=0.15 (pure lock)", bank: 0, lock: 0.15 },
      { label: "b=0    lock=0.20", bank: 0, lock: 0.2 },
      { label: "b=0    lock=0.30", bank: 0, lock: 0.3 },
      { label: "b=0    lock=0.50", bank: 0, lock: 0.5 },
      { label: "b=0    lock=0.65", bank: 0, lock: 0.65 },
      { label: "b=0    lock=0.80", bank: 0, lock: 0.8 },
      { label: "b=0    lock=0.95", bank: 0, lock: 0.95 },
      { label: "b=0.09 lock=0    (min-bank)", bank: 0.09, lock: 0 },
      { label: "b=0.5  lock=0    (BANKRUN)", bank: 0.5, lock: 0 },
    ];
    for (const gate of GATES) {
      console.log(`  [${gate}]  (TP1=${TP1_R}R)
            ${WINDOWS.map((w) => w.label.trim().padStart(22)).join("")}`);
      for (const c of cells) {
        const books = WINDOWS.map((w) => runArm(w, gate, true, "market", true, TP1_R, 0, 2, c.bank, c.lock));
        console.log(`    ${c.label.padEnd(36)}${books.map((b) => `${r0(b.sumR)} ${b.wr.toFixed(0)}%`.padStart(22)).join("")}`);
      }
      console.log(`    ${"maxDD →".padEnd(36)}`);
      for (const c of cells) {
        const books = WINDOWS.map((w) => runArm(w, gate, true, "market", true, TP1_R, 0, 2, c.bank, c.lock));
        console.log(`    ${c.label.padEnd(36)}${books.map((b) => `DD ${b.maxDD.toFixed(0)}R n${b.n}`.padStart(22)).join("")}`);
      }
      console.log("");
    }
  }

  // ── lock-trade collector (for profiling) ──
  function lockTrades(w: { start: number; end: number }, gate: string, bank: number, lock: number, sess?: (t: number) => boolean): Trade[] {
    const ok = makeAllowed(gate);
    const taken: Trade[] = [];
    for (const p of pairs) {
      const c = ctxFor(p, w);
      if (!c) continue;
      let flatFrom = -Infinity, busyUntilIdx = -1;
      for (const s of proxySignals(c.kl, c.ctx, w.start)) {
        if (s.barIdx <= busyUntilIdx) continue;
        if (s.signalTime < flatFrom) continue;
        if (!ok(p, s.side, s.signalTime)) continue;
        if (sess && !sess(s.signalTime)) continue;
        if (!allowed75(p, s.side, s.signalTime)) continue;
        const ex = exitLadder(c.kl, s.barIdx + 1, s.side, null, TP1_R, 2, false, bank, lock);
        if (!ex) continue;
        taken.push({ pair: p, side: s.side, signalTime: s.signalTime, exitTime: c.kl[ex.exitIdx].closeTime, r: ex.r, how: ex.how });
        busyUntilIdx = ex.exitIdx;
        flatFrom = c.kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return taken;
  }

  // 1h EMA9/21 (trend-profile feature, distinct from the 1h advisor votes)
  const h1ema = new Map<string, { t: number[]; e9: number[]; e21: number[] }>();
  for (const [p, kl] of k1h) {
    const closes = kl.map((k) => k.close);
    h1ema.set(p, { t: kl.map((k) => k.closeTime), e9: emaSeeded(closes, 9), e21: emaSeeded(closes, 21) });
  }
  const h1dirAt = (pair: string, t: number): "up" | "down" | null => {
    const e = h1ema.get(pair);
    if (!e) return null;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 1 || !Number.isFinite(e.e9[best]) || !Number.isFinite(e.e21[best])) return null;
    return e.e9[best] > e.e21[best] ? "up" : e.e9[best] < e.e21[best] ? "down" : null;
  };
  const h4slopeAt = (pair: string, t: number): "up" | "down" | null => {
    const e = ema75.get(pair);
    if (!e) return null;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 3 || !Number.isFinite(e.ema[best]) || !Number.isFinite(e.ema[best - 3])) return null;
    return e.ema[best] > e.ema[best - 3] ? "up" : e.ema[best] < e.ema[best - 3] ? "down" : null;
  };
  const sessionOf = (t: number): string => {
    const h = new Date(t).getUTCHours();
    if (h < 8) return "asia(00-08)";
    if (h < 13) return "london(08-13)";
    if (h < 21) return "ny(13-21)";
    return "late(21-24)";
  };

  // ── TABLE E: TOUCH × LOCK geometry (the +1R touch level is itself a knob) ──
  console.log(`\n════ E · TOUCH × LOCK GEOMETRY (market + EMA75, sequential) ════`);
  for (const gate of GATES) {
    for (const touch of [0.5, 0.75, 1.0, 1.25, 1.5]) {
      const lock = Math.max(0.1, touch - 0.25);
      const books = WINDOWS.map((w) => runArm(w, gate, true, "market", true, touch, 0, 2, 0, lock));
      const worst = Math.min(...books.map((b) => b.sumR));
      console.log(`  [${gate}] touch ${touch.toFixed(2)}R lock ${lock.toFixed(2)}R → ${books.map((b) => `${r0(b.sumR)} ${b.wr.toFixed(0)}% DD${b.maxDD.toFixed(0)}`).join("  ")}   worst ${r0(worst)}`);
    }
  }

  // ── TABLE F: LOSS PROFILE — who are the remaining −1.08R trades? ──
  const profGate = GATES[0];
  console.log(`\n════ F · LOSS PROFILE (PURE LOCK b=0 lock=0.8, union span, gated(${profGate})) ════`);
  {
    const span = { start: Date.parse("2026-08-01T00:00:00.000Z"), end: PINNED_END };
    const trades = lockTrades(span, profGate, 0, 0.8);
    const feats: { name: string; of: (t: Trade) => string }[] = [
      { name: "1h EMA9/21", of: (t) => { const d = h1dirAt(t.pair, t.signalTime); if (!d) return "n/a"; return t.side === "LONG" ? (d === "up" ? "agree" : "disagree") : (d === "down" ? "agree" : "disagree"); } },
      { name: "4h EMA75 slope", of: (t) => { const d = h4slopeAt(t.pair, t.signalTime); if (!d) return "n/a"; return t.side === "LONG" ? (d === "up" ? "agree" : "disagree") : (d === "down" ? "agree" : "disagree"); } },
      { name: "session (UTC)", of: (t) => sessionOf(t.signalTime) },
      { name: "side", of: (t) => t.side },
      { name: "exit kind", of: (t) => t.how },
    ];
    for (const f of feats) {
      const m = new Map<string, Trade[]>();
      for (const t of trades) {
        const k = f.of(t);
        if (!m.has(k)) m.set(k, []);
        m.get(k)!.push(t);
      }
      const rows = [...m.entries()].sort((a, b) => summarize(b[1]).sumR - summarize(a[1]).sumR);
      console.log(`  ── by ${f.name} ──`);
      for (const [k, ts] of rows) {
        const b = summarize(ts);
        const avg = b.n ? b.sumR / b.n : 0;
        console.log(`     ${k.padEnd(14)} n ${String(b.n).padStart(4)} WR ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(9)} avg ${avg.toFixed(3)}`);
      }
    }
  }

  // ── TABLE G: SESSION FILTER test (the profile's dead-weight buckets) ──
  // London (08-13 UTC) + late (21-24) carried 32% of trades for 1.5% of R in
  // the profile. Because the sequential book reallocates freed slots, testing
  // the filter as a REAL gate (not a partition) is the only honest way to see
  // whether sumR improves.
  console.log(`\n════ G · SESSION FILTER (PURE LOCK b=0 lock=0.8 + EMA75, sequential) ════`);
  {
    const h = (t: number) => new Date(t).getUTCHours();
    const variants: { label: string; sess?: (t: number) => boolean }[] = [
      { label: "all hours (base)", sess: undefined },
      { label: "asia only (00-08)", sess: (t) => h(t) < 8 },
      { label: "ny only (13-21)", sess: (t) => h(t) >= 13 && h(t) < 21 },
      { label: "asia+ny (drop ldn/late)", sess: (t) => h(t) < 8 || (h(t) >= 13 && h(t) < 21) },
      { label: "drop london (08-13)", sess: (t) => h(t) < 8 || h(t) >= 13 },
    ];
    for (const gate of GATES) {
      console.log(`  [${gate}]`);
      for (const v of variants) {
        const books = WINDOWS.map((w) => summarize(lockTrades(w, gate, 0, 0.8, v.sess)));
        const worst = Math.min(...books.map((b) => b.sumR));
        console.log(`    ${v.label.padEnd(28)} ${books.map((b) => `${r0(b.sumR)} ${b.wr.toFixed(0)}% DD${b.maxDD.toFixed(0)}`.padStart(20)).join("  ")}   worst ${r0(worst)}`);
      }
    }
  }

  // ── TABLE D: bucket sign test of the leading arm vs PROXY ──
  console.log(`\n════ D · SIGN TEST · 6 × 7-day buckets · gated(4h) ════`);
  {
    const span = { start: Date.parse("2026-08-01T00:00:00.000Z"), end: PINNED_END };
    const NB = 6;
    const bucketMs = (span.end - span.start) / NB;
    const j = (t: number) => Math.min(NB - 1, Math.max(0, Math.floor((t - span.start) / bucketMs)));
    const vars: { label: string; sel75: boolean; entry: "market" | "ghost"; ladder: boolean; off?: number; trail?: boolean; bank?: number; lock?: number }[] = [
      { label: "PROXY (harness)", sel75: false, entry: "market", ladder: false },
      { label: "BANKRUN b=.5 (prior)", sel75: true, entry: "market", ladder: true },
      { label: "PURE LOCK b=0 lk=.15", sel75: true, entry: "market", ladder: true, bank: 0, lock: 0.15 },
      { label: "MIN-BANK b=.09 lk=0", sel75: true, entry: "market", ladder: true, bank: 0.09, lock: 0 },
    ];
    const perVar: { label: string; bucket: number[]; book: Book }[] = [];
    for (const v of vars) {
      const ok = makeAllowed("4h");
      const taken: Trade[] = [];
      for (const p of pairs) {
        const c = ctxFor(p, span);
        if (!c) continue;
        const trades: Trade[] = [];
        let flatFrom = -Infinity, busyUntilIdx = -1;
        for (const s of proxySignals(c.kl, c.ctx, span.start)) {
          if (s.barIdx <= busyUntilIdx) continue;
          if (s.signalTime < flatFrom) continue;
          if (!ok(p, s.side, s.signalTime)) continue;
          if (v.sel75 && !allowed75(p, s.side, s.signalTime)) continue;
          let ex: { r: number; exitIdx: number; how: string } | null = null;
          if (v.entry === "ghost") {
            const fill = ghostFill(c.kl, s.barIdx, s.side, v.off ?? 0);
            if (!fill) continue;
            if (fill.fillIdx <= busyUntilIdx) continue;
            ex = v.ladder ? exitLadder(c.kl, fill.fillIdx, s.side, fill.price, TP1_R, 2, v.trail ?? false, v.bank ?? 0.5, v.lock ?? 0) : exitFixed(c.kl, fill.fillIdx, s.side, fill.price, COMMON);
          } else {
            ex = v.ladder ? exitLadder(c.kl, s.barIdx + 1, s.side, null, TP1_R, 2, v.trail ?? false, v.bank ?? 0.5, v.lock ?? 0) : exitFixed(c.kl, s.barIdx + 1, s.side, null, COMMON);
          }
          if (!ex) continue;
          trades.push({ pair: p, side: s.side, signalTime: s.signalTime, exitTime: c.kl[ex.exitIdx].closeTime, r: ex.r, how: ex.how });
          busyUntilIdx = ex.exitIdx;
          flatFrom = c.kl[ex.exitIdx].closeTime + COOLDOWN_MS;
        }
        taken.push(...trades);
      }
      const bucket = new Array<number>(NB).fill(0);
      for (const t of taken) bucket[j(t.exitTime)] += t.r;
      perVar.push({ label: v.label, bucket, book: summarize(taken) });
    }
    // ENGINE arm separately (it is a STATE scorer, not a flip list — the first
    // draft ran it inside the per-signal loop and multiplied the book ~700×).
    {
      const ok = makeAllowed("4h");
      const taken: Trade[] = [];
      for (const p of pairs) {
        const c = ctxFor(p, span);
        if (!c) continue;
        let flatFrom = -Infinity, busyUntilIdx = -1;
        for (const s of engineSignals(c.kl, engineCfg, span.start)) {
          if (s.barIdx <= busyUntilIdx) continue;
          if (s.signalTime < flatFrom) continue;
          if (!ok(p, s.side, s.signalTime)) continue;
          const e2 = exitFixed(c.kl, s.barIdx + 1, s.side, null, COMMON);
          if (!e2) continue;
          taken.push({ pair: p, side: s.side, signalTime: s.signalTime, exitTime: c.kl[e2.exitIdx].closeTime, r: e2.r, how: e2.how });
          busyUntilIdx = e2.exitIdx;
          flatFrom = c.kl[e2.exitIdx].closeTime + COOLDOWN_MS;
        }
      }
      const bucket = new Array<number>(NB).fill(0);
      for (const t of taken) bucket[j(t.exitTime)] += t.r;
      perVar.splice(1, 0, { label: "ENGINE (shipped, price-only)", bucket, book: summarize(taken) });
    }
    console.log(`${"span".padEnd(20)}${perVar.map((v) => v.label.padStart(20)).join("")}`);
    for (let b = 0; b < NB; b++) {
      const from = new Date(span.start + b * bucketMs).toISOString().slice(5, 10);
      console.log(`${("  " + from).padEnd(20)}${perVar.map((v) => r0(v.bucket[b]).padStart(20))}`);
    }
    console.log(`${"TOTAL".padEnd(20)}${perVar.map((v) => r0(v.book.sumR).padStart(20))}`);
    console.log(`${"n / WR / maxDD".padEnd(20)}${perVar.map((v) => `${v.book.n}/${v.book.wr.toFixed(0)}%/${v.book.maxDD.toFixed(0)}`.padStart(20))}`);
    const [base, eng, full, lock, minbank] = perVar;
    const test = (a: { bucket: number[] }, b: { bucket: number[] }) => {
      const wins = b.bucket.filter((v, i) => v > a.bucket[i]).length;
      let c = 0; for (let k = wins; k <= NB; k++) c += factorial(NB) / (factorial(k) * factorial(NB - k));
      return { wins, p: c / 2 ** NB };
    };
    const winner = lock.book.sumR > full.book.sumR && lock.book.wr >= 50 ? lock : full;
    const t1 = test(base, full);
    const t2 = test(base, lock);
    const t3 = test(eng, winner);
    console.log(`\nvs PROXY:  BANKRUN-b.5 ${t1.wins}/${NB} (p≈${t1.p.toFixed(3)}) · PURE-LOCK ${t2.wins}/${NB} (p≈${t2.p.toFixed(3)})`);
    console.log(`BEST vs ENGINE: ${t3.wins}/${NB} (p≈${t3.p.toFixed(3)}) — best arm ${winner.label} (WR ${winner.book.wr.toFixed(0)}%)`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("bankrun lab failed:", e); process.exit(1); });
