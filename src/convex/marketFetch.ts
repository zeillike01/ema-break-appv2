/**
 * MARKET FETCH — default-runtime helpers that read MEXC via the Node relay.
 *
 * Default-runtime actions get 403 from MEXC's WAF on direct fetches (see
 * marketRelay.ts). Each helper here runs the matching `marketRelay` action,
 * so callers keep the same return shapes as the direct
 * `lib/mexc/mexcFetchers` functions they replace.
 */
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Kline } from "../lib/types";
import type {
  fetchDepth as fetchDepthShape,
  fetchTickerRaw as tickerRawShape,
  fetchRecentTrades as fetchRecentTradesShape,
  fetchFundingRateWithStatus as fundingShape,
  fetchFundingRateHistory as fundingHistoryShape,
  fetchHtfTrend1hRaw as htfShape,
} from "../lib/mexc/mexcFetchers";

export function relayKlines(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
  interval: string,
  bars: number,
  endMs?: number,
): Promise<Kline[]> {
  return ctx.runAction(internal.marketRelay.klines, { coin, interval, bars, endMs });
}

export function relayTickerPrice(ctx: Pick<ActionCtx, "runAction">, coin: string): Promise<number> {
  return ctx.runAction(internal.marketRelay.tickerPrice, { coin });
}

export function relayTicker(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
): Promise<{ last: number; volume24: number }> {
  return ctx.runAction(internal.marketRelay.ticker, { coin });
}

export function relayTickerRaw(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
): ReturnType<typeof tickerRawShape> {
  return ctx.runAction(internal.marketRelay.tickerRaw, { coin });
}

export async function relayAllTickers(
  ctx: Pick<ActionCtx, "runAction">,
): Promise<Map<string, { last: number; volume24: number; holdVol?: number }>> {
  const record = await ctx.runAction(internal.marketRelay.allTickers, {});
  return new Map(Object.entries(record));
}

export function relayDepth(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
): ReturnType<typeof fetchDepthShape> {
  return ctx.runAction(internal.marketRelay.depth, { coin });
}

export function relayFundingWithStatus(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
): ReturnType<typeof fundingShape> {
  return ctx.runAction(internal.marketRelay.fundingWithStatus, { coin });
}

export function relayFundingHistory(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
  earliestMs: number,
  latestMs = Date.now(),
): ReturnType<typeof fundingHistoryShape> {
  return ctx.runAction(internal.marketRelay.fundingHistory, { coin, earliestMs, latestMs });
}

export function relayRecentTrades(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
): ReturnType<typeof fetchRecentTradesShape> {
  return ctx.runAction(internal.marketRelay.recentTrades, { coin });
}

export function relayContractSize(ctx: Pick<ActionCtx, "runAction">, coin: string): Promise<number> {
  return ctx.runAction(internal.marketRelay.contractSize, { coin });
}

export function relayHtfRaw(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
  tf: "1h" | "4h",
  period: number,
): Promise<NonNullable<Awaited<ReturnType<typeof htfShape>>> | null> {
  return ctx.runAction(internal.marketRelay.htfTrendRaw, { coin, tf, period });
}
