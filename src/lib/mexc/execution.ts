/**
 * EMA Momentum Strategy — Execution Engine
 *
 * Handles:
 *   - Market fill simulation (walks order book for VWAP)
 *   - Position tick updates (MFE/MAE, trailing, liquidation)
 *   - Trade recording (entry and close records)
 */

import type { Position, Side, Snapshot, TradeRecord } from "./types";
import { candleRangePct, computeAtrPct, last, movePct } from "./indicators";
import { getSession } from "./session";
import { bookMetrics, flowMetrics } from "./strategy";

// ── Fill Simulation ──

function slip(side: Side, fill: number, signal: number): number {
  if (!signal) return 0;
  const dir = side === "LONG" ? 1 : -1;
  return ((fill - signal) / signal) * 100 * dir;
}

export function simulateMarketFill(args: {
  side: Side;
  snap: Snapshot;
  notional: number;
  signalPrice: number;
  limitPrice?: number;
}): {
  price: number;
  filledFully: boolean;
  slippagePct: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  bidDepth: number;
  askDepth: number;
} {
  const { side, snap, notional, signalPrice } = args;
  const book = bookMetrics(snap.depth, snap.meta.contractSize);

  // Limit order
  if (args.limitPrice && args.limitPrice > 0) {
    const px =
      side === "LONG"
        ? Math.min(args.limitPrice, book.bestAsk || args.limitPrice)
        : Math.max(args.limitPrice, book.bestBid || args.limitPrice);
    return {
      price: px,
      filledFully: true,
      slippagePct: slip(side, px, signalPrice),
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      spreadPct: book.spreadPct,
      bidDepth: book.bidDepth,
      askDepth: book.askDepth,
    };
  }

  // Market order — walk the book
  const levels = side === "LONG" ? snap.depth.asks : snap.depth.bids;
  const contractSize = snap.meta.contractSize || 1;
  let remaining = notional;
  let cost = 0;
  let filledCoin = 0;

  for (const lvl of levels) {
    if (remaining <= 0) break;
    const levelNotional = lvl.price * lvl.size * contractSize;
    const take = Math.min(remaining, Math.max(levelNotional, remaining * 0.15));
    const coin = take / lvl.price;
    cost += take;
    filledCoin += coin;
    remaining -= take;
  }

  if (filledCoin <= 0) {
    const px = side === "LONG" ? book.bestAsk : book.bestBid;
    return {
      price: px,
      filledFully: true,
      slippagePct: slip(side, px, signalPrice),
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      spreadPct: book.spreadPct,
      bidDepth: book.bidDepth,
      askDepth: book.askDepth,
    };
  }

  const vwap = cost / filledCoin;
  const impact =
    remaining > 0 ? (remaining / notional) * 0.04 * (side === "LONG" ? 1 : -1) : 0;
  const price = vwap * (1 + impact / 100);

  return {
    price,
    filledFully: remaining <= notional * 0.02,
    slippagePct: slip(side, price, signalPrice),
    bestBid: book.bestBid,
    bestAsk: book.bestAsk,
    spreadPct: book.spreadPct,
    bidDepth: book.bidDepth,
    askDepth: book.askDepth,
  };
}

// ── PnL & Liquidation ──

export function pnlUsd(pos: Pick<Position, "side" | "entryPrice" | "qtyCoin">, price: number): number {
  const dir = pos.side === "LONG" ? 1 : -1;
  return (price - pos.entryPrice) * pos.qtyCoin * dir;
}

export function liqPrice(pos: Pick<Position, "side" | "entryPrice" | "leverage">): number {
  const mmr = 0.004;
  if (pos.side === "LONG") {
    return pos.entryPrice * (1 - 1 / pos.leverage + mmr);
  }
  return pos.entryPrice * (1 + 1 / pos.leverage - mmr);
}

// ── Build Entry Record ──

export function buildEntryRecord(args: {
  id: string;
  snap: Snapshot;
  side: Side;
  signalTime: number;
  signalPrice: number;
  entryTime: number;
  entryPrice: number;
  margin: number;
  leverage: number;
  qtyCoin: number;
  orderType: "MARKET" | "LIMIT";
  filledFully: boolean;
  feeRate: number;
  feePaid: number;
  source: "BOT" | "MANUAL";
  fill: ReturnType<typeof simulateMarketFill>;
  stopPrice?: number;
  takePrice?: number;
}): Position {
  const { snap, fill } = args;
  const flow = flowMetrics(snap.recentTrades);
  const lastCandle = last(snap.candles);
  const btcStart = snap.btcCandles[0]?.close;
  const btcEnd = last(snap.btcCandles)?.close;
  const btcChangePctSameWindow =
    btcStart && btcEnd ? ((btcEnd - btcStart) / btcStart) * 100 : undefined;

  return {
    id: args.id,
    symbol: snap.symbol,
    side: args.side,
    signalTime: args.signalTime,
    entryTime: args.entryTime,
    signalPrice: args.signalPrice,
    entryPrice: args.entryPrice,
    size: args.qtyCoin,
    margin: args.margin,
    leverage: args.leverage,
    notional: args.margin * args.leverage,
    qtyCoin: args.qtyCoin,
    orderType: args.orderType,
    filledFully: args.filledFully,
    feeRate: args.feeRate,
    feePaid: args.feePaid,
    source: args.source,
    status: "OPEN",
    slippagePct: fill.slippagePct,
    bestBid: fill.bestBid,
    bestAsk: fill.bestAsk,
    spreadPct: fill.spreadPct,
    latencyMs: args.entryTime - args.signalTime,
    bidDepth: fill.bidDepth,
    askDepth: fill.askDepth,
    bookImbalance: bookMetrics(snap.depth, snap.meta.contractSize).imbalance,
    aggressiveBuyVol5s: flow.buyVol,
    aggressiveSellVol5s: flow.sellVol,
    tradeFlowBias: flow.bias,
    openInterest: snap.ticker.holdVol,
    volAtEntry: snap.ticker.volume24 ?? 0,
    candleRangePct: lastCandle ? candleRangePct(lastCandle) : 0,
    atrPct: computeAtrPct(snap.candles.slice(-21)),
    fundingRate: snap.fundingRate,
    btcPriceAtEntry: snap.btcLast,
    btcChangePctSameWindow,
    session: getSession(args.entryTime),
    mfePct: 0,
    maePct: 0,
    stopPrice: args.stopPrice,
    takePrice: args.takePrice,
    trailFromMfePct: 0.35,
  };
}

// ── Tick Update ──

export function applyTickToPosition(
  pos: Position,
  price: number,
  now: number,
  trailing: boolean,
): {
  pos: Position;
  exit?: { reason: "take" | "stop" | "trail" | "liq"; price: number; time: number };
} {
  const m = movePct(pos.side, pos.entryPrice, price);
  const next: Position = {
    ...pos,
    mfePct: Math.max(pos.mfePct ?? -Infinity, m),
    maePct: Math.min(pos.maePct ?? Infinity, m),
  };

  // 1. Liquidation check
  const liq = liqPrice(pos);
  if (pos.side === "LONG" && price <= liq) {
    return { pos: next, exit: { reason: "liq", price: liq, time: now } };
  }
  if (pos.side === "SHORT" && price >= liq) {
    return { pos: next, exit: { reason: "liq", price: liq, time: now } };
  }

  // 2. Take profit
  if (next.takePrice !== undefined) {
    if (pos.side === "LONG" && price >= next.takePrice) {
      return { pos: next, exit: { reason: "take", price: next.takePrice, time: now } };
    }
    if (pos.side === "SHORT" && price <= next.takePrice) {
      return { pos: next, exit: { reason: "take", price: next.takePrice, time: now } };
    }
  }

  // 3. Trailing stop (only if in profit and trailing enabled)
  if (trailing && (next.mfePct ?? 0) > 0.45 && next.trailFromMfePct) {
    const trailDist = next.trailFromMfePct;
    const trailPrice =
      pos.side === "LONG"
        ? pos.entryPrice * (1 + ((next.mfePct ?? 0) - trailDist) / 100)
        : pos.entryPrice * (1 - ((next.mfePct ?? 0) - trailDist) / 100);
    if (pos.side === "LONG" && price <= trailPrice && m < (next.mfePct ?? 0) - trailDist * 0.4) {
      return { pos: next, exit: { reason: "trail", price, time: now } };
    }
    if (pos.side === "SHORT" && price >= trailPrice && m < (next.mfePct ?? 0) - trailDist * 0.4) {
      return { pos: next, exit: { reason: "trail", price, time: now } };
    }
  }

  // 4. Stop loss
  if (next.stopPrice !== undefined) {
    if (pos.side === "LONG" && price <= next.stopPrice) {
      return { pos: next, exit: { reason: "stop", price: next.stopPrice, time: now } };
    }
    if (pos.side === "SHORT" && price >= next.stopPrice) {
      return { pos: next, exit: { reason: "stop", price: next.stopPrice, time: now } };
    }
  }

  // 5. Time exit (45 min max hold, only if in profit)
  const maxHold = 45 * 60 * 1000;
  if (now - pos.entryTime > maxHold && m >= 0) {
    return { pos: next, exit: { reason: "take", price, time: now } };
  }

  return { pos: next };
}

// ── Close Record ──

export function closeRecord(
  pos: Position,
  exitTime: number,
  exitPrice: number,
  status: "CLOSED" | "LIQUIDATED" = "CLOSED",
): TradeRecord {
  const gross = pnlUsd(pos, exitPrice);
  const exitFee = exitPrice * pos.qtyCoin * (pos.feeRate ?? 0);
  const net = gross - exitFee;
  const pnlPct = movePct(pos.side, pos.entryPrice, exitPrice);
  return {
    ...pos,
    status,
    exitTime,
    exitPrice,
    timeInTradeMs: exitTime - pos.entryTime,
    pnlPct,
    pnlUsd: net,
    feePaid: (pos.feePaid ?? 0) + exitFee,
  };
}
