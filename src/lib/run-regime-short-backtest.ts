/**
 * REGIME-SHORT BACKTEST — the user's 2026-09-11 spec, replayed on real MEXC
 * klines + funding history across the full tracked universe, with an
 * ablation ladder + one-lever sensitivity sweep (IS/OOS split).
 *
 * Spec under test (SHORT only):
 *   REGIME:   4h close < 4h EMA200 · ADX(14 on 4h) > 20 · funding >= 0
 *   TRIGGER:  15m EMA7 < EMA30 · (EMA7-EMA30) < -0.25×ATR(14)
 *             · close below EMA7 but within 0.5×ATR · no ATR spike > 2×
 *   CONFIRM:  >= 2 of 3:
 *               - order book ask-heavy > 1.5×   → PROXY: bar sell-share
 *                 (high−close)/range > 0.65
 *               - taker sell flow > 60%         → PROXY: strong bearish body
 *                 (open−close)/range > 0.30
 *               - volume > 1.5× 20-bar average  (exact)
 *             (order-book and 5s-tape states have NO history — the proxies
 *             use the signal bar's own price action as the best available
 *             stand-in; disclosed, not hidden)
 *   HTF:      last closed 1h close < 1h EMA25 — FAIL-CLOSED on missing data
 *   ENTRY:    signal-bar close (5-min window + 0.2×ATR drift are live-only —
 *             a bar-close entry is the BEST case: zero delay, zero drift)
 *   RISK:     SL 1.5×ATR · TP 2R · 0.5%/trade · max 3 concurrent shorts
 *             · daily loss cap 3% (= 6R at 0.5%) halts new entries
 *
 * Costs: entry taker 0.06% + 3bps slip; SL exit taker 0.06% + 3bps;
 * TP exit maker 0.02%. Same-bar SL+TP → SL first (pessimistic).
 *
 * IS/OOS: global window split 60/40 by time. The spec is the config (nothing
 * is tuned on IS) — the split tests stability. The sweep section is labeled
 * as exploratory: only variants flagged ✅ after OOS inspection are credible.
 *
 * Usage: bun run src/lib/run-regime-short-backtest.ts
 */

import { fetchKlines } from "./mexc/mexcFetchers";
import { toMexcSymbol } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { LAYER1_PAIRS } from "./tracked-pairs";
import type { Kline } from "./types";
import { COSTS, breakEvenWinRate } from "./costs";

const BARS_15M = 2000; // ≈ 20.8 days
const BARS_1H = 600;
const BARS_4H = 300; // EMA200 needs 200 closed bars + warmup

const ATR_PERIOD = 14;
// Shared cost model (2026-09-11 audit) — one source of truth with every other
// lab and both engines.
const TAKER_FEE = COSTS.takerFeePct / 100;
const MAKER_FEE = COSTS.makerFeePct / 100;
const SLIP = COSTS.entrySlipPct / 100;
const RISK_PCT = 0.005;
const START_BALANCE = 1000;

const EMA_FAST = 7;
const EMA_SLOW = 30;
const MAX_CONCURRENT = 3;
const DAILY_CAP_R = 0.03 / RISK_PCT; // 6R

interface SimTrade {
  coin: string;
  entryTime: number;
  exitTime: number;
  r: number;
  feesR: number;
  reason: "SL" | "TP" | "EOW";
}

interface Spec {
  gapK: number;      // EMA gap threshold × ATR
  stretchK: number;  // max close-below-EMA7 × ATR (99 = off)
  spikeK: number;    // ATR spike blocker ×
  adxMin: number;
  confirmMin: number; // 0..3 confirmations required
  htfOn: boolean;
  regimeOn: boolean;
  slK: number;       // stop × ATR
  tpR: number;       // take-profit in R
}

const BASE: Spec = { gapK: 0.25, stretchK: 0.5, spikeK: 2, adxMin: 20, confirmMin: 2, htfOn: true, regimeOn: true, slK: 1.5, tpR: 2 };

// ── Indicators (Wilder) ──

function wilderAtr(bars: Kline[], period: number): number[] {
  const out: number[] = [];
  let atr = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr =
      i === 0
        ? b.high - b.low
        : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close));
    atr = i === 0 ? tr : (atr * (period - 1) + tr) / period;
    out.push(atr);
  }
  return out;
}

function adx(bars: Kline[], period: number): number[] {
  const n = bars.length;
  const out = new Array<number>(n).fill(NaN);
  if (n < period * 2 + 2) return out;
  const plusDM: number[] = [0];
  const minusDM: number[] = [0];
  const tr: number[] = [bars[0].high - bars[0].low];
  for (let i = 1; i < n; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const dn = bars[i - 1].low - bars[i].low;
    plusDM.push(up > dn && up > 0 ? up : 0);
    minusDM.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close)));
  }
  let atrS = tr.slice(1, period + 1).reduce((a, b) => a + b, 0);
  let pS = plusDM.slice(1, period + 1).reduce((a, b) => a + b, 0);
  let mS = minusDM.slice(1, period + 1).reduce((a, b) => a + b, 0);
  const dxs: number[] = [];
  let dxSum = 0;
  for (let i = period + 1; i < n; i++) {
    atrS = atrS - atrS / period + tr[i];
    pS = pS - pS / period + plusDM[i];
    mS = mS - mS / period + minusDM[i];
    const pdi = atrS > 0 ? (100 * pS) / atrS : 0;
    const mdi = atrS > 0 ? (100 * mS) / atrS : 0;
    const dx = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    dxs.push(dx);
    if (dxs.length === period) {
      out[i] = dxs.reduce((a, b) => a + b, 0) / period;
      dxSum = out[i];
    } else if (dxs.length > period) {
      dxSum = (dxSum * (period - 1) + dx) / period;
      out[i] = dxSum;
    }
  }
  return out;
}

async function fetchFundingHistory(coin: string): Promise<Array<{ ts: number; rate: number }>> {
  try {
    const res = await fetch(
      `https://contract.mexc.com/api/v1/contract/funding_rate/history?symbol=${toMexcSymbol(coin)}&page_num=1&page_size=1000`,
    );
    const json = (await res.json()) as {
      success?: boolean;
      data?: { resultList?: Array<{ settleTime?: number; fundingRate?: number }> };
    };
    const rows = json.data?.resultList ?? [];
    return rows
      .map((r) => ({ ts: Number(r.settleTime ?? 0), rate: Number(r.fundingRate ?? 0) }))
      .filter((r) => r.ts > 0)
      .sort((a, b) => a.ts - b.ts);
  } catch {
    return [];
  }
}

function fundingRateAt(series: Array<{ ts: number; rate: number }>, t: number): number | null {
  let lo = 0;
  let hi = series.length - 1;
  let best: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].ts <= t) {
      best = series[mid].rate;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

interface CoinCtx {
  coin: string;
  bars: Kline[];
  e7: number[];
  e30: number[];
  atr: number[];
  volSma: number[];
  // per-15m-bar index of the last CLOSED bar on the higher TF (-1 = none yet)
  h1Idx: number[];
  h4Idx: number[];
  h1: Kline[];
  h4: Kline[];
  e1h25: number[];
  e4h200: number[];
  adx4: number[];
  funding: Array<{ ts: number; rate: number }>;
}

function lastIndexAt(upper: Kline[], t: number): number {
  // last upper-TF bar CLOSED at or before t (closeTime <= t)
  let lo = 0;
  let hi = upper.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (upper[mid].closeTime <= t) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

async function main(): Promise<void> {
  console.log(`═══════════════════════════════════════════════════════════`);
  console.log(`  REGIME-SHORT BACKTEST — user spec 2026-09-11 (+ sensitivity sweep)`);
  console.log(`  universe ${LAYER1_PAIRS.length} pairs · ${BARS_15M}×15m · fees taker 0.06%+3bps slip / TP maker 0.02%`);
  console.log(`═══════════════════════════════════════════════════════════`);

  const ctxs: CoinCtx[] = [];
  for (const coin of LAYER1_PAIRS) {
    const [a, b, c, f] = await Promise.all([
      fetchKlines(coin, "15m", BARS_15M).catch(() => [] as Kline[]),
      fetchKlines(coin, "1h", BARS_1H).catch(() => [] as Kline[]),
      fetchKlines(coin, "4h", BARS_4H).catch(() => [] as Kline[]),
      fetchFundingHistory(coin),
    ]);
    if (a.length <= 400 || b.length <= 60 || c.length <= 210) continue;
    const closes15 = a.map((x) => x.close);
    const e7 = ema(closes15, EMA_FAST);
    const e30 = ema(closes15, EMA_SLOW);
    const atr = wilderAtr(a, ATR_PERIOD);
    const volSma: number[] = [];
    let volSum = 0;
    for (let i = 0; i < a.length; i++) {
      volSum += a[i].volume;
      if (i >= 20) volSum -= a[i - 20].volume;
      volSma.push(volSum / Math.min(i + 1, 20));
    }
    // Pointer-mapped higher-TF indices per 15m bar (both series sorted).
    const h1Idx: number[] = [];
    const h4Idx: number[] = [];
    let p1 = 0;
    let p4 = 0;
    for (const bar of a) {
      while (p1 < b.length && b[p1].closeTime <= bar.closeTime) p1++;
      while (p4 < c.length && c[p4].closeTime <= bar.closeTime) p4++;
      h1Idx.push(p1 - 1);
      h4Idx.push(p4 - 1);
    }
    ctxs.push({
      coin,
      bars: a,
      e7,
      e30,
      atr,
      volSma,
      h1Idx,
      h4Idx,
      h1: b,
      h4: c,
      e1h25: ema(b.map((x) => x.close), 25),
      e4h200: ema(c.map((x) => x.close), 200),
      adx4: adx(c, 14),
      funding: f,
    });
  }

  let tMin = Infinity;
  let tMax = -Infinity;
  for (const ctx of ctxs) {
    tMin = Math.min(tMin, ctx.bars[0].closeTime);
    tMax = Math.max(tMax, ctx.bars[ctx.bars.length - 1].closeTime);
  }
  const split = tMin + 0.6 * (tMax - tMin);
  console.log(`window ${new Date(tMin).toISOString().slice(0, 10)} → ${new Date(tMax).toISOString().slice(0, 10)} · IS/OOS split ${new Date(split).toISOString().slice(0, 16)}Z`);
  console.log(`coins with full data: ${ctxs.length}/${LAYER1_PAIRS.length} · funding history: ${ctxs.filter((c) => c.funding.length > 0).length}`);

  function simulate(spec: Spec): { trades: SimTrade[]; veto: Record<string, number> } {
    const trades: SimTrade[] = [];
    const veto: Record<string, number> = { trigger: 0, htf: 0, regime: 0, confirm: 0 };
    for (const ctx of ctxs) {
      const { bars, e7, e30, atr, volSma, h1Idx, h4Idx } = ctx;
      let open: { entry: number; sl: number; tp: number; entryBar: number } | null = null;
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        // Resolve open position (SL first — pessimistic).
        if (open) {
          if (b.high >= open.sl) {
            const exit = open.sl * (1 + SLIP);
            const risk = open.sl - open.entry;
            const feesR = (open.entry * (TAKER_FEE + SLIP) + exit * (TAKER_FEE + SLIP)) / risk;
            trades.push({ coin: ctx.coin, entryTime: open.entryBar, exitTime: b.closeTime, r: (open.entry - exit) / risk - feesR, feesR, reason: "SL" });
            open = null;
          } else if (b.low <= open.tp) {
            const risk = open.sl - open.entry;
            const feesR = (open.entry * (TAKER_FEE + SLIP) + open.tp * MAKER_FEE) / risk;
            trades.push({ coin: ctx.coin, entryTime: open.entryBar, exitTime: b.closeTime, r: (open.entry - open.tp) / risk - feesR, feesR, reason: "TP" });
            open = null;
          }
        }
        if (open) continue;
        if (i < 35) continue;
        const atrI = atr[i];
        if (!Number.isFinite(atrI) || atrI <= 0) continue;
        const range = b.high - b.low;
        if (range <= 0) continue;

        // TRIGGER
        if (!(e7[i] < e30[i])) { veto.trigger++; continue; }
        if (!((e7[i] - e30[i]) < -spec.gapK * atrI)) { veto.trigger++; continue; }
        const below = e7[i] - b.close;
        if (!(below > 0 && below <= spec.stretchK * atrI)) { veto.trigger++; continue; }
        if (range > spec.spikeK * atrI) { veto.trigger++; continue; }

        // HTF (fail-closed)
        if (spec.htfOn) {
          const j = h1Idx[i];
          if (j < 25 + 5) { veto.htf++; continue; }
          if (!(ctx.h1[j].close < ctx.e1h25[j])) { veto.htf++; continue; }
        }

        // REGIME
        if (spec.regimeOn) {
          const j4 = h4Idx[i];
          if (j4 < 210 || !Number.isFinite(ctx.adx4[j4])) { veto.regime++; continue; }
          if (!(ctx.h4[j4].close < ctx.e4h200[j4])) { veto.regime++; continue; }
          if (!(ctx.adx4[j4] > spec.adxMin)) { veto.regime++; continue; }
          const fr = fundingRateAt(ctx.funding, b.closeTime);
          if (fr != null && fr < 0) { veto.regime++; continue; }
        }

        // CONFIRMATION ≥N of 3
        if (spec.confirmMin > 0) {
          const sellShare = (b.high - b.close) / range;
          const askHeavy = sellShare > 0.65;
          const takerSell = b.close < b.open && (b.open - b.close) / range > 0.3;
          const volOk = b.volume > 1.5 * volSma[i];
          if ([askHeavy, takerSell, volOk].filter(Boolean).length < spec.confirmMin) { veto.confirm++; continue; }
        }

        const entry = b.close;
        const sl = entry + spec.slK * atrI;
        const tp = entry - spec.tpR * spec.slK * atrI;
        open = { entry, sl, tp, entryBar: b.closeTime };
      }
    }
    return { trades, veto };
  }

  const stats = (ts: SimTrade[]) => {
    const sum = ts.reduce((s, t) => s + t.r, 0);
    const fees = ts.reduce((s, t) => s + t.feesR, 0);
    const wr = ts.length ? (100 * ts.filter((t) => t.r > 0).length) / ts.length : 0;
    return { n: ts.length, sum, fees, wr, avg: ts.length ? sum / ts.length : 0 };
  };
  const dd = (ts: SimTrade[]) => {
    let cum = 0, peak = 0, worst = 0;
    for (const t of [...ts].sort((a, b) => a.entryTime - b.entryTime)) {
      cum += t.r;
      if (cum > peak) peak = cum;
      if (peak - cum > worst) worst = peak - cum;
    }
    return worst;
  };
  const row = (label: string, spec: Spec, showVeto = false) => {
    const { trades, veto } = simulate(spec);
    const sorted = [...trades].sort((a, b) => a.entryTime - b.entryTime);
    // Portfolio overlay: max 3 concurrent + 6R daily cap.
    const kept: SimTrade[] = [];
    const active: number[] = [];
    let dayKey = "";
    let dayR = 0;
    for (const t of sorted) {
      const d = new Date(t.entryTime).toISOString().slice(0, 10);
      if (d !== dayKey) { dayKey = d; dayR = 0; }
      while (active.length && active[0] <= t.entryTime) active.shift();
      if (active.length >= MAX_CONCURRENT) continue;
      if (dayR <= -DAILY_CAP_R) continue;
      kept.push(t);
      active.push(t.exitTime);
      active.sort((a, b) => a - b);
      dayR += t.r;
    }
    const is = stats(kept.filter((t) => t.entryTime < split));
    const oos = stats(kept.filter((t) => t.entryTime >= split));
    const all = stats(kept);
    console.log(`  ${label.padEnd(26)} ${String(all.n).padStart(3)}t · WR ${all.wr.toFixed(0).padStart(3)}% · all ${all.sum >= 0 ? "+" : ""}${all.sum.toFixed(1)}R (fees -${all.fees.toFixed(1)}) · IS ${is.n}t ${is.sum >= 0 ? "+" : ""}${is.sum.toFixed(1)}R (${is.avg.toFixed(2)}/t) · OOS ${oos.n}t ${oos.sum >= 0 ? "+" : ""}${oos.sum.toFixed(1)}R (${oos.avg.toFixed(2)}/t) · DD ${dd(kept).toFixed(1)}R${showVeto ? ` · vetoes t${veto.trigger}/h${veto.htf}/r${veto.regime}/c${veto.confirm}` : ""}`);
    return { is, oos, all };
  };

  console.log(`\n── ABLATION (full spec minus one layer) ──`);
  row("FULL SPEC", BASE, true);
  row("− confirmation (0 of 3)", { ...BASE, confirmMin: 0 });
  row("− regime gates", { ...BASE, regimeOn: false });
  row("− 1H gate", { ...BASE, htfOn: false });
  row("trigger only", { ...BASE, confirmMin: 0, regimeOn: false, htfOn: false });

  console.log(`\n── SENSITIVITY SWEEP (exploratory — one lever at a time) ──`);
  console.log(`  (format: kept-t · all-sumR · IS avgR/t · OOS avgR/t)`);
  row("gap 0.15×ATR", { ...BASE, gapK: 0.15 });
  row("gap 0.35×ATR", { ...BASE, gapK: 0.35 });
  row("gap 0.50×ATR", { ...BASE, gapK: 0.5 });
  row("stretch 1.0×ATR", { ...BASE, stretchK: 1.0 });
  row("stretch 2.0×ATR", { ...BASE, stretchK: 2.0 });
  row("stretch OFF", { ...BASE, stretchK: 99 });
  row("spike 3× (looser)", { ...BASE, spikeK: 3 });
  row("ADX 15", { ...BASE, adxMin: 15 });
  row("ADX 25", { ...BASE, adxMin: 25 });
  row("confirm 1 of 3", { ...BASE, confirmMin: 1 });
  row("confirm 3 of 3", { ...BASE, confirmMin: 3 });
  row("SL 1.2×ATR", { ...BASE, slK: 1.2 });
  row("SL 1.8×ATR", { ...BASE, slK: 1.8 });
  row("TP 1.5R", { ...BASE, tpR: 1.5 });
  row("TP 2.5R", { ...BASE, tpR: 2.5 });
  row("TP 3R", { ...BASE, tpR: 3 });

  console.log(`\n── FEES REALITY CHECK ──`);
  const probe = simulate(BASE);
  const feesPer = probe.trades.length ? probe.trades.reduce((s, t) => s + t.feesR, 0) / probe.trades.length : 0;
  console.log(`  average cost per trade: ${feesPer.toFixed(3)}R → a variant needs OOS avgR > ~${(feesPer + 0.05).toFixed(2)} to clear costs with margin`);
  // Audit fix 2026-09-11 (F-16): make the fee drag unambiguous — with a 2R
  // target and the MEASURED per-trade cost, anything under this win rate is
  // paying fees to test a moving average, not trading an edge.
  const beWr = breakEvenWinRate(2, feesPer) * 100;
  console.log(`  break-even WR at a 2R target, net of costs: ${beWr.toFixed(1)}% — a claimed edge below this is fee drag`);
  console.log(`  at 0.5% risk on $${START_BALANCE}: 1R = $${(START_BALANCE * RISK_PCT).toFixed(2)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
