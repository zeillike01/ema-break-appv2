#!/usr/bin/env bun
/**
 * LTF-DD LAB (2026-10-06): lower-timeframe alignment that reduces DRAWDOWN.
 *
 * MOTIVATION. The 5m-against gate (close vs 5m EMA20) shipped 2026-09-26 on
 * R/t evidence (t=3.63) — and the stop-out surge + stall regime arrived WITH
 * it on. Position-vs-one-EMA is exhausted as an idea; this lab prices the
 * next layer of minute-scale structure on the drawdown window itself:
 *
 *   A1 stack-against  — 5m EMA5 < EMA20 (fast/slow stack, not just position)
 *   A2 against AND rolling — close below EMA20 AND slope<-0.1% (strict AND;
 *        the 92d lab tested OR only)
 *   A3 aligned-but-extended — above EMA20 AND (≥9 bars since 5m low OR drift
 *        ≥2.5 ATR): fade the late move, keep the fresh turn
 *   A4 rolling — slope<-0.1% alone (re-price on this window)
 *   A5 5m-against — the shipped control (does it hold in the drawdown?)
 *   A6 against-or-rolling / RSI≥85 / chased / vol≥4x — 92d re-prices
 *   A7 stack combo — stack-against OR aligned-but-extended (the full veto)
 *
 * WINDOW 2026-09-19 → 2026-10-06 (the bleed + stall regime). The 5m-92d disk
 * cache runs to 09-27; tails are fetched from MEXC and cached under
 * data/lab/ltf-dd/ — data/klines/ is NEVER written. Entries are the audited
 * engine's LONG trades (same BASE as the 92d lab, byte-comparable arms).
 *
 * STATISTICS. Same as the 92d lab (day-paired kept−deleted t, 200-seed
 * random-deletion control, split-half) PLUS drawdown accounting the old labs
 * lack: chronological maxDD of base vs kept, and the repo DD-policy check
 * (ENTRY_FAMILY: spend ≤25% of net R to remove ≥30% of maxDD — both).
 * Arms are PRE-REGISTERED above; nothing is picked after printing.
 *
 * Usage: bun run lab:ltfdd
 */

import type { Kline } from "./types";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const DD_START = Date.parse("2026-09-19T00:00:00Z");
const DD_END = Date.parse("2026-10-06T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const CACHE_DIR = "data/lab/ltf-dd";
const DISK_5M = (pair: string) => `data/klines/${pair}-5m-92d.json`;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type B5 = { t: number; c: number; h: number; l: number; v: number };
type F = {
  above: boolean; slopeFrac: number; stackUp: boolean; rsi: number;
  volLog2: number; drift: number; sinceLow: number;
};

const STEP_MS: Record<string, number> = { "15m": 900_000, "5m": 300_000, "4h": 14_400_000 };

function readJson<T>(f: string): T | null {
  try {
    if (!existsSync(f)) return null;
    return JSON.parse(readFileSync(f, "utf8")) as T;
  } catch { return null; }
}

/** Fetched tail for one pair/interval, resume-safe under data/lab/ltf-dd/. */
async function fetchTail(pair: string, interval: "15m" | "5m" | "4h", fromMs: number): Promise<any[]> {
  const file = `${CACHE_DIR}/${pair}-${interval}-tail.json`;
  const hit = readJson<any[]>(file);
  if (hit && hit.length > 100) return hit;
  const spanBars = Math.ceil((DD_END - fromMs) / STEP_MS[interval]!) + 50;
  const raw = await fetchKlines(pair, interval, spanBars, DD_END).catch(() => [] as any[]);
  const out = raw.filter((k: any) => k.openTime >= fromMs);
  if (out.length > 50) {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(out));
  }
  return out;
}

const toK = (bars: any[], stepMs: number): Kline[] =>
  bars.map((x) => ({
    openTime: x.openTime, open: x.o ?? x.open, high: x.h ?? x.high,
    low: x.l ?? x.low, close: x.c ?? x.close, volume: x.v ?? x.volume,
    closeTime: x.closeTime ?? x.openTime + stepMs - 1,
    quoteVolume: x.v ?? x.volume, trades: 0, isClosed: true,
  }) as Kline);

function emaSeries(closes: number[], period: number): number[] {
  const k = 2 / (period + 1);
  let e = closes[0]!;
  const out: number[] = [];
  for (const c of closes) { e = c * k + e * (1 - k); out.push(e); }
  return out;
}

/** 5m features at entry (last CLOSED 5m bar, no look-ahead). Null = too short. */
export function featsAt5m(b5: B5[], at: number, entryPrice: number, sigClose: number): F | null {
  let i = b5.length - 1;
  while (i >= 0 && b5[i]!.t + 300_000 > at) i--;
  if (i < 60) return null;
  const closes = b5.slice(0, i + 1).map((b) => b.c);
  const e20 = emaSeries(closes, 20);
  const e5 = emaSeries(closes, 5);
  const eNow = e20[e20.length - 1]!;
  const slopeFrac = (eNow - e20[e20.length - 4]!) / eNow;
  const above = closes[closes.length - 1]! > eNow;
  const stackUp = e5[e5.length - 1]! > eNow;
  let g = 0, l = 0;
  for (let k = closes.length - 14; k < closes.length; k++) {
    const ch = closes[k]! - closes[k - 1]!;
    if (ch > 0) g += ch; else l -= ch;
  }
  const rsi = g + l > 0 ? (100 * g) / (g + l) : 50;
  const vols = b5.slice(0, i + 1).map((b) => b.v);
  const med = [...vols.slice(-20)].sort((a, b) => a - b)[10]!;
  const volLog2 = Math.log2((b5[i]!.v / (med || 1)) || 1);
  let tr = 0;
  for (let k = i - 13; k <= i; k++) tr += Math.max(b5[k]!.h - b5[k]!.l, Math.abs(b5[k]!.c - b5[k - 1]!.c));
  const atr = tr / 14;
  const drift = atr > 0 ? (entryPrice - sigClose) / atr : 0;
  const c20 = closes.slice(-20);
  const lo = Math.min(...c20);
  let sinceLow = 0;
  for (let k = c20.length - 1; k >= 0; k--) { if (c20[k]! <= lo) break; sinceLow++; }
  return { above, slopeFrac, stackUp, rsi, volLog2, drift, sinceLow };
}

/** Chronological max drawdown (R units) of a time-ordered R stream. */
export function maxDrawdown(rs: number[]): { net: number; maxDD: number } {
  let cum = 0, peak = 0, dd = 0;
  for (const r of rs) { cum += r; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; }
  return { net: cum, maxDD: dd };
}

type Row = { t: number; r: number; day: number; f: F };
const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, wr: NaN, net: 0 };
  const sum = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: sum / n, wr: (100 * rows.filter((x) => x.r > 0).length) / n, net: sum };
};

function pairedT(kept: Row[], deleted: Row[]): number {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const x of deleted) { const e = A.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; A.set(x.day, e); }
  for (const x of kept) { const e = B.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; B.set(x.day, e); }
  const diffs: number[] = [];
  for (const d of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    diffs.push(b.s / b.n - a.s / a.n);
  }
  const D = diffs.length || 1;
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / Math.max(D - 1, 1));
  return sd > 0 ? mu / (sd / Math.sqrt(D)) : 0;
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

/** The four position x stack states. Exported for unit tests. */
export type StackState = "with-up" | "with-against" | "against-up" | "against-down";
export function stackState(f: F): StackState {
  if (f.above) return f.stackUp ? "with-up" : "with-against";
  return f.stackUp ? "against-up" : "against-down";
}

const STATES: Array<{ name: StackState; label: string }> = [
  { name: "with-up", label: "S1 with + stack-up (strong trend)" },
  { name: "with-against", label: "S2 with BUT stack-against (topping?)" },
  { name: "against-up", label: "S3 against but stack-up (snap-back?)" },
  { name: "against-down", label: "S4 against + stack-down (cascade)" },
];

const ARMS: Array<{ name: string; pred: (f: F) => boolean }> = [
  { name: "A1 del stack-against (5m EMA5<EMA20)", pred: (f) => !f.stackUp },
  { name: "A2 del against AND rolling", pred: (f) => !f.above && f.slopeFrac < -0.001 },
  { name: "A3 del aligned-but-extended", pred: (f) => f.above && (f.sinceLow >= 9 || f.drift >= 2.5) },
  { name: "A4 del rolling (slope<-0.1%)", pred: (f) => f.slopeFrac < -0.001 },
  { name: "A5 del 5m-against (shipped ctrl)", pred: (f) => !f.above },
  { name: "A6 del against-or-rolling", pred: (f) => !f.above || f.slopeFrac < -0.001 },
  { name: "A7 del stack combo (stack-ag OR ext-al)", pred: (f) => !f.stackUp || (f.above && (f.sinceLow >= 9 || f.drift >= 2.5)) },
  { name: "A8 del 5m RSI>=85", pred: (f) => f.rsi >= 85 },
  { name: "A9 del chased/vol (drift>=2.5 OR vol>=4x)", pred: (f) => f.drift >= 2.5 || f.volLog2 >= 2 },
];

async function main() {
  const t0 = Date.now();
  console.log(`═══ LTF-DD LAB · drawdown window 2026-09-19 → 2026-10-06 ═══\n`);
  const rows: Row[] = [];
  let pairs = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b5tail] = await Promise.all([
        fetchTail(pair, "15m", Date.parse("2026-08-25T00:00:00Z")),
        fetchTail(pair, "4h", Date.parse("2026-07-01T00:00:00Z")),
        fetchTail(pair, "5m", Date.parse("2026-09-20T00:00:00Z")),
      ]);
      if (b15.length < 500 || b4h.length < 50 || b5tail.length < 500) {
        console.error(`${pair}: thin tail (15m ${b15.length} / 4h ${b4h.length} / 5m ${b5tail.length}), skipped`);
        continue;
      }
      const disk5m = readJson<B5[]>(DISK_5M(pair)) ?? [];
      const seen = new Set(b5tail.map((b: any) => b.openTime ?? b.t));
      const b5: B5[] = [
        ...disk5m.filter((b) => !seen.has(b.t)),
        ...b5tail.map((b: any) => ({ t: b.openTime, c: b.close, h: b.high, l: b.low, v: b.volume })),
      ].sort((a, b) => a.t - b.t);
      const k15 = toK(b15, STEP_MS["15m"]!);
      const res = runBacktest(k15, toK(b4h, STEP_MS["4h"]!), BASE);
      const trades = res.trades.filter(
        (t) => t.entryTime >= DD_START && t.entryTime < DD_END && t.entrySignal.type === "LONG",
      );
      let kept = 0;
      for (const t of trades) {
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const j = Math.floor(sigTime / BAR_MS) - Math.floor(k15[0]!.openTime / BAR_MS);
        const sigClose = k15[j]?.close ?? t.entryPrice;
        const f = featsAt5m(b5, t.entryTime, t.entryPrice, sigClose);
        if (!f) continue;
        kept++;
        rows.push({ t: t.entryTime, r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
      }
      pairs++;
      if (trades.length) console.log(`${pair}: ${trades.length} longs, ${kept} with 5m feats`);
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }
  const base = st(rows);
  const baseDD = maxDrawdown([...rows].sort((a, b) => a.t - b.t).map((r) => r.r));
  console.log(`\npairs: ${pairs} · longs: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}% · net ${base.net.toFixed(1)}R · maxDD ${baseDD.maxDD.toFixed(1)}R · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const kBar = Math.sqrt(2 * Math.log(ARMS.length));
  console.log(`── deletion arms (kept − deleted) · look-elsewhere bar |t| ≥ ${kBar.toFixed(2)} (k=${ARMS.length})`);
  const out: any[] = [];
  for (const a of ARMS) {
    const deleted = rows.filter((t) => a.pred(t.f));
    if (!deleted.length) { console.log(`  ${a.name} — empty deletion, skipped`); continue; }
    const kept = rows.filter((t) => !a.pred(t.f));
    const k = st(kept);
    const dRts: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const idx = new Set<number>();
      while (idx.size < deleted.length) idx.add(Math.floor(rng() * rows.length));
      dRts.push(st(rows.filter((_, i) => !idx.has(i))).rT - base.rT);
    }
    dRts.sort((x, y) => x - y);
    const p95 = dRts[Math.floor(0.95 * (dRts.length - 1))]!;
    const t = pairedT(kept, deleted);
    const keptDD = maxDrawdown([...kept].sort((x, y) => x.t - y.t).map((r) => r.r));
    const spend = baseDD.net > 0 ? (baseDD.net - keptDD.net) / baseDD.net : NaN;
    const ddCut = baseDD.maxDD > 0 ? (baseDD.maxDD - keptDD.maxDD) / baseDD.maxDD : NaN;
    const ddPolicy = Number.isFinite(spend) && Number.isFinite(ddCut) && spend <= 0.25 && ddCut >= 0.30;
    const promo = t >= kBar && k.rT - base.rT > p95;
    console.log(
      `  ${a.name.padEnd(42)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)} · DD ${baseDD.maxDD.toFixed(1)}→${keptDD.maxDD.toFixed(1)} (cut ${(ddCut * 100).toFixed(0)}%, spend ${(spend * 100).toFixed(0)}%)${promo ? "  ← PROMOTABLE" : ""}${ddPolicy ? "  ← DD-POLICY" : ""}`,
    );
    out.push({
      name: a.name, delN: deleted.length, delR: deleted.reduce((s, x) => s + x.r, 0),
      keptRPerTrade: k.rT, pairedT: t, randP95: p95,
      baseMaxDD: baseDD.maxDD, keptMaxDD: keptDD.maxDD, ddCut, spend, ddPolicy, promotable: promo,
    });
  }

  console.log("\n── 4-state split (position x stack) · DD-without = maxDD with the state removed");
  const stateOut: any[] = [];
  for (const s of STATES) {
    const sub = rows.filter((t) => stackState(t.f) === s.name);
    const rest = rows.filter((t) => stackState(t.f) !== s.name);
    const m = st(sub);
    const delR = sub.reduce((x, y) => x + y.r, 0);
    const woDD = maxDrawdown([...rest].sort((a, b) => a.t - b.t).map((r) => r.r));
    const t = pairedT(rest, sub);
    console.log(
      `  ${s.label.padEnd(40)} n=${String(m.n).padStart(4)} net ${m.net.toFixed(1).padStart(8)}R · R/t ${r3(m.rT)} · WR ${Number.isFinite(m.wr) ? m.wr.toFixed(0).padStart(3) : "—"}% · t vs rest ${r3(t)} · DD-without ${woDD.maxDD.toFixed(1)}R`,
    );
    stateOut.push({ state: s.name, n: m.n, net: m.net, rPerTrade: m.rT, wr: m.wr, delR, pairedTvsRest: t, ddWithout: woDD.maxDD });
  }

  const mid = Date.parse("2026-09-27T12:00:00Z");
  console.log("\n── split-half (H1 09-19→09-27 cached era · H2 09-27→10-06 fresh tail)");
  for (const [label, sub] of [["H1", rows.filter((x) => x.t < mid)], ["H2", rows.filter((x) => x.t >= mid)]] as const) {
    const s = st(sub as Row[]);
    const dd = maxDrawdown([...sub].sort((a, b) => a.t - b.t).map((r) => r.r));
    console.log(`   ${label}: n=${sub.length} · R/t ${s.rT.toFixed(3)} · net ${s.net.toFixed(1)}R · maxDD ${dd.maxDD.toFixed(1)}R`);
    for (const a of [ARMS[0]!, ARMS[1]!, ARMS[6]!]) {
      const dl = (sub as Row[]).filter((x) => a.pred(x.f));
      const kp = (sub as Row[]).filter((x) => !a.pred(x.f));
      if (!dl.length || !kp.length) continue;
      const kdd = maxDrawdown([...kp].sort((x, y) => x.t - y.t).map((r) => r.r));
      console.log(`      ${a.name.slice(3, 28).padEnd(26)} R/t ${s.rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · t=${pairedT(kp, dl).toFixed(2)} · DD ${dd.maxDD.toFixed(1)}→${kdd.maxDD.toFixed(1)}`);
    }
  }
  writeFileSync(
    "data/lab/ltf-dd-lab.json",
    JSON.stringify({ generatedAt: new Date().toISOString(), window: ["2026-09-19", "2026-10-06"], pairs, base: { ...base, maxDD: baseDD.maxDD }, kBar, arms: out, states: stateOut }, null, 1),
  );
  console.log(`\nwrote data/lab/ltf-dd-lab.json · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

if (import.meta.main) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
