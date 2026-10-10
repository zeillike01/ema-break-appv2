/**
 * WOLFE TICK — hourly forward test of the luxphase2 `wolfe-waves` strategy.
 *
 * Runs the EXACT backtested definition (S3 `wolfe-waves`: faithful LuxAlgo
 * Wolfe Wave Detector port — multi-length zigzag, margin/angle symmetry,
 * 1-3 break + close-back entry, 1-4 EPA-touch exits, sweet-zone-extreme
 * stop with ATR/2R fallback. See src/lib/luxphase2/wolfeLux.ts.)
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
 *
 * ENTRY ENRICHMENT (2026-10-08): entries carry the shared
 * buildTradeEnrichment record (session, regime, vol/spread/funding,
 * btcTrendAtEntry, htfTrend1h, imbalance, pairVsBtc1h, volRatioAtEntry) —
 * the same columns the layer2 engine writes, so the trade miner can cut
 * the Wolfe book by regime/session like every other book. dayOfWeek is
 * auto-filled by insertTrade; durationBucket/mfeR/maeR land at close time
 * via closeWolfeSignalExits and the shared 5-minute exit tick.
 *
 * SIGNAL JOURNAL (2026-10-08, spec §3+§6): EVERY evaluated fire journals
 * a wolfeSignals row — entered or blocked (open-position / invalid-market /
 * zero-notional / duplicate-or-open / insert-error) — with the params
 * snapshot (stopAtrs/targetR/riskPct/universe + WOLFE_CODE_VERSION) and the
 * same context vector an entry stores. A per-tick sweep resolves rows older
 * than 24h with the 24h forward excursion, so skipped-setup analysis prices
 * what the filters refused. Per-fire health (latency/skips/errors) lands in
 * wolfeTickRuns. ADX(14) trend strength rides both the trade and the signal.
 */
import { action, type ActionCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { buildCache } from "../lib/luxphase2/engine";
import type { Bars } from "../lib/luxphase2/indicators";
import { S3, lastPivots } from "../lib/luxphase2/strategies3";
import { entryAt, epaValue, stopDist, type LuxPattern } from "../lib/luxphase2/wolfeLux";
import { buildTradeEnrichment } from "./paperTrading";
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
import { adx14Of } from "../lib/trade-context";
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
const STOP_ATRS = 1; // FALLBACK stop (ATR multiple) when no pattern extreme is usable
const TARGET_R = 2; // FALLBACK target (R multiple) when the EPA line is unfavourable
// Spec §6: bump on ANY strategy-logic change (pattern, exits, bracket,
// universe rule). Logging/enrichment-only changes keep the version — the
// params snapshot on each signal row already distinguishes those eras.
const WOLFE_CODE_VERSION = "1.2";
const VARIANT = "wolfe-v2";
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
    const tickStart = Date.now();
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

    // Tuning-analysis enrichment for main's journal call below. Computed once
    // per detection and spread into the single wolfeSignals write — never a
    // second row. Fail-open: {} on any failure. Logging only.
    // PICKED keys only: they must match logWolfeSignal's validators. Dropped:
    // direction/ts/entryPrice (base args already carry them), session and
    // atrPctAtEntry (main's enrichment owns those columns — never clobber),
    // atr14/dayOfWeek (no validator).
    const TUNING_KEYS = [
      "p1", "p2", "p3", "p4", "p5", "waveBars", "waveSlopesAtr",
      "symmetryRatio", "channelWidthAtr", "overshootAtr", "sweetZone",
      "epaPrice", "entryToEpaAtr", "entryToEpaR", "projectedEtaBars",
      "confirmation", "barsP5ToEntry", "trend4h", "withTrend",
      "atrPercentile", "volVsAvg20", "distanceToKeyLevelAtr",
    ] as const;
    const tuningExtras = async (
      b: Bars,
      i: number,
      cache: Cache,
      dir: "long" | "short",
      pat: LuxPattern | null,
    ): Promise<Record<string, unknown>> => {
      if (!configVersionId) return {};
      try {
        // Pattern pivots keep every feature honest: p5 is the recorded 1-3
        // break (point 5), so overshootAtr and epaPrice (= 1-4 line) describe
        // the actual LuxAlgo geometry. Falls back to fractal pivots only when
        // the pattern object is unavailable (never on the entry path).
        const pivots = pat
          ? [pat.A, pat.B, pat.C, pat.D, { i: pat.breakIdx, px: pat.breakPrc, dir: (pat.dir === "bull" ? -1 : 1) as 1 | -1 }]
          : lastPivots(b, cache, i, 5);
        const f = extractSignalFeatures({
          bars: b,
          cache,
          i,
          direction: dir,
          pivots,
        }) as unknown as Record<string, unknown>;
        const picked: Record<string, unknown> = { configVersionId };
        for (const k of TUNING_KEYS) picked[k] = f[k];
        return picked;
      } catch (e) {
        await logFailure(ctx, "wolfe.tuningExtras", e);
        return {};
      }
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

      const wantLong = WOLFE_DEF.long(b, i, cache);
      const wantShort = !wantLong && WOLFE_DEF.short(b, i, cache);
      if (!wantLong && !wantShort) continue;
      const sideDir: "long" | "short" = wantLong ? "long" : "short";
      // The pattern object behind the signal: same entryAt() the backtest
      // definition uses, so the bracket below is the backtested geometry.
      const pat = wantLong ? entryAt(b, i, "bull") : entryAt(b, i, "bear");
      const tuning = await tuningExtras(b, i, cache, sideDir, pat);

      // Signal journal base (spec §3+§6): every evaluated fire is logged,
      // entered or not. Fail-open — the journal must never block an entry.
      const side = wantLong ? "LONG" : "SHORT";
      const journal = (enteredSig: boolean, extra: Record<string, any> = {}) =>
        ctx
          .runMutation(api.paperTrading.logWolfeSignal, {
            book: WOLFE_BOOK,
            coin,
            type: side,
            signalTime: b.t[i],
            signalPrice: b.c[i],
            variant: VARIANT,
            codeVersion: WOLFE_CODE_VERSION,
            stopAtrs: STOP_ATRS,
            targetR: TARGET_R,
            riskPct: RISK_PCT,
            stopDist: 0,
            universeSize: WOLFE_COINS.length,
            entered: enteredSig,
            ...tuning,
            ...extra,
          })
          .catch(() => null);

      if (openByCoin.has(coin)) {
        // One position per coin; stop/TP leg stays out — but the fire still
        // journals so skipped-setup analysis sees it.
        await journal(false, { blockReason: "open-position", stopDist: 0 });
        continue;
      }

      const atr = cache.atr14[i];
      const entry = b.c[i];
      if (!(atr > 0) || !(entry > 0) || !(equity > 0)) {
        skipped.push(`${coin}: bad atr/price/equity`);
        await journal(false, { blockReason: "invalid-market", stopDist: 0 });
        continue;
      }
      // LuxAlgo bracket: stop beyond the point-5 extreme (sweet-zone
      // invalidation), target at the 1-4 EPA line value. ATR multiple / 2R
      // are fallbacks for unusable geometry (kept in the journal snapshot).
      let stopD = STOP_ATRS * atr;
      let tpPat: number | null = null;
      if (pat) {
        const sd = stopDist(pat, wantLong ? "bull" : "bear", entry);
        if (sd != null) stopD = sd;
        const epa = epaValue(pat, i);
        if (Number.isFinite(epa) && (wantLong ? epa > entry : epa < entry)) tpPat = epa;
      }
      const risk = equity * RISK_PCT;
      const notional = Math.min(risk / (stopD / entry), 2 * equity);
      if (!(notional > 0)) {
        skipped.push(`${coin}: zero notional`);
        await journal(false, { blockReason: "zero-notional", stopDist: stopD });
        continue;
      }
      const sizeCoin = notional / entry;
      const sl = wantLong ? entry - stopD : entry + stopD;
      const tp = tpPat ?? (wantLong ? entry + TARGET_R * stopD : entry - TARGET_R * stopD);
      // ENTRY ENRICHMENT (2026-10-08): the trade miner buckets by session /
      // regime / btcTrend / htfTrend / funding / spread / volRatio / atr, but
      // Wolfe rows carried none of them — every Wolfe cut came back
      // "unknown". Same buildTradeEnrichment the layer2 engine spreads into
      // insertTrade, so column semantics match across books (regime = 4H
      // EMA50 slope; session = UTC-hour bucket). Anchored at the signal-bar
      // CLOSE (the true decision moment; the stored signalTime idempotency
      // key stays the bar open). Fail-open: any fetch failure still books
      // the trade, minus the enrichment. Bounded cost: entries are rare
      // (~0.35/coin/day in the 4Y run), and this runs only on entry.
      // Trend strength at decision time (spec §2): Wilder's ADX(14) off the
      // in-hand 1H bars — zero extra fetch. Stored on the trade AND the
      // signal row so blocked setups keep their context.
      let adx: number | undefined;
      try {
        adx = adx14Of(b.h.map((h, k) => ({ high: h, low: b.l[k], close: b.c[k] })));
      } catch {
        adx = undefined;
      }
      let enrich: Record<string, any> = {};
      try {
        const k15 = await fetchKlines(coin, "15m", 60).catch(() => []);
        enrich = await buildTradeEnrichment(coin, k15, b.t[i] + 3_600_000);
      } catch {
        enrich = {};
      }
      const ctxFields = {
        stopDist: stopD,
        session: enrich.session,
        regime: enrich.regime,
        volPct: enrich.volPct,
        spreadPct: enrich.spreadPct,
        fundingRate: enrich.fundingRate,
        btcTrendAtEntry: enrich.btcTrendAtEntry,
        htfTrend1h: enrich.htfTrend1h,
        atrPctAtEntry: enrich.atrPctAtEntry,
        adx14_1h: adx,
        volRatioAtEntry: enrich.volRatioAtEntry,
      };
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
          variant: VARIANT,
          book: WOLFE_BOOK,
          ...enrich,
          adx14_1h: adx,
        });
        if (ok) {
          entered++;
          openByCoin.set(coin, { type: wantLong ? "LONG" : "SHORT" });
          const journalId = await journal(true, ctxFields);
          // Link journal row -> paper trade -> tuning trades row. Fail-open.
          if (journalId && configVersionId) {
            try {
              const paper = (
                await ctx.runQuery(api.paperTrading.getOpenBookTrades, { book: WOLFE_BOOK })
              ).find((t) => t.coin === coin);
              if (paper) {
                await ctx.runMutation(internal.paperTrading.linkWolfeSignalTrade, {
                  signalId: journalId,
                  paperTradeId: paper._id,
                });
                const sign = wantLong ? 1 : -1;
                await ctx.runMutation(internal.wolfeLog.logTrade, {
                  signalId: journalId,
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
          await journal(false, { ...ctxFields, blockReason: "duplicate-or-open" });
        }
      } catch (e) {
        errors.push(`${coin}: insert ${e instanceof Error ? e.message : "failed"}`);
        await journal(false, { ...ctxFields, blockReason: "insert-error" });
      }
    }

    // Outcome sweep (spec §3: what price did afterward). Resolves journaled
    // signals older than 24h — entered or blocked — with the 24h forward
    // excursion in signal-time R units. Bounded (10/tick) and fail-open:
    // observability must never break the trading path.
    try {
      const due: any[] = await ctx
        .runQuery(api.paperTrading.getUnresolvedWolfeSignals, {
          olderThanMs: Date.now() - 24 * 3_600_000,
          limit: 10,
        })
        .catch(() => []);
      for (const s of due) {
        try {
          if (!(s.stopDist > 0) || !(s.signalPrice > 0)) continue;
          const kl = await fetchKlines(s.coin, "1h", 30, s.signalTime + 30 * 3_600_000).catch(() => []);
          const post = kl.filter(
            (k: any) => k.closeTime > s.signalTime && k.closeTime <= s.signalTime + 24 * 3_600_000,
          );
          if (post.length === 0) continue;
          const dir = s.type !== "SHORT" ? 1 : -1;
          const lastClose = post[post.length - 1].close;
          const fwd = (((lastClose - s.signalPrice) * dir) / s.signalPrice) * 100;
          const exc = computeExcursion(
            {
              type: s.type,
              entryPrice: s.signalPrice,
              slPrice: dir > 0 ? s.signalPrice - s.stopDist : s.signalPrice + s.stopDist,
              entryTime: s.signalTime,
            },
            post.map((k: any) => ({ high: k.high, low: k.low, closeTime: k.closeTime })),
          );
          await ctx
            .runMutation(api.paperTrading.patchWolfeSignalOutcome, {
              id: s._id,
              resolvedAt: Date.now(),
              fwdReturn24hPct: +fwd.toFixed(4),
              mfe24hR: +Math.max(0, exc.mfeR).toFixed(4),
              mae24hR: +Math.max(0, exc.maeR).toFixed(4),
            })
            .catch(() => null);
        } catch {
          /* per-signal failure must not stall the sweep */
        }
      }
    } catch {
      /* sweep is observability */
    }

    // Tick health record (spec §4) — fail-open like the heartbeat.
    const durationMs = Date.now() - tickStart;
    await ctx
      .runMutation(api.paperTrading.logWolfeTickRun, {
        at: tickStart,
        durationMs,
        scanned,
        entered,
        signalClosed,
        skipped,
        errors,
      })
      .catch(() => {});

    return { scanned, entered, signalClosed, skipped, errors, durationMs };

  },
});
