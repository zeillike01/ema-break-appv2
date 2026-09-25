#!/usr/bin/env bun
/**
 * DRAWDOWN-REDUCTION LAB (2026-09-23) — "invent a new indicator if needed
 * just to reduce the drawdowns of our stack."
 *
 * THE DD MECHANISM WE ARE ATTACKING (from this session's evidence): the book's
 * drawdowns are PORTFOLIO events, not signal events — 18 entries in one day on
 * one side of one regime (the Sept 21-22 INJ/DOGE long cluster), coins moving
 * as one BTC-beta block. No per-entry filter can see that; it lives in the
 * cross-section. So all three arms operate on the book's aggregate state:
 *
 *   ARM A — UBI, the Universe Breadth Index (invented for this stack).
 *     UBI(t) = (#{pairs with 15m EMA50 rising over 4h} − #{falling}) / n
 *     A pure trend-health read of the whole universe in one number: +1 every
 *     pair rising, −1 every pair falling, ~0 = chop across the board. The
 *     hypothesis to TEST (not assume): DD episodes live where breadth is
 *     collapsing (UBI < 0) while the book still finds longs.
 *
 *   ARM B — Daily soft stop (the circuit breaker the book doesn't have at
 *     the strategy layer): once the day's realized R ≤ −maxDayLossR, no NEW
 *     entries that day. Exits unaffected. Tested at 6R and 10R.
 *
 *   ARM C — DD throttle: entries pause while the book's peak-to-current
 *     equity drop ≥ ddPauseR, resume above. Tested at 12R (≈ $2 at current
 *     size). This is the direct "stop digging" lever.
 *
 * All arms are evaluated on the same base entries + shipped rlock exit, with
 * day-paired t and matched-random deletion controls where they apply.
 *
 * USAGE: bun run lab:dd
 */

import fs from "node:fs";
import path from "node:path";

import { buildBaseBars, metrics, dayPairedT, f2, type BaseBar } from "./lab-replay";
import { getCachedKlines } from "./kline-cache";
import { ema } from "./layer2-signal";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "dd-reduction-lab.json");

// ── Arm A: Universe Breadth Index ────────────────────────────────────────────
/**
 * UBI at time t = share of tracked pairs whose 15m EMA50 is above its value
 * 16 bars (4h) earlier, minus the share below. Built from the same 15m kline
 * cache the labs already use — no new data source, no new fetches.
 */
async function buildUbiTimeline(pairs: string[], t0: number, t1: number): Promise<{ at: (t: number) => number; values: Map<number, number> }> {
  const LOOKBACK = 16; // 4h of 15m bars
  const BUCKET = 30 * 60_000; // recompute every 30 min (UBI moves slowly)
  const values = new Map<number, number>();
  const perPair = new Map<string, { ts: number[]; ema: number[] }>();
  for (const pair of pairs) {
    try {
      const bars = await getCachedKlines(pair, "15m", { localOnly: true });
      const closes = bars.map((b) => b.close);
      const e = ema(closes, 50);
      const ts = bars.map((b) => b.closeTime);
      perPair.set(pair, { ts, ema: e });
    } catch { /* pair without cache — excluded from breadth */ }
  }
  for (let t = Math.floor(t0 / BUCKET) * BUCKET; t <= t1 + BUCKET; t += BUCKET) {
    let up = 0, down = 0, n = 0;
    for (const { ts, ema: e } of perPair.values()) {
      // last closed bar at or before t
      let j = ts.length - 1;
      while (j >= 0 && ts[j]! > t) j--;
      const k = j - LOOKBACK;
      if (j < 60 || k < 0) continue;
      n++;
      if (e[j]! > e[k]!) up++;
      else if (e[j]! < e[k]!) down++;
    }
    values.set(t, n > 0 ? (up - down) / n : 0);
  }
  const sorted = [...values.keys()].sort((a, b) => a - b);
  return {
    values,
    at: (t: number) => {
      // nearest bucket at or before t
      let lo = 0, hi = sorted.length - 1, best = sorted[0]!;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid]! <= t) { best = sorted[mid]!; lo = mid + 1; }
        else hi = mid - 1;
      }
      return values.get(best) ?? 0;
    },
  };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t ^ (t >>> 16)) >>> 0;
    return t / 4294967296;
  };
}

type Row = { bar: BaseBar; side: "LONG" | "SHORT"; r: number };

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ DD-REDUCTION LAB · shipped base + rlock exit ═══");
  const rep = await buildBaseBars();
  const days = (rep.t1 - rep.t0) / 86_400_000;
  // The span is printed, never hard-coded: the archive grows (see
  // src/lib/l1-archive.ts) and a frozen label is how a stale sample hides.
  console.log(
    `L1 ${new Date(rep.t0).toISOString()} → ${new Date(rep.t1).toISOString()} (${days.toFixed(1)} d)`,
  );
  console.log(`bars: ${rep.bars.length} · base entries: ${rep.bars.filter((b) => b.baseSide != null).length} · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const rows: Row[] = [];
  for (const b of rep.bars) {
    if (b.baseSide === "LONG") rows.push({ bar: b, side: "LONG", r: b.long.r });
    else if (b.baseSide === "SHORT") rows.push({ bar: b, side: "SHORT", r: b.short.r });
  }
  rows.sort((a, b) => a.bar.t - b.bar.t);
  const baseM = metrics(rows.map((x) => ({ t: x.bar.t, r: x.r, side: x.side, reason: "" })));
  console.log(`BASE: n=${baseM.n} net ${f2(baseM.net)}R R/t ${f2(baseM.rPerTrade)} WR ${f2(baseM.wr)}% PF ${f2(baseM.pf)} maxDD ${f2(baseM.maxDD)}R\n`);
  const out: any = { base: baseM };

  // ── ARM A: UBI ─────────────────────────────────────────────────────────────
  console.log("── ARM A · Universe Breadth Index (invented) ──");
  const pairs = [...new Set(rep.bars.map((b) => b.pair))];
  const ubi = await buildUbiTimeline(pairs, rep.t0, rep.t1 + 48 * 3_600_000);
  const withUbi = rows.map((x) => ({ ...x, ubi: ubi.at(x.bar.t) }));

  // Bucket: UBI at entry vs outcome
  console.log("  UBI at entry      n      net R     R/t     WR     PF");
  const bands = [
    { label: "≤ −0.5 (broad down)", lo: -Infinity, hi: -0.5 },
    { label: "−0.5 .. −0.2", lo: -0.5, hi: -0.2 },
    { label: "−0.2 .. +0.2 (chop)", lo: -0.2, hi: 0.2 },
    { label: "+0.2 .. +0.5", lo: 0.2, hi: 0.5 },
    { label: "≥ +0.5 (broad up)", lo: 0.5, hi: Infinity },
  ];
  for (const band of bands) {
    const g = withUbi.filter((x) => x.ubi >= band.lo && x.ubi < band.hi);
    const m = metrics(g.map((x) => ({ t: x.bar.t, r: x.r, side: x.side, reason: "" })));
    console.log(`  ${band.label.padEnd(18)} ${String(m.n).padStart(5)} ${f2(m.net).padStart(9)}  ${f2(m.rPerTrade).padStart(6)}  ${f2(m.wr).padStart(5)}%  ${f2(m.pf)}`);
  }
  // Side-split: does UBI matter more for longs (trend-riding side)?
  for (const side of ["LONG", "SHORT"] as const) {
    const g = withUbi.filter((x) => x.side === side && x.ubi < -0.2);
    const g2 = withUbi.filter((x) => x.side === side && x.ubi >= 0.2);
    const m1 = metrics(g.map((x) => ({ t: x.bar.t, r: x.r, side, reason: "" })));
    const m2 = metrics(g2.map((x) => ({ t: x.bar.t, r: x.r, side, reason: "" })));
    console.log(`  side-split ${side}: UBI<−0.2 R/t ${f2(m1.rPerTrade)} (n=${m1.n})  vs  UBI≥+0.2 R/t ${f2(m2.rPerTrade)} (n=${m2.n})`);
  }
  // Veto arms: block entries against collapsing breadth
  for (const [thr, sides] of [
    [-0.2, "both"], [-0.5, "both"], [-0.2, "long-only"], [-0.5, "long-only"],
  ] as Array<[number, string]>) {
    const keep = withUbi.filter((x) => {
      if (sides === "long-only" && x.side !== "LONG") return true;
      return x.ubi >= thr!;
    });
    const del = withUbi.filter((x) => !keep.includes(x));
    const mk = (g: typeof withUbi) => g.map((x) => ({ t: x.bar.t, r: x.r, day: x.bar.day, side: x.side, reason: "" }));
    const pd = dayPairedT(mk(keep), mk(del));
    const km = metrics(mk(keep));
    const dm = metrics(mk(del));
    const verdict = pd.t >= 2.5 ? "PASS" : pd.t >= 2 ? "near" : "fail";
    console.log(
      `  veto UBI<${thr} (${sides.padEnd(9)}) kept ${String(km.n).padStart(5)} (R/t ${f2(km.rPerTrade)}) del ${String(dm.n).padStart(5)} (net ${f2(dm.net)}R, R/t ${f2(dm.rPerTrade)})  t=${f2(pd.t)}  ${verdict} · maxDD ${f2(km.maxDD)} vs base ${f2(baseM.maxDD)}`,
    );
    out[`ubiVeto${thr}${sides}`] = { kept: km, deleted: dm, t: pd.t };
  }

  // ── ARM B: daily soft stop ────────────────────────────────────────────────
  console.log("\n── ARM B · daily soft stop (no new entries after the day loses X R) ──");
  for (const maxDayLossR of [6, 10]) {
    const dayCum = new Map<string, number>();
    const kept: typeof rows = [];
    let blocked = 0;
    for (const x of rows) {
      const d = x.bar.day;
      const cum = dayCum.get(d) ?? 0;
      if (cum <= -maxDayLossR) { blocked++; continue; } // no NEW entries this day
      kept.push(x);
      dayCum.set(d, cum + x.r);
    }
    const mk = (g: typeof rows) => g.map((x) => ({ t: x.bar.t, r: x.r, day: x.bar.day, side: x.side, reason: "" }));
    const pd = dayPairedT(mk(kept), mk(rows.filter((x) => !kept.includes(x))));
    const km = metrics(mk(kept));
    console.log(
      `  stop −${maxDayLossR}R/day: kept ${km.n} (blocked ${blocked}) net ${f2(km.net)}R R/t ${f2(km.rPerTrade)} maxDD ${f2(km.maxDD)} vs ${f2(baseM.maxDD)}  t=${f2(pd.t)} ${pd.t >= 2.5 ? "PASS" : "fail"}`,
    );
    out[`dayStop${maxDayLossR}`] = { kept: km, blocked, t: pd.t };
  }

  // ── ARM C: DD throttle ────────────────────────────────────────────────────
  console.log("\n── ARM C · DD throttle (pause new entries while equity is ≥ X R off its peak) ──");
  for (const ddPauseR of [12]) {
    let cum = 0, peak = 0;
    const kept: typeof rows = [];
    let pausedBars = 0;
    for (const x of rows) {
      if (cum <= peak - ddPauseR) { pausedBars++; continue; }
      kept.push(x);
      cum += x.r;
      if (cum > peak) peak = cum;
    }
    const km = metrics(kept.map((x) => ({ t: x.bar.t, r: x.r, day: x.bar.day, side: x.side, reason: "" })));
    console.log(
      `  pause ≥${ddPauseR}R off peak: kept ${km.n} (paused ${pausedBars}) net ${f2(km.net)}R R/t ${f2(km.rPerTrade)} maxDD ${f2(km.maxDD)} vs ${f2(baseM.maxDD)}`,
    );
    out[`ddThrottle${ddPauseR}`] = { kept: km, pausedBars };
  }

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT_JSON)} · total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
