#!/usr/bin/env bun
/**
 * LIVE BOOK . PROFILE OF THE TOP TRANCHE  (`bun run lab:profile`)
 *
 * WHY THIS IS SEPARATE FROM run-live-tier-lab.ts. That lab asks "is there a
 * feature that FINDS the good trades", and the answer was no -- 0 of 53 features
 * cleared the multiplicity bar, so no tier was built. This lab asks the other
 * question: "what do the trades that WORKED actually look like". Those are
 * different questions with different failure modes, and confusing them is how
 * people ship a filter built from hindsight.
 *
 * READ THE WARNING ON THE OUTPUT. The split is made ON REALIZED R, so every
 * statistic in section 1 is inflated by construction: select on the outcome and
 * the winners will always look different, the only question is by how much. The
 * number that means something is section 3, which ranks features on the first
 * half of the book and then measures them on the second half it never saw.
 * A characteristic that does not carry across that line is a description of the
 * past, not a detector.
 *
 * Section 4 is post-hoc and is labelled as such: hold time, exit reason, MFE,
 * MAE. Those are things that happened TO the winner. They belong in the writeup
 * as hypothesis generators and in nothing else.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { buildSeries, liveCausalFeatures, ALL_CAUSAL_FEATURES, type LiveTrade, type MinedSources } from "./live-setup-features";
import type { Kline } from "./types";

const IN_PATH = path.join(process.cwd(), "data", "lab", "mining", "live-trades.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "live-profile-lab.json");
/** The count the question was asked with. Also reported at 20% for comparison. */
const CUT = 160;

type Row = { r: number; t: number; f: Record<string, number>; book: string; coin: string; isLong: boolean };

const mean = (a: readonly number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const med = (a: readonly number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : NaN; };
const sd = (a: readonly number[]) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
const toKline = (b: CachedKline): Kline => ({ ...b, quoteVolume: 0, trades: 0, isClosed: true });

/** P(random A+ > random non-A+). 0.5 = no difference, 1.0 or 0.0 = perfect. */
function auc(hi: readonly number[], lo: readonly number[]): number {
  if (!hi.length || !lo.length) return NaN;
  const all = [...hi.map((v) => ({ v, h: 1 })), ...lo.map((v) => ({ v, h: 0 }))].sort((a, b) => a.v - b.v);
  let rank = 1, sumHi = 0, i = 0;
  while (i < all.length) {
    let j = i;
    while (j + 1 < all.length && all[j + 1]!.v === all[i]!.v) j++;
    const avg = (rank + (rank + (j - i))) / 2;
    for (let m = i; m <= j; m++) if (all[m]!.h) sumHi += avg;
    rank += j - i + 1;
    i = j + 1;
  }
  return (sumHi - (hi.length * (hi.length + 1)) / 2) / (hi.length * lo.length);
}

/** How separated the two groups are, in pooled SDs. Sign says which way. */
function effect(hi: readonly number[], lo: readonly number[]): number {
  const s = Math.sqrt(((hi.length - 1) * (sd(hi) ?? 0) ** 2 + (lo.length - 1) * (sd(lo) ?? 0) ** 2) / Math.max(1, hi.length + lo.length - 2));
  return s > 0 ? (mean(hi) - mean(lo)) / s : NaN;
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const payload = JSON.parse(readFileSync(IN_PATH, "utf8")) as { trades?: LiveTrade[] };
  const closed = (payload.trades ?? []).filter((t) => t.status === "closed" && Number.isFinite(t.realizedR) && Number.isFinite(t.entryTime));

  // The question said "out of 427" and layer2 is 426 closed. Use layer2.
  const book = closed.filter((t) => t.book === "layer2").sort((a, b) => a.entryTime! - b.entryTime!);
  const spanDays = (book[book.length - 1]!.entryTime! - book[0]!.entryTime!) / 86_400_000;
  console.log(`=== LIVE BOOK, TOP TRANCHE PROFILE ===`);
  console.log(`layer2 book: ${book.length} closed trades over ${spanDays.toFixed(1)} days, ${new Set(book.map((t) => t.coin)).size} coins`);
  console.log(`book R/t ${f3(mean(book.map((t) => t.realizedR!)))}  net ${f2(book.reduce((s, t) => s + t.realizedR!, 0))}R  WR ${f2((book.filter((t) => t.realizedR! > 0).length / book.length) * 100)}%`);

  const coins = [...new Set(book.map((t) => t.coin!))];
  const src = new Map<string, MinedSources>();
  const bars = new Map<string, { k15: Kline[]; h1: Kline[]; h4: Kline[] }>();
  for (const c of coins) {
    const [a, b, d] = await Promise.all([
      getCachedKlines(c, "15m", { localOnly: true, readOnly: true }),
      getCachedKlines(c, "1h", { localOnly: true, readOnly: true }),
      getCachedKlines(c, "4h", { localOnly: true, readOnly: true }),
    ]);
    const A = a.map(toKline), B = b.map(toKline), C = d.map(toKline);
    bars.set(c, { k15: A, h1: B, h4: C });
    src.set(c, { k15: buildSeries(A), h1: buildSeries(B), h4: buildSeries(C) });
  }

  const rows: Row[] = [];
  for (const t of book) {
    const s = src.get(t.coin!), b = bars.get(t.coin!);
    if (!s || !b) continue;
    const f = liveCausalFeatures(t, b, s, t.signalTime ?? t.entryTime!);
    if (!f) continue;
    rows.push({ r: t.realizedR!, t: t.entryTime!, f, book: t.book!, coin: t.coin!, isLong: t.type === "LONG" });
  }
  rows.sort((a, b) => b.r - a.r);
  console.log(`usable ${rows.length} (klines missing for ${book.length - rows.length})\n`);

  const profile = (n: number) => {
    const A = rows.slice(0, n), B = rows.slice(n);
    const feats = ALL_CAUSAL_FEATURES
      .map((name) => {
        const a = A.map((x) => x.f[name]).filter(Number.isFinite);
        const b = B.map((x) => x.f[name]).filter(Number.isFinite);
        if (a.length < 20 || b.length < 20) return null;
        return { name, aMed: med(a), bMed: med(b), aMean: mean(a), bMean: mean(b), effect: effect(a, b), auc: auc(a, b), nA: a.length, nB: b.length };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null && Number.isFinite(x.effect))
      .sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));
    return { cut: n, frac: Number(((n / rows.length) * 100).toFixed(1)), topRPerT: mean(A.map((x) => x.r)), restRPerT: mean(B.map((x) => x.r)), features: feats };
  };

  const cut160 = profile(Math.min(CUT, Math.floor(rows.length / 2)));
  const cut20 = profile(Math.floor(rows.length * 0.2));

  const printProfile = (p: typeof cut160, title: string) => {
    console.log(`--- ${title} : top ${p.cut} (${p.frac}%) vs the rest ---`);
    console.log(`    top tranche R/t ${f3(p.topRPerT)}  vs rest R/t ${f3(p.restRPerT)}\n`);
    console.log(`    ${"feature".padEnd(21)} ${"A+ med".padStart(10)} ${"rest med".padStart(10)} ${"A+ mean".padStart(10)} ${"rest mean".padStart(10)} ${"effect".padStart(8)} ${"AUC".padStart(7)}`);
    for (const x of p.features.slice(0, 22)) {
      const a = x.auc >= 0.5 ? x.auc : 1 - x.auc;
      console.log(`    ${x.name.padEnd(21)} ${f3(x.aMed).padStart(10)} ${f3(x.bMed).padStart(10)} ${f3(x.aMean).padStart(10)} ${f3(x.bMean).padStart(10)} ${f3(x.effect).padStart(8)} ${f3(a).padStart(7)}`);
    }
    console.log(`    (AUC shown as max(AUC, 1-AUC): ${f2(0.5)} = identical, ${f2(1)} = perfectly separable)\n`);
  };

  console.log(`!! The split is made ON REALIZED R. Every number below is inflated by construction.`);
  console.log(`!! Section 3 is the only part that means anything as a detector.\n`);
  printProfile(cut160, `1. TOP ${cut160.cut}`);
  printProfile(cut20, `2. TOP ${cut20.cut} (20%, for comparison)`);

  // ── 3. The transfer test ───────────────────────────────────────────────────
  const mid = Math.floor(rows.length / 2);
  const byTime = [...rows].sort((a, b) => a.t - b.t);
  const H1 = byTime.slice(0, mid), H2 = byTime.slice(mid);
  // The cut has to be a FRACTION here, not a count: a fixed 160 inside a
  // 213-trade half is 75% of it, which is not the same question at all.
  const frac = CUT / rows.length;
  const cutN = Math.round(frac * rows.length);
  const eff = (rowsIn: Row[], name: string) => {
    const k = Math.max(5, Math.round(frac * rowsIn.length));
    const s = [...rowsIn].sort((a, b) => b.r - a.r);
    return effect(s.slice(0, k).map((x) => x.f[name]).filter(Number.isFinite), s.slice(k).map((x) => x.f[name]).filter(Number.isFinite));
  };
  const ranked = ALL_CAUSAL_FEATURES.map((name) => ({ name, e1: eff(H1, name) })).filter((x) => Number.isFinite(x.e1)).sort((a, b) => Math.abs(b.e1) - Math.abs(a.e1));
  console.log(`--- 3. TRANSFER: rank on H1 (${H1.length} trades), then measure on H2 (${H2.length} trades it never saw) ---`);
  console.log(`    same ${f2(frac * 100)}% cut applied inside each half (top ${cutN} of 426 overall)\n`);
  console.log(`    ${"feature".padEnd(21)} ${"eff H1".padStart(9)} ${"eff H2".padStart(9)} ${"kept".padStart(6)}  verdict`);
  const transfer = ranked.slice(0, 14).map((x) => {
    const e2 = eff(H2, x.name);
    const same = x.e1 * e2 > 0;
    const kept = Math.abs(e2) >= 0.25 * Math.abs(x.e1);
    const verdict = !same ? "sign flips . NOT REAL" : !kept ? "shrinks below a quarter of its H1 size . weak" : "carries across . CANDIDATE";
    console.log(`    ${x.name.padEnd(21)} ${f3(x.e1).padStart(9)} ${f3(e2).padStart(9)} ${f2(Math.abs(x.e1) > 0 ? (Math.abs(e2) / Math.abs(x.e1)) * 100 : NaN).padStart(5)}%  ${verdict}`);
    return { ...x, e2: Number(e2.toFixed(3)), sameSign: same, carries: same && kept, verdict };
  });
  const carry = transfer.filter((t) => t.carries);
  console.log(`\n    ${carry.length} of the top ${transfer.length} H1 characteristics carry into H2: ${carry.map((c) => c.name).join(", ") || "none"}`);

  // ── 4. Post-hoc, labelled ──────────────────────────────────────────────────
  const top = rows.slice(0, CUT), rest = rows.slice(CUT);
  const rec = new Map<number, LiveTrade>(book.map((t) => [t.entryTime!, t]));
  const buck = (rs: Row[], pick: (r: Row) => string | undefined) => rs.reduce<Record<string, number>>((m, x) => { const k = pick(x) ?? "?"; m[k] = (m[k] ?? 0) + 1; return m; }, {});
  console.log(`\n--- 4. POST-HOC SHAPE OF THE TOP ${CUT} (things that happened TO them, cannot detect them) ---`);
  const pctOf = (m: Record<string, number>, n: number) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${((v / n) * 100).toFixed(0)}%`).join("  ");
  const held = (r: Row) => { const t = rec.get(r.t); return t && Number.isFinite(t.exitTime) ? (t.exitTime! - t.entryTime!) / 60000 : NaN; };
  const hm = (rs: Row[]) => { const v = rs.map(held).filter(Number.isFinite); return `med ${f2(med(v))}m  [${f2(Math.min(...v))}..${f2(Math.max(...v))}]`; };
  const field = (k: "type" | "session" | "regime" | "htfTrend1h" | "btcTrendAtEntry" | "reason" | "durationBucket") => (r: Row) => String(rec.get(r.t)?.[k] ?? "?");
  console.log(`    side        A+ ${pctOf(buck(top, field("type")), top.length)}   |   rest ${pctOf(buck(rest, field("type")), rest.length)}`);
  console.log(`    hold time   A+ ${hm(top)}\n                rest ${hm(rest)}`);
  for (const k of ["session", "regime", "htfTrend1h", "btcTrendAtEntry", "reason", "durationBucket"] as const) {
    console.log(`    ${k.padEnd(11)}  A+ ${pctOf(buck(top, field(k)), top.length)}\n                rest ${pctOf(buck(rest, field(k)), rest.length)}`);
  }
  const coinA = buck(top, (t) => t.coin as string);
  console.log(`    coins       A+ ${pctOf(coinA, top.length)}`);
  console.log(`    MFE / MAE   are in the export as mfeR / maeR and are blocked as predictors by the feature contract.`);

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    book: "layer2", nClosed: book.length, days: Number(spanDays.toFixed(1)), cut: CUT,
    warning: "Sections 1-2 select on realized R. Their statistics are inflated by construction and describe the past; they cannot be used as a filter. Section 3 is the detector test.",
    profiles: { top160: cut160, top20pct: cut20 },
    transfer: { h1N: H1.length, h2N: H2.length, cutFraction: Number(frac.toFixed(3)), rows: transfer, candidates: carry.map((c) => c.name) },
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
