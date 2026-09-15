/**
 * PROXY × RSI-DIV SOLO + SMART VOLUME MACD — confirmation + trigger lab. (2026-09-14)
 *
 * The question: can the user's Smart Volume MACD (netFlow = vol*(2*pos-1),
 * pos = (close-low)/(high-low), MACD of the flow) rescue the RSI-Div solo
 * trigger as a signal-candle confirmation — and is SmartVol a better raw
 * trigger than MACD 15/26/11?
 *
 * Rails bit-for-bit from run-proxy-divtrigger-lab.ts: FIXED 1.5/2.5 exits,
 * 150-bar hold, 60-min cooldown, EMA75 + armed 4H/1H advisors + BTC-regime
 * side gate P always on. Parity: R0 (macd trigger, 7/30, tight-ATR) must
 * reproduce 1,022t/+0.140 bit-for-bit before any number is read.
 *
 * Arms:
 *   R0  proxy as-is (macd trigger)          [parity anchor]
 *   D1  div solo                             [reference: −0.098 era / −0.156 holdout]
 *   SV-grid: div solo + SmartVol confirmation on the signal candle,
 *           18 (f/s/g) cells × sign mode + cross mode on a few
 *   T1  SmartVol 6/26/10 cross solo + 7/30 + tight-ATR   [trigger swap reference]
 *   T2  SmartVol 6/26/10 cross solo (no 730, no tATR)    [isolated]
 *
 * Usage: bun run src/lib/run-proxy-div-smartvol-lab.ts            (era + parity)
 *        HOLDOUT=1 bun run src/lib/run-proxy-div-smartvol-lab.ts  (holdout one-shot)
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const HOLDOUT = process.env.HOLDOUT === "1";
const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = HOLDOUT ? Date.parse("2025-10-01T00:00:00Z") : Date.parse("2026-03-01T00:00:00Z");
const ERA_END = HOLDOUT ? Date.parse("2026-02-27T12:00:00Z") : Date.parse("2026-09-12T12:00:00Z");
const IS_START = HOLDOUT ? Date.parse("2025-12-15T00:00:00Z") : Date.parse("2026-06-01T00:00:00Z");
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = HOLDOUT ? SEP11_25_SNAPSHOT : [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => HOLDOUT ? true : (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");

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

function exitFor(kl: Kline[], start: number, entry: number, side: Side) {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (TAKER_ENTRY_R + STOP_COST_R + fund), exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund), exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: runR - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j };
}
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number }
function stats(ts: BT[]) {
  const n = ts.length || 1;
  const net = ts.reduce((a, t) => a + t.r, 0);
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pk = 0, dd = 0;
  for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd };
}
function nullT(trades: BT[]): number {
  const strata = new Map<string, BT[]>();
  for (const t of trades) {
    const day = new Date(t.t).toISOString().slice(0, 10);
    (strata.get(day) ?? strata.set(day, []).get(day)!).push(t);
  }
  const ds: number[] = [];
  for (const [, arr] of strata) {
    if (arr.length < 2) continue;
    ds.push(arr.reduce((a, x) => a + x.r, 0));
  }
  if (ds.length < 2) return NaN;
  const m = ds.reduce((a, x) => a + x, 0) / ds.length;
  const sd = Math.sqrt(ds.reduce((a, x) => a + (x - m) ** 2, 0) / (ds.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ ${HOLDOUT ? "HOLDOUT 2025-10-01 → 2026-02-27" : "ERA + PARITY 2026-03-01 → 2026-09-12"} — div solo × SmartVol MACD ════════`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  const since1h = ERA_START - 600 * H1;
  const since4h = ERA_START - 300 * H4;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of k4h) base4h.set(p, advisorStates(kl, CFG_4H));
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  const base1hBtc = advisorStates(btc1hKl, CFG_1H);

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, 75);
  const btcT = btcKl.map((k) => k.closeTime);
  const regimeP = (t: number): "up" | "down" | "chop" => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 18 || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - 18])) return "chop";
    const slope = (btcEma75[best] - btcEma75[best - 18]) / btcEma75[best - 18];
    return slope > 0.005 ? "up" : slope < -0.005 ? "down" : "chop";
  };
  const regimeOkP = (side: Side, t: number): boolean => {
    const r = regimeP(t);
    if (side === "LONG") return r !== "chop";
    return r !== "up";
  };

  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  const armed4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
  const base1hBtcAt = mkLookup(base1hBtc);
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(armed4hAt.get(pair)?.(t), armed4hAt.get("BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    if (!e) return true;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };

  interface PC {
    kl: Kline[]; hist: Map<string, number[]>; svHist: Map<string, number[]>;
    emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[]; divO: number[];
  }
  const S = new Map<string, PC>();
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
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
    const atrSma = new Array<number>(kl.length).fill(NaN);
    for (let i = 19; i < kl.length; i++) {
      let s = 0, ok = true;
      for (let j = i - 19; j <= i; j++) { const v = atr[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; }
      if (ok) atrSma[i] = s / 20;
    }
    const hist = new Map<string, number[]>();
    {
      const [f, slw, g] = [15, 26, 11];
      const fastArr = emaSeeded(closes, f), slowArr = emaSeeded(closes, slw);
      const line = fastArr.map((v, i) => v - slowArr[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      hist.set("15/26/11", line.map((v, i) => v - sig[i]));
    }
    // Smart Volume MACD: netFlow = vol * (2*pos - 1), pos = (close-low)/(high-low).
    const vols = kl.map((k) => k.volume ?? k.quoteVolume ?? 0);
    const netFlow = kl.map((k, i) => {
      const rng = k.high - k.low;
      const pos = rng > 0 ? (k.close - k.low) / rng : 0.5;
      return vols[i] * (2 * pos - 1);
    });
    const svHist = new Map<string, number[]>();
    for (const [f, s, g] of [[6, 21, 9], [6, 21, 10], [6, 26, 9], [6, 26, 10], [6, 34, 9], [6, 34, 10], [8, 21, 9], [8, 21, 10], [8, 26, 9], [8, 26, 10], [8, 34, 9], [8, 34, 10], [12, 21, 9], [12, 21, 10], [12, 26, 9], [12, 26, 10], [12, 34, 9], [12, 34, 10]] as const) {
      const fastArr = emaSeeded(netFlow, f), slowArr = emaSeeded(netFlow, s);
      const line = fastArr.map((v, i) => v - slowArr[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      svHist.set(`${f}/${s}/${g}`, line.map((v, i) => v - sig[i]));
    }
    const r5o = rsiWilder(opens, 5), r14o = rsiWilder(opens, 14);
    S.set(p, { kl, hist, svHist, emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma, divO: r5o.map((v, i) => v - r14o[i]) });
  }
  console.log(`pairs with data: ${S.size} · 4H states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  type Trigger = "macd" | "div" | "sv";
  type Conf = "none" | "svsign" | "svcross";
  const book = (trigger: Trigger, conf: Conf, svKey: string, use730: boolean, tightAtr: boolean): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, svHist, emaF, emaS, atr, atrSma, divO } = pc;
      const h = hist.get("15/26/11")!;
      const sv = svHist.get(svKey)!;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const ef = emaF[i], es = emaS[i];
        let side: Side | null = null;
        if (trigger === "macd") {
          const hp = h[i - 1], hc = h[i];
          if (!Number.isFinite(hp) || !Number.isFinite(hc) || !Number.isFinite(ef) || !Number.isFinite(es)) continue;
          if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
          else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        } else if (trigger === "div") {
          let longHit = false, shortHit = false;
          for (let j = Math.max(0, i - 2); j <= i; j++) {
            const v = divO[j];
            if (!Number.isFinite(v)) continue;
            if (v <= -10) longHit = true;
            else if (v >= 10) shortHit = true;
          }
          if (longHit && !shortHit) side = "LONG";
          else if (shortHit && !longHit) side = "SHORT";
        } else {
          // SmartVol cross solo: side-agreeing hist flip on the just-closed bar.
          const hp = sv[i - 1], hc = sv[i];
          if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
          if (!use730) { /* pure flow trigger */ }
          if (hp < 0 && hc >= 0) side = "LONG";
          else if (hp > 0 && hc <= 0) side = "SHORT";
        }
        if (!side) continue;
        if (conf !== "none") {
          const pv = sv[i - 1], cv = sv[i];
          if (!Number.isFinite(cv)) continue;
          if (conf === "svsign") {
            if (!(side === "LONG" ? cv >= 0 : cv <= 0)) continue;
          } else {
            const ok = Number.isFinite(pv) && (side === "LONG" ? pv < 0 && cv >= 0 : pv > 0 && cv <= 0);
            if (!ok) continue;
          }
        }
        if (use730) {
          if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
          if (side === "LONG" && !(ef > es)) continue;
          if (side === "SHORT" && !(ef < es)) continue;
        }
        if (tightAtr && !(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        if (!allowed75(p, side, t)) continue;
        if (!regimeOkP(side, t)) continue;
        if (!advisorOk(p, side, t)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── Parity (era mode): R0 bit-for-bit ──
  if (!HOLDOUT) {
    const s = stats(book("macd", "none", "6/26/10", true, true));
    const pass = s.n === 1022 && Math.abs(s.netPerT - 0.140) <= 0.0006 + 1e-9;
    console.log(`  PARITY R0  got ${s.n}t/${s.netPerT.toFixed(3)}  exp 1022t/0.140  ${pass ? "✓" : "✗"}`);
    if (!pass) { console.log("\nPARITY FAILED — aborting."); return; }
    console.log("");
  }

  const row = (name: string, tr: BT[]) => {
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${name.padEnd(26)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${s.maxDD.toFixed(0).padStart(4)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "—").padStart(6)} | ${r3(is)}→${r3(oos)}`);
    return s.net;
  };

  console.log(`── SV-grid · div solo + SmartVol confirmation on signal candle · ${HOLDOUT ? "HOLDOUT" : "era"} ──`);
  console.log(`arm                       |    n   |  net R  |  net/t  |   WR   |   DD   | null t | IS/OOS`);
  row("D1 div solo (ref)", book("div", "none", "6/26/10", false, false));
  let bestNet = -Infinity, bestKey = "", bestMode: Conf = "svsign";
  for (const [f, s, g] of [[6, 21, 9], [6, 21, 10], [6, 26, 9], [6, 26, 10], [6, 34, 9], [6, 34, 10], [8, 21, 9], [8, 21, 10], [8, 26, 9], [8, 26, 10], [8, 34, 9], [8, 34, 10], [12, 21, 9], [12, 21, 10], [12, 26, 9], [12, 26, 10], [12, 34, 9], [12, 34, 10]] as const) {
    const key = `${f}/${s}/${g}`;
    const net = row(`+SV ${key} sign`, book("div", "svsign", key, false, false));
    if (net > bestNet) { bestNet = net; bestKey = key; bestMode = "svsign"; }
  }
  for (const key of ["6/21/9", "6/26/10", "8/26/10", "12/26/10"]) {
    const net = row(`+SV ${key} cross`, book("div", "svcross", key, false, false));
    if (net > bestNet) { bestNet = net; bestKey = key; bestMode = "svcross"; }
  }
  console.log(`best SV confirm: ${bestKey} ${bestMode} (net ${bestNet.toFixed(1)}R)`);

  console.log(`\n── best cell with the 7/30 + tight-ATR stack, and SmartVol as trigger ──`);
  row(`D+SV ${bestKey} +730`, book("div", bestMode, bestKey, true, false));
  row(`D+SV ${bestKey} +730+tATR`, book("div", bestMode, bestKey, true, true));
  row("T1 SV 6/26/10 solo +730+tATR", book("sv", "none", "6/26/10", true, true));
  row("T2 SV 6/26/10 solo raw", book("sv", "none", "6/26/10", false, false));
  row("R0 macd as-is (ref)", book("macd", "none", "6/26/10", true, true));

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
