/**
 * MEANREV FILTER A/B TEST — does the 4H MACD gate fix the falling-knife book?
 *
 * Variants:
 *   BASELINE  no filter                      (what lost 6/6 live)
 *   A ALIGNED green histogram → LONG fades only; red → SHORT fades only
 *             (buy dips in uptrends / sell rips in downtrends) ← now wired live
 *   B OPPOSITE green histogram → SHORT fades only; red → LONG fades only
 *             (fade INTO the trend direction — the user's counter-hypothesis)
 *
 * Honest walker: one position book-wide, closed bars only, next-bar entry,
 * slippage + taker/maker fees + funding. Same engine as run-retest-meanrev-lab.
 *
 * Usage: bun run src/lib/run-meanrev-filter-ab.ts [days]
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
const arg = process.argv[2] || "30";
const SWEEP = arg === "sweep";
const DAYS = SWEEP ? 30 : parseInt(arg);

// Sweep config: extMult grid × filter mode × TP style
const SWEEP_EXTS = [1.2, 1.4, 1.6, 2.0, 2.5, 3.0];
let SWEEP_TP_MODE: "mean" | "fixed" = "mean";
let SWEEP_TP_R = 1;

// ── cache loaders (/tmp/revsweep-<coin>-<tf>-<date>.json) ──

function loadCache(coin: string, tf: string): Kline[] {
  const prefix = `revsweep-${coin}-${tf}-`;
  const cands = fs.readdirSync("/tmp").filter((f) => f.startsWith(prefix) && f.endsWith(".json"));
  if (!cands.length) return [];
  cands.sort();
  const raw = JSON.parse(fs.readFileSync(path.join("/tmp", cands[cands.length - 1]), "utf8")) as any[];
  return raw.map((r) => ({
    openTime: r.openTime ?? r.time,
    open: r.open, high: r.high, low: r.low, close: r.close,
    volume: r.volume ?? r.vol ?? 0,
    closeTime: r.closeTime ?? (r.openTime ?? r.time) + (tf === "4h" ? 14_400_000 : 900_000),
  }));
}

// ── MACD(8,17,9) histogram — same params as the main book's 4H filter ──

function ema(vals: number[], p: number): number[] {
  const k = 2 / (p + 1);
  const out: number[] = [vals[0]];
  for (let i = 1; i < vals.length; i++) out.push(vals[i] * k + out[i - 1] * (1 - k));
  return out;
}

function macdHistogram(closes: number[]): number[] {
  const fast = ema(closes, 8), slow = ema(closes, 17);
  const line = closes.map((_, i) => fast[i] - slow[i]);
  const sig = ema(line, 9);
  return line.map((v, i) => v - sig[i]);
}

/** Histogram of the last 4h bar CLOSED at or before time t (no lookahead). */
function histAt(k4h: Kline[], t: number): number | undefined {
  let idx = -1;
  for (let i = 0; i < k4h.length; i++) if (k4h[i].closeTime <= t) idx = i; else break;
  if (idx < 30) return undefined;
  const h = macdHistogram(k4h.slice(0, idx + 1).map((b) => b.close));
  return h[h.length - 1];
}

// ── Meanrev detector (port of detectMeanRevBatch, extMult=2.0 like live book) ──

type RSig = { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; barIdx: number };

function detectMeanRev(k: Kline[], extMult = 2.0): RSig[] {
  const out: RSig[] = [];
  const kE = 2 / 21;
  let ema = k[0].close;
  const emas: number[] = [ema];
  for (let i = 1; i < k.length; i++) { ema = k[i].close * kE + ema * (1 - kE); emas.push(ema); }
  const atrs: number[] = [];
  for (let i = 0; i < k.length; i++) {
    if (i < 14) { atrs.push(NaN); continue; }
    let s = 0;
    for (let j = i - 13; j <= i; j++) {
      s += Math.max(k[j].high - k[j].low, Math.abs(k[j].high - k[j - 1].close), Math.abs(k[j].low - k[j - 1].close));
    }
    atrs.push(s / 14);
  }
  const rsi2: number[] = [];
  let ag = 0, al = 0;
  for (let i = 0; i < k.length; i++) {
    if (i === 0) { rsi2.push(50); continue; }
    const ch = k[i].close - k[i - 1].close;
    ag = (ag + Math.max(0, ch)) / 2; al = (al + Math.max(0, -ch)) / 2;
    rsi2.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
  }
  let lastSig = -Infinity;
  for (let i = 30; i < k.length; i++) {
    if (i - lastSig < 12) continue;
    const bar = k[i];
    const atr = atrs[i], mid = emas[i - 1];
    if (!isFinite(atr) || !(mid > 0)) continue;
    if (Math.abs(bar.close - mid) / atr < extMult) continue;
    const rp = atr / bar.close;
    if (rp < 0.001 || rp > 0.03) continue;
    if (bar.close < mid && rsi2[i] < 10) {
      out.push({ type: "LONG", entryPrice: bar.close, slPrice: bar.low - atr, barIdx: i });
      lastSig = i;
    } else if (bar.close > mid && rsi2[i] > 90) {
      out.push({ type: "SHORT", entryPrice: bar.close, slPrice: bar.high + atr, barIdx: i });
      lastSig = i;
    }
  }
  return out;
}

// ── Honest walker (same as retest/meanrev lab) ──

function runBook(sigsByPair: Map<string, RSig[]>, ksByPair: Map<string, Kline[]>, tpMode: "mean" | "fixed" = "mean", tpR = 1): { trades: { r: number; pnl: number }[]; final: number } {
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

    // TP: EMA20 mean at signal bar (meanrev), or a fixed R multiple
    let tp: number;
    if (tpMode === "mean") {
      const kE = 2 / 21;
      let e = sig.k[0].close;
      for (let i = 1; i <= sig.barIdx; i++) e = sig.k[i].close * kE + e * (1 - kE);
      tp = e;
      if ((tp - entry) * side <= 0) continue;
    } else {
      tp = entry + side * tpR * rd;
    }

    const future = sig.k.slice(sig.barIdx + 1);
    let r = 0, exitP = entry, exitT = sig.time, maker = false, reason = "";
    let n = 0;
    for (const bar of future) {
      if (n++ >= 48) { reason = "Timeout"; exitP = bar.close; exitT = bar.closeTime; break; }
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

// ── Main ──

if (SWEEP) {
  console.log(`╔════════════════════════════════════════════════════╗`);
  console.log(`║  MEANREV EXTENSION SWEEP — extMult × filter × TP   ║`);
  console.log(`╚════════════════════════════════════════════════════╝`);
  const ks15 = new Map<string, Kline[]>();
  const ks4h = new Map<string, Kline[]>();
  for (const c of PAIRS) {
    const k = loadCache(c, "15m");
    const k4 = loadCache(c, "4h");
    if (k.length > 100 && k4.length > 30) { ks15.set(c, k); ks4h.set(c, k4); }
  }
  if (!ks15.size) { console.error("No cached data in /tmp — refresh caches first."); process.exit(1); }
  console.log(`pairs loaded: ${[...ks15.keys()].join(", ")}`);

  // Pre-detect at every extMult
  const rawByExt = new Map<number, Map<string, RSig[]>>();
  for (const ext of SWEEP_EXTS) {
    const m = new Map<string, RSig[]>();
    for (const [c, k] of ks15) m.set(c, detectMeanRev(k, ext));
    rawByExt.set(ext, m);
  }

  function filtered(mode: "baseline" | "aligned", sigsByPair: Map<string, RSig[]>): Map<string, RSig[]> {
    const out = new Map<string, RSig[]>();
    for (const [c, sigs] of sigsByPair) {
      const k4 = ks4h.get(c)!;
      out.set(c, mode === "baseline" ? sigs : sigs.filter((s) => {
        const h = histAt(k4, ks15.get(c)![s.barIdx].closeTime);
        if (h === undefined || Math.abs(h) < 1e-9) return false;
        return s.type === "LONG" ? h > 0 : h < 0;
      }));
    }
    return out;
  }

  const header = `ext  | filter   | tp     | ${stats([])}`;
  console.log(`\n${"ext".padEnd(5)}| ${"filter".padEnd(9)}| ${"tp".padEnd(7)}| result`);
  console.log("-".repeat(105));

  for (const ext of SWEEP_EXTS) {
    for (const fmode of ["baseline", "aligned"] as const) {
      for (const [tpModeLabel, tpMode, tpR] of [["mean", "mean", 0], ["fixed1R", "fixed", 1], ["fixed2R", "fixed", 2]] as const) {
        const res = runBook(filtered(fmode, rawByExt.get(ext)!), ks15, tpMode as "mean" | "fixed", tpR);
        const ret = res.trades.length
          ? `${res.trades.length}t ${((res.trades.filter((t) => t.pnl > 0).length / res.trades.length) * 100).toFixed(0).padStart(3)}% WR PF ${(res.trades.reduce((a, t) => a + Math.max(0, t.pnl), 0) / Math.max(0.01, res.trades.reduce((a, t) => a + Math.max(0, -t.pnl), 0))).toFixed(2)} avgR ${(res.trades.reduce((a, t) => a + t.r, 0) / res.trades.length).toFixed(2)} ${(((res.final - START) / START) * 100).toFixed(1).padStart(7)}% → $${res.final.toFixed(0)}`
          : "no trades";
        console.log(`${String(ext).padEnd(5)}| ${fmode.padEnd(9)}| ${tpModeLabel.padEnd(7)}| ${ret}`);
      }
    }
    console.log("-".repeat(105));
  }
  process.exit(0);
}

console.log(`╔════════════════════════════════════════════════════╗`);
console.log(`║  MEANREV 4H-MACD FILTER A/B — ${DAYS}d honest walker   ║`);
console.log(`╚════════════════════════════════════════════════════╝`);

const ks15 = new Map<string, Kline[]>();
const ks4h = new Map<string, Kline[]>();
for (const c of PAIRS) {
  const k = loadCache(c, "15m");
  const k4 = loadCache(c, "4h");
  if (k.length > 100 && k4.length > 30) { ks15.set(c, k); ks4h.set(c, k4); }
}
if (!ks15.size) { console.error("No cached data in /tmp — refresh caches first."); process.exit(1); }
console.log(`pairs loaded: ${[...ks15.keys()].join(", ")}\n`);

// Detect raw signals once, then filter per variant
const rawByPair = new Map<string, RSig[]>();
for (const [c, k] of ks15) rawByPair.set(c, detectMeanRev(k));

function filtered(mode: "baseline" | "aligned" | "opposite"): Map<string, RSig[]> {
  const out = new Map<string, RSig[]>();
  for (const [c, sigs] of rawByPair) {
    const k4 = ks4h.get(c)!;
    out.set(c, sigs.filter((s) => {
      if (mode === "baseline") return true;
      const h = histAt(k4, ks15.get(c)![s.barIdx].closeTime);
      if (h === undefined || Math.abs(h) < 1e-9) return false;
      if (mode === "aligned") return s.type === "LONG" ? h > 0 : h < 0;
      return s.type === "LONG" ? h < 0 : h > 0; // opposite
    }));
  }
  return out;
}

for (const [mode, label] of [
  ["baseline", "BASELINE  (no filter — what bled −$25 live)"],
  ["aligned",  "A ALIGNED   (green→LONG fades, red→SHORT fades)"],
  ["opposite", "B OPPOSITE  (green→SHORT fades, red→LONG fades)"],
] as const) {
  const res = runBook(filtered(mode), ks15);
  console.log(`${label}`);
  console.log(`  ${stats(res.trades)} | final $${res.final.toFixed(2)}\n`);
}
