/**
 * Independent short-only, paper-only MEXC mean-reversion book.
 * Uses the Layer 2 tracked universe but an isolated account, ledger tag,
 * cooldown map, stats, start/stop control and dedicated exit tick.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import { api, internal } from "./_generated/api";
import {
  fetchAllTickers,
  fetchFundingRateHistory,
  fetchFundingRateWithStatus,
  fetchKlines,
  fetchTickerPrice,
} from "../lib/mexc/mexcFetchers";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import { SHORT_MEAN_REVERSION_BOOK } from "../lib/books";
import {
  evaluateShortMeanReversion,
  isExtremeBullRegime,
  shortMrBtcRegimeCacheHit,
  shortMrBtcRegimeBarClose,
  shortMrExpectedRsiBarClose,
  shortMrNeedsRsiRefresh,
  shortMrCircuitBreaker,
  shortMrMaxOpenPositions,
  shortMrEntrySize,
  shortMrUtcDayKey,
  shortMrExitReason,
  shortMrFundingCashflow,
  shortMrStopBreach,
  shortMrNetRewardRisk,
  shortMrStopPct,
  shortMrThresholds,
} from "../lib/short-mean-reversion";
import { wilderRsi } from "../lib/wilder-rsi";

const START_BALANCE = 150;
const ENTRY_SLIP_BPS = 5;
const MAX_BOOK_NOTIONAL_MULTIPLE = 3;
const MAX_ENTRIES_PER_TICK = 3;

export const shortMeanReversionTick = action({
  args: { cron: v.optional(v.boolean()) },
  handler: async (
    ctx,
    args,
  ): Promise<{
    status: string;
    scanned: number;
    entries: number;
    results: string[];
  }> => {
    if (args.cron)
      await ctx
        .runMutation(internal.heartbeat.record, {
          job: "short-mean-reversion-paper",
        })
        .catch(() => {});
    const account: any = await ctx.runMutation(
      api.paperTrading.ensureShortMeanReversionAccount,
      {},
    );
    if (!account?.enabled)
      return {
        status: "paused",
        scanned: 0,
        entries: 0,
        results: ["Short mean-reversion paper book is paused"],
      };

    const lease = await ctx.runMutation(
      api.paperTrading.acquireShortMeanReversionScanLock,
      { now: Date.now(), leaseMs: 20 * 60_000 },
    );
    if (!lease?.locked)
      return {
        status: "skip",
        scanned: 0,
        entries: 0,
        results: ["Another short-book scan is already running"],
      };
    try {
      const now = Date.now();
      const balance = Math.max(0, Number(account.balance ?? START_BALANCE));
      const accountStart = Math.max(
        1,
        Number(account.startBalance ?? START_BALANCE),
      );
      const open: any[] = await ctx.runQuery(
        api.paperTrading.getShortMeanReversionOpenTrades,
        {},
      );
      let tickerMap: Awaited<ReturnType<typeof fetchAllTickers>> | undefined;
      let tickerMapPromise:
        | Promise<Awaited<ReturnType<typeof fetchAllTickers>> | undefined>
        | undefined;
      const getTickerMap = () => {
        if (!tickerMapPromise) {
          tickerMapPromise = fetchAllTickers().catch(() => undefined);
        }
        return tickerMapPromise;
      };
      // A flat book does not need a current-price snapshot unless a confirmed
      // setup reaches the entry decision. With open positions it remains
      // mandatory for the daily mark-to-market loss guard.
      if (open.length) tickerMap = await getTickerMap();
      const dayStart = new Date(now);
      dayStart.setUTCHours(0, 0, 0, 0);
      const realizedToday: number = Number(
        await ctx.runMutation(
          internal.paperTrading.ensureShortMeanReversionDailyPnl,
          {
            day: shortMrUtcDayKey(now),
            since: dayStart.getTime(),
            until: now,
          },
        ),
      );
      let unrealizedToday = 0;
      let markDataComplete = true;
      for (const trade of open) {
        const price = Number(tickerMap?.get(trade.coin)?.last ?? 0);
        if (!(price > 0)) {
          markDataComplete = false;
          continue;
        }
        const notional = Number(trade.entryPrice) * Number(trade.sizeCoin);
        unrealizedToday +=
          (Number(trade.entryPrice) - price) * Number(trade.sizeCoin) -
          notional * 0.0016;
      }
      const dailyLossLimit = accountStart * 0.025;
      const dailyPnl: number = realizedToday + unrealizedToday;
      if (dailyPnl <= -dailyLossLimit) {
        const status: string = `daily-loss limit reached: $${dailyPnl.toFixed(2)} (realized + open mark) / $${dailyLossLimit.toFixed(2)}`;
        await ctx.runMutation(api.paperTrading.recordShortMeanReversionScan, {
          time: now,
          result: status,
          scanned: 0,
          entries: 0,
        });
        return {
          status: "daily-loss-limit",
          scanned: 0,
          entries: 0,
          results: [status],
        };
      }
      if (!markDataComplete)
        return {
          status: "mark-price-unavailable",
          scanned: 0,
          entries: 0,
          results: ["Open position mark missing; fail-closed on new entries"],
        };
      const maxOpen = shortMrMaxOpenPositions(account.shortMrMaxOpenPositions);
      if (open.length >= maxOpen)
        return {
          status: "position-limit",
          scanned: 0,
          entries: 0,
          results: [`Maximum ${maxOpen} open positions already reached`],
        };

      const recentClosed: any[] = await ctx.runQuery(
        api.paperTrading.getShortMeanReversionRecentClosed,
        { n: 20 },
      );
      const breaker = shortMrCircuitBreaker(recentClosed, now);
      if (breaker.tripped) {
        const status = `rolling circuit breaker: ${breaker.wins}/${breaker.sample} wins in last 7d of closes`;
        await ctx.runMutation(api.paperTrading.recordShortMeanReversionScan, {
          time: now,
          result: status,
          scanned: 0,
          entries: 0,
        });
        return {
          status: "circuit-breaker",
          scanned: 0,
          entries: 0,
          results: [status],
        };
      }

      let metricsTick: any = null;
      try {
        metricsTick = await ctx.runQuery(
          api.marketData.getLatestLayer1Tick,
          {},
        );
      } catch {
        /* below: no trade without fresh filters */
      }
      const metrics = metricsTick?.metrics ?? {};
      const metricsFresh =
        metricsTick?.timestamp && now - metricsTick.timestamp <= 20 * 60_000;
      const regimeBarClose = shortMrBtcRegimeBarClose(now);
      let btcRegimeAvailable = false;
      let bullRegime = false;
      if (
        shortMrBtcRegimeCacheHit(account.shortMrBtcRegimeBarClose, now) &&
        typeof account.shortMrBtcExtremeBull === "boolean"
      ) {
        btcRegimeAvailable = true;
        bullRegime = account.shortMrBtcExtremeBull;
      } else {
        let btcBars: any[] = [];
        try {
          btcBars = await fetchKlines("BTC", "4h", 240);
        } catch {
          /* fail closed for new short entries */
        }
        const latestBarClose = Number(
          btcBars[btcBars.length - 1]?.closeTime ?? 0,
        );
        // Do not stamp an older/stale response as current: the gate remains
        // fail-closed until the expected closed candle is available.
        btcRegimeAvailable =
          btcBars.length >= 80 && latestBarClose >= regimeBarClose;
        if (btcRegimeAvailable) {
          bullRegime = isExtremeBullRegime(btcBars);
          await ctx
            .runMutation(
              internal.paperTrading.cacheShortMeanReversionBtcRegime,
              {
                barClose: regimeBarClose,
                extremeBull: bullRegime,
              },
            )
            .catch(() => {});
        }
      }
      const openCoins = new Set(open.map((trade) => trade.coin));
      const results: string[] = [];
      let entries = 0;
      let scanned = 0;
      let openNotional = open.reduce(
        (sum, trade) => sum + Number(trade.entryPrice) * Number(trade.sizeCoin),
        0,
      );
      const cooldownUntil = account.cooldownUntil ?? {};

      for (
        let offset = 0;
        offset < LAYER1_PAIRS.length &&
        entries < MAX_ENTRIES_PER_TICK &&
        open.length + entries < maxOpen;
        offset += 4
      ) {
        const batch = LAYER1_PAIRS.slice(offset, offset + 4);
        const evaluated = await Promise.all(
          batch.map(async (coin) => {
            if (openCoins.has(coin) || Number(cooldownUntil[coin] ?? 0) > now)
              return { coin, skip: "open/cooldown" };
            const m = metrics[coin];
            const thresholds = shortMrThresholds(coin);
            if (!metricsFresh || !m || m.fundingValid !== true)
              return { coin, skip: "missing/stale market metrics" };
            if (!btcRegimeAvailable)
              return { coin, skip: "BTC regime data unavailable" };
            if (Number(m.spreadPct ?? Infinity) > thresholds.spread)
              return { coin, skip: "spread above limit" };
            if (bullRegime) return { coin, skip: "BTC extreme-bull regime" };
            let candles: any[];
            try {
              candles = await fetchKlines(coin, "15m", 60);
            } catch {
              return { coin, skip: "15m candles unavailable" };
            }
            const signal = evaluateShortMeanReversion(coin, candles);
            if (!signal.signal)
              return { coin, skip: signal.reason, signal, candles };
            const signalBar = candles[candles.length - 1];
            if (!signalBar || now - signalBar.closeTime > 20 * 60_000)
              return {
                coin,
                skip: "reversal candle is stale",
                signal,
                candles,
              };
            // Keep a fresh funding check only for confirmed candidates. L1's
            // snapshot is useful as a cheap validity prefilter, but it caches
            // the slow funding field and can be hours old relative to the live
            // MEXC estimate immediately before entry.
            if (m.fundingValid !== true)
              return {
                coin,
                skip: "funding unavailable in fresh market snapshot",
                signal,
                candles,
              };
            let funding: { rate: number; ok: boolean };
            try {
              funding = await fetchFundingRateWithStatus(coin);
            } catch {
              funding = { rate: 0, ok: false };
            }
            if (
              !funding.ok ||
              !Number.isFinite(funding.rate) ||
              !(funding.rate > 0)
            )
              return {
                coin,
                skip: "fresh funding is not positive for this short",
                signal,
                candles,
              };
            const fundingRate = funding.rate;
            tickerMap = await getTickerMap();
            let price = Number(tickerMap?.get(coin)?.last ?? 0);
            if (!(price > 0)) {
              try {
                price = await fetchTickerPrice(coin);
              } catch {
                price = 0;
              }
            }
            if (!(price > 0))
              return { coin, skip: "no current MEXC price", signal, candles };
            const entry = price * (1 - ENTRY_SLIP_BPS / 10_000);
            if (entry > signalBar.close * 1.005)
              return {
                coin,
                skip: "entry has drifted more than 0.5% above the reversal close",
                signal,
                candles,
              };
            const stopPct = shortMrStopPct(coin, signal.atrPct);
            if (stopPct == null)
              return {
                coin,
                skip: "ATR stop exceeds asset-class cap",
                signal,
                candles,
              };
            const stop = entry * (1 + stopPct / 100);
            const target = signal.middleBand ?? 0;
            const rewardRisk = shortMrNetRewardRisk(
              entry,
              target,
              stopPct,
              ENTRY_SLIP_BPS,
            );
            if (rewardRisk < 1.25)
              return {
                coin,
                skip: `net reward/risk ${rewardRisk.toFixed(2)} below 1.25`,
                signal,
                candles,
              };
            const qty = shortMrEntrySize(balance, entry, stopPct);
            if (
              !(qty > 0) ||
              openNotional + entry * qty > balance * MAX_BOOK_NOTIONAL_MULTIPLE
            )
              return {
                coin,
                skip: "position/book notional cap",
                signal,
                candles,
              };
            return {
              coin,
              signal,
              candles,
              marketPrice: price,
              entry,
              stop,
              target,
              stopPct,
              rewardRisk,
              qty,
              fundingRate,
            };
          }),
        );

        for (const row of evaluated) {
          if (
            open.length + entries >= maxOpen ||
            entries >= MAX_ENTRIES_PER_TICK
          )
            break;
          scanned++;
          if ("skip" in row) {
            if (row.signal?.signal)
              results.push(`${row.coin}: skipped — ${row.skip}`);
            continue;
          }
          if (
            openNotional + row.entry * row.qty >
            balance * MAX_BOOK_NOTIONAL_MULTIPLE
          ) {
            results.push(`${row.coin}: skipped — combined book notional cap`);
            continue;
          }
          const entryFee = row.entry * row.qty * 0.0008;
          const exitFeeEstimate = row.entry * row.qty * 0.0008;
          const adverseStopFill = row.stop * (1 + 5 / 10_000);
          const estimatedFundingLoss =
            Math.max(0, -row.fundingRate) * row.entry * row.qty;
          const stopLossEstimate =
            (adverseStopFill - row.entry) * row.qty +
            entryFee +
            exitFeeEstimate +
            estimatedFundingLoss;
          if (stopLossEstimate > balance * 0.005) {
            results.push(
              `${row.coin}: skipped — cost-adjusted stop risk exceeds 0.5% equity`,
            );
            continue;
          }
          const inserted = await ctx.runMutation(api.paperTrading.insertTrade, {
            coin: row.coin,
            type: "SHORT",
            entryPrice: row.entry,
            slPrice: row.stop,
            tpPrice: row.target,
            sizeCoin: row.qty,
            leverage: Math.min(
              3,
              Math.max(1, (row.entry * row.qty) / Math.max(balance, 1)),
            ),
            entryTime: now,
            signalTime: row.candles[row.candles.length - 1].closeTime,
            signalPrice: row.marketPrice,
            confirmedAt: now,
            variant: "mexc-short-mean-reversion-v1",
            book: SHORT_MEAN_REVERSION_BOOK,
            session:
              new Date(now).getUTCHours() < 8
                ? "asia"
                : new Date(now).getUTCHours() < 16
                  ? "london"
                  : "ny",
            regime: bullRegime ? "extreme-bull" : "not-extreme-bull",
            volPct: row.signal.atrPct,
            atrPctAtEntry: row.signal.atrPct,
            spreadPct: Number(metrics[row.coin]?.spreadPct),
            fundingRate: row.fundingRate,
            oiAtEntry: Number(metrics[row.coin]?.oi ?? 0) || undefined,
            shortMrRsi7: row.signal.rsi7 ?? undefined,
            shortMrRsi14: row.signal.rsi14 ?? undefined,
            shortMrUpperBand: row.signal.upperBand ?? undefined,
            shortMrMiddleBand: row.signal.middleBand ?? undefined,
            shortMrVolumeRatio: row.signal.volumeRatio ?? undefined,
            shortScore: 1,
            longScore: 0,
          });
          if (!inserted) continue;
          openCoins.add(row.coin);
          openNotional += row.entry * row.qty;
          entries++;
          results.push(
            `${row.coin}: PAPER SHORT @ ${row.entry.toPrecision(7)} · SL ${row.stop.toPrecision(7)} · mean target ${row.target.toPrecision(7)} · net R:R ${row.rewardRisk.toFixed(2)}`,
          );
        }
      }
      const summary = bullRegime
        ? `Extreme BTC bull filter active; ${scanned} pairs checked`
        : results.length
          ? results.join(" | ")
          : `${scanned} pairs checked; no confirmed short setup`;
      await ctx.runMutation(api.paperTrading.recordShortMeanReversionScan, {
        time: now,
        result: summary,
        scanned,
        entries,
      });
      return { status: "ok", scanned, entries, results };
    } finally {
      await ctx
        .runMutation(api.paperTrading.releaseShortMeanReversionScanLock, {})
        .catch(() => {});
    }
  },
});

export const manualCloseShortMeanReversion = action({
  args: { tradeId: v.id("paperTrades") },
  handler: async (ctx, args): Promise<boolean> => {
    const trade: any = await ctx.runQuery(api.paperTrading.getTradeById, {
      id: args.tradeId,
    });
    if (
      !trade ||
      trade.book !== SHORT_MEAN_REVERSION_BOOK ||
      trade.type !== "SHORT" ||
      trade.status !== "open"
    )
      throw new Error("Short paper position is not open");
    const price = await fetchTickerPrice(trade.coin);
    if (!(price > 0)) throw new Error(`No current MEXC mark for ${trade.coin}`);
    return await ctx.runAction(
      internal.paperTrading.closeShortMeanReversionBookTrade,
      {
        id: args.tradeId,
        exitPrice: price,
        exitTime: Date.now(),
        reason: "Manual Close",
      },
    );
  },
});

export const resolveShortMeanReversionExits = action({
  args: { cron: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    if (args.cron)
      await ctx
        .runMutation(internal.heartbeat.record, {
          job: "short-mean-reversion-exit",
        })
        .catch(() => {});
    // The exit job fires every five minutes even when the paper book is idle.
    // Read the indexed open-position set first and avoid a second DB read for
    // account/cache state when there is nothing to manage.
    const positions: any[] = await ctx.runQuery(
      api.paperTrading.getShortMeanReversionOpenTrades,
      {},
    );
    if (!positions.length) return { checked: 0, closed: 0, results: [] };
    const account: any = await ctx.runQuery(
      api.paperTrading.getShortMeanReversionAccount,
      {},
    );
    if (!account) return { checked: positions.length, closed: 0, results: [] };
    let tickerMap: Awaited<ReturnType<typeof fetchAllTickers>> | undefined;
    try {
      tickerMap = await fetchAllTickers();
    } catch {
      tickerMap = undefined;
    }
    const now = Date.now();
    const expectedRsiBarClose = shortMrExpectedRsiBarClose(now);
    const rsiChecks: Record<string, number> = {
      ...(account.shortMrRsiBarClose ?? {}),
    };
    const rsiValues: Record<string, number> = {
      ...(account.shortMrRsiValue ?? {}),
    };
    const changedRsi: Array<{
      coin: string;
      barClose: number;
      rsi7: number;
    }> = [];
    const results: string[] = [];
    let closed = 0;
    for (const trade of positions) {
      let price = Number(tickerMap?.get(trade.coin)?.last ?? 0);
      if (!(price > 0)) {
        try {
          price = await fetchTickerPrice(trade.coin);
        } catch {
          price = 0;
        }
      }
      if (!(price > 0)) {
        results.push(`${trade.coin}: no price; keep position open`);
        continue;
      }
      let rsi7: number | null =
        rsiChecks[trade.coin] === expectedRsiBarClose &&
        Number.isFinite(rsiValues[trade.coin])
          ? rsiValues[trade.coin]
          : null;
      if (shortMrNeedsRsiRefresh(rsiChecks[trade.coin], now)) {
        try {
          const bars = await fetchKlines(trade.coin, "15m", 30);
          const latestBarClose = Number(bars[bars.length - 1]?.closeTime ?? 0);
          // RSI exit logic only changes on a closed 15m candle. Reuse the last
          // completed RSI decision between candles; keep stop/target/time checks
          // on every 5m poll. A stale response is not marked as checked.
          if (latestBarClose >= expectedRsiBarClose) {
            rsi7 = wilderRsi(
              bars.map((bar) => bar.close),
              7,
            );
            if (rsi7 != null && Number.isFinite(rsi7)) {
              rsiChecks[trade.coin] = latestBarClose;
              rsiValues[trade.coin] = rsi7;
              changedRsi.push({
                coin: trade.coin,
                barClose: latestBarClose,
                rsi7,
              });
            }
          }
        } catch {
          /* stop/target/time checks below still apply; retry next poll */
        }
      }
      // A short's stop is hit by upward spikes, which a 5-minute spot poll can
      // miss. Use the highest high of the last two closed 5m bars (the gap since
      // the previous poll) so a wick through the stop is caught, and fill at that
      // high (the worse, conservative price) instead of the polled price.
      let recentHighs: number[] = [];
      try {
        const recent5m = await fetchKlines(trade.coin, "5m", 2, now);
        recentHighs = recent5m.map((bar) => Number(bar.high));
      } catch {
        /* polled price alone still checks the stop; retry next poll */
      }
      const breach = shortMrStopBreach({
        price,
        recentHighs,
        stopPrice: trade.slPrice,
      });
      const stopHit = breach.hit;
      const stopBreachPrice = breach.fillPrice;
      const reason = stopHit
        ? "Stop Loss"
        : shortMrExitReason({
            price,
            stopPrice: trade.slPrice,
            targetPrice: trade.tpPrice,
            rsi7,
            entryTime: trade.entryTime,
            now,
            coin: trade.coin,
          });
      if (!reason) continue;
      const didClose = await ctx.runAction(
        internal.paperTrading.closeShortMeanReversionBookTrade,
        {
          id: trade._id,
          exitPrice: stopHit ? stopBreachPrice : price,
          exitTime: now,
          reason,
        },
      );
      if (didClose) {
        closed++;
        results.push(`${trade.coin}: ${reason}`);
      }
    }
    if (changedRsi.length) {
      await ctx
        .runMutation(internal.paperTrading.recordShortMeanReversionRsiChecks, {
          checks: changedRsi,
        })
        .catch(() => {});
    }
    return { checked: positions.length, closed, results };
  },
});
