/**
 * VOLUME CONFLUENCE TEST — can the volume-spike book's edge transfer?
 *
 * Reverse of the veto test: instead of meanrev filtering others, require
 * the signal bar's volume to be ≥ X× its 20-bar SMA (volume confirmation)
 * on the two struggling books:
 *   SWEEP  (book 2): wick sweep + reclaim
 *   RETEST (book 4): break → pullback touch → rejection close
 *
 * If WR/PF rises with the volume gate without killing trade count,
 * volume confirmation is transferable confluence.
 *
 * Usage: bun run src/lib/run-volume-confluence.ts [days]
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
const DAYS = parseInt(process.argv[2] || "30");
const VOL_GATES = [0 /* off */, 1.3, 1.6, 2.0];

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

// ── Sweep detector v1 (same as live shadow book) ──

type Sig = { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; idx: number };

function detectSweep(k: Kline[]): Sig[] {
  const LB = 3, RIGHT = 3, MAX_AGE = 24;
  const out: Sig[] = [];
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
    const l4 = swingLows.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT).slice(-4);
    const sigLow = l4.length ? l4.reduce((m, s) => (s.price < m.price ? s : m), l4[0]) : undefined;
    if (sigLow && bar.low < sigLow.price && bar.close > sigLow.price) {
      const sl = Math.min(bar.low, sigLow.price) * 0.9995;
      const rd = bar.close - sl;
      const rp = rd / bar.close;
      if (rp > 0.0015 && rp < 0.03) { out.push({ type: "LONG", entryPrice: bar.close, slPrice: sl, idx: i }); lastSI = i; continue; }
    }
    const h4 = swingHighs.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT).slice(-4);
    const sigHigh = h4.length ? h4.reduce((m, s) => (s.price > m.price ? s : m), h4[0]) : undefined;
    if (sigHigh && bar.high > sigHigh.price && bar.close < sigHigh.price) {
      const sl = Math.max(bar.high, sigHigh.price) * 1.0005;
      const rd = sl - bar.close;
      const rp = rd / bar.close;
      if (rp > 0.0015 && rp < 0.03) { out.push({ type: "SHORT", entryPrice: bar.close, slPrice: sl, idx: i }); lastSI = i; }
    }
  }
  return out;
}

// ── Retest detector v1 (same as live book 4) ──

function detectRetest(k: Kline[], lookback = 20, maxWait = 12, tpR = 2): Sig[] {
  const out: Sig[] = [];
  let pending: { dir: 1 | -1; level: number; breakIdx: number } | null = null;
  let lastSig = -Infinity;
  for (let i = lookback; i < k.length; i++) {
    const bar = k[i];
    if (pending && i - pending.breakIdx > maxWait) pending = null;
    if (pending) {
      const entry = bar.close;
      if (pending.dir === 1 && bar.low <= pending.level && bar.close > pending.level) {
        const sl = bar.low * 0.9995;
        const rd = entry - sl;
        const rp = rd / entry;
        if (rp > 0.001 && rp < 0.03 && i - lastSig >= 12) {
          out.push({ type: "LONG", entryPrice: entry, slPrice: sl, idx: i });
          lastSig = i; pending = null;
          continue;
        }
      } else if (pending.dir === -1 && bar.high >= pending.level && bar.close < pending.level) {
        const sl = bar.high * 1.0005;
        const rd = sl - entry;
        const rp = rd / entry;
        if (rp > 0.001 && rp < 0.03 && i - lastSig >= 12) {
          out.push({ type: "SHORT", entryPrice: entry, slPrice: sl, idx: i });
          lastSig = i; pending = null;
          continue;
        }
      }
      if (pending && pending.dir === 1 && bar.close > pending.level * 1.02) pending = null;
      else if (pending && pending.dir === -1 && bar.close < pending.level * 0.98) pending = null;
    }
    let hh = -Infinity, ll = Infinity;
    for (let j = i - lookback; j < i; j++) {
      if (k[j].high > hh) hh = k[j].high;
      if (k[j].low < ll) ll = k[j].low;
    }
    if (bar.close > hh && (!pending || pending.dir !== 1)) pending = { dir: 1, level: hh, breakIdx: i };
    else if (bar.close < ll && (!pending || pending.dir !== -1)) pending = { dir: -1, level: ll, breakIdx: i };
  }
  return out;
}

// ── Honest walker (fixed TP 2R like live books 2/4) ──

function runBook(sigsByPair: Map<string, Sig[]>, ksByPair: Map<string, Kline[]>, tpR: number): { trades: { r: number; pnl: number }[]; final: number } {
  const cutoff = Date.now() - DAYS * 86_400_000;
  type S = Sig & { coin: string; time: number; k: Kline[] };
  const all: S[] = [];
  for (const [coin, sigs] of sigsByPair) all.push(...sigs.map((s) => ({ ...s, coin, time: ksByPair.get(coin)![s.idx].closeTime, k: ksByPair.get(coin)! })));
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
    const tp = entry + side * tpR * rd;

    const future = sig.k.slice(sig.idx + 1);
    if (!future.length) continue;
    let exitP = entry, exitT = sig.time, maker = false, reason = "", r = 0;
    let n = 0;
    for (const bar of future) {
      if (n++ >= 192) { reason = "Timeout"; exitP = bar.close; exitT = bar.closeTime; break; }
      if (sig.type === "LONG") {
        if (bar.low <= sig.slPrice) { reason = "SL"; exitP = sig.slPrice * (1 - EXIT_SLIP); exitT = bar.closeTime; r = -1; break; }
        if (bar.high >= tp) { reason = "TP"; exitP = tp; exitT = bar.closeTime; r = tpR; maker = true; break; }
      } else {
        if (bar.high >= sig.slPrice) { reason = "SL"; exitP = sig.slPrice * (1 + EXIT_SLIP); exitT = bar.closeTime; r = -1; break; }
        if (bar.low <= tp) { reason = "TP"; exitP = tp; exitT = bar.closeTime; r = tpR; maker = true; break; }
      }
    }
    if (!reason) { const last = future[future.length - 1]; exitP = last.close; exitT = last.closeTime; reason = "EOW"; }
    if (r === 0 && reason !== "TP") r = ((exitP - entry) * side) / rd;

    const notional = entry * size;
    const fees = notional * ((TAKER + (maker ? MAKER : TAKER)) / 100);
    const funding = Math.floor((exitT - sig.time) / (8 * 3_600_000)) * FUND * notional;
    trades.push({ r, pnl: ((exitP - entry) * size * side) - fees - funding });
    bal += ((exitP - entry) * size * side) - fees - funding;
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

console.log(`╔══════════════════════════════════════════════════════╗`);
console.log(`║  VOLUME CONFLUENCE ON SWEEP + RETEST — ${DAYS}d          ║`);
console.log(`╚══════════════════════════════════════════════════════╝`);

const ks15 = new Map<string, Kline[]>();
for (const c of PAIRS) { const k = loadCache(c); if (k.length > 100) ks15.set(c, k); }
if (!ks15.size) { console.error("No cached data in /tmp"); process.exit(1); }

for (const [name, det, tpR] of [
  ["SWEEP  (TP 4R)", detectSweep, 4],
  ["RETEST (TP 2R)", detectRetest, 2],
] as const) {
  console.log(`\n── ${name} ──`);
  const raw = new Map<string, Sig[]>();
  for (const [c, k] of ks15) raw.set(c, det(k));
  for (const gate of VOL_GATES) {
    // Volume ratio computed per coin, applied as a post-filter (no lookahead: uses bar i only)
    const filtered = new Map<string, Sig[]>();
    for (const [c, sigs] of raw) {
      const k = ks15.get(c)!;
      const vs = sma(k.map((b) => b.volume), 20);
      filtered.set(c, gate === 0 ? sigs : sigs.filter((s) => !isNaN(vs[s.idx]) && k[s.idx].volume / vs[s.idx] >= gate));
    }
    const res = runBook(filtered, ks15, tpR);
    const label = gate === 0 ? "OFF (live behavior)" : `≥${gate.toFixed(1)}× avg vol`;
    console.log(`  vol ${label.padEnd(22)} ${stats(res.trades)} | ret ${(((res.final - START) / START) * 100).toFixed(1).padStart(7)}% → $${res.final.toFixed(0)}`);
  }
}
