/**
 * WOLFE TICK — hourly forward test of the luxphase2 `wolfe-waves` strategy.
 *
 * Runs the EXACT backtested definition (S3 `wolfe-waves`: 5-pivot Wolfe
 * pattern + 1-3 trendline break, SMA20-cross exits, 1xATR stop, 2R target)
 * against closed 1H MEXC bars and books paper trades under the `wolfe` tag.
 * Reusing the StratDef object (not a re-implementation) is the whole point:
 * the forward record tests the thing the 4Y backtest measured, and any
 * future change to the shared definition changes both together.
 *
 * Entry/exit split (mutations cannot fetch, so this action decides):
 *   - SMA20 signal exits are evaluated here at the last closed bar and
 *     booked via closeWolfeSignalExits (patched close + stats fold).
 *   - Stops/targets resolve on the shared 5-minute exit tick, which is
 *     book-agnostic (STATS_BOOKS) and needs no per-book logic. Wolfe rows
 *     carry no trail fields, so the r-lock pass skips them and they keep
 *     the backtest's fixed 2R bracket under ticker-sampled stops.
 *
 * DEVIATIONS FROM THE BACKTEST (all conservative, all documented):
 *   - Entry price is the signal-bar close, not next-bar-open (the tick runs
 *     :13 past the hour; the open is 13 minutes gone). Same fill for the
 *     SMA20 exit leg.
 *   - insertTrade's per-(book,coin) open lock + (book,coin,signalTime)
 *     dedupe make re-runs and overlapping ticks idempotent.
 *   - No cooldown tracker (layer2-only instrument); Wolfe signals are rare
 *     (~0.35/coin/day in the 4Y run) and one-position-per-coin suffices.
 *   - Universe mirrors Layer 1 minus BTC, plus 10 Wolfe-only extras
 *     (user request 2026-10-08): this
 *     DELIBERATELY leaves the 4Y backtest's 13-coin evidence basis — coins
 *     outside it have no in-sample record, so the forward record is the
 *     only evidence for them. BTC excluded (user request).
 */
import { action, type ActionCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { buildCache } from "../lib/luxphase2/engine";
import type { Bars } from "../lib/luxphase2/indicators";
import { S3, lastPivots } from "../lib/luxphase2/strategies3";
import type { Cache } from "../lib/luxphase2/engine";
import type { Id } from "./_generated/dataModel";
import {
  WOLFE_CONFIG,
  configHash,
  countMissingBars,
  extractSignalFeatures,
} from "../lib/wolfe-analytics";
import { WOLFE_BOOK } from "../lib/books";
import { atrPct, computeExcursion } from "../lib/exit-telemetry";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import { wolfeUniverse } from "../lib/wolfe-universe";

/**
 * Layer-1 universe minus BTC, plus the Wolfe-only extra cohort
 * (src/lib/wolfe-universe.ts). Derived, so layer1 adds/removes flow through
 * automatically. Stops/targets on delisted coins still resolve via the shared
 * book-agnostic 5-minute exit tick.
 */
const WOLFE_COINS: readonly string[] = wolfeUniverse(LAYER1_PAIRS);

const KLINE_BARS = 400;
const MIN_BARS = 260; // EMA200 + pivot lookback + margin
const RISK_PCT = 0.01;
const STOP_ATRS = 1; // wolfe-waves stopAtrs
const TARGET_R = 2; // wolfe-waves targetR
// Costs (0.05% fee + 0.05% slippage/side, backtest-identical) are booked in
// closeWolfeSignalExits and the shared exit tick — not here.

const WOLFE_DEF = S3.find((s) => s.slug === "wolfe-waves");
const HOUR_MS = 3_600_000;

/** Logging failures are recorded and swallowed: they must never block a trade path. */
async function logFailure(ctx: ActionCtx, where: string, e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  await ctx.runMutation(internal.wolfeLog.logError, { where, message }).catch(() => {});
}

export const wolfeTick = action({
  args: {},
  handler: async (ctx) => {
    await ctx.runMutation(internal.heartbeat.record, { job: "wolfe-tick" }).catch(() => {});
    if (!WOLFE_DEF) return { scanned: 0, entered: 0, signalClosed: 0, error: "wolfe-waves def missing" };

    // Config fingerprint for the logging layer. A new row appears only when a
    // parameter or CODE_VERSION changes (idempotent on hash). Logging-only.
    const configVersionId: Id<"configVersions"> | null = await ctx
      .runMutation(internal.wolfeLog.createConfigVersion, {
        ...WOLFE_CONFIG,
        configHash: configHash(WOLFE_CONFIG),
        gitCommit: process.env.WOLFE_GIT_COMMIT ?? "uncommitted",
      })
      .catch(async (e: unknown) => {
        await logFailure(ctx, "wolfe.createConfigVersion", e);
        return null;
      });

    const acct: any = await ctx
      .runMutation(api.paperTrading.ensureWolfeAccount, {})
      .catch(() => null);
    const equity = acct && acct.balance > 0 ? acct.balance : 150;

    const opens: any[] = await ctx
      .runQuery(api.paperTrading.getOpenBookTrades, { book: WOLFE_BOOK })
      .catch(() => []);
    const openByCoin = new Map(opens.map((t: any) => [t.coin, t]));

    let scanned = 0;
    let entered = 0;
    let signalClosed = 0;
    const skipped: string[] = [];
    const errors: string[] = [];
    // L1 strategy-state cache for exit-time churn reads — filled lazily,
    // only when a signal close actually fires (zero cost otherwise).
    let l1ByCoin: Map<string, any> | null = null;

    // Journals one detected pattern (taken or not). Logging only — the decision
    // is made by the unchanged code around it.
    const journal = async (
      coin: string,
      b: Bars,
      i: number,
      cache: Cache,
      dir: "long" | "short",
    ): Promise<Id<"signals"> | null> => {
      if (!configVersionId) return null;
      try {
        const f = extractSignalFeatures({
          bars: b,
          cache,
          i,
          direction: dir,
          pivots: lastPivots(b, cache, i, 5),
        });
        return await ctx.runMutation(internal.wolfeLog.logSignal, {
          ...f,
          symbol: coin,
          configVersionId,
        });
      } catch (e) {
        await logFailure(ctx, "wolfe.logSignal", e);
        return null;
      }
    };
    const markSkip = async (sigId: Id<"signals"> | null, reason: string) => {
      if (!sigId) return;
      await ctx
        .runMutation(internal.wolfeLog.markSignalSkipped, { signalId: sigId, skipReason: reason })
        .catch((e: unknown) => logFailure(ctx, "wolfe.markSignalSkipped", e));
    };

    for (const coin of WOLFE_COINS) {
      let klines: any[] = [];
      try {
        klines = await fetchKlines(coin, "1h", KLINE_BARS);
      } catch (e) {
        errors.push(`${coin}: klines ${e instanceof Error ? e.message : "fetch failed"}`);
        continue;
      }
      if (klines.length < MIN_BARS) {
        skipped.push(`${coin}: only ${klines.length}/${MIN_BARS} bars`);
        continue;
      }
      const b: Bars = {
        t: klines.map((k) => k.openTime),
        o: klines.map((k) => k.open),
        h: klines.map((k) => k.high),
        l: klines.map((k) => k.low),
        c: klines.map((k) => k.close),
        v: klines.map((k) => k.volume ?? 0),
      };
      // fetchKlines excludes the live candle; the newest bar is closed.
      const i = b.c.length - 1;
      const ageMin = (Date.now() - b.t[i]) / 60_000;
      if (ageMin > 120) {
        skipped.push(`${coin}: newest bar ${ageMin.toFixed(0)}m old`);
        continue;
      }
      scanned++;
      let cache;
      try {
        cache = buildCache(b);
      } catch (e) {
        errors.push(`${coin}: cache ${e instanceof Error ? e.message : "failed"}`);
        continue;
      }

      // Signal exits first (SMA20 cross at the closed bar, booked at its close).
      const open = openByCoin.get(coin);
      if (open) {
        const dirLong = open.type !== "SHORT";
        const exitHit = dirLong
          ? WOLFE_DEF.exitLong(b, i, cache)
          : WOLFE_DEF.exitShort(b, i, cache);
        if (exitHit) {
          try {
            // Leg-B parity telemetry (tuning plan item 1): excursion + vol
            // from the in-hand 1H bars (zero extra fetch — coarser than leg
            // A's 15m walk; comparable via the shared helper, not identical
            // resolution). BTC/ETH drift + L1 churn resolve lazily, only on
            // a close, and fail open to undefined.
            const bars1h = b.h.map((h, k) => ({
              high: h,
              low: b.l[k],
              closeTime: b.t[k] + 3_600_000,
            }));
            const excursion = computeExcursion(
              {
                type: open.type,
                entryPrice: open.entryPrice,
                slPrice: open.slPrice,
                entryTime: open.entryTime,
              },
              bars1h,
            );
            const volAtExit = atrPct(b.h, b.l, b.c);
            let volAtEntry: number | undefined;
            let volDelta: number | undefined;
            const entryIdx = b.t.findIndex((t) => t === open.entryTime);
            if (entryIdx >= 14) {
              volAtEntry = atrPct(
                b.h.slice(0, entryIdx + 1),
                b.l.slice(0, entryIdx + 1),
                b.c.slice(0, entryIdx + 1),
              );
              if (volAtEntry != null && volAtExit != null) {
                volDelta = +(volAtExit - volAtEntry).toFixed(4);
              }
            }
            let btcMoveDuringTrade: number | undefined;
            let ethMoveDuringTrade: number | undefined;
            try {
              const tradeHours = Math.max(
                2,
                Math.ceil((b.t[i] - open.entryTime) / 3_600_000),
              );
              const n = Math.min(tradeHours + 2, 100);
              const [btcK, ethK] = await Promise.all([
                fetchKlines("BTC", "1h", n).catch(() => []),
                fetchKlines("ETH", "1h", n).catch(() => []),
              ]);
              if (btcK.length >= 2) {
                btcMoveDuringTrade = +(
                  ((btcK[btcK.length - 1].close - btcK[0].close) /
                    btcK[0].close) *
                  100
                ).toFixed(4);
              }
              if (ethK.length >= 2) {
                ethMoveDuringTrade = +(
                  ((ethK[ethK.length - 1].close - ethK[0].close) /
                    ethK[0].close) *
                  100
                ).toFixed(4);
              }
            } catch {
              /* fail-open: close still books without market context */
            }
            let churnPctAtExit: number | undefined;
            let churnRatioAtExit: number | undefined;
            let churnTradedUsdAtExit: number | undefined;
            try {
              if (!l1ByCoin) {
                l1ByCoin = new Map<string, any>();
                const states: any[] = await ctx.runQuery(
                  api.strategyEngine.getAllStrategyStates,
                  {},
                );
                for (const s of states) l1ByCoin.set(s.pair, s);
              }
              const l1 = l1ByCoin.get(coin);
              churnPctAtExit = l1?.churnPct;
              churnRatioAtExit = l1?.churnRatio;
              churnTradedUsdAtExit = l1?.churnTradedUsd;
            } catch {
              /* fail-open: same rule as leg A */
            }
            const r: any = await ctx.runMutation(api.paperTrading.closeWolfeSignalExits, {
              book: WOLFE_BOOK,
              closes: [
                {
                  coin,
                  exitPrice: b.c[i],
                  exitTime: b.t[i],
                  mfeR: excursion.mfeR,
                  maeR: excursion.maeR,
                  timeToMfe: excursion.timeToMfe,
                  timeToMae: excursion.timeToMae,
                  volAtEntry,
                  volAtExit,
                  volDelta,
                  btcMoveDuringTrade,
                  ethMoveDuringTrade,
                  churnPctAtExit,
                  churnRatioAtExit,
                  churnTradedUsdAtExit,
                },
              ],
            });
            signalClosed += r?.closed ?? 0;
            openByCoin.delete(coin);
          } catch (e) {
            errors.push(`${coin}: signal-close ${e instanceof Error ? e.message : "failed"}`);
          }
          continue;
        }
      }
      if (openByCoin.has(coin)) {
        // Journal-only: the pattern fired while this coin is already held.
        const onLong = WOLFE_DEF.long(b, i, cache);
        const onShort = !onLong && WOLFE_DEF.short(b, i, cache);
        if (onLong || onShort) {
          const sid = await journal(coin, b, i, cache, onLong ? "long" : "short");
          await markSkip(sid, "position open");
        }
        continue; // one position per coin; stop/TP leg stays out
      }

      const wantLong = WOLFE_DEF.long(b, i, cache);
      const wantShort = !wantLong && WOLFE_DEF.short(b, i, cache);
      if (!wantLong && !wantShort) continue;
      const sideDir: "long" | "short" = wantLong ? "long" : "short";
      const sigId = await journal(coin, b, i, cache, sideDir);

      const atr = cache.atr14[i];
      const entry = b.c[i];
      if (!(atr > 0) || !(entry > 0) || !(equity > 0)) {
        skipped.push(`${coin}: bad atr/price/equity`);
        await markSkip(sigId, "bad atr/price/equity");
        continue;
      }
      const stopD = STOP_ATRS * atr;
      const risk = equity * RISK_PCT;
      const notional = Math.min(risk / (stopD / entry), 2 * equity);
      if (!(notional > 0)) {
        skipped.push(`${coin}: zero notional`);
        await markSkip(sigId, "zero notional");
        continue;
      }
      const sizeCoin = notional / entry;
      // Entry-time context (the other books record these; Wolfe must too).
      // atrPctAtEntry / volRatioAtEntry use the same definitions as the shared
      // entry logger, computed on this tick's closed 1H bars.
      const atrPctAtEntry = (100 * atr) / entry;
      const vols = b.v.slice(Math.max(0, i - 19), i + 1);
      const volAvg = vols.reduce((a, x) => a + x, 0) / Math.max(1, vols.length);
      const volRatioAtEntry = volAvg > 0 ? b.v[i] / volAvg : undefined;
      const sl = wantLong ? entry - stopD : entry + stopD;
      const tp = wantLong ? entry + TARGET_R * stopD : entry - TARGET_R * stopD;
      try {
        const ok: any = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin,
          type: wantLong ? "LONG" : "SHORT",
          entryPrice: entry,
          slPrice: sl,
          tpPrice: tp,
          sizeCoin,
          leverage: 1,
          entryTime: b.t[i],
          signalTime: b.t[i],
          signalPrice: entry,
          atrPctAtEntry,
          volRatioAtEntry,
          variant: "wolfe-v1",
          book: WOLFE_BOOK,
        });
        if (ok) {
          entered++;
          openByCoin.set(coin, { type: wantLong ? "LONG" : "SHORT" });
          // Link signal -> paper trade -> trades row. Fail-open.
          if (sigId && configVersionId) {
            try {
              const paper = (
                await ctx.runQuery(api.paperTrading.getOpenBookTrades, { book: WOLFE_BOOK })
              ).find((t) => t.coin === coin);
              if (paper) {
                await ctx.runMutation(internal.wolfeLog.markSignalTaken, {
                  signalId: sigId,
                  paperTradeId: paper._id,
                });
                const sign = wantLong ? 1 : -1;
                await ctx.runMutation(internal.wolfeLog.logTrade, {
                  signalId: sigId,
                  paperTradeId: paper._id,
                  configVersionId,
                  symbol: coin,
                  direction: sideDir,
                  intendedEntry: entry,
                  actualEntry: paper.entryPrice,
                  slippageBps: ((paper.entryPrice - entry) / entry) * 1e4 * sign,
                  sizeCoin: paper.sizeCoin,
                  sizeUsd: paper.sizeCoin * paper.entryPrice,
                  initialRiskUsd: paper.sizeCoin * stopD,
                  entryTs: b.t[i],
                  decisionLatencyMs: Date.now() - (b.t[i] + HOUR_MS),
                  apiErrors: errors.filter((e) => e.startsWith(`${coin}:`)).length,
                  missedCandles: countMissingBars(b.t, HOUR_MS),
                });
              }
            } catch (e) {
              await logFailure(ctx, "wolfe.linkTrade", e);
            }
          }
        } else {
          await markSkip(sigId, "insert rejected (duplicate or locked)");
        }
      } catch (e) {
        errors.push(`${coin}: insert ${e instanceof Error ? e.message : "failed"}`);
        await markSkip(sigId, "insert error");
      }
    }

    // Persist this run's diagnostics so the panel can tell "no setup" from
    // "coin skipped / fetch failed". Fail-open: logging must never break a tick.
    const result = {
      universe: WOLFE_COINS.length,
      scanned,
      entered,
      signalClosed,
      skipped,
      errors,
    };
    await ctx
      .runMutation(api.paperTrading.recordWolfeRun, {
        at: Date.now(),
        universe: WOLFE_COINS.length,
        scanned,
        entered,
        signalClosed,
        skippedCount: skipped.length,
        errorCount: errors.length,
        detail: [...skipped, ...errors].slice(0, 40).join(" | ").slice(0, 2000),
      })
      .catch(() => {});

    return result;
  },
});
