/**
 * BTC-GATE A/B — does removing BTC from the 4H advisor gate hurt?
 * (2026-09-12, user request: "If we remove BTC. Will it hurt? Can you backtest
 *  from September 1 up to now? There's a cache Kline so no need to fetch MEXC.")
 *
 * Method — IDENTICAL entry catalog and exit sim to the audited 1H sweeps
 * (run-1h-macd-sweep.ts), so numbers are comparable with everything already
 * reported. Only the 4H advisor's MODE varies.
 *   - DATA: local kline cache (data/klines) only — no MEXC history calls.
 *   - ENTRIES: 15m EMA(7/30) trend gate + MACD(12,26,9) histogram flip on closed
 *     bars. Computed ONCE and REUSED for all modes.
 *   - EXITS: SL 1.5% / TP 3% (2R), fees 0.08R, SL-first on same-bar touches,
 *     150-bar max hold. Simulated shadow exits for vetoed signals.
 *   - ADVISOR: shipped evaluateAdvisor on 4H bars, 400-bar window per closed bar,
 *     shipped defaults (MACD 6/14/10 w1, StochRSI 14/14/3/3 %D, strong 2 /
 *     weak 0.5, divergence age 6, VWAP 3%, RSI 70). Thresholds L2/S1.
 *   - JOIN: each 15m signal looks up the newest 4H state whose closeTime <= the
 *     signal bar's closeTime (exactly what the engine does against the stored
 *     doc). Stateless binary search, so no forward-cursor lookahead.
 *
 * MODES COMPARED (one gate, four settings):
 *   off   — no advisor at all (raw book, the reference)
 *   both  — pair verdict OR BTC verdict blocks        ← CURRENT SHIPPED LIVE MODE
 *   pair  — pair's own verdict only (BTC REMOVED)     ← the question asked
 *   btc   — BTC's verdict only (pair removed)
 *
 * Reported per mode: taken / WR / sumR / max drawdown in R, plus per-side
 * (LONG/SHORT) and per-phase (rally Sep1-8 / downtrend Sep9-11 / chop Sep12+)
 * breakdowns — because a blanket BTC veto can only be judged against the regime
 * it fired in. Then the attribution block: how many blocks BTC caused ALONE and
 * what those trades were worth (the exact value being removed).
 *
 * NOTE on geometry: the catalog is per-signal (no one-position-per-pair
 * occupancy), so drawdown is indicative, not a broker-accurate equity curve.
 * Every mode sees the identical catalog, so the COMPARISON is clean.
 *
 * Usage:
 *   bun run src/lib/run-btc-gate-ab.ts
 *   AB_END_MS=<ms> bun run src/lib/run-btc-gate-ab.ts   # pin the data tail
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
const END_MS = Number(process.env.AB_END_MS) || Date.now();

const SL_PCT = Number(process.env.AB_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.AB_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 60;
const ADV_WINDOW = 400;

// Phase boundaries (UTC) — the regime path found in the earlier audit:
//   rally Sep 1-8 · sharp downtrend Sep 9-11 · bounce/chop Sep 12+
const PHASE2_MS = Date.parse("2026-09-09T00:00:00.000Z");
const PHASE3_MS = Date.parse("2026-09-12T00:00:00.000Z");

// Shipped 4H advisor config (nothing swept here — this is the live setting).
const BASE_CFG = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 6,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorMacdWeight: 1,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
};

const TH4H = { long: 2, short: 1 }; // shipped per-side thresholds

type Mode = "off" | "both" | "pair" | "btc";
const MODES: Mode[] = ["off", "both", "pair", "btc"];

// ── Indicator helpers (identical to the sweeps) ─────────────────────────────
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

/** Advisor state for every closed HTF bar (closeTime >= START_MS), 400-bar windows. */
function advisorStates(
  kHtf: Kline[],
  cfg: typeof BASE_CFG,
): Map<number, StoredAdvisorMetrics> {
  const map = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kHtf.length; i++) {
    if (kHtf[i].closeTime < START_MS) continue;
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kHtf.slice(lo, i + 1), cfg);
    if (st) map.set(st.barTime, toStored(st));
  }
  return map;
}

/** Stateless binary search — newest key <= t (safe across non-monotonic lookups). */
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

// ── Entry catalog (computed ONCE, reused across every mode) ─────────────────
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
    const tpR = TP_PCT / SL_PCT; // R normalisation follows the actual geometry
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

// ── Stats ───────────────────────────────────────────────────────────────────
interface Book {
  n: number;
  wr: number;
  sumR: number;
  maxDD: number;
  wins: number;
  losses: number;
}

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
  return { n, wr: n ? (wins / n) * 100 : NaN, sumR, maxDD, wins, losses: n - wins };
}

const r0 = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}R`;
const pct = (v: number) => (Number.isNaN(v) ? "  —  " : `${v.toFixed(1)}%`);

function phaseOf(t: number): "rally" | "downtrend" | "chop" {
  if (t < PHASE2_MS) return "rally";
  if (t < PHASE3_MS) return "downtrend";
  return "chop";
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const pairs = SEP11_25_SNAPSHOT;
  const t0 = Date.now();
  console.log("════════ BTC-GATE A/B — does removing BTC from the 4H advisor hurt? ════════");
  console.log(
    `window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 16).replace("T", " ")}Z · ` +
      `${pairs.length} pairs · geometry SL ${(SL_PCT * 100).toFixed(2)}% / TP ${(TP_PCT * 100).toFixed(2)}% · thresholds L${TH4H.long}/S${TH4H.short}\n`,
  );

  // ── Load disk cache (15m entries + 4H advisor, plus warmup) ──
  const WARM_15M_MS = WARMUP * 15 * 60_000;
  const WARM_4H_MS = ADV_WINDOW * 4 * 3600_000;
  const toK = (b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]) =>
    b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));

  const k15 = new Map<string, Kline[]>();
  const adv4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  let btcAdv: Map<number, StoredAdvisorMetrics> | undefined;

  try {
    const btc4h = toK(await getCachedKlines("BTC", "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS }));
    if (btc4h.length >= 130) btcAdv = advisorStates(btc4h, BASE_CFG);
  } catch { /* fail open */ }

  for (const p of pairs) {
    try {
      const b = await getCachedKlines(p, "15m", { startMs: START_MS - WARM_15M_MS, endMs: END_MS });
      if (b.length >= WARMUP + 10) k15.set(p, toK(b));
    } catch { /* skip pair */ }
    try {
      const b = await getCachedKlines(p, "4h", { startMs: START_MS - WARM_4H_MS, endMs: END_MS });
      if (b.length >= 130) adv4h.set(p, advisorStates(toK(b), BASE_CFG));
    } catch { /* fail open */ }
  }
  console.log(`loaded disk cache: ${k15.size} 15m series · ${adv4h.size} pair 4H series · BTC 4H ${btcAdv ? "ok" : "MISSING"} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // ── Entry catalog ──
  const entries: Entry[] = [];
  for (const p of pairs) {
    const kl = k15.get(p);
    if (kl) entries.push(...buildEntries(kl, p));
  }
  const raw = summarize(entries);
  console.log(`entry catalog: ${raw.n} signals · WR ${pct(raw.wr)} · ${r0(raw.sumR)}\n`);

  const pairAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of adv4h) pairAt.set(p, mkLookup(m));
  const btcAt = mkLookup(btcAdv);

  // ── Per-entry verdicts, computed once per mode ──
  const allowedBy = new Map<Mode, boolean[]>();
  const srcTally = { pair: 0, btc: 0, both: 0 }; // over mode="both" vetoes
  for (const mode of MODES) {
    const arr = entries.map((e) => {
      if (mode === "off") return true;
      const th = e.side === "LONG" ? TH4H.long : TH4H.short;
      const v = advisorVetoForMode(pairAt.get(e.pair)?.(e.closeTime), btcAt(e.closeTime), e.side, th, mode);
      if (mode === "both" && v.status === "veto") {
        if (v.source === "pair") srcTally.pair++;
        else if (v.source === "btc") srcTally.btc++;
        else srcTally.both++;
      }
      return v.status !== "veto";
    });
    allowedBy.set(mode, arr);
  }

  const takenOf = (mode: Mode) => entries.filter((_, i) => allowedBy.get(mode)![i]);

  // ── Head-to-head table ──
  console.log("════════ HEAD-TO-HEAD ════════");
  console.log("mode     taken     WR      sumR    maxDD    wins/losses");
  const books = new Map<Mode, Book>();
  for (const mode of MODES) {
    const b = summarize(takenOf(mode));
    books.set(mode, b);
    console.log(
      `${mode.padEnd(6)} ${String(b.n).padStart(6)}  ${pct(b.wr).padStart(6)}  ${r0(b.sumR).padStart(8)}  ${("−" + b.maxDD.toFixed(1) + "R").padStart(8)}   ${String(b.wins).padStart(4)}/${String(b.losses).padEnd(4)}`,
    );
  }

  const offB = books.get("off")!;
  const bothB = books.get("both")!;
  const pairB = books.get("pair")!;
  const btcB = books.get("btc")!;

  console.log("\n════════ WHAT EACH LAYER CONTRIBUTES (vs raw) ════════");
  console.log(`4H advisor, BTC REMOVED (pair): ${pairB.n}t · WR ${pct(pairB.wr)} · ${r0(pairB.sumR)} → Δ ${r0(pairB.sumR - offB.sumR)} vs raw · maxDD ${pairB.maxDD.toFixed(1)}R (raw ${offB.maxDD.toFixed(1)}R)`);
  console.log(`4H advisor, SHIPPED (both):     ${bothB.n}t · WR ${pct(bothB.wr)} · ${r0(bothB.sumR)} → Δ ${r0(bothB.sumR - offB.sumR)} vs raw · maxDD ${bothB.maxDD.toFixed(1)}R`);
  console.log(`4H advisor, BTC ONLY (btc):     ${btcB.n}t · WR ${pct(btcB.wr)} · ${r0(btcB.sumR)} → Δ ${r0(btcB.sumR - offB.sumR)} vs raw · maxDD ${btcB.maxDD.toFixed(1)}R`);
  console.log(`\nREMOVING BTC (pair − both):     ${pairB.n - bothB.n >= 0 ? "+" : ""}${pairB.n - bothB.n} trades · ΔsumR ${r0(pairB.sumR - bothB.sumR)} · ΔWR ${(pairB.wr - bothB.wr >= 0 ? "+" : "") + (pairB.wr - bothB.wr).toFixed(1)}pp · ΔmaxDD ${(pairB.maxDD - bothB.maxDD).toFixed(1)}R`);

  // ── Attribution: what BTC alone blocked ──
  const bothArr = allowedBy.get("both")!;
  const pairArr = allowedBy.get("pair")!;
  const btcArr = allowedBy.get("btc")!;
  const btcAlone: Entry[] = [];
  const pairAlone: Entry[] = [];
  entries.forEach((e, i) => {
    if (pairArr[i] && !bothArr[i]) btcAlone.push(e); // pair allowed, both blocked ⇒ BTC's doing
    if (btcArr[i] && !bothArr[i]) pairAlone.push(e);
  });
  const btcAloneB = summarize(btcAlone);
  const pairAloneB = summarize(pairAlone);

  console.log("\n════════ BLOCK ATTRIBUTION (mode = both) ════════");
  console.log(`vetoes caused by the PAIR's own chart: ${srcTally.pair} · by BTC ALONE: ${srcTally.btc} · by both together: ${srcTally.both}  (of ${entries.length} signals)`);
  console.log(`BTC-ALONE blocks:  ${btcAloneB.n}t · WR ${pct(btcAloneB.wr)} · ${r0(btcAloneB.sumR)}  → BTC's net value = ${r0(-btcAloneB.sumR)} (positive = it saved money)`);
  console.log(`PAIR-ALONE blocks: ${pairAloneB.n}t · WR ${pct(pairAloneB.wr)} · ${r0(pairAloneB.sumR)}  → pair's net value = ${r0(-pairAloneB.sumR)}`);
  for (const side of ["LONG", "SHORT"] as const) {
    const s = summarize(btcAlone.filter((e) => e.side === side));
    if (s.n) console.log(`   BTC-alone ${side}s: ${s.n}t · WR ${pct(s.wr)} · ${r0(s.sumR)} → value ${r0(-s.sumR)}`);
  }

  // ── Per-side + per-phase for the three real modes ──
  console.log("\n════════ BY SIDE ════════");
  console.log("side   | pair-only                 | shipped (both)             | raw");
  for (const side of ["LONG", "SHORT"] as const) {
    const p = summarize(takenOf("pair").filter((e) => e.side === side));
    const b = summarize(takenOf("both").filter((e) => e.side === side));
    const o = summarize(entries.filter((e) => e.side === side));
    console.log(
      `${side.padEnd(6)} | ${String(p.n).padStart(4)}t ${pct(p.wr).padStart(6)} ${r0(p.sumR).padStart(8)} | ${String(b.n).padStart(4)}t ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(8)} | ${String(o.n).padStart(4)}t ${pct(o.wr).padStart(6)} ${r0(o.sumR).padStart(8)}`,
    );
  }

  console.log("\n════════ BY PHASE (the regime test) ════════");
  console.log("phase               | pair-only                 | shipped (both)             | raw");
  for (const ph of ["rally", "downtrend", "chop"] as const) {
    const pE = takenOf("pair").filter((e) => phaseOf(e.closeTime) === ph);
    const bE = takenOf("both").filter((e) => phaseOf(e.closeTime) === ph);
    const oE = entries.filter((e) => phaseOf(e.closeTime) === ph);
    const p = summarize(pE), b = summarize(bE), o = summarize(oE);
    console.log(
      `${ph.padEnd(19)} | ${String(p.n).padStart(4)}t ${pct(p.wr).padStart(6)} ${r0(p.sumR).padStart(8)} | ${String(b.n).padStart(4)}t ${pct(b.wr).padStart(6)} ${r0(b.sumR).padStart(8)} | ${String(o.n).padStart(4)}t ${pct(o.wr).padStart(6)} ${r0(o.sumR).padStart(8)}`,
    );
  }
  // The margin that matters most: what BTC removed inside the drawdown leg.
  const ddPair = summarize(takenOf("pair").filter((e) => phaseOf(e.closeTime) === "downtrend"));
  const ddBoth = summarize(takenOf("both").filter((e) => phaseOf(e.closeTime) === "downtrend"));
  console.log(`\ndowntrend leg only — BTC's contribution there: ΔsumR ${r0(ddBoth.sumR - ddPair.sumR)} on ${ddBoth.n - ddPair.n} fewer trades`);

  // ── Weekly equity curve (chronological, indicative) ──
  console.log("\n════════ CHRONOLOGICAL EQUITY (every signal, sorted by close time) ════════");
  const wk = (t: number) => new Date(t).toISOString().slice(0, 10);
  const days = [...new Set(entries.map((e) => wk(e.closeTime)))].sort();
  console.log("day        | pair-only | shipped (both) | raw");
  for (const d of days) {
    const run = (mode: Mode) =>
      summarize(takenOf(mode).filter((e) => wk(e.closeTime) <= d)).sumR;
    console.log(`${d} | ${r0(run("pair")).padStart(9)} | ${r0(run("both")).padStart(14)} | ${r0(run("off")).padStart(8)}`);
  }

  console.log("\n════════ VERDICT DATA SUMMARY ════════");
  const dSum = pairB.sumR - bothB.sumR;
  const dDD = pairB.maxDD - bothB.maxDD;
  const dN = pairB.n - bothB.n;
  console.log(`removing BTC: ${dN >= 0 ? "+" : ""}${dN} trades · ${r0(dSum)} P&L · maxDD ${dDD >= 0 ? "+" : ""}${dDD.toFixed(1)}R`);
  console.log(`BTC-ALONE blocked trades were worth ${r0(btcAloneB.sumR)} (WR ${pct(btcAloneB.wr)}) — BTC's veto was ${btcAloneB.sumR < 0 ? "PROFITABLE (removing it costs money)" : "COSTLY (removing it saves money)"}`);
  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("ab failed:", e); process.exit(1); });
