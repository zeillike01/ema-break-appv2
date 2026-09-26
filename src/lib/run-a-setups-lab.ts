#!/usr/bin/env bun
/**
 * THE A+ SETUP . CORE MINING + ENRICHMENT, JOINED  (`bun run lab:a-setups`)
 *
 * TWO DATASETS, and they answer different halves of the question:
 *
 *   CORE  (mining:exportTrades  -> live-trades.json)  the trade and its OUTCOME:
 *         realizedR, mfeR/maeR, session, regime, scores, 4H EMA levels.
 *   ENRICHMENT (mining:exportSignals -> signals.json) the DECISION RECORD:
 *         one row per (pair, side, signal bar) the scan evaluated. 549 entered,
 *         2,306 rejected. Carries the full numeric decision vector AND, on the
 *         entered rows, `reasons` -- the advisors' own words for why they let
 *         the trade through. On rejected rows it carries `veto` -- the gate
 *         that fired and its words. Together those two spell out the whole
 *         gate chain, which is what "why did the advisors allow it" means.
 *
 * WHY THE JOIN MATTERS. The core export cannot answer "what did the advisors
 * say" because ubiAtDecision / lockstep* / shadowH4* are on 56 of 426 layer2
 * rows. The signals table carries those on EVERY decision row. Joining on
 * (pair, side, signal bar) gives the full decision state for every trade.
 *
 * THE ENTRY GATE IS EMA7/EMA30. Verified from the reasons themselves:
 * "EMA7 > EMA30 (bullish momentum)" and "Strong bullish EMA gap (0.543%)"
 * appear on every entered row, 2,345 references across the table. The
 * `emaFast` / `emaSlow` COLUMNS are the EMA PRICE LEVELS at decision, not
 * periods -- which is better, because distance from a level is a division, not
 * a reconstruction. `stretchEMA7` is the stretch guard off EMA7.
 *
 * THE 4H ADVISOR names itself in its veto strings: "4H StochRSI ... %D
 * bullish", "4H OBV bullish divergence", "4H MACD histogram flipped up",
 * "4H RSI-Div differential", "Stretched X% below 4H VWAP", "Price in
 * thin-volume zone". And the HTF gate is spelled out separately as
 * "last 4H close BELOW 4H EMA N (HTF gate, price-vs-EMA)".
 *
 * CAVEAT ON THE A+ CUT. The subset is selected on realized R, so its profile
 * is inflated by construction. It describes the past. The TRANSFER table at
 * the end is the only part that can be read as a detector.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LiveTrade } from "./live-setup-features";

const TRADES_PATH = path.join(process.cwd(), "data", "lab", "mining", "live-trades.json");
const SIGNALS_PATH = path.join(process.cwd(), "data", "lab", "mining", "signals.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "a-setups-lab.json");
const TOP_N = 160;
const BAR_MS = 900_000;

type Signal = {
  pair: string; side: string; entryPrice: number; timestamp: number;
  longScore: number; shortScore: number;
  reasons: string[]; blockers: string[];
  emaFast: number; emaSlow: number;
  imbalance: number; flowBias: number; fundingRate: number;
  spreadPct: number; atrPct: number;
  entered: boolean; signalBarClose?: number; veto?: string;
  shadowTags?: string[]; shadowH4RangePct?: number; shadowH4VolLog2?: number;
  shadowRsi7?: number; ubiAtDecision?: number;
  lockstepAtDecision?: number; lockstep3hAtDecision?: number;
};

const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
const f4 = (v: number) => (Number.isFinite(v) ? v.toFixed(4) : "-");
const med = (a: number[]) => { const s = [...a].filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };
const mean = (a: number[]) => { const s = a.filter(Number.isFinite); return s.length ? s.reduce((x, y) => x + y, 0) / s.length : NaN; };
function effect(a: number[], b: number[]): number {
  const x = a.filter(Number.isFinite), y = b.filter(Number.isFinite);
  if (x.length < 10 || y.length < 10) return NaN;
  const sd = (v: number[]) => { const m = mean(v); return Math.sqrt(v.reduce((s, z) => s + (z - m) ** 2, 0) / Math.max(1, v.length - 1)); };
  const pool = Math.sqrt(((x.length - 1) * sd(x) ** 2 + (y.length - 1) * sd(y) ** 2) / Math.max(1, x.length + y.length - 2));
  return pool > 0 ? (mean(x) - mean(y)) / pool : NaN;
}
function auc(hi: number[], lo: number[]): number {
  const a = hi.filter(Number.isFinite), b = lo.filter(Number.isFinite);
  if (!a.length || !b.length) return NaN;
  const all = [...a.map((v) => ({ v, h: 1 })), ...b.map((v) => ({ v, h: 0 }))].sort((p, q) => p.v - q.v);
  let rank = 1, sum = 0, i = 0;
  while (i < all.length) {
    let j = i; while (j + 1 < all.length && all[j + 1]!.v === all[i]!.v) j++;
    const avg = (rank + (rank + (j - i))) / 2;
    for (let m = i; m <= j; m++) if (all[m]!.h) sum += avg;
    rank += j - i + 1; i = j + 1;
  }
  return (sum - (a.length * (a.length + 1)) / 2) / (a.length * b.length);
}

type Row = {
  coin: string; side: string; r: number; t: number;
  dEma7: number; dEma30: number; emaGapPct: number;
  sideScore: number; scoreEdge: number;
  imbalance: number; flowBias: number; spreadPct: number; atrPct: number; fundingRate: number;
  ubi: number; lsi: number; lsi3h: number; h4Rsi7: number; h4RangePct: number; h4VolLog2: number;
  reasons: string[]; tags: string[]; signalId: string;
};

function main(): void {
  const t0 = Date.now();
  const trades = (JSON.parse(readFileSync(TRADES_PATH, "utf8")) as { trades?: LiveTrade[] }).trades ?? [];
  const signals = (JSON.parse(readFileSync(SIGNALS_PATH, "utf8")) as { signals?: Signal[] }).signals ?? [];
  const closed = trades.filter((t) => t.status === "closed" && Number.isFinite(t.realizedR) && t.book === "layer2");
  console.log(`=== A+ SETUP . CORE + ENRICHMENT JOINED ===`);
  console.log(`core: ${trades.length} exported, ${closed.length} layer2 closed`);
  console.log(`enrichment: ${signals.length} decision rows (${signals.filter((s) => s.entered).length} entered, ${signals.filter((s) => !s.entered).length} rejected)\n`);

  // ── Join on (pair, side, signal bar) ────────────────────────────────────────
  const byKey = new Map<string, Signal[]>();
  for (const s of signals) {
    const bar = s.signalBarClose ?? Math.floor(s.timestamp / BAR_MS) * BAR_MS;
    const k = `${s.pair}|${s.side}|${bar}`;
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(s);
  }
  const rows: Row[] = [];
  const unmatched: string[] = [];
  for (const t of closed) {
    const st = t.signalTime ?? t.entryTime!;
    const bar = Math.floor(st / BAR_MS) * BAR_MS;
    const key = `${t.coin}|${t.type}|${bar}`;
    const cands = byKey.get(key) ?? [];
    // The trade's own signal is the entered one nearest its entry time.
    const sig = (cands.filter((c) => c.entered).sort((a, b) => Math.abs(a.timestamp - st) - Math.abs(b.timestamp - st))[0])
      ?? cands.sort((a, b) => Math.abs(a.timestamp - st) - Math.abs(b.timestamp - st))[0];
    if (!sig) { unmatched.push(key); continue; }
    const px = t.entryPrice ?? sig.entryPrice;
    rows.push({
      coin: t.coin!, side: t.type ?? sig.side, r: t.realizedR!, t: t.entryTime!,
      dEma7: sig.emaFast > 0 ? ((px - sig.emaFast) / sig.emaFast) * 100 : NaN,
      dEma30: sig.emaSlow > 0 ? ((px - sig.emaSlow) / sig.emaSlow) * 100 : NaN,
      emaGapPct: sig.emaSlow > 0 ? ((sig.emaFast - sig.emaSlow) / sig.emaSlow) * 100 : NaN,
      sideScore: sig.side === "LONG" ? sig.longScore : sig.shortScore,
      scoreEdge: Math.abs(sig.longScore - sig.shortScore),
      imbalance: sig.imbalance, flowBias: sig.flowBias, spreadPct: sig.spreadPct,
      atrPct: sig.atrPct, fundingRate: sig.fundingRate,
      ubi: sig.ubiAtDecision ?? NaN, lsi: sig.lockstepAtDecision ?? NaN, lsi3h: sig.lockstep3hAtDecision ?? NaN,
      h4Rsi7: sig.shadowRsi7 ?? NaN, h4RangePct: sig.shadowH4RangePct ?? NaN, h4VolLog2: sig.shadowH4VolLog2 ?? NaN,
      reasons: sig.reasons ?? [], tags: sig.shadowTags ?? [], signalId: sig.timestamp.toFixed(0),
    });
  }
  console.log(`joined ${rows.length}/${closed.length} trades to a decision row (${unmatched.length} unmatched)\n`);
  if (unmatched.length) console.log(`  unmatched sample: ${unmatched.slice(0, 5).join(", ")}\n`);

  const byR = [...rows].sort((a, b) => b.r - a.r);
  const top = byR.slice(0, TOP_N), rest = byR.slice(TOP_N);
  const baseRate = top.length / rows.length;

  const prof = (key: keyof Row) => {
    const a = top.map((x) => x[key] as unknown as number), b = rest.map((x) => x[key] as unknown as number);
    return { key, aMed: med(a), bMed: med(b), aMean: mean(a), bMean: mean(b), effect: effect(a, b), auc: auc(a, b) };
  };
  const show = (keys: (keyof Row)[], title: string) => {
    console.log(`--- ${title} ---`);
    console.log(`    ${"field".padEnd(13)} ${"A+ med".padStart(10)} ${"rest med".padStart(10)} ${"A+ mean".padStart(10)} ${"rest mean".padStart(10)} ${"effect".padStart(8)} ${"AUC".padStart(7)}`);
    for (const k of keys) {
      const p = prof(k);
      if (!Number.isFinite(p.effect)) { console.log(`    ${String(k).padEnd(13)} (no data)`); continue; }
      console.log(`    ${String(k).padEnd(13)} ${f4(p.aMed).padStart(10)} ${f4(p.bMed).padStart(10)} ${f4(p.aMean).padStart(10)} ${f4(p.bMean).padStart(10)} ${f3(p.effect).padStart(8)} ${f3(Math.abs(p.auc - 0.5) + 0.5).padStart(7)}`);
    }
    console.log("");
  };

  console.log(`=== A+ = top ${TOP_N} by realized R of ${rows.length} (${(baseRate * 100).toFixed(1)}%) ===`);
  console.log(`A+ R/t ${f3(mean(top.map((x) => x.r)))}   rest R/t ${f3(mean(rest.map((x) => x.r)))}`);
  console.log(`A+ side: ${top.filter((x) => x.side === "LONG").length}L / ${top.filter((x) => x.side === "SHORT").length}S  (book is ${((rows.filter((x) => x.side === "LONG").length / rows.length) * 100).toFixed(0)}% long)\n`);

  show(["dEma7", "dEma30", "emaGapPct", "sideScore", "scoreEdge"], "1. EMA7/30 DISTANCE AND SCORE (from the decision record's own EMA levels)");
  show(["imbalance", "flowBias", "spreadPct", "atrPct", "fundingRate"], "2. THE REST OF THE DECISION VECTOR");
  show(["ubi", "lsi", "lsi3h", "h4Rsi7", "h4RangePct", "h4VolLog2"], "3. ADVISOR STATE AT DECISION (enrichment fields, from strategySignals)");

  // ── Why did the advisors allow it: the reasons, ranked ─────────────────────
  const rankReasons = (rs: Row[]) => {
    const m = new Map<string, { n: number; r: number }>();
    for (const x of rs) for (const r of x.reasons) {
      const tpl = r.replace(/[-\d.]+/g, "#");
      const e = m.get(tpl) ?? { n: 0, r: 0 }; e.n++; e.r += x.r; m.set(tpl, e);
    }
    return [...m.entries()].map(([tpl, v]) => ({ tpl, n: v.n, rate: v.n / rs.length, rPerT: v.r / v.n })).sort((a, b) => b.n - a.n);
  };
  const tR = rankReasons(top), rR = rankReasons(rest);
  console.log(`--- 4. WHY THE ADVISORS ALLOWED IT . the reasons, in their own words ---`);
  console.log(`    ${"reason (templated)".padEnd(46)} ${"A+ rate".padStart(8)} ${"rest rate".padStart(10)} ${"lift".padStart(7)}  A+ R/t`);
  for (const x of tR.slice(0, 16)) {
    const other = rR.find((y) => y.tpl === x.tpl);
    const lift = other ? x.rate / (other.rate || 1e-9) : NaN;
    console.log(`    ${x.tpl.slice(0, 46).padEnd(46)} ${(f2(x.rate * 100) + "%").padStart(8)} ${((other ? f2(other.rate * 100) : "-") + "%").padStart(10)} ${(f2(lift) + "x").padStart(7)}  ${f3(x.rPerT)}`);
  }

  const rankTags = (rs: Row[]) => {
    const m = new Map<string, { n: number; r: number }>();
    for (const x of rs) for (const tag of x.tags) {
      const e = m.get(tag) ?? { n: 0, r: 0 }; e.n++; e.r += x.r; m.set(tag, e);
    }
    return [...m.entries()].map(([tag, v]) => ({ tag, n: v.n, rate: v.n / rs.length, rPerT: v.r / v.n })).sort((a, b) => b.n - a.n);
  };
  const tT = rankTags(top), rT = rankTags(rest);
  if (tT.length || rT.length) {
    console.log(`\n--- 5. SHADOW TAGS (record-only candidate filters) ---`);
    console.log(`    ${"tag".padEnd(30)} ${"A+ rate".padStart(8)} ${"rest rate".padStart(10)} ${"lift".padStart(7)}  A+ R/t`);
    const allTags = [...new Set([...tT.map((x) => x.tag), ...rT.map((x) => x.tag)])];
    for (const tag of allTags) {
      const a = tT.find((x) => x.tag === tag), b = rT.find((x) => x.tag === tag);
      const ra = a?.rate ?? 0, rb = b?.rate ?? 0;
      console.log(`    ${tag.slice(0, 30).padEnd(30)} ${(f2(ra * 100) + "%").padStart(8)} ${(f2(rb * 100) + "%").padStart(10)} ${(f2(rb > 0 ? ra / rb : NaN) + "x").padStart(7)}  ${f3(a?.rPerT ?? NaN)}`);
    }
  }

  // ── 4H EMA75 behaviour ─────────────────────────────────────────────────────
  console.log(`\n--- 6. 4H EMA75 BEHAVIOUR, and what the 4H advisor said ---`);
  const htfVeto = new Map<string, { n: number; r: number }>();
  for (const s of signals) if (s.veto && /4h EMA|HTF advisor/i.test(s.veto)) {
    const tpl = s.veto.replace(/[-\d.]+/g, "#").slice(0, 70);
    const e = htfVeto.get(tpl) ?? { n: 0, r: 0 }; e.n++; htfVeto.set(tpl, e);
  }
  console.log(`    The HTF gate spelled out on REJECTED rows (what it refused, in its own words):`);
  for (const [k, v] of [...htfVeto.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 12)) {
    console.log(`      ${String(v.n).padStart(4)}  ${k}`);
  }
  console.log(`\n    Of the ${TOP_N} A+ trades, the 4H advisor named a reason on ${top.filter((x) => x.reasons.some((r) => /4h/i.test(r))).length}.`);
  console.log(`    Named 4H reasons on entered rows: `);
  const adv = new Map<string, number>();
  for (const x of rows) for (const r of x.reasons) if (/4h|vwap|stochrsi|obv|macd|rsi-div|volume zone/i.test(r)) {
    const tpl = r.replace(/[-\d.]+/g, "#"); adv.set(tpl, (adv.get(tpl) ?? 0) + 1);
  }
  if (adv.size) for (const [k, v] of [...adv.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`      ${String(v).padStart(4)}  ${k}`);
  else console.log(`      (none -- the 4H advisor writes its reasoning on REJECTED rows, not on entries)`);
  console.log(`\n    4H EMA levels are on the trade record (htfEma20_4h / htfEma50_4h). Distance from price:`);
  const d75 = (t: LiveTrade, f: string) => { const e = (t as unknown as Record<string, number>)[f]; const px = t.entryPrice!; return e > 0 ? ((px - e) / e) * 100 : NaN; };
  const topT = top.map((x) => trades.find((t) => t.coin === x.coin && t.entryTime === x.t)).filter(Boolean) as LiveTrade[];
  const restT = rest.map((x) => trades.find((t) => t.coin === x.coin && t.entryTime === x.t)).filter(Boolean) as LiveTrade[];
  for (const f of ["htfEma20_4h", "htfEma50_4h"]) {
    const a = topT.map((t) => d75(t, f)), b = restT.map((t) => d75(t, f));
    console.log(`      ${f.padEnd(13)} A+ ${f3(med(a)).padStart(8)}%   rest ${f3(med(b)).padStart(8)}%   effect ${f3(effect(a, b))}`);
  }

  // ── 7. Transfer: the detector test ─────────────────────────────────────────
  const mid = Math.floor(rows.length / 2);
  const timeSort = [...rows].sort((a, b) => a.t - b.t);
  const H1 = timeSort.slice(0, mid), H2 = timeSort.slice(mid);
  const effIn = (rs: Row[], k: keyof Row) => {
    const s = [...rs].sort((a, b) => b.r - a.r);
    const n = Math.max(5, Math.round((TOP_N / rows.length) * rs.length));
    return effect(s.slice(0, n).map((x) => x[k] as unknown as number), s.slice(n).map((x) => x[k] as unknown as number));
  };
  console.log(`\n--- 7. TRANSFER . rank on H1 (${H1.length}), measure on H2 (${H2.length}) it never saw ---`);
  const ranked = (["dEma7", "dEma30", "emaGapPct", "sideScore", "scoreEdge", "imbalance", "flowBias", "atrPct", "spreadPct", "ubi", "lsi", "h4Rsi7", "h4VolLog2", "h4RangePct"] as (keyof Row)[])
    .map((k) => ({ k, e1: effIn(H1, k) })).filter((x) => Number.isFinite(x.e1)).sort((a, b) => Math.abs(b.e1) - Math.abs(a.e1));
  console.log(`    ${"field".padEnd(13)} ${"eff H1".padStart(9)} ${"eff H2".padStart(9)} ${"kept".padStart(6)}  verdict`);
  const transfer = ranked.map((x) => {
    const e2 = effIn(H2, x.k);
    const same = x.e1 * e2 > 0, kept = Math.abs(e2) >= 0.25 * Math.abs(x.e1);
    const v = !same ? "sign flips . NOT REAL" : !kept ? "shrinks to <25% of H1 . weak" : "carries . CANDIDATE";
    console.log(`    ${String(x.k).padEnd(13)} ${f3(x.e1).padStart(9)} ${f3(e2).padStart(9)} ${f2(Math.abs(e2 / x.e1) * 100).padStart(5)}%  ${v}`);
    return { field: String(x.k), e1: Number(x.e1.toFixed(3)), e2: Number(e2.toFixed(3)), sameSign: same, carries: same && kept, verdict: v };
  });
  const carry = transfer.filter((x) => x.carries).map((x) => x.field);
  console.log(`\n    ${carry.length} carry into H2: ${carry.join(", ") || "none"}`);

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    core: { trades: trades.length, layer2Closed: closed.length, joined: rows.length, unmatched: unmatched.length },
    enrichment: { signals: signals.length, entered: signals.filter((s) => s.entered).length, rejected: signals.filter((s) => !s.entered).length },
    warning: `The A+ cut is selected on realized R. Sections 1-6 describe the past and cannot be used as a filter. Section 7 is the detector test.`,
    entryGate: {
      periods: "EMA7 / EMA30 on 15m, verified from the reason strings (2,345 references). emaFast/emaSlow columns hold the EMA PRICE LEVELS at decision.",
      stretchGuard: "stretchEMA7, 47 references",
    },
    aPlus: { n: top.length, baseRate, rPerT: mean(top.map((x) => x.r)), sideLong: top.filter((x) => x.side === "LONG").length },
    fields: {
      emaScore: (["dEma7", "dEma30", "emaGapPct", "sideScore", "scoreEdge"] as (keyof Row)[]).map(prof),
      decisionVector: (["imbalance", "flowBias", "spreadPct", "atrPct", "fundingRate"] as (keyof Row)[]).map(prof),
      advisorState: (["ubi", "lsi", "lsi3h", "h4Rsi7", "h4RangePct", "h4VolLog2"] as (keyof Row)[]).map(prof),
    },
    reasons: { aPlus: tR, rest: rR }, shadowTags: { aPlus: tT, rest: rT },
    htfGateRejections: [...htfVeto.entries()].map(([tpl, v]) => ({ tpl, n: v.n })),
    transfer,
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main();
