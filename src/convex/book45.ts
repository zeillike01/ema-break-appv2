/**
 * BOOK 4 (vol-spike-v2) — data-collection books.
 *
 *   RETEST (now vol-spike-v2): volume >= 2x 20-bar SMA + body filter.
 *            Backtested: $98 on $150 in 21d, PF 1.56, 43% WR.
 *            Session filter: London + NY only.
 *            Vol filter: mid only (0.4-0.8% ATR).
 *            SL: wick extreme + 0.1% buffer. TP: fixed 2R.
 *
 *   MEANREV (v2): fade pattern gated by 4H MACD(8,17,9) trend filter.
 *            Green histogram → LONG fades only, red → SHORT fades only.
 *
 * Both reuse paperTrading's insertTrade/closeTrade (book-tagged rows).
 */
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { PAIR_CONFIGS } from "../lib/pair-config";
import { calculateMACD } from "../lib/strategy";
// RAVS detector inline (replaces session-spike)
// scalper removed
import { calculateRatchetExit, computeNearestFibLevel } from "./fibonacciStrategy";

const MEXC_BASE = "https://contract.mexc.com";
const MAKER = 0.02, TAKER = 0.06;
const LEV = 50, RISK = 0.025, MAXM = 0.85, START = 150;
// scalper removed
const SLIP_BPS = 3, EXIT_SLIP_BPS = 5, FUND_8H = 0.0001;
const COOLDOWN_MS = 12 * 900_000;
const STALE_MS = 2 * 900_000;

// ── Shared helpers (mirrored from paperTrading.ts) ──

const IV: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
  "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};
const IV_SEC: Record<string, number> = {
  "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400,
};

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval];
  if (!iv) throw new Error(`Unsupported interval: ${interval}`);
  const step = IV_SEC[interval];
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

function applySlip(price: number, type: "LONG" | "SHORT"): number {
  const s = SLIP_BPS / 10_000;
  return type === "LONG" ? price * (1 + s) : price * (1 - s);
}

function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

function atrPct(k15: Kline[]): number | undefined {
  if (k15.length < 15) return undefined;
  let sum = 0;
  for (let i = k15.length - 14; i < k15.length; i++) {
    sum += Math.max(k15[i].high - k15[i].low, Math.abs(k15[i].high - k15[i - 1].close), Math.abs(k15[i].low - k15[i - 1].close));
  }
  const last = k15[k15.length - 1].close;
  return last > 0 ? (sum / 14 / last) * 100 : undefined;
}

function classifyRegime4h(k4h: Kline[]): string {
  if (k4h.length < 60) return "unknown";
  const k = 2 / 51;
  let ema = k4h[0].close;
  const emas: number[] = [];
  for (let i = 1; i < k4h.length; i++) { ema = k4h[i].close * k + ema * (1 - k); emas.push(ema); }
  const now = emas[emas.length - 1], ago = emas[emas.length - 7];
  const slope = ((now - ago) / ago) * 100;
  if (slope > 0.3) return "trend-up";
  if (slope < -0.3) return "trend-down";
  return "chop";
}

async function spreadPct(coin: string): Promise<number | undefined> {
  try {
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/ticker?symbol=${coin}_USDT`);
    if (!res.ok) return undefined;
    const json = (await res.json()) as any;
    if (!json.success) return undefined;
    const bid = json.data?.bid1, ask = json.data?.ask1;
    if (!bid || !ask) return undefined;
    const mid = (bid + ask) / 2;
    return mid > 0 ? ((ask - bid) / mid) * 100 : undefined;
  } catch { return undefined; }
}

async function enrichment(coin: string, k15: Kline[], signalTime: number) {
  const session = sessionOf(signalTime);
  const volPct = atrPct(k15);
  let regime: string | undefined, spreadP: number | undefined;
  let btcTrendAtEntry: string | undefined;
  let btcSlopeRaw: number | undefined;
  let btcChange1h: number | undefined;
  await Promise.all([
    fetchKlines(coin, "4h", 80).then((k4h) => { regime = classifyRegime4h(k4h); }).catch(() => {}),
    spreadPct(coin).then((s) => { spreadP = s; }),
    // BTC trend: 1h klines → percentile-based EMA20 slope classification
    fetchKlines("BTC", "1h", 720)
      .then((k1h) => {
        if (k1h.length < 20) return;
        const closes = k1h.map((k) => k.close);
        const k_factor = 2 / 21;
        let ema = closes[0];
        const slopes: number[] = [];
        for (let i = 1; i < closes.length; i++) {
          const prevEma = ema;
          ema = closes[i] * k_factor + ema * (1 - k_factor);
          if (prevEma > 0) slopes.push((ema - prevEma) / prevEma);
        }
        if (slopes.length >= 5) {
          const sorted = [...slopes].sort((a, b) => a - b);
          const p33 = sorted[Math.floor(sorted.length * 0.33)];
          const p67 = sorted[Math.floor(sorted.length * 0.67)];
          const currentSlope = slopes[slopes.length - 1];
          btcTrendAtEntry = currentSlope > p67 ? "up" : currentSlope < p33 ? "down" : "chop";
          btcSlopeRaw = currentSlope;
        }
        if (closes.length >= 2) btcChange1h = ((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2]) * 100;
      })
      .catch(() => {}),
  ]);
  // Tier 2: Multi-TF confluence from 4H klines
  let htfEma20_4h: number | undefined;
  let htfEma50_4h: number | undefined;
  let htfVol4h: number | undefined;
  let htfVol4hAvg: number | undefined;
  let htfTrend1h: string | undefined;
  let distToSwingSr: number | undefined;
  try {
    const k4h = await fetchKlines(coin, "4h", 80);
    if (k4h.length >= 50) {
      const closes4h = k4h.map((k) => k.close);
      // EMA20
      let ema20 = closes4h[0];
      const k20 = 2 / 21;
      for (let i = 1; i < closes4h.length; i++) ema20 = closes4h[i] * k20 + ema20 * (1 - k20);
      htfEma20_4h = +ema20.toFixed(8);
      // EMA50
      let ema50 = closes4h[0];
      const k50 = 2 / 51;
      for (let i = 1; i < closes4h.length; i++) ema50 = closes4h[i] * k50 + ema50 * (1 - k50);
      htfEma50_4h = +ema50.toFixed(8);
      // Volume context
      const vols4h = k4h.map((k) => k.volume);
      htfVol4h = vols4h[vols4h.length - 1];
      htfVol4hAvg = vols4h.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, vols4h.length);
      // Swing S/R: find nearest swing high/low in last 20 bars
      const recent = k4h.slice(-20);
      let swingHigh = Math.max(...recent.map((k) => k.high));
      let swingLow = Math.min(...recent.map((k) => k.low));
      const currentPrice = closes4h[closes4h.length - 1];
      const distHigh = Math.abs(currentPrice - swingHigh) / currentPrice * 100;
      const distLow = Math.abs(currentPrice - swingLow) / currentPrice * 100;
      distToSwingSr = +(Math.min(distHigh, distLow)).toFixed(4);
    }
  } catch { /* optional */ }
  // 1H trend direction
  try {
    const k1h = await fetchKlines(coin, "1h", 60);
    if (k1h.length >= 20) {
      const c1h = k1h.map((k) => k.close);
      let ema1h = c1h[0];
      const k1 = 2 / 21;
      for (let i = 1; i < c1h.length; i++) ema1h = c1h[i] * k1 + ema1h * (1 - k1);
      const prev = c1h.length >= 2 ? c1h[c1h.length - 2] : ema1h;
      htfTrend1h = ema1h > prev ? "up" : ema1h < prev ? "down" : "flat";
    }
  } catch { /* optional */ }

  // Tier 3: Market microstructure (funding rate, OI)
  let fundingRate: number | undefined;
  let openInterestDelta: number | undefined;
  let bidAskImbalance: number | undefined;
  try {
    const tickerRes = await fetch(`${MEXC_BASE}/api/v1/contract/ticker?symbol=${coin}_USDT`);
    const tickerJson = (await tickerRes.json()) as any;
    const td = tickerJson?.data;
    if (td) {
      fundingRate = td.fundingRate != null ? +Number(td.fundingRate).toFixed(6) : undefined;
      // OI from tick data if available
      if (td.openInterest != null) openInterestDelta = +Number(td.openInterest).toFixed(2);
    }
  } catch { /* optional */ }
  // Bid/ask imbalance from depth
  try {
    const depthRes = await fetch(`${MEXC_BASE}/api/v1/contract/depth/${coin}_USDT?limit=20`);
    const depthJson = (await depthRes.json()) as any;
    const bids: [number, number][] = depthJson?.data?.bids ?? [];
    const asks: [number, number][] = depthJson?.data?.asks ?? [];
    const bidVol = bids.reduce((s: number, b: [number, number]) => s + b[1], 0);
    const askVol = asks.reduce((s: number, a: [number, number]) => s + a[1], 0);
    if (bidVol + askVol > 0) bidAskImbalance = +(bidVol / (bidVol + askVol)).toFixed(4);
  } catch { /* optional */ }

  // Tier 6: pair vs BTC relative strength at entry (1H return comparison)
  let pairVsBtc1h: number | undefined;
  try {
    const [pairK1h, btcK1h] = await Promise.all([
      fetchKlines(coin, '1h', 2),
      fetchKlines('BTC', '1h', 2),
    ]);
    if (pairK1h.length >= 2 && btcK1h.length >= 2) {
      const pairRet = (pairK1h[pairK1h.length - 1].close - pairK1h[0].close) / pairK1h[0].close;
      const btcRet = (btcK1h[btcK1h.length - 1].close - btcK1h[0].close) / btcK1h[0].close;
      pairVsBtc1h = +((pairRet - btcRet) * 100).toFixed(4);
    }
  } catch { /* optional */ }

  return {
    session, regime, volPct, spreadPct: spreadP, atrPctAtEntry: volPct,
    btcTrendAtEntry, btcSlopeRaw, btcChange1h,
    // Tier 2
    htfEma20_4h, htfEma50_4h, htfTrend1h, htfVol4h, htfVol4hAvg, distToSwingSr,
    // Tier 3
    fundingRate, openInterestDelta, bidAskImbalance,
    // Tier 6
    pairVsBtc1h,
  };
}

async function closeTrade45(
  ctx: any, trade: any, rawExit: number, exitTime: number, reason: string, mfeR: number, maeR: number,
  opts?: { timeToMfe?: number; timeToMae?: number },
) {
  const side = trade.type === "LONG" ? 1 : -1;
  const notional = trade.entryPrice * trade.sizeCoin;
  const exitFee = reason === "Take Profit" ? MAKER : TAKER;
  const fees = notional * ((TAKER + exitFee) / 100);
  let exitPrice = rawExit;
  if (reason !== "Take Profit") {
    const s = EXIT_SLIP_BPS / 10_000;
    exitPrice = trade.type === "LONG" ? rawExit * (1 - s) : rawExit * (1 + s);
  }
  const windows = Math.floor((exitTime - trade.entryTime) / (8 * 3_600_000));
  const funding = windows * FUND_8H * notional;
  const pnl = (exitPrice - trade.entryPrice) * trade.sizeCoin * side - fees - funding;
  const margin = notional / trade.leverage;
  // Tier 1: entry slippage (signal vs fill)
  const entrySlippageBps = trade.signalTime && trade.signalTime > 0
    ? Math.abs(trade.entryPrice - (trade.signalPrice ?? trade.entryPrice)) / trade.entryPrice * 10000
    : 0;
  // Tier 5: duration bucket
  const barsHeld = Math.round((exitTime - trade.entryTime) / 900_000);
  const durationBucket = barsHeld <= 4 ? "fast" : barsHeld <= 16 ? "medium" : "slow";
  // Tier 5: MFE capture ratio
  const risk = Math.abs(trade.entryPrice - trade.slPrice);
  const move = side > 0 ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
  const realizedR = risk > 0 ? move / risk : 0;
  const mfeCaptureRatio = mfeR !== 0 ? realizedR / mfeR : 0;
  // Tier 5: vol at entry (from tags if available)
  const volAtEntry = trade.volPct ?? trade.tags?.volPct ?? undefined;
  // Tier 5: vol at exit (fetch current ATR)
  let volAtExit: number | undefined;
  try {
    const kExit = await fetchKlines(trade.coin, "15m", 20);
    if (kExit.length >= 14) {
      const closes = kExit.map((k) => k.close);
      let atrSum = 0;
      for (let i = kExit.length - 14; i < kExit.length; i++) {
        atrSum += Math.max(kExit[i].high - kExit[i].low, Math.abs(kExit[i].high - kExit[i-1].close), Math.abs(kExit[i].low - kExit[i-1].close));
      }
      volAtExit = +(atrSum / 14 / (closes[closes.length - 1] || 1) * 100).toFixed(4);
    }
  } catch { /* optional */ }
  const volDelta = volAtEntry != null && volAtExit != null ? +(volAtExit - volAtEntry).toFixed(4) : undefined;
  // Tier 6: BTC/ETH move during trade
  let btcMoveDuringTrade: number | undefined;
  let ethMoveDuringTrade: number | undefined;
  try {
    const btcK = await fetchKlines("BTC", "1h", 2);
    if (btcK.length >= 2) {
      btcMoveDuringTrade = +((btcK[btcK.length - 1].close - btcK[0].close) / btcK[0].close * 100).toFixed(4);
    }
  } catch { /* optional */ }
  try {
    const ethK = await fetchKlines("ETH", "1h", 2);
    if (ethK.length >= 2) {
      ethMoveDuringTrade = +((ethK[ethK.length - 1].close - ethK[0].close) / ethK[0].close * 100).toFixed(4);
    }
  } catch { /* optional */ }
  await ctx.runMutation(api.paperTrading.closeTrade, {
    id: trade._id, exitPrice, exitTime, reason,
    pnlUsd: pnl, pnlPercent: (pnl / margin) * 100, mfeR, maeR,
    // Tier 1: execution quality
    entrySlippageBps,
    totalFeesUsd: +fees.toFixed(6),
    fundingCostUsd: +funding.toFixed(6),
    timeToMfe: opts?.timeToMfe ?? 0,
    timeToMae: opts?.timeToMae ?? 0,
    // Tier 5: strategy-agnostic analytics
    durationBucket,
    mfeCaptureRatio: +mfeCaptureRatio.toFixed(4),
    volAtEntry,
    volAtExit,
    volDelta,
    // Tier 6: cross-asset
    btcMoveDuringTrade,
    ethMoveDuringTrade,
  });
}

// ── Detectors (exact ports of run-Scalper-meanrev-lab.ts) ──

type Sig = { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number; signalTime: number };

// scalper detector removed

function detectMeanRevBatch(k: Kline[], extMult = 2.0): { idx: number; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number }[] {
  const out: { idx: number; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number }[] = [];
  const kE = 2 / 21;
  // FIXED: seed EMA20 with SMA of first 20 bars (standard approach, matches verifier)
  const emas: number[] = [];
  let seed = 0;
  for (let i = 0; i < Math.min(20, k.length); i++) seed += k[i].close;
  seed /= Math.min(20, k.length);
  for (let i = 0; i < k.length; i++) {
    if (i < 19) { emas.push(seed); continue; }
    if (i === 19) { emas.push(seed); continue; }
    seed = k[i].close * kE + seed * (1 - kE);
    emas.push(seed);
  }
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
    const atr = atrs[i], mid = emas[i];  // FIXED: use current bar's EMA (was i-1, causing 0×ATR mismatch with verifier)
    if (!isFinite(atr) || !(mid > 0)) continue;
    if (Math.abs(bar.close - mid) / atr < extMult) continue;
    const rp = atr / bar.close;
    if (rp < 0.001 || rp > 0.03) continue;
    if (bar.close < mid && rsi2[i] < 10) {
      out.push({ idx: i, type: "LONG", entryPrice: bar.close, slPrice: bar.low - atr, tpPrice: mid });
      lastSig = i;
    } else if (bar.close > mid && rsi2[i] > 90) {
      out.push({ idx: i, type: "SHORT", entryPrice: bar.close, slPrice: bar.high + atr, tpPrice: mid });
      lastSig = i;
    }
  }
  return out;
}

/** Live signal = batch detector's LAST signal must be on the LAST closed bar. */
function latestSignal(
  k15: Kline[],
  batch: { idx: number; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number }[],
): Sig | null {
  const now = Date.now();
  const closed = k15.filter((b) => b.isClosed !== false && b.closeTime <= now);
  if (!closed.length) return null;
  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx];
  const sig = batch[batch.length - 1];
  if (!sig) return null;
  // batch was computed on the same array — match by closeTime
  if (k15[sig.idx]?.closeTime !== lastBar.closeTime) return null;
  return { type: sig.type, entryPrice: sig.entryPrice, slPrice: sig.slPrice, tpPrice: sig.tpPrice, signalTime: lastBar.closeTime };
}

/**
 * MEANREV v2 4H trend gate — same filter the main book uses.
 * Green histogram (uptrend) → only LONG fades (buy dips in an uptrend).
 * Red histogram (downtrend) → only SHORT fades (sell rips in a downtrend).
 * Uses the LAST CLOSED 4h bar, never the forming one.
 */
async function meanRev4hAllows(coin: string, type: "LONG" | "SHORT"): Promise<boolean> {
  try {
    const k4h = await fetchKlines(coin, "4h", 80);
    const now = Date.now();
    const closed = k4h.filter((b) => b.isClosed !== false && b.closeTime <= now);
    if (closed.length < 30) return true; // not enough data → don't block
    const { histogram } = calculateMACD(closed.map((b) => b.close), 8, 17, 9);
    const hist = histogram[histogram.length - 1];
    if (isNaN(hist)) return true;
    return type === "LONG" ? hist > 0 : hist < 0;
  } catch {
    return true; // fetch failure → don't block on infrastructure
  }
}

// ── RAVS: Regime-Aligned Volume Spike detector ──
// Volume 2.5-5x, body 0.3-0.7, 1.3R TP, no trail floor, block late session
const RAVS_VOL_MIN = 2.5;
const RAVS_VOL_MAX = 5.0;
const RAVS_BODY_MIN = 0.3;
const RAVS_BODY_MAX = 0.7;
const RAVS_TP_R = 1.3;

function detectRAVSSignal(klines: Kline[]): Sig | null {
  const closed = klines.filter(k => k.isClosed !== false);
  if (closed.length < 25) return null;
  const i = closed.length - 1;
  const bar = closed[i];
  // Block late session (22:00-00:00 UTC)
  const h = new Date(bar.closeTime).getUTCHours();
  if (h >= 22 || h < 0) return null;
  // Volume ratio
  let volSum = 0;
  for (let j = i - 20; j < i; j++) volSum += closed[j].volume;
  const volSma = volSum / 20;
  if (volSma <= 0) return null;
  const volRatio = bar.volume / volSma;
  if (volRatio < RAVS_VOL_MIN || volRatio > RAVS_VOL_MAX) return null;
  // Body ratio
  const body = Math.abs(bar.close - bar.open);
  const range = bar.high - bar.low;
  if (range <= 0) return null;
  const bodyRatio = body / range;
  if (bodyRatio < RAVS_BODY_MIN || bodyRatio > RAVS_BODY_MAX) return null;
  // Direction
  const isLong = bar.close > bar.open;
  const isShort = bar.close < bar.open;
  if (!isLong && !isShort) return null;
  // SL: wick extreme + buffer
  const buffer = range * 0.001;
  const slPrice = isLong ? bar.low - buffer : bar.high + buffer;
  const entryPrice = bar.close;
  const stopDist = Math.abs(entryPrice - slPrice);
  if (stopDist <= 0) return null;
  const stopPct = stopDist / entryPrice;
  if (stopPct < 0.001 || stopPct > 0.03) return null;
  const tpPrice = isLong ? entryPrice + RAVS_TP_R * stopDist : entryPrice - RAVS_TP_R * stopDist;
  return {
    type: isLong ? "LONG" : "SHORT",
    entryPrice, slPrice, tpPrice,
    signalTime: bar.closeTime,
  };
}

// 4H regime filter for RAVS — blocks counter-trend trades
async function ravsRegimeAllows(coin: string, type: "LONG" | "SHORT"): Promise<boolean> {
  try {
    const k4h = await fetchKlines(coin, "4h", 80);
    if (k4h.length < 30) return true;
    const closes = k4h.map(k => k.close);
    const k_factor = 2 / 21;
    let ema = closes[0];
    const emas: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      ema = closes[i] * k_factor + ema * (1 - k_factor);
      emas.push(ema);
    }
    if (emas.length < 5) return true;
    const slope = (emas[emas.length - 1] - emas[emas.length - 5]) / emas[emas.length - 5];
    // ATR-normalized slope
    let trSum = 0;
    for (let i = k4h.length - 14; i < k4h.length; i++) {
      const prev = i > 0 ? k4h[i - 1] : k4h[i];
      trSum += Math.max(k4h[i].high - k4h[i].low, Math.abs(k4h[i].high - prev.close), Math.abs(k4h[i].low - prev.close));
    }
    const atr = trSum / 14;
    const atrPct = atr / closes[closes.length - 1];
    const slopeRatio = atrPct > 0 ? slope / atrPct : 0;
    // Bullish: slope > +0.1 ATR, Bearish: slope < -0.1 ATR
    if (slopeRatio > 0.1 && type === "LONG") return true;
    if (slopeRatio < -0.1 && type === "SHORT") return true;
    return false; // block counter-trend and neutral
  } catch { return true; }
}

// ── Generic book machinery ──

const BOOKS: Record<string, { variant: string; detect: (k: Kline[]) => Sig | null }> = {
  "ravs": {
    variant: "ravs-v1",
    detect: (k: Kline[]) => detectRAVSSignal(k),
  },
} as const;

type BookName = keyof typeof BOOKS;

// ── Accounts / queries / mutations (per book) ──

// scalper account removed
export const getMeanRevAccount = query({
  args: {},
  handler: async (ctx) => ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "meanrev")).first(),
});
export const getRavsAccount = query({
  args: {},
  handler: async (ctx) => ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "ravs")).first(),
});

function tradesFor(book: string) {
  return async (ctx: any) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all.filter((t: any) => t.book === book).sort((a: any, b: any) => b.entryTime - a.entryTime);
  };
}
// (typed as any — dynamic per-book helpers)
// scalper trades removed
export const getMeanRevTrades = query({ args: {}, handler: tradesFor("meanrev") });
export const getRavsTrades = query({ args: {}, handler: tradesFor("ravs") });

function ensureFor(book: BookName, version: string) {
  return async (ctx: any) => {
    const existing = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", book)).first();
    if (existing) return existing;
    const id = await ctx.db.insert("paperAccount", {
      name: book,
      balance: START,
      startBalance: START,
      enabled: true,
      pairs: Object.keys(PAIR_CONFIGS),
      strategyVersion: version,
      lastSignalTimes: {},
      totalScans: 0,
    });
    return await ctx.db.get(id);
  };
}
// scalper account removed
export const ensureMeanRevAccount = mutation({ args: {}, handler: ensureFor("meanrev", "meanrev-v1") });
export const ensureRavsAccount = mutation({ args: {}, handler: ensureFor("ravs", "ravs-v1") });

function setEnabledFor(book: BookName) {
  return async (ctx: any, args: { enabled: boolean }) => {
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", book)).first();
    if (acc) await ctx.db.patch(acc._id, { enabled: args.enabled });
  };
}
// scalper removed
export const setMeanRevEnabled = mutation({ args: { enabled: v.boolean() }, handler: setEnabledFor("meanrev") });
export const setRavsEnabled = mutation({ args: { enabled: v.boolean() }, handler: setEnabledFor("ravs") });

function signalsFor(book: BookName) {
  return async (ctx: any, args: { lastSignalTimes: Record<string, number>; lastScanTime: number; lastScanResult: string }) => {
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", book)).first();
    if (!acc) return;
    const dayKey = new Date().toISOString().slice(0, 10);
    await ctx.db.patch(acc._id, {
      lastSignalTimes: args.lastSignalTimes,
      lastScanTime: args.lastScanTime,
      lastScanResult: args.lastScanResult,
      totalScans: (acc.totalScans ?? 0) + 1,
      scansToday: acc.scansDate === dayKey ? (acc.scansToday ?? 0) + 1 : 1,
      scansDate: dayKey,
    });
  };
}
// scalper removed
export const updateMeanRevSignals = mutation({
  args: { lastSignalTimes: v.record(v.string(), v.number()), lastScanTime: v.number(), lastScanResult: v.string() },
  handler: signalsFor("meanrev"),
});
export const updateRavsSignals = mutation({
  args: { lastSignalTimes: v.record(v.string(), v.number()), lastScanTime: v.number(), lastScanResult: v.string() },
  handler: signalsFor("ravs"),
});

function refillFor(book: BookName) {
  return async (ctx: any) => {
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", book)).first();
    if (!acc) throw new Error(`${book} account not found`);
    await ctx.db.patch(acc._id, {
      balance: START,
      startBalance: START,
      lastSignalTimes: {},
      lastScanResult: `Refilled to $${START} — trade history preserved`,
    });
    return { balance: START };
  };
}
// scalper removed
export const refillMeanRevBalance = mutation({ args: {}, handler: refillFor("meanrev") });
export const refillRavsBalance = mutation({ args: {}, handler: refillFor("ravs") });

// ── Scans ──

async function runScan(ctx: any, book: BookName) {
  const cfg = BOOKS[book];
  const getAcc = book === "ravs" ? api.book45.getRavsAccount : api.book45.getMeanRevAccount;
  const ensureAcc = book === "ravs" ? api.book45.ensureRavsAccount : api.book45.ensureMeanRevAccount;
  const getTrades = book === "ravs" ? api.book45.getRavsTrades : api.book45.getMeanRevTrades;
  const updateSigs = book === "ravs" ? api.book45.updateRavsSignals : api.book45.updateMeanRevSignals;

  const acc = await ctx.runMutation(ensureAcc, {});
  if (!acc?.enabled) return { status: "disabled" };

  const pairs = (acc.pairs ?? Object.keys(PAIR_CONFIGS)).filter((p: string) => p in PAIR_CONFIGS);
  const results: Array<{ pair: string; action: string; detail?: string }> = [];
  const lastSignalTimes: Record<string, number> = { ...(acc.lastSignalTimes ?? {}) };

  // 1. Resolve open trades: fixed SL / TP, adverse first, excursion tracked
  const all = await ctx.runQuery(getTrades, {});
  const open = all.filter((t: any) => t.status === "open");
  // ACTION COMPUTE: parallel prefetch (see paperTrading.paperScan).
  const resolveK = new Map<string, Kline[]>();
  await Promise.all(open.map(async (t: any) => {
    try { resolveK.set(t.coin, await fetchKlines(t.coin, "15m", 30)); } catch { /* handled in loop */ }
  }));
  for (const trade of open) {
    try {
      const k15 = resolveK.get(trade.coin);
      if (!k15) throw new Error("kline fetch failed");
      // Closed candles only: drop any still-forming bar (closeTime in future)
      const relevant = k15.filter((k: Kline) => k.closeTime > trade.entryTime && k.closeTime <= Date.now());
      const rd = Math.abs(trade.entryPrice - trade.slPrice);
      let mfeR = 0, maeR = 0;
      let timeToMfe = 0, timeToMae = 0;
      let mfeHit = false, maeHit = false;
      // Breakeven stop: use persisted lock or entry as the floor
      let effectiveSl = trade.slPrice;
      if (trade.trailLockPrice && trade.trailLockPrice > 0) effectiveSl = trade.trailLockPrice;
      let highestTrailR = trade.trailLockPrice && trade.trailLockPrice > 0
        ? (trade.type === "LONG"
            ? (trade.entryPrice - trade.slPrice) > 0 ? (trade.trailLockPrice - trade.entryPrice) / (trade.entryPrice - trade.slPrice) : 0
            : (trade.slPrice - trade.entryPrice) > 0 ? (trade.entryPrice - trade.trailLockPrice) / (trade.slPrice - trade.entryPrice) : 0)
        : 0;
      let barIdx = 0;
      for (const bar of relevant) {
        let breakevenJustArmed = false;
        barIdx++;
        if (rd > 0) {
          const fav = trade.type === "LONG" ? (bar.high - trade.entryPrice) / rd : (trade.entryPrice - bar.low) / rd;
          const adv = trade.type === "LONG" ? (trade.entryPrice - bar.low) / rd : (bar.high - trade.entryPrice) / rd;
          if (fav > mfeR) { mfeR = fav; if (!mfeHit) { timeToMfe = barIdx; mfeHit = true; } }
          if (adv > maeR) { maeR = adv; if (!maeHit) { timeToMae = barIdx; maeHit = true; } }
        }
        // Breakeven: once +1R reached, move SL to entry (free stop)
        // RAVS uses pure 1.3R TP / original SL — no breakeven, no trailing
        if (mfeR >= 1.0 && !(trade.trailLockPrice && trade.trailLockPrice > 0) && trade.variant !== "ravs-v1") {
          effectiveSl = trade.entryPrice;
          trade.trailLockPrice = trade.entryPrice;
          highestTrailR = 0;
          breakevenJustArmed = true;
          await ctx.runMutation(api.paperTrading.updateTradeTrail, {
            id: trade._id, trailPeakR: mfeR, trailLockPrice: trade.entryPrice,
          });
        }
        // Fix 1: Skip exit checks on the same bar where breakeven was just armed.
        // This prevents a volatile bar from both arming breakeven AND triggering
        // the exit in the same iteration (common on 15m crypto wicks).
        if (breakevenJustArmed) continue;
        // RAVS: no trailing floor — pure 1.3R TP / SL exit
        // ── Ratchet exit for fib book, fixed TP for everything else ──
        if (trade.variant === "fib-v1") {
          const isLong = trade.type === "LONG";
          const highR = rd > 0 ? (isLong ? (bar.high - trade.entryPrice) / rd : (trade.entryPrice - bar.low) / rd) : 0;
          const lowR = rd > 0 ? (isLong ? (trade.entryPrice - bar.low) / rd : (bar.high - trade.entryPrice) / rd) : 0;
          const barPeakR = Math.max(mfeR, highR);
          const ratchet = calculateRatchetExit(trade.entryPrice, trade.slPrice, trade.type, barPeakR, isLong ? bar.low : bar.high);
          if (ratchet.lockPrice > 0) { effectiveSl = isLong ? Math.max(effectiveSl, ratchet.lockPrice) : Math.min(effectiveSl, ratchet.lockPrice); }
          if (ratchet.shouldExit) { await closeTrade45(ctx, trade, ratchet.exitPrice, bar.closeTime, "Ratchet Exit", barPeakR, maeR, { timeToMfe, timeToMae }); break; }
          if (isLong) {
            if (bar.low <= effectiveSl) { await closeTrade45(ctx, trade, effectiveSl, bar.closeTime, effectiveSl > trade.slPrice ? "Breakeven Stop" : "Stop Loss", barPeakR, maeR, { timeToMfe, timeToMae }); break; }
          } else {
            if (bar.high >= effectiveSl) { await closeTrade45(ctx, trade, effectiveSl, bar.closeTime, effectiveSl < trade.slPrice ? "Breakeven Stop" : "Stop Loss", barPeakR, maeR, { timeToMfe, timeToMae }); break; }
          }
        } else if (trade.type === "LONG") {
          if (bar.low <= effectiveSl) {
            const reason = effectiveSl > trade.slPrice ? (effectiveSl >= trade.entryPrice ? "Trailing Stop" : "Breakeven Stop") : "Stop Loss";
            await closeTrade45(ctx, trade, effectiveSl, bar.closeTime, reason, mfeR, maeR, { timeToMfe, timeToMae }); break;
          }
          if (bar.high >= trade.tpPrice) { await closeTrade45(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit", mfeR, maeR, { timeToMfe, timeToMae }); break; }
        } else {
          if (bar.high >= effectiveSl) {
            const reason = effectiveSl < trade.slPrice ? (effectiveSl <= trade.entryPrice ? "Trailing Stop" : "Breakeven Stop") : "Stop Loss";
            await closeTrade45(ctx, trade, effectiveSl, bar.closeTime, reason, mfeR, maeR, { timeToMfe, timeToMae }); break;
          }
          if (bar.low <= trade.tpPrice) { await closeTrade45(ctx, trade, trade.tpPrice, bar.closeTime, "Take Profit", mfeR, maeR, { timeToMfe, timeToMae }); break; }
        }
      }
    } catch (e: any) {
      results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
    }
  }

  // 2. Position limit: ravs allows up to 3 concurrent, others allow 1
  const MAX_OPEN = book === "ravs" ? 3 : 1;
  const openAfter = (await ctx.runQuery(getTrades, {})).filter((t: any) => t.status === "open");
  if (openAfter.length >= MAX_OPEN) {
    await ctx.runMutation(updateSigs, {
      lastSignalTimes, lastScanTime: Date.now(),
      lastScanResult: `holding ${openAfter.length}/${MAX_OPEN} position(s)`,
    });
    return { status: "holding", results };
  }

  // 3. Balance: account balance minus notional margin locked by open positions
  const accAfter = await ctx.runQuery(getAcc, {});
  const balance = accAfter?.balance ?? acc.balance;
  const usedMargin = openAfter.reduce((sum: number, t: any) => sum + (t.entryPrice * t.sizeCoin / t.leverage), 0);
  const availableBalance = Math.max(0, balance - usedMargin);

  // 4. Hunt signals
  // ACTION COMPUTE: parallel prefetch of all pairs (see paperTrading.paperScan).
  const klineCache = new Map<string, Kline[]>();
  await Promise.all(pairs.map(async (pair: string) => {
    try {
      klineCache.set(pair, await fetchKlines(pair, "15m", 120));
    } catch { /* handled in loop */ }
  }));
  for (const pair of pairs) {
    try {
      const kData = klineCache.get(pair);
      if (!kData) throw new Error("kline fetch failed");
      if (kData.length < 60) { results.push({ pair, action: "skip", detail: "insufficient data" }); continue; }

      let sig;
      let entryPrice: number;
      let tpPrice: number;
      let slPrice: number;
      let signalTime: number;
      let sigType: string;
      {
        sig = cfg.detect(kData);
        if (!sig) { results.push({ pair, action: "no-signal" }); continue; }
        // NEXT-BAR: fetch current market price as entry (skip initial pullback)
        let currentPrice = sig.entryPrice;
        try {
          const tickerRes = await fetch(`${MEXC_BASE}/api/v1/contract/ticker?symbol=${pair}_USDT`);
          const tickerJson = (await tickerRes.json()) as any;
          currentPrice = Number(tickerJson?.data?.lastPrice ?? sig.entryPrice);
        } catch { /* fallback to signal price */ }
        // Recalculate SL/TP from new entry
        const stopDist = Math.abs(sig.entryPrice - sig.slPrice);
        entryPrice = applySlip(currentPrice, sig.type);
        slPrice = sig.type === "LONG"
          ? entryPrice - stopDist
          : entryPrice + stopDist;
        tpPrice = sig.type === "LONG"
          ? entryPrice + stopDist * (book === "ravs" ? 1.3 : 3.5)
          : entryPrice - stopDist * (book === "ravs" ? 1.3 : 3.5);
        signalTime = sig.signalTime;
        sigType = sig.type;
      }

      // 4H regime filter for RAVS — block counter-trend entries
      if (book === "ravs") {
        const allowed = await ravsRegimeAllows(pair, sigType as "LONG" | "SHORT");
        if (!allowed) {
          results.push({ pair, action: "blocked", detail: "4H regime filter" });
          continue;
        }
      }

      const last = lastSignalTimes[pair];
      const cd = COOLDOWN_MS;
      if (last && signalTime - last < cd) { results.push({ pair, action: "cooldown" }); continue; }
      if (Date.now() - signalTime > STALE_MS) { results.push({ pair, action: "stale" }); continue; }

      const rd = Math.abs(entryPrice - slPrice);
      if (rd <= 0) continue;
      // Use available balance (account balance minus margin locked by open positions)
      const sizingBalance = book === "ravs" ? availableBalance : balance;
      let sizeCoin = (sizingBalance * RISK) / rd;
      const maxNotional = sizingBalance * MAXM * LEV;
      if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

      const enrichK = kData;
      const enrich = await enrichment(pair, enrichK, signalTime);

      // Tier 4: portfolio risk metrics at entry
      const recentTrades = (await ctx.runQuery(api.paperTrading.getAllTradesRaw, {})) as any[];
      const bookTrades = recentTrades.filter((t: any) => (t.book ?? "main") === book);
      const closedBook = bookTrades.filter((t: any) => t.status === "closed").slice(-30);
      // Consecutive streak: +N wins, -N losses
      let consecutiveStreak = 0;
      if (closedBook.length > 0) {
        const lastResult = closedBook[closedBook.length - 1];
        const isWin = (lastResult.pnlUsd ?? 0) > 0;
        let count = 0;
        for (let i = closedBook.length - 1; i >= 0; i--) {
          const w = (closedBook[i].pnlUsd ?? 0) > 0;
          if (w === isWin) count++; else break;
        }
        consecutiveStreak = isWin ? count : -count;
      }
      // Rolling 20-trade win rate
      const last20 = closedBook.slice(-20);
      const rollingWr20 = last20.length > 0
        ? +(last20.filter((t: any) => (t.pnlUsd ?? 0) > 0).length / last20.length * 100).toFixed(1)
        : undefined;
      // Drawdown % from equity peak
      let peak = 150;
      let equity = 150;
      let maxDd = 0;
      for (const t of closedBook) {
        equity += (t.pnlUsd ?? 0);
        if (equity > peak) peak = equity;
        const dd = (peak - equity) / peak * 100;
        if (dd > maxDd) maxDd = dd;
      }
      const drawdownPct = +maxDd.toFixed(2);
      // Portfolio heat: concurrent open positions
      const openCount = bookTrades.filter((t: any) => t.status === "open").length;

      const ok = await ctx.runMutation(api.paperTrading.insertTrade, {
        coin: pair, type: sigType,
        entryPrice, slPrice, tpPrice,
        sizeCoin, leverage: LEV,
        entryTime: Date.now(), signalTime,
        signalPrice: sig.entryPrice,
        variant: cfg.variant, book,
        ...enrich,
        fibLevel: (sig as any)?.fibLevel ?? computeNearestFibLevel(entryPrice, enrichK),
        volRatioAtEntry: (sig as any)?.volRatio ?? undefined,
        // Tier 4
        consecutiveStreak,
        rollingWr20,
        drawdownPct,
        portfolioHeat: openCount + 1,
      });
      if (ok) {
        lastSignalTimes[pair] = signalTime;
        results.push({ pair, action: "entered", detail: `${sigType} @ ${entryPrice.toPrecision(6)}` });
        if (book !== "ravs" || results.filter((r) => r.action === "entered").length >= MAX_OPEN) break; // ravs: up to MAX_OPEN, others: 1
      }
    } catch (e: any) {
      results.push({ pair, action: "error", detail: e.message });
    }
  }

  const entered = results.filter((r) => r.action === "entered").length;
  await ctx.runMutation(updateSigs, {
    lastSignalTimes, lastScanTime: Date.now(),
    lastScanResult: `${entered} entered · ${results.filter((r) => r.action === "no-signal").length} no-signal`,
  });
  return { status: "ok", results };
}

// scalper scan removed
// meanRevScan: DISABLED — removed from crons
export const ravsScan = action({
  args: {},
  handler: async (ctx) => runScan(ctx, "ravs"),
});

// scalper slow tick removed

/** Remove a closed trade and refund its PnL to the book's account.
 *  Used to audit-clean trades that were opened due to engine bugs
 *  (e.g., double-entry race condition).
 */
export const removeClosedTrade = mutation({
  args: { tradeId: v.id("paperTrades") },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.tradeId);
    if (!trade) throw new Error("Trade not found");
    if (trade.status !== "closed") throw new Error("Only closed trades can be removed");
    const bookName = trade.book ?? "main";
    // Refund PnL to the correct book account
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q: any) => q.eq("name", bookName))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, {
        balance: acc.balance - (trade.pnlUsd ?? 0),
      });
    }
    await ctx.db.delete(args.tradeId);
    return { removed: trade.coin, refundedPnl: trade.pnlUsd ?? 0, newBalance: acc ? acc.balance - (trade.pnlUsd ?? 0) : null };
  },
});

/** Remove an open (not yet exited) trade — no balance adjustment needed
 *  since unrealized PnL was never booked. Used to clean up race-condition
 *  duplicates opened before the one-position fix.
 */
export const removeOpenTrade = mutation({
  args: { tradeId: v.id("paperTrades") },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.tradeId);
    if (!trade) throw new Error("Trade not found");
    if (trade.status !== "open") throw new Error("Use removeClosedTrade for closed trades");
    await ctx.db.delete(args.tradeId);
    return { removed: trade.coin, book: trade.book ?? "main" };
  },
});

// ── Live open PnL (dashboard polling) ──

function openPnlFor(getTrades: any) {
  return async (ctx: any): Promise<{ positions: any[]; totalUnrealized: number; asOf: number }> => {
    const all = (await ctx.runQuery(getTrades, {})) as any[];
    const open = all.filter((t: any) => t.status === "open");
    if (!open.length) return { positions: [], totalUnrealized: 0, asOf: Date.now() };
    const positions = await Promise.all(open.map(async (t: any) => {
      try {
        const res = await fetch(`${MEXC_BASE}/api/v1/contract/ticker?symbol=${t.coin}_USDT`);
        const json = (await res.json()) as any;
        const price = Number(json?.data?.lastPrice ?? 0);
        if (!(price > 0)) throw new Error("no ticker");
        const side = t.type === "LONG" ? 1 : -1;
        const notional = t.entryPrice * t.sizeCoin;
        const pnlUsd = (price - t.entryPrice) * t.sizeCoin * side - notional * ((TAKER * 2) / 100);
        const margin = notional / t.leverage;
        return {
          id: t._id as string, coin: t.coin as string, type: t.type as string,
          entryPrice: t.entryPrice as number, currentPrice: price,
          pnlUsd, pnlPct: (pnlUsd / margin) * 100, winning: pnlUsd > 0,
        };
      } catch {
        return { id: t._id as string, coin: t.coin as string, type: t.type as string, entryPrice: t.entryPrice as number, currentPrice: 0, pnlUsd: 0, pnlPct: 0, winning: false };
      }
    }));
    return { positions, totalUnrealized: positions.reduce((s, p) => s + p.pnlUsd, 0), asOf: Date.now() };
  };
}
// scalper open pnl removed
export const getMeanRevOpenPnl = action({
  args: {},
  handler: async (ctx): Promise<{ positions: any[]; totalUnrealized: number; asOf: number }> =>
    openPnlFor(api.book45.getMeanRevTrades)(ctx),
});
export const getRavsOpenPnl = action({
  args: {},
  handler: async (ctx): Promise<{ positions: any[]; totalUnrealized: number; asOf: number }> =>
    openPnlFor(api.book45.getRavsTrades)(ctx),
});

// scalper migration removed


/** One-time migration: rename "orb" account + trades to "session-spike". */
export const migrateOrbToSessionSpike = mutation({
  args: {},
  handler: async (ctx) => {
    let accountsRenamed = 0;
    let tradesRetagged = 0;

    const old = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "orb")).first();
    if (old) {
      const existing = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "session-spike")).first();
      if (!existing) {
        await ctx.db.patch(old._id, { name: "session-spike" } as any);
        accountsRenamed = 1;
      } else {
        await ctx.db.patch(existing._id, { balance: existing.balance + (old.balance ?? 0) - (existing.startBalance ?? 150) } as any);
        await ctx.db.delete(old._id);
        accountsRenamed = 1;
      }
    }

    const allTrades = await ctx.db.query("paperTrades").collect();
    for (const t of allTrades) {
      if ((t as any).book === "orb") {
        await ctx.db.patch(t._id, { book: "session-spike" } as any);
        tradesRetagged++;
      }
    }

    return { accountsRenamed, tradesRetagged };
  },
});

/** One-time backfill: compute BTC trend/slope/change for session-spike trades missing them. */
export const backfillSessionSpikeEnrichment = action({
  args: {},
  handler: async (ctx) => {
    // Get target trades via query
    const trades: any[] = await ctx.runQuery(api.book45._getBackfillTargets);
    let updated = 0;
    const errors: string[] = [];

    // Fetch BTC 1h klines once for all trades
    let btcCloses: number[] = [];
    try {
      const k1h = await fetchKlines("BTC", "1h", 200);
      btcCloses = k1h.map((k) => k.close);
    } catch (e: any) {
      errors.push(`BTC kline fetch failed: ${e.message}`);
    }

    // Compute BTC trend once
    let btcTrend: string | undefined;
    let btcSlope: number | undefined;
    let btcChange: number | undefined;
    if (btcCloses.length >= 20) {
      const k_factor = 2 / 21;
      let ema = btcCloses[0];
      const slopes: number[] = [];
      for (let i = 1; i < btcCloses.length; i++) {
        const prevEma = ema;
        ema = btcCloses[i] * k_factor + ema * (1 - k_factor);
        if (prevEma > 0) slopes.push((ema - prevEma) / prevEma);
      }
      if (slopes.length >= 5) {
        const sorted = [...slopes].sort((a, b) => a - b);
        const p33 = sorted[Math.floor(sorted.length * 0.33)];
        const p67 = sorted[Math.floor(sorted.length * 0.67)];
        const currentSlope = slopes[slopes.length - 1];
        btcTrend = currentSlope > p67 ? "up" : currentSlope < p33 ? "down" : "chop";
        btcSlope = currentSlope;
      }
      if (btcCloses.length >= 2) {
        btcChange = ((btcCloses[btcCloses.length - 1] - btcCloses[btcCloses.length - 2]) / btcCloses[btcCloses.length - 2]) * 100;
      }
    }

    for (const t of trades) {
      const patch: Record<string, any> = {};
      if (btcTrend && !t.btcTrendAtEntry) patch.btcTrendAtEntry = btcTrend;
      if (btcSlope != null && !t.btcSlopeRaw) patch.btcSlopeRaw = btcSlope;
      if (btcChange != null && !t.btcChange1h) patch.btcChange1h = btcChange;

      // ATR% for the coin
      if (t.atrPctAtEntry == null) {
        try {
          const k15 = await fetchKlines(t.coin, "15m", 100);
          if (k15.length >= 15) {
            let trSum = 0;
            for (let i = k15.length - 15; i < k15.length; i++) {
              const prev = i > 0 ? k15[i - 1] : k15[i];
              const tr = Math.max(
                k15[i].high - k15[i].low,
                Math.abs(k15[i].high - prev.close),
                Math.abs(k15[i].low - prev.close),
              );
              trSum += tr;
            }
            const atr = trSum / 14;
            if (k15[k15.length - 1].close > 0) {
              patch.atrPctAtEntry = (atr / k15[k15.length - 1].close) * 100;
            }
          }
        } catch (e: any) {
          errors.push(`${t.coin} ATR fetch failed: ${e.message}`);
        }
      }

      // Regime from 4h klines
      if (t.regime == null) {
        try {
          const k4h = await fetchKlines(t.coin, "4h", 80);
          patch.regime = classifyRegime4h(k4h);
        } catch (e: any) {
          errors.push(`${t.coin} regime fetch failed: ${e.message}`);
        }
      }

      if (Object.keys(patch).length > 0) {
        // BTC fields via patchTradeFields
        const hasBtcFields = patch.btcTrendAtEntry || patch.btcSlopeRaw || patch.btcChange1h || patch.atrPctAtEntry;
        if (hasBtcFields) {
          await ctx.runMutation(api.paperTrading.patchTradeFields, {
            tradeId: t._id as any,
            ...(patch.btcTrendAtEntry != null ? { btcTrendAtEntry: patch.btcTrendAtEntry } : {}),
            ...(patch.btcSlopeRaw != null ? { btcSlopeRaw: patch.btcSlopeRaw } : {}),
            ...(patch.btcChange1h != null ? { btcChange1h: patch.btcChange1h } : {}),
            ...(patch.atrPctAtEntry != null ? { atrPctAtEntry: patch.atrPctAtEntry } : {}),
          });
        }
        // Regime via dedicated mutation
        if (patch.regime) {
          await ctx.runMutation(api.book45.patchTradeRegime, {
            tradeId: t._id as any,
            regime: patch.regime,
          });
        }
        updated++;
      }
    }
    return { total: trades.length, updated, btcTrend, btcSlope, btcChange, btcClosesLen: btcCloses.length, errors };
  },
});

/** Helper mutation: patch regime on a trade. */
export const patchTradeRegime = mutation({
  args: { tradeId: v.any(), regime: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.tradeId, { regime: args.regime });
  },
});

/** Helper query: get session-spike trades missing enrichment fields. */
export const _getBackfillTargets = query({
  args: {},
  handler: async (ctx) => {
    const trades = await ctx.db.query("paperTrades").collect();
    return trades.filter((t: any) =>
      t.book === "session-spike" &&
      (t.btcTrendAtEntry == null || t.btcSlopeRaw == null || t.btcChange1h == null || t.atrPctAtEntry == null || t.regime == null)
    );
  },
});

/** One-time cleanup: delete all scalper trades and account. */
export const deleteScalperBook = mutation({
  args: {},
  handler: async (ctx) => {
    let tradesDeleted = 0;
    const trades = await ctx.db.query("paperTrades").collect();
    for (const t of trades) {
      if ((t as any).book === "scalper") {
        await ctx.db.delete(t._id);
        tradesDeleted++;
      }
    }
    let accountDeleted = false;
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "scalper")).first();
    if (acc) {
      await ctx.db.delete(acc._id);
      accountDeleted = true;
    }
    return { tradesDeleted, accountDeleted };
  },
});

/** One-time cleanup: delete all closed session-spike trades and reset balance. */
export const deleteSessionSpikeClosedTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const trades = await ctx.db.query("paperTrades").collect();
    let deleted = 0;
    for (const t of trades) {
      if ((t as any).book === "session-spike" && ((t as any).status === "closed" || (t as any).closedAt)) {
        await ctx.db.delete(t._id);
        deleted++;
      }
    }
    // Reset session-spike account balance to $150
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "session-spike")).first();
    let balanceReset = false;
    if (acc) {
      await ctx.db.patch(acc._id, { balance: 150 });
      balanceReset = true;
    }
    return { deleted, balanceReset, newBalance: 150 };
  },
});

/** Delete all closed RAVS trades (inaccurate data: no 4H filter, wrong entryTime, deflated volRatio). */
export const deleteRavsClosedTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const trades = await ctx.db.query("paperTrades").collect();
    let deleted = 0;
    for (const t of trades) {
      if ((t as any).book === "ravs" && (t as any).status === "closed") {
        await ctx.db.delete(t._id);
        deleted++;
      }
    }
    // Reset RAVS account balance to 50
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "ravs")).first();
    let balanceReset = false;
    if (acc) {
      await ctx.db.patch(acc._id, { balance: 150, startBalance: 150 });
      balanceReset = true;
    }
    return { deleted, balanceReset, newBalance: 150 };
  },
});

/** Delete all closed RAVS trades (inaccurate data: no 4H filter, wrong entry time, deflated volRatio). */
export const deleteRavsClosedTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const trades = await ctx.db.query("paperTrades").collect();
    let deleted = 0;
    for (const t of trades) {
      if ((t as any).book === "ravs" && (t as any).status === "closed") {
        await ctx.db.delete(t._id);
        deleted++;
      }
    }
    // Reset RAVS account balance to start fresh
    const acc = await ctx.db.query("paperAccount").withIndex("by_name", (q: any) => q.eq("name", "ravs")).first();
    let balanceReset = false;
    if (acc) {
      await ctx.db.patch(acc._id, { balance: 150, startBalance: 150, lastSignalTimes: {} });
      balanceReset = true;
    }
    return { deleted, balanceReset, newBalance: 150 };
  },
});

/** One-time fix: recalculate WIF and PEPE closed trades with 0.7R floor exit. */
export const fixTrailStopTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const WIF_ID = "k975tfw4et4nzfacfr2yye6ben8dh08g" as any;
    const PEPE_ID = "k970ba7572t44a9hwpmdydxvxd8dgwtk" as any;
    const fixes = [
      { id: WIF_ID, coin: "WIF" },
      { id: PEPE_ID, coin: "PEPE" },
    ];
    let totalAdjustment = 0;
    for (const f of fixes) {
      const trade = await ctx.db.get(f.id) as any;
      if (!trade || trade.status !== "closed") continue;
      const rd = Math.abs(trade.entryPrice - trade.slPrice);
      const side = trade.type === "LONG" ? 1 : -1;
      // New exit: +0.7R from entry
      const newExit = trade.type === "LONG"
        ? trade.entryPrice + 0.7 * rd
        : trade.entryPrice - 0.7 * rd;
      // Gross profit at 0.7R
      const grossAt07R = 0.7 * rd * trade.sizeCoin * side;
      // Original PnL was at breakeven (0R move), so adjustment = gross at 0.7R
      const newPnl = (trade.pnlUsd ?? 0) + grossAt07R;
      const adjustment = newPnl - (trade.pnlUsd ?? 0);
      totalAdjustment += adjustment;
      await ctx.db.patch(f.id, {
        exitPrice: newExit,
        pnlUsd: newPnl,
        reason: "Trailing Stop (0.7R floor)",
      });
    }
    // Adjust account balance
    const acc = await ctx.db.query("paperAccount")
      .withIndex("by_name", (q: any) => q.eq("name", "session-spike"))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, { balance: acc.balance + totalAdjustment });
    }
    return { adjusted: fixes.length, totalAdjustment, newBalance: acc ? acc.balance + totalAdjustment : null };
  },
});



/** One-time cleanup: delete all closed ravs trades and exclude from mining. */
export const deleteClosedRavsTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const trades = await ctx.db.query("paperTrades").collect();
    let deleted = 0;
    for (const t of trades) {
      if ((t.book ?? "main") === "ravs" && t.status === "closed") {
        await ctx.db.delete(t._id);
        deleted++;
      }
    }
    // Reset ravs account balance
    const acc = await ctx.db.query("paperAccount").collect();
    const ravsAcc = acc.find((a: any) => a.name === "ravs");
    if (ravsAcc) {
      await ctx.db.patch(ravsAcc._id, { balance: 150, startBalance: 150 });
    }
    return { deleted, accountReset: !!ravsAcc };
  },
});

/** One-time backfill: compute Tier 1/4/5 fields for all closed trades missing them. */
export const backfillTradeData = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const closed = all.filter((t: any) => t.status === "closed");
    let patched = 0;
    for (const trade of closed) {
      const updates: Record<string, any> = {};
      const t = trade as any;

      // Tier 1: entry slippage
      if (t.entrySlippageBps == null && t.signalPrice && t.signalPrice > 0) {
        updates.entrySlippageBps = Math.abs(t.entryPrice - t.signalPrice) / t.entryPrice * 10000;
      }
      // Tier 1: fees (approximate: 0.04% taker + 0.02% maker)
      if (t.totalFeesUsd == null && t.sizeCoin && t.entryPrice) {
        const notional = t.entryPrice * t.sizeCoin;
        const isTp = t.reason === "Take Profit";
        updates.totalFeesUsd = +(notional * ((0.04 + (isTp ? 0.02 : 0.04)) / 100)).toFixed(6);
      }
      // Tier 1: funding (approximate: 0.01% per 8H)
      if (t.fundingCostUsd == null && t.entryTime && t.exitTime && t.sizeCoin && t.entryPrice) {
        const windows = Math.floor((t.exitTime - t.entryTime) / (8 * 3600000));
        updates.fundingCostUsd = +(windows * 0.0001 * t.entryPrice * t.sizeCoin).toFixed(6);
      }
      // Tier 1: timeToMfe/timeToMae — cannot backfill without bar data
      // Tier 4: consecutive streak
      if (t.consecutiveStreak == null) {
        const book = t.book ?? "main";
        const earlier = closed
          .filter((x: any) => (x.book ?? "main") === book && (x.exitTime ?? 0) < (t.exitTime ?? 0))
          .sort((a: any, b: any) => (b.exitTime ?? 0) - (a.exitTime ?? 0));
        let streak = 0;
        if (earlier.length > 0) {
          const lastResult = (earlier[0].pnlUsd ?? 0) > 0;
          for (const e of earlier) {
            const w = (e.pnlUsd ?? 0) > 0;
            if (w === lastResult) streak++; else break;
          }
          streak = lastResult ? streak : -streak;
        }
        updates.consecutiveStreak = streak;
      }
      // Tier 4: rolling WR 20
      if (t.rollingWr20 == null) {
        const book = t.book ?? "main";
        const earlier = closed
          .filter((x: any) => (x.book ?? "main") === book && (x.exitTime ?? 0) < (t.exitTime ?? 0))
          .sort((a: any, b: any) => (b.exitTime ?? 0) - (a.exitTime ?? 0))
          .slice(0, 20);
        if (earlier.length > 0) {
          const wins = earlier.filter((x: any) => (x.pnlUsd ?? 0) > 0).length;
          updates.rollingWr20 = +(wins / earlier.length * 100).toFixed(1);
        }
      }
      // Tier 4: drawdown %
      if (t.drawdownPct == null) {
        const book = t.book ?? "main";
        const earlier = closed
          .filter((x: any) => (x.book ?? "main") === book && (x.exitTime ?? 0) < (t.exitTime ?? 0))
          .sort((a: any, b: any) => (a.exitTime ?? 0) - (b.exitTime ?? 0));
        let peak = 150, equity = 150, maxDd = 0;
        for (const e of earlier) {
          equity += (e.pnlUsd ?? 0);
          if (equity > peak) peak = equity;
          const dd = (peak - equity) / peak * 100;
          if (dd > maxDd) maxDd = dd;
        }
        updates.drawdownPct = +maxDd.toFixed(2);
      }
      // Tier 4: portfolio heat
      if (t.portfolioHeat == null) {
        const book = t.book ?? "main";
        const concurrent = all.filter((x: any) =>
          (x.book ?? "main") === book && x.status === "open" && (x.entryTime ?? 0) <= (t.entryTime ?? 0)
        ).length;
        updates.portfolioHeat = concurrent + 1;
      }
      // Tier 5: duration bucket
      if (t.durationBucket == null) {
        const barsHeld = t.barsHeld ?? Math.round(((t.exitTime ?? 0) - (t.entryTime ?? 0)) / 900000);
        updates.durationBucket = barsHeld <= 4 ? "fast" : barsHeld <= 16 ? "medium" : "slow";
      }
      // Tier 5: MFE capture ratio
      if (t.mfeCaptureRatio == null && t.mfeR != null && t.mfeR !== 0) {
        const risk = Math.abs(t.entryPrice - t.slPrice);
        const side = t.type === "LONG" ? 1 : -1;
        const move = side > 0 ? (t.exitPrice ?? 0) - t.entryPrice : t.entryPrice - (t.exitPrice ?? 0);
        const realizedR = risk > 0 ? move / risk : 0;
        updates.mfeCaptureRatio = +(realizedR / t.mfeR).toFixed(4);
      }
      // Tier 5: volAtEntry from tags
      if (t.volAtEntry == null) {
        const vol = t.volPct ?? t.tags?.volPct;
        if (vol != null) updates.volAtEntry = vol;
      }

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(t._id, updates);
        patched++;
      }
    }
    return { patched, total: closed.length };
  },
});
