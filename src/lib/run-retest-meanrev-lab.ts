/**
 * BOOK 4+5 CANDIDATES LAB — retest-v1 and meanrev-v1, isolated.
 *
 * RETEST (book 4): break of the 20-bar extreme → wait ≤12 bars for a pullback
 *   that TOUCHES the broken level and CLOSES back in break direction → enter.
 *   Mechanism: confirmation-after-pullback. Not the break itself (main book),
 *   not a sweep (shadow), not volume (VS), not a squeeze.
 *
 * MEANREV (book 5): price closes ≥ 1.5×ATR(14) away from EMA20 AND RSI(2)
 *   at an extreme → fade back toward the mean. TP = EMA20 at entry.
 *   Mechanism: statistical mean reversion — none of the live books fade.
 *
 * Honest walker: one position book-wide, adverse-before-favorable, closed
 * bars only, next-bar entry with slippage, taker/maker fees + funding.
 *
 * Usage: bun run src/lib/run-retest-meanrev-lab.ts [days]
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

// ═══════════════ RETEST-v1 ═══════════════
// Break of 20-bar extreme → ≤12 bars later, touch the level + close back
// in break direction. SL beyond the retest bar's extreme. TP fixed R.

type RSig = { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; barIdx: number };

function detectRetest(k: Kline[], lookback = 20, maxWait = 12, tpR = 2): RSig[] {
  const out: RSig[] = [];
  let pending: { dir: 1 | -1; level: number; breakIdx: number } | null = null;
  let lastSig = -Infinity;

  for (let i = lookback; i < k.length; i++) {
    const bar = k[i];

    // Expire pending: too old, or price ran > 2R beyond the level without retesting
    if (pending && i - pending.breakIdx > maxWait) pending = null;

    // Check retest fill BEFORE checking new breaks (the retest bar can be i itself)
    if (pending) {
      const entry = bar.close;
      if (pending.dir === 1 && bar.low <= pending.level && bar.close > pending.level) {
        const sl = bar.low * 0.9995;
        const rd = entry - sl;
        const rp = rd / entry;
        if (rp > 0.001 && rp < 0.03 && i - lastSig >= 12) {
          const tp = entry + tpR * rd;
          void tp;
          out.push({ type: "LONG", entryPrice: entry, slPrice: sl, barIdx: i });
          lastSig = i; pending = null;
          continue;
        }
      }
      if (pending.dir === -1 && bar.high >= pending.level && bar.close < pending.level) {
        const sl = bar.high * 1.0005;
        const rd = sl - entry;
        const rp = rd / entry;
        if (rp > 0.001 && rp < 0.03 && i - lastSig >= 12) {
          out.push({ type: "SHORT", entryPrice: entry, slPrice: sl, barIdx: i });
          lastSig = i; pending = null;
          continue;
        }
      }
      // Invalidate if price ran too far from the level (missed the bus)
      if (pending && pending.dir === 1 && bar.close > pending.level * 1.02) pending = null;
      else if (pending && pending.dir === -1 && bar.close < pending.level * 0.98) pending = null;
    }

    // New break detection (20-bar extreme excluding current bar)
    let hh = -Infinity, ll = Infinity;
    for (let j = i - lookback; j < i; j++) {
      if (k[j].high > hh) hh = k[j].high;
      if (k[j].low < ll) ll = k[j].low;
    }
    if (bar.close > hh && (!pending || pending.dir !== 1)) {
      pending = { dir: 1, level: hh, breakIdx: i };
    } else if (bar.close < ll && (!pending || pending.dir !== -1)) {
      pending = { dir: -1, level: ll, breakIdx: i };
    }
  }
  return out;
}

// ═══════════════ MEANREV-v1 ═══════════════
// Close ≥ ext×ATR(14) beyond EMA20 + RSI(2) extreme → fade. TP = EMA20 at entry.

function detectMeanRev(k: Kline[], extMult = 1.5): RSig[] {
  const out: RSig[] = [];
  let lastSig = -Infinity;

  // EMA20
  const kE = 2 / 21;
  let ema = k[0].close;
  const emas: number[] = [ema];
  for (let i = 1; i < k.length; i++) { ema = k[i].close * kE + ema * (1 - kE); emas.push(ema); }

  // ATR14
  const atrs: number[] = [];
  for (let i = 0; i < k.length; i++) {
    if (i < 14) { atrs.push(NaN); continue; }
    let s = 0;
    for (let j = i - 13; j <= i; j++) {
      s += Math.max(k[j].high - k[j].low, Math.abs(k[j].high - k[j - 1].close), Math.abs(k[j].low - k[j - 1].close));
    }
    atrs.push(s / 14);
  }

  // RSI(2)
  const rsi2: number[] = [];
  let ag = 0, al = 0;
  for (let i = 0; i < k.length; i++) {
    if (i === 0) { rsi2.push(50); continue; }
    const ch = k[i].close - k[i - 1].close;
    const g = Math.max(0, ch), l = Math.max(0, -ch);
    ag = (ag * 1 + g) / 2; al = (al * 1 + l) / 2;
    rsi2.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
  }

  for (let i = 30; i < k.length; i++) {
    if (i - lastSig < 12) continue;
    const bar = k[i];
    const atr = atrs[i], mid = emas[i - 1]; // mean known BEFORE the signal bar
    if (!isFinite(atr) || !(mid > 0)) continue;
    const ext = Math.abs(bar.close - mid) / atr;
    if (ext < extMult) continue;

    const rp = atr / bar.close;
    if (rp < 0.001 || rp > 0.03) continue;

    if (bar.close < mid && rsi2[i] < 10) {
      // LONG fade: SL 1×ATR below the bar low
      out.push({ type: "LONG", entryPrice: bar.close, slPrice: bar.low - atr, barIdx: i });
      lastSig = i;
    } else if (bar.close > mid && rsi2[i] > 90) {
      out.push({ type: "SHORT", entryPrice: bar.close, slPrice: bar.high + atr, barIdx: i });
      lastSig = i;
    }
  }
  return out;
}

// ═══════════════ Honest walker ═══════════════
function runBook(
  sigsByPair: Map<string, RSig[]>,
  ksByPair: Map<string, Kline[]>,
  tpMode: "fixed" | "mean",
  tpR: number,
): { trades: { r: number; pnl: number }[]; final: number } {
  const cutoff = Date.now() - DAYS * 86_400_000;
  type S = RSig & { coin: string; time: number; k: Kline[] };
  const all: S[] = [];
  for (const [coin, sigs] of sigsByPair) {
    const k = ksByPair.get(coin)!;
    for (const s of sigs) {
      const t = k[s.barIdx].closeTime;
      if (t >= cutoff) all.push({ ...s, coin, time: t, k });
    }
  }
  all.sort((a, b) => a.time - b.time);

  let bal = START, busy = 0;
  const trades: { r: number; pnl: number }[] = [];

  for (const sig of all) {
    if (sig.time < busy) continue;
    const eb = sig.k[sig.barIdx + 1];
    if (!eb) continue;
    const side = sig.type === "LONG" ? 1 : -1;
    const entry = sig.entryPrice * (1 + side * SLIP);
    const rd = Math.abs(entry - sig.slPrice);
    if (!(rd > 0)) continue;
    let size = (bal * RISK) / rd;
    const maxN = bal * MAXM * LEV;
    if (size * entry > maxN) size = maxN / entry;

    // TP: fixed multiple, or the EMA20 mean at entry (meanrev)
    let tp: number;
    if (tpMode === "mean") {
      // recompute EMA20 at signal bar
      const kE = 2 / 21;
      let e = sig.k[0].close;
      for (let i = 1; i <= sig.barIdx; i++) e = sig.k[i].close * kE + e * (1 - kE);
      tp = e;
      // sanity: TP must be in profit direction
      if ((tp - entry) * side <= 0) continue;
    } else {
      tp = entry + tpR * rd * side;
    }

    const future = sig.k.slice(sig.barIdx + 1);
    let r = 0, exitP = entry, exitT = sig.time, maker = false, reason = "";
    let n = 0;
    for (const bar of future) {
      if (n++ >= 48) { reason = "Timeout"; exitP = bar.close; exitT = bar.closeTime; break; } // 12h
      if (sig.type === "LONG") {
        if (bar.low <= sig.slPrice) { reason = "SL"; exitP = sig.slPrice * (1 - EXIT_SLIP); exitT = bar.closeTime; r = -1; break; }
        if (bar.high >= tp) { reason = "TP"; exitP = tp; exitT = bar.closeTime; r = ((tp - entry) * side) / rd; maker = true; break; }
      } else {
        if (bar.high >= sig.slPrice) { reason = "SL"; exitP = sig.slPrice * (1 + EXIT_SLIP); exitT = bar.closeTime; r = -1; break; }
        if (bar.low <= tp) { reason = "TP"; exitP = tp; exitT = bar.closeTime; r = ((tp - entry) * side) / rd; maker = true; break; }
      }
    }
    if (!reason) { const last = future[future.length - 1]; exitP = last.close; exitT = last.closeTime; r = ((last.close - entry) * side) / rd; reason = "EOW"; }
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
  let w = 0, gw = 0, gl = 0, tr = 0, eq = START, pk = START, dd = 0;
  for (const t of trades) {
    if (t.pnl > 0) { w++; gw += t.pnl; } else gl += Math.abs(t.pnl);
    tr += t.r; eq += t.pnl;
    if (eq > pk) pk = eq;
    dd = Math.max(dd, (pk - eq) / pk);
  }
  return `trades ${String(trades.length).padStart(3)} | WR ${((w / trades.length) * 100).toFixed(1).padStart(5)}% | PF ${gl > 0 ? (gw / gl).toFixed(2) : "∞"} | avgR ${(tr / trades.length).toFixed(2)} | ret ${(((eq - START) / START) * 100).toFixed(1).padStart(7)}% | DD ${(dd * 100).toFixed(0)}%`;
}

console.log(`╔════════════════════════════════════════════════════╗`);
console.log(`║  RETEST + MEANREV LAB — ${DAYS}d, honest walker         ║`);
console.log(`╚════════════════════════════════════════════════════╝\n`);

const ks = new Map<string, Kline[]>();
for (const c of PAIRS) { const k = loadCache(c); if (k.length > 100) ks.set(c, k); }

// RETEST variants
for (const tpR of [1.5, 2, 3]) {
  const sigs = new Map<string, RSig[]>();
  let raw = 0;
  for (const [c, k] of ks) { const s = detectRetest(k, 20, 12, tpR); sigs.set(c, s); raw += s.filter((x) => k[x.barIdx].closeTime >= Date.now() - DAYS * 86_400_000).length; }
  const res = runBook(sigs, ks, "fixed", tpR);
  console.log(`RETEST  TP ${tpR}R (raw ${String(raw).padStart(3)}) → ${stats(res.trades)}`);
}

console.log();

// MEANREV variants
for (const ext of [1.5, 2.0]) {
  const sigs = new Map<string, RSig[]>();
  let raw = 0;
  for (const [c, k] of ks) { const s = detectMeanRev(k, ext); sigs.set(c, s); raw += s.filter((x) => k[x.barIdx].closeTime >= Date.now() - DAYS * 86_400_000).length; }
  const res = runBook(sigs, ks, "mean", 0);
  console.log(`MEANREV ext ${ext}×ATR (raw ${String(raw).padStart(3)}) → ${stats(res.trades)}`);
}
