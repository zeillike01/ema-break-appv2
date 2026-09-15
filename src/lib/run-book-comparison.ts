/**
 * BOOK COMPARISON — the labs' PROXY entry mechanic vs the REAL engine signal.
 * (2026-09-12, user question: "the entries are the proxy mechanic (15m EMA 7/30
 * + MACD 12/26/10 histogram) — make another book for this then and let's compare
 * which is better.")
 *
 * WHY THIS EXISTS: every advisor result (4H/1H sweeps, the trio lab) was
 * measured on a proxy entry mechanic because the engine's flow scores need
 * live Layer-1 order-book snapshots the kline cache cannot hold. That makes
 * the advisor ranking internally consistent but leaves one question open: is
 * the proxy book itself as good as the book that actually trades? This lab
 * answers it by running BOTH mechanics over the same bars.
 *
 * THE TWO MECHANICS
 *   PROXY  — 15m EMA(7/30) trend gate + MACD(12,26,10) histogram flip on the
 *            just-closed bar. An EVENT: fires only on the bar the histogram
 *            crosses zero. Exactly what run-trio-advisor-lab.ts uses, so its
 *            `independent` row reproduces the audited anchor book.
 *   ENGINE — the SHIPPED computeLayer2Signal (src/lib/layer2-signal.ts) fed by
 *            the STORED strategy config, price-only. A STATE: with imbalance
 *            and flow both 0, the scored side is "EMA7 vs EMA30 + gap %", so it
 *            re-asserts the same direction on nearly every bar. That is NOT a
 *            book on its own — the real engine only ever holds one position per
 *            pair and re-enters no sooner than COOLDOWN_MS (1h) after the last
 *            exit (convex/strategyEngine.ts: cooldown check + openCoinSet lock,
 *            cooldowns doc stamped on both entry and exit). Hence `sequential`.
 *
 * TWO BOOK STYLES, applied identically to both mechanics so the entry rule is
 * the ONLY variable:
 *   independent — every qualifying signal becomes a trade (the labs' original
 *                 convention; overlapping positions allowed). This is the row
 *                 that anchors to the previously audited numbers.
 *   sequential  — production's rules: at most one open position per pair, and
 *                 no new entry within 1h of the previous EXIT. This is the row
 *                 that answers "which entry mechanic is better" fairly.
 *   A gated-away signal does NOT consume the slot in `sequential` (production
 *   also stays flat and can enter on the next qualifying bar).
 *
 * WHAT THE ENGINE ARM CANNOT REPLAY (price-only, offline):
 *   · imbalance = 0 and flowBias = 0 — the two live L1 terms (22 points each).
 *     The engine book below is therefore its PRICE-ONLY arm.
 *   · fundingRate = null — inert: stored fundingWeight is 0 and paper forces
 *     fundingMode "off".
 *   · shortFlowGate forced OFF for this replay only — the real gate requires
 *     flowBias < 0, which cannot exist offline; leaving it on would block every
 *     short and make the comparison meaningless. Its cost is NOT in these
 *     numbers (production blocks some of these shorts).
 *   · spreadPct = 0 → the "+4 tight spread" bonus is present and the
 *     wide-spread blocker never fires, for BOTH sides equally.
 *   · EMA/RSI are computed on the last 400 closed 15m bars, matching
 *     production's EMA_KLINE_BARS = 400.
 *
 * Usage:
 *   bun run src/lib/run-book-comparison.ts                       # Sep 1 → now
 *   ENGINE_CFG_JSON='{...}' bun run ...                          # stored config
 *   BOOK_START_MS / BOOK_END_MS to pin a window; BOOK_GATE=off|4h|4h+1h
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
// The proxy mechanic is now a SHARED pure module (src/lib/proxy-signal.ts) —
// the same code the proxy paper book runs. This lab uses it directly so the
// research and the live book can never drift apart; the audited anchors below
// double as a parity test for that module.
//
// ⚠ 2026-09-12: the shared signal period moved 9 → 10 (run-proxy-macd-sweep.ts),
// so this lab's PROXY rows no longer reproduce the OLD anchors (724t · +125.3R
// independent / 380t · +35.5R sequential, both at signal 9). The parity numbers
// it prints now are the post-change book — compare against the 12/26/10 rows of
// run-proxy-macd-sweep.ts, not against the pre-change notes in older labs.
import {
  PROXY_WARMUP_BARS,
  macdHistogram,
  proxySignalAt,
  emaSeeded,
  PROXY_EMA_FAST,
  PROXY_EMA_SLOW,
} from "./proxy-signal";

const START_MS = Number(process.env.BOOK_START_MS) || Date.parse("2026-09-01T00:00:00.000Z");
const END_MS = Number(process.env.BOOK_END_MS) || Date.now();

const SL_PCT = Number(process.env.BOOK_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.BOOK_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const WARMUP = 200;
const ADV_WINDOW = 400;
const ENGINE_BARS = 400; // production EMA_KLINE_BARS (convex/strategyEngine.ts)
const COOLDOWN_MS = 60 * 60_000; // production COOLDOWN_MS
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

const GATE = (process.env.BOOK_GATE ?? "4h") as "off" | "4h" | "4h+1h";

// The shipped advisor operating points (read out of the stored rows on
// 2026-09-12): 4H age 4 / LONG 2-SHORT 1 / mode both; 1H age 12 / BTC-only.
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

// ── helpers ─────────────────────────────────────────────────────────────────
function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

/** ATR(14) as a percentage of close, at bar i (Wilder smoothing). */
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

/** 24h quote volume in USD (96 × 15m bars). */
function vol24hAt(kl: Kline[], i: number): number {
  let v = 0;
  for (let j = Math.max(0, i - 95); j <= i; j++) v += kl[j].volume * kl[j].close;
  return v;
}

type Side = "LONG" | "SHORT";
interface Signal { barIdx: number; side: Side; signalTime: number }
interface Trade { pair: string; side: Side; entryIdx: number; exitIdx: number; signalTime: number; exitTime: number; r: number }

/** Common exit model: enter at the OPEN of the bar after the signal. */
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

/**
 * PROXY mechanic — MACD histogram zero-cross gated by EMA7 vs EMA30, via the
 * shared module. `fromIndex` is the module's documented warm-up so the two
 * agree exactly; the closeTime filter is the lab's window start.
 */
function proxySignals(kl: Kline[], pair: string): Signal[] {
  void pair;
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

/** ENGINE mechanic — the shipped signal, evaluated on every closed bar. */
function engineSignals(kl: Kline[], cfg: StrategyConfig): Signal[] {
  const closesAll = kl.map((k) => k.close);
  const out: Signal[] = [];
  for (let i = WARMUP; i < kl.length - 1; i++) {
    if (kl[i].closeTime < START_MS) continue;
    const from = Math.max(0, i + 1 - ENGINE_BARS);
    const candleRangePct = kl[i].close > 0 ? ((kl[i].high - kl[i].low) / kl[i].close) * 100 : 0;
    const sig = computeLayer2Signal(
      closesAll.slice(from, i + 1),
      0,            // imbalance — L1 order book, unavailable offline
      0,            // flowBias  — L1 trade flow, unavailable offline
      null,         // fundingRate — inert (stored fundingWeight 0, paper = "off")
      atrPctAt(kl, i),
      candleRangePct,
      0,            // spreadPct — needs the book; symmetric for both sides
      vol24hAt(kl, i),
      cfg,
    );
    if (!sig.side) continue;
    out.push({ barIdx: i, side: sig.side, signalTime: kl[i].closeTime });
  }
  return out;
}

type Allowed = (pair: string, side: Side, signalTime: number) => boolean;

/**
 * independent — every qualifying signal becomes a trade (the labs' original
 * convention). Anchors to the previously audited numbers. The gate filters
 * trades here rather than blocking slots.
 */
function independentBook(kl: Kline[], pair: string, sigs: Signal[], ok: Allowed): Trade[] {
  const out: Trade[] = [];
  for (const s of sigs) {
    if (!ok(pair, s.side, s.signalTime)) continue;
    const ex = simExit(kl, s.barIdx + 1, s.side);
    if (!ex) continue;
    out.push({ pair, side: s.side, entryIdx: s.barIdx + 1, exitIdx: ex.exitIdx, signalTime: s.signalTime, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
  }
  return out;
}

/**
 * sequential — production's rules: one open position per pair, and no entry
 * inside COOLDOWN_MS of the previous exit. A gated-away signal does not
 * consume the slot (production stays flat and can enter on the next bar).
 */
function sequentialBook(kl: Kline[], pair: string, sigs: Signal[], ok: Allowed): Trade[] {
  const out: Trade[] = [];
  let flatFrom = -Infinity; // earliest closeTime at which a new entry is allowed
  let busyUntilIdx = -1;    // last bar index occupied by the open position
  for (const s of sigs) {
    if (s.barIdx <= busyUntilIdx) continue;
    if (s.signalTime < flatFrom) continue;
    if (!ok(pair, s.side, s.signalTime)) continue;
    const ex = simExit(kl, s.barIdx + 1, s.side);
    if (!ex) continue;
    out.push({ pair, side: s.side, entryIdx: s.barIdx + 1, exitIdx: ex.exitIdx, signalTime: s.signalTime, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
    busyUntilIdx = ex.exitIdx;
    flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
  }
  return out;
}

interface Book { n: number; wr: number; sumR: number; maxDD: number }
function summarize(taken: Trade[]): Book {
  const n = taken.length;
  const wins = taken.filter((e) => e.r > 0).length;
  const sumR = taken.reduce((a, e) => a + e.r, 0);
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const e of chrono) {
    cum += e.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return { n, wr: n ? (wins / n) * 100 : NaN, sumR, maxDD };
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

/**
 * Newest stored verdict with barTime <= t ("as of" read), matching how
 * production's advisor map is read at entry time.
 *
 * STATELESS on purpose: the returned closure is shared by every book built
 * below (4 rows × 25 pairs), and their t values each restart at the window
 * start. A cached forward-only cursor would leave the second and later rows
 * reading the FINAL bar's verdict for the whole window — silently turning a
 * 20%-veto arm into a permanent one-way block.
 */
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

const r0 = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}R`;
const pct = (v: number) => (Number.isNaN(v) ? "  —  " : `${v.toFixed(1)}%`);

async function main(): Promise<void> {
  const t0 = Date.now();
  const pairs = SEP11_25_SNAPSHOT;

  const storedCfg: Record<string, any> | null = process.env.ENGINE_CFG_JSON
    ? JSON.parse(process.env.ENGINE_CFG_JSON)
    : null;
  const cfg: StrategyConfig = resolvePaperConfig(storedCfg);
  // Offline only: the real short-flow gate needs flowBias < 0, which cannot
  // exist without L1 data. Disabling it (not faking the flow) keeps the
  // engine's price-based logic intact and keeps shorts in the sample.
  const engineCfg: StrategyConfig = { ...cfg, shortFlowGate: false };

  console.log("════════ BOOK COMPARISON — proxy mechanic vs real engine signal ════════");
  console.log(`window ${new Date(START_MS).toISOString().slice(0, 10)} → ${new Date(END_MS).toISOString().slice(0, 16).replace("T", " ")}Z · ${pairs.length} pairs · gate ${GATE}`);
  console.log(`common exits: SL ${(SL_PCT * 100).toFixed(2)}% / TP ${(TP_PCT * 100).toFixed(2)}% (${(TP_PCT / SL_PCT).toFixed(1)}R) · fees ${FEE_R}R · hold cap ${MAX_HOLD}×15m · entry at next-bar open`);
  console.log(`sequential rules: 1 open position per pair · ${COOLDOWN_MS / 60_000}min cooldown from the previous EXIT (engine COOLDOWN_MS / openCoinSet / cooldowns doc)`);
  console.log(`engine cfg: EMA ${engineCfg.emaFast}/${engineCfg.emaSlow} · minScore ${engineCfg.minScore} · minGap ${engineCfg.minGap} · gapThr ${engineCfg.gapThreshold}% · atrSpike ${engineCfg.atrSpikeMult}× · stretch ${engineCfg.maxEmaStretchPct}% · trendGates ${engineCfg.longTrendGate}/${engineCfg.shortTrendGate} · flow/book ommitted (offline) · shortFlowGate OFF (offline)\n`);

  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();

  const since15 = START_MS - WARMUP * TF_MS["15m"];
  const sinceAdv = (tf: string) => START_MS - ADV_WINDOW * TF_MS[tf];
  for (const p of pairs) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: END_MS })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: sinceAdv("4h"), endMs: END_MS })); if (b.length >= 130) k4h.set(p, b); } catch { /* */ }
  }
  try { const b = toK(await getCachedKlines("BTC", "4h", { startMs: sinceAdv("4h"), endMs: END_MS })); if (b.length >= 130) k4h.set("BTC", b); } catch { /* */ }
  try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceAdv("1h"), endMs: END_MS })); if (b.length >= 130) k1h.set("BTC", b); } catch { /* */ }
  console.log(`loaded ${k15.size} 15m · ${k1h.size} 1h · ${k4h.size} 4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // ── signals ──
  const proxy = new Map<string, Signal[]>();
  const engine = new Map<string, Signal[]>();
  for (const p of pairs) {
    const kl = k15.get(p);
    if (!kl) continue;
    proxy.set(p, proxySignals(kl, p));
    engine.set(p, engineSignals(kl, engineCfg));
  }
  const nProxy = [...proxy.values()].reduce((a, v) => a + v.length, 0);
  const nEngine = [...engine.values()].reduce((a, v) => a + v.length, 0);
  console.log(`signals: PROXY ${nProxy} (MACD-flip events) · ENGINE ${nEngine} (EMA-direction bars)\n`);

  // ── advisor gate ──
  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  if (GATE !== "off") {
    for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
    if (GATE === "4h+1h") for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  }

  // DIAGNOSTIC: per-key 4H veto rate. A key that rejects ~everything is a red
  // flag (bad scale, wrong bar alignment, or a genuinely flagged regime) and
  // must be explained before any veto number is trusted.
  if (process.env.BOOK_DIAG) {
    const rowsD: string[] = [];
    for (const [p, kl] of k4h) {
      const st = advisorStates(kl, CFG_4H);
      let n = 0, lv = 0, sv = 0;
      // Rate at the THRESHOLD THE GATE ACTUALLY USES (LONG 2 / SHORT 1), not
      // the stored status field — that one is computed with the shared
      // threshold and understates how often a 1-vote short veto fires.
      for (const v of st.values()) {
        n++;
        if (advisorVetoForMode(v, null, "LONG", 2, "pair").status === "veto") lv++;
        if (advisorVetoForMode(v, null, "SHORT", 1, "pair").status === "veto") sv++;
      }
      rowsD.push(`${p.padEnd(6)} bars ${String(n).padStart(4)} · long-veto(L2) ${((lv / n) * 100).toFixed(0).padStart(3)}% · short-veto(S1) ${((sv / n) * 100).toFixed(0).padStart(3)}%`);
    }
    console.log("\n4H ADVISOR VETO RATE BY KEY (stored CFG_4H):");
    for (const r of rowsD) console.log("  " + r);
  }
  // Veto accounting — production logs the blocking source on every rejected
  // candidate, so the replay must be able to say WHY a signal never traded.
  const blocks = { pass: 0, pair: 0, btc: 0, pairBtc: 0, h1: 0 };
  const allowed: Allowed = (pair, side, signalTime) => {
    if (GATE === "off") return true;
    const th4 = side === "LONG" ? 2 : 1;
    const v4 = advisorVetoForMode(
      lookups.get(`4h:${pair}`)?.(signalTime), lookups.get("4h:BTC")?.(signalTime),
      side, th4, "both",
    );
    if (v4.status === "veto") {
      if (v4.source === "pair") blocks.pair++;
      else if (v4.source === "btc") blocks.btc++;
      else blocks.pairBtc++;
      return false;
    }
    if (GATE === "4h+1h") {
      const th1 = side === "LONG" ? 3.5 : 2.5;
      const v1 = advisorVetoForMode(
        lookups.get(`1h:${pair}`)?.(signalTime), lookups.get("1h:BTC")?.(signalTime),
        side, th1, "btc",
      );
      if (v1.status === "veto") { blocks.h1++; return false; }
    }
    blocks.pass++;
    return true;
  };

  type Row = { name: string; book: Book; long: Book; short: Book; trades: Trade[] };
  const rows: Row[] = [];
  const mechanics: [string, Map<string, Signal[]>][] = [
    ["PROXY (EMA7/30 + MACD flip)", proxy],
    ["ENGINE (shipped signal, price-only)", engine],
  ];
  for (const [mname, sigMap] of mechanics) {
    for (const style of ["independent", "sequential"] as const) {
      for (const gated of [false, true]) {
        const taken: Trade[] = [];
        for (const p of pairs) {
          const kl = k15.get(p), sigs = sigMap.get(p);
          if (!kl || !sigs) continue;
          const ok: Allowed = gated ? allowed : () => true;
          taken.push(...(style === "independent" ? independentBook(kl, p, sigs, ok) : sequentialBook(kl, p, sigs, ok)));
        }
        rows.push({
          name: `${mname.split(" (")[0].padEnd(6)} ${style.padEnd(11)} ${gated ? `gated(${GATE})` : "raw      "}`,
          book: summarize(taken),
          long: summarize(taken.filter((e) => e.side === "LONG")),
          short: summarize(taken.filter((e) => e.side === "SHORT")),
          trades: taken,
        });
      }
    }
  }

  console.log("════════ SIDE BY SIDE ════════");
  console.log("mechanic  book style  gate              n      WR      sumR    avgR     maxDD");
  for (const r of rows) {
    const avg = r.book.n ? r.book.sumR / r.book.n : 0;
    console.log(
      `${r.name.padEnd(36)} ${String(r.book.n).padStart(6)} ${pct(r.book.wr).padStart(7)} ${r0(r.book.sumR).padStart(9)} ${avg.toFixed(3).padStart(7)} ${("−" + r.book.maxDD.toFixed(1) + "R").padStart(9)}`,
    );
  }

  if (GATE !== "off") {
    const tot = blocks.pair + blocks.btc + blocks.pairBtc + blocks.h1;
    console.log(`\nwhy the gate rejected (evaluations, both mechanics): pair-only ${blocks.pair} · BTC-only ${blocks.btc} · pair+BTC ${blocks.pairBtc}${GATE === "4h+1h" ? ` · 1H ${blocks.h1}` : ""} → ${tot} blocked`);
  }

  console.log("\nper side (sequential, gated):");
  for (const r of rows.filter((x) => x.name.includes("sequential") && x.name.includes("gated"))) {
    console.log(`  ${r.name.padEnd(36)} LONG ${String(r.long.n).padStart(5)}t ${pct(r.long.wr).padStart(6)} ${r0(r.long.sumR).padStart(9)} | SHORT ${String(r.short.n).padStart(5)}t ${pct(r.short.wr).padStart(6)} ${r0(r.short.sumR).padStart(9)}`);
  }

  // ── Overlap between the two mechanics' sequential books ──
  const seqGated = rows.filter((x) => x.name.includes("sequential") && x.name.includes("gated"));
  if (seqGated.length === 2) {
    const [pr, en] = seqGated;
    const key = (e: Trade) => `${e.pair}|${e.side}|${e.signalTime}`;
    const pS = new Set(pr.trades.map(key));
    const eS = new Set(en.trades.map(key));
    let both = 0;
    for (const k of pS) if (eS.has(k)) both++;
    console.log(`\nOVERLAP (sequential, gated): proxy-only ${pS.size - both}t · engine-only ${eS.size - both}t · shared ${both}t`);
    if (both > 0) {
      const sh = summarize(pr.trades.filter((e) => eS.has(key(e))));
      console.log(`  shared trades: ${sh.n}t · WR ${pct(sh.wr)} · ${r0(sh.sumR)}`);
    }
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("book comparison failed:", e); process.exit(1); });
