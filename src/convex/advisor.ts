/**
 * HTF ADVISOR — 4H divergence / volume-exhaustion layer (2026-09-08).
 *
 * Feasibility: yes — this is the same data contract the strategy engine
 * already trusts (MEXC 4H klines, one fetch per pair) but evaluated on the
 * HIGHER timeframe so it sees the macro structure the 15m entry cannot.
 * The advisor runs on its own cadence (1h cron) and writes ONE batched
 * advisorTicks doc (mirrors layer1Ticks), so the 15-min strategy tick pays
 * ZERO extra MEXC calls to consult it.
 *
 * Flow:
 *   crons "advisor-htf-tick" (60 min)  →  advisorTick (this action)
 *     → fetchKlines(pair, "4h", 400) per tracked pair
 *     → evaluateAdvisor()  (pure logic, src/lib/htf-advisor.ts)
 *     → recordAdvisorTick (one batched doc) + prune old rows
 *   strategyEngine.strategyTick reads the newest doc once per run and vetoes
 *   a side when advisorVotes >= advisorVetoThreshold (fail-open when missing).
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

/** Serialize the pure advisor state into the stored doc shape. */
function toStored(pair: string, s: AdvisorPairState) {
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
    // grows at 24 rows/day at the hourly cadence).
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

    const metrics: Record<string, ReturnType<typeof toStored>> = {};

    await Promise.all(
      LAYER1_PAIRS.map(async (pair) => {
        try {
          const klines = await fetchKlines(pair, "4h", ADVISOR_4H_BARS);
          const state = evaluateAdvisor(klines, {
            advisorVetoThreshold: vetoThreshold,
            advisorDivergenceAgeBars: divergenceAgeBars,
            advisorVwapExtremePct: vwapExtremePct,
            advisorRsiExtreme: rsiExtreme,
          });
          if (!state) {
            results.push(`${pair}: skip (insufficient 4H history)`);
            return;
          }
          metrics[pair] = toStored(pair, state);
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

    const now = Date.now();
    await ctx.runMutation(api.advisor.recordAdvisorTick, { timestamp: now, metrics });

    return {
      status: "ok",
      pairs: LAYER1_PAIRS.length,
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