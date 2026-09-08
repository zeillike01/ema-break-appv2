/**
 * HTF ADVISOR — 4H divergence / volume-exhaustion layer (2026-09-08).
 *
 * Feasibility: yes — this is the same data contract the strategy engine
 * already trusts (MEXC 4H klines, one fetch per pair) but evaluated on the
 * HIGHER timeframe so it sees the macro structure the 15m entry cannot.
 * The advisor runs on its own cadence and writes ONE batched advisorTicks
 * doc (mirrors layer1Ticks), so the 15-min strategy tick pays ZERO extra
 * MEXC calls to consult it.
 *
 * Flow:
 *   crons "advisor-htf-tick" (4H bar-aligned, 1 min after each 4H close) →
 *     advisorTick (this action)
 *     → skip guard: a run within the last 30 min is a no-op (4H inputs only
 *       change at bar closes — 3 of 4 hourly runs would recompute identical
 *       results, so the cron is aligned to the 4H close instead: 6 runs/day
 *       instead of 24, i.e. 4x fewer MEXC kline fetches and doc writes) *   → fetchKlines(pair, "4h", 400) per tracked pair (ADVISOR_PAIRS = the 20
 *     entry pairs + BTC — BTC is the regime leader, scored so the next bleed
 *     gets a divergence/exhaustion read on the leader too) + ONE extra BTC
 *     1H fetch per run for the live regime label (btcRegime on the BTC row)
 *     → evaluateAdvisor()  (pure logic, src/lib/htf-advisor.ts)
 *     → recordAdvisorTick (one batched doc) + prune old rows; skipped when
 *       no pair produced data (a bad tick must not clobber a good doc)
 *   strategyEngine.strategyTick reads the newest doc once per run and vetoes
 *   a side when advisorVotes >= advisorVetoThreshold (fail-open when missing
 *   OR when the doc is older than ADVISOR_MAX_AGE_MS in the engine).
 *
 * Veto policy lives in htf-advisor.ts (threshold 2 = confluence: RSI + a
 * volume line, or two exhaustion tells). Paper defaults the advisor ON via
 * strategyEngine.getConfig; live stays OFF until enabled from the panel.
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { evaluateAdvisor, type AdvisorPairState } from "../lib/htf-advisor";

const ADVISOR_4H_BARS = 400; // ~66 days — enough for pivots, RSI, VWAP, profile
const TICK_MAX_AGE_MS = 48 * 60 * 60 * 1000; // keep advisor ticks < 48h (pruned on insert)

// Advisor-scored universe: the 20 LAYER1 entry pairs PLUS BTC. BTC is NOT in
// the entry universe (LAYER1_PAIRS) on purpose — it is the regime LEADER, and
// 2026-09-07/08 showed it rolling over ~8h before the alt book bled. The
// advisor now runs its full divergence/exhaustion detector on BTC's 4H klines
// so the next bleed gets a read on the leader, not just the followers. The
// engine can then veto alt entries off BTC's verdict (regime layer) without
// BTC itself ever taking trades.
export const ADVISOR_PAIRS: string[] = [...LAYER1_PAIRS, "BTC"];

/**
 * BTC 1H regime classification — IDENTICAL math to paperTrading's
 * btcTrendAtEntry enrichment (percentile of the 1H EMA20 slope: >p67 = up,
 * <p33 = down, else chop) so the label the frontend shows matches the label
 * mining already stores per trade. One 1H kline fetch per advisor tick (6/day)
 * — batched into the same advisorTicks doc, so clients pay zero extra I/O.
 */
function btcRegimeOf(k1h: { close: number }[]): {
  btcRegime: "up" | "down" | "chop";
  btcChange1h: number;
} {
  const closes = k1h.map((k) => k.close);
  const kFactor = 2 / 21;
  let ema = closes[0];
  const slopes: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prevEma = ema;
    ema = closes[i] * kFactor + ema * (1 - kFactor);
    if (prevEma > 0) slopes.push((ema - prevEma) / prevEma);
  }
  let btcRegime: "up" | "down" | "chop" = "chop";
  if (slopes.length >= 5) {
    const sorted = [...slopes].sort((a, b) => a - b);
    const p33 = sorted[Math.floor(sorted.length * 0.33)];
    const p67 = sorted[Math.floor(sorted.length * 0.67)];
    const currentSlope = slopes[slopes.length - 1];
    btcRegime = currentSlope > p67 ? "up" : currentSlope < p33 ? "down" : "chop";
  }
  const btcChange1h =
    closes.length >= 2
      ? ((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2]) * 100
      : 0;
  return { btcRegime, btcChange1h };
}

/** Serialize the pure advisor state into the stored (flat) doc shape. */
function toStored(s: AdvisorPairState) {
  return {
    price: s.price,
    barTime: s.barTime,
    rsi: s.rsi,
    cmf: s.cmf,
    vwapDistPct: s.vwapDistPct,
    rsiBear: s.rsiBear, rsiBull: s.rsiBull,
    obvBear: s.obvBear, obvBull: s.obvBull,
    adBear: s.adBear, adBull: s.adBull,
    cmfBear: s.cmfBear, cmfBull: s.cmfBull,
    vwapExhaustLong: s.vwapExhaustLong, vwapExhaustShort: s.vwapExhaustShort,
    thinZoneLong: s.thinZoneLong, thinZoneShort: s.thinZoneShort,
    longStatus: s.long.status,
    longVotes: s.long.votes,
    shortStatus: s.short.status,
    shortVotes: s.short.votes,
    longReasons: s.long.reasons,
    shortReasons: s.short.reasons,
  };
}

export const recordAdvisorTick = mutation({
  args: { timestamp: v.number(), metrics: v.any() },
  handler: async (ctx, args) => {
    await ctx.db.insert("advisorTicks", { timestamp: args.timestamp, metrics: args.metrics });
    // Prune rows older than 48h — one delete per insert is plenty (the table
    // grows at 6 rows/day on the 4H bar-aligned cadence).
    const oldest = await ctx.db
      .query("advisorTicks")
      .withIndex("by_timestamp")
      .order("asc")
      .first();
    if (oldest && oldest.timestamp < args.timestamp - TICK_MAX_AGE_MS) {
      await ctx.db.delete(oldest._id);
    }
    return { ok: true };
  },
});

export const advisorTick = action({
  args: {},
  handler: async (ctx): Promise<{
    status: string;
    pairs: number;
    withData: number;
    vetoLong: number;
    vetoShort: number;
    results: string[];
  }> => {
    const results: string[] = [];
    let withData = 0;
    let vetoLong = 0;
    let vetoShort = 0;

    // ── Dedupe guard ──
    // 4H inputs only change when a 4H bar closes. If a tick already ran in
    // the last 30 min, recomputing produces the identical doc — skip with
    // zero MEXC calls. This also makes the panel's manual "Run now" a cheap
    // no-op right after the cron fires (both serve the same closed bars).
    const newestTick: any = await ctx
      .runQuery(api.advisor.getAdvisorState)
      .catch(() => null);
    if (newestTick && Date.now() - newestTick.timestamp < 30 * 60 * 1000) {
      return {
        status: "skip-recent",
        pairs: newestTick.pairs,
        withData: newestTick.pairs,
        vetoLong: newestTick.vetoLong,
        vetoShort: newestTick.vetoShort,
        results: ["skip: advisor ran within the last 30 min — 4H bars unchanged"],
      };
    }

    // Config read: the paper book forces advisorEnabled ON via getConfig's
    // paper default; live reads its own row. Read the PAPER book's numbers so
    // the advisor tick computes votes the same way strategyTick will read
    // them (paper is the validation book).
    const config: any = await ctx
      .runQuery(api.strategyEngine.getConfig, { book: "paper" })
      .catch(() => null);
    const vetoThreshold =
      typeof config?.advisorVetoThreshold === "number"
        ? config.advisorVetoThreshold
        : 2;
    // Per-side veto thresholds (2026-09-08): SHORT=1 blocks shorts on any
    // single flag (every flagged short lost in the replay); LONG stays 2.
    // Each falls back to the shared advisorVetoThreshold when unset.
    const longThreshold =
      typeof config?.advisorLongThreshold === "number"
        ? config.advisorLongThreshold
        : vetoThreshold;
    const shortThreshold =
      typeof config?.advisorShortThreshold === "number"
        ? config.advisorShortThreshold
        : vetoThreshold;
    const divergenceAgeBars =
      typeof config?.advisorDivergenceAgeBars === "number"
        ? config.advisorDivergenceAgeBars
        : 6;
    const vwapExtremePct =
      typeof config?.advisorVwapExtremePct === "number"
        ? config.advisorVwapExtremePct
        : 3;
    const rsiExtreme =
      typeof config?.advisorRsiExtreme === "number"
        ? config.advisorRsiExtreme
        : 70;
    const strongWeight =
      typeof config?.advisorStrongWeight === "number"
        ? config.advisorStrongWeight
        : 2;
    const weakWeight =
      typeof config?.advisorWeakWeight === "number"
        ? config.advisorWeakWeight
        : 0.5;

    // Stored per-pair shape + the BTC-only optional regime fields (filled
    // below with one extra 1H fetch — other pairs leave them unset).
    type StoredMetrics = ReturnType<typeof toStored> & {
      btcRegime?: string;
      btcChange1h?: number;
    };
    const metrics: Record<string, StoredMetrics> = {};

    await Promise.all(
      ADVISOR_PAIRS.map(async (pair) => {
        try {
          const klines = await fetchKlines(pair, "4h", ADVISOR_4H_BARS);
          const state = evaluateAdvisor(klines, {
            advisorVetoThreshold: vetoThreshold,
            advisorLongThreshold: longThreshold,
            advisorShortThreshold: shortThreshold,
            advisorDivergenceAgeBars: divergenceAgeBars,
            advisorVwapExtremePct: vwapExtremePct,
            advisorRsiExtreme: rsiExtreme,
            advisorStrongWeight: strongWeight,
            advisorWeakWeight: weakWeight,
          });
          if (!state) {
            results.push(`${pair}: skip (insufficient 4H history)`);
            return;
          }
          metrics[pair] = toStored(state);
          withData++;
          if (state.long.status === "veto") vetoLong++;
          if (state.short.status === "veto") vetoShort++;
          const vetoes = [
            ...(state.long.status === "veto" ? [`LONG(${state.long.votes}v)`] : []),
            ...(state.short.status === "veto" ? [`SHORT(${state.short.votes}v)`] : []),
          ];
          results.push(
            vetoes.length
              ? `${pair}: ${vetoes.join(" ")} veto — ${[
                  ...state.long.reasons,
                  ...state.short.reasons,
                ].join("; ")}`
              : `${pair}: ok (RSI ${state.rsi.toFixed(0)}, VWAP ${state.vwapDistPct >= 0 ? "+" : ""}${state.vwapDistPct.toFixed(1)}%)`,
          );
        } catch (e: any) {
          results.push(`${pair}: error (${e?.message ?? "fetch failed"})`);
        }
      }),
    );

    // BTC regime read — ONE extra 1H fetch per advisor run (not per pair):
    // attach the same up/down/chop percentile classification the mining data
    // records per trade, so the frontend's BTC behavior card shows the LIVE
    // regime without any per-render I/O. Only fills when BTC's 4H metrics
    // made it into the doc (skip silently otherwise — the doc stays valid).
    if (metrics.BTC) {
      try {
        const k1h = await fetchKlines("BTC", "1h", 720);
        if (k1h.length >= 20) {
          const { btcRegime, btcChange1h } = btcRegimeOf(k1h);
          metrics.BTC = { ...metrics.BTC, btcRegime, btcChange1h };
        }
      } catch (e: any) {
        results.push(`BTC regime: error (${e?.message ?? "fetch failed"}) — skipping`);
      }
    }

    // Zero pairs with data (MEXC down / rate-limited): do NOT write — an
    // empty doc would mask the previous good one and silently disable the
    // veto layer at the next strategy tick. Keep the old doc until it ages
    // out via the engine's ADVISOR_MAX_AGE_MS fail-open.
    if (withData === 0) {
      return {
        status: "no-data",
        pairs: ADVISOR_PAIRS.length,
        withData,
        vetoLong,
        vetoShort,
        results: ["no 4H data fetched — keeping previous advisor doc (fail-open)", ...results],
      };
    }

    const now = Date.now();
    await ctx.runMutation(api.advisor.recordAdvisorTick, { timestamp: now, metrics });

    return {
      status: "ok",
      pairs: ADVISOR_PAIRS.length,
      withData,
      vetoLong,
      vetoShort,
      results,
    };
  },
});

/** Newest advisor tick + a compact veto summary for the panel. */
export const getAdvisorState = query({
  args: {},
  handler: async (ctx) => {
    const tick = await ctx.db
      .query("advisorTicks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    if (!tick) return null;

    const entries = Object.entries(tick.metrics);
    const vetoLong = entries.filter(([, m]) => m.longStatus === "veto").length;
    const vetoShort = entries.filter(([, m]) => m.shortStatus === "veto").length;
    const vetoed = entries
      .filter(([, m]) => m.longStatus === "veto" || m.shortStatus === "veto")
      .sort(
        (a, b) =>
          b[1].longVotes + b[1].shortVotes - (a[1].longVotes + a[1].shortVotes),
      )
      .slice(0, 30)
      .map(([pair, m]) => ({ pair, ...m }));

    return {
      timestamp: tick.timestamp,
      ageMs: Date.now() - tick.timestamp,
      pairs: entries.length,
      vetoLong,
      vetoShort,
      vetoed,
      // Full per-pair map — consumed by strategyTick for entry gating (and
      // cheap: 20 pairs). Rows carry the stored doc shape (longStatus etc.).
      metrics: tick.metrics,
    };
  },
});