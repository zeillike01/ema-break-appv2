#!/usr/bin/env bun
/**
 * EMA SHAPE LAB — what do EMA 7 / EMA 30 actually DO at 15m in the window we
 * just decided to keep vs the window we decided to block, and is any of it
 * worth a place in the score?
 *
 *   (cat paper.jsonl live.jsonl) | bun run src/lib/run-ema-shape-lab.ts
 *
 * WHY IT EXISTS. The score already contains the EMA 7/30 relationship — and it
 * is the single largest term in it:
 *
 *     EMA7 > EMA30            → longScore += 16   (else −10)
 *     emaGapPct > 0.02%       → longScore += 6    (gapThreshold)
 *     longTrendGate           → LONG hard-blocked unless EMA7 > EMA30 strictly
 *
 * against minScore 8 and minGap 2. So alignment is worth 22 of ~8 needed — but
 * the SEPARATION bonus fires at 0.02%, which means a 0.021% gap and a 1.5% gap
 * score IDENTICALLY, and the hard gate is a strict crossing with no notion of
 * how decisive that crossing is. Whether the SHAPE of the 7/30 pair (how far
 * apart, how fast the slow leg is moving, how long since the cross, separation
 * relative to ATR) carries information the binary terms throw away is a
 * measurable question, and this measures it on the books' own trades.
 *
 * It answers three things:
 *   1. BEHAVIOUR — the distribution of each feature by session, so "what is the
 *      7/30 pair doing at 13–17Z vs at 17–13Z" has a number, not an impression.
 *   2. PREDICTION — does the feature order the book's own R? (quintiles + rank
 *      correlation, LONG only, since nothing in either book is short.)
 *   3. COUNTERFACTUAL — a tightening gate on the best feature, replayed over the
 *      recorded book the same way the portfolio/session labs replay theirs.
 *
 * WHAT IT IS NOT. A graded SCORE term (rather than a gate) changes which
 * candidates qualify at all, and the recorded book contains only the trades that
 * already qualified — no near-misses to promote. So a score change still has to
 * clear the 6-month A/B in backtest.ts before it ships; this lab can only tell
 * you whether the signal is there to chase.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fetchKlines } from "./mexc/mexcFetchers";

const TMP = "/tmp/ema-shape-klines";
const BARS = 900; // 15m × 900 ≈ 9.4 days, covers the whole record + EMA warmup
const MAX_CONCURRENT = 5;
const EMA_FAST = 7;
const EMA_SLOW = 30;
const SLOPE_LOOKBACK = 4; // 15m × 4 = 1h
const SHOULDER = new Set(["ldn-ny"]); // the blocked bucket: 13:00–16:59Z

interface Bar { openTime: number; close: number }
interface Row {
  src: "paper" | "live";
  coin: string;
  type: string;
  signalTime: number;
  entryTime: number;
  realizedR: number;
  session?: string;
  atrPct?: number;
}

/** Wilder-free simple EMA, seeded on the first close — same recusion the engine uses. */
function emaSeries(closes: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = closes[0] ?? 0;
  for (let i = 0; i < closes.length; i++) {
    prev = i === 0 ? closes[0] : closes[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

interface Feat {
  gapPct: number;
  gapAtr: number;
  slowSlopePct: number;
  fastSlopePct: number;
  barsSinceCross: number;
  stretchPct: number;
  aligned: boolean;
}

/** Features at the closed bar that produced the signal. */
function featuresAt(bars: Bar[], e7: number[], e30: number[], sigMs: number, atrPct: number): Feat | null {
  let i = -1;
  for (let j = bars.length - 1; j >= 0; j--) {
    if (bars[j].openTime <= sigMs) { i = j; break; }
  }
  if (i < EMA_SLOW + SLOPE_LOOKBACK + 5) return null;
  const e7v = e7[i], e30v = e30[i];
  if (!(e30v > 0)) return null;
  const gapPct = ((e7v - e30v) / e30v) * 100;
  const j = i - SLOPE_LOOKBACK;
  const slowSlopePct = ((e30v - e30[j]) / e30[j]) * 100;
  const fastSlopePct = ((e7v - e7[j]) / e7[j]) * 100;
  let barsSinceCross = 999;
  for (let k = i; k > EMA_SLOW; k--) {
    const s = Math.sign(e7[k] - e30[k]);
    const sPrev = Math.sign(e7[k - 1] - e30[k - 1]);
    if (s !== sPrev) { barsSinceCross = i - k; break; }
  }
  const close = bars[i].close;
  return {
    gapPct,
    // atrPctAtEntry is stored in PERCENT (15m ATR ≈ 1% of price, median 0.97% on
    // paper / 1.17% on live), so this divides percent by percent.
    gapAtr: atrPct > 0 ? Math.abs(gapPct) / atrPct : NaN,
    slowSlopePct,
    fastSlopePct,
    barsSinceCross,
    stretchPct: ((close - e7v) / e7v) * 100,
    aligned: e7v > e30v,
  };
}

function readStdin(): string {
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}

function parseRows(raw: string): Row[] {
  const out: Row[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let t: any;
    try { t = JSON.parse(line); } catch { continue; }
    if (t.status !== "closed") continue;
    const r = t.realizedR;
    if (typeof r !== "number" || !Number.isFinite(r)) continue;
    const isPaper = t.book === "layer2";
    if (!isPaper && t.book !== undefined) continue;
    const sig = typeof t.signalTime === "number" ? t.signalTime : t.entryTime;
    if (typeof sig !== "number") continue;
    out.push({
      src: isPaper ? "paper" : "live",
      coin: t.coin,
      type: (t.type ?? "LONG").toUpperCase(),
      signalTime: sig,
      entryTime: t.entryTime,
      realizedR: r,
      session: t.session,
      atrPct: typeof t.atrPctAtEntry === "number" ? t.atrPctAtEntry : undefined,
    });
  }
  return out;
}

// ── fetch series (cached on disk so re-runs are free) ──

async function seriesFor(coin: string): Promise<Bar[] | null> {
  const f = path.join(TMP, `${coin}-15m.json`);
  if (fs.existsSync(f)) {
    try { return JSON.parse(fs.readFileSync(f, "utf8")) as Bar[]; } catch { /* refetch */ }
  }
  try {
    const ks = await fetchKlines(coin, "15m", BARS);
    const bars: Bar[] = ks.map((k: any) => ({ openTime: k.openTime, close: k.close }))
      .filter((b) => Number.isFinite(b.close) && b.close > 0);
    if (bars.length < EMA_SLOW + SLOPE_LOOKBACK + 10) return null;
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(bars));
    return bars;
  } catch {
    return null;
  }
}

async function withConcurrency<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

// ── stats helpers ──

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
function spearman(xs: number[], ys: number[]): number {
  const rank = (a: number[]) => {
    const idx = a.map((v, i) => [v, i] as const).sort((p, q) => p[0] - q[0]);
    const r = new Array(a.length).fill(0);
    idx.forEach(([, i], k) => { r[i] = k; });
    return r;
  };
  const rx = rank(xs), ry = rank(ys);
  const n = xs.length;
  const mx = mean(rx), my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : NaN;
}
/** Two-sided permutation p for "these values are shifted", 20k shuffles. */
function permP(mask: boolean[], vals: number[], iters = 20000): number {
  const a = vals.filter((_, i) => mask[i]);
  const b = vals.filter((_, i) => !mask[i]);
  if (a.length < 3 || b.length < 3) return NaN;
  const obs = Math.abs(mean(a) - mean(b));
  const idx = vals.map((_, i) => i);
  let ge = 0;
  for (let it = 0; it < iters; it++) {
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    let sa = 0, na = 0, sb = 0, nb = 0;
    for (let i = 0; i < idx.length; i++) {
      if (mask[i]) { sa += vals[idx[i]]; na++; } else { sb += vals[idx[i]]; nb++; }
    }
    if (Math.abs(sa / na - sb / nb) >= obs) ge++;
  }
  return (ge + 1) / (iters + 1);
}

// ── main ──

const raw = readStdin();
if (!raw.trim()) {
  console.error("usage: (cat paper.jsonl live.jsonl) | bun run src/lib/run-ema-shape-lab.ts");
  process.exit(1);
}
const rows = parseRows(raw).filter((r) => r.type === "LONG");
if (!rows.length) {
  console.error("no closed LONG rows on stdin");
  process.exit(1);
}
const coins = [...new Set(rows.map((r) => r.coin))].sort();
console.log(`EMA SHAPE LAB — ${rows.length} closed LONG trades across ${coins.length} coins`);
console.log(`fetching 15m series (${BARS} bars each, cached in ${TMP})…`);

const series = await withConcurrency(coins, MAX_CONCURRENT, seriesFor);
const byCoin = new Map<string, Bar[]>();
coins.forEach((c, i) => { if (series[i]) byCoin.set(c, series[i]!); });
console.log(`series ok for ${byCoin.size}/${coins.length} coins`);

// join
interface Joined extends Row { f: Feat }
const joined: Joined[] = [];
let skipped = 0;
for (const r of rows) {
  const bars = byCoin.get(r.coin);
  if (!bars) { skipped++; continue; }
  const closes = bars.map((b) => b.close);
  const f = featuresAt(bars, emaSeries(closes, EMA_FAST), emaSeries(closes, EMA_SLOW), r.signalTime, r.atrPct ?? 0);
  if (!f) { skipped++; continue; }
  joined.push({ ...r, f });
}
console.log(`joined ${joined.length} trades (${skipped} skipped: no series / short history)`);

const isShoulder = (r: Joined) => (r.session ? r.session === "ldn-ny" : SHOULDER.has(r.session ?? ""));
const shoulder = joined.filter(isShoulder);
const kept = joined.filter((r) => !isShoulder(r));

// 1. behaviour by window
console.log("\n=== 1. WHAT EMA 7/30 ARE DOING, BY WINDOW (15m, LONG entries only) ===");
const FEATS: { key: keyof Feat; label: string; fmt: (v: number) => string }[] = [
  { key: "gapPct", label: "gap EMA7−EMA30 (% of EMA30)", fmt: (v) => v.toFixed(3) + "%" },
  { key: "gapAtr", label: "|gap| ÷ ATR (vol-normalised)", fmt: (v) => v.toFixed(2) + "×" },
  { key: "slowSlopePct", label: "EMA30 slope, 1h (%)", fmt: (v) => v.toFixed(3) + "%" },
  { key: "fastSlopePct", label: "EMA7 slope, 1h (%)", fmt: (v) => v.toFixed(3) + "%" },
  { key: "barsSinceCross", label: "bars since 7/30 cross", fmt: (v) => v.toFixed(0) },
  { key: "stretchPct", label: "close vs EMA7 (%)", fmt: (v) => v.toFixed(3) + "%" },
];
function describe(label: string, g: Joined[], key: keyof Feat) {
  const v = g.map((r) => r.f[key] as number).filter((x) => Number.isFinite(x));
  return { label, n: g.length, mean: mean(v), median: median(v), p10: quantile(v, 0.1), p90: quantile(v, 0.9) };
}
function quantile(v: number[], q: number) {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
console.log("feature                        keep 17:00–12:59Z (n=" + kept.length + ")        block 13:00–16:59Z (n=" + shoulder.length + ")");
for (const { key, label, fmt } of FEATS) {
  const a = describe("", kept, key), b = describe("", shoulder, key);
  const p = permP(joined.map(isShoulder), joined.map((r) => r.f[key] as number).map((x) => (Number.isFinite(x) ? x : 0)));
  console.log(
    "  " + label.padEnd(30) +
    "med " + fmt(a.median).padStart(8) + "  IQR " + fmt(a.p10).padStart(8) + "–" + fmt(a.p90).padStart(8) +
    "   med " + fmt(b.median).padStart(8) + "  IQR " + fmt(b.p10).padStart(8) + "–" + fmt(b.p90).padStart(8) +
    "   perm p " + (Number.isFinite(p) ? p.toFixed(3) : "n/a"),
  );
}
console.log(
  "  alignment (EMA7 > EMA30):  keep " +
  (100 * kept.filter((r) => r.f.aligned).length / Math.max(1, kept.length)).toFixed(1) + "%" +
  "   block " + (100 * shoulder.filter((r) => r.f.aligned).length / Math.max(1, shoulder.length)).toFixed(1) + "%",
);
// outcome by window, for reference
const stat = (g: Joined[]) => {
  const R = g.map((r) => r.realizedR);
  const w = g.filter((r) => r.realizedR > 0).length;
  return { n: g.length, wr: g.length ? w / g.length : 0, net: R.reduce((s, x) => s + x, 0), avg: mean(R) };
};
const sk = stat(kept), ss = stat(shoulder);
console.log(
  "  outcome:                   keep  n=" + sk.n + " WR " + (100 * sk.wr).toFixed(1) + "% netR " + sk.net.toFixed(1) + " avgR " + sk.avg.toFixed(3) +
  "   block n=" + ss.n + " WR " + (100 * ss.wr).toFixed(1) + "% netR " + ss.net.toFixed(1) + " avgR " + ss.avg.toFixed(3),
);

// 2. predictive value
console.log("\n=== 2. DOES THE SHAPE ORDER THE BOOK'S OWN R? (LONG, all windows) ===");
console.log("feature                        Spearman vs R   Q1 avgR   Q2      Q3      Q4      Q5");
const scored: { key: keyof Feat; label: string; rho: number }[] = [];
for (const { key, label } of FEATS) {
  const usable = joined.filter((r) => Number.isFinite(r.f[key] as number));
  if (usable.length < 40) continue;
  const xs = usable.map((r) => r.f[key] as number);
  const ys = usable.map((r) => r.realizedR);
  const rho = spearman(xs, ys);
  const order = xs.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const q = 5, size = Math.floor(order.length / q);
  const buckets: number[] = [];
  for (let b = 0; b < q; b++) {
    const sl = order.slice(b * size, b === q - 1 ? order.length : (b + 1) * size);
    buckets.push(mean(sl.map(([, i]) => ys[i])));
  }
  scored.push({ key, label, rho });
  console.log("  " + label.padEnd(30) + rho.toFixed(3).padStart(10) + "   " + buckets.map((v) => v.toFixed(3).padStart(7)).join(" "));
}
scored.sort((a, b) => Math.abs(b.rho) - Math.abs(a.rho));
const best = scored[0];

// 3. counterfactual gate on the best feature
if (best) {
  console.log(`\n=== 3. COUNTERFACTUAL: require ${best.label} >= threshold (book as recorded) ===`);
  const usable = joined.filter((r) => Number.isFinite(r.f[best.key] as number));
  const vals = usable.map((r) => r.f[best.key] as number);
  const cuts = [quantile(vals, 0.1), quantile(vals, 0.2), quantile(vals, 0.3), quantile(vals, 0.5), quantile(vals, 0.7)];
  console.log("threshold        n   dropped    WR    netR    avgR");
  const baseR = usable.reduce((s, r) => s + r.realizedR, 0);
  const baseW = usable.filter((r) => r.realizedR > 0).length;
  console.log(
    "  (as booked)   " + String(usable.length).padStart(4) + "        —  " +
    (100 * baseW / usable.length).toFixed(1).padStart(5) + "%  " + baseR.toFixed(1).padStart(7) + "  " + mean(usable.map((r) => r.realizedR)).toFixed(3).padStart(7),
  );
  for (const c of cuts) {
    const g = usable.filter((r) => (r.f[best.key] as number) >= c);
    if (!g.length) continue;
    const R = g.map((r) => r.realizedR);
    const w = g.filter((r) => r.realizedR > 0).length;
    console.log(
      "  >= " + c.toFixed(3).padStart(9) + "  " + String(g.length).padStart(4) + "  " + String(usable.length - g.length).padStart(7) + "  " +
      (100 * w / g.length).toFixed(1).padStart(5) + "%  " + R.reduce((s, x) => s + x, 0).toFixed(1).padStart(7) + "  " + mean(R).toFixed(3).padStart(7),
    );
  }
  console.log("\n  Same gate, split by window (does it still work where we kept trading?):");
  for (const [name, g] of [["keep 17:00–12:59Z", kept], ["block 13:00–16:59Z", shoulder]] as const) {
    const u = g.filter((r) => Number.isFinite(r.f[best.key] as number));
    if (u.length < 10) { console.log("  " + name.padEnd(20) + " n too small (" + u.length + ")"); continue; }
    const c = quantile(u.map((r) => r.f[best.key] as number), 0.3);
    const cut = u.filter((r) => (r.f[best.key] as number) >= c);
    const R = cut.map((r) => r.realizedR);
    console.log(
      "  " + name.padEnd(20) + "n=" + String(u.length).padStart(3) + " → gate at " + c.toFixed(3).padStart(8) +
      " keeps " + String(cut.length).padStart(3) + "  avgR " + mean(u.map((r) => r.realizedR)).toFixed(3).padStart(7) +
      " → " + mean(R).toFixed(3).padStart(7),
    );
  }
}
// 4. the one feature with signal is ALREADY in the scoring system — pointing the other way
{
  const sf = joined.filter((r) => Number.isFinite(r.f.stretchPct));
  console.log("\n=== 4. 'close vs EMA7' — the only feature with any order — vs the EXISTING veto ===");
  console.log("   The engine ALREADY limits this: a LONG whose close sits more than cfg.maxEmaStretchPct");
  console.log("   (1.5%) above EMA7 is vetoed as 'the bot chased the breakout'. So every trade below is a");
  console.log("   SURVIVOR of that veto, and the region above 1.5% is unobservable in this book.\n");
  const vals = sf.map((r) => r.f.stretchPct);
  const order = vals.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  console.log("decile   range                     n    WR     avgR");
  for (let d = 0; d < 10; d++) {
    const sl = order.slice(Math.floor(d * order.length / 10), Math.floor((d + 1) * order.length / 10));
    if (!sl.length) continue;
    const rs = sl.map(([, i]) => sf[i].realizedR);
    const w = rs.filter((x) => x > 0).length;
    console.log(
      "  D" + String(d + 1).padStart(2) + "    " +
      (sl[0][0].toFixed(3) + "% … " + sl[sl.length - 1][0].toFixed(3) + "%").padEnd(22) +
      String(sl.length).padStart(4) + "  " + (100 * w / sl.length).toFixed(0).padStart(4) + "%  " + mean(rs).toFixed(3).padStart(7),
    );
  }
  for (const lo of [0.75, 1.0, 1.25]) {
    const band = sf.filter((r) => r.f.stretchPct >= lo);
    if (!band.length) continue;
    const rs = band.map((r) => r.realizedR);
    const w = rs.filter((x) => x > 0).length;
    console.log(
      "  >= " + lo.toFixed(2) + "% (just under the veto):  n=" + String(band.length).padStart(3) +
      "  WR " + (100 * w / band.length).toFixed(0).padStart(3) + "%  avgR " + mean(rs).toFixed(3),
    );
  }
  const vetoed = 1.5;
  console.log(
    "\n   Nothing in this book sits above " + vetoed.toFixed(2) + "% (the veto guarantees it), so this\n" +
    "   lab CANNOT say whether the veto is right — only that inside the surviving range the ordering\n" +
    "   runs the opposite way to the veto's premise. That is a maxEmaStretchPct SWEEP on the 6-month\n" +
    "   harness (backtest.ts), not a new score term.",
  );
}

// 5. the one candidate: a stretch FLOOR (the score has an upper guard only)
{
  const sf = joined.filter((r) => Number.isFinite(r.f.stretchPct));
  console.log("\n=== 5. STRETCH FLOOR — the candidate the score does NOT have ===");
  console.log("   The score caps stretch from above (maxEmaStretchPct 1.5%, anti-chase) but has NO floor:");
  console.log("   a LONG can be entered with price well BELOW EMA7 as long as EMA7 > EMA30 holds.\n");
  const live = sf.filter((r) => r.src === "live");
  const rows5: [string, Joined[]][] = [
    ["pooled", sf],
    ["paper only", sf.filter((r) => r.src === "paper")],
    ["LIVE only", live],
    ["keep 17:00–12:59Z", sf.filter((r) => !isShoulder(r))],
    ["block 13:00–16:59Z", sf.filter(isShoulder)],
  ];
  const THRESH = [-0.75, -0.5, -0.25, 0, 0.25];
  console.log("  set               cut        n   dropped    WR    netR    avgR    ΔavgR");
  for (const [name, g] of rows5) {
    if (g.length < 10) continue;
    const baseAvg = mean(g.map((r) => r.realizedR));
    const baseNet = g.reduce((s, r) => s + r.realizedR, 0);
    console.log(
      "  " + name.padEnd(18) + "(as booked)" + String(g.length).padStart(5) + "         —  " +
      (100 * g.filter((r) => r.realizedR > 0).length / g.length).toFixed(1).padStart(5) + "%  " +
      baseNet.toFixed(1).padStart(7) + "  " + baseAvg.toFixed(3).padStart(7),
    );
    for (const th of THRESH) {
      const k = g.filter((r) => r.f.stretchPct >= th);
      if (!k.length) continue;
      const rs = k.map((r) => r.realizedR);
      const a = mean(rs);
      console.log(
        "  " + "".padEnd(18) + ">= " + th.toFixed(2).padStart(5) + "%  " + String(k.length).padStart(5) + "  " +
        String(g.length - k.length).padStart(7) + "  " + (100 * rs.filter((x) => x > 0).length / k.length).toFixed(1).padStart(5) + "%  " +
        rs.reduce((s, x) => s + x, 0).toFixed(1).padStart(7) + "  " + a.toFixed(3).padStart(7) +
        "  " + (a - baseAvg >= 0 ? "+" : "") + (a - baseAvg).toFixed(3),
      );
    }
  }
  // guard: is the floor just an ATR / alignment proxy?
  const withAtr = sf.filter((r) => typeof r.atrPct === "number" && r.atrPct > 0);
  if (withAtr.length > 40) {
    console.log(
      "\n  guard — is stretch proxying for something already scored?\n" +
      "    Spearman(stretch, ATR% at entry) = " + spearman(withAtr.map((r) => r.f.stretchPct), withAtr.map((r) => r.atrPct!)).toFixed(3) +
      "\n    Spearman(stretch, |gap|/ATR)     = " + spearman(withAtr.map((r) => r.f.stretchPct), withAtr.map((r) => r.f.gapAtr)).toFixed(3) +
      "\n    → a high reading means the floor is a re-labelled ATR or gap filter, which the score already carries.",
    );
  }
}

console.log(
  "\nCaveats that bound this: the joins are at the SIGNAL bar from freshly fetched series,\n" +
  "not the engine's stored EMA values, so small offsets are expected; both books are 100%\n" +
  "LONG so every number is a long-side read; and a graded SCORE term needs the 6-month A/B\n" +
  "in backtest.ts, because the recorded book has no near-misses to promote.\n",
);
