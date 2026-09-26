#!/usr/bin/env bun
/**
 * THE A+ STRATEGY . A NEW ENTRY FILTER, PRICED ON THE COUNTERFACTUAL  (`bun run lab:a-plus`)
 *
 * WHAT THIS IS. Every analysis so far has been a DELETION study on the 427
 * trades the bot already took: "which of these should it have skipped". That
 * cannot produce a new strategy, only a veto. A new strategy has to be able to
 * take trades the current system REFUSED — and there are 2,306 of those sitting
 * in strategySignals with pair, side, entryPrice, timestamp, both scores, both
 * EMA levels and the veto's own words.
 *
 * THE SIMULATOR. Each rejected candidate is run through layer2's actual exit
 * bracket, derived from the real fills rather than assumed:
 *
 *     1R              = 1.5% price move   (204 of 427 real trades close at -1.02R,
 *                       i.e. the 1.5% stop less fees)
 *     hard stop       = -1R
 *     r-lock trailing = starts +1.5R, ratchets 0.25R per step, caps at +6R
 *     hard target     = +6R  (9%, the median tpPrice distance on real fills)
 *
 * The simulator is VALIDATED in section 1 against the 549 entered rows, which
 * have real realizedR. If it cannot reproduce the shape of the real book it has
 * no business labelling the rejected ones, and the rest of the file is void.
 *
 * THE STRATEGY. A+ is a composite over the fields that survived the transfer
 * test in run-a-setups-lab.ts — scoreEdge, imbalance, dEma30, atrPct, spreadPct,
 * flowBias — with signs PRE-SPECIFIED from the A+ vs rest profile before any
 * outcome is read here. It takes the top quintile of that composite. Nothing in
 * the composite is post-hoc: all six are recorded at the decision on every row.
 *
 * THE DISCIPLINE, unchanged from the rest of this project:
 *   - a tier is a trade-count reduction, so it is priced against random subsets
 *     of the SAME SIZE from the SAME population,
 *   - the multiplicity bar is sqrt(2*ln k) over the k arms tested,
 *   - walk-forward halves must BOTH hold,
 *   - section 1's validation is a gate: if the simulator is not credible the
 *     strategy numbers below it are not either.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";

const TRADES_PATH = path.join(process.cwd(), "data", "lab", "mining", "live-trades.json");
const SIGNALS_PATH = path.join(process.cwd(), "data", "lab", "mining", "signals.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "a-plus-strategy.json");

// ── the exit bracket, measured off the real fills ────────────────────────────
const R_PCT = 1.5;          // 1R in price-% : the observed slPrice distance
const STOP_R = -1;          // hard stop
const LOCK_START_R = 1.5;   // r-lock begins
const LOCK_STEP_R = 0.25;   // ratchet per step
const MAX_R = 6;            // hard target, 6R = 9%
const FEES_R = 0.02;        // the gap between -1.00R and the observed -1.02R

// ── the A+ composite. Signs fixed BEFORE reading any outcome. ───────────────
// From the A+ vs rest profile: scoreEdge +, imbalance +, spreadPct +,
// flowBias +, dEma30 -, atrPct -.
const COMPOSITE: { key: string; sign: 1 | -1; why: string }[] = [
  { key: "scoreEdge", sign: 1, why: "A+ 43.7 vs 39.2 — the winning side's margin" },
  { key: "imbalance", sign: 1, why: "A+ 0.066 vs 0.017 — book pressure at the decision" },
  { key: "spreadPct", sign: 1, why: "A+ 0.0169 vs 0.0139" },
  { key: "flowBias", sign: 1, why: "A+ 0.243 vs 0.192" },
  { key: "dEma30", sign: -1, why: "A+ 1.15 vs 1.32 mean — less extended off EMA30" },
  { key: "atrPct", sign: -1, why: "A+ 0.166 vs 0.206 — the strongest field on the book" },
];
const QUINTILE = 0.2;       // top 20% of the composite = A+
const NULL_ARMS = 400;

type Signal = {
  pair: string; side: string; entryPrice: number; timestamp: number;
  longScore: number; shortScore: number;
  emaFast: number; emaSlow: number;
  imbalance: number; flowBias: number; fundingRate: number;
  spreadPct: number; atrPct: number;
  entered: boolean; signalBarClose?: number; veto?: string;
};
type Sim = { pair: string; side: string; ts: number; r: number; bars: number; exit: string; entered: boolean; veto?: string; feats: Record<string, number> };

const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
function mulberry32(seed: number) { let a = seed; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

type Stats = { n: number; wr: number; net: number; rPerT: number; pf: number; maxDD: number };
const stats = (rs: readonly number[]): Stats => {
  const s = rs.filter(Number.isFinite);
  if (!s.length) return { n: 0, wr: NaN, net: 0, rPerT: NaN, pf: NaN, maxDD: 0 };
  let cum = 0, peak = 0, dd = 0, gp = 0, gl = 0, w = 0;
  for (const x of s) { cum += x; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; if (x > 0) { w++; gp += x; } else if (x < 0) gl -= x; }
  return { n: s.length, wr: (w / s.length) * 100, net: s.reduce((a, b) => a + b, 0), rPerT: s.reduce((a, b) => a + b, 0) / s.length, pf: gl > 0 ? gp / gl : NaN, maxDD: dd };
};

/**
 * Run one candidate through the bracket on closed 15m bars. LONG and SHORT
 * mirror exactly. Returns the realized R multiple net of the fee term, and how
 * many bars it took.
 */
function simulate(closes: readonly number[], highs: readonly number[], lows: readonly number[], startIdx: number, side: "LONG" | "SHORT", entryPrice: number) {
  const dir = side === "LONG" ? 1 : -1;
  const stopPx = entryPrice * (1 + dir * -R_PCT / 100);
  const targetPx = entryPrice * (1 + dir * (MAX_R * R_PCT) / 100);
  let lockPx = stopPx, peakR = 0;
  for (let i = startIdx + 1; i < Math.min(closes.length, startIdx + 400); i++) {
    const hi = highs[i]!, lo = lows[i]!;
    // r-lock: once the move reaches LOCK_START_R, ratchet the trail in steps.
    const hiR = ((hi - entryPrice) / entryPrice) * 100 * dir / R_PCT;
    if (hiR > peakR) {
      peakR = hiR;
      if (peakR >= LOCK_START_R) {
        const steps = Math.floor((Math.min(peakR, MAX_R) - LOCK_START_R) / LOCK_STEP_R);
        const lockR = LOCK_START_R + steps * LOCK_STEP_R;
        lockPx = entryPrice * (1 + dir * (lockR * R_PCT) / 100);
      }
    }
    if (dir * (lo - stopPx) <= 0) return { r: STOP_R - FEES_R, bars: i - startIdx, exit: "Stop Loss" };
    if (dir * (hi - targetPx) >= 0) return { r: MAX_R - FEES_R, bars: i - startIdx, exit: "Take Profit" };
    if (peakR >= LOCK_START_R && dir * (lo - lockPx) <= 0) {
      return { r: ((lockPx - entryPrice) / entryPrice) * 100 * dir / R_PCT - FEES_R, bars: i - startIdx, exit: "Trail Lock" };
    }
    if (dir * (closes[i]! - stopPx) <= 0) return { r: STOP_R - FEES_R, bars: i - startIdx, exit: "Stop Loss" };
  }
  const last = closes[Math.min(closes.length - 1, startIdx + 399)]!;
  return { r: ((last - entryPrice) / entryPrice) * 100 * dir / R_PCT - FEES_R, bars: 399, exit: "Timeout" };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const trades = (JSON.parse(readFileSync(TRADES_PATH, "utf8")) as { trades?: { coin?: string; type?: string; entryPrice?: number; entryTime?: number; signalTime?: number; status?: string; realizedR?: number; book?: string; reason?: string }[] }).trades ?? [];
  const signals = (JSON.parse(readFileSync(SIGNALS_PATH, "utf8")) as { signals?: Signal[] }).signals ?? [];
  const closed = trades.filter((t) => t.status === "closed" && Number.isFinite(t.realizedR) && t.book === "layer2");

  console.log(`=== THE A+ STRATEGY . priced on the counterfactual ===`);
  console.log(`decision rows ${signals.length}  (${signals.filter((s) => s.entered).length} entered, ${signals.filter((s) => !s.entered).length} rejected)`);
  console.log(`real layer2 closed trades ${closed.length}\n`);

  // ── klines for every pair the scan ever looked at ──────────────────────────
  const pairs = [...new Set(signals.map((s) => s.pair))];
  const K = new Map<string, CachedKline[]>();
  for (const p of pairs) {
    try { const k = await getCachedKlines(p, "15m", { localOnly: true, readOnly: true }); if (k.length > 260) K.set(p, k); } catch { /* pair not cached */ }
  }
  const closes = new Map<string, number[]>(), highs = new Map<string, number[]>(), lows = new Map<string, number[]>();
  const barAt = new Map<string, number[]>();
  for (const [p, k] of K) {
    closes.set(p, k.map((x) => x.close)); highs.set(p, k.map((x) => x.high)); lows.set(p, k.map((x) => x.low));
    barAt.set(p, k.map((x) => x.closeTime));
  }
  console.log(`15m klines for ${K.size}/${pairs.length} pairs\n`);

  const idxAt = (p: string, at: number) => {
    const b = barAt.get(p); if (!b) return -1;
    let lo = 0, hi = b.length - 1, idx = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m]! <= at) { idx = m; lo = m + 1; } else hi = m - 1; }
    return idx;
  };

  // ── simulate every decision row ───────────────────────────────────────────
  // Rejected rows carry entryPrice = 0: the schema documents that logVeto could
  // only store zeros before the 2026-09-23 DECISION RECORD fix. The emaFast /
  // emaSlow levels and signalBarClose ARE populated, so the entry price is
  // recoverable as the 15m close at the signal bar -- the price the setup would
  // have been taken at. Without this the counterfactual cannot be priced at all.
  let reconstructed = 0, droppedSynthetic = 0, droppedNoKline = 0, droppedThin = 0;
  const sims: Sim[] = [];
  for (const s of signals) {
    const p = s.pair;
    if (/^VETO/.test(p) || s.side === "VETO") { droppedSynthetic++; continue; }
    const cl = closes.get(p);
    if (!cl) { droppedNoKline++; continue; }
    const at = s.signalBarClose ?? s.timestamp;
    const i = idxAt(p, at);
    if (i < 60) { droppedThin++; continue; }
    const px = isFinite(s.entryPrice) && s.entryPrice > 0 ? s.entryPrice : cl[i]!;
    if (!(isFinite(s.entryPrice) && s.entryPrice > 0)) reconstructed++;
    if (!(px > 0)) continue;
    const out = simulate(cl, highs.get(p)!, lows.get(p)!, i, s.side === "SHORT" ? "SHORT" : "LONG", px);
    const own = s.side === "LONG" ? s.longScore : s.shortScore, opp = s.side === "LONG" ? s.shortScore : s.longScore;
    sims.push({
      pair: p, side: s.side, ts: s.timestamp, r: out.r, bars: out.bars, exit: out.exit,
      entered: s.entered, veto: s.veto,
      feats: {
        scoreEdge: Number.isFinite(own) && Number.isFinite(opp) ? Math.abs(own - opp) : NaN,
        sideScore: Number.isFinite(own) ? own : NaN,
        imbalance: s.imbalance, flowBias: s.flowBias, spreadPct: s.spreadPct, atrPct: s.atrPct,
        fundingRate: s.fundingRate,
        dEma7: s.emaFast > 0 ? ((px - s.emaFast) / s.emaFast) * 100 : NaN,
        dEma30: s.emaSlow > 0 ? ((px - s.emaSlow) / s.emaSlow) * 100 : NaN,
      },
    });
  }
  console.log(`dropped: ${droppedSynthetic} synthetic "VETO xN" rows, ${droppedNoKline} no kline cache, ${droppedThin} too little history`);
  console.log(`entry price reconstructed from the signal bar close on ${reconstructed} rows (entryPrice was 0)`);
  const entered = sims.filter((x) => x.entered), rejected = sims.filter((x) => !x.entered);
  console.log(`simulated ${sims.length} decision rows . ${entered.length} entered, ${rejected.length} rejected`);

  // ── 1. VALIDATION GATE ─────────────────────────────────────────────────────
  console.log(`\n--- 1. SIMULATOR VALIDATION . can it reproduce the real book? ---`);
  const realById = new Map<string, number>();
  for (const t of closed) realById.set(`${t.coin}|${t.type}|${t.signalTime ?? t.entryTime!}`, t.realizedR!);
  const paired = entered.map((x) => {
    const k = Object.keys(realById).find((kk) => kk.startsWith(`${x.pair}|${x.side}|`));
    void k;
    return null;
  });
  void paired;
  // Pair by nearest timestamp rather than an exact key, which the export does not guarantee.
  const real = closed.map((t) => ({ pair: t.coin!, side: t.type!, ts: t.signalTime ?? t.entryTime!, r: t.realizedR! }));
  const matched: { sim: number; real: number }[] = [];
  for (const x of entered) {
    const cand = real.filter((y) => y.pair === x.pair && y.side === x.side);
    if (!cand.length) continue;
    const y = cand.reduce((a, b) => (Math.abs(b.ts - x.ts) < Math.abs(a.ts - x.ts) ? b : a));
    if (Math.abs(y.ts - x.ts) < 3 * 900_000) matched.push({ sim: x.r, real: y.r });
  }
  const mx = matched.reduce((a, b) => a + b.sim, 0) / matched.length, my = matched.reduce((a, b) => a + b.real, 0) / matched.length;
  let sab = 0, saa = 0, sbb = 0;
  for (const m of matched) { const u = m.sim - mx, v = m.real - my; sab += u * v; saa += u * u; sbb += v * v; }
  const corr = sab / Math.sqrt(saa * sbb);
  const simS = stats(entered.map((x) => x.r)), realS = stats(real.map((x) => x.r));
  console.log(`    matched ${matched.length} entered rows to their real fill`);
  console.log(`    corr(simulated R, real R) = ${f3(corr)}`);
  console.log(`    real   : n ${realS.n}  R/t ${f3(realS.rPerT)}  WR ${f2(realS.wr)}%  PF ${f3(realS.pf)}  net ${f2(realS.net)}R`);
  console.log(`    sim    : n ${simS.n}  R/t ${f3(simS.rPerT)}  WR ${f2(simS.wr)}%  PF ${f3(simS.pf)}  net ${f2(simS.net)}R`);
  const exits = (rs: Sim[]) => rs.reduce<Record<string, number>>((m, x) => ({ ...m, [x.exit]: (m[x.exit] ?? 0) + 1 }), {});
  console.log(`    real exits   : ${JSON.stringify(closed.reduce<Record<string, number>>((m, t) => ({ ...m, [t.reason ?? "?"]: (m[t.reason ?? "?"] ?? 0) + 1 }), {}))}`);
  console.log(`    sim exits    : ${JSON.stringify(exits(entered))}`);
  const credible = Number.isFinite(corr) && corr > 0.3;
  console.log(`    -> simulator ${credible ? "CREDIBLE (corr > 0.3)" : "NOT CREDIBLE . sections 2-4 are void"}`);

  // ── 2. What did the gates refuse? ─────────────────────────────────────────
  const rejS = stats(rejected.map((x) => x.r));
  console.log(`\n--- 2. THE COUNTERFACTUAL . what the gates refused ---`);
  console.log(`    rejected candidates simulated: ${rejS.n}  R/t ${f3(rejS.rPerT)}  WR ${f2(rejS.wr)}%  PF ${f3(rejS.pf)}  net ${f2(rejS.net)}R`);
  console.log(`    entered candidates simulated : ${simS.n}  R/t ${f3(simS.rPerT)}  WR ${f2(simS.wr)}%  PF ${f3(simS.pf)}`);
  const byVeto = new Map<string, number[]>();
  for (const x of rejected) { const k = (x.veto ?? "(no veto label)").replace(/[-\d.]+/g, "#").slice(0, 56); (byVeto.get(k) ?? byVeto.set(k, []).get(k)!).push(x.r); }
  console.log(`\n    by the gate that refused it (was the veto right?):`);
  for (const [k, v] of [...byVeto.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 12)) {
    const s = stats(v);
    console.log(`      ${String(v.length).padStart(4)}  R/t ${f3(s.rPerT).padStart(7)}  WR ${f2(s.wr).padStart(5)}%  ${k}`);
  }

  // ── 3. The A+ strategy ────────────────────────────────────────────────────
  const withFeat = sims.filter((x) => COMPOSITE.every((c) => Number.isFinite(x.feats[c.key])));
  const zscore = (rows: Sim[], key: string) => {
    const v = rows.map((x) => x.feats[key]!);
    const m = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, v.length - 1));
    return { m, sd: sd || 1 };
  };
  const norm = new Map<string, { m: number; sd: number }>();
  for (const c of COMPOSITE) norm.set(c.key, zscore(withFeat, c.key));
  const composite = (x: Sim, keys: { key: string; sign: 1 | -1 }[]) =>
    keys.reduce((s, c) => s + c.sign * ((x.feats[c.key]! - norm.get(c.key)!.m) / norm.get(c.key)!.sd), 0) / keys.length;

  const allC = withFeat.map((x) => ({ ...x, c: composite(x, COMPOSITE) })).sort((a, b) => b.c - a.c);
  const k = Math.max(1, Math.floor(allC.length * QUINTILE));
  const aplus = allC.slice(0, k), notA = allC.slice(k);
  console.log(`\n--- 3. THE A+ STRATEGY . top ${f2(QUINTILE * 100)}% of a ${COMPOSITE.length}-field composite ---`);
  console.log(`    ${COMPOSITE.map((c) => `${c.sign > 0 ? "+" : "-"}${c.key}`).join("  ")}`);
  const apS = stats(aplus.map((x) => x.r)), ntS = stats(notA.map((x) => x.r));
  console.log(`\n    A+       n ${apS.n}  R/t ${f3(apS.rPerT)}  WR ${f2(apS.wr)}%  PF ${f3(apS.pf)}  net ${f2(apS.net)}R  maxDD ${f2(apS.maxDD)}R`);
  console.log(`    not A+   n ${ntS.n}  R/t ${f3(ntS.rPerT)}  WR ${f2(ntS.wr)}%  PF ${f3(ntS.pf)}  net ${f2(ntS.net)}R  maxDD ${f2(ntS.maxDD)}R`);
  const apEnter = aplus.filter((x) => x.entered).length;
  console.log(`    A+ composition: ${apEnter} taken by the current bot, ${aplus.length - apEnter} REFUSED by it`);
  console.log(`    -> the new strategy takes ${aplus.length - apEnter} setups the current system never took`);

  // nulls: same size, same population
  const nullR: number[] = [];
  for (let a = 0; a < NULL_ARMS; a++) {
    const rnd = mulberry32(0x51 + a * 4093);
    nullR.push(stats(Array.from({ length: k }, () => allC[Math.floor(rnd() * allC.length)]!.r)).rPerT);
  }
  nullR.sort((a, b) => a - b);
  const q = (p: number) => nullR[Math.min(nullR.length - 1, Math.floor(p * nullR.length))]!;
  const pctile = Number(((nullR.filter((x) => x <= apS.rPerT).length / nullR.length) * 100).toFixed(1));
  console.log(`\n    size-matched null (${NULL_ARMS} arms of ${k}): p50 ${f3(q(0.5))}  p95 ${f3(q(0.95))}  max ${f3(nullR[nullR.length - 1]!)}`);
  console.log(`    A+ at ${f2(pctile)}th pctile . ${apS.rPerT > q(0.95) ? "CLEARS p95" : "does NOT clear p95"}`);

  // ── 4. Walk-forward, composite re-fit per fold ────────────────────────────
  const byT = [...withFeat].sort((a, b) => a.ts - b.ts);
  const mid = Math.floor(byT.length / 2);
  console.log(`\n--- 4. WALK-FORWARD . composite re-normalised on each fold's own train half ---`);
  console.log(`    ${"fold".padEnd(5)} ${"train".padStart(6)} ${"test".padStart(5)} ${"A+ n".padStart(5)} ${"A+ R/t".padStart(8)} ${"all R/t".padStart(8)} ${"nullP95".padStart(9)} ${"pctile".padStart(7)}`);
  const wf: Record<string, unknown>[] = [];
  let beats = 0, ran = 0;
  for (let f = 0; f < 5; f++) {
    const lo = Math.floor((byT.length * f) / 5), hi = Math.floor((byT.length * (f + 1)) / 5);
    const testFold = byT.slice(lo, hi);
    const trainFold = byT.slice(0, lo);
    if (testFold.length < 30 || trainFold.length < 60) { console.log(`    ${f + 1}     -- skipped (${trainFold.length}/${testFold.length})`); continue; }
    const nm = new Map<string, { m: number; sd: number }>();
    for (const c of COMPOSITE) nm.set(c.key, zscore(trainFold, c.key));
    const comp2 = (x: Sim) => COMPOSITE.reduce((s, c) => s + c.sign * ((x.feats[c.key]! - nm.get(c.key)!.m) / nm.get(c.key)!.sd), 0) / COMPOSITE.length;
    const scored = testFold.map((x) => ({ ...x, c: comp2(x) })).sort((a, b) => b.c - a.c);
    const kk = Math.max(1, Math.floor(scored.length * QUINTILE));
    const a = stats(scored.slice(0, kk).map((x) => x.r)), all = stats(scored.map((x) => x.r));
    const nb: number[] = [];
    for (let z = 0; z < NULL_ARMS; z++) {
      const rnd = mulberry32(0x77 + f * 977 + z * 4093);
      nb.push(stats(Array.from({ length: kk }, () => scored[Math.floor(rnd() * scored.length)]!.r)).rPerT);
    }
    nb.sort((x, y) => x - y);
    const p95 = nb[Math.floor(0.95 * nb.length)]!;
    const pc = Number(((nb.filter((x) => x <= a.rPerT).length / nb.length) * 100).toFixed(1));
    ran++; if (a.rPerT > p95) beats++;
    wf.push({ fold: f + 1, trainN: trainFold.length, testN: testFold.length, aPlusN: a.n, aPlus: a, testAll: all, nullP95: p95, percentile: pc, beats: a.rPerT > p95 });
    console.log(`    ${String(f + 1).padEnd(5)} ${String(trainFold.length).padStart(6)} ${String(testFold.length).padStart(5)} ${String(a.n).padStart(5)} ${f3(a.rPerT).padStart(8)} ${f3(all.rPerT).padStart(8)} ${f3(p95).padStart(9)} ${(f2(pc) + "th").padStart(7)}`);
  }
  console.log(`\n    A+ beat its own size-matched null p95 in ${beats}/${ran} folds`);
  console.log(`    mid-point of the decision window: ${new Date(byT[mid]!.ts).toISOString().slice(0, 10)}`);
  const h1 = stats(byT.slice(0, mid).filter((x) => composite(x, COMPOSITE) >= allC[k - 1]!.c).map((x) => x.r));
  const h2 = stats(byT.slice(mid).filter((x) => composite(x, COMPOSITE) >= allC[k - 1]!.c).map((x) => x.r));
  console.log(`    A+ at the full-book threshold, by chronological half: H1 n ${h1.n} R/t ${f3(h1.rPerT)}  |  H2 n ${h2.n} R/t ${f3(h2.rPerT)}`);

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    bracket: { rPct: R_PCT, stopR: STOP_R, lockStartR: LOCK_START_R, lockStepR: LOCK_STEP_R, maxR: MAX_R, feesR: FEES_R, source: "measured off 427 real layer2 fills: slPrice 1.5% at median, tpPrice 9.0% = 6R, 204 of 427 close at -1.02R" },
    composite: COMPOSITE, quintile: QUINTILE, nullArms: NULL_ARMS,
    validation: { matched: matched.length, corr: Number(corr.toFixed(3)), real: realS, sim: simS, credible },
    counterfactual: { rejectedN: rejS.n, rejected: rejS, enteredSim: simS, byVeto: [...byVeto.entries()].map(([k, v]) => ({ veto: k, ...stats(v) })) },
    aPlus: { n: apS.n, stats: apS, notAPlus: ntS, takenNow: apEnter, newTrades: aplus.length - apEnter, nullP50: q(0.5), nullP95: q(0.95), percentile: pctile, clears: apS.rPerT > q(0.95) },
    walkForward: { folds: wf, beats, ran },
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
