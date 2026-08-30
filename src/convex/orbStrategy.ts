/**
 * Session-Filtered Volume Spike Detector
 *
 * Same volume spike logic as the Scalper book (volume ≥ 2× 20-SMA +
 * body filter + direction), but gated by trading session.
 *
 * Sessions (UTC):
 *   Asia:   00:00–07:00  — SKIP (low volume, choppy)
 *   London: 07:00–13:00  — ALLOW
 *   LDN-NY: 13:00–17:00  — ALLOW (overlap = highest volume)
 *   NY:     17:00–22:00  — ALLOW
 *   Late:   22:00–00:00  — SKIP (low volume)
 *
 * Entry: 15m volume spike bar with session gate
 * SL: Wick extreme + 0.1% buffer
 * TP: Fixed 2R
 * Risk: 0.5% | Leverage: 50x
 */

import type { Kline } from "../lib/types";

// Allowed sessions (UTC hours)
const ALLOWED_SESSIONS: [number, number][] = [
  [7, 13],   // London
  [13, 17],  // LDN-NY overlap
  [17, 22],  // NY
];

const TP_R = 2;

function sessionLabel(h: number): string {
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

/** Check if a UTC hour falls within an allowed session */
function isAllowedSession(utcHour: number): boolean {
  return ALLOWED_SESSIONS.some(([start, end]) => utcHour >= start && utcHour < end);
}

/**
 * Detect a session-filtered volume spike signal on the latest closed 15m bar.
 * Same logic as detectScalperBatch but with session gating.
 */
export function detectSessionSpikeSignal(klines: Kline[]): {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  session: string;
  volRatio: number;
} | null {
  if (klines.length < 30) return null;

  const now = Date.now();
  const closed = klines.filter((b) => b.isClosed !== false && b.closeTime <= now);
  if (closed.length < 25) return null;

  const last = closed[closed.length - 1];
  const prev = closed[closed.length - 2];
  if (!prev) return null;

  // ── Session gate ──
  const utcHour = new Date(last.closeTime).getUTCHours();
  const session = sessionLabel(utcHour);
  if (!isAllowedSession(utcHour)) return null;

  // ── Volume spike ≥ 2× 20-bar SMA (use 20 bars BEFORE the signal bar) ──
  if (closed.length < 21) return null;
  let volSum = 0;
  for (let i = closed.length - 21; i < closed.length - 1; i++) volSum += closed[i].volume;
  const volSma = volSum / 20;
  if (volSma <= 0) return null;
  const volRatio = last.volume / volSma;
  if (volRatio < 2.0) return null;

  // ── Body ratio 0.2–0.8 (relaxed: allows more candles through) ──
  const range = last.high - last.low;
  if (range <= 0) return null;
  const body = Math.abs(last.close - last.open);
  const bodyRatio = body / range;
  if (bodyRatio < 0.2 || bodyRatio > 0.8) return null;

  // ── Direction from body + strong close ──
  let type: "LONG" | "SHORT";
  if (last.close > last.open && last.close > (last.high + last.low) / 2) {
    type = "LONG";
    if (last.close < last.high * 0.999) return null; // not a strong close
  } else if (last.close < last.open && last.close < (last.high + last.low) / 2) {
    type = "SHORT";
    if (last.close > last.low * 1.001) return null; // not a strong close
  } else {
    return null;
  }

  // ── SL: wick extreme + 0.1% buffer ──
  const isLong = type === "LONG";
  const slPrice = isLong
    ? Math.min(last.low, prev.low) * 0.999
    : Math.max(last.high, prev.high) * 1.001;
  const stopDist = Math.abs(last.close - slPrice);
  const stopPct = stopDist / last.close;

  if (stopPct < 0.001 || stopPct > 0.03) return null;

  const tpPrice = isLong
    ? last.close + TP_R * stopDist
    : last.close - TP_R * stopDist;

  return {
    type,
    entryPrice: last.close,
    slPrice,
    tpPrice,
    signalTime: last.closeTime,
    session,
    volRatio,
  };
}

/**
 * Batch detector — scans the full kline array and returns all session-filtered
 * volume spike signals (for backtesting and historical analysis).
 */
export function detectSessionSpikeBatch(
  klines: Kline[],
): { idx: number; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number; session: string; volRatio: number }[] {
  const out: { idx: number; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number; session: string; volRatio: number }[] = [];
  if (klines.length < 30) return out;

  let lastSig = -Infinity;
  for (let i = 25; i < klines.length; i++) {
    if (i - lastSig < 12) continue; // cooldown: 12 bars (3h on 15m)
    const bar = klines[i];
    const prevBar = klines[i - 1];

    // ── Session gate ──
    const utcHour = new Date(bar.closeTime).getUTCHours();
    const session = sessionLabel(utcHour);
    if (!isAllowedSession(utcHour)) continue;

    // ── Volume spike ≥ 2× 20-bar SMA (use 20 bars BEFORE the signal bar) ──
    if (i < 20) continue;
    let volSum = 0;
    for (let j = i - 20; j < i; j++) volSum += klines[j].volume;
    const volSma = volSum / 20;
    if (volSma <= 0) continue;
    const volRatio = bar.volume / volSma;
    if (volRatio < 2.0) continue;

    // ── Body ratio 0.3–0.7 ──
    const range = bar.high - bar.low;
    if (range <= 0) continue;
    const body = Math.abs(bar.close - bar.open);
    if (body / range < 0.2 || body / range > 0.8) continue;

    // ── Direction + strong close ──
    const mid = (bar.high + bar.low) / 2;
    if (bar.close > bar.open && bar.close > mid) {
      if (bar.close < bar.high * 0.999) continue;
      const sl = Math.min(bar.low, prevBar.low) * 0.999;
      const rd = bar.close - sl;
      const rp = rd / bar.close;
      if (rp >= 0.001 && rp <= 0.03) {
        out.push({ idx: i, type: "LONG", entryPrice: bar.close, slPrice: sl, tpPrice: bar.close + TP_R * rd, session, volRatio });
        lastSig = i; continue;
      }
    }
    if (bar.close < bar.open && bar.close < mid) {
      if (bar.close > bar.low * 1.001) continue;
      const sl = Math.max(bar.high, prevBar.high) * 1.001;
      const rd = sl - bar.close;
      const rp = rd / bar.close;
      if (rp >= 0.001 && rp <= 0.03) {
        out.push({ idx: i, type: "SHORT", entryPrice: bar.close, slPrice: sl, tpPrice: bar.close - TP_R * rd, session, volRatio });
        lastSig = i; continue;
      }
    }
  }
  return out;
}
