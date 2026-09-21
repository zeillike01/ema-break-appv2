/**
 * PROXY BOOK — an INDEPENDENT paper book that trades the proxy entry mechanic.
 *
 * (2026-09-12, user request: "New book: Independent book, proxy mechanic".)
 *
 * WHY A SEPARATE BOOK. The book-comparison lab (src/lib/run-book-comparison.ts)
 * measured two entry mechanics on identical bars, exits and advisor gate: the
 * lab's PROXY rule (15m EMA7/30 + MACD 12/26/10 histogram flip) and the shipped
 * layer2 signal. The proxy won per trade and per unit of drawdown at every gate
 * and both geometries, but it only ever existed inside lab scripts. This book
 * gives that mechanic a real forward record instead of a backtest.
 *
 * HOW IT DIFFERS FROM THE LAYER2 BOOK (book="layer2"):
 *   · ENTRY: proxy-signal.ts — an EVENT on the just-closed 15m bar. Layer2's
 *     computeLayer2Signal is a STATE (it re-asserts a direction on ~93% of
 *     bars) and leans on flow/book scoring this price-only mechanic has none of.
 *     The mechanic is therefore NOT configurable — EMA 7/30 + MACD 12/26/10 IS
 *     the proxy rule.
 *   · GATES: only the ones that are book-independent — side switches, session
 *     allowlist, blocklist, one-open-position-per-pair, the 1h cooldown, and
 *     the SAME 4H + 1H advisor veto stack the other books run. Layer2-only
 *     vetoes (EMA-stretch, RSI wick, flow gate, 1H EMA trend gates) are
 *     deliberately NOT applied: they are part of layer2's scoring contract, and
 *     adding them here would test a different mechanic than the audited one.
 *   · BOOK-LEVEL RULES match the lab's `sequential` convention, which is what
 *     the head-to-head numbers came from: at most ONE open position per pair
 *     (enforced by insertTrade's per-book openDupe key) and no new entry within
 *     COOLDOWN_MS of the previous entry/exit.
 *   · EXITS: SL/TP from this book's config + a 150-bar (37.5h) time stop, the
 *     same geometry and cap the lab used. Close routes through
 *     paperTrading.closeBookTrade so fees, slippage, funding and enrichment are
 *     identical to every other book — a forward record is only useful if it is
 *     comparable.
 *
 * ⚠ NOT APPLIED HERE (and why the live record will differ from the backtest):
 *   · the layer2 SHORT flow gate needs live L1 flowBias, which the labs had to
 *     disable because it cannot be replayed — the proxy book omits it for the
 *     same reason (its absence is a documented property of the mechanic, not an
 *     oversight);
 *   · position sizing uses this book's OWN balance (like layer2), so the R
 *     multiples the lab computed on a flat-0.08R fee assumption become real
 *     compounding USD P&L here.
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Kline } from "../lib/types";
import { fetchKlines, fetchTickerPrice } from "../lib/mexc/mexcFetchers";
import { resolveSignalBarTime, validateKlines } from "../lib/strategy-utils";
import { advisorVetoForMode } from "../lib/htf-advisor";
import { btcRegimeBlocks, type BtcRegime } from "../lib/btc-regime";
import { getBtcRegimeCached } from "./btcRegimeCache";
import {
  DEFAULT_CONFIG,
  resolveConfig,
  type StrategyConfig,
} from "../lib/layer2-signal";
import { buildTradeEnrichment } from "./paperTrading";
import { newestClosedBarOpen } from "./htfCache";
import { PROXY_BOOK } from "../lib/books";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import {
  PROXY_BAR_MS,
  PROXY_EMA_FAST,
  PROXY_EMA_SLOW,
  PROXY_MACD_FAST,
  PROXY_MACD_SIGNAL,
  PROXY_WARMUP_BARS,
  emaSeeded,
  isTradeableSignalBar,
  macdHistogram,
  proxySignalAt,
  resolveProxyExit,
  tightAtrGateAt,
  trueRangeSeries,
  wilderAtr14,
} from "../lib/proxy-signal";

// ── Identity ──
/** Book tag — shared with paperTrading via src/lib/books.ts, never a literal. */
const PROXY_CONFIG_NAME = PROXY_BOOK;
/**
 * proxy-v3-ema75 (2026-09-13): adds the 4H EMA75 regime gate (config:
 * htfEma75Enabled) — the ORIGINAL SPEC's higher-timeframe filter and the one
 * component every ablation credited (+0.042R/t marginal, maxDD halved). Its
 * absence from proxy-v1/v2 was a wiring gap: the labs and audits all measured
 * the book WITH this gate, so the live record was not comparable. tight-ATR
 * arrived in proxy-v2. Variant bumps keep the forward record segmentable.
 */
const PROXY_VARIANT = "proxy-v5-btcregime";

// ── Sizing / risk (mirrors the layer2 engine so books are comparable) ──
const LEVERAGE = 60; // same as strategyEngine.LEVERAGE
const RISK_PCT = 1; // % of THIS book's balance per trade; cfg.riskPct overrides
const PROXY_START_BALANCE = 150; // mirrors paperTrading.START_BALANCE

// ── Scan parameters ──
const COOLDOWN_MS = 60 * 60_000; // 1h between trades per pair (layer2 parity)
const KLINE_BARS = 240; // ≥ warm-up, plus room for a missed tick
const MIN_BARS = PROXY_WARMUP_BARS;
const PARALLEL_BATCH_SIZE = 6;
/** Catch-up cap: at most this many bars per pair are evaluated in one tick. */
const MAX_BARS_PER_SCAN = 8;
const ADVISOR_MAX_AGE_MS = 5 * 60 * 60 * 1000;
const TF_MS = 15 * 60_000;
/** 4h in ms — the HTF gate's timeframe (bar-guard arithmetic only). */
const H4_MS = 4 * 60 * 60_000;
/**
 * A flip is only tradeable on the bar that just closed — see
 * `isTradeableSignalBar` in proxy-signal.ts for why, and for the seed trades
 * that were booked without this guard (audit fix 2026-09-12). Older flips are
 * counted and dropped, never repriced.
 */
const MAX_SIGNAL_AGE_MS = PROXY_BAR_MS;
/**
 * 4H EMA75 regime gate: fetch depth and period. 240 bars matters: the SMA-seeded
 * EMA75 leaves ~30% seed bias after only 45 recursion bars (120-bar fetch) but
 * ~1% after 165 (240-bar fetch) — comparable to the labs' 300-bar warm-up.
 */
const EMA75_BARS = 240;
const EMA75_PERIOD = 75;

// BTC regime side gate (proxy-v5): classification + blocking rule live in
// ../lib/btc-regime.ts (shared with the labs so shipped code and backtest
// can never drift). Wired at the pre-registered primary: ±0.5% over 18
// closed bars; see the module doc for the gauntlet verdict.

/**
 * Seed for this book's OWN strategyConfig row.
 *
 * The advisor stack is the validated cell — 4H pair-only + 1H BTC-only at the
 * swept operating points (see strategyEngine's 1H field docs for the evidence
 * behind each number). SL 1.5% / TP 3% is the 2R geometry the mechanic was
 * measured at. Everything is on this row, so the book can diverge from the
 * other books without touching them.
 */
const PROXY_CONFIG_SEED: Record<string, unknown> = {
  stopLossPct: 1.5,
  takeProfitPct: 3.0,
  riskPct: 1,
  feePct: 0.06,
  allowLong: true,
  allowShort: true,
  longSessions: [],
  shortSessions: [],
  blocklist: ["ENA"],
  // 4H advisor layer
  advisorEnabled: true,
  advisorMode: "pair",
  advisorVetoThreshold: 2,
  advisorLongThreshold: 2,
  advisorShortThreshold: 1,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorMacdEnabled: true,
  advisorMacdWeight: 1,
  advisorMacdFast: 6,
  advisorMacdSlow: 14,
  advisorMacdSignal: 10,
  advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3,
  advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true,
  // 1H advisor layer
  advisor1hEnabled: true,
  advisor1hMode: "btc",
  advisor1hDivergenceAgeBars: 12,
  advisor1hLongThreshold: 3.5,
  advisor1hShortThreshold: 2.5,
  advisor1hMacdWeight: 0.5,
  advisor1hStochRsiRsiPeriod: 8,
  advisor1hStochRsiStochPeriod: 8,
  // ── Tight-ATR entry gate (2026-09-13, proxy-v2) — ON. ──
  // The user-cited rule vetoed TIGHT candles; the audit
  // (src/lib/audit-proxy-atr-flip.ts) measured that direction as the worst
  // filter on this book (kept half −0.109R/trade incR) and the INVERSE —
  // allow flips only while ATR(14) < SMA20(ATR), volatility contracting — as
  // the only configuration that stopped the book bleeding: −0.012R/t vs
  // −0.086R/t ungated under the LIVE fixed-bracket exit (the +0.007R/t
  // headline needs the lab's ratchet, which the engine does not run),
  // drawdown 331R → 89R, and it held across both ATR readings, both
  // directions of the leave-one-out check, and the no-lookahead replay.
  // Honest label: risk overlay, not proven edge (t=0.13 vs 0). Flag-gated so
  // it can be A/B'd off.
  tightAtrEnabled: true,
  // MACD override fields (proxy-v4 sweet spot, SHIPPED 2026-09-14): the
  // 15/26/11 flip supersedes the 2026-09-13 trader call that kept 12/26/10.
  // Evidence: the full armed stack measures +0.079/t (12/26/10) vs +0.140/t
  // (15/26/11) on the FIXED live-exit arm, both exits positive, OOS ≥ IS,
  // and every lab since the sweet-spot sweep (run-rsi-div-lab.ts,
  // run-btc-regime-gate-lab.ts, run-smartvol-rsidiv-combined-lab.ts) runs on
  // this arm. A/B-flippable live via setProxyMacd.
  proxyMacdFast: 15,
  proxyMacdSignal: 11,
  // 4H EMA75 regime gate (proxy-v3) — the original spec's HTF filter:
  // long only while the last CLOSED 4h close is above 4H EMA75, short only
  // while below. The only gate whose marginal value every ablation measured
  // positive; ON by default, flippable for A/B.
  htfEma75Enabled: true,
  // BTC regime side gate (proxy-v5): ON — the gauntlet verdict.
  btcRegimeEnabled: true,
};

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Same session labels the other books tag trades with. */
function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

/** 15m ATR(14) as % of price — the same context tag layer2 records at entry. */
function atrPct15m(klines: Kline[]): number | undefined {
  if (klines.length < 15) return undefined;
  let sum = 0;
  for (let i = klines.length - 14; i < klines.length; i++) {
    sum += Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close),
    );
  }
  const close = klines[klines.length - 1]?.close ?? 0;
  return close > 0 ? +((sum / 14 / close) * 100).toFixed(4) : undefined;
}

/**
 * The advisor veto stack — 4H then 1H, identical semantics to the other books
 * (per-side thresholds, per-layer input mode, fail-open on a missing/stale doc).
 * Returns a reason string when the side is blocked, else null.
 */
/** Structured advisor verdict for the signal monitor (proxy-only surface). */
interface AdvisorVerdict {
  vetoed: boolean;
  source: "4H advisor" | "1H advisor" | null;
  votes: number;
  threshold: number;
  reasons: string[];
}

/** Same evaluation order/semantics as advisorBlock, but structured so the
 *  Signal Monitor can show votes vs threshold and the gate's own reasons. */
function advisorVerdict(
  pair: string,
  side: "LONG" | "SHORT",
  cfg: StrategyConfig,
  map4h: Record<string, any> | null,
  map1h: Record<string, any> | null,
): AdvisorVerdict {
  const cfgAny = cfg as any;
  if (cfg.advisorEnabled) {
    const th = side === "LONG" ? cfg.advisorLongThreshold : cfg.advisorShortThreshold;
    const v = advisorVetoForMode(
      map4h?.[pair],
      map4h?.BTC,
      side,
      th,
      cfg.advisorMode ?? "both",
    );
    return { vetoed: v.status === "veto", source: "4H advisor", votes: v.votes, threshold: th, reasons: v.reasons };
  }
  if (cfgAny.advisor1hEnabled) {
    const th1 =
      side === "LONG"
        ? (cfgAny.advisor1hLongThreshold ?? cfg.advisorLongThreshold)
        : (cfgAny.advisor1hShortThreshold ?? cfg.advisorShortThreshold);
    const v = advisorVetoForMode(
      map1h?.[pair],
      map1h?.BTC,
      side,
      th1,
      cfgAny.advisor1hMode ?? cfg.advisorMode ?? "both",
    );
    return { vetoed: v.status === "veto", source: "1H advisor", votes: v.votes, threshold: th1, reasons: v.reasons };
  }
  return { vetoed: false, source: null, votes: 0, threshold: 0, reasons: ["advisors off"] };
}

function advisorBlock(
  pair: string,
  side: "LONG" | "SHORT",
  cfg: StrategyConfig,
  map4h: Record<string, any> | null,
  map1h: Record<string, any> | null,
): string | null {
  const v = advisorVerdict(pair, side, cfg, map4h, map1h);
  return v.vetoed ? `${v.source} ${v.votes}/${v.threshold}` : null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ── Seeding / account ───────────────────────────────────────────────────────

/**
 * Ensure the proxy book exists: its own paperAccount (balance + the per-pair
 * cooldown map it owns) and its own strategyConfig row.
 *
 * Idempotent — safe to call at the top of both ticks. The account is a normal
 * `paperAccount` row named "proxy", which is what paperTrading.closeTrade
 * already looks up when crediting a close, so P&L lands on this book's balance
 * instead of leaking into another book's.
 */
export const ensureProxyBook = mutation({
  args: {},
  handler: async (ctx) => {
    let account = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", PROXY_BOOK))
      .first();
    if (!account) {
      const id = await ctx.db.insert("paperAccount", {
        name: PROXY_BOOK,
        balance: PROXY_START_BALANCE,
        startBalance: PROXY_START_BALANCE,
        enabled: true,
        pairs: LAYER1_PAIRS,
        strategyVersion: PROXY_VARIANT,
        lastSignalTimes: {},
        totalScans: 0,
      });
      account = await ctx.db.get(id);
    }
    const config = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", PROXY_CONFIG_NAME))
      .first();
    if (!config) {
      await ctx.db.insert("strategyConfig", {
        name: PROXY_CONFIG_NAME,
        ...DEFAULT_CONFIG,
        ...PROXY_CONFIG_SEED,
        proxyVariant: PROXY_VARIANT,
        updatedAt: Date.now(),
      } as any);
    } else if ((config as any).proxyVariant !== PROXY_VARIANT) {
      // One-time variant migration: stamp the variant and write the new
      // gate flags explicitly ON (the tick would default them on anyway via
      // `!== false`; this makes the live state visible and flippable from
      // the first scan). Idempotent — runs once per variant bump.
      await ctx.db.patch(config._id, {
        tightAtrEnabled: PROXY_CONFIG_SEED.tightAtrEnabled as boolean,
        htfEma75Enabled: PROXY_CONFIG_SEED.htfEma75Enabled as boolean,
        btcRegimeEnabled: PROXY_CONFIG_SEED.btcRegimeEnabled as boolean,
        proxyMacdFast: PROXY_CONFIG_SEED.proxyMacdFast as number,
        proxyMacdSignal: PROXY_CONFIG_SEED.proxyMacdSignal as number,
        proxyVariant: PROXY_VARIANT,
        updatedAt: Date.now(),
        updatedBy: "proxy-v5-btcregime",
      } as any);
    }
    return account;
  },
});

/** This book's own account (balance + enabled + scan bookkeeping). */
export const getProxyAccount = query({
  args: {},
  handler: async (ctx) =>
    ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", PROXY_BOOK))
      .first(),
});

/** This book's own strategy config row (mechanic gates + the advisor stack). */
export const getProxyConfig = query({
  args: {},
  handler: async (ctx) =>
    ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", PROXY_CONFIG_NAME))
      .first(),
});

/**
 * Flip the proxy book's entry gates (proxy-v2/v3 flags). Writes the raw row
 * fields the tick reads (cfgRow.X !== false).
 */
export const setProxyTightAtr = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const config = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", PROXY_CONFIG_NAME))
      .first();
    if (!config) return false;
    await ctx.db.patch(config._id, {
      tightAtrEnabled: args.enabled,
      updatedAt: Date.now(),
      updatedBy: "setProxyTightAtr",
    });
    return true;
  },
});

/** Flip the proxy book's 4H EMA75 regime gate (proxy-v3). */
export const setProxyHtfEma75 = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const config = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", PROXY_CONFIG_NAME))
      .first();
    if (!config) return false;
    await ctx.db.patch(config._id, {
      htfEma75Enabled: args.enabled,
      updatedAt: Date.now(),
      updatedBy: "setProxyHtfEma75",
    });
    return true;
  },
});

/** Flip the proxy book's BTC-regime side gate (proxy-v5). */
export const setProxyBtcRegime = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const config = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", PROXY_CONFIG_NAME))
      .first();
    if (!config) return false;
    await ctx.db.patch(config._id, {
      btcRegimeEnabled: args.enabled,
      updatedAt: Date.now(),
      updatedBy: "setProxyBtcRegime",
    });
    return true;
  },
});

/** Flip the proxy book's MACD fast/signal params (proxy-v4, slow pinned 26). */
export const setProxyMacd = mutation({
  args: { fast: v.number(), signal: v.number() },
  handler: async (ctx, args) => {
    if (!(args.fast >= 2 && args.fast <= 50) || !(args.signal >= 2 && args.signal <= 50)) return false;
    const config = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", PROXY_CONFIG_NAME))
      .first();
    if (!config) return false;
    await ctx.db.patch(config._id, {
      proxyMacdFast: args.fast,
      proxyMacdSignal: args.signal,
      updatedAt: Date.now(),
      updatedBy: "setProxyMacd",
    });
    return true;
  },
});

/** Start/stop the proxy book's scan loop (it is independent of the others). */
export const setProxyEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const account = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", PROXY_BOOK))
      .first();
    if (!account) return false;
    await ctx.db.patch(account._id, { enabled: args.enabled });
    return true;
  },
});

/** Stamp a pair's entry/exit time so the 1h cooldown survives across ticks.
 *  Kept on THIS book's account row — the shared `cooldowns` doc belongs to
 *  layer2, and sharing it would let one book's entry block the other's. */
export const noteProxyCooldown = mutation({
  args: { coin: v.string(), time: v.number() },
  handler: async (ctx, args) => {
    const account = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", PROXY_BOOK))
      .first();
    if (!account) return false;
    const prev = account.lastSignalTimes ?? {};
    const existing = prev[args.coin] ?? 0;
    await ctx.db.patch(account._id, {
      lastSignalTimes: { ...prev, [args.coin]: Math.max(existing, args.time) },
    });
    return true;
  },
});

/** Scan bookkeeping for this tick (watermark + human-readable summary). */
export const noteProxyScan = mutation({
  args: {
    barClose: v.number(),
    entries: v.number(),
    result: v.string(),
  },
  handler: async (ctx, args) => {
    const account = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", PROXY_BOOK))
      .first();
    if (!account) return false;
    await ctx.db.patch(account._id, {
      lastScanBarClose: args.barClose,
      lastScanTime: Date.now(),
      lastScanResult: args.result,
      totalScans: (account.totalScans ?? 0) + 1,
    });
    return true;
  },
});

// ── Signal Monitor (proxy-only) ────────────────────────────────────────────

/** Persist one scan tick's verdict rows + prune the 48h window. */
export const recordProxyDiagnostics = mutation({
  args: {
    rows: v.array(
      v.object({
        pair: v.string(),
        side: v.string(),
        signalBarClose: v.number(),
        histPrev: v.number(),
        histCur: v.number(),
        status: v.string(),
        vetoStage: v.optional(v.string()),
        vetoReason: v.optional(v.string()),
        gateChecks: v.array(
          v.object({
            gate: v.string(),
            result: v.string(),
            detail: v.optional(v.string()),
          }),
        ),
        scannedAt: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    for (const row of args.rows) {
      // Idempotent per (pair, side, signal bar): a catch-up rescan of the same
      // bar overwrites the earlier verdict instead of duplicating it.
      const existing = await ctx.db
        .query("proxyScanDiagnostics")
        .withIndex("by_signal", (q) =>
          q.eq("pair", row.pair).eq("side", row.side).eq("signalBarClose", row.signalBarClose),
        )
        .first();
      if (existing) {
        await ctx.db.replace(existing._id, row);
        continue;
      }
      await ctx.db.insert("proxyScanDiagnostics", row);
    }
    // Retention: 48h, matching the advisor/layer1 tick docs.
    const cutoff = Date.now() - 48 * 3_600_000;
    const old = await ctx.db
      .query("proxyScanDiagnostics")
      .withIndex("by_scannedAt", (q) => q.lt("scannedAt", cutoff))
      .take(500);
    for (const row of old) await ctx.db.delete(row._id);
    return args.rows.length;
  },
});

/** Latest verdicts for the Signal Monitor panel, newest first. */
export const getProxyScanDiagnostics = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(200, Math.max(1, args.limit ?? 60));
    return await ctx.db
      .query("proxyScanDiagnostics")
      .withIndex("by_scannedAt")
      .order("desc")
      .take(limit);
  },
});

/** 24h veto mix for the monitor's header strip. */
export const getProxySignalStats = query({
  args: {},
  handler: async (ctx) => {
    const since = Date.now() - 24 * 3_600_000;
    const rows = await ctx.db
      .query("proxyScanDiagnostics")
      .withIndex("by_scannedAt", (q) => q.gte("scannedAt", since))
      .collect();
    const byStage: Record<string, number> = {};
    let entered = 0, blocked = 0, stale = 0, other = 0;
    for (const r of rows) {
      if (r.status === "ENTERED") entered++;
      else if (r.status === "BLOCKED") {
        blocked++;
        const stage = r.vetoStage ?? "other";
        byStage[stage] = (byStage[stage] ?? 0) + 1;
      } else if (r.status === "STALE") stale++;
      else other++;
    }
    return { total: rows.length, entered, blocked, stale, other, byStage };
  },
});

// ── Queries for the UI ──────────────────────────────────────────────────────

/** Closed-trade summary doc for this book (balance header reads the account). */
export const getProxyStats = query({
  args: {},
  handler: async (ctx) =>
    ctx.db
      .query("bookStats")
      .withIndex("by_book", (q) => q.eq("book", PROXY_BOOK))
      .first(),
});

/** Open positions in this book. */
export const getProxyOpenTrades = query({
  args: {},
  handler: async (ctx) =>
    ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) => q.eq("book", PROXY_BOOK).eq("status", "open"))
      .collect(),
});

/** Most recent closed trades in this book (newest first). */
export const getProxyClosedTrades = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) =>
    ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) => q.eq("book", PROXY_BOOK).eq("status", "closed"))
      .order("desc")
      .take(Math.min(Math.max(args.limit ?? 40, 1), 200)),
});

/** Reset the proxy book (2026-09-14): delete EVERY open + closed proxy
 * trade, zero the stats row, and restore the account to its starting state.
 * Destructive — wipes the forward record for a clean A/B start under the
 * flipped MACD 15/26/11 trigger. The config row, gates, and variant stamps
 * are untouched; lastScanBarClose is kept so the first tick doesn't rescan
 * history (cooldowns are cleared so no stale re-entry blocks). The wipe is
 * recorded in lastScanResult — an erased forward record with no trace would
 * make later P&L attribution unverifiable. */
export const resetProxyBook = mutation({
  args: {},
  handler: async (ctx) => {
    const open = await ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) => q.eq("book", PROXY_BOOK).eq("status", "open"))
      .collect();
    const closed = await ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) => q.eq("book", PROXY_BOOK).eq("status", "closed"))
      .collect();
    for (const t of [...open, ...closed]) await ctx.db.delete(t._id);
    const account = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", PROXY_BOOK))
      .first();
    if (account) {
      await ctx.db.patch(account._id, {
        balance: PROXY_START_BALANCE,
        startBalance: PROXY_START_BALANCE,
        lastSignalTimes: {},
        totalScans: 0,
        scansToday: 0,
        scansDate: new Date().toISOString().slice(0, 10),
        lastScanResult: `book reset: ${closed.length} closed + ${open.length} open trades wiped, balance restored to ${PROXY_START_BALANCE} (config untouched)`,
      });
    }
    const stats = await ctx.db
      .query("bookStats")
      .withIndex("by_book", (q) => q.eq("book", PROXY_BOOK))
      .first();
    if (stats) {
      await ctx.db.patch(stats._id, {
        closedCount: 0,
        wins: 0,
        realizedPnl: 0,
        totalFeesUsd: 0,
        updatedAt: Date.now(),
      });
    }
    return { openDeleted: open.length, closedDeleted: closed.length, balanceReset: !!account, statsReset: !!stats };
  },
});

// ── Entry tick ──────────────────────────────────────────────────────────────

/**
 * 15m bar-aligned entry scan. Runs on the same schedule as the layer2 strategy
 * tick (:01/:16/:31/:46) so both books see the same closed bars.
 *
 * Per pair: fetch 15m bars → build the indicator series once → evaluate every
 * bar after the account's watermark (capped at MAX_BARS_PER_SCAN so a long
 * outage cannot burst) → apply the gates cheapest-first so a blocked pair never
 * costs a price fetch → size from THIS book's balance → insertTrade.
 *
 * Idempotency: the signal's identity is the flip bar's closeTime, and
 * insertTrade dedupes on (book, coin, signalTime) across all statuses, so an
 * overlapping or repeated tick can never open a duplicate.
 */
export const proxyTick = action({
  args: {},
  handler: async (ctx) => {
    // Heartbeat first (src/lib/heartbeat.ts) — see the note in marketDataTick.
    await ctx.runMutation(internal.heartbeat.record, { job: "proxy-entry-tick" }).catch(() => {});

    const now = Date.now();
    const account: any = await ctx.runMutation(api.proxyEngine.ensureProxyBook, {});
    if (!account) return { status: "no-account", scanned: 0, entries: 0 };
    if (account.enabled === false) {
      return { status: "disabled", scanned: 0, entries: 0 };
    }

    const cfgRow: any = await ctx.runQuery(api.proxyEngine.getProxyConfig, {});
    const cfg = resolveConfig(cfgRow);
    // Proxy-only flags, raw off the stored row (the shared StrategyConfig
    // contract doesn't carry them). `!== false` = default ON when the row
    // predates the flag — fail-safe, because the audited state is gates-ON;
    // setting a field false on the row is the explicit off switch.
    const tightAtr = cfgRow?.tightAtrEnabled !== false;
    const htfEma75On = cfgRow?.htfEma75Enabled !== false;
    const btcRegimeOn = cfgRow?.btcRegimeEnabled !== false;
    // MACD override (proxy-v4): raw row fields with the proxy-signal defaults
    // as fallback — a legacy row without the fields runs the new sweet spot.
    const macdF = typeof cfgRow?.proxyMacdFast === "number" && cfgRow.proxyMacdFast > 0 ? cfgRow.proxyMacdFast : PROXY_MACD_FAST;
    const macdG = typeof cfgRow?.proxyMacdSignal === "number" && cfgRow.proxyMacdSignal > 0 ? cfgRow.proxyMacdSignal : PROXY_MACD_SIGNAL;

    // Advisor docs, read ONCE per tick and shared by every pair (zero extra
    // per-entry MEXC calls), each behind the same 5h freshness gate as layer2 —
    // a stale/missing doc fails OPEN so a stalled advisor cron can't blackout
    // the book.
    const advisor4h: any = await ctx
      .runQuery(api.advisor.getAdvisorState, { interval: "4h" })
      .catch(() => null);
    const map4h: Record<string, any> | null =
      advisor4h && Date.now() - advisor4h.timestamp < ADVISOR_MAX_AGE_MS
        ? advisor4h.metrics
        : null;
    const want1h = (cfg as any).advisor1hEnabled === true;
    const advisor1h: any = want1h
      ? await ctx.runQuery(api.advisor.getAdvisorState, { interval: "1h" }).catch(() => null)
      : null;
    const map1h: Record<string, any> | null =
      advisor1h && Date.now() - advisor1h.timestamp < ADVISOR_MAX_AGE_MS
        ? advisor1h.metrics
        : null;

    // BTC regime gate (proxy-v5): the bar-guarded shared cache (same verdict
    // as layer2/live), read ONCE per tick and shared by every pair — one 4h
    // fetch per bar instead of one per tick. Fail-open: a short/failed BTC
    // feed leaves the gate inactive (matching the labs' fail-open semantics
    // for missing data). See convex/btcRegimeCache.ts.
    let btcRegime: BtcRegime | undefined;
    if (btcRegimeOn) {
      // Bar-guarded cache (2026-09-16, cron I/O opt): same shared verdict as
      // layer2/live, so re-fetching 240×4h bars every 15m tick was waste.
      // Hit = the fetched value; miss/error = the exact pre-cache fetch.
      btcRegime = await getBtcRegimeCached(ctx);
    }

    const openTrades: any[] = await ctx.runQuery(api.proxyEngine.getProxyOpenTrades, {});
    const openCoins = new Set<string>(openTrades.map((t) => t.coin));
    const cooldowns: Record<string, number> = account.lastSignalTimes ?? {};
    const balance = account.balance ?? PROXY_START_BALANCE;
    const watermark: number = account.lastScanBarClose ?? 0;

    // Newest CLOSED 15m bar's closeTime. Using the clock (not per-pair data)
    // keeps the watermark immune to one pair's lagging feed, and it is only an
    // I/O optimisation — correctness comes from insertTrade's signalTime key.
    const newestBarClose = Math.floor(now / TF_MS) * TF_MS;

    const results: string[] = [];
    let entries = 0;
    /** Flips found on a bar older than MAX_SIGNAL_AGE_MS (reported, not traded). */
    let stale = 0;
    /** Signal Monitor rows (proxy-only): one per evaluated flip, verdict chain included. */
    const diagnostics: {
      pair: string;
      side: string;
      signalBarClose: number;
      histPrev: number;
      histCur: number;
      status: "ENTERED" | "BLOCKED" | "STALE" | "DEDUPE" | "SKIP";
      vetoStage?: string;
      vetoReason?: string;
      gateChecks: { gate: string; result: string; detail?: string }[];
      scannedAt: number;
    }[] = [];

    const scanPair = async (pair: string): Promise<void> => {
      try {
        // ── Cheapest gates first: they cost zero MEXC calls. A signal that
        // lands while blocked is SUPPOSED to be dropped (one position at a
        // time, and no re-entry inside the cooldown) — so skipping the fetch
        // is not a missed trade, it is the rule. ──
        if (openCoins.has(pair)) return;
        if ((cfg.blocklist ?? []).includes(pair)) return;
        const last = cooldowns[pair];
        if (last && now - last < COOLDOWN_MS) return;

        const klines = await fetchKlines(pair, "15m", KLINE_BARS);
        if (klines.length < MIN_BARS) {
          results.push(`${pair}: skip (${klines.length}/${MIN_BARS} bars)`);
          return;
        }
        const integrity = validateKlines(klines, { intervalMs: TF_MS, minBars: MIN_BARS });
        if (!integrity.ok) {
          results.push(`${pair}: skip — bad candle data (${integrity.reason})`);
          return;
        }

        const closes = klines.map((k) => k.close);
        const hist = macdHistogram(closes, macdF, 26, macdG); // macdF/G default 12/10 (v3 restore)
        const emaFastArr = emaSeeded(closes, PROXY_EMA_FAST);
        const emaSlowArr = emaSeeded(closes, PROXY_EMA_SLOW);
        // Tight-ATR gate series (proxy-v2): computed ONCE per pair per tick
        // over the SAME bars the exit resolver walks — identical construction
        // to the audited lab (Wilder ATR(14), SMA20 reference). Reading the
        // gate at the flip's own bar index keeps it causal: the signal bar is
        // closed before the gate is evaluated and before the next-bar entry.
        const trSeries = trueRangeSeries(klines);
        const atrSeries = wilderAtr14(trSeries);
        // 4H EMA75 regime gate (proxy-v3, the original spec's HTF filter): the
        // last CLOSED 4h close must sit on the trade's side of EMA75. Fetched
        // and computed ONCE per pair per tick — not per signal bar — so catch-up
        // scans don't refetch. A short/failed feed fails OPEN like the advisor
        // docs (a blackout must not freeze the book), matching the labs'
        // allowed75 semantics (fail-open on missing data).
        let htf75Ready = false, htf75Close = NaN, htf75Ema = NaN;
        if (htfEma75On) {
          try {
            // Bar-guarded cache (2026-09-16): the verdict depends only on the
            // newest CLOSED 4h bar, so re-fetching 240 bars on every 15m tick
            // was pure waste (~2,976 → ~186 requests/day/book). Miss, stale
            // entry, or read error falls through to the SAME fetch as before,
            // so the worst case equals the old behavior.
            const expectedBar = newestClosedBarOpen(H4_MS, Date.now());
            const cached = await ctx
              .runQuery(api.htfCache.getHtf, { coin: pair, tf: "4h", period: EMA75_PERIOD })
              .catch(() => null);
            if (cached && cached.barOpenTime >= expectedBar) {
              htf75Close = cached.close;
              htf75Ema = cached.ema;
              htf75Ready = true;
            } else {
              const htfKl = await fetchKlines(pair, "4h", EMA75_BARS);
              if (htfKl.length >= EMA75_PERIOD + 2) {
                const htfCloses = htfKl.map((k) => k.close);
                const htfEma = emaSeeded(htfCloses, EMA75_PERIOD);
                // OFF-BY-ONE FIX (2026-09-16, audit): fetchKlines DROPS the
                // forming candle, so the LAST element IS the newest closed 4h
                // bar. The gate read `length - 2` — one 4h bar stale — which
                // contradicted both its own documented rule ("the last CLOSED
                // 4h close") and the audited rail (run-proxy-*-lab's allowed75
                // picks the newest bar with closeTime <= t). Live now matches
                // the rail it was validated against.
                htf75Close = htfKl[htfKl.length - 1].close;
                htf75Ema = htfEma[htfKl.length - 1];
                htf75Ready = Number.isFinite(htf75Ema);
                if (htf75Ready) {
                  await ctx
                    .runMutation(api.htfCache.putHtf, {
                      coin: pair,
                      tf: "4h",
                      period: EMA75_PERIOD,
                      barOpenTime: htfKl[htfKl.length - 1].openTime,
                      ema: htf75Ema,
                      close: htf75Close,
                    })
                    .catch(() => {});
                }
              }
            }
          } catch { /* fail open */ }
        }
        const htf75Blocks = (side: "LONG" | "SHORT"): boolean =>
          htf75Ready && (side === "LONG" ? htf75Close <= htf75Ema : htf75Close >= htf75Ema);

        // Evaluate every bar after the watermark, capped so a long outage
        // cannot evaluate the whole series in one tick.
        let from = klines.length - 1;
        for (let i = PROXY_WARMUP_BARS; i < klines.length; i++) {
          if (klines[i].closeTime > watermark) { from = i; break; }
        }
        from = Math.max(from, klines.length - MAX_BARS_PER_SCAN, PROXY_WARMUP_BARS);

        for (let i = from; i < klines.length; i++) {
          const sig = proxySignalAt(closes, i, { hist, emaFastArr, emaSlowArr });
          if (!sig) continue;
          // ── Signal Monitor row skeleton — gates append as they decide. ──
          const gates: { gate: string; result: string; detail?: string }[] = [];
          let vetoStage: string | undefined;
          let vetoReason: string | undefined;
          const finish = (status: "ENTERED" | "BLOCKED" | "STALE" | "DEDUPE" | "SKIP", extra?: { stage: string; reason: string }) => {
            if (extra) { vetoStage = extra.stage; vetoReason = extra.reason; }
            diagnostics.push({
              pair,
              side: sig.side,
              signalBarClose: klines[i].closeTime,
              histPrev: sig.histPrev,
              histCur: sig.histCur,
              status,
              vetoStage,
              vetoReason,
              gateChecks: gates,
              scannedAt: now,
            });
          };

          if (sig.side === "LONG" && !cfg.allowLong) {
            gates.push({ gate: "Side switch", result: "veto", detail: "allowLong off" });
            finish("BLOCKED", { stage: "allowSide", reason: "allowLong is off" });
            continue;
          }
          if (sig.side === "SHORT" && !cfg.allowShort) {
            gates.push({ gate: "Side switch", result: "veto", detail: "allowShort off" });
            finish("BLOCKED", { stage: "allowSide", reason: "allowShort is off" });
            continue;
          }
          gates.push({ gate: "Side switch", result: "pass" });

          const session = sessionOf(klines[i].closeTime);
          const allowSessions = sig.side === "LONG" ? cfg.longSessions : cfg.shortSessions;
          if (allowSessions.length > 0 && !allowSessions.includes(session)) {
            gates.push({ gate: "Session", result: "veto", detail: `bar in ${session} session, not allowed` });
            finish("BLOCKED", { stage: "session", reason: `${session} session not allowed for ${sig.side}` });
            continue;
          }
          if (allowSessions.length > 0) gates.push({ gate: "Session", result: "pass", detail: session });

          const adv = advisorVerdict(pair, sig.side, cfg, map4h, map1h);
          if (adv.vetoed) {
            gates.push({
              gate: adv.source ?? "Advisor",
              result: "veto",
              detail: `${adv.votes}/${adv.threshold} votes${adv.reasons.length ? ` — ${adv.reasons.join("; ")}` : ""}`,
            });
            finish("BLOCKED", { stage: adv.source === "1H advisor" ? "advisor1h" : "advisor4h", reason: `${adv.source} ${adv.votes}/${adv.threshold} votes${adv.reasons.length ? `: ${adv.reasons.join("; ")}` : ""}` });
            continue;
          }
          gates.push({ gate: adv.source ?? "Advisor", result: "pass", detail: `${adv.votes}/${adv.threshold} votes` });

          if (tightAtr && !tightAtrGateAt(trSeries, atrSeries, i)) {
            gates.push({ gate: "Tight-ATR", result: "veto", detail: "ATR(14) ≥ SMA20 — volatility spike" });
            finish("BLOCKED", { stage: "tightAtr", reason: "ATR(14) ≥ SMA20 on the signal bar" });
            continue;
          }
          gates.push({ gate: "Tight-ATR", result: tightAtr ? "pass" : "off" });

          if (htf75Blocks(sig.side)) {
            gates.push({ gate: "4H EMA75", result: "veto", detail: `close ${htf75Close.toFixed(4)} vs EMA75 ${htf75Ema.toFixed(4)} — wrong side` });
            finish("BLOCKED", { stage: "ema75", reason: `4H close on wrong side of EMA75 (${htf75Close.toFixed(4)} vs ${htf75Ema.toFixed(4)})` });
            continue;
          }
          gates.push({ gate: "4H EMA75", result: htfEma75On ? "pass" : "off", detail: htfEma75On ? `close ${htf75Close.toFixed(4)} ${sig.side === "LONG" ? "above" : "below"} EMA75 ${htf75Ema.toFixed(4)}` : undefined });

          // BTC regime side gate (proxy-v5): block LONG while BTC's 4h EMA75
          // slope is chop, SHORT while it is up. Causal — classified from the
          // last CLOSED 4h bar before the signal bar's entry. Fail-open.
          if (btcRegime && btcRegimeBlocks(btcRegime.regime, sig.side)) {
            gates.push({ gate: "BTC regime", result: "veto", detail: `${btcRegime.regime} (slope ${(100 * btcRegime.slopePct).toFixed(2)}%) blocks ${sig.side}` });
            finish("BLOCKED", { stage: "btcRegime", reason: `BTC regime ${btcRegime.regime} (slope ${(100 * btcRegime.slopePct).toFixed(2)}%) blocks ${sig.side}` });
            continue;
          }
          gates.push({
            gate: "BTC regime",
            result: btcRegime ? "pass" : "off",
            detail: btcRegime ? `${btcRegime.regime} · slope ${(100 * btcRegime.slopePct).toFixed(2)}%` : "feed unavailable — fail-open",
          });

          // Only the just-closed bar is tradeable — see MAX_SIGNAL_AGE_MS.
          if (!isTradeableSignalBar(klines[i].closeTime, now, MAX_SIGNAL_AGE_MS)) {
            stale++;
            finish("STALE");
            continue;
          }
          const entryPrice = await fetchTickerPrice(pair);
          if (!entryPrice || entryPrice <= 0) {
            results.push(`${pair}: skip (no price)`);
            finish("SKIP", { stage: "price", reason: "ticker unavailable" });
            continue;
          }
          const slPct = cfg.stopLossPct / 100;
          const tpPct = cfg.takeProfitPct / 100;
          const slPrice = sig.side === "LONG"
            ? entryPrice * (1 - slPct)
            : entryPrice * (1 + slPct);
          const tpPrice = sig.side === "LONG"
            ? entryPrice * (1 + tpPct)
            : entryPrice * (1 - tpPct);
          const riskPct = Math.min(10, Math.max(0.1, cfg.riskPct ?? RISK_PCT));
          const riskAmount = (balance * riskPct) / 100;
          const sizeCoin = riskAmount / (entryPrice * slPct);

          let enrich: Record<string, any> = {};
          try {
            enrich = await buildTradeEnrichment(pair, klines, klines[i].closeTime);
          } catch { /* enrichment is optional context, never a blocker */ }

          const inserted = await ctx.runMutation(api.paperTrading.insertTrade, {
            coin: pair,
            type: sig.side,
            entryPrice,
            slPrice,
            tpPrice,
            sizeCoin,
            leverage: LEVERAGE,
            entryTime: now,
            signalTime: klines[i].closeTime,
            signalPrice: entryPrice,
            variant: PROXY_VARIANT,
            book: PROXY_BOOK,
            session,
            volPct: atrPct15m(klines),
            ...enrich,
          });
          if (inserted) {
            entries++;
            await ctx.runMutation(api.proxyEngine.noteProxyCooldown, {
              coin: pair,
              time: now,
            });
            results.push(`${pair}: ENTERED ${sig.side} @ ${entryPrice.toFixed(4)} (MACD flip ${sig.histPrev.toFixed(5)}→${sig.histCur.toFixed(5)})`);
            finish("ENTERED");
          } else {
            results.push(`${pair}: ${sig.side} rejected by dedupe/open-lock`);
            gates.push({ gate: "Dedupe / open-lock", result: "veto", detail: "a trade with this (pair, signalTime) exists or a position is open" });
            finish("DEDUPE", { stage: "dedupe", reason: "duplicate signal or open position on the pair" });
          }
        }
      } catch (e: any) {
        results.push(`${pair}: error ${e?.message ?? e}`);
      }
    };

    for (const batch of chunk(LAYER1_PAIRS, PARALLEL_BATCH_SIZE)) {
      await Promise.all(batch.map((p) => scanPair(p)));
    }

    // Signal Monitor (proxy-only): persist this tick's verdicts, then prune
    // rows older than 48h so the table stays bounded (same retention as the
    // advisor/layer1 tick docs).
    if (diagnostics.length > 0) {
      await ctx.runMutation(api.proxyEngine.recordProxyDiagnostics, { rows: diagnostics });
    }

    const summary =
      `PROXY scanned ${LAYER1_PAIRS.length} pairs · ${entries} entr${entries === 1 ? "y" : "ies"}` +
      (stale > 0 ? ` · ${stale} stale flip(s) skipped` : "");
    await ctx.runMutation(api.proxyEngine.noteProxyScan, {
      barClose: newestBarClose,
      entries,
      result: summary,
    });

    return { status: "ok", scanned: LAYER1_PAIRS.length, entries, stale, results };
  },
});

// ── Exit tick ───────────────────────────────────────────────────────────────

/**
 * SL/TP + time-stop resolution for this book's open positions.
 *
 * Runs every 5 minutes like the layer2 exit tick, but the rule set is the
 * proxy mechanic's own: first-touch SL or TP (SL wins the tie inside a bar,
 * matching the lab's pessimistic tie-break) and a 150-bar time stop. No
 * trailing/ratchet — the lab measured this mechanic with a fixed bracket, and
 * adding a trailing exit here would make the forward record incomparable to it.
 */
export const proxyExitTick = action({
  args: {},
  handler: async (ctx) => {
    // Heartbeat first (src/lib/heartbeat.ts) — see the note in marketDataTick.
    await ctx.runMutation(internal.heartbeat.record, { job: "proxy-exit-tick" }).catch(() => {});

    await ctx.runMutation(api.proxyEngine.ensureProxyBook, {});
    const open: any[] = await ctx.runQuery(api.proxyEngine.getProxyOpenTrades, {});
    const results: string[] = [];
    let closed = 0;

    for (const trade of open) {
      try {
        const ageBars = Math.ceil((Date.now() - trade.entryTime) / TF_MS) + 3;
        const bars = Math.min(240, Math.max(20, ageBars + 5));
        const klines = await fetchKlines(trade.coin, "15m", bars).catch(() => [] as Kline[]);
        if (!klines.length) continue;

        // Exit rules live in the pure, unit-tested resolveProxyExit — this
        // action only fetches bars and hands the decision off.
        const exit = resolveProxyExit(trade, klines, { now: Date.now() });
        if (!exit) continue;

        const didClose = await ctx.runAction(api.paperTrading.closeBookTrade, {
          id: trade._id,
          exitPrice: exit.exitPrice,
          exitTime: exit.exitTime,
          reason: exit.reason,
          mfeR: exit.mfeR,
          maeR: exit.maeR,
        });
        if (didClose) {
          closed++;
          await ctx.runMutation(api.proxyEngine.noteProxyCooldown, {
            coin: trade.coin,
            time: exit.exitTime,
          });
          results.push(`${trade.coin}: ${exit.reason} ${trade.type}`);
        }
      } catch (e: any) {
        results.push(`${trade.coin}: exit error ${e?.message ?? e}`);
      }
    }

    return { status: "ok", checked: open.length, closed, results };
  },
});

// NOTE: the panel's "Run scan now" button calls `proxyTick` directly from the
// client — an action's reference is serialisable, so no wrapper is needed. A
// wrapper that re-entered `api.proxyEngine.*` from inside this same module made
// the generated api type self-referential and collapsed its handler to `any`
// (TS7022/7023), which then poisoned inference in other modules.

/** Diagnostic: the newest closed bar the signal would evaluate, per pair.
 *  Used by the proxy page to prove the mechanic is producing flips at all
 *  without waiting for a trade. */
export const getProxySignalProbe = action({
  args: { pair: v.string() },
  handler: async (_ctx, args) => {
    const klines = await fetchKlines(args.pair, "15m", KLINE_BARS);
    if (klines.length < MIN_BARS) return { pair: args.pair, ready: false, bars: klines.length };
    const closes = klines.map((k) => k.close);
    const hist = macdHistogram(closes);
    const emaFastArr = emaSeeded(closes, PROXY_EMA_FAST);
    const emaSlowArr = emaSeeded(closes, PROXY_EMA_SLOW);
    const last = closes.length - 1;
    const sig = proxySignalAt(closes, last, { hist, emaFastArr, emaSlowArr });
    return {
      pair: args.pair,
      ready: true,
      bars: klines.length,
      barCloseTime: klines[last].closeTime,
      emaFast: +emaFastArr[last].toFixed(6),
      emaSlow: +emaSlowArr[last].toFixed(6),
      histPrev: +hist[last - 1].toFixed(6),
      histCur: +hist[last].toFixed(6),
      trend: emaFastArr[last] > emaSlowArr[last] ? "up" : "down",
      flip: sig ? sig.side : null,
      resolvedSignalBar: resolveSignalBarTime(klines),
    };
  },
});
