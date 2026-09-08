/**
 * HTF DIVERGENCE LAB — which pair, which indicator, and does divergence
 * actually precede reversals on 4H?
 *
 * Reads the cached MEXC Hour4 klines in /tmp (mexc-{COIN}_USDT-Hour4-*.json,
 * ~193 days per file) and measures, per pair and per divergence kind:
 *   - RSI(14) divergence   (price HH + RSI LH at the top, LL + HL at bottom)
 *   - OBV divergence       (same price pivots, OBV disagrees)
 *   - CMF(20) divergence   (same price pivots, CMF disagrees)
 *   - A/D line divergence  (same price pivots, A/D disagrees)
 *
 * Forward metric: 8 x 4H bars (32h) after the divergence is CONFIRMED
 * (pivot + right confirmation). A "good" bearish divergence means price
 * trades LOWER after it; a good bullish divergence means HIGHER.
 *
 * Usage: bun run src/lib/run-divergence-lab.ts [tf=4h|1h] [lookBars=8]
 */

import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number;
  close: number; volume: number; closeTime: number; quoteVolume?: number;
};

const TF = (process.argv[2] ?? "4h") as "4h" | "1h";
const FWD_BARS = parseInt(process.argv[3] ?? "8", 10);

const PIVOT_L = 2; // bars each side for a pivot
const PIVOT_R = 2;
const MIN_PIVOT_SEP = 3; // min bars between two pivots of the same kind

// ── Loaders ──

function loadCacheFiles(tf: "4h" | "1h"): Map<string, Kline[]> {
  const out = new Map<string, Kline[]>();
  const pat = tf === "4h" ? /^mexc-([A-Z0-9]+)_USDT-Hour4-(\d+)\.json$/ : /^htf1h-([A-Z0-9]+)\.json$/;
  const best = new Map<string, { bars: number; file: string }>();
  for (const f of fs.readdirSync("/tmp")) {
    const m = f.match(pat);
    if (!m) continue;
    const coin = m[1];
    const bars = parseInt(m[2] ?? "0", 10);
    const cur = best.get(coin);
    if (!cur || bars > cur.bars) best.set(coin, { bars, file: f });
  }
  for (const [coin, { file }] of best) {
    const raw = JSON.parse(fs.readFileSync(path.join("/tmp", file), "utf8")) as any[];
    if (raw.length < 100) continue;
    out.set(coin, raw.map((r) => ({
      openTime: r.openTime, open: r.open, high: r.high, low: r.low,
      close: r.close, volume: r.volume ?? r.vol ?? 0,
      closeTime: r.closeTime ?? (r.openTime + (TF === "4h" ? 14_400_000 : 3_600_000)),
      quoteVolume: r.quoteVolume ?? r.amount ?? 0,
    })));
  }
  return out;
}

// ── Indicators ──

function rsi(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgG = gain / period, avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(d, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

function obv(k: Kline[]): number[] {
  const out: number[] = new Array(k.length).fill(0);
  for (let i = 1; i < k.length; i++) {
    const d = k[i].close - k[i - 1].close;
    out[i] = out[i - 1] + (d > 0 ? k[i].volume : d < 0 ? -k[i].volume : 0);
  }
  return out;
}

function cmf(k: Kline[], period = 20): number[] {
  const out: number[] = new Array(k.length).fill(NaN);
  for (let i = period - 1; i < k.length; i++) {
    let mfv = 0, vol = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const hl = k[j].high - k[j].low;
      const m = hl > 0 ? ((k[j].close - k[j].low) - (k[j].high - k[j].close)) / hl : 0;
      mfv += m * k[j].volume;
      vol += k[j].volume;
    }
    out[i] = vol > 0 ? mfv / vol : 0;
  }
  return out;
}

function adLine(k: Kline[]): number[] {
  const out: number[] = new Array(k.length).fill(0);
  for (let i = 0; i < k.length; i++) {
    const hl = k[i].high - k[i].low;
    if (hl <= 0) { out[i] = i > 0 ? out[i - 1] : 0; continue; }
    const m = ((k[i].close - k[i].low) - (k[i].high - k[i].close)) / hl;
    const ad = k[i].volume * m;
    out[i] = (i > 0 ? out[i - 1] : 0) + ad;
  }
  return out;
}

// ── Pivots + divergence ──

type Pivot = { idx: number; price: number };

function findPivots(k: Kline[]): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [], lows: Pivot[] = [];
  for (let i = PIVOT_L; i < k.length - PIVOT_R; i++) {
    let isH = true, isL = true;
    for (let j = i - PIVOT_L; j <= i + PIVOT_R; j++) {
      if (j === i) continue;
      if (k[j].high >= k[i].high) isH = false;
      if (k[j].low <= k[i].low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: k[i].high });
    if (isL) lows.push({ idx: i, price: k[i].low });
  }
  return { highs, lows };
}

type Div = { fireIdx: number; strength: number; priorPivot: Pivot; pivot: Pivot };

function findDivergenceSafe(
  pivots: Pivot[], series: number[], mode: "bearish" | "bullish", len: number,
): Div[] {
  const out: Div[] = [];
  for (let i = 1; i < pivots.length; i++) {
    const prior = pivots[i - 1], cur = pivots[i];
    if (cur.idx - prior.idx < MIN_PIVOT_SEP) continue;
    const pv = series[prior.idx], cv = series[cur.idx];
    if (!Number.isFinite(pv) || !Number.isFinite(cv)) continue;
    const priceAgrees = mode === "bearish"
      ? cur.price > prior.price
      : cur.price < prior.price;
    const seriesAgrees = mode === "bearish"
      ? cv < pv
      : cv > pv;
    if (!priceAgrees || !seriesAgrees) continue;
    const fireIdx = cur.idx + PIVOT_R;
    if (fireIdx >= len) continue;
    const strength = mode === "bearish" ? (pv - cv) : (cv - pv);
    out.push({ fireIdx, strength, priorPivot: prior, pivot: cur });
  }
  return out;
}

// ── Forward stats ──

type KindStats = {
  kind: string; mode: string;
  n: number; hit: number; avgFwdPct: number; medianFwdPct: number;
  winR: number; // % of divs followed by a >0.5R move in the expected direction (rough)
};

function forwardStats(
  divs: Div[], k: Kline[], fwd: number, dir: 1 | -1, rAt: number,
): KindStats {
  const rets: number[] = [];
  let hit = 0;
  for (const d of divs) {
    const f = d.fireIdx;
    const end = f + fwd;
    if (end >= k.length) continue;
    const r = (k[end].close - k[f].close) / k[f].close;
    rets.push(r);
    if (dir * r > 0) hit++;
  }
  if (!rets.length) return { kind: "?", mode: dir > 0 ? "bull" : "bear", n: 0, hit: 0, avgFwdPct: 0, medianFwdPct: 0, winR: 0 };
  rets.sort((a, b) => a - b);
  const avg = rets.reduce((s, x) => s + x, 0) / rets.length;
  const med = rets[Math.floor(rets.length / 2)];
  return {
    kind: "?", mode: dir > 0 ? "bull" : "bear", n: rets.length,
    hit: (hit / rets.length) * 100,
    avgFwdPct: avg * 100,
    medianFwdPct: med * 100,
    winR: (hit / rets.length) * 100,
  };
}

// ── Main ──

const cache = loadCacheFiles(TF);
if (!cache.size) { console.error(`No ${TF} cache files found in /tmp`); process.exit(1); }

const KINDS: { name: string; series: (k: Kline[]) => number[] }[] = [
  { name: "RSI", series: (k) => rsi(k.map((c) => c.close), 14) },
  { name: "OBV", series: obv },
  { name: "CMF", series: (k) => cmf(k, 20) },
  { name: "AD", series: adLine },
];

console.log(`═══════════════════════════════════════════════════════════════`);
console.log(`  HTF DIVERGENCE LAB — ${TF} candles · forward ${FWD_BARS} bars (${FWD_BARS * (TF === "4h" ? 4 : 1)}h)`);
console.log(`  Pivots L${PIVOT_L}/R${PIVOT_R} · min sep ${MIN_PIVOT_SEP} · closed-candle confirmation`);
console.log(`═══════════════════════════════════════════════════════════════`);

for (const kind of KINDS) {
  console.log(`\n── ${kind.name} DIVERGENCE (expected-direction hit % + avg fwd %) ──`);
  const rows: { coin: string; mode: string; n: number; hit: number; avg: number }[] = [];
  for (const [coin, k] of cache) {
    const { highs, lows } = findPivots(k);
    const ser = kind.series(k);
    const len = k.length;
    const bear = findDivergenceSafe(highs, ser, "bearish", len);
    const bull = findDivergenceSafe(lows, ser, "bullish", len);
    const sBear = forwardStats(bear, k, FWD_BARS, -1, 0);
    const sBull = forwardStats(bull, k, FWD_BARS, 1, 0);
    for (const [mode, s] of [["BEAR", sBear], ["BULL", sBull]] as const) {
      if (s.n >= 5) rows.push({ coin, mode, n: s.n, hit: s.hit, avg: s.avgFwdPct });
    }
  }
  rows.sort((a, b) => b.hit - a.hit);
  for (const r of rows) {
    const good = r.avg > 0 ? "▲" : r.avg < 0 ? "▼" : "=";
    console.log(`  ${r.coin.padEnd(9)} ${r.mode.padEnd(5)} n=${String(r.n).padStart(3)}  hit ${r.hit.toFixed(0).padStart(3)}%  avg fwd ${good}${Math.abs(r.avg).toFixed(2).padStart(6)}%`);
  }
}

// ── RSI per-pair summary (the headline answer) ──
console.log(`\n══ RSI DIVERGENCE — BEST / WORST PAIRS ══`);
const rsiRows: { coin: string; bearN: number; bearHit: number; bullN: number; bullHit: number; score: number }[] = [];
for (const [coin, k] of cache) {
  const { highs, lows } = findPivots(k);
  const ser = rsi(k.map((c) => c.close), 14);
  const len = k.length;    const sBear = forwardStats(findDivergenceSafe(highs, ser, "bearish", len), k, FWD_BARS, -1, 0);
    const sBull = forwardStats(findDivergenceSafe(lows, ser, "bullish", len), k, FWD_BARS, 1, 0);
    // Score = combined hit% minus 50% (random), weighted by signal count.
    const score = (sBear.hit - 50) * Math.min(1, sBear.n / 30) + (sBull.hit - 50) * Math.min(1, sBull.n / 30);
  rsiRows.push({ coin, bearN: sBear.n, bearHit: sBear.hit, bullN: sBull.n, bullHit: sBull.hit, score });
}
rsiRows.sort((a, b) => b.score - a.score);
console.log(`  ${"COIN".padEnd(9)} ${"bear n".padStart(6)} ${"bear hit%".padStart(9)} ${"bull n".padStart(7)} ${"bull hit%".padStart(9)} ${"score".padStart(7)}`);
for (const r of rsiRows) {
  console.log(`  ${r.coin.padEnd(9)} ${String(r.bearN).padStart(6)} ${r.bearHit.toFixed(0).padStart(9)} ${String(r.bullN).padStart(7)} ${r.bullHit.toFixed(0).padStart(9)} ${r.score.toFixed(1).padStart(7)}`);
}
console.log(`\n  Score = (bearHit-50)·nNorm + (bullHit-50)·nNorm — positive means divergence precedes reversals.`);