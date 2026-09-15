/**
 * PROXY HOLDOUT + RSI-DIV CONFLUENCE — two questions, one lab. (2026-09-14)
 *
 * Q1 (holdout): does the PROXY book itself survive the 2025-10→2026-02 holdout
 *     that killed the layer2 family? Rails bit-for-bit from
 *     run-btc-regime-gate-lab.ts (armed stack + BTC-regime side gate P =
 *     the live 15/26/11 FIXED config, 1,022t/+0.140 era anchor).
 *
 * Q2 (confluence): does RSI-Div(open) 5/14 (|div|≥10 within fresh=3, trade
 *     direction) and/or fast MACD 6/26/10 cross-agreement ON THE SAME SIGNAL
 *     CANDLE add value as entry confirmation? Signal-candle-only — a flip
 *     without confluence is SKIPPED, never re-timed (re-timing is a different
 *     book). Thresholds are borrowed priors from the layer2 labs: the holdout
 *     is the real test, era numbers are direction only.
 *
 * Parity gates before anything is trusted (era mode):
 *   OFF-family 4 anchors + armed-base anchors + regime-P arm (1022t/0.140).
 * Usage: bun run src/lib/run-proxy-holdout-confluence-lab.ts            (era+parity)
 *        HOLDOUT=1 bun run src/lib/run-proxy-holdout-confluence-lab.ts  (holdout one-shot)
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

const PARITY_OFF: Record<string, { n: number; netPerT: number }> = {
  "12/26/10:lock": { n: 1694, netPerT: 0.007 },
  "12/26/10:fixed": { n: 1609, netPerT: -0.012 },
  "15/26/11:lock": { n: 1603, netPerT: 0.008 },
  "15/26/11:fixed": { n: 1535, netPerT: 0.020 },
};
const PARITY_ARMED: Record<string, { n: number; netPerT: number }> = {
  "15/26/11:fixed": { n: 1269, netPerT: 0.057 },
  "15/26/11:lock": { n: 1323, netPerT: 0.055 },
};
const PARITY_REGIME_P = { n: 1022, netPerT: 0.140 };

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

function exitFor(kl: Kline[], start: number, entry: number, side: Side, kind: "lock" | "fixed") {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    const level = kind === "lock" && armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = TAKER_ENTRY_R + STOP_COST_R + fund;
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = TAKER_ENTRY_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j };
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
    const key = `${day}|${t.side}`;
    (strata.get(key) ?? strata.set(key, []).get(key)!).push(t);
  }
  const daySum = new Map<string, number>();
  for (const [, arr] of strata) {
    if (arr.length < 2) continue;
    const mean = arr.reduce((a, x) => a + x.r, 0) / arr.length;
    for (const t of arr) {
      const day = new Date(t.t).toISOString().slice(0, 10);
      daySum.set(day, (daySum.get(day) ?? 0) + (t.r - mean));
    }
  }
  const ds = [...daySum.values()];
  if (ds.length < 2) return NaN;
  const m = ds.reduce((a, x) => a + x, 0) / ds.length;
  const sd = Math.sqrt(ds.reduce((a, x) => a + (x - m) ** 2, 0) / (ds.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
}

type Confluence = "none" | "div" | "macd" | "or" | "and";
const CONF_DESC: Record<Confluence, string> = {
  none: "stack as-is",
  div: "RSI-Div(open) 5/14 |div|>=10 fresh3 on signal candle",
  macd: "MACD 6/26/10 flip agrees on signal candle",
  or: "div OR macd-cross (2-of-3 panel)",
  and: "div AND macd-cross (3-of-3 panel)",
};

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ ${HOLDOUT ? "HOLDOUT 2025-10-01 → 2026-02-27" : "ERA + PARITY 2026-03-01 → 2026-09-12"} — proxy × confluence ════════`);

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
  const base4hOff = new Map<string, Map<number, StoredAdvisorMetrics>>();
  const CFG_4H_OFF = { ...CFG_4H, advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 } as const;
  for (const [p, kl] of k4h) {
    base4h.set(p, advisorStates(kl, CFG_4H));
    base4hOff.set(p, advisorStates(kl, CFG_4H_OFF));
  }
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
  const off4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
  for (const [p, m] of base4hOff) off4hAt.set(p, mkLookup(m));
  const base1hBtcAt = mkLookup(base1hBtc);
  const makeAdvisorOk = (armed: boolean) => (pair: string, side: Side, t: number): boolean => {
    const pairAt = armed ? armed4hAt : off4hAt;
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(pairAt.get(pair)?.(t), pairAt.get("BTC")?.(t), side, th4, "both").status === "veto") return false;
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
    kl: Kline[]; hist: Map<string, number[]>; emaF: number[]; emaS: number[];
    atr: number[]; atrSma: number[]; divO: number[];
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
    for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11], [6, 26, 10]] as const) {
      const fastArr = emaSeeded(closes, f), slowArr = emaSeeded(closes, slw);
      const line = fastArr.map((v, i) => v - slowArr[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      hist.set(`${f}/${slw}/${g}`, line.map((v, i) => v - sig[i]));
    }
    const r5o = rsiWilder(opens, 5), r14o = rsiWilder(opens, 14);
    S.set(p, { kl, hist, emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma, divO: r5o.map((v, i) => v - r14o[i]) });
  }
  console.log(`pairs with data: ${S.size} · 4H states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const book = (f: number, g: number, kind: "lock" | "fixed", conf: Confluence, withRegime: boolean, advisorArmed = true): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma, divO } = pc;
      const h = hist.get(`${f}/26/${g}`)!;
      const hc6 = hist.get(`6/26/10`)!;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const hp = h[i - 1], hc = h[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        const ef = emaF[i], es = emaS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
        else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        if (!side) continue;
        if (!allowed75(p, side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        if (withRegime && !regimeOkP(side, t)) continue;
        if (!makeAdvisorOk(advisorArmed)(p, side, t)) continue;
        if (conf !== "none") {
          const dOK = (() => {
            for (let j = Math.max(0, i - 2); j <= i; j++) {
              const v = divO[j];
              if (!Number.isFinite(v)) continue;
              if ((side === "LONG" && v <= -10) || (side === "SHORT" && v >= 10)) return true;
            }
            return false;
          })();
          if (conf === "div" && !dOK) continue;
          if (conf === "macd" || conf === "or" || conf === "and") {
            const p6 = hc6[i - 1], c6 = hc6[i];
            const mOK = Number.isFinite(p6) && Number.isFinite(c6) &&
              (side === "LONG" ? p6 < 0 && c6 >= 0 : p6 > 0 && c6 <= 0);
            if (conf === "macd" && !mOK) continue;
            if (conf === "or" && !(dOK || mOK)) continue;
            if (conf === "and" && !(dOK && mOK)) continue;
          }
        }
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side, kind);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── Parity (era mode only) ──
  if (!HOLDOUT) {
    let parityOk = true;
    const check = (label: string, got: { n: number; netPerT: number }, exp: { n: number; netPerT: number }, tol: number) => {
      const pass = got.n === exp.n && Math.abs(got.netPerT - exp.netPerT) <= tol + 1e-9;
      parityOk = parityOk && pass;
      console.log(`  PARITY ${label.padEnd(22)} got ${got.n}t/${got.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
    };
    const fm = (f: number, g: number, kind: "lock" | "fixed", regime: boolean, armed = true) => stats(book(f, g, kind, "none", regime, armed));
    for (const [key, exp] of Object.entries(PARITY_OFF)) {
      const [fg, kind] = [key.split(":")[0], key.split(":")[1] as "lock" | "fixed"];
      const [f, , g] = fg.split("/").map(Number);
      check(`OFF ${key}`, fm(f, g, kind, false, false), exp, 0.0005);
    }
    for (const [key, exp] of Object.entries(PARITY_ARMED)) {
      const kind = key.split(":")[1] as "lock" | "fixed";
      check(`ARMED ${key}`, fm(15, 11, kind, false), exp, 0.0006);
    }
    check("ARMED+REGIME-P fixed", fm(15, 11, "fixed", true), PARITY_REGIME_P, 0.0006);
    if (!parityOk) { console.log("\nPARITY FAILED — aborting."); return; }
    console.log("  parity ✓ — proxy rails confirmed\n");
  }

  // ── Confluence arms on the live config (15/26/11, armed stack + regime P) ──
  console.log(`── arms · 15/26/11 FIXED · armed stack + regime P · ${HOLDOUT ? "HOLDOUT" : "era"} ──`);
  console.log(`confluence |    n   |  net R  |  net/t  |   WR   |   DD   | null t | IS/OOS`);
  const results = new Map<Confluence, BT[]>();
  for (const conf of ["none", "div", "macd", "or", "and"] as const) {
    const tr = book(15, 11, "fixed", conf, true).sort((a, b) => a.t - b.t);
    results.set(conf, tr);
    const s = stats(tr);
    const is = tr.filter((t) => t.t < IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t < IS_START).length);
    const oos = tr.filter((t) => t.t >= IS_START).reduce((x, t) => x + t.r, 0) / Math.max(1, tr.filter((t) => t.t >= IS_START).length);
    const nt = nullT(tr);
    console.log(`${CONF_DESC[conf].padEnd(56)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(5)}% | ${s.maxDD.toFixed(0).padStart(4)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "—").padStart(6)} | ${r3(is)}→${r3(oos)}`);
  }
  // Hmm: header says confluence but CONF_DESC is long — print compact names instead.
  console.log(`\n(compact) none=A0 · div=A1 · macd=A2 · or=A3 · and=A4`);

  // ── Cohorts: what did each confirmation remove? (poison check) ──
  const key = (t: BT) => `${t.pair}|${t.t}|${t.side}`;
  for (const conf of ["div", "macd", "or", "and"] as const) {
    const kept = new Set(results.get(conf)!.map(key));
    const blocked = results.get("none")!.filter((t) => !kept.has(key(t)));
    const s = stats(blocked);
    const nt = nullT(blocked);
    console.log(`blocked by ${conf.padEnd(4)}: ${String(s.n).padStart(5)}t · ${r3(s.netPerT)}/t · net ${(s.net >= 0 ? "+" : "")}${s.net.toFixed(1)}R · WR ${s.wr.toFixed(1)}% · null t ${Number.isFinite(nt) ? nt.toFixed(2) : "—"}`);
  }

  // ── Exit-kind robustness (lock) for the leading arms ──
  console.log(`\n── LOCK-exit cross-check (same arms) ──`);
  for (const conf of ["none", "div", "or"] as const) {
    const tr = book(15, 11, "lock", conf, true);
    const s = stats(tr);
    console.log(`${conf.padEnd(4)} lock: ${String(s.n).padStart(5)}t · ${r3(s.netPerT)}/t · net ${(s.net >= 0 ? "+" : "")}${s.net.toFixed(1)}R · WR ${s.wr.toFixed(1)}% · DD ${s.maxDD.toFixed(0)}R`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
