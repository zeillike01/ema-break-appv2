/**
 * LAYER2 × BTC-REGIME SIDE GATE — gauntlet on layer2's OWN surrogate stream.
 * (2026-09-13)
 *
 * The regime gate was validated and wired on the PROXY stream only. This lab
 * tests it on layer2's signal generator before any layer2 wiring.
 *
 * HARNESS — run-layer2-4h-ema-sweep.ts copied exactly, corrected to the LIVE
 * paper row (user catch: "it's 7/30 EMA in the layer 2 also"):
 *   · core EMAs 7/30 (the stored row's sweet spot — NOT the 5/20 module
 *     default the old sweep hardcoded), one side per bar by EMA relation,
 *     hard trend gates inherent, stretch veto ≤1.5%, ATR-spike blocker ×2,
 *     Wilder RSI(7) ≤ 78 long guard. minScore/minGap not binding on the
 *     klines surrogate (L1 flow/spread terms absent — stated, not hidden).
 *   · brackets from the LIVE row: SL 1.5%, TP 2.5% BOTH sides
 *     (shortTakeProfitPct null → shared TP; the old sweep's 3.0/2.25 was
 *     stale), fee 0.06% RT = 0.04R, funding off (paper policy).
 *   · BASE arm = shipped layer2 gate: 4h EMA75, emaSmaSeeded (live path),
 *     last CLOSED bar, fail-open.
 *   · REGIME arms: btc-regime.ts (emaSeeded — wired-gate parity), slope over
 *     18 closed 4h bars, ±0.5% → block LONG in chop, SHORT in up.
 *
 * Arms: none (context) · BASE (4h-75) · BASE+REGIME (primary) ·
 * BASE+REGIME±sensitivity (±0.25/±1.0%, 12/24 bars).
 * Promotion bar: blocked cohort poison + all-arm lift + null diff t ≥ 2
 * attempted (same bar as every promotion) + OOS ≥ IS direction.
 *
 * Usage: bun run src/lib/run-layer2-btc-regime-gate-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000;
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p);
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const DAY_MS = 86_400_000;

interface Trade { pair: string; side: Side; t: number; exitTime: number; r: number }

function exitBracket(kl: Kline[], start: number, entry: number, side: Side): { r: number; exitIdx: number } {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  const stop = isLong ? entry - slD : entry + slD;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE_RT_R, exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_RT_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: run - FEE_RT_R, exitIdx: j };
}

/** layer2 kline-core signal on the bar closing at index i (LIVE row: 7/30). */
function signalAt(kl: Kline[], i: number, eF: number[], eS: number[], atr: number[], side: Side): boolean {
  const ef = eF[i], es = eS[i];
  if (!Number.isFinite(ef) || !Number.isFinite(es)) return false;
  if (side === "LONG" && !(ef > es)) return false;
  if (side === "SHORT" && !(ef < es)) return false;
  const last = kl[i].close;
  if (ef <= 0 || last <= 0) return false;
  const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
  if (stretch > STRETCH_MAX) return false;
  const pc = kl[i - 1]?.close;
  if (pc && Number.isFinite(atr[i]) && atr[i] > 0) {
    const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
    const atrPct = (atr[i] / kl[i].close) * 100;
    if (rangePct / atrPct > ATR_SPIKE_MULT && 16 - 28 < 8) return false;
  }
  return true;
}

/** Wilder RSI(7), full closed series (engine-parity). */
function rsi7Wilder(closes: number[]): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length < 8) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= 7; i++) { const ch = closes[i] - closes[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= 7; l /= 7;
  out[7] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = 8; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    g = (g * 6 + Math.max(ch, 0)) / 7;
    l = (l * 6 + Math.max(-ch, 0)) / 7;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ LAYER2 × BTC-REGIME GATE — era 2026-03-01 → 2026-09-12 ════════`);
  console.log(`live-row stream: EMA 7/30 · SL 1.5% · TP 2.5% both sides · fee 0.04R\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - 300 * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[] }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
    if (p === "BTC") continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const tr = new Array<number>(kl.length).fill(NaN);
    for (let i = 1; i < kl.length; i++) {
      const pc = kl[i - 1].close;
      tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
    }
    const atr = new Array<number>(kl.length).fill(NaN);
    if (kl.length > 14) {
      let s = 0;
      for (let i = 1; i <= 14; i++) s += tr[i];
      atr[14] = s / 14;
      for (let i = 15; i < kl.length; i++) atr[i] = (atr[i - 1] * 13 + tr[i]) / 14;
    }
    S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr, rsi: rsi7Wilder(closes) });
  }

  // Per-pair 4h EMA75 verdicts (live path: emaSmaSeeded on 240 closed bars).
  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    const v: ("up" | "down" | "flat")[] = closes.map((c, i) => {
      const ev = e[i];
      if (!Number.isFinite(ev)) return "flat";
      return ev > c ? "down" : ev < c ? "up" : "flat";
    });
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v });
  }
  const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = verdict75.get(p);
    if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };

  // BTC regime series (wired-gate parity: emaSeeded), slope per 4h bar.
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcSlope = btcT.map((_, i) => {
    if (i < BTC_REGIME_LOOKBACK) return NaN;
    const now = btcE[i], before = btcE[i - BTC_REGIME_LOOKBACK];
    return Number.isFinite(now) && Number.isFinite(before) && before > 0 ? (100 * (now - before)) / before : NaN;
  });
  const btcRegimeAt = (time: number, th: number, lb: number): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return undefined;
    // Recompute slope at this bar with the arm's lookback.
    const i = best;
    if (i < lb) return undefined;
    const now = btcE[i], before = btcE[i - lb];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > th ? "up" : s < -th ? "down" : "chop";
  };
  void btcSlope;

  interface Arm { name: string; use75: boolean; regime: { th: number; lb: number } | null }
  const ARMS: Arm[] = [
    { name: "none (context)", use75: false, regime: null },
    { name: "BASE (4h-75)", use75: true, regime: null },
    { name: "BASE+REGIME", use75: true, regime: { th: BTC_REGIME_TH_PCT, lb: BTC_REGIME_LOOKBACK } },
    { name: "BASE+REGIME ±0.25%", use75: true, regime: { th: 0.25, lb: 18 } },
    { name: "BASE+REGIME ±1.0%", use75: true, regime: { th: 1.0, lb: 18 } },
    { name: "BASE+REGIME 12b", use75: true, regime: { th: BTC_REGIME_TH_PCT, lb: 12 } },
    { name: "BASE+REGIME 24b", use75: true, regime: { th: BTC_REGIME_TH_PCT, lb: 24 } },
  ];

  const book = (arm: Arm): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const side: Side = eF[i] > eS[i] ? "LONG" : "SHORT";
        if (!signalAt(kl, i, eF, eS, atr, side)) continue;
        if (side === "LONG" && Number.isFinite(rsi[i]) && rsi[i] > RSI_MAX) continue;
        if (arm.use75) {
          const v = lookup75(p, t);
          if (v !== undefined) {
            if (side === "LONG" && v === "down") continue;
            if (side === "SHORT" && v === "up") continue;
          }
        }
        if (arm.regime) {
          const r = btcRegimeAt(t, arm.regime.th, arm.regime.lb);
          if (r) {
            if (side === "LONG" && r === "chop") continue;
            if (side === "SHORT" && r === "up") continue;
          }
        }
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const stats = (ts: Trade[]) => {
    const n = ts.length || 1;
    const net = ts.reduce((a, t) => a + t.r, 0);
    const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    return { n: ts.length, net, netPerT: net / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n, maxDD: dd };
  };
  const mp = (a: Trade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);

  const books = new Map<string, Trade[]>();
  for (const a of ARMS) books.set(a.name, book(a));

  const base = stats(books.get("BASE (4h-75)")!);
  console.log(`BASE (shipped layer2 surrogate): ${base.n}t · ${r3(base.netPerT)}/t · net ${base.net >= 0 ? "+" : ""}${base.net.toFixed(1)}R · WR ${base.wr.toFixed(1)}% · DD ${base.maxDD.toFixed(0)}R\n`);
  console.log(`arm                     |    n   |  net R  |  net/t  |   Δ    |  WR  |  maxDD |  null t |  OOS   |   IS`);
  for (const a of ARMS) {
    const tr = books.get(a.name)!;
    const s = stats(tr);
    const isPrimary = a.name === "BASE+REGIME";
    const nt = NaN;
    void nt;
    // Null only for the primary (cost): day-clustered placebo.
    let nullT = NaN;
    if (isPrimary) {
      const strata = new Map<string, Trade[]>();
      for (const t of tr) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const arr = strata.get(k) ?? []; arr.push(t); strata.set(k, arr); }
      const daySum = new Map<string, number>();
      for (const [, arr] of strata) {
        if (arr.length < 2) continue;
        const mean = arr.reduce((x, v) => x + v.r, 0) / arr.length;
        for (const t of arr) { const day = new Date(t.t).toISOString().slice(0, 10); daySum.set(day, (daySum.get(day) ?? 0) + (t.r - mean)); }
      }
      const ds = [...daySum.values()];
      if (ds.length >= 2) {
        const m = ds.reduce((x, v) => x + v, 0) / ds.length;
        const sd = Math.sqrt(ds.reduce((x, v) => x + (v - m) ** 2, 0) / (ds.length - 1));
        nullT = sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
      }
    }
    const oos = tr.filter((t) => t.t < IS_START), is = tr.filter((t) => t.t >= IS_START);
    console.log(`${a.name.padEnd(23)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${r3(s.netPerT - base.netPerT)} | ${s.wr.toFixed(0).padStart(3)}% | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nullT) ? (nullT >= 0 ? "+" : "") + nullT.toFixed(2) : "  —").padStart(7)} | ${r3(mp(oos))} | ${r3(mp(is))}`);
  }

  // Blocked cohort (primary off BASE).
  const baseTr = books.get("BASE (4h-75)")!;
  const primary = ARMS.find((a) => a.name === "BASE+REGIME")!;
  const baseSet = new Set(baseTr.map((t) => `${t.pair}|${t.t}|${t.side}`));
  const keptSet = new Set(books.get(primary.name)!.map((t) => `${t.pair}|${t.t}|${t.side}`));
  const blocked = baseTr.filter((t) => !keptSet.has(`${t.pair}|${t.t}|${t.side}`));
  const bs = stats(blocked);
  console.log(`\nblocked cohort (BASE → BASE+REGIME): ${bs.n}t · net ${bs.net >= 0 ? "+" : ""}${bs.net.toFixed(1)}R · WR ${bs.wr.toFixed(1)}% · avg ${r3(bs.netPerT)}/t`);

  // Primary breakdowns: month + side×regime.
  const trP = books.get(primary.name)!;
  const months = new Map<string, Trade[]>();
  for (const t of trP) { const m = new Date(t.t).toISOString().slice(0, 7); (months.get(m) ?? months.set(m, []).get(m)!).push(t); }
  console.log("\nBASE+REGIME by month:");
  for (const m of [...months.keys()].sort()) {
    const s = stats(months.get(m)!);
    console.log(`  ${m}  ${String(s.n).padStart(4)}t  ${r3(s.netPerT).padStart(8)}/t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(6)}R`);
  }
  const rg: Record<string, Trade[]> = { up: [], down: [], chop: [] };
  for (const t of trP) { const r = btcRegimeAt(t.t, BTC_REGIME_TH_PCT, BTC_REGIME_LOOKBACK) ?? "chop"; rg[r].push(t); }
  console.log("BASE+REGIME side×regime:");
  for (const r of ["up", "down", "chop"] as const) {
    for (const side of ["LONG", "SHORT"] as const) {
      const s = stats(rg[r].filter((t) => t.side === side));
      console.log(`  ${side.padEnd(5)} ${r.padEnd(4)} ${String(s.n).padStart(5)}t  ${r3(s.netPerT).padStart(8)}/t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(6)}R  WR ${s.wr.toFixed(1)}%`);
    }
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
