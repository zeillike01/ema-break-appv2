/**
 * VOLUME & 4H CANDLE-SIZE LAB — "does net volume at entry, or the size of the
 * just-closed 4h candle, carry information the shipped 15m scorer doesn't use?"
 *
 * (Built on the shared replay harness src/lib/lab-replay.ts — the shipped
 * entry set is byte-identical to run-exhaustion-lab.ts by construction:
 * same guards-off base pass, same freshness, same exits.)
 *
 * Features (all knowable at decision time, closed bars only):
 *   15m net-volume bias — signed sum of close-to-close direction × bar volume
 *   over the last N closed 15m bars (N ∈ {4, 8, 16}), normalised by the
 *   window's total volume → [-1, +1], "who printed this tape". This is the
 *   bar-volume cousin of the shipped flow term (a 5-second order-book read).
 *   15m volume expansion — last bar's volume / median of the prior 20, log2.
 *   4h signal candle — the just-CLOSED 4h bar at decision time: range in ATRs
 *   of its own (14) ATR, body share, close position in range, volume vs its
 *   median(20), direction vs prior close, and the 4h ATR% heat gauge.
 *
 * Parts:
 *   1  Bucket attribution on the FIXED shipped entry set
 *   2  Overlay cuts (delete entries failing a feature test) + day-paired t
 *   3  Score-delta arms: the feature inside the shipped two-sided score
 *      (re-freshened per arm, like a config weight would be)
 *   4  Matched-random-deletion control + IS/OOS on the best R/t cut
 *
 * Read-only over market data. Writes data/lab/volume-size-lab.json only.
 */

import fs from "node:fs";
import path from "node:path";

import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  buildBaseBars,
  CONTROL_DRAWS,
  dayPairedT,
  f1,
  f2,
  iso,
  metrics,
  MIN_N,
  type BaseBar,
} from "./lab-replay";

const OUT_JSON = path.join(process.cwd(), "data", "lab", "volume-size-lab.json");

type Entry = {
  t: number;
  day: string;
  pair: string;
  side: "LONG" | "SHORT";
  r: number;
  reason: string;
  /** shipped two-sided scores, side-aligned in the score arms */
  ownScore: number;
  oppScore: number;
  /** 15m net-volume bias over the last N closed bars, [-1, 1] */
  nv4: number;
  nv8: number;
  nv16: number;
  /** last-bar volume vs median of prior 20, log2 (0 = median) */
  volExp: number;
  /** 4h signal candle (just closed at decision time) */
  h4RangeAtr: number; // range / own ATR(14)
  h4RangePct: number; // range as % of price (plain-English "candle size")
  h4BodyShare: number; // |close-open| / range
  h4ClosePos: number; // (close-low)/range, [0, 1]
  h4VolExp: number; // log2 volume vs median(20)
  h4Dir: number; // +1 closed up vs prior close, −1 down
  h4AtrPct: number; // 4h ATR(14) as % of price
  /** exhaustion coordinate of the entry itself (side-aligned by caller) */
  extAtr: number;
};

// ── Feature computation (pure, unit-tested shapes) ───────────────────────────

/** Signed-volume bias over the last n bars of an aligned close/vol window. */
export function netVolBias(closes: number[], vols: number[], n: number): number {
  const m = Math.min(n, closes.length - 1, vols.length - 1);
  if (m < 2) return 0;
  let buy = 0;
  let sell = 0;
  for (let i = closes.length - m; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    const v = vols[i] ?? 0;
    if (d > 0) buy += v;
    else if (d < 0) sell += v;
  }
  const tot = buy + sell;
  return tot > 0 ? (buy - sell) / tot : 0;
}

/** log2 of the last value vs the median of the prior 20 (0 = median). */
export function volExpansion(vols: number[]): number {
  if (vols.length < 6) return 0;
  const last = vols[vols.length - 1]!;
  const win = vols.slice(Math.max(0, vols.length - 21), vols.length - 1);
  const s = [...win].sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)]!;
  if (!(med > 0)) return 0;
  return Math.log2(Math.max(last / med, 1e-9));
}

/** Wilder-primed ATR(14) over bars[0..end), standard 14-bar TR bootstrap. */
export function atr14h(bars: CachedKline[], end: number): number | null {
  if (end < 15) return null;
  let sum = 0;
  for (let i = end - 14; i < end; i++) {
    const b = bars[i]!;
    const p = bars[i - 1]!.close;
    sum += Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p));
  }
  return sum / 14;
}

export function medianVol(bars: CachedKline[], end: number, n: number): number | null {
  if (end < n) return null;
  const s = bars.slice(end - n, end).map((b) => b.volume).sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** 4h candle features at decision time tMs (closed 4h bars only). */
export function h4Features(
  h4: CachedKline[],
  tMs: number,
): Pick<Entry, "h4RangeAtr" | "h4RangePct" | "h4BodyShare" | "h4ClosePos" | "h4VolExp" | "h4Dir" | "h4AtrPct"> | null {
  let lo = 0;
  let hi = h4.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h4[mid]!.closeTime <= tMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 15) return null;
  const bar = h4[best]!;
  const atr = atr14h(h4, best);
  const medV = medianVol(h4, best, 20);
  if (atr === null || medV === null || !(atr > 0)) return null;
  const range = bar.high - bar.low;
  const prev = h4[best - 1]!.close;
  return {
    h4RangeAtr: range / atr,
    h4RangePct: (range / bar.close) * 100,
    h4BodyShare: range > 0 ? Math.abs(bar.close - bar.open) / range : 0,
    h4ClosePos: range > 0 ? (bar.close - bar.low) / range : 0.5,
    h4VolExp: Math.log2(Math.max(bar.volume / medV, 1e-9)),
    h4Dir: bar.close > prev ? 1 : bar.close < prev ? -1 : 0,
    h4AtrPct: (atr / bar.close) * 100,
  };
}

// ── Shipped entry set (stretch 1.5% / RSI78 long-only, as the exhaustion lab) ─

function buildEntries(bars: BaseBar[], h4ByPair: Map<string, CachedKline[]>): {
  shipped: Entry[];
  entriesByT: Map<string, Entry>;
  noH4: number;
} {
  const shipped: Entry[] = [];
  const entriesByT = new Map<string, Entry>();
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  let noH4 = 0;
  for (const o of bars) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const st =
        o.emaFast > 0
          ? o.baseSide === "LONG"
            ? ((o.lastClose - o.emaFast) / o.emaFast) * 100
            : ((o.emaFast - o.lastClose) / o.emaFast) * 100
          : 0;
      const rsiOk = o.baseSide !== "LONG" || o.rsi7 <= 78;
      if (st <= 1.5 && rsiOk) side = o.baseSide;
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    const h4 = h4ByPair.get(o.pair);
    const h4f = h4 ? h4Features(h4, o.t) : null;
    if (!h4f) {
      noH4++;
      continue;
    }
    const closes = o.closeWindow;
    const vols = o.volWindow;
    const ex = side === "LONG" ? o.long : o.short;
    const en: Entry = {
      t: o.t,
      day: o.day,
      pair: o.pair,
      side,
      r: ex.r,
      reason: ex.reason,
      ownScore: o.ownScore,
      oppScore: o.oppScore,
      nv4: netVolBias(closes, vols, 4),
      nv8: netVolBias(closes, vols, 8),
      nv16: netVolBias(closes, vols, 16),
      volExp: volExpansion(vols),
      extAtr: o.extAtr,
      h4RangeAtr: h4f.h4RangeAtr,
      h4RangePct: h4f.h4RangePct,
      h4BodyShare: h4f.h4BodyShare,
      h4ClosePos: h4f.h4ClosePos,
      h4VolExp: h4f.h4VolExp,
      h4Dir: h4f.h4Dir,
      h4AtrPct: h4f.h4AtrPct,
    };
    shipped.push(en);
    entriesByT.set(`${o.t}|${o.pair}`, en);
  }
  return { shipped, entriesByT, noH4 };
}

// ── Score-delta arms (the feature as a config weight would act) ───────────────

type ScoreArm = {
  name: string;
  /** [deltaLong, deltaShort] on the raw shipped scores; null = no opinion */
  delta: (e: Entry) => [number, number] | null;
  /** block this side entirely (hard veto arm) */
  veto?: (e: Entry) => boolean;
};

const MIN_SCORE = 8; // shipped paper minScore
const MIN_GAP = 2; // shipped paper minGap

/**
 * Re-runs the freshness walk with the arm's deltas applied to the base
 * scores. The base bars carry the guards-off scores of whichever side the
 * base pass gated; the arm perturbs both sides' scores around that decision
 * point and re-applies the shipped gate (minScore/minGap).
 */
function runScoreArm(bars: BaseBar[], entriesByT: Map<string, Entry>, arm: ScoreArm): Entry[] {
  const out: Entry[] = [];
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  for (const o of bars) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const e = entriesByT.get(`${o.t}|${o.pair}`);
      // Bars with no shipped entry still need scoring: reconstruct both sides'
      // scores from the base pass's own/opp (they are side-aligned to baseSide).
      const baseOwn = o.ownScore;
      const baseOpp = o.oppScore;
      const d = e ? arm.delta(e) : null;
      const v = e ? (arm.veto?.(e) ?? false) : false;
      // baseSide-aligned deltas → raw long/short deltas
      const dOwn = d === null ? 0 : d[0]!;
      const dOpp = d === null ? 0 : d[1]!;
      const ownScore = Math.max(0, Math.min(100, baseOwn + dOwn));
      const oppScore = Math.max(0, Math.min(100, baseOpp + dOpp));
      if (!v && ownScore >= MIN_SCORE && ownScore >= oppScore + MIN_GAP) {
        side = o.baseSide;
      } else if (!v && oppScore >= MIN_SCORE && oppScore >= ownScore + MIN_GAP) {
        side = o.baseSide === "LONG" ? "SHORT" : "LONG"; // perturbation flipped the side
      }
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    const key = `${o.t}|${o.pair}`;
    const shippedEntry = entriesByT.get(key);
    if (shippedEntry) {
      out.push(shippedEntry);
    } else {
      // An arm-gated bar the shipped set doesn't contain (flip or re-gate):
      // synthesise the outcome from the base bar.
      const ex = side === "LONG" ? o.long : o.short;
      out.push({
        t: o.t,
        day: o.day,
        pair: o.pair,
        side,
        r: ex.r,
        reason: ex.reason,
        ownScore: o.ownScore,
        oppScore: o.oppScore,
      nv4: NaN,
      nv8: NaN,
      nv16: NaN,
      volExp: NaN,
      extAtr: NaN,
        h4RangeAtr: NaN,
        h4RangePct: NaN,
        h4BodyShare: NaN,
        h4ClosePos: NaN,
        h4VolExp: NaN,
        h4Dir: NaN,
        h4AtrPct: NaN,
      });
    }
  }
  return out;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const w = (s = ""): void => {
    console.log(s);
  };

  const rep = await buildBaseBars();
  const { cfg, bars } = rep;

  w("=".repeat(78));
  w("VOLUME & 4H CANDLE-SIZE LAB — net volume at entry + the just-closed 4h candle");
  w("=".repeat(78));
  w(`config (paper, funding ${cfg.fundingMode}): EMA ${cfg.emaFast}/${cfg.emaSlow} · minScore ${cfg.minScore} · minGap ${cfg.minGap}`);
  w(`  shipped flow term: L1 taker-flow bias (5s order-book window) × flowWeight ${cfg.flowWeight}`);
  w(`  exit model held constant · gross R · 192-bar forward bound · per-pair completeness`);
  w();
  w(`  ${rep.ticks} ticks · ${rep.seriesSize} pairs · ${iso(rep.t0)} -> ${iso(rep.t1)} UTC (${((rep.t1 - rep.t0) / 86400000).toFixed(1)} days)`);
  w(`  scored ${rep.scored} bars → ${bars.length} observations (guards-off base, shared with lab:exhaustion)`);
  w();

  w("Loading 4h klines (data/klines via getCachedKlines localOnly)...");
  const pairs = [...new Set(bars.map((b) => b.pair))];
  const h4ByPair = new Map<string, CachedKline[]>();
  let h4Short = 0;
  for (const pair of pairs) {
    const h4 = await getCachedKlines(pair, "4h", { localOnly: true });
    if (h4.length >= 40) h4ByPair.set(pair, h4);
    else h4Short++;
  }
  w(`  ${h4ByPair.size}/${pairs.length} pairs with ≥40 4h bars (${h4Short} skipped — their entries drop)`);
  w();

  const { shipped, entriesByT, noH4 } = buildEntries(bars, h4ByPair);
  w(`  shipped entry set n=${shipped.length} (entries dropped for missing 4h features: ${noH4})`);
  const base = metrics(shipped);
  w(`  baseline: netR ${f2(base.net)} · R/t ${f2(base.rPerTrade)} · WR ${f1(base.wr)}% · PF ${f2(base.pf)} · maxDD ${f2(base.maxDD)}`);
  w();

  // ── Part 1: bucket attribution ────────────────────────────────────────────
  w("── PART 1 · FEATURE BUCKETS on shipped entries (avg R per bucket) ──");
  const bucketLines: string[] = [];
  const bucket = (title: string, key: (e: Entry) => number, edges: number[], set: Entry[] = shipped): void => {
    const buckets = new Map<string, { n: number; sum: number; wins: number }>();
    for (const e of set) {
      const v = key(e);
      if (!Number.isFinite(v)) continue;
      let label = `≥${edges[edges.length - 1]}`;
      for (let i = 0; i < edges.length; i++) {
        if (v < edges[i]!) {
          label = i === 0 ? `<${edges[0]}` : `[${edges[i - 1]},${edges[i]})`;
          break;
        }
      }
      const rec = buckets.get(label) ?? { n: 0, sum: 0, wins: 0 };
      rec.n++;
      rec.sum += e.r;
      if (e.r > 0) rec.wins++;
      buckets.set(label, rec);
    }
    const order = (l: string): number => {
      if (l.startsWith("<")) return -1e9;
      if (l.startsWith("≥")) return 1e9;
      const first = l.replace(/^[\[]/, "").split(",")[0] ?? "0";
      return parseFloat(first) || 0;
    };
    const line = [...buckets.entries()]
      .sort((a, b) => order(a[0]) - order(b[0]))
      .map(([label, b]) => `${label}: n=${b.n} R/t ${f2(b.sum / Math.max(1, b.n))} WR ${f1((b.wins / Math.max(1, b.n)) * 100)}%`)
      .join("  ·  ");
    bucketLines.push(`${title} — ${line}`);
    w(`  ${title}\n    ${line}`);
  };
  const aligned = (e: Entry): number => (e.side === "LONG" ? e.nv8 : -e.nv8);
  bucket("15m net-vol bias (8-bar, side-aligned)", aligned, [-0.5, -0.2, 0, 0.2, 0.5]);
  bucket("15m net-vol bias (4-bar, side-aligned)", (e) => (e.side === "LONG" ? e.nv4 : -e.nv4), [-0.5, -0.2, 0, 0.2, 0.5]);
  bucket("15m net-vol bias (16-bar, side-aligned)", (e) => (e.side === "LONG" ? e.nv16 : -e.nv16), [-0.5, -0.2, 0, 0.2, 0.5]);
  bucket("15m vol expansion (log2 vs median20)", (e) => e.volExp, [-1, 0, 1, 2]);
  bucket("4h candle range / ATR14", (e) => e.h4RangeAtr, [0.5, 1, 1.5, 2.5]);
  bucket("4h body share", (e) => e.h4BodyShare, [0.2, 0.4, 0.6, 0.8]);
  bucket("4h close position in range", (e) => e.h4ClosePos, [0.2, 0.4, 0.6, 0.8]);
  bucket("4h vol expansion (log2 vs median20)", (e) => e.h4VolExp, [-1, 0, 1, 2]);
  bucket("4h dir agree (side-aligned)", (e) => (e.side === "LONG" ? e.h4Dir : -e.h4Dir), [-1.5, -0.5, 0.5, 1.5]);
  bucket("4h ATR% (regime heat)", (e) => e.h4AtrPct, [0.5, 1, 2, 4]);
  w();

  // ── Part 1b: the candle BEFORE the pullback (user question, plain %) ──────
  w("── PART 1b · 4H CANDLE SIZE *BEFORE* THE ENTRY — pullback vs momentum ──");
  const isPullback = (e: Entry): boolean => (e.side === "LONG" ? e.extAtr : -e.extAtr) < 0.55;
  const pb = shipped.filter(isPullback);
  const mo = shipped.filter((e) => !isPullback(e));
  w(`  pullback-type entries (entering near/into the slow EMA): n=${pb.length} · R/t ${f2(metrics(pb).rPerTrade)}`);
  w(`  momentum-type entries (entering extended beyond it):     n=${mo.length} · R/t ${f2(metrics(mo).rPerTrade)}`);
  bucket("PULLBACK entries — last 4h candle range, % of price", (e) => e.h4RangePct, [1, 2, 4], pb);
  bucket("MOMENTUM entries — last 4h candle range, % of price", (e) => e.h4RangePct, [1, 2, 4], mo);
  bucket("ALL entries — last 4h candle range, % of price", (e) => e.h4RangePct, [1, 2, 4]);
  w();

  // ── Part 2: overlay cuts ──────────────────────────────────────────────────
  w("── PART 2 · OVERLAY CUTS on the fixed shipped entry set ──");
  type Cut = { name: string; del: (e: Entry) => boolean };
  const isPb = (e: Entry): boolean => (e.side === "LONG" ? e.extAtr : -e.extAtr) < 0.55;
  const cuts: Cut[] = [
    {
      name: "block PULLBACK when 4h ≥4%",
      del: (e) => isPb(e) && e.h4RangePct >= 4,
    },
    {
      name: "block PULLBACK when 4h <1% or ≥4%",
      del: (e) => isPb(e) && (e.h4RangePct < 1 || e.h4RangePct >= 4),
    },
    { name: "del net-vol≥0.5 against", del: (e) => aligned(e) <= -0.5 },
    { name: "del net-vol≥0.2 against", del: (e) => aligned(e) <= -0.2 },
    { name: "req net-vol≥0.2 with", del: (e) => aligned(e) < 0.2 },
    { name: "del volExp≥+2 (log2)", del: (e) => e.volExp >= 2 },
    { name: "del volExp≥+1 (log2)", del: (e) => e.volExp >= 1 },
    { name: "del 4h range≥2.5 ATR", del: (e) => e.h4RangeAtr >= 2.5 },
    { name: "del 4h range≥1.5 ATR", del: (e) => e.h4RangeAtr >= 1.5 },
    { name: "req 4h close-dir agree", del: (e) => (e.side === "LONG" ? e.h4Dir : -e.h4Dir) < 0 },
    { name: "req 4h closePos>0.5 agree", del: (e) => (e.side === "LONG" ? e.h4ClosePos < 0.5 : e.h4ClosePos > 0.5) },
    { name: "del 4h volExp≥+2", del: (e) => e.h4VolExp >= 2 },
    { name: "del 4h ATR%≥4", del: (e) => e.h4AtrPct >= 4 },
    {
      name: "combo: against-vol + big 4h",
      del: (e) => aligned(e) <= -0.2 || e.h4RangeAtr >= 2.5,
    },
  ];
  const cutRows: Array<{ name: string; keptN: number; keptNetR: number; keptRt: number; keptMaxDD: number; delN: number; delRt: number; t: number; blocks: number }> = [];
  for (const c of cuts) {
    const kept = shipped.filter((e) => !c.del(e));
    const deleted = shipped.filter((e) => c.del(e));
    if (kept.length < MIN_N) {
      w(`  ${c.name.padEnd(26)} kept n=${kept.length} — below MIN_N, skipped`);
      continue;
    }
    const mK = metrics(kept);
    const mD = metrics(deleted);
    const dp = dayPairedT(kept, deleted);
    cutRows.push({ name: c.name, keptN: mK.n, keptNetR: mK.net, keptRt: mK.rPerTrade, keptMaxDD: mK.maxDD, delN: mD.n, delRt: mD.rPerTrade, t: dp.t, blocks: dp.blocks });
    w(`  ${c.name.padEnd(26)} kept n=${String(mK.n).padStart(5)} R/t ${f2(mK.rPerTrade)}  netR ${f2(mK.net)}  maxDD ${f2(mK.maxDD)}  | del n=${String(mD.n).padStart(4)} R/t ${f2(mD.rPerTrade)}  t ${f2(dp.t)}`);
  }
  w();

  // ── Part 3: score-delta arms ──────────────────────────────────────────────
  w("── PART 3 · SCORE-DELTA ARMS (feature inside the two-sided score, re-freshened) ──");
  const arms: ScoreArm[] = [
    { name: "nv8 bonus ±8 (with-side)", delta: (e) => (e.side === "LONG" ? [e.nv8 * 8, 0] : [0, e.nv8 * 8]) },
    { name: "nv8 bonus ±16", delta: (e) => (e.side === "LONG" ? [e.nv8 * 16, 0] : [0, e.nv8 * 16]) },
    {
      name: "h4 dir bonus ±6",
      delta: (e) =>
        e.side === "LONG"
          ? [e.h4Dir === 1 ? 6 : e.h4Dir === -1 ? -6 : 0, 0]
          : [0, e.h4Dir === -1 ? 6 : e.h4Dir === 1 ? -6 : 0],
    },
    { name: "4h big-candle veto (≥2.5 ATR)", delta: () => null, veto: (e) => e.h4RangeAtr >= 2.5 },
    { name: "4h close-disagree veto", delta: () => null, veto: (e) => (e.side === "LONG" ? e.h4Dir < 0 : e.h4Dir > 0) },
  ];
  for (const arm of arms) {
    const es = runScoreArm(bars, entriesByT, arm);
    if (es.length < MIN_N) {
      w(`  ${arm.name.padEnd(30)} n=${es.length} — below MIN_N`);
      continue;
    }
    const m = metrics(es);
    w(`  ${arm.name.padEnd(30)} n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}`);
  }
  w();

  // ── Part 4: promotion bar on the best R/t cut ─────────────────────────────
  const winner = [...cutRows].sort((a, b) => b.keptRt - a.keptRt)[0];
  if (!winner) {
    w("No cut cleared MIN_N — nothing to promote.");
    return;
  }
  const keptWinner = shipped.filter((e) => !cuts.find((x) => x.name === winner.name)!.del(e));
  const mK = metrics(keptWinner);
  w(`── PROMOTION BAR on best R/t cut: "${winner.name}" ──`);
  const ndel = shipped.length - mK.n;
  const rand: { net: number; dd: number }[] = [];
  for (let d = 0; d < CONTROL_DRAWS; d++) {
    const idx = new Set<number>();
    while (idx.size < ndel) idx.add(Math.floor(Math.random() * shipped.length));
    const kept: Entry[] = [];
    for (let i = 0; i < shipped.length; i++) if (!idx.has(i)) kept.push(shipped[i]!);
    const m = metrics(kept);
    rand.push({ net: m.net, dd: m.maxDD });
  }
  const pct = (arr: number[], q: number): number => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  };
  const beatNet = rand.filter((r) => mK.net <= r.net).length / CONTROL_DRAWS;
  const p90DD = pct(rand.map((r) => r.dd), 0.9);
  const ddCut = 1 - mK.maxDD / Math.max(1e-9, base.maxDD);
  const p90Cut = 1 - p90DD / Math.max(1e-9, base.maxDD);
  w(`  netR ${f2(mK.net)} vs random-deletion control: only ${(beatNet * 100).toFixed(1)}% of ${CONTROL_DRAWS} draws keep MORE netR (filter beats ${(100 - beatNet * 100).toFixed(1)}%)`);
  w(`  maxDD cut ${f1(ddCut * 100)}% (control p90 cut ${f1(p90Cut * 100)}%)`);
  w(`  day-paired kept-vs-deleted t ${f2(winner.t)} over ${winner.blocks} day blocks`);
  const days = [...new Set(shipped.map((e) => e.day))].sort();
  const splitDay = days[Math.floor(days.length * 0.6)] ?? days[0]!;
  const isM = metrics(keptWinner.filter((e) => e.day < splitDay));
  const oosM = metrics(keptWinner.filter((e) => e.day >= splitDay));
  w(`  IS (${days[0]}..${splitDay}):  n=${isM.n} R/t ${f2(isM.rPerTrade)}  netR ${f2(isM.net)}  maxDD ${f2(isM.maxDD)}`);
  w(`  OOS (${splitDay}..):       n=${oosM.n} R/t ${f2(oosM.rPerTrade)}  netR ${f2(oosM.net)}  maxDD ${f2(oosM.maxDD)}`);
  const verdict =
    beatNet <= 0.05 && winner.t >= 2.5 && isM.rPerTrade > 0 && oosM.rPerTrade > 0
      ? "PASS — arm it in the config panel as a config change"
      : "NULL — do not change the shipped scoring";
  w(`  VERDICT: ${verdict}`);

  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        window: { from: bars[0]!.t, to: bars[bars.length - 1]!.t, obs: bars.length, pairs: rep.seriesSize },
        entrySet: shipped.length,
        buckets: bucketLines,
        cuts: cutRows,
        winner: {
          name: winner.name,
          m: mK,
          control: { draws: CONTROL_DRAWS, shareNetLte: beatNet, p90DD, ddCut, p90Cut, t: winner.t, blocks: winner.blocks },
          is: isM,
          oos: oosM,
          verdict,
        },
      },
      null,
      2,
    ),
  );
  w();
  w(`wrote ${OUT_JSON}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
