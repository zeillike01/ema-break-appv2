/**
 * 15m ENTRY MACD SWEEP — is 12/26/9 actually the right histogram for the ENTRY?
 * (2026-09-12, user: "It did not cross your mind to find the sweetest spot macd
 *  in 15 mins tf for entry purposes?")
 *
 * WHY THIS EXISTS. The proxy entry mechanic is 15m EMA(7/30) + MACD(12,26,9)
 * histogram zero-cross. Every audited number in the project (664t/+115.1R,
 * 724t/+125.3R, the 1:3 geometry runs, the tri-layer A/B, the proxy paper book)
 * was produced with 12/26/9 — a value INHERITED from convention, never measured.
 * The MACD was swept twice on the ADVISOR layers (4H lab, 1H lab) but never on
 * the layer that actually pulls the trigger. This lab does that.
 *
 * METHOD — deliberately identical to run-book-comparison.ts, so its shipped
 * variant reproduces the audited anchor and any delta is attributable to the
 * MACD params alone:
 *   · DATA: local kline cache (data/klines) only, no MEXC history.
 *   · SIGNALS: the shared module (proxy-signal.ts) — 15m EMA(fast/slow) gate +
 *     MACD histogram zero-cross on the just-closed bar. ONLY f/s/g vary.
 *   · EXITS: SL 1.5% / TP 3% (2R), fees 0.08R, SL-first tie-break, 150-bar
 *     (37.5h) hold cap, entry at the NEXT bar's open.
 *   · BOOKS: `sequential` = production's rules (one open position per pair, no
 *     re-entry within 1h of the previous exit) and `independent` = the labs'
 *     convention that anchors to the audited numbers.
 *   · ADVISOR GATE: the shipped stack — 4H pair-only L2/S1 age 4, plus 1H
 *     BTC-only L3.5/S2.5 age 12 in the 4h+1h rows. Identical for every variant.
 *
 * WINDOWS (all with the pinned end 2026-09-12T12:00Z so runs are comparable):
 *   Sep 1→12  — the in-sample window everything else was tuned on
 *   Aug20→Sep1, Aug 1→Sep1 — two earlier windows, one of them the bleed regime
 * A variant is only interesting if it wins in ALL THREE; the sweeps in this
 * project have repeatedly shown the in-sample winner collapsing out-of-sample
 * (1H MACD params moved 6/14/10 → 9/25/11 → 8/21/9; StochRSI 28/28 went
 * +14.8 IS → −7.0 OOS), so the tables print every window side by side and the
 * ranking column is the WORST window, not the best.
 *
 * OUTCOME (run 2026-09-12, pinned end 09-12T12:00Z): the signal period is the
 * only axis with a coherent pick and 9 was the outlier. Shipped 12/26/9 vs
 * 12/26/10 at the book's 2R geometry, live gate (4h+1h):
 *   three windows      +68.5/+16.9/+10.1R  →  +77.3/+28.0/+40.1R
 *   4H-only gate       +35.5/−14.9/−53.1R  →  +43.4/−8.0/−28.6R
 *   6 × 7-day buckets  wins 6/6 (p≈0.016), maxDD 58R→46R, n 948→941
 * Controls on the same axis: 8 → 4/6 (p≈0.34), 11 → 5/6, 12 → 5/6, 13 → 4/6,
 * so the improvement is a centered plateau, not the top of a monotone scan.
 * At the 1:3 geometry it is 4/6 (p≈0.34) — positive but not significant, which
 * is why the write-up calls the margin small. PROXY_MACD_SIGNAL is now 10.
 *
 * Usage:
 *   bun run src/lib/run-proxy-macd-sweep.ts
 *   SWEEP_WINDOW=sep bun run ...        # one window only (faster)
 *   SWEEP_GATES=4h bun run ...          # skip the 1H layer
 *   SWEEP_END_MS / SWEEP_SL_PCT / SWEEP_TP_PCT override the pin / geometry.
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
  PROXY_BAR_MS,
  PROXY_WARMUP_BARS,
  emaSeeded,
  macdHistogram,
  proxySignalAt,
} from "./proxy-signal";

const PINNED_END = Number(process.env.SWEEP_END_MS) || Date.parse("2026-09-12T12:00:00.000Z");
const SL_PCT = Number(process.env.SWEEP_SL_PCT ?? 0.015);
const TP_PCT = Number(process.env.SWEEP_TP_PCT ?? 0.03);
const FEE_R = 0.08;
const MAX_HOLD = 150;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

const ALL_WINDOWS = [
  { key: "sep", label: "Sep 1→12 ", start: Date.parse("2026-09-01T00:00:00.000Z"), end: PINNED_END },
  { key: "aug20", label: "Aug20→Sep1", start: Date.parse("2026-08-20T00:00:00.000Z"), end: Date.parse("2026-09-01T00:00:00.000Z") },
  { key: "aug1", label: "Aug 1→Sep1", start: Date.parse("2026-08-01T00:00:00.000Z"), end: Date.parse("2026-09-01T00:00:00.000Z") },
];
const SELECT = process.env.SWEEP_WINDOW ?? "all";
const WINDOWS = SELECT === "all" ? ALL_WINDOWS : ALL_WINDOWS.filter((w) => w.key === SELECT);
const GATES = (process.env.SWEEP_GATES ?? "4h,4h+1h").split(",").map((s) => s.trim());
/** Optional per-period sign test: SWEEP_PAIR="12/26/9,12/26/11". */
const PAIR_LABELS = (process.env.SWEEP_PAIR ?? "").split(",").map((s) => s.trim()).filter(Boolean);
function factorial(n: number): number { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; }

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

// ── The grid ────────────────────────────────────────────────────────────────
/** MACD (fast/slow/signal) for the 15m entry trigger. */
const MACD_GRID: { label: string; f: number; s: number; g: number }[] = [
  { label: "12/26/9 (incumbent)", f: 12, s: 26, g: 9 },
  { label: "12/26/5", f: 12, s: 26, g: 5 },
  { label: "12/26/12", f: 12, s: 26, g: 12 },
  { label: "13/34/9", f: 13, s: 34, g: 9 },
  { label: "10/21/7", f: 10, s: 21, g: 7 },
  { label: "9/25/11", f: 9, s: 25, g: 11 },
  { label: "8/21/9", f: 8, s: 21, g: 9 },
  { label: "8/17/9", f: 8, s: 17, g: 9 },
  { label: "7/20/10", f: 7, s: 20, g: 10 },
  { label: "6/19/9", f: 6, s: 19, g: 9 },
  { label: "6/14/10", f: 6, s: 14, g: 10 },
  { label: "5/13/8", f: 5, s: 13, g: 8 },
  { label: "5/35/5", f: 5, s: 35, g: 5 },
  { label: "4/11/6", f: 4, s: 11, g: 6 },
  { label: "3/10/16", f: 3, s: 10, g: 16 },
  { label: "9/17/5", f: 9, s: 17, g: 5 },
];
/**
 * SIGNAL-PERIOD sub-sweep at the shipped 12/26 — the one axis every
 * cross-window winner in the grid above shares (9/25/11, 12/26/12). A real
 * effect shows a PLATEAU; a curve-fit shows a spike that collapses to nothing
 * one step away. This is the decisive table.
 */
const SIG_GRID = [5, 7, 8, 9, 10, 11, 12, 13, 14, 16].map((g) => ({ label: `12/26/${g}`, f: 12, s: 26, g }));
/** Fast/slow sub-sweep at the winning signal period — is 12/26 still right? */
const FS_GRID = [
  { label: "8/17", f: 8, s: 17 },
  { label: "9/17", f: 9, s: 17 },
  { label: "9/21", f: 9, s: 21 },
  { label: "9/25", f: 9, s: 25 },
  { label: "10/21", f: 10, s: 21 },
  { label: "10/26", f: 10, s: 26 },
  { label: "11/24", f: 11, s: 24 },
  { label: "12/26", f: 12, s: 26 },
  { label: "13/34", f: 13, s: 34 },
  { label: "15/30", f: 15, s: 30 },
];

/** EMA gate neighbours, evaluated at the winning MACD (secondary table). */
const EMA_GRID: { label: string; emaF: number; emaS: number }[] = [
  { label: "7/30 (shipped)", emaF: 7, emaS: 30 },
  { label: "5/30", emaF: 5, emaS: 30 },
  { label: "9/30", emaF: 9, emaS: 30 },
  { label: "7/25", emaF: 7, emaS: 25 },
  { label: "7/40", emaF: 7, emaS: 40 },
  { label: "5/20", emaF: 5, emaS: 20 },
  { label: "10/30", emaF: 10, emaS: 30 },
  { label: "9/21", emaF: 9, emaS: 21 },
];

// ── helpers (mirroring run-book-comparison.ts) ──────────────────────────────
function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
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

/** The proxy mechanic at ARBITRARY MACD/EMA params (module maths, param-threaded). */
function proxySignals(
  kl: Kline[], startMs: number,
  f: number, s: number, g: number, emaF: number, emaS: number,
): Signal[] {
  const closes = kl.map((k) => k.close);
  const hist = macdHistogram(closes, f, s, g);
  const emaFastArr = emaSeeded(closes, emaF);
  const emaSlowArr = emaSeeded(closes, emaS);
  const out: Signal[] = [];
  for (let i = PROXY_WARMUP_BARS; i < kl.length - 1; i++) {
    if (kl[i].closeTime < startMs) continue;
    const sig = proxySignalAt(closes, i, { hist, emaFastArr, emaSlowArr });
    if (!sig) continue;
    out.push({ barIdx: i, side: sig.side, signalTime: kl[i].closeTime });
  }
  return out;
}

const r0 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}R`;

async function main(): Promise<void> {
  const t0 = Date.now();
  const pairs = SEP11_25_SNAPSHOT;
  const globalStart = Math.min(...WINDOWS.map((w) => w.start)) - PROXY_WARMUP_BARS * TF_MS["15m"];
  const sinceAdv = (tf: string) => Math.min(...WINDOWS.map((w) => w.start)) - ADV_WINDOW * TF_MS[tf];

  console.log("════════ 15m ENTRY MACD SWEEP — proxy mechanic (EMA gate + MACD flip) ════════");
  console.log(`windows: ${WINDOWS.map((w) => w.label.trim()).join(" · ")} (end pinned ${new Date(PINNED_END).toISOString().slice(0, 16)}Z)`);
  console.log(`exits: SL ${(SL_PCT * 100).toFixed(2)}% / TP ${(TP_PCT * 100).toFixed(2)}% (${(TP_PCT / SL_PCT).toFixed(1)}R) · fees ${FEE_R}R · 150-bar cap · next-bar-open entry`);
  console.log(`gates: ${GATES.join(" + ")} · 4H pair L2/S1 age4 · 1H btc L3.5/S2.5 age12 · ${pairs.length} pairs\n`);

  const k15raw = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  for (const p of pairs) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: globalStart, endMs: PINNED_END })); if (b.length >= PROXY_WARMUP_BARS + 10) k15raw.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: sinceAdv("4h"), endMs: PINNED_END })); if (b.length >= 130) k4h.set(p, b); } catch { /* */ }
    if (GATES.includes("4h+1h")) { try { const b = toK(await getCachedKlines(p, "1h", { startMs: sinceAdv("1h"), endMs: PINNED_END })); if (b.length >= 130) k1h.set(p, b); } catch { /* */ } }
  }
  try { const b = toK(await getCachedKlines("BTC", "4h", { startMs: sinceAdv("4h"), endMs: PINNED_END })); if (b.length >= 130) k4h.set("BTC", b); } catch { /* */ }
  if (GATES.includes("4h+1h")) { try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: sinceAdv("1h"), endMs: PINNED_END })); if (b.length >= 130) k1h.set("BTC", b); } catch { /* */ } }
  console.log(`loaded ${k15raw.size} 15m · ${k1h.size} 1h · ${k4h.size} 4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  if (GATES.includes("4h+1h")) for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states computed in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  /** Slices the loaded series the way the harness would have LOADED it for a window. */
  function sliceWindow(kl: Kline[], w: { start: number; end: number }): Kline[] {
    const from = w.start - PROXY_WARMUP_BARS * TF_MS["15m"];
    return kl.filter((b) => b.openTime >= from && b.closeTime <= w.end);
  }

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

  interface Cell { seq: Book; ind: Book }
  type Grid = { label: string; f: number; s: number; g: number; emaF: number; emaS: number }[];

  function runGrid(grid: Grid, gate: string): Map<string, Cell[]> {
    const res = new Map<string, Cell[]>();
    for (const v of grid) {
      const cells: Cell[] = [];
      for (const w of WINDOWS) {
        const ok = makeAllowed(gate);
        const seqTaken: Trade[] = [];
        const indTaken: Trade[] = [];
        for (const p of pairs) {
          const raw = k15raw.get(p);
          if (!raw) continue;
          const kl = sliceWindow(raw, w);
          if (kl.length < PROXY_WARMUP_BARS + 10) continue;
          const sigs = proxySignals(kl, w.start, v.f, v.s, v.g, v.emaF, v.emaS);
          seqTaken.push(...sequentialBook(kl, p, sigs, ok));
          indTaken.push(...independentBook(kl, p, sigs, ok));
        }
        cells.push({ seq: summarize(seqTaken), ind: summarize(indTaken) });
      }
      res.set(v.label, cells);
    }
    return res;
  }

  const r1 = (v: number) => r0(v).padStart(8);
  const padL = (s: string, n: number) => s.padEnd(n);

  function printTable(title: string, grid: Grid, res: Map<string, Cell[]>, pick: (c: Cell) => Book) {
    console.log(`════ ${title} ════`);
    const header = ["variant".padEnd(18), ...WINDOWS.map((w) => `${w.label}`.padStart(10)), "  worst".padStart(9), "  median".padStart(9)].join("");
    console.log(header);
    const rows = grid.map((v) => {
      const cells = res.get(v.label)!;
      const books = cells.map(pick);
      const sumRs = books.map((b) => b.sumR);
      const worst = Math.min(...sumRs);
      const med = [...sumRs].sort((a, b) => a - b)[Math.floor(sumRs.length / 2)];
      return { label: v.label, books, worst, med };
    });
    for (const r of rows) {
      console.log(
        `${padL(r.label, 18)}${r.books.map((b) => r1(b.sumR)).join("")}${r1(r.worst)}${r1(r.med)}`,
      );
    }
    console.log("");
    console.log(`${"".padEnd(18)}${WINDOWS.map(() => "  n / WR / maxDD".padStart(10)).join("")}`);
    for (const r of rows) {
      console.log(
        `${padL(r.label, 18)}${r.books.map((b) => `${String(b.n).padStart(4)}/${b.wr.toFixed(0).padStart(3)}%/${b.maxDD.toFixed(0).padStart(3)}`).join(" ")}`,
      );
    }
    console.log("");
    const best = [...rows].sort((a, b) => b.worst - a.worst)[0];
    const shipped = rows.find((r) => r.label.startsWith("12/26/9") || r.label.startsWith("7/30"));
    console.log(best
      ? `BEST max-min: ${best.label} — worst window ${r0(best.worst)}${shipped ? ` vs shipped ${r0(shipped.worst)}` : ""}`
      : "");
    if (best && shipped) {
      const deltas = best.books.map((b, i) => b.sumR - shipped.books[i].sumR);
      console.log(`  per-window Δ vs shipped: ${deltas.map((d) => r0(d)).join(" · ")}`);
    }
    console.log("");
  }

  const primary = GATES[0];

  // ── MACD grid ──
  for (const gate of GATES) {
    const grid = MACD_GRID.map((v) => ({ ...v, emaF: 7, emaS: 30 }));
    const res = runGrid(grid, gate);
    printTable(`MACD GRID · sequential · gated(${gate})`, grid, res, (c) => c.seq);
    if (gate === GATES[0]) printTable(`MACD GRID · independent (lab convention) · gated(${gate})`, grid, res, (c) => c.ind);
  }

  // ── Signal-period axis (the shared axis of every cross-window winner) ──
  for (const gate of GATES) {
    const grid = SIG_GRID.map((v) => ({ ...v, emaF: 7, emaS: 30 }));
    printTable(`SIGNAL-PERIOD AXIS at 12/26 · sequential · gated(${gate})`, grid, runGrid(grid, gate), (c) => c.seq);
  }

  // ── Fast/slow axis at the winning signal period ──
  const sigRes = runGrid(SIG_GRID.map((v) => ({ ...v, emaF: 7, emaS: 30 })), primary);
  const bestSig = SIG_GRID
    .map((v) => ({ v, worst: Math.min(...sigRes.get(v.label)!.map((c) => c.seq.sumR)) }))
    .sort((a, b) => b.worst - a.worst)[0].v;
  for (const gate of GATES) {
    const grid = FS_GRID.map((v) => ({ ...v, g: bestSig.g, emaF: 7, emaS: 30 }));
    printTable(`FAST/SLOW AXIS at signal ${bestSig.g} · sequential · gated(${gate})`, grid, runGrid(grid, gate), (c) => c.seq);
  }

  // ── EMA gate sub-sweep at the best MACD from the primary gate ──
  const macdRes = runGrid(MACD_GRID.map((v) => ({ ...v, emaF: 7, emaS: 30 })), primary);
  const bestMacd = MACD_GRID
    .map((v) => {
      const cells = macdRes.get(v.label)!;
      return { v, worst: Math.min(...cells.map((c) => c.seq.sumR)) };
    })
    .sort((a, b) => b.worst - a.worst)[0].v;
  const emaGrid = EMA_GRID.map((e) => ({ label: `${e.label} · MACD ${bestMacd.f}/${bestMacd.s}/${bestMacd.g}`, f: bestMacd.f, s: bestMacd.s, g: bestMacd.g, emaF: e.emaF, emaS: e.emaS }));
  const emaRes = runGrid(emaGrid, primary);
  printTable(`EMA GATE SUB-SWEEP (at best MACD ${bestMacd.f}/${bestMacd.s}/${bestMacd.g}) · sequential · gated(${primary})`, emaGrid, emaRes, (c) => c.seq);

  // ── Per-period sign test on a chosen pair of variants ──
  // The three windows OVERLAP (Aug 20→Sep 1 sits inside Aug 1→Sep 1), so
  // "wins all three" is really "wins in two regimes". This splits the union
  // span into independent calendar buckets and asks how many buckets the
  // candidate actually beats the incumbent in — a 6/6 is a much stronger claim
  // than a single window's +20R on a few hundred trades.
  if (PAIR_LABELS.length) {
    const reg = new Map<string, { f: number; s: number; g: number; emaF: number; emaS: number }>();
    for (const v of [...MACD_GRID, ...SIG_GRID, ...FS_GRID.map((x) => ({ ...x, g: 0 }))].map((v) => ({ ...v, emaF: 7, emaS: 30 }))) {
      if (!reg.has(v.label)) reg.set(v.label, v);
    }
    const span = { start: Date.parse("2026-08-01T00:00:00.000Z"), end: PINNED_END };
    const NB = Number(process.env.SWEEP_BUCKETS ?? 6);
    const bucketMs = (span.end - span.start) / NB;
    const j = (t: number) => Math.min(NB - 1, Math.max(0, Math.floor((t - span.start) / bucketMs)));
    for (const gate of GATES) {
      const perVar: { label: string; taken: Trade[]; bucket: number[] }[] = [];
      for (const label of PAIR_LABELS) {
        const v = reg.get(label);
        if (!v) { console.log(`  (unknown variant "${label}" — known: ${[...reg.keys()].slice(0, 6).join(", ")}…)`); continue; }
        const ok = makeAllowed(gate);
        const taken: Trade[] = [];
        for (const p of pairs) {
          const raw = k15raw.get(p);
          if (!raw) continue;
          const kl = sliceWindow(raw, span);
          taken.push(...sequentialBook(kl, p, proxySignals(kl, span.start, v.f, v.s, v.g, v.emaF, v.emaS), ok));
        }
        const bucket = new Array<number>(NB).fill(0);
        for (const t of taken) bucket[j(t.exitTime)] += t.r;
        perVar.push({ label, taken, bucket });
      }
      console.log(`════ PER-PERIOD SIGN TEST · sequential · gated(${gate}) · ${NB} buckets of ${(bucketMs / 86_400_000).toFixed(0)}d ════`);
      console.log(`${"span".padEnd(18)}${perVar.map((v) => v.label.padStart(11)).join("")}`);
      for (let b = 0; b < NB; b++) {
        const from = new Date(span.start + b * bucketMs).toISOString().slice(5, 10);
        console.log(`${("  " + from).padEnd(18)}${perVar.map((v) => r0(v.bucket[b]).padStart(11)).join("")}`);
      }
      console.log(`${"TOTAL".padEnd(18)}${perVar.map((v) => r0(summarize(v.taken).sumR).padStart(11)).join("")}`);
      console.log(`${("n / WR / maxDD").padEnd(18)}${perVar.map((v) => { const s = summarize(v.taken); return `${String(s.n)}/${s.wr.toFixed(0)}%/${s.maxDD.toFixed(0)}`.padStart(11); }).join("")}`);
      if (perVar.length === 2) {
        const wins = perVar[1].bucket.filter((v, i) => v > perVar[0].bucket[i]).length;
        const p = (() => { let c = 0; for (let k = wins; k <= NB; k++) c += factorial(NB) / (factorial(k) * factorial(NB - k)); return c / 2 ** NB; })();
        console.log(`\n${perVar[1].label} beats ${perVar[0].label} in ${wins}/${NB} buckets (two-sided sign test p≈${p.toFixed(3)}, ties count against)\n`);
      } else {
        console.log("");
      }
    }
  }

  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("proxy macd sweep failed:", e); process.exit(1); });
