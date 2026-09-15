/**
 * HOLDOUT LAB — one-shot test of the frozen RSI-length candidates on data the
 * selection process never touched. (2026-09-14)
 *
 * Era: 2025-10-01 → 2026-02-27 (MEXC contract history floor is 2025-09-17/18;
 * two days of headroom for the 200-bar 15m warmup). Universe: every pair with
 * enough bars — the book did not exist in this era, so no universeAt gating.
 * IS/OOS split at 2025-12-15, declared before the run.
 *
 * Arms (frozen from the 2026-03→09 grid, no re-picking allowed):
 *   L2 base (no div gate) · 5/14 E10 f3 (ship candidate) · 5/14 E12 f3 ·
 *   8/28 E4 f3 · 6/28 E8 f3
 *
 * Parity mode (HOLDOUT=0): the same code runs on the 2026-03-01→09-12 era and
 * MUST reproduce the known numbers bit-for-bit (+161.0 / +200.3 / +220.1 /
 * +214.9) — proving the transcription before the holdout numbers are read.
 * Usage: HOLDOUT=0 bun run src/lib/run-holdout-2025-lab.ts   (parity)
 *        HOLDOUT=1 bun run src/lib/run-holdout-2025-lab.ts   (the one-shot)
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

const HOLDOUT = process.env.HOLDOUT === "1";
const ERA_START = HOLDOUT ? Date.parse("2025-10-01T00:00:00Z") : Date.parse("2026-03-01T00:00:00Z");
const ERA_END = HOLDOUT ? Date.parse("2026-02-27T12:00:00Z") : Date.parse("2026-09-12T12:00:00Z");
const IS_SPLIT = HOLDOUT ? Date.parse("2025-12-15T00:00:00Z") : Date.parse("2026-06-01T00:00:00Z");
const T_AUG = HOLDOUT ? Date.parse("2026-01-15T00:00:00Z") : Date.parse("2026-08-01T00:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;
// Era-mode universe (parity): the shipped rolling-universe history, bit-for-bit
// from the rsidiv lab. Holdout mode has no universe gating — the book did not
// exist in 2025; every pair with data trades.
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => !HOLDOUT ? (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p)) : true;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25, "BTC"])];
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
  advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorLongThreshold: 2, advisorShortThreshold: 1,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorRsiDivFast: 5, advisorRsiDivSlow: 14,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;
const CFG_1H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 12, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
  advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorLongThreshold: 3.5, advisorShortThreshold: 2.5,
  advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 0,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;

const toStored = (s: NonNullable<ReturnType<typeof evaluateAdvisor>>): StoredAdvisorMetrics => ({
  longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
  shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
});

function rsiWilder(src: number[], period: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  if (src.length <= period) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) { const ch = src[i] - src[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= period; l /= period;
  out[period] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = period + 1; i < src.length; i++) {
    const ch = src[i] - src[i - 1];
    g = (g * (period - 1) + Math.max(ch, 0)) / period;
    l = (l * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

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

interface Vt { t: number[]; m: (StoredAdvisorMetrics | undefined)[] }

function advisorTimeline(kl: Kline[], cfg: typeof CFG_4H | typeof CFG_1H, winBars: number): Vt {
  const t: number[] = [], m: (StoredAdvisorMetrics | undefined)[] = [];
  for (let i = 0; i < kl.length; i++) {
    t.push(kl[i].closeTime);
    const from = Math.max(0, i - winBars + 1);
    const w = kl.slice(from, i + 1);
    const st = w.length >= 120 ? evaluateAdvisor(w, cfg) : undefined;
    m.push(st ? toStored(st) : undefined);
  }
  return { t, m };
}

const lookupVt = (v: Vt | undefined, time: number): StoredAdvisorMetrics | undefined => {
  if (!v) return undefined;
  let lo = 0, hi = v.t.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (v.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best >= 0 ? v.m[best] : undefined;
};

function stats(tr: Trade[]) {
  let net = 0, wins = 0, peak = 0, dd = 0, cum = 0;
  for (const t of tr) { net += t.r; cum += t.r; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; if (t.r > 0) wins++; }
  return { n: tr.length, net, netPerT: tr.length ? net / tr.length : NaN, wr: tr.length ? (100 * wins) / tr.length : NaN, maxDD: dd };
}
function nullT(tr: Trade[]): number {
  if (tr.length < 30) return NaN;
  const byDay = new Map<string, number[]>();
  for (const t of tr) {
    const d = new Date(t.t).toISOString().slice(0, 10);
    (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(t.r);
  }
  const means: number[] = [];
  for (const v of byDay.values()) means.push(v.reduce((a, b) => a + b, 0) / v.length);
  const n = means.length;
  const mu = means.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(means.reduce((a, b) => a + (b - mu) ** 2, 0) / Math.max(1, n - 1));
  return sd > 0 ? (mu / sd) * Math.sqrt(n) : NaN;
}
const winNet = (tr: Trade[], a: number, b: number) => tr.filter((t) => t.t >= a && t.t < b).reduce((x, t) => x + t.r, 0);

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ ${HOLDOUT ? "HOLDOUT 2025-10-01 → 2026-02-27" : "PARITY era 2026-03-01 → 2026-09-12"} ════════\n`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of DATA_PAIRS) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC {
    kl: Kline[]; e7: number[]; e30: number[]; atr: number[]; rsi7: number[];
    divRsi: Map<string, number[]>;
  }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
    if (p === "BTC") continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const opens = kl.map((k) => k.open);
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
    const divRsi = new Map<string, number[]>();
    for (const rf of [3, 5, 6, 8]) for (const rs of [10, 14, 21, 28]) if (rs > rf) {
      const a = rsiWilder(opens, rf), b = rsiWilder(opens, rs);
      divRsi.set(`${rf}/${rs}`, a.map((v, i) => v - b[i]));
    }
    S.set(p, { kl, e7: ema(closes, 7), e30: ema(closes, 30), atr, rsi7: rsi7Wilder(closes), divRsi });
  }
  console.log(`pairs with data: ${S.size}`);

  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v: closes.map((c, i) => { const ev = e[i]; return !Number.isFinite(ev) ? "flat" : ev > c ? "down" : ev < c ? "up" : "flat"; }) });
  }
  const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = verdict75.get(p);
    if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcRegimeAt = (time: number): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || best < BTC_REGIME_LOOKBACK) return undefined;
    const i = best, now = btcE[i], before = btcE[i - BTC_REGIME_LOOKBACK];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > BTC_REGIME_TH_PCT ? "up" : s < -BTC_REGIME_TH_PCT ? "down" : "chop";
  };
  const vt4h = new Map<string, Vt>();
  for (const [p, kl] of k4h) { if (p !== "BTC") vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS)); }
  let btc1h: Kline[] | undefined;
  try { btc1h = toK(await getCachedKlines("BTC", "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); } catch { /* */ }
  const vt1hBtc = btc1h && btc1h.length >= 120 ? advisorTimeline(btc1h, CFG_1H, ADV_1H_BARS) : undefined;
  console.log(`HTF timelines ready (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // The layer2-exact generator (bit-for-bit from the rsidiv lab, incl. the
  // PASS G rsiKey hook the frozen arms use).
  const l2Book = (
    withExtreme: boolean, ext: number, fresh: number, rsiKey: string,
  ): Trade[] => {
    const out: Trade[] = [];
    for (const [p, pc] of S) {
      const { kl, e7, e30, atr, rsi7 } = pc;
      const gate = pc.divRsi.get(rsiKey);
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const ef = e7[i], es = e30[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        const side: Side = ef > es ? "LONG" : "SHORT";
        if (side === "LONG" && !(ef > es)) continue;
        if (side === "SHORT" && !(ef < es)) continue;
        const last = kl[i].close;
        if (ef <= 0 || last <= 0) continue;
        const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
        if (stretch > 1.5) continue;
        const a = atr[i];
        if (Number.isFinite(a) && a > 0) {
          const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
          const atrPct = (a / kl[i].close) * 100;
          if (rangePct / atrPct > 2.0) continue;
        }
        if (side === "LONG" && Number.isFinite(rsi7[i]) && rsi7[i] > 78) continue;
        if (withExtreme) {
          let has = false;
          for (let j = Math.max(0, i - fresh + 1); j <= i; j++) {
            const v = gate ? gate[j] : NaN;
            if (!Number.isFinite(v)) continue;
            if ((side === "LONG" && v <= -ext) || (side === "SHORT" && v >= ext)) { has = true; break; }
          }
          if (!has) continue;
        }
        const g = lookup75(p, t);
        if (g !== undefined && ((side === "LONG" && g === "down") || (side === "SHORT" && g === "up"))) continue;
        const av = advisorVetoForMode(lookupVt(vt4h.get(p), t), undefined, side, side === "LONG" ? 2 : 1, "pair");
        if (av.status === "veto") continue;
        const a1 = advisorVetoForMode(undefined, lookupVt(vt1hBtc, t), side, side === "LONG" ? 3.5 : 2.5, "btc");
        if (a1.status === "veto") continue;
        const r = btcRegimeAt(t);
        if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up") || r === "down")) continue;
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

  const ARMS: { name: string; run: () => Trade[] }[] = [
    { name: "L2 base (no gate)", run: () => l2Book(false, 0, 0, "5/14") },
    { name: "5/14 E10 f3", run: () => l2Book(true, 10, 3, "5/14") },
    { name: "5/14 E12 f3", run: () => l2Book(true, 12, 3, "5/14") },
    { name: "8/28 E4 f3", run: () => l2Book(true, 4, 3, "8/28") },
    { name: "6/28 E8 f3", run: () => l2Book(true, 8, 3, "6/28") },
  ];
  console.log(`\narm               |    n   |  net R  |  net/t  |   WR   |  H1 (${HOLDOUT ? "Oct-Dec" : "Mar-May"}) |  H2 (${HOLDOUT ? "Jan-Feb" : "Jun-Sep"}) |   DD   | null t | IS/OOS`);
  for (const arm of ARMS) {
    const tr = arm.run().sort((a, b) => a.t - b.t);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_SPLIT).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_SPLIT).length);
    const oos = tr.filter((t) => t.t >= IS_SPLIT).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_SPLIT).length);
    const nt = nullT(tr);
    console.log(`${arm.name.padEnd(17)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${winNet(tr, ERA_START, IS_SPLIT).toFixed(1).padStart(8)} | ${winNet(tr, IS_SPLIT, ERA_END).toFixed(1).padStart(8)} | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "—").padStart(6)} | ${r3(is)}→${r3(oos)}`);
  }

  // Per-pair concentration diagnostic for the ship candidate (broad bleed =
  // regime; concentrated bleed = pair-specific poison, a different problem).
  const e10 = ARMS[1].run();
  const perPair = new Map<string, { n: number; net: number }>();
  for (const t of e10) { const e = perPair.get(t.pair) ?? { n: 0, net: 0 }; e.n++; e.net += t.r; perPair.set(t.pair, e); }
  const rows = [...perPair.entries()].sort((a, b) => a[1].net - b[1].net);
  console.log(`\nE10·f3 per-pair (holdout): best 5 / worst 5 of ${rows.length}`);
  for (const [p, e] of rows.slice(0, 5)) console.log(`  ${p.padEnd(9)} ${String(e.n).padStart(4)}t ${e.net >= 0 ? "+" : ""}${e.net.toFixed(1)}R`);
  for (const [p, e] of rows.slice(-5)) console.log(`  ${p.padEnd(9)} ${String(e.n).padStart(4)}t ${e.net >= 0 ? "+" : ""}${e.net.toFixed(1)}R`);
  const pos = rows.filter(([, e]) => e.net > 0).length;
  console.log(`  pairs positive: ${pos}/${rows.length}`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
