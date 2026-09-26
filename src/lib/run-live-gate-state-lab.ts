#!/usr/bin/env bun
/**
 * LAYER2 GATE STATE . WHAT THE ADVISORS SAW AT THE MOMENT THEY SAID YES  (`bun run lab:gatestate`)
 *
 * WHY. The ledger does not carry the gate state for this book. ubiAtDecision,
 * lockstepAtDecision, lockstep3hAtDecision, shadowH4VolLog2, shadowH4RangePct
 * and shadowRsi7 are on 56 of 426 layer2 trades -- 13% -- and on 11 of the top
 * 160. Those fields were added later than the book's start and the UBI gate
 * itself was only wired on 2026-09-25, the last day of the window. So "what did
 * the advisors read" cannot be answered from the export. It can be REBUILT from
 * the klines, because every gate is a pure function of closed bars, and that is
 * what this file does: for all 426 layer2 trades it recomputes the exact gate
 * inputs at the decision bar and then asks, of the top 160, what those inputs
 * looked like.
 *
 * THE GATE VOCABULARY, read out of the source rather than assumed:
 *   layer2 hard EMA trend gate   EMA5 > EMA20 for LONG, EMA5 < EMA20 for SHORT,
 *                                strict, ties block, no score compensation
 *                                (layer2-signal.ts DEFAULT emaFast 5 / emaSlow 20).
 *                                NOT 7/30 -- that is the PROXY book's pair.
 *   layer2 stretch guard         maxEmaStretchPct off the fast EMA
 *   4H HTF gate                  EMA75, and htfGateShort true / htfGateLong FALSE
 *                                -- so for a LONG the 4H EMA75 gate never fired.
 *   4H quality gates             vol climax volLog2 >= 2; pullback-big >= 4%;
 *                                pullback-dead < 1%; RSI heat side-aligned >= 80
 *   UBI gate                     LONG veto when universe 15m EMA50 breadth < -0.2
 *   lockstep / lockstep3h        mean pairwise 15m correlation, 0.65 threshold
 *
 * EVERY GATE INPUT HERE IS DECISION-TIME KNOWABLE. The reconstruction reads the
 * last bar that had CLOSED at signalTime, never a later one. If a gate here
 * would have blocked a trade that fired anyway, that is a real finding, because
 * it means the shipped config and the recorded decision disagree.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { h4GateBlocks, h4ShadowFromKlines, rsi7FromCloses, extAtrApprox, computeUbi, UBI_GATE_LONG_MAX } from "./h4-shadow";
import { computeLockstep, LSI_LOCKSTEP_MIN, LSI_3H_LOCKSTEP_MIN } from "./lockstep";
import { atrPctSeries } from "./backtest";
import type { Kline } from "./types";
import type { LiveTrade } from "./live-setup-features";

const IN_PATH = path.join(process.cwd(), "data", "lab", "mining", "live-trades.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "live-gate-state.json");
const TOP_N = 160;

// Read straight out of layer2-signal.ts DEFAULT_CONFIG / the h4 gate constants.
const EMA_FAST = 5, EMA_SLOW = 20, HTF_EMA = 75;
const H4_CFG = { h4VolClimaxBlock: true, h4PullbackBigBlock: true, h4PullbackDeadBlock: true, rsiHeatMax: 80 };
const RSI_HEAT = 80;

const toK = (b: CachedKline): Kline => ({ ...b, quoteVolume: 0, trades: 0, isClosed: true });
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
const ema = (v: number[], p: number) => { const k = 2 / (p + 1); const o = new Array<number>(v.length).fill(NaN); let x = v[0] ?? NaN; o[0] = x; for (let i = 1; i < v.length; i++) { x = v[i]! * k + x * (1 - k); o[i] = x; } return o; };
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };
const lastAt = (b: readonly Kline[], at: number) => { let j = b.length - 1; while (j >= 0 && b[j]!.closeTime > at) j--; return j; };

type G = Record<string, number | string | null>;
type Rec = { r: number; t: number; side: "LONG" | "SHORT"; g: G };

function prof(recs: { top: Rec[]; rest: Rec[] }, key: string) {
  const num = (rs: Rec[]) => rs.map((x) => x.g[key]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const a = num(recs.top), b = num(recs.rest);
  const m = (x: number[]) => (x.length ? x.reduce((s, v) => s + v, 0) / x.length : NaN);
  const d = (x: number[]) => { const s = [...x].sort((p, q) => p - q); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };
  const sd = (x: number[]) => { if (x.length < 2) return NaN; const mu = m(x); return Math.sqrt(x.reduce((s, v) => s + (v - mu) ** 2, 0) / (x.length - 1)); };
  const pool = Math.sqrt(((a.length - 1) * (sd(a) ?? 0) ** 2 + (b.length - 1) * (sd(b) ?? 0) ** 2) / Math.max(1, a.length + b.length - 2));
  return { aMed: d(a), bMed: d(b), aMean: m(a), bMean: m(b), effect: pool > 0 ? (m(a) - m(b)) / pool : NaN, nA: a.length, nB: b.length };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const payload = JSON.parse(readFileSync(IN_PATH, "utf8")) as { trades?: LiveTrade[] };
  const layer2 = (payload.trades ?? [])
    .filter((t) => t.status === "closed" && Number.isFinite(t.realizedR) && t.book === "layer2")
    .sort((a, b) => a.entryTime! - b.entryTime!);
  const coins = [...new Set(layer2.map((t) => t.coin!))];

  const K15 = new Map<string, Kline[]>(), K1H = new Map<string, Kline[]>(), K4H = new Map<string, Kline[]>();
  for (const c of coins) {
    const [a, b, d] = await Promise.all([
      getCachedKlines(c, "15m", { localOnly: true, readOnly: true }),
      getCachedKlines(c, "1h", { localOnly: true, readOnly: true }),
      getCachedKlines(c, "4h", { localOnly: true, readOnly: true }),
    ]);
    K15.set(c, a.map(toK)); K1H.set(c, b.map(toK)); K4H.set(c, d.map(toK));
  }
  // Cross-sectional series the universe gates read, built once.
  const ubiSeries = coins.map((c) => { const b = K15.get(c)!; return { closeTimes: b.map((x) => x.closeTime), ema50: ema(b.map((x) => x.close), 50) }; });
  const lsiSeries = coins.map((c) => { const b = K15.get(c)!; return { closeTimes: b.map((x) => x.closeTime), closes: b.map((x) => x.close) }; });

  const recs: Rec[] = [];
  const gateHits = new Map<string, number>();
  for (const t of layer2) {
    const c = t.coin!;
    const b15 = K15.get(c), b4 = K4H.get(c);
    if (!b15 || !b4) continue;
    const at = t.signalTime ?? t.entryTime!;
    const i = lastAt(b15, at), j4 = lastAt(b4, at);
    if (i < 210 || j4 < 80) continue;
    const side = t.type === "SHORT" ? "SHORT" : "LONG";
    const cl = b15.map((x) => x.close);
    const e5 = ema(cl, EMA_FAST)[i]!, e20 = ema(cl, EMA_SLOW)[i]!, e7 = ema(cl, 7)[i]!, e30 = ema(cl, 30)[i]!;
    const c4 = b4.map((x) => x.close);
    const e75 = ema(c4, HTF_EMA);
    const px = b15[i]!.close;
    const dpct = (e: number) => (Number.isFinite(e) && e > 0 ? ((px - e) / e) * 100 : NaN);

    const h4 = h4ShadowFromKlines(b4, at);
    const atrPct = atrPctSeries(b15 as Kline[])[i]!;
    const rsi7 = rsi7FromCloses(cl.slice(0, i + 1));
    const extAtr = extAtrApprox(side, px, e20, atrPct);
    const h4Reason = h4GateBlocks({ h4, extAtr, rsi7, side, cfg: H4_CFG });
    const ubi = computeUbi(ubiSeries, at, 16);
    const lsi = computeLockstep(lsiSeries, at, 16);
    const lsi3h = computeLockstep(lsiSeries, at, 24);

    // The 4H EMA75 gate is SHORT-ONLY (htfGateLong: false). Saying so with a
    // number is better than saying so in prose: for a LONG it is structurally
    // incapable of firing, and the distance is still recorded for the profile.
    const slope75 = Number.isFinite(e75[j4 - 6]!) && e75[j4 - 6]! !== 0 ? ((e75[j4]! - e75[j4 - 6]!) / e75[j4 - 6]!) * 100 : NaN;

    const g: G = {
      // ── the 15m entry gate the book actually runs ──
      d15Ema5: dpct(e5), d15Ema20: dpct(e20),
      ema5Less20: Number.isFinite(e5) && Number.isFinite(e20) ? (e5 <= e20 ? 1 : 0) : null,   // ties BLOCK a long
      emaSpreadPct: Number.isFinite(e5) && e20 > 0 ? ((e5 - e20) / e20) * 100 : NaN,
      stretchPct: side === "LONG" ? dpct(e5) : -dpct(e5),
      // ── the 7/30 pair the question asked about (proxy book's gate) ──
      d15Ema7: dpct(e7), d15Ema30: dpct(e30),
      ema7Less30: Number.isFinite(e7) && Number.isFinite(e30) ? (e7 <= e30 ? 1 : 0) : null,
      ema730SpreadPct: Number.isFinite(e7) && e30 > 0 ? ((e7 - e30) / e30) * 100 : NaN,
      // ── 4H EMA75, the HTF gate. SHORT-ONLY. ──
      d4hEma75: dpct(e75[j4]!), s4hEma75: slope75,
      d4hEma20: dpct(ema(c4, 20)[j4]!), d4hEma50: dpct(ema(c4, 50)[j4]!),
      // ── 4H quality gates ──
      h4VolLog2: h4 ? h4.volLog2 : NaN, h4RangePct: h4 ? h4.rangePct : NaN,
      rsi7, rsi7Aligned: Number.isFinite(rsi7 as number) ? (side === "LONG" ? rsi7! : 100 - rsi7!) : NaN,
      extAtr, h4Block: h4Reason ?? null,
      // ── universe breadth / correlation gates ──
      ubi: ubi ? ubi.value : NaN,
      ubiBlocksLong: side === "LONG" && ubi ? (ubi.value < UBI_GATE_LONG_MAX ? 1 : 0) : null,
      lsi: lsi ? lsi.value : NaN, lsi3h: lsi3h ? lsi3h.value : NaN,
      lsiLockstep: lsi ? (lsi.value >= LSI_LOCKSTEP_MIN ? 1 : 0) : null,
      // ── the score ──
      sideScore: side === "LONG" ? t.longScore ?? NaN : t.shortScore ?? NaN,
      scoreEdge: Number.isFinite(t.longScore) && Number.isFinite(t.shortScore) ? Math.abs(t.longScore! - t.shortScore!) : NaN,
      regime: t.regime ?? null, session: t.session ?? null,
    };
    for (const k of ["h4Block", "ema5Less20", "ema7Less30", "ubiBlocksLong", "lsiLockstep"]) if (g[k]) gateHits.set(k, (gateHits.get(k) ?? 0) + 1);
    recs.push({ r: t.realizedR!, t: t.entryTime!, side, g });
  }

  const byR = [...recs].sort((a, b) => b.r - a.r);
  const top = byR.slice(0, TOP_N), rest = byR.slice(TOP_N);
  console.log(`=== LAYER2 GATE STATE . ${recs.length} trades reconstructed, top ${TOP_N} vs rest ${rest.length} ===`);
  console.log(`top ${TOP_N} R/t ${f3(top.reduce((s, x) => s + x.r, 0) / top.length)}   rest R/t ${f3(rest.reduce((s, x) => s + x.r, 0) / rest.length)}`);
  console.log(`sides: top ${top.filter((x) => x.side === "LONG").length}L/${top.filter((x) => x.side === "SHORT").length}S   rest ${rest.filter((x) => x.side === "LONG").length}L/${rest.filter((x) => x.side === "SHORT").length}S\n`);

  const show = (keys: string[], title: string) => {
    console.log(`--- ${title} ---`);
    console.log(`    ${"gate input".padEnd(20)} ${"A+ med".padStart(9)} ${"rest med".padStart(10)} ${"A+ mean".padStart(9)} ${"rest mean".padStart(10)} ${"effect".padStart(8)}  reading`);
    for (const k of keys) {
      const p = prof({ top, rest }, k);
      if (!Number.isFinite(p.effect)) { console.log(`    ${k.padEnd(20)} (n=${p.nA}/${p.nB})`); continue; }
      const dir = p.effect > 0 ? "A+ HIGHER" : "A+ LOWER";
      console.log(`    ${k.padEnd(20)} ${f3(p.aMed).padStart(9)} ${f3(p.bMed).padStart(10)} ${f3(p.aMean).padStart(9)} ${f3(p.bMean).padStart(10)} ${f3(p.effect).padStart(8)}  ${dir} by ${f2(Math.abs(p.effect))} pooled SD`);
    }
    console.log("");
  };

  show(["d15Ema5", "d15Ema20", "emaSpreadPct", "stretchPct", "d15Ema7", "d15Ema30", "ema730SpreadPct", "sideScore", "scoreEdge"], "1. THE 15m ENTRY GATE (layer2 runs EMA5/20; 7/30 is the proxy pair)");

  show(["d4hEma75", "s4hEma75", "d4hEma20", "d4hEma50", "rsi7Aligned", "extAtr", "h4VolLog2", "h4RangePct"], "2. THE 4H ADVISOR (EMA75 gate is SHORT-ONLY, so the longs below it were never filtered by it)");
  console.log(`    4H EMA75 gate activity: LONG ${top.filter((x) => x.side === "LONG").length} trades, 0 gated (htfGateLong=false).`);
  console.log(`    SHORT trades in top ${TOP_N}: ${top.filter((x) => x.side === "SHORT").length} . ${top.filter((x) => x.side === "SHORT" && (x.g.d4hEma75 as number) < 0).length} of them were below their 4H EMA75, which is what let them through.\n`);

  show(["ubi", "lsi", "lsi3h"], "3. THE UNIVERSE GATES (UBI blocks LONG below -0.2; lockstep 0.65)");

  console.log(`--- 4. GATE FIRE RATES (how often each gate would have blocked a trade that fired) ---`);
  const nL = recs.filter((x) => x.side === "LONG").length;
  console.log(`    15m trend gate would block a LONG (EMA5 <= EMA20): ${recs.filter((x) => x.side === "LONG" && x.g.ema5Less20 === 1).length}/${nL} longs`);
  console.log(`    7/30 would block a LONG (EMA7 <= EMA30):           ${recs.filter((x) => x.side === "LONG" && x.g.ema7Less30 === 1).length}/${nL} longs`);
  console.log(`    UBI would block a LONG (breadth < -0.2):           ${recs.filter((x) => x.side === "LONG" && x.g.ubiBlocksLong === 1).length}/${nL} longs`);
  console.log(`    lockstep >= 0.65 at decision:                      ${recs.filter((x) => x.g.lsiLockstep === 1).length}/${recs.length}`);
  const h4Reasons = recs.reduce<Record<string, number>>((m, x) => { const k = (x.g.h4Block as string) ?? "(passed)"; m[k] = (m[k] ?? 0) + 1; return m; }, {});
  console.log(`    4H quality gate verdict:`);
  for (const [k, v] of Object.entries(h4Reasons).sort((a, b) => b[1] - a[1])) console.log(`      ${String(v).padStart(4)}  ${k}`);
  const blockTop = top.filter((x) => x.g.h4Block !== null).length, blockRest = rest.filter((x) => x.g.h4Block !== null).length;
  console.log(`\n    A+ trades a 4H gate would have blocked: ${blockTop}/${top.length} (${((blockTop / top.length) * 100).toFixed(1)}%)`);
  console.log(`    rest a 4H gate would have blocked:      ${blockRest}/${rest.length} (${((blockRest / rest.length) * 100).toFixed(1)}%)`);

  // Keep a LONG and see whether it is structurally different. This is the cut
  // the question actually implies, and the 4H EMA75 gate is irrelevant to it.
  const longTop = top.filter((x) => x.side === "LONG"), longRest = rest.filter((x) => x.side === "LONG");
  console.log(`\n--- 5. LONGS ONLY (${longTop.length} vs ${longRest.length}), since the book is ${((top.filter((x) => x.side === "LONG").length / top.length) * 100).toFixed(0)}% long ---`);
  for (const k of ["d15Ema5", "d15Ema20", "emaSpreadPct", "d15Ema7", "d15Ema30", "d4hEma75", "s4hEma75", "sideScore", "scoreEdge", "rsi7Aligned", "extAtr", "ubi", "lsi"]) {
    const p = prof({ top: longTop, rest: longRest }, k);
    if (!Number.isFinite(p.effect)) continue;
    console.log(`    ${k.padEnd(20)} A+ ${f3(p.aMed).padStart(8)}   rest ${f3(p.bMed).padStart(8)}   effect ${f3(p.effect).padStart(7)}  A+ ${p.effect > 0 ? "HIGHER" : "LOWER"}`);
  }

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    book: "layer2", n: recs.length, topN: TOP_N,
    gates: {
      "15m trend": `EMA${EMA_FAST} > EMA${EMA_SLOW} LONG / < SHORT, strict, ties block (layer2-signal.ts DEFAULT emaFast/emaSlow). NOT 7/30 -- that is the proxy book.`,
      "4H HTF": `EMA${HTF_EMA} on 4h, htfGateShort true, htfGateLong FALSE. Structurally incapable of firing on a LONG.`,
      "4H quality": "volLog2 >= 2 climax; pullback extAtr < 0.55 with rangePct >= 4 (big) or < 1 (dead); side-aligned RSI(7) >= 80 heat.",
      "UBI": `LONG veto when universe 15m EMA50 breadth < ${UBI_GATE_LONG_MAX}. Wired into live 2026-09-25, the last day of this window.`,
      lockstep: `mean pairwise 15m correlation, ${LSI_LOCKSTEP_MIN} threshold; 3h at ${LSI_3H_LOCKSTEP_MIN}.`,
    },
    coverage: {
      ledgerHad: "ubiAtDecision / lockstep* / shadowH4* on 56 of 426 layer2 trades, 11 of the top 160. Rebuilt here from closed bars for all of them.",
    },
    profiles: { all: { top: top.map((x) => x.g), rest: rest.map((x) => x.g) }, longs: { top: longTop.map((x) => x.g), rest: longRest.map((x) => x.g) } },
    gateFire: {
      trendWouldBlockLong: recs.filter((x) => x.side === "LONG" && x.g.ema5Less20 === 1).length, nLong: nL,
      ema730WouldBlockLong: recs.filter((x) => x.side === "LONG" && x.g.ema7Less30 === 1).length,
      ubiWouldBlockLong: recs.filter((x) => x.side === "LONG" && x.g.ubiBlocksLong === 1).length,
      lockstepHit: recs.filter((x) => x.g.lsiLockstep === 1).length,
      h4Reasons,
      h4WouldBlockTop: blockTop, h4WouldBlockRest: blockRest,
    },
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
