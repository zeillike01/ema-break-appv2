#!/usr/bin/env bun
/**
 * ADVISOR REPRICE LAB (2026-10-06): put the enforced 4H advisor through the
 * bar it enforces on everything else.
 *
 * CONFLICT. The advisor ships enforced (mode both, LONG thr 2 / SHORT thr 1)
 * on small-sample evidence (Sep drawdown origin, pattern hit-rates, 2–4 week
 * trio windows). The only bar-cleared read — FULLSTACK on 92 days — says it
 * deletes 583 trades at +0.093 R/t (book +46.9R → −7.1R). Attribution (parity
 * exact: 1618 / 583 / +54.042) blames the BTC leg (+52.2R killed) and the
 * SHORT threshold-1 hair-trigger on single bullish-volume divergences
 * (+65.7R killed), while the pair leg (−15.7R) and LONG thr-2 (−11.7R) point
 * the right way.
 *
 * PRE-REGISTERED ARMS (declared before any number prints), as deletions of
 * vetoed entries on the 6-month engine book (2026-03-20 → 09-20, rlock
 * 1.5/0.25/6, ~3,212 trades — parity-anchored below):
 *   A1 shipped   — 4H mode both, LONG 2 / SHORT 1 (the re-price itself)
 *   A2 pair-only — 4H mode pair, LONG 2 / SHORT 1 (drop the BTC leg)
 *   A3 short-2   — 4H mode both, LONG 2 / SHORT 2 (kill the hair-trigger)
 *   A4 pair+S2   — 4H mode pair, LONG 2 / SHORT 2 (both fixes)
 * 2026-10-06 extension — the 1H layer (SAME detector on 1H bars, tfLabel 1H,
 * divergence age 12 = the shipped 1H value in convex/advisor.ts) repriced on
 * the IDENTICAL 6-month book and bar. The layer's only evidence is a 2–4 week
 * trio-window grid claim (4H=pair + 1H=btc +74.3R over pair-only 4H) that
 * conflicts with the BTC-leg conviction above and never cleared a bar:
 *   B1 1H both    — 1H mode both, LONG 2 / SHORT 1 (1H shipped-convention)
 *   B2 1H pair    — 1H mode pair, LONG 2 / SHORT 1
 *   B3 1H short-2 — 1H mode both, LONG 2 / SHORT 2
 *   B4 1H pair+S2 — 1H mode pair, LONG 2 / SHORT 2
 *   C1 grid-best  — 4H pair-only ∪ 1H BTC-only, LONG 2 / SHORT 1 (the old
 *                    grid's best cell, repriced at 6 months)
 * BAR (6-month harness standard): full-window paired-day |t| ≥ 2 AND both
 * halves |t| ≥ 2, plus beating the 200-seed random-deletion p95.
 * Terminal outcomes: keep (A1 clears) / demote to tag (A1 fails — DONE,
 * ADVISOR_REPRICE_JOURNAL §3) / ship refined arm (any B/C arm clears).
 * Nothing arms here — this lab only prices; wiring is a separate user decision.
 *
 * Usage: bun run lab:advreprice
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import {
  advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics,
} from "./htf-advisor";

const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const ADV_WINDOW = 400;
// Identical loader bounds to run-6m-rlock-backtest.ts — entry parity depends on them.
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const WARMUP_1H_BARS = 300;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3.0,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};
const ADV_CFG = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
  advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
// 1H layer config (2026-10-06): the SAME detector on 1H bars — tfLabel 1H so
// reason strings are attributable, divergence age 12 = the shipped 1H value
// (convex/advisor.ts advisor1hDivergenceAgeBars). All vote weights identical.
const ADV_CFG_1H = { ...ADV_CFG, advisorTfLabel: "1H", advisorDivergenceAgeBars: 12 };

export type ArmId = "A1" | "A2" | "A3" | "A4" | "B1" | "B2" | "B3" | "B4" | "C1";
export const ARMS: Array<{ id: ArmId; name: string; mode: "both" | "pair"; thrShort: number }> = [
  { id: "A1", name: "A1 shipped (both, L2/S1)", mode: "both", thrShort: 1 },
  { id: "A2", name: "A2 pair-only (pair, L2/S1)", mode: "pair", thrShort: 1 },
  { id: "A3", name: "A3 short-2 (both, L2/S2)", mode: "both", thrShort: 2 },
  { id: "A4", name: "A4 pair+S2 (pair, L2/S2)", mode: "pair", thrShort: 2 },
  { id: "B1", name: "B1 1H both (L2/S1)", mode: "both", thrShort: 1 },
  { id: "B2", name: "B2 1H pair (L2/S1)", mode: "pair", thrShort: 1 },
  { id: "B3", name: "B3 1H both S2 (L2/S2)", mode: "both", thrShort: 2 },
  { id: "B4", name: "B4 1H pair+S2 (L2/S2)", mode: "pair", thrShort: 2 },
  { id: "C1", name: "C1 4Hpair+1Hbtc (L2/S1)", mode: "both", thrShort: 1 },
];

export type Row = {
  pair: string; side: "LONG" | "SHORT"; entryTime: number; r: number; day: number;
  vetoBoth: boolean; vetoPair: boolean; vetoS2both: boolean; vetoS2pair: boolean;
  veto1hBoth: boolean; veto1hPair: boolean; veto1hBtc: boolean;
  veto1hS2both: boolean; veto1hS2pair: boolean;
  reasons: string[];
  reasons1h: string[];
};

export function vetoedByArm(r: Row, id: ArmId): boolean {
  switch (id) {
    case "A1": return r.vetoBoth;
    case "A2": return r.vetoPair;
    case "A3": return r.vetoS2both;
    case "A4": return r.vetoS2pair;
    case "B1": return r.veto1hBoth;
    case "B2": return r.veto1hPair;
    case "B3": return r.veto1hS2both;
    case "B4": return r.veto1hS2pair;
    case "C1": return r.vetoPair || r.veto1hBtc;
  }
}

/** Day-paired t of kept-minus-deleted mean R/trade. Exported for unit tests. */
export function pairedT(kept: { day: number; r: number }[], deleted: { day: number; r: number }[]): number {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const x of deleted) { const e = A.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; A.set(x.day, e); }
  for (const x of kept) { const e = B.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; B.set(x.day, e); }
  const diffs: number[] = [];
  for (const d of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    diffs.push(b.s / b.n - a.s / a.n);
  }
  const D = diffs.length || 1;
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / Math.max(D - 1, 1));
  return sd > 0 ? mu / (sd / Math.sqrt(D)) : 0;
}

export function maxDrawdown(rs: number[]): { net: number; maxDD: number } {
  let cum = 0, peak = 0, dd = 0;
  for (const r of rs) { cum += r; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; }
  return { net: cum, maxDD: dd };
}

const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

function advisorLookup(kl: Kline[], cfg: typeof ADV_CFG) {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const stt = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (stt) {
      m.set(stt.barTime, {
        longStatus: stt.long.status, longVotes: stt.long.votes, longReasons: stt.long.reasons,
        shortStatus: stt.short.status, shortVotes: stt.short.votes, shortReasons: stt.short.reasons,
      });
    }
  }
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number): StoredAdvisorMetrics | undefined => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid]! <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]!) : undefined;
  };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, net: 0 };
  const sum = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: sum / n, net: sum };
};

async function main() {
  const t0 = Date.now();
  console.log(`═══ ADVISOR REPRICE LAB · 6-month engine book 2026-03-20 → 2026-09-20 ═══\n`);
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const since1h = WINDOW_START - WARMUP_1H_BARS * 3_600_000;
  const rows: Row[] = [];
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1h", { startMs: since1h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h), k1h = toK(b1h);
      if (k15.length < 200 || k4h.length < 90 || k1h.length < 200) continue;
      const res = runBacktest(k15, k4h, BASE);
      const adv = advisorLookup(k4h, ADV_CFG);
      const adv1h = advisorLookup(k1h, ADV_CFG_1H);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        const side = t.entrySignal.type as "LONG" | "SHORT";
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const at = sigTime; // advisor read at the signal (closed-bar lookup inside)
        const btcAdv = advisorLookupCache.get("BTC")?.(at);
        const btcAdv1h = advisorLookupCache.get("BTC-1H")?.(at);
        const vBoth = advisorVetoForMode(adv(at), btcAdv, side, side === "LONG" ? 2 : 1, "both");
        const vPair = advisorVetoForMode(adv(at), btcAdv, side, side === "LONG" ? 2 : 1, "pair");
        const vS2both = advisorVetoForMode(adv(at), btcAdv, side, 2, "both");
        const vS2pair = advisorVetoForMode(adv(at), btcAdv, side, 2, "pair");
        const hBoth = advisorVetoForMode(adv1h(at), btcAdv1h, side, side === "LONG" ? 2 : 1, "both");
        const hPair = advisorVetoForMode(adv1h(at), btcAdv1h, side, side === "LONG" ? 2 : 1, "pair");
        const hBtc = advisorVetoForMode(adv1h(at), btcAdv1h, side, side === "LONG" ? 2 : 1, "btc");
        const hS2both = advisorVetoForMode(adv1h(at), btcAdv1h, side, 2, "both");
        const hS2pair = advisorVetoForMode(adv1h(at), btcAdv1h, side, 2, "pair");
        rows.push({
          pair, side, entryTime: t.entryTime, r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          vetoBoth: vBoth.status === "veto", vetoPair: vPair.status === "veto",
          vetoS2both: vS2both.status === "veto", vetoS2pair: vS2pair.status === "veto",
          veto1hBoth: hBoth.status === "veto", veto1hPair: hPair.status === "veto",
          veto1hBtc: hBtc.status === "veto",
          veto1hS2both: hS2both.status === "veto", veto1hS2pair: hS2pair.status === "veto",
          reasons: vBoth.status === "veto" ? vBoth.reasons : [],
          reasons1h: hBoth.status === "veto" ? hBoth.reasons : [],
        });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }

  // ── Parity anchor: the 6m lock book (3,212t / +82.89R) ─────────────────────
  const base = st(rows);
  const baseDD = maxDrawdown([...rows].sort((a, b) => a.entryTime - b.entryTime).map((r) => r.r));
  console.log(`base: n=${base.n} (expect 3212) · net=${base.net.toFixed(2)} (expect +82.89) · R/t=${base.rT.toFixed(4)} · maxDD=${baseDD.maxDD.toFixed(1)}`);
  if (base.n !== 3212 || Math.abs(base.net - 82.89) > 0.5) {
    console.log("PARITY FAILED — arms below are not the audited 6-month book");
    process.exit(1);
  }

  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const mid = Date.parse("2026-06-19T00:00:00Z");
  console.log(`\n── deletion arms (kept − deleted) · bar: full |t|≥2 AND both halves |t|≥2 ──`);
  const out: any[] = [];
  for (const a of ARMS) {
    const deleted = rows.filter((t) => vetoedByArm(t, a.id));
    const kept = rows.filter((t) => !vetoedByArm(t, a.id));
    if (!deleted.length || !kept.length) { console.log(`  ${a.name} — empty side, skipped`); continue; }
    const k = st(kept);
    const dRts: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const idx = new Set<number>();
      while (idx.size < deleted.length) idx.add(Math.floor(rng() * rows.length));
      dRts.push(st(rows.filter((_, i) => !idx.has(i))).rT - base.rT);
    }
    dRts.sort((x, y) => x - y);
    const p95 = dRts[Math.floor(0.95 * (dRts.length - 1))]!;
    const t = pairedT(kept, deleted);
    const halves = (label: string, sub: Row[]) => {
      const dl = sub.filter((x) => vetoedByArm(x, a.id));
      const kp = sub.filter((x) => !vetoedByArm(x, a.id));
      return { label, t: dl.length && kp.length ? pairedT(kp, dl) : NaN, rt: st(kp).rT };
    };
    const h1 = halves("H1", rows.filter((x) => x.entryTime < mid));
    const h2 = halves("H2", rows.filter((x) => x.entryTime >= mid));
    const keptDD = maxDrawdown([...kept].sort((x, y) => x.entryTime - y.entryTime).map((r) => r.r));
    const delR = deleted.reduce((s, x) => s + x.r, 0);
    const clears = Math.abs(t) >= 2 && Math.abs(h1.t) >= 2 && Math.abs(h2.t) >= 2 && k.rT - base.rT > p95;
    console.log(
      `  ${a.name.padEnd(30)} del ${String(deleted.length).padStart(4)} (delR ${delR.toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} (H1 ${r3(h1.t)} / H2 ${r3(h2.t)}) · rand p95 +${r3(p95)} · DD ${baseDD.maxDD.toFixed(1)}→${keptDD.maxDD.toFixed(1)}${clears && t > 0 ? "  ← PROMOTABLE" : ""}${clears && t < 0 ? "  ← REFUTED" : ""}`,
    );
    out.push({
      id: a.id, name: a.name, delN: deleted.length, delR,
      keptRPerTrade: k.rT, pairedT: t, h1T: h1.t, h2T: h2.t, randP95: p95,
      baseMaxDD: baseDD.maxDD, keptMaxDD: keptDD.maxDD, clears,
    });
  }

  // ── Reason attribution for the shipped arm ─────────────────────────────────
  const shipDel = rows.filter((t) => t.vetoBoth);
  const byReason = new Map<string, Row[]>();
  for (const r of shipDel) for (const reason of r.reasons) {
    const key = reason.replace(/^pair: |^BTC: /, (m) => m);
    if (!byReason.has(key)) byReason.set(key, []);
    byReason.get(key)!.push(r);
  }
  const ranked = [...byReason.entries()].map(([k, v]) => ({ k, n: v.length, net: v.reduce((s, x) => s + x.r, 0) }))
    .sort((x, y) => y.net - x.net);
  console.log("\n── A1 veto reasons: top winners killed / bottom losers caught ──");
  for (const e of ranked.slice(0, 8)) console.log(`  [+${e.net.toFixed(1)}R n=${e.n}] ${e.k}`);
  console.log("  ...");
  for (const e of ranked.slice(-5)) console.log(`  [${e.net.toFixed(1)}R n=${e.n}] ${e.k}`);

  // ── 1H reason attribution for the 1H shipped-convention arm (B1) ─────────
  const b1Del = rows.filter((t) => t.veto1hBoth);
  const byReason1h = new Map<string, Row[]>();
  for (const r of b1Del) for (const reason of r.reasons1h) {
    const key = reason.replace(/^pair: |^BTC: /, (m) => m);
    if (!byReason1h.has(key)) byReason1h.set(key, []);
    byReason1h.get(key)!.push(r);
  }
  const ranked1h = [...byReason1h.entries()].map(([k, v]) => ({ k, n: v.length, net: v.reduce((s, x) => s + x.r, 0) }))
    .sort((x, y) => y.net - x.net);
  console.log("\n── B1 (1H both) veto reasons: top winners killed / bottom losers caught ──");
  for (const e of ranked1h.slice(0, 8)) console.log(`  [+${e.net.toFixed(1)}R n=${e.n}] ${e.k}`);
  console.log("  ...");
  for (const e of ranked1h.slice(-5)) console.log(`  [${e.net.toFixed(1)}R n=${e.n}] ${e.k}`);

  const fs = await import("node:fs");
  fs.writeFileSync(
    "data/lab/advisor-reprice-lab.json",
    JSON.stringify({
      generatedAt: new Date().toISOString(), window: ["2026-03-20", "2026-09-20"],
      pairs: SEP11_25_SNAPSHOT.length, base: { ...base, maxDD: baseDD.maxDD }, arms: out,
      reasonTop: ranked.slice(0, 12), reasonBottom: ranked.slice(-8),
      reason1hTop: ranked1h.slice(0, 12), reason1hBottom: ranked1h.slice(-8),
    }, null, 1),
  );
  console.log(`\nwrote data/lab/advisor-reprice-lab.json · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

// BTC leg built once (shared across pairs).
const advisorLookupCache = new Map<string, ReturnType<typeof advisorLookup>>();

if (import.meta.main) {
  (async () => {
    try {
      // Build the shared BTC market legs first so per-pair rows can read them.
      const btcBars = toK(await getCachedKlines("BTC", "4h", { localOnly: true }));
      advisorLookupCache.set("BTC", advisorLookup(btcBars, ADV_CFG));
      const btcBars1h = toK(await getCachedKlines("BTC", "1h", { localOnly: true }));
      advisorLookupCache.set("BTC-1H", advisorLookup(btcBars1h, ADV_CFG_1H));
      await main();
    } catch (e) { console.error(e); process.exit(1); }
  })();
}
