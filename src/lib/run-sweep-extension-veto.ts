/**
 * SWEEP × MEANREV INSIGHT — does an overextension veto save the shadow book?
 *
 * Hypothesis from the meanrev lab: ≥X×ATR extensions from EMA20 are momentum,
 * not exhaustion — they keep extending before reverting.
 *
 * If true, a sweep-reclaim signal fired while price is ALREADY deeply extended
 * against its direction is a knife-catch. Test: block
 *   LONG  when close < EMA20 − extMult×ATR(14)   (falling knife)
 *   SHORT when close > EMA20 + extMult×ATR(14)   (vertical rip)
 * across extMult = 1.0 … 3.0, same honest walker as run-sweep-refine-lab.
 *
 * Usage: bun run src/lib/run-sweep-extension-veto.ts [days]
 */

import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number;
  close: number; volume: number; closeTime: number;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const LEV = 50, RISK = 0.025, MAXM = 0.85, START = 150;
const MAKER = 0.02, TAKER = 0.06;
const SLIP = 3 / 10_000, EXIT_SLIP = 5 / 10_000, FUND = 0.0001;
const TP_R = 4;
const DAYS = parseInt(process.argv[2] || "30");
const BOOK = process.argv[3] === "volspike" ? "volspike" : "sweep";
const EXTS = [0 /* off */, 1.0, 1.25, 1.5, 2.0, 2.5];

// ── Volume-spike detector (port of live book 3) ──

function sma(vals: number[], p: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < vals.length; i++) {
    if (i < p - 1) { out.push(NaN); continue; }
    let s = 0;
    for (let j = i - p + 1; j <= i; j++) s += vals[j];
    out.push(s / p);
  }
  return out;
}

function detectVolSpike(k: Kline[]): SSig[] {
  const volumes = k.map((b) => b.volume);
  const volSma = sma(volumes, 20);
  const out: SSig[] = [];
  for (let i = 20; i < k.length; i++) {
    if (isNaN(volSma[i]) || volSma[i] <= 0) continue;
    const bar = k[i];
    if (bar.volume / volSma[i] < 2) continue;
    if (bar.close > bar.open && bar.close > (bar.high + bar.low) / 2) {
      const entry = bar.close, sl = bar.low - 0.001 * bar.low;
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "LONG", entryPrice: entry, slPrice: sl, idx: i });
    } else if (bar.close < bar.open && bar.close < (bar.high + bar.low) / 2) {
      const entry = bar.close, sl = bar.high + 0.001 * bar.high;
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "SHORT", entryPrice: entry, slPrice: sl, idx: i });
    }
  }
  return out;
}

function loadCache(coin: string): Kline[] {
  const prefix = `revsweep-${coin}-15m-`;
  const cands = fs.readdirSync("/tmp").filter((f) => f.startsWith(prefix) && f.endsWith(".json"));
  if (!cands.length) return [];
  cands.sort();
  const raw = JSON.parse(fs.readFileSync(path.join("/tmp", cands[cands.length - 1]), "utf8")) as any[];
  return raw.map((r) => ({
    openTime: r.openTime ?? r.time,
    open: r.open, high: r.high, low: r.low, close: r.close,
    volume: r.volume ?? r.vol ?? 0,
    closeTime: r.closeTime ?? (r.openTime ?? r.time) + 900_000,
  }));
}

// ── EMA / ATR ──

function emaSeries(k: Kline[], p: number): number[] {
  const kE = 2 / (p + 1);
  let e = k[0].close;
  const out = [e];
  for (let i = 1; i < k.length; i++) { e = k[i].close * kE + e * (1 - kE); out.push(e); }
  return out;
}

function atr14(k: Kline[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < k.length; i++) {
    if (i < 14) { out.push(NaN); continue; }
    let s = 0;
    for (let j = i - 13; j <= i; j++) {
      s += Math.max(k[j].high - k[j].low, Math.abs(k[j].high - k[j - 1].close), Math.abs(k[j].low - k[j - 1].close));
    }
    out.push(s / 14);
  }
  return out;
}

// ── Sweep detector v1 (port of live shadow book) ──

type SSig = { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; idx: number };

function detectSweep(k: Kline[]): SSig[] {
  const LB = 3, RIGHT = 3, MAX_AGE = 24;
  const out: SSig[] = [];
  const swingLows: { idx: number; price: number }[] = [];
  const swingHighs: { idx: number; price: number }[] = [];
  for (let i = LB; i < k.length - RIGHT; i++) {
    let isL = true, isH = true;
    for (let j = i - LB; j <= i + RIGHT; j++) {
      if (j === i) continue;
      if (k[j].low <= k[i].low) isL = false;
      if (k[j].high >= k[i].high) isH = false;
    }
    if (isL) swingLows.push({ idx: i, price: k[i].low });
    if (isH) swingHighs.push({ idx: i, price: k[i].high });
  }
  let lastSI = -Infinity;
  for (let i = RIGHT + 1; i < k.length; i++) {
    if (i - lastSI < 12) continue;
    const bar = k[i];
    const recentLows = swingLows.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const l4 = recentLows.slice(-4);
    const sigLow = l4.length ? l4.reduce((m, s) => (s.price < m.price ? s : m), l4[0]) : undefined;
    if (sigLow && bar.low < sigLow.price && bar.close > sigLow.price) {
      const sl = Math.min(bar.low, sigLow.price) * 0.9995;
      const entry = bar.close;
      const rd = entry - sl;
      const rp = rd / entry;
      if (rp > 0.0015 && rp < 0.03) {
        out.push({ type: "LONG", entryPrice: entry, slPrice: sl, idx: i });
        lastSI = i;
        continue;
      }
    }
    const recentHighs = swingHighs.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const h4 = recentHighs.slice(-4);
    const sigHigh = h4.length ? h4.reduce((m, s) => (s.price > m.price ? s : m), h4[0]) : undefined;
    if (sigHigh && bar.high > sigHigh.price && bar.close < sigHigh.price) {
      const sl = Math.max(bar.high, sigHigh.price) * 1.0005;
      const entry = bar.close;
      const rd = sl - entry;
      const rp = rd / entry;
      if (rp > 0.0015 && rp < 0.03) {
        out.push({ type: "SHORT", entryPrice: entry, slPrice: sl, idx: i });
        lastSI = i;
      }
    }
  }
  return out;
}

// ── Honest walker with extension veto ──

function runBook(
  sigsByPair: Map<string, SSig[]>,
  ksByPair: Map<string, Kline[]>,
  extMult: number,
): { trades: { r: number; pnl: number }[]; final: number } {
  const cutoff = Date.now() - DAYS * 86_400_000;
  type S = SSig & { coin: string; time: number; k: Kline[] };
  const all: S[] = [];
  for (const [coin, sigs] of sigsByPair) {
    const k = ksByPair.get(coin)!;
    const ema = emaSeries(k, 20);
    const atr = atr14(k);
    for (const s of sigs) {
      const t = k[s.idx].closeTime;
      if (t < cutoff) continue;
      // Extension veto: 0 = disabled
      if (extMult > 0) {
        const a = atr[s.idx], e = ema[s.idx];
        if (isFinite(a)) {
          const dev = (k[s.idx].close - e) / a;
          if (s.type === "LONG" && dev < -extMult) continue; // falling knife
          if (s.type === "SHORT" && dev > extMult) continue; // vertical rip
        }
      }
      all.push({ ...s, coin, time: t, k });
    }
  }
  all.sort((a, b) => a.time - b.time);

  let bal = START, busy = 0;
  const trades: { r: number; pnl: number }[] = [];
  for (const sig of all) {
    if (sig.time < busy) continue;
    const side = sig.type === "LONG" ? 1 : -1;
    const entry = sig.entryPrice * (1 + side * SLIP);
    const rd = Math.abs(entry - sig.slPrice);
    if (!(rd > 0)) continue;
    let size = (bal * RISK) / rd;
    const maxN = bal * MAXM * LEV;
    if (size * entry > maxN) size = maxN / entry;
    const tp = entry + side * TP_R * rd;

    const future = sig.k.slice(sig.idx + 1);
    if (!future.length) continue;
    let exitP = entry, exitT = sig.time, maker = false, reason = "";
    let n = 0, r = 0;
    for (const bar of future) {
      if (n++ >= 192) { reason = "Timeout"; exitP = bar.close; exitT = bar.closeTime; break; } // 48h
      if (sig.type === "LONG") {
        if (bar.low <= sig.slPrice) { reason = "SL"; exitP = sig.slPrice * (1 - EXIT_SLIP); exitT = bar.closeTime; r = -1; break; }
        if (bar.high >= tp) { reason = "TP"; exitP = tp; exitT = bar.closeTime; r = TP_R; maker = true; break; }
      } else {
        if (bar.high >= sig.slPrice) { reason = "SL"; exitP = sig.slPrice * (1 + EXIT_SLIP); exitT = bar.closeTime; r = -1; break; }
        if (bar.low <= tp) { reason = "TP"; exitP = tp; exitT = bar.closeTime; r = TP_R; maker = true; break; }
      }
    }
    if (!reason) { const last = future[future.length - 1]; exitP = last.close; exitT = last.closeTime; reason = "EOW"; }
    if (r === 0 && reason !== "TP") r = ((exitP - entry) * side) / rd;

    const notional = entry * size;
    const fees = notional * ((TAKER + (maker ? MAKER : TAKER)) / 100);
    const funding = Math.floor((exitT - sig.time) / (8 * 3_600_000)) * FUND * notional;
    const pnl = ((exitP - entry) * size * side) - fees - funding;
    trades.push({ r, pnl });
    bal += pnl;
    busy = exitT;
    if (bal <= 0) break;
  }
  return { trades, final: Math.max(0, bal) };
}

function stats(trades: { r: number; pnl: number }[]) {
  if (!trades.length) return "no trades";
  let w = 0, gw = 0, gl = 0, tr = 0;
  for (const t of trades) {
    if (t.pnl > 0) { w++; gw += t.pnl; } else gl += Math.abs(t.pnl);
    tr += t.r;
  }
  return `${String(trades.length).padStart(3)}t | WR ${((w / trades.length) * 100).toFixed(0).padStart(3)}% | PF ${(gw / Math.max(0.01, gl)).toFixed(2)} | avgR ${(tr / trades.length).toFixed(2)}`;
}

// ── Main ──

console.log(`╔════════════════════════════════════════════════════════╗`);
console.log(`║  ${BOOK === "volspike" ? "VOLUME-SPIKE" : "SHADOW/SWEEP"} BOOK + OVEREXTENSION VETO — ${DAYS}d       ║`);
console.log(`╚════════════════════════════════════════════════════════╝`);

const ks15 = new Map<string, Kline[]>();
for (const c of PAIRS) { const k = loadCache(c); if (k.length > 100) ks15.set(c, k); }
if (!ks15.size) { console.error("No cached data in /tmp"); process.exit(1); }

const rawByPair = new Map<string, SSig[]>();
for (const [c, k] of ks15) rawByPair.set(c, BOOK === "volspike" ? detectVolSpike(k) : detectSweep(k));

for (const ext of EXTS) {
  const label = ext === 0 ? "OFF (live behavior)" : `${ext.toFixed(2)}×ATR veto`;
  const res = runBook(rawByPair, ks15, ext);
  console.log(`veto ${label.padEnd(22)} ${stats(res.trades)} | ret ${(((res.final - START) / START) * 100).toFixed(1).padStart(7)}% → $${res.final.toFixed(0)}`);
}
