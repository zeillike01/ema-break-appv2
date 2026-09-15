/**
 * VERIFY: the proxy veto book improved (−0.059 → −0.028 net/t) even though its
 * kept subset is independently WORSE per signal (−0.065 vs −0.033 incR). Before
 * reporting that as real, decompose it: how many trades do the two books share,
 * and where does the P&L difference come from — shared trades, or entries the
 * veto substituted in?
 *
 * Usage: bun run src/lib/verify-veto-overlap.ts
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, proxySignalAt, macdHistogram, PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const VOL_MA = 14, VOL_MULT = 1.5;
const ENTRY_COST_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H" };
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };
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
interface Sig { pair: string; idx: number; side: Side; t: number; volOk: boolean }

function ratchetExit(kl: Kline[], start: number, entry: number, side: Side) {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    const level = armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = ENTRY_COST_R + STOP_COST_R + fund;
      return { r: (armed ? 0.8 : -1) - cost, exitIdx: i, why: armed ? "LOCK" : "SL", cost };
    }
    if (!armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = ENTRY_COST_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP", cost };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: runR - (ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j, why: "TIME", cost: ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R };
}
function mkLookup(m: Map<number, StoredAdvisorMetrics>) {
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number) => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]) : undefined;
  };
}

async function main() {
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"], since1h = ERA_START - 600 * TF_MS["1h"], since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), CFG_4H);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    lookups.set(`4h:${p}`, mkLookup(m));
  }
  for (const [p, kl] of k1h) {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), CFG_1H);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    lookups.set(`1h:${p}`, mkLookup(m));
  }
  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair); if (!e) return true;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get(`4h:BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  const books: Map<string, { kl: Kline[]; sigs: Sig[] }>[] = [new Map(), new Map()];
  const from = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const volMA = new Array<number>(kl.length).fill(NaN);
    for (let i = VOL_MA - 1; i < kl.length; i++) {
      let s = 0; for (let j = i - VOL_MA + 1; j <= i; j++) s += kl[j].volume;
      volMA[i] = s / VOL_MA;
    }
    const hist = macdHistogram(closes), emaF = emaSeeded(closes, PROXY_EMA_FAST), emaS = emaSeeded(closes, PROXY_EMA_SLOW);
    const all: Sig[] = [], vetoOk: Sig[] = [];
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
      if (!s || !allowed75(p, s.side, t) || !advisorOk(p, s.side, t)) continue;
      const volOk = volMA[i] > 0 && kl[i].volume >= VOL_MULT * volMA[i];
      const sig: Sig = { pair: p, idx: i + 1, side: s.side, t, volOk };
      all.push(sig);
      if (volOk) vetoOk.push(sig);
    }
    books[0].set(p, { kl, sigs: all });
    books[1].set(p, { kl, sigs: vetoOk });
  }

  const run = (b: Map<string, { kl: Kline[]; sigs: Sig[] }>) => {
    const trades: { key: string; r: number; t: number; why: string }[] = [];
    for (const { kl, sigs } of b.values()) {
      let busy = -1, flatFrom = -Infinity;
      for (const s of sigs) {
        if (s.idx >= kl.length - 1 || s.idx <= busy || s.t < flatFrom) continue;
        const ex = ratchetExit(kl, s.idx, kl[s.idx].open, s.side);
        trades.push({ key: `${s.pair}:${s.idx}`, r: ex.r, t: s.t, why: ex.why });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return trades;
  };
  const noVeto = run(books[0]), veto = run(books[1]);
  const sum = (a: typeof noVeto) => a.reduce((s, t) => s + t.r, 0);
  const noVetoKeys = new Set(noVeto.map((t) => t.key));
  const shared = veto.filter((t) => noVetoKeys.has(t.key));
  const newTrades = veto.filter((t) => !noVetoKeys.has(t.key));
  const vetoKeys = new Set(veto.map((t) => t.key));
  const dropped = noVeto.filter((t) => !vetoKeys.has(t.key));

  console.log(`no-veto book: ${noVeto.length} trades, ${sum(noVeto).toFixed(1)}R (${(sum(noVeto) / noVeto.length).toFixed(3)}/t)`);
  console.log(`veto book:    ${veto.length} trades, ${sum(veto).toFixed(1)}R (${(sum(veto) / veto.length).toFixed(3)}/t)`);
  console.log(`\ndecomposition of the veto book's ${sum(veto).toFixed(1)}R:`);
  console.log(`  shared trades (in both books):   ${shared.length} → ${sum(shared).toFixed(1)}R (${(sum(shared) / (shared.length || 1)).toFixed(3)}/t)`);
  console.log(`  substituted trades (veto only):  ${newTrades.length} → ${sum(newTrades).toFixed(1)}R (${(sum(newTrades) / (newTrades.length || 1)).toFixed(3)}/t)`);
  console.log(`  dropped trades (no-veto only):   ${dropped.length} → ${sum(dropped).toFixed(1)}R (${(sum(dropped) / (dropped.length || 1)).toFixed(3)}/t)`);
  console.log(`\nper-half of the substituted trades:`);
  for (const [lbl, lo, hi] of [["OOS", ERA_START, IS_START], ["IS", IS_START, ERA_END]] as const) {
    const nt = newTrades.filter((t) => t.t >= lo && t.t < hi);
    const dt = dropped.filter((t) => t.t >= lo && t.t < hi);
    console.log(`  ${lbl}: substituted ${nt.length} → ${sum(nt).toFixed(1)}R · dropped ${dt.length} → ${sum(dt).toFixed(1)}R`);
  }
  const mix = (a: typeof noVeto) => {
    const m: Record<string, number> = {};
    for (const t of a) m[t.why] = (m[t.why] ?? 0) + 1;
    return Object.entries(m).map(([k, v]) => `${k} ${((v / a.length) * 100).toFixed(0)}%`).join(" · ");
  };
  console.log(`\nexit mix — no-veto: ${mix(noVeto)}`);
  console.log(`exit mix — veto:    ${mix(veto)}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
