"use node";


import { createHmac } from "node:crypto";
import { v } from "convex/values";
import { action } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { LIVE_DEFAULT_MAX_OPEN_POSITIONS, LIVE_DEFAULT_RISK_PCT } from "./liveEngine";
import {
  fetchKlines,
  fetchHtfTrend1hRaw,
  fetchHtfTrend4hRaw,
  htfVerdictOf,
  fetchTickerPrice,
  fetchAllTickers,
} from "../lib/mexc/mexcFetchers";
import { newestClosedBarOpen } from "./htfCache";
import { btcRegimeBlocks, btcRegimeDownBlocks, type BtcRegime } from "../lib/btc-regime";
// R-lock trailing exit (2026-09-20) — see src/lib/r-lock.ts.
import { rLockEnabled, rLockStep, lockRFromPrice } from "../lib/r-lock";
import { getBtcRegimeCached } from "./btcRegimeCache";
// H4 shadow tags (2026-09-23) — record-only forward-test instrumentation.
import { evalShadowTags, extAtrApprox, h4GateBlocks, PULLBACK_EXT_ATR, rsi7FromCloses, ubiShadowTags } from "../lib/h4-shadow";
import {
  lockstep3hShadowTags,
  lockstepShadowTags,
  universeLsi3h,
  type LockstepState,
} from "../lib/lockstep";
import { getH4ShadowCached } from "./h4ShadowCache";
import { getUbiCached, type UniverseShadowTick } from "./ubiCache";
import { buildTradeEnrichment } from "./paperTrading";
// Factor-exposure cap (2026-09-23) — pure beta estimator + signed net exposure.
import {
  estimateBtcBeta,
  netBtcBeta,
  signedBeta,
  betaCapBlocks,
  BTC_BETA_FALLBACK,
} from "../lib/btc-beta";
import { resolveSignalBarTime, validateKlines } from "../lib/strategy-utils";
import {
  resolveConfig,
  computeLayer2Signal,
  resolveFundingRate,
  evaluateChaseGuard,
  mergePendingSignal,
  type PendingSignal,
} from "../lib/layer2-signal";
import {
  computeOrderSize,
  expectedExitPrice,
  estimateExit,
  expectedMarketExitPrice,
  recordLiveCloseWrite,
  maxSafeLeverage,
  dealSidesFor,
  matchLiveDealVolume,
  matchPositionEntry,
  nameExitFromFill,
  LIVE_TAKER_FEE,
} from "../lib/live-math";
import { advisorVetoForMode } from "../lib/htf-advisor";
import { computeLiveBreakerState } from "../lib/live-breaker";
import { toMexcSymbol, fromMexcSymbol } from "../lib/tracked-pairs";

const MEXC_HOST = "https://contract.mexc.com"; // durable lifecycle
const COOLDOWN_MS = 60 * 60_000; // 1h cooldown between entries per pair (same as paper)
const STALE_METRICS_MAX_AGE_MS = 8 * 60_000; // same freshness gate as strategyEngine
const PARALLEL_BATCH_SIZE = 6;
const EMA_KLINE_BARS = 400;
const EMA_MIN_BARS = 60;
const TICK_LEASE_MS = 25 * 60_000;
// HTF advisor freshness gate (2026-09-08, mirrors strategyEngine): the
// advisor cron runs 1 min after each 4H close (6 runs/day). A doc older than
// ~5h means the cron missed or the deployment is stalled — the gate FAILS
// OPEN (no vetoes) rather than enforcing divergence flags computed against
// 3-day-old bars.
const ADVISOR_MAX_AGE_MS = 5 * 60 * 60 * 1000;
// Dead-bracket backstop (2026-09): if a breached exchange-bracket row is
// still open this long after the level was first crossed, the exchange stop
// is presumed dead (canceled on the exchange) and the exit tick closes the
// position at market instead of letting it ride past its SL indefinitely.
export const BRACKET_BACKSTOP_MS = 10 * 60_000;
// Sizing + exit-estimate arithmetic (incl. the taker-fee / exit-slip
// constants) lives in src/lib/live-math.ts — pure and unit-tested.

// Module-level contract-detail cache (contract sizes change rarely).
const metaCache = new Map<string, { meta: ContractMeta; at: number }>();
const META_TTL_MS = 6 * 60 * 60 * 1000;

interface ContractMeta {
  contractSize: number;
  volScale: number; // decimal places for order volume
  minVol: number;
  maxVol: number;
  volUnit: number;
  priceUnit: number; // price tick (e.g. 0.01) — stop prices must land on it
  /** Contract's max leverage — MEXC rejects the order outright when the
   *  payload exceeds it (error 2006: WIF caps at 50x while the account
   *  defaults to 60x). Clamped before sizing + order submission. */
  maxLeverage: number;
}

function creds(): { key: string; secret: string } | null {
  const key = process.env.MEXC_API_KEY;
  const secret = process.env.MEXC_API_SECRET;
  return key && secret ? { key, secret } : null;
}

// ── Signed private request (contract.mexc.com v1 header signing) ──

// Exported (2026-09-20) so the R-lock exit pass (convex/rLockExit.ts) can
// market-close a live position on the same signed v1 path without carrying a
// second copy of the header-signing code.
class MexcRequestError extends Error {
  readonly ambiguous: boolean;
  readonly httpStatus?: number;
  readonly code?: string | number;

  constructor(
    message: string,
    opts: { ambiguous?: boolean; httpStatus?: number; code?: string | number } = {},
  ) {
    super(message);
    this.name = "MexcRequestError";
    this.ambiguous = opts.ambiguous === true;
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
  }
}

/** True only when MEXC explicitly rejected the request; network/5xx failures stay unknown. */
export function isDefinitiveMexcError(error: unknown): boolean {
  return error instanceof MexcRequestError && !error.ambiguous;
}

export async function privateRequest(
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<any> {
  const c = creds();
  if (!c) throw new Error("MEXC credentials missing (set MEXC_API_KEY + MEXC_API_SECRET)");
  // Legacy/manual close callers did not send an external id. Give every market
  // close a short-window idempotency key so an overlapping retry is collapsed
  // by MEXC instead of becoming a second opposite-side order. Durable callers
  // already provide their close-intent id and are left untouched.
  if (method === "POST" && path.endsWith("/order/create") && body && (body.side === 2 || body.side === 4) && !body.externalOid) {
    body = {
      ...body,
      externalOid: `legacy-close-${body.symbol}-${body.side}-${body.vol}-${Math.floor(Date.now() / 30_000)}`,
    };
  }
  const reqTime = String(Date.now());
  let paramString = "";
  let url = `${MEXC_HOST}${path}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (method === "POST") {
    paramString = JSON.stringify(body ?? {}); // exact body string is signed
  } else if (body && Object.keys(body).length > 0) {
    const qs = Object.keys(body)
      .sort()
      .map((k) => `${k}=${encodeURIComponent(String((body as any)[k]))}`)
      .join("&");
    url += `?${qs}`;
    paramString = qs;
  }
  const signInput = c.key + reqTime + paramString;
  const signature = createHmac("sha256", c.secret).update(signInput).digest("hex");
  headers["ApiKey"] = c.key;
  headers["Request-Time"] = reqTime;
  headers["Signature"] = signature;
  headers["Recv-Window"] = "30";

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: method === "POST" ? (body ? JSON.stringify(body) : undefined) : undefined,
    });
  } catch (e: any) {
    throw new MexcRequestError(`MEXC ${method} ${path} network failure: ${e?.message ?? e}`, {
      ambiguous: true,
    });
  }
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new MexcRequestError(
      `MEXC ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`,
      { ambiguous: res.status >= 500, httpStatus: res.status },
    );
  }
  if (!res.ok) {
    throw new MexcRequestError(
      `MEXC ${method} ${path} → HTTP ${res.status}: ${json?.message ?? text.slice(0, 300)}`,
      { ambiguous: res.status >= 500, httpStatus: res.status, code: json?.code },
    );
  }
  if (json?.success === false) {
    throw new MexcRequestError(
      `MEXC ${path} error ${json.code ?? "?"}: ${json.message ?? JSON.stringify(json).slice(0, 200)}`,
      { ambiguous: false, httpStatus: res.status, code: json.code },
    );
  }
  return json?.data;
}

export async function fetchOrderStatus(orderId: string | number): Promise<any | null> {
  if (orderId == null || String(orderId).length === 0) return null;
  try {
    return await privateRequest(
      "GET",
      `/api/v1/private/order/get/${encodeURIComponent(String(orderId))}`,
    );
  } catch {
    return null;
  }
}

/** MEXC order states: 1 pending, 2 unfilled, 3 filled, 4 cancelled, 5 invalid. */
export type MexcOrderState = 1 | 2 | 3 | 4 | 5;
export function orderStateOf(order: any): MexcOrderState | null {
  const n = Number(order?.state ?? order?.status);
  return n === 1 || n === 2 || n === 3 || n === 4 || n === 5 ? n : null;
}

/**
 * Fetch an order without collapsing an exchange ambiguity into "not found".
 * The old helper returned null for every failure, which made a lost response
 * indistinguishable from a definitively cancelled order and allowed an unsafe
 * retry. Reconciliation uses this shape to keep the intent fenced.
 */
export async function inspectOrder(
  orderId: string | number | null | undefined,
  coin: string,
  externalOid: string,
  sinceMs: number,
): Promise<{ order: any | null; source: "id" | "externalOid" | "none"; error?: string; ambiguous: boolean }> {
  try {
    if (orderId != null && String(orderId).length > 0) {
      const data: any = await privateRequest(
        "GET",
        `/api/v1/private/order/get/${encodeURIComponent(String(orderId))}`,
      );
      if (data != null) return { order: data, source: "id", ambiguous: false };
    }
    const data: any = await privateRequest("GET", "/api/v1/private/order/list/history_orders", {
      symbol: toMexcSymbol(coin),
      states: "1,2,3,4,5",
      start_time: Math.max(0, sinceMs - 60_000),
      end_time: Date.now(),
      page_num: 1,
      page_size: 100,
    });
    const rows: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.resultList)
        ? data.resultList
        : [];
    const order = rows.find((row) => {
      const value = String(row?.externalOid ?? "");
      return value === externalOid || value.endsWith(externalOid);
    });
    return { order: order ?? null, source: order ? "externalOid" : "none", ambiguous: false };
  } catch (e: any) {
    return {
      order: null,
      source: "none",
      error: e?.message ?? String(e),
      ambiguous: !isDefinitiveMexcError(e),
    };
  }
}

/** Find a recent order by its stable external id when the orderId write was lost. */
export async function findOrderByExternalOid(
  coin: string,
  externalOid: string,
  sinceMs: number,
): Promise<any | null> {
  try {
    const data: any = await privateRequest("GET", "/api/v1/private/order/list/history_orders", {
      symbol: toMexcSymbol(coin),
      states: "1,2,3,4,5",
      start_time: Math.max(0, sinceMs - 60_000),
      end_time: Date.now(),
      page_num: 1,
      page_size: 100,
    });
    const rows: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.resultList)
        ? data.resultList
        : [];
    // MEXC deployments have been observed returning a short platform prefix
    // in front of the client id. Match the stable suffix as well as equality;
    // the timestamp+coin id remains long enough that this cannot collide with a
    // different signal in the bounded history window.
    return rows.find((row) => {
      const value = String(row?.externalOid ?? "");
      return value === externalOid || value.endsWith(externalOid);
    }) ?? null;
  } catch {
    return null;
  }
}

/** Untriggered TP/SL rows are the source of truth for bracket reconciliation. */
export async function fetchOpenStopOrders(
  coin: string,
  positionId?: string | number | null,
): Promise<any[]> {
  try {
    const data: any = await privateRequest("GET", "/api/v1/private/stoporder/list/orders", {
      symbol: toMexcSymbol(coin),
      is_finished: 0,
      page_num: 1,
      page_size: 100,
    });
    const rows: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.resultList)
        ? data.resultList
        : [];
    return rows.filter(
      (row) =>
        Number(row?.state) === 1 &&
        (positionId == null || String(row?.positionId ?? "") === String(positionId)),
    );
  } catch {
    return [];
  }
}

// Recent fills are used to reconstruct off-engine exits.
export async function fetchRecentDeals(
  coin: string,
  sinceMs: number,
): Promise<Array<{ side: number; vol: number; price: number; profit: number; fee: number; ts: number }>> {
  const rows: any = await privateRequest(
    "GET",
    "/api/v1/private/order/list/order_deals/v3",
    // Params MUST go through privateRequest's body→sorted-query-string path:
    // the signature covers the request param string, so embedding them in the
    // path fails with 602 Confirming-signature-failed.
    {
      symbol: toMexcSymbol(coin),
      start_time: sinceMs,
      end_time: Date.now(),
      page_num: 1,
      page_size: 200,
    },
  );
  // Accept both the documented envelope and the live bare-array response.
  const list: any[] = Array.isArray(rows)
    ? rows
    : Array.isArray(rows?.resultList)
      ? rows.resultList
      : [];
  return list.map((d: any) => ({
    side: Number(d.side),
    vol: Number(d.vol),
    price: Number(d.price),
    profit: Number(d.profit ?? 0),
    fee: Number(d.fee ?? 0),
    ts: Number(d.timestamp ?? 0),
  }));
}

// Reconstruct exchange PnL from close-side fills.
async function reconstructClosedPnl(
  trade: {
    coin: string;
    type: string;
    entryTime: number;
    entryPrice: number;
    volContracts: number;
    notionalUsd: number;
    slPrice: number;
  },
): Promise<{
  pnlUsd: number;
  realizedR: number;
  feesUsd: number;
  openFeesUsd: number;
  closeFeesUsd: number;
  exitPrice: number;
} | null> {
  try {
    const sides = dealSidesFor(trade.type === "LONG" ? "LONG" : "SHORT");
    // Fetch BOTH legs once, but bind them to THIS trade. The old -60s window
    // could include the previous same-pair trade's stop when a pair re-entered
    // immediately; its close-side fills then looked like this row's exit.
    const all = await fetchRecentDeals(trade.coin, Math.max(0, trade.entryTime));
    const closeMatches = matchLiveDealVolume(all, {
      side: sides.close,
      entryTime: trade.entryTime,
      volContracts: trade.volContracts,
    });
    if (!closeMatches.length) return null;
    let pnl = 0;
    let closeFeesUsd = 0;
    let volPxVw = 0;
    let volSum = 0;
    for (const { deal, vol: take } of closeMatches) {
      const frac = deal.vol > 0 ? take / deal.vol : 1;
      pnl += deal.profit * frac;
      closeFeesUsd += deal.fee * frac;
      volPxVw += deal.price * take;
      volSum += take;
    }
    if (volSum <= 0) return null;
    const exitPrice = volPxVw / volSum;

    // ── Entry leg (2026-09-22 fee fix)─────────────────────────────
    // The exchange charges the taker fee on BOTH fills. Recorded fees used to
    // be close-leg-only (measured ratio 0.433 vs the exact 1.000 on rows closed
    // by the engine, i.e. a ~26% under-count of the true bill), which made the
    // live book look cheaper than it is.
    const openMatches = matchLiveDealVolume(all, {
      side: sides.open,
      entryTime: trade.entryTime,
      volContracts: trade.volContracts,
    });
    let openVol = 0;
    let openFeesUsd = 0;
    for (const { deal, vol: take } of openMatches) {
      const frac = deal.vol > 0 ? take / deal.vol : 1;
      openFeesUsd += deal.fee * frac;
      openVol += take;
    }
    // The entry fills can fall outside the fetched page (200-deal cap, window
    // anchored on entryTime). Charge the estimate's per-side fee on whatever
    // volume was NOT recovered rather than silently under-counting again — this
    // is exactly the failure the fix is about.
    const missingOpenVol = Math.max(0, trade.volContracts - openVol);
    if (missingOpenVol > 0) {
      const px = trade.entryPrice > 0 ? trade.entryPrice : exitPrice;
      openFeesUsd += missingOpenVol * px * LIVE_TAKER_FEE;
    }
    const feesUsd = openFeesUsd + closeFeesUsd;
    // R denominator = the risk the row committed: |entry − SL| × position
    // size (vol × contractSize). Falls back to 2% of notional when SL or
    // contract meta is unavailable — same convention as the exit estimates.
    const slDist = Math.abs(trade.entryPrice - trade.slPrice);
    let riskUsd = 0;
    if (slDist > 0) {
      try {
        const meta = await contractMeta(trade.coin);
        riskUsd = volSum * meta.contractSize * slDist;
      } catch {
        riskUsd = 0;
      }
    }
    if (!(riskUsd > 0)) riskUsd = trade.notionalUsd * 0.02;
    const realizedR = riskUsd > 0 ? pnl / riskUsd : 0;
    return { pnlUsd: pnl, realizedR, feesUsd, openFeesUsd, closeFeesUsd, exitPrice };
  } catch {
    return null;
  }
}

/**
 * One-shot backfill (2026-09-09): reconstruct REAL pnl for live ledger rows
 * that were closed outside the engine (manual closes on MEXC / exchange-side
 * TP-SL) and currently read $0.00. Runs inside Convex so the deployment's
 * MEXC credentials are available; patches rows via patchLiveTradePnl.
 * Idempotent — rows already carrying pnlUsd are skipped.
 */
export const backfillLivePnlFromDeals = action({
  args: {},
  handler: async (ctx): Promise<{ scanned: number; patched: number; skipped: number; lines: string[] }> => {
    const trades: any[] = await ctx.runQuery(api.liveEngine.getLiveTradesRaw);
    const targets = trades.filter(
      (t: any) => t.status === "closed" && (t.pnlUsd === undefined || t.pnlUsd === null)
    );
    const lines: string[] = [];
    let patched = 0;
    let skipped = 0;
    for (const t of targets) {
      const closeSide = t.type === "LONG" ? 4 : 2;
      let rawDeals: Awaited<ReturnType<typeof fetchRecentDeals>> = [];
      try {
        rawDeals = await fetchRecentDeals(t.coin, Math.max(0, t.entryTime));
      } catch (e: any) {
        lines.push(`${t.coin}: deal fetch failed (${e?.message ?? "?"})`);
        skipped++;
        continue;
      }
      if (rawDeals.length === 0) {
        lines.push(
          `${t.coin}: no deals in window at all (entry ${new Date(t.entryTime).toISOString().slice(0, 16)} · side wanted ${closeSide})`
        );
        skipped++;
        continue;
      }
      const closeMatches = matchLiveDealVolume(rawDeals, {
        side: closeSide,
        entryTime: t.entryTime,
        volContracts: t.volContracts ?? 0,
      });
      if (!closeMatches.length) {
        const sides = [...new Set(rawDeals.map((d) => d.side))].sort().join(",");
        lines.push(
          `${t.coin}: ${rawDeals.length} fills but none belonged to this entry on side ${closeSide} (sides=[${sides}])`
        );
        skipped++;
        continue;
      }
      let pnl = 0;
      let fees = 0;
      let volPxVw = 0;
      let volSum = 0;
      for (const { deal, vol: take } of closeMatches) {
        const frac = deal.vol > 0 ? take / deal.vol : 1;
        pnl += deal.profit * frac;
        fees += deal.fee * frac;
        volPxVw += deal.price * take;
        volSum += take;
      }
      // ENTRY-leg fee (2026-09-22). The close walk is deliberately filtered to
      // the close side, so the entry commission has to be matched separately.
      // Missing entry fills are estimated rather than silently omitted.
      const openSide = dealSidesFor(t.type === "LONG" ? "LONG" : "SHORT").open;
      const openMatches = matchLiveDealVolume(rawDeals, {
        side: openSide,
        entryTime: t.entryTime,
        volContracts: t.volContracts ?? 0,
      });
      let openVol = 0;
      for (const { deal, vol: take } of openMatches) {
        const frac = deal.vol > 0 ? take / deal.vol : 1;
        fees += deal.fee * frac;
        openVol += take;
      }
      const missingOpenVol = Math.max(0, (t.volContracts ?? 0) - openVol);
      if (missingOpenVol > 0) {
        const px = t.entryPrice > 0 ? t.entryPrice : volPxVw / Math.max(volSum, Number.EPSILON);
        fees += missingOpenVol * px * LIVE_TAKER_FEE;
      }
      if (volSum <= 0) {
        lines.push(`${t.coin}: fill volume mismatch (${volSum} vs ${t.volContracts}) — skipped`);
        skipped++;
        continue;
      }
      const exitPrice = volPxVw / volSum;
      const slDist = Math.abs((t.entryPrice ?? 0) - (t.slPrice ?? 0));
      const notional = t.notionalUsd ?? volSum * exitPrice;
      const riskUsd = slDist > 0 ? notional * (slDist / (t.entryPrice || 1)) : notional * 0.02;
      const realizedR = riskUsd > 0 ? pnl / riskUsd : 0;
      await ctx.runMutation(api.liveEngine.patchLiveTradePnl, {
        id: t._id,
        exitPrice,
        pnlUsd: pnl,
        realizedR,
        feesUsd: fees,
      });
      patched++;
      lines.push(
        `${t.coin.padEnd(6)} ${t.type.padEnd(5)} pnl ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}  R=${realizedR.toFixed(2)}  exit≈${exitPrice.toFixed(4)} (${volSum} contracts)`
      );
    }
    return { scanned: targets.length, patched, skipped, lines };
  },
});

// ── Public helpers ──

export async function contractMeta(coin: string): Promise<ContractMeta> {
  const cached = metaCache.get(coin);
  if (cached && Date.now() - cached.at < META_TTL_MS) return cached.meta;
  const res = await fetch(`${MEXC_HOST}/api/v1/contract/detail?symbol=${toMexcSymbol(coin)}`);
  if (!res.ok) throw new Error(`contract detail HTTP ${res.status}`);
  const json: any = await res.json();
  const row = Array.isArray(json?.data) ? json.data[0] : json?.data;
  const rawUnit = Number(row?.priceUnit);
  const rawScale = Number(row?.priceScale);
  const meta: ContractMeta = {
    contractSize: Number(row?.contractSize ?? row?.contSize ?? 1) || 1,
    volScale: Number(row?.volScale ?? 0) || 0,
    minVol: Number(row?.minVol ?? 1) || 1,
    maxVol: Number(row?.maxVol ?? 10_000_000) || 10_000_000,
    volUnit: Number(row?.volUnit ?? 1) || 1,
    // Missing/zero maxLeverage → MEXC's global per-order cap (125).
    maxLeverage: Number(row?.maxLeverage) > 0 ? Number(row.maxLeverage) : 125,
    priceUnit:
      rawUnit > 0
        ? rawUnit
        : Number.isFinite(rawScale)
          ? Math.pow(10, -rawScale)
          : 0.01,
  };
  metaCache.set(coin, { meta, at: Date.now() });
  return meta;
}

/** USDT futures account assets — tolerant of field-name drift. */
async function fetchAssets(): Promise<{
  balanceUsd: number;
  walletBalanceUsd: number;
  currencies: string[];
}> {
  const data = (await privateRequest("GET", "/api/v1/private/account/assets")) ?? [];
  const rows: any[] = Array.isArray(data) ? data : [data];
  const usdt = rows.find(
    (r: any) => String(r?.currency ?? r?.coin ?? "").toUpperCase() === "USDT",
  );
  const num = (x: any) => (x == null || isNaN(Number(x)) ? 0 : Number(x));
  // Docs (get-all-account-assets): equity / cashBalance / availableBalance /
  // positionMargin — there is NO walletBalance field. Equity is the true
  // account value (available + margin + unrealized), the correct basis for
  // risk sizing; fall back to available + margin only if it's absent.
  const equity = usdt ? num(usdt.equity) : 0;
  const avail = usdt ? num(usdt.availableBalance) : 0;
  const margin = usdt ? num(usdt.positionMargin) : 0;
  const wallet = equity > 0 ? equity : avail + margin;
  const balance = wallet > 0 ? wallet : avail + margin;
  const currencies = rows
    .map((r: any) => String(r?.currency ?? ""))
    .filter(Boolean)
    .slice(0, 30);
  return { balanceUsd: balance, walletBalanceUsd: wallet, currencies };
}

/** Current open positions, mapped to a presence key: "SYMBOL_sideNum". */
// Exported (2026-09-20) for the R-lock exit pass (convex/rLockExit.ts), which
// needs the same exchange-truth position sizes before market-closing a rung.
export async function fetchOpenPositions(): Promise<
  Map<string, { vol: number; avgPrice: number; positionId: string | number | null }>
> {
  const data = (await privateRequest("GET", "/api/v1/private/position/open_positions")) ?? [];
  const rows: any[] = Array.isArray(data) ? data : [data];
  const map = new Map<string, { vol: number; avgPrice: number; positionId: string | number | null }>();
  for (const r of rows) {
    const symbol = String(r?.symbol ?? "");
    if (!symbol) continue;
    const vol = Number(r?.holdVol ?? r?.vol ?? r?.volume ?? r?.positionVol ?? 0);
    if (!(vol > 0)) continue;
    const sideNum = Number(r?.side ?? r?.positionType ?? 0);
    // Docs (get-open-positions): the average-fill fields are holdAvgPrice /
    // openAvgPrice (plus holdAvgPriceFullyScale). Keep the generic keys as a
    // tolerant fallback but read the real ones first — the entry-refinement
    // and PnL estimates depend on this being the exchange's actual fill.
    const avgPrice = Number(
      r?.holdAvgPrice ?? r?.openAvgPrice ?? r?.holdAvgPriceFullyScale ?? r?.avgPrice ?? r?.averagePrice ?? 0,
    );
    const positionId = r?.positionId ?? r?.id ?? null;
    map.set(`${symbol}_${sideNum}`, { vol, avgPrice, positionId });
    // Fallback key without side ONLY when the side field is ambiguous
    // (2026-09-24 live stop audit). The `_0` shadow used to be written for
    // EVERY row, so in a hedge-mode account it held whichever row was
    // processed last — and any consumer falling back to `${sym}_0` after
    // missing its own side's key could match the OPPOSITE side's position:
    // sizing a close from it, refining its entry from the wrong fill, or
    // anchoring this trade's TP/SL bracket to it. A known side now lands ONLY
    // under its exact key, so `${sym}_0` can never mean "the other side"; the
    // fallback keeps its original meaning (side field genuinely ambiguous).
    if (sideNum !== 1 && sideNum !== 2) map.set(`${symbol}_0`, { vol, avgPrice, positionId });
  }
  return map;
}

export function stopOrderMatchesPosition(row: any, positionId: string | number | null | undefined): boolean {
  if (positionId == null) return true;
  return String(row?.positionId ?? "") === String(positionId);
}

export async function inspectOpenStopOrders(
  coin: string,
  positionId?: string | number | null,
): Promise<{ rows: any[]; ambiguous: boolean; error?: string }> {
  try {
    const data: any = await privateRequest("GET", "/api/v1/private/stoporder/list/orders", {
      symbol: toMexcSymbol(coin),
      is_finished: 0,
      page_num: 1,
      page_size: 100,
    });
    const all: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.resultList)
        ? data.resultList
        : [];
    return {
      rows: all.filter(
        (row) => Number(row?.state) === 1 && stopOrderMatchesPosition(row, positionId),
      ),
      ambiguous: false,
    };
  } catch (e: any) {
    return { rows: [], ambiguous: !isDefinitiveMexcError(e), error: e?.message ?? String(e) };
  }
}

/** Return the first untriggered stop order for one exact position. */
export async function findOpenStopOrder(
  coin: string,
  positionId: string | number | null | undefined,
): Promise<any | null> {
  const inspected = await inspectOpenStopOrders(coin, positionId);
  return inspected.rows[0] ?? null;
}

export type LiveCloseSubmitResult = {
  sent: boolean;
  intentId?: string;
  orderId?: string;
  writeState: "recorded" | "already-closed" | "write-failed" | "not-claimed" | "submitted" | "pending";
  error?: string;
  ambiguous?: boolean;
  ledgerSubmitted: boolean;
};

async function settleCloseIntent(args: {
  ctx: any;
  trade: any;
  intentId: string;
  orderId?: string;
  reason: string;
  expectedExit: number;
  exitTime: number;
  fallbackPnl: number;
  fallbackR: number;
  fallbackFees: number;
}): Promise<LiveCloseSubmitResult> {
  const inspected = await inspectOrder(
    args.orderId,
    args.trade.coin,
    args.intentId,
    Number(args.trade.entryTime ?? Date.now()) - 60_000,
  );
  const order = inspected.order;
  const state = orderStateOf(order);
  if (state === 4 || state === 5) {
    await args.ctx.runMutation(api.liveEngine.markLiveCloseFailed, {
      id: args.trade._id,
      intentId: args.intentId,
      error: `MEXC close order ${state === 4 ? "cancelled" : "invalid"}`,
      definitive: true,
    }).catch(() => {});
    return {
      sent: true,
      intentId: args.intentId,
      orderId: args.orderId,
      writeState: "pending",
      error: "close order definitively rejected",
      ledgerSubmitted: true,
    };
  }

  let positions: Awaited<ReturnType<typeof fetchOpenPositions>> | null = null;
  let positionsOk = true;
  try {
    positions = await fetchOpenPositions();
  } catch {
    positionsOk = false;
  }
  const side: "LONG" | "SHORT" = args.trade.type === "LONG" ? "LONG" : "SHORT";
  const sym = toMexcSymbol(args.trade.coin);
  const position = positions ? matchPositionEntry(positions, sym, side === "LONG" ? 1 : 2) : null;
  const fill = orderFill(order);
  const requested = Number(args.trade.closeRequestedVol ?? args.trade.volContracts);
  const fullFill = !!fill && fill.vol + 1e-8 >= requested;
  const absentAfterSuccessfulFetch = positionsOk && !position;

  if (state === 3 && fill && (fullFill || absentAfterSuccessfulFetch)) {
    const recon = await reconstructClosedPnl({
      coin: args.trade.coin,
      type: args.trade.type,
      entryTime: args.trade.entryTime,
      entryPrice: args.trade.entryPrice,
      volContracts: requested,
      notionalUsd: args.trade.notionalUsd,
      slPrice: args.trade.slPrice,
    });
    const exitPrice = recon?.exitPrice ?? fill.price;
    const closeRatio = args.trade.volContracts > 0 ? Math.min(1, requested / args.trade.volContracts) : 1;
    const estimate = estimateExit({
      notionalUsd: (args.trade.notionalUsd ?? 0) * closeRatio,
      entryPrice: position?.avgPrice ?? args.trade.entryPrice,
      exitPrice,
      side,
      slPrice: args.trade.slPrice,
    });
    const writeState = await recordLiveCloseWrite(() =>
      args.ctx.runMutation(api.liveEngine.markLiveClosed, {
        id: args.trade._id,
        exitPrice,
        exitTime: args.exitTime,
        reason: args.reason,
        pnlUsd: recon?.pnlUsd ?? estimate.pnlUsd ?? args.fallbackPnl,
        realizedR: recon?.realizedR ?? estimate.realizedR ?? args.fallbackR,
        feesUsd: recon?.feesUsd ?? estimate.fees ?? args.fallbackFees,
        exitOrderId: args.orderId,
        closeIntentId: args.intentId,
      }),
    );
    return { sent: true, intentId: args.intentId, orderId: args.orderId, writeState, ledgerSubmitted: true };
  }

  // A lost order response can still be recoverable from deal history after the
  // position disappeared. Never mark the row closed without a fill/position
  // observation.
  if (absentAfterSuccessfulFetch && state !== 1 && state !== 2) {
    const recon = await reconstructClosedPnl({
      coin: args.trade.coin,
      type: args.trade.type,
      entryTime: args.trade.entryTime,
      entryPrice: args.trade.entryPrice,
      volContracts: requested,
      notionalUsd: args.trade.notionalUsd,
      slPrice: args.trade.slPrice,
    });
    if (recon) {
      const writeState = await recordLiveCloseWrite(() =>
        args.ctx.runMutation(api.liveEngine.markLiveClosed, {
          id: args.trade._id,
          exitPrice: recon.exitPrice,
          exitTime: args.exitTime,
          reason: args.reason,
          pnlUsd: recon.pnlUsd,
          realizedR: recon.realizedR,
          feesUsd: recon.feesUsd,
          exitOrderId: args.orderId,
          closeIntentId: args.intentId,
        }),
      );
      return { sent: true, intentId: args.intentId, orderId: args.orderId, writeState, ledgerSubmitted: true };
    }
  }

  return {
    sent: true,
    intentId: args.intentId,
    orderId: args.orderId,
    writeState: "submitted",
    error: inspected.ambiguous ? inspected.error : "close accepted; fill not confirmed yet",
    ambiguous: inspected.ambiguous,
    ledgerSubmitted: true,
  };
}

/** Reconcile all active close intents before a new close may be considered. */
export async function reconcileLiveCloseIntents(ctx: any): Promise<{
  checked: number;
  settled: number;
  pending: number;
  failed: number;
  results: string[];
}> {
  const trades: any[] = await ctx.runQuery(api.liveEngine.getLiveOpenTrades);
  const active = trades.filter((t: any) =>
    ["pending", "submitted", "unknown", "settling"].includes(String(t.closeIntentStatus)),
  );
  const summary = { checked: active.length, settled: 0, pending: 0, failed: 0, results: [] as string[] };
  for (const trade of active) {
    const result = await settleCloseIntent({
      ctx,
      trade,
      intentId: trade.closeIntentId,
      orderId: trade.exitOrderId,
      reason: trade.closeReason ?? "Close reconciliation",
      expectedExit: trade.closeExpectedPrice ?? trade.entryPrice,
      exitTime: trade.closeExpectedExitTime ?? Date.now(),
      fallbackPnl: trade.closePnlUsd ?? 0,
      fallbackR: trade.closeRealizedR ?? 0,
      fallbackFees: trade.closeFeesUsd ?? 0,
    });
    if (result.writeState === "recorded") summary.settled++;
    else if (result.writeState === "pending" && result.error?.includes("rejected")) summary.failed++;
    else summary.pending++;
    if (result.error) summary.results.push(`${trade.coin}: close intent ${result.writeState}${result.error ? ` — ${result.error}` : ""}`);
  }
  return summary;
}

/**
 * The only live market-close path. Claiming the intent is a database fence:
 * overlapping R-lock, settlement, and manual-close workers cannot both submit
 * an order for the same ledger row. The order is then acknowledged separately
 * from settlement, so a lost response or failed ledger write remains
 * reconciliable instead of becoming a retry that can open the opposite side.
 */
export async function submitLiveMarketClose(args: {
  ctx: any;
  trade: any;
  symbol: string;
  side: "LONG" | "SHORT";
  closeVol: number;
  reason: string;
  expectedExit: number;
  exitTime: number;
  pnlUsd: number;
  realizedR: number;
  feesUsd: number;
}): Promise<LiveCloseSubmitResult> {
  const claim: any = await args.ctx.runMutation(api.liveEngine.claimLiveClose, {
    id: args.trade._id,
    reason: args.reason,
    requestedVol: args.closeVol,
    expectedPrice: args.expectedExit,
    exitTime: args.exitTime,
    pnlUsd: args.pnlUsd,
    realizedR: args.realizedR,
    feesUsd: args.feesUsd,
  });
  if (!claim?.claimed) {
    return {
      sent: false,
      intentId: claim?.intentId,
      writeState: "not-claimed",
      error: claim?.reason ?? "close-not-claimed",
      ledgerSubmitted: false,
    };
  }

  let closeRes: any;
  try {
    closeRes = await privateRequest("POST", "/api/v1/private/order/create", {
      symbol: args.symbol,
      price: 0,
      vol: args.closeVol,
      side: args.side === "LONG" ? 4 : 2,
      type: 5,
      openType: 1,
      // Stable across retries and recovery; MEXC can use it to collapse a
      // duplicate request even when our first HTTP response was lost.
      externalOid: claim.intentId,
    });
  } catch (e: any) {
    const definitive = isDefinitiveMexcError(e);
    await args.ctx
      .runMutation(api.liveEngine.markLiveCloseFailed, {
        id: args.trade._id,
        intentId: claim.intentId,
        error: e?.message ?? String(e),
        definitive,
      })
      .catch(() => {});
    return {
      sent: false,
      intentId: claim.intentId,
      writeState: "not-claimed",
      error: e?.message ?? String(e),
      ambiguous: !definitive,
      ledgerSubmitted: false,
    };
  }

  const orderId = String(closeRes?.orderId ?? "") || undefined;
  let ledgerSubmitted = true;
  try {
    const ack: any = await args.ctx.runMutation(api.liveEngine.markLiveCloseSubmitted, {
      id: args.trade._id,
      intentId: claim.intentId,
      orderId,
    });
    ledgerSubmitted = ack?.ok === true;
  } catch {
    ledgerSubmitted = false;
  }

  if (!ledgerSubmitted) {
    return {
      sent: true,
      intentId: claim.intentId,
      orderId,
      writeState: "pending",
      error: "close order accepted but ledger acknowledgement is pending",
      ambiguous: true,
      ledgerSubmitted: false,
    };
  }

  // A market response is not a fill. Settle only from an acknowledged filled
  // order or a successful exchange-side absence/reconstruction; otherwise the
  // submitted intent remains fenced for the next reconciliation pass.
  const settled = await settleCloseIntent({
    ctx: args.ctx,
    trade: { ...args.trade, closeRequestedVol: args.closeVol },
    intentId: claim.intentId,
    orderId,
    reason: args.reason,
    expectedExit: args.expectedExit,
    exitTime: args.exitTime,
    fallbackPnl: args.pnlUsd,
    fallbackR: args.realizedR,
    fallbackFees: args.feesUsd,
  });
  return settled;
}

// ── Protective-bracket helpers (post-fill TP/SL by position) ──

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Round a stop/TP price onto the contract's tick (MEXC rejects off-tick
 *  stop prices with 5003 "The price of stop-limit order error"). */
function roundPrice(px: number, unit: number): number {
  if (!(unit > 0)) return px;
  const f = Math.round(1 / unit);
  return Math.round(px * f) / f;
}

/**
 * Attach the exchange-side TP/SL bracket to an OPEN position via the
 * dedicated by-position endpoint (/api/v1/private/stoporder/place). Market
 * TP/SL types (0) — no limit order prices needed; lossTrend/profitTrend 1 =
 * latest-price triggers. Failure is non-fatal: the caller falls back to a
 * monitor-managed entry.
 */
export async function attachBracket(args: {
  pair: string;
  positionId: string | number | null;
  vol: number;
  slPrice: number;
  tpPrice: number;
  priceUnit: number;
}): Promise<{ ok: boolean; error?: string; ambiguous?: boolean; slPrice?: number; tpPrice?: number }> {
  if (args.positionId == null) {
    return { ok: false, error: "no positionId on position row", ambiguous: false };
  }
  const slPrice = roundPrice(args.slPrice, args.priceUnit);
  const tpPrice = roundPrice(args.tpPrice, args.priceUnit);
  // Adopt an already-resting bracket before POSTing a second one. The ledger
  // claim is still authoritative, but this exchange-side preflight closes the
  // duplicate-attachment window for legacy callers that predate the claim.
  const existing = await inspectOpenStopOrders(args.pair, args.positionId);
  if (existing.ambiguous) {
    return { ok: false, error: existing.error ?? "stop-order query unresolved", ambiguous: true };
  }
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const existingSl = Number(row?.stopLossPrice ?? row?.stopLoss ?? row?.slPrice);
    const existingTp = Number(row?.takeProfitPrice ?? row?.takeProfit ?? row?.tpPrice);
    return {
      ok: true,
      slPrice: existingSl > 0 ? existingSl : slPrice,
      tpPrice: existingTp > 0 ? existingTp : tpPrice,
    };
  }
  try {
    await privateRequest("POST", "/api/v1/private/stoporder/place", {
      positionId: args.positionId,
      vol: args.vol,
      lossTrend: 1,
      profitTrend: 1,
      priceProtect: 0,
      stopLossPrice: slPrice,
      takeProfitPrice: tpPrice,
    });
    return { ok: true, slPrice, tpPrice };
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message ?? String(e),
      ambiguous: !isDefinitiveMexcError(e),
    };
  }
}

/**
 * Poll open positions for OUR just-filled entry — matched SIDE-AWARE on exact
 * map keys (2026-09-24 stop audit, matchPositionEntry). The old match was
 * "first key whose string starts with the symbol", which could hand the
 * bracket attach the OPPOSITE side's row (or its `${sym}_0` shadow) in a
 * hedge-mode account — i.e. anchor another trade's TP/SL to the wrong
 * position. The caller verified no open position existed on the coin before
 * ordering, so the side-matched row is this fill. Gives the bracket the
 * exchange's actual average fill + positionId. Returns null if the row hasn't
 * appeared within the poll window (~2.4s) — the caller then records a
 * monitor-managed entry.
 */
async function findNewPosition(
  pair: string,
  sideNum: 1 | 2,
): Promise<{ vol: number; avgPrice: number; positionId: string | number | null } | null> {
  const sym = toMexcSymbol(pair);
  for (let i = 0; i < 8; i++) {
    const map = await fetchOpenPositions();
    const hit = matchPositionEntry(map, sym, sideNum);
    if (hit) return hit;
    if (i < 7) await sleep(300);
  }
  return null;
}

function entryGeometry(
  side: "LONG" | "SHORT",
  fillPrice: number,
  intent: any,
): { slPrice: number; tpPrice: number; riskPx: number } {
  const sideSign = side === "LONG" ? 1 : -1;
  const provisionalEntry = Number(intent?.entryPrice) || fillPrice;
  const provisionalSl = Number(intent?.slPrice);
  const provisionalTp = Number(intent?.tpPrice);
  const slDistance =
    Number.isFinite(provisionalSl) && provisionalSl > 0
      ? Math.abs(provisionalSl - provisionalEntry)
      : 0;
  const tpDistance =
    Number.isFinite(provisionalTp) && provisionalTp > 0
      ? Math.abs(provisionalTp - provisionalEntry)
      : slDistance;
  const maxR = Number(intent?.trailMaxR);
  const targetDistance =
    Number(intent?.trailStartR) > 0 && Number.isFinite(maxR) && maxR > 0
      ? slDistance * maxR
      : tpDistance;
  return {
    slPrice: fillPrice - sideSign * slDistance,
    tpPrice: fillPrice + sideSign * targetDistance,
    riskPx: slDistance,
  };
}

function orderFill(order: any): { price: number; vol: number; positionId?: string | number } | null {
  const price = Number(order?.dealAvgPrice ?? order?.avgPrice ?? order?.price);
  const vol = Number(order?.dealVol ?? order?.filledVol ?? order?.vol);
  if (!(price > 0) || !(vol > 0)) return null;
  const positionId = order?.positionId ?? undefined;
  return { price, vol, ...(positionId != null ? { positionId } : {}) };
}

/**
 * Fence every bracket attachment through one claim and one acknowledged ledger
 * write. An existing MEXC stop is adopted before POSTing anything; an ambiguous
 * stop query or ambiguous placement remains `unknown` and therefore blocks a
 * duplicate placement on the next pass.
 */
async function ensureLiveBracket(args: {
  ctx: any;
  trade: any;
  position: { vol: number; positionId: string | number | null; avgPrice: number };
}): Promise<{ state: "attached" | "pending" | "failed" | "unmanaged"; detail?: string }> {
  const { ctx, trade, position } = args;
  if (trade.exchangeStop === true || trade.bracketIntentStatus === "attached") {
    return { state: "attached" };
  }
  if (position.positionId == null) {
    return { state: "unmanaged", detail: "positionId unavailable" };
  }

  const stops = await inspectOpenStopOrders(trade.coin, position.positionId);
  if (stops.ambiguous) {
    return { state: "pending", detail: `stop-order query unresolved: ${stops.error ?? "exchange error"}` };
  }
  const existing = stops.rows[0];
  let intentId = String(trade.bracketIntentId ?? "");
  if (existing) {
    if (!intentId) {
      const claim: any = await ctx.runMutation(api.liveEngine.claimLiveBracket, { id: trade._id });
      if (!claim?.claimed) return { state: "pending", detail: claim?.reason ?? "bracket claim pending" };
      intentId = claim.intentId;
    }
    const slPrice = Number(existing.stopLossPrice ?? existing.stopLoss ?? existing.slPrice);
    const tpPrice = Number(existing.takeProfitPrice ?? existing.takeProfit ?? existing.tpPrice);
    if (!(slPrice > 0) || !(tpPrice > 0)) {
      return { state: "pending", detail: "open stop order found without readable levels" };
    }
    const ack: any = await ctx.runMutation(api.liveEngine.markLiveBracketAttached, {
      id: trade._id,
      intentId,
      slPrice,
      tpPrice,
      positionId: position.positionId,
    });
    return ack?.ok
      ? { state: "attached", detail: "adopted existing exchange bracket" }
      : { state: "pending", detail: ack?.reason ?? "existing bracket ledger write pending" };
  }

  if (["pending", "submitted", "unknown"].includes(String(trade.bracketIntentStatus))) {
    return { state: "pending", detail: "earlier bracket request not resolved" };
  }

  const claim: any = await ctx.runMutation(api.liveEngine.claimLiveBracket, { id: trade._id });
  if (!claim?.claimed) return { state: "pending", detail: claim?.reason ?? "bracket claim pending" };
  intentId = claim.intentId;
  try {
    const meta = await contractMeta(trade.coin);
    const closeVol = position.vol > 0 ? Math.min(trade.volContracts, position.vol) : trade.volContracts;
    const attach = await attachBracket({
      pair: trade.coin,
      positionId: position.positionId,
      vol: closeVol,
      slPrice: trade.slPrice,
      tpPrice: trade.tpPrice,
      priceUnit: meta.priceUnit,
    });
    if (!attach.ok || attach.slPrice == null || attach.tpPrice == null) {
      await ctx.runMutation(api.liveEngine.markLiveBracketFailed, {
        id: trade._id,
        intentId,
        error: attach.error ?? "bracket placement failed",
        definitive: attach.ambiguous !== true,
      });
      return { state: attach.ambiguous ? "pending" : "failed", detail: attach.error };
    }
    const ack: any = await ctx.runMutation(api.liveEngine.markLiveBracketAttached, {
      id: trade._id,
      intentId,
      slPrice: attach.slPrice,
      tpPrice: attach.tpPrice,
      positionId: position.positionId,
    });
    return ack?.ok
      ? { state: "attached" }
      : { state: "pending", detail: ack?.reason ?? "accepted bracket not acknowledged in ledger" };
  } catch (e: any) {
    const definitive = isDefinitiveMexcError(e);
    await ctx.runMutation(api.liveEngine.markLiveBracketFailed, {
      id: trade._id,
      intentId,
      error: e?.message ?? String(e),
      definitive,
    });
    return { state: definitive ? "failed" : "pending", detail: e?.message ?? String(e) };
  }
}

/**
 * Resolve durable entry intents against MEXC before any new entry is allowed to
 * use the pair. This is deliberately a separate pass: an exchange order can be
 * filled even when its HTTP response or the following ledger write was lost.
 */
export async function reconcilePendingLiveEntries(ctx: any): Promise<{
  checked: number;
  opened: number;
  pending: number;
  failed: number;
  unmanaged: number;
  results: string[];
}> {
  const pending: any[] = await ctx.runQuery(api.liveEngine.getLivePendingEntries);
  const summary = { checked: pending.length, opened: 0, pending: 0, failed: 0, unmanaged: 0, results: [] as string[] };
  if (pending.length === 0) return summary;

  let positions: Awaited<ReturnType<typeof fetchOpenPositions>> | null = null;
  try {
    positions = await fetchOpenPositions();
  } catch (e: any) {
    summary.results.push(`entry reconciliation: open positions unavailable — ${e?.message ?? e}`);
  }

  for (const intent of pending) {
    const side: "LONG" | "SHORT" = intent.type === "LONG" ? "LONG" : "SHORT";
    const sideNum = side === "LONG" ? 1 : 2;
    const sym = toMexcSymbol(intent.coin);
    const pos = positions ? matchPositionEntry(positions, sym, sideNum) : null;
    const inspected = await inspectOrder(
      intent.orderId,
      intent.coin,
      String(intent.externalOid ?? intent.entryIntentId ?? ""),
      Number(intent.entryTime ?? Date.now()) - 60_000,
    );
    const order = inspected.order;
    const state = orderStateOf(order);
    const fill = orderFill(order);

    if (state === 4 || state === 5) {
      await ctx.runMutation(api.liveEngine.markLiveEntryIntentError, {
        id: intent._id,
        error: `MEXC order ${state === 4 ? "cancelled" : "invalid"}`,
        definitive: true,
      }).catch(() => {});
      summary.failed++;
      summary.results.push(`${intent.coin}: entry intent definitively ${state === 4 ? "cancelled" : "invalid"}`);
      continue;
    }

    if (state === 1 || state === 2) {
      if (intent.entryIntentStatus !== "submitted" || intent.orderId !== (order?.orderId ?? intent.orderId)) {
        await ctx.runMutation(api.liveEngine.markLiveEntrySubmitted, {
          id: intent._id,
          orderId: order?.orderId != null ? String(order.orderId) : undefined,
        }).catch(() => {});
      }
      summary.pending++;
      summary.results.push(`${intent.coin}: entry order still ${state === 1 ? "pending" : "unfilled"} — retry fenced`);
      continue;
    }

    // A filled order is authoritative even if the position has already been
    // closed between polls. Recording the open transition first preserves the
    // intent identity; the normal exit reconciler will settle it if absent.
    if (state === 3 || pos || fill) {
      const fillPrice = pos?.avgPrice && pos.avgPrice > 0 ? pos.avgPrice : fill?.price;
      if (typeof fillPrice !== "number" || !Number.isFinite(fillPrice) || fillPrice <= 0) {
        summary.pending++;
        summary.results.push(`${intent.coin}: filled entry has no readable average price yet`);
        continue;
      }
      const geometry = entryGeometry(side, fillPrice, intent);
      const meta = await contractMeta(intent.coin).catch(() => null);
      const vol = pos?.vol && pos.vol > 0 ? pos.vol : fill?.vol ?? intent.volContracts;
      const notionalUsd = meta
        ? vol * meta.contractSize * fillPrice
        : intent.notionalUsd;
      const marginUsd = notionalUsd / Math.max(1, intent.leverage);
      const positionId = pos?.positionId ?? fill?.positionId;
      const rec: any = await ctx.runMutation(api.liveEngine.recordLiveEntry, {
        intentId: intent._id,
        coin: intent.coin,
        type: side,
        entryTime: intent.entryTime,
        signalTime: intent.signalTime,
        signalPrice: intent.signalPrice,
        entryPrice: fillPrice,
        slPrice: roundPrice(geometry.slPrice, meta?.priceUnit ?? 0),
        tpPrice: roundPrice(geometry.tpPrice, meta?.priceUnit ?? 0),
        trailStartR: intent.trailStartR,
        trailStepR: intent.trailStepR,
        trailMaxR: intent.trailMaxR,
        riskPx: geometry.riskPx,
        rLockAnchorPrice: fillPrice,
        volContracts: vol,
        notionalUsd,
        marginUsd,
        leverage: intent.leverage,
        orderId: order?.orderId != null ? String(order.orderId) : intent.orderId,
        externalOid: intent.externalOid,
        positionId,
        exchangeStop: false,
      });
      if (!rec?.inserted && rec?.reason !== "already-open") {
        summary.pending++;
        summary.results.push(`${intent.coin}: filled entry could not be recorded (${rec?.reason ?? "unknown"})`);
        continue;
      }
      summary.opened++;
      if (pos && pos.positionId != null) {
        const bracket = await ensureLiveBracket({
          ctx,
          trade: {
            ...intent,
            ...rec,
            _id: intent._id,
            status: "open",
            slPrice: roundPrice(geometry.slPrice, meta?.priceUnit ?? 0),
            tpPrice: roundPrice(geometry.tpPrice, meta?.priceUnit ?? 0),
            volContracts: vol,
            bracketIntentStatus: intent.bracketIntentStatus,
            bracketIntentId: intent.bracketIntentId,
          },
          position: pos,
        });
        if (bracket.state === "unmanaged") summary.unmanaged++;
        if (bracket.state === "pending") summary.pending++;
        if (bracket.detail) summary.results.push(`${intent.coin}: bracket ${bracket.state}${bracket.detail ? ` — ${bracket.detail}` : ""}`);
      } else {
        summary.unmanaged++;
        summary.results.push(`${intent.coin}: filled but position is not visible; awaiting position/brackets`);
      }
      continue;
    }

    // No order and no position is not proof of rejection. Keep the intent
    // fenced and let the next pass repeat the history/position lookup.
    if (inspected.ambiguous || state == null) {
      await ctx.runMutation(api.liveEngine.markLiveEntryIntentError, {
        id: intent._id,
        error: inspected.error ?? "entry order not found; exchange result unresolved",
        definitive: false,
      }).catch(() => {});
      summary.pending++;
      summary.results.push(`${intent.coin}: entry intent unresolved — retry fenced pending exchange evidence`);
    }
  }
  return summary;
}

function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

function fmtUsd(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

// ── Probe (Test connection) ──

export const probeLiveConnection = action({
  args: {},
  handler: async (ctx) => {
    try {
      const account: any = await ctx.runMutation(api.liveEngine.ensureLiveAccount, {});
      if (!creds()) {
        await ctx.runMutation(api.liveEngine.setLiveMeta, {
          lastProbeAt: Date.now(),
          lastProbeOk: false,
          lastProbeDetail: "MEXC_API_KEY / MEXC_API_SECRET not configured on this deployment",
        });
        return {
          ok: false,
          configured: false,
          detail: "API keys missing — set MEXC_API_KEY and MEXC_API_SECRET, then Test connection again.",
        };
      }
      const [assets, positions] = await Promise.all([fetchAssets(), fetchOpenPositions()]);
      // Count unique symbols (each row is stored under two keys: `SYM_side`
      // plus the `SYM_0` fallback — a raw .size would double-count).
      const openCount = new Set([...positions.keys()].map((k) => k.replace(/_\d+$/, ""))).size;
      const detail =
        `USDT balance ${fmtUsd(assets.balanceUsd)} · wallet ${fmtUsd(assets.walletBalanceUsd)} · ` +
        `${openCount} open position row(s) · assets: ${assets.currencies.slice(0, 8).join(", ") || "none"}`;
      await ctx.runMutation(api.liveEngine.setLiveMeta, {
        lastProbeAt: Date.now(),
        lastProbeOk: true,
        lastProbeDetail: detail,
        balanceUsd: assets.balanceUsd,
        walletBalanceUsd: assets.walletBalanceUsd,
      });
      return {
        ok: true,
        configured: true,
        balanceUsd: assets.balanceUsd,
        walletBalanceUsd: assets.walletBalanceUsd,
        positions: openCount,
        detail,
        account: { enabled: !!account.enabled, leverage: account.leverage, riskPct: account.riskPct },
      };
    } catch (e: any) {
      await ctx.runMutation(api.liveEngine.setLiveMeta, {
        lastProbeAt: Date.now(),
        lastProbeOk: false,
        lastProbeDetail: e?.message ?? "Unknown error",
      }).catch(() => {});
      return {
        ok: false,
        configured: !!creds(),
        detail: e?.message ?? "Unknown connection error",
      };
    }
  },
});

// ── Per-pair scan (parity with strategyEngine.processPair) ──

async function processPairLive(
  ctx: any,
  pair: string,
  metrics: any,
  cfg: any,
  account: any,
  balanceUsd: number,
  now: number,
  openCoinSet: Set<string>,
  recentTimes: Map<string, number>,
  pendingSignals: Map<string, PendingSignal>, // chase-guard anchors (shared per tick)
  // Shared per-tick exposure state. `used/max` is the position-count cap;
  // `netBeta/betaCap` is the factor-exposure cap (2026-09-23) — the SIGNED sum
  // of admitted positions' BTC beta, so a hedged book may hold more positions
  // than a one-sided one at the same correlated exposure. `betaCap <= 0`
  // disables it and no beta is even measured (zero extra I/O).
  cap: { max: number; used: number; betaCap?: number; netBeta?: number },
  errors: {
    count: number;
    messages: string[];
    log: { time: number; pair: string; message: string }[];
  },
  advisorMap: Record<string, any> | null, // HTF advisor verdicts (shared per tick, fails open)
  advisor1hMap?: Record<string, any> | null, // 1H advisor verdicts (2026-09-12, optional layer)
  btcRegime?: BtcRegime, // BTC 4h regime verdict (layer2-v3, computed once per tick; undefined = fail-open)
  // BTC's own closed 15m closes for the beta regression — fetched ONCE per
  // tick and shared by every pair. Empty/omitted when the cap is off, in which
  // case no beta is measured and the gate is a no-op.
  btcCloses?: readonly { openTime: number; close: number }[],
  // Shared per-tick UBI reading (2026-09-23, shadow-only — ubiCache.ts).
  ubiState?: UniverseShadowTick | null,
  // Shared per-tick 4h LSI reading (2026-09-24, shadow-only — src/lib/lockstep.ts).
  lsiState?: LockstepState | null,
  // Shared per-tick 3h LSI candidate reading (shadow-only).
  lsi3hState?: LockstepState | null,
): Promise<{ pair: string; result: string; entered: boolean; pending?: boolean }> {
  try {
    // Cooldown (1h per pair since last live entry on this coin).
    const lastTime = recentTimes.get(pair);
    if (lastTime && now - lastTime < COOLDOWN_MS) {
      const left = Math.round((COOLDOWN_MS - (now - lastTime)) / 60_000);
      return { pair, result: `${pair}: cooldown (${left}m left)`, entered: false };
    }

    // Blocklist BEFORE the kline fetch (parity with paper's free pre-check):
    // a live-only restriction list must not pay for its blocked pairs' 15m
    // candles (~2,000 MEXC calls/day saved at a 21-coin list).
    if ((cfg.blocklist ?? []).includes(pair)) {
      return { pair, result: `${pair}: blocked — on config blocklist`, entered: false };
    }

    // Fetch 15m candles for EMA scoring (identical to paper Layer 2).
    const klines = await fetchKlines(pair, "15m", EMA_KLINE_BARS);
    if (!klines || klines.length < EMA_MIN_BARS) {
      return { pair, result: `${pair}: skip (only ${klines?.length ?? 0}/${EMA_MIN_BARS} candles)`, entered: false };
    }
    // CANDLE INTEGRITY (audit fix 2026-09-11): fail CLOSED on partial/gappy
    // or impossible candle data before any signal math or a real order.
    const integrity = validateKlines(klines, { intervalMs: 15 * 60_000, minBars: EMA_MIN_BARS, now });
    if (!integrity.ok) {
      return { pair, result: `${pair}: skip — bad candle data (${integrity.reason})`, entered: false };
    }
    const closes = klines.map((k: any) => k.close);

    // Deterministic signal key = newest CLOSED 15m bar (same rule as paper).
    const signalBarTime = resolveSignalBarTime(klines);
    if (signalBarTime == null) {
      return { pair, result: `${pair}: skip (no valid closed signal bar)`, entered: false };
    }
    const entrySession = sessionOf(signalBarTime);

    const signal = computeLayer2Signal(
      closes,
      metrics.imbalance,
      metrics.flowBias,
      resolveFundingRate(metrics.fundingRate, metrics.fundingValid),
      metrics.atrPct,
      metrics.candleRangePct,
      metrics.spreadPct,
      metrics.vol24h,
      cfg,
    );
    if (!signal.side) {
      return {
        pair,
        result: `${pair}: no signal (L:${signal.longScore.toFixed(1)} S:${signal.shortScore.toFixed(1)})${signal.stretchBlocked ? " · EMA-stretch veto" : ""}${signal.trendBlocked ? " · trend-gate veto" : ""}`,
        entered: false,
      };
    }

    // H4/UBI/LSI shadow context is recorded on entries and never gates them.
    const h4Shadow = await getH4ShadowCached(ctx, pair);
    const shadowRsi7 = rsi7FromCloses(closes);
    const shadowPullback =
      extAtrApprox(signal.side, closes[closes.length - 1] ?? 0, signal.emaSlow, metrics.atrPct) <
      PULLBACK_EXT_ATR;
    const shadow = evalShadowTags({ h4: h4Shadow, rsi7: shadowRsi7, pullback: shadowPullback });
    // Optional UBI shadow tag.
    const ubiTags = ubiShadowTags(
      ubiState?.value != null
        ? { value: ubiState.value, pairs: ubiState.pairs ?? 0, computedAt: ubiState.computedAt }
        : null,
      signal.side,
    );
    // LSI lockstep tag (2026-09-24, SHADOW-ONLY — src/lib/lockstep.ts):
    // taken while the universe's 15m returns moved as one block. Never blocks.
    // The reading arrives either as its own argument (lsiState) or attached to
    // the tick's UBI object (ubiCache.getUbiCached carries the LSI half so one
    // call per tick serves both indicators). Take whichever is present.
    const lsi: LockstepState | null =
      lsiState ?? (ubiState as { lsi?: LockstepState | null } | null | undefined)?.lsi ?? null;
    const lsi3h: LockstepState | null = universeLsi3h(lsi3hState, ubiState);
    const lsiTags = lockstepShadowTags(lsi, signal.side);
    const lsi3hTags = lockstep3hShadowTags(lsi3h, signal.side);
    const shadowFields = {
      shadowTags: [...shadow.tags, ...ubiTags, ...lsiTags, ...lsi3hTags],
      // null readings stay absent — a missing reading is never rendered as zero.
      ...(shadow.h4RangePct != null ? { shadowH4RangePct: shadow.h4RangePct } : {}),
      ...(shadow.h4VolLog2 != null ? { shadowH4VolLog2: shadow.h4VolLog2 } : {}),
      ...(shadow.rsi7 != null ? { shadowRsi7: shadow.rsi7 } : {}),
      ...(ubiState?.value != null ? { ubiAtDecision: ubiState.value } : {}),
      ...(lsi ? { lockstepAtDecision: lsi.value } : {}),
      ...(lsi3h ? { lockstep3hAtDecision: lsi3h.value, lockstep3hComputedAt: lsi3h.computedAt } : {}),
    };
    // ── H4 QUALITY GATES (2026-09-23, PAPER + LIVE — user decision: "keep
    // all the gates run for now, wire it in the live also; monitor at every
    // journaling") ─────────────────────────────────────────────────────────
    // Same four gates as the paper book, same code path (h4GateBlocks), same
    // lab-measured defaults via resolveConfig. Placed AFTER the shadow
    // context is computed (reuses h4Shadow/shadowRsi7 — no extra reads) and
    // BEFORE the ticker fetch, so a blocked candidate skips that MEXC call
    // exactly like every other veto here. Missing readings fail open.
    {
      const h4GateBlock = h4GateBlocks({
        h4: h4Shadow,
        extAtr: extAtrApprox(signal.side, closes[closes.length - 1] ?? 0, signal.emaSlow, metrics.atrPct),
        rsi7: shadowRsi7,
        side: signal.side,
        cfg: {
          h4VolClimaxBlock: cfg.h4VolClimaxBlock,
          h4PullbackBigBlock: cfg.h4PullbackBigBlock,
          h4PullbackDeadBlock: cfg.h4PullbackDeadBlock,
          rsiHeatMax: cfg.rsiHeatMax,
        },
      });
      if (h4GateBlock) {
        return {
          pair,
          result: `${pair}: ${signal.side} blocked — ${h4GateBlock}`,
          entered: false,
        };
      }
    }
    if (signal.side === "LONG" && !cfg.allowLong) {
      return { pair, result: `${pair}: no LONG entry — long side disabled (manual switch)`, entered: false };
    }
    if (signal.side === "SHORT" && !cfg.allowShort) {
      return { pair, result: `${pair}: no SHORT entry — short side disabled (manual switch)`, entered: false };
    }
    const allowedSessions = signal.side === "LONG" ? cfg.longSessions : cfg.shortSessions;
    if (allowedSessions.length > 0 && !allowedSessions.includes(entrySession)) {
      return { pair, result: `${pair}: no ${signal.side} entry — ${entrySession} session blocked (manual session filter)`, entered: false };
    }
    // HTF ADVISOR (2026-09-08, live): the same 4H divergence / volume-
    // exhaustion veto layer as paper, enforced from the SHARED advisorTicks
    // doc (the advisor cron computes votes once per 4H bar for all books).
    // Per-side thresholds come from the LIVE config row — SHORT blocks on
    // any single flag (replay: every flagged short lost), LONG needs the
    // exhaustion confluence. advisorVetoFor fails open on missing/stale
    // rows. Runs BEFORE the ticker fetch so a vetoed candidate skips that
    // MEXC call.
    if (cfg.advisorEnabled) {
      const sideThreshold =
        signal.side === "LONG" ? cfg.advisorLongThreshold : cfg.advisorShortThreshold;
      // Advisor mode (2026-09-09): "pair" = the pair's own 4H verdict,
      // "btc" = BTC's verdict alone, "both" = either blocks — the combo
      // mode shipped on both books after the Sep 2-8 replay (804t · WR
      // 58.5% · +579.7R vs 484.1R at the same 36.3R drawdown). BTC's row
      // is keyed "BTC" in the shared advisorTicks doc.
      const sideState = advisorVetoForMode(
        advisorMap?.[pair],
        advisorMap?.BTC,
        signal.side,
        sideThreshold,
        (cfg as any).advisorMode ?? "both",
      );
      if (sideState.status === "veto") {
        return {
          pair,
          result: `${pair}: ${signal.side} blocked — HTF advisor veto (${sideState.source === "btc" ? "BTC " : sideState.source === "pair+btc" ? "pair+BTC " : ""}${sideState.votes}/${sideThreshold} signals: ${sideState.reasons.join("; ")})`,
          entered: false,
        };
      }
    }
    // 1H ADVISOR (2026-09-12): mirror of paper — same detector on 1H bars,
    // own per-side thresholds (advisor1hLongThreshold / advisor1hShort-
    // Threshold, falling back to the shared advisor thresholds), own INPUT
    // MODE override (advisor1hMode, unset = the shared advisorMode), fails
    // open on a stale/missing doc. Sits right after the 4H veto so a
    // 1H-vetoed candidate also skips the ticker fetch.
    if ((cfg as any).advisor1hEnabled) {
      const sideThreshold1h =
        signal.side === "LONG"
          ? ((cfg as any).advisor1hLongThreshold ?? cfg.advisorLongThreshold)
          : ((cfg as any).advisor1hShortThreshold ?? cfg.advisorShortThreshold);
      const sideState1h = advisorVetoForMode(
        advisor1hMap?.[pair],
        advisor1hMap?.BTC,
        signal.side,
        sideThreshold1h,
        (cfg as any).advisor1hMode ?? (cfg as any).advisorMode ?? "both",
      );
      if (sideState1h.status === "veto") {
        return {
          pair,
          result: `${pair}: ${signal.side} blocked — 1H advisor veto (${sideState1h.source === "btc" ? "BTC " : sideState1h.source === "pair+btc" ? "pair+BTC " : ""}${sideState1h.votes}/${sideThreshold1h} signals: ${sideState1h.reasons.join("; ")})`,
          entered: false,
        };
      }
    }
    // SHORT FLOW GATE (2026-09-09) — identical to paper, from the shared
    // config: SHORT requires aggressive-seller confirmation on the L1 flow
    // snapshot (flowBias < 0). Backtested on real Sep 2-8 signals with the
    // combo advisor: flow-confirmed shorts 45-46% WR (+6.1R) vs 23% WR for
    // the no-flow bucket; total +588.8R at the lowest drawdown measured
    // (31.1R). flowBias exactly 0 (silent 5s snapshot) blocks. Runs before
    // the ticker fetch so a blocked candidate skips that MEXC call.
    if (signal.side === "SHORT" && cfg.shortFlowGate && (metrics.flowBias ?? 0) >= 0) {
      const f = typeof metrics.flowBias === "number" ? metrics.flowBias.toFixed(2) : String(metrics.flowBias ?? "?");
      // SILENT vs BALANCED (2026-09-22). flowBias is exactly 0 both when
      // aggressive selling genuinely offsets buying and when the 5s window
      // caught no trades at all — and the second case dominates, because the
      // window is 5s while this tick is 5 minutes (68.5% of archived readings).
      // The gate's measured behaviour is UNCHANGED (a silent reading still
      // blocks, which is what the Sep 2-8 test chose); the reason now names the
      // real cause, so a shortage of shorts is diagnosable instead of looking
      // like absent sellers. This is very likely why the live book has ZERO
      // shorts in 75 entries despite all short gates being enabled.
      const flowSilent = metrics.flowValid === false;
      return {
        pair,
        result: flowSilent
          ? `${pair}: SHORT blocked — NO FLOW READING (empty 5s window; the flow gate needs visible aggressive sellers)`
          : `${pair}: SHORT blocked — no sell-flow confirmation (flowBias ${f} ≥ 0; flow gate requires aggressive sellers)`,
        entered: false,
      };
    }
    // HTF trend gates (2026-09-06) — identical to paper, from the shared
    // config. PRICE-VS-EMA semantics (2026-09-11, user spec): SHORT vetoed
    // when the last CLOSED HTF close is ABOVE the HTF EMA; LONG vetoed when
    // it is BELOW. TIMEFRAME SWAP (2026-09-13, both books): default "4h"
    // (fetchHtfTrend4h — deep 240-bar SMA-seeded EMA, bit-identical to the
    // swap analyzer); cfg.htfTf === "1h" restores the original ≤60-bar 1h
    // read. Fail-open on missing/flat data, same as paper. Runs before the
    // ticker/contract-meta calls so a blocked candidate skips that I/O.
    const htfGateOn = signal.side === "SHORT" ? cfg.htfGateShort : cfg.htfGateLong;
    const htfEma = signal.side === "SHORT" ? cfg.htfShortEma : cfg.htfLongEma;
    const htfTf = cfg.htfTf === "1h" ? "1h" : "4h";
    if (htfGateOn) {
      // Bar-guarded cache (2026-09-16, cron I/O opt) — the same wiring the
      // paper/proxy engines already use: the verdict depends ONLY on the
      // newest CLOSED bar of the gate's timeframe, so re-fetching the series
      // per pair on every 15m tick was pure waste. Hit = deterministic value
      // from that bar (same htfVerdictOf); miss/stale/read error = the exact
      // pre-cache fetch. Worst case therefore equals the old behavior, never
      // a changed verdict.
      const htfTfMs = htfTf === "1h" ? 60 * 60_000 : 4 * 60 * 60_000;
      const htfExpectedBar = newestClosedBarOpen(htfTfMs, Date.now());
      const htfCached: any = await ctx
        .runQuery(api.htfCache.getHtf, { coin: pair, tf: htfTf, period: htfEma })
        .catch(() => null);
      let htf: "up" | "down" | "flat" | undefined;
      if (htfCached && htfCached.barOpenTime >= htfExpectedBar) {
        htf = htfVerdictOf({
          ema: htfCached.ema,
          close: htfCached.close,
          barOpenTime: htfCached.barOpenTime,
        });
      } else {
        const htfRaw =
          htfTf === "1h"
            ? await fetchHtfTrend1hRaw(pair, htfEma)
            : await fetchHtfTrend4hRaw(pair, htfEma);
        htf = htfRaw ? htfVerdictOf(htfRaw) : undefined;
        if (htfRaw) {
          await ctx
            .runMutation(api.htfCache.putHtf, {
              coin: pair,
              tf: htfTf,
              period: htfEma,
              barOpenTime: htfRaw.barOpenTime,
              ema: htfRaw.ema,
              close: htfRaw.close,
            })
            .catch(() => {});
        }
      }
      const tfLabel = htfTf === "1h" ? "1H" : "4H";
      if (signal.side === "SHORT" && htf === "up") {
        return { pair, result: `${pair}: SHORT blocked — last ${tfLabel} close ABOVE ${tfLabel} EMA ${htfEma} (HTF gate, price-vs-EMA)`, entered: false };
      }
      if (signal.side === "LONG" && htf === "down") {
        return { pair, result: `${pair}: LONG blocked — last ${tfLabel} close BELOW ${tfLabel} EMA ${htfEma} (HTF gate, price-vs-EMA)`, entered: false };
      }
    }
    if (openCoinSet.has(pair)) {
      return { pair, result: `${pair}: skip — open live position already exists`, entered: false };
    }
    if (!(balanceUsd > 0)) {
      return { pair, result: `${pair}: skip — no USDT balance on exchange`, entered: false };
    }
    // BTC regime side gate (2026-09-13, layer2-v3): identical to paper —
    // block LONG while BTC's 4h EMA75 slope is chop, SHORT while it is up.
    // Verdict computed once per tick, causal (closed bars), fail-open.
    if (btcRegime && btcRegimeBlocks(btcRegime.regime, signal.side)) {
      return {
        pair,
        result: `${pair}: ${signal.side} blocked — BTC 4h regime ${btcRegime.regime} (slope ${btcRegime.slopePct.toFixed(2)}%)`,
        entered: false,
      };
    }
    // DOWN-BLOCK (2026-09-14, layer2-v4): identical to paper — block BOTH
    // sides in regime "down" (layer2-only; the proxy never reads this).
    if ((cfg as any).btcRegimeDownBlock && btcRegime && btcRegimeDownBlocks(btcRegime.regime)) {
      return {
        pair,
        result: `${pair}: ${signal.side} blocked — BTC 4h regime DOWN-BLOCK (slope ${btcRegime.slopePct.toFixed(2)}%)`,
        entered: false,
      };
    }

    const entryPrice = await fetchTickerPrice(pair);
    if (!entryPrice || entryPrice <= 0) {
      return { pair, result: `${pair}: skip (no price)`, entered: false };
    }
    const meta = await contractMeta(pair);

    // Sizing identical to paper: risk RISK_PCT of live equity at the SL
    // distance, in MEXC contracts. Pure math lives in src/lib/live-math.ts
    // (unit-tested — this is real-money arithmetic).
    // Clamp to the contract's own leverage cap — MEXC rejects the whole
    // order with error 2006 otherwise (WIF maxes at 50x vs the 60x account
    // default; see entryErrors on the liveAccount doc).
    // LIQUIDATION-DISTANCE CAP (audit fix 2026-09-11): the default 60x put
    // liquidation ~17bps past a 1.5% stop — fees/slippage could liquidate the
    // position before the stop ever filled, losing the WHOLE margin instead of
    // 1R. Cap the effective leverage so liquidation always clears the stop.
    const requestedLev = account.leverage ?? 50;
    const safeLev = maxSafeLeverage(cfg.stopLossPct);
    const leverage = Math.min(requestedLev, meta.maxLeverage, safeLev);
    const leverageNote =
      leverage < requestedLev
        ? ` · leverage capped ${requestedLev}x→${leverage}x (liquidation would precede the ${cfg.stopLossPct}% stop)`
        : "";
    const size = computeOrderSize({
      side: signal.side as "LONG" | "SHORT",
      entryPrice,
      riskUsd: balanceUsd * ((account.riskPct ?? LIVE_DEFAULT_RISK_PCT) / 100),
      stopLossPct: cfg.stopLossPct,
      takeProfitPct: cfg.takeProfitPct,
      shortTakeProfitPct: cfg.shortTakeProfitPct, // per-side SHORT TP (1.5R = 2.25% on live)
      leverage,
      balanceUsd,
      contractSize: meta.contractSize,
      volScale: meta.volScale,
      minVol: meta.minVol,
      maxVol: meta.maxVol,
    });
    if (!size.ok) {
      return {
        pair,
        result: `${pair}: skip — ${size.reason} (balance ${fmtUsd(balanceUsd)}, risk ${account.riskPct}%)`,
        entered: false,
      };
    }
    let { slPrice, tpPrice, vol, notionalUsd, marginUsd } = size;

    // Place the real market order (open long = 1 / open short = 3).
    // Position-cap claim: the check + increment are two synchronous
    // statements (no await between them), so sibling pairs in the same
    // parallel batch cannot both pass the cap. A failed order releases the
    // claimed slot so a rejection can't leak capacity for the rest of the
    // tick.
    const externalOid = `lv${signalBarTime}-${pair.toLowerCase()}`;
    const sideNum = signal.side === "LONG" ? 1 : 3;
    // CHASE GUARD (2026-09-07) — DISABLED by default (2026-09-20). The guard
    // is now behind `cfg.chaseGuardEnabled` (default false). It was observed
    // making live fills worse: a cap-blocked pair was skipped, then let in
    // later — at a worse price — once the anchor aged out, so the guard added
    // delay without improving the fill. Parked until re-measured; flip the
    // panel switch to re-enable. While OFF, nothing is recorded and nothing is
    // blocked — cap-blocked candidates simply wait for a free slot.
    if (cfg.chaseGuardEnabled && cap.used >= cap.max) {
      // A cap-blocked candidate records its FIRST signal anchor here (ticker
      // price at this scan — the same price the guard compares against when a
      // slot frees). mergePendingSignal keeps the earliest anchor of the
      // current side.
      mergePendingSignal(
        pendingSignals,
        pair,
        { side: signal.side, price: entryPrice, time: signalBarTime },
        cfg,
        now,
      );
      return {
        pair,
        result: `${pair}: skip — position cap reached (${cap.used}/${cap.max}) · pending ${signal.side} anchored @ ${entryPrice}`,
        entered: false,
      };
    }
    if (cap.used >= cap.max) {
      return {
        pair,
        result: `${pair}: skip — position cap reached (${cap.used}/${cap.max}) · chase guard off`,
        entered: false,
      };
    }
    // Factor-exposure cap is evaluated before any order I/O.
    const netBeta = cap.netBeta ?? 0;
    const betaCap = cap.betaCap ?? 0;
    let entryBeta: number | undefined;
    if (betaCap > 0) {
      entryBeta = estimateBtcBeta(klines, btcCloses ?? []);
      if (
        betaCapBlocks({
          net: netBeta,
          side: signal.side,
          beta: entryBeta,
          cap: betaCap,
        })
      ) {
        const next = netBeta + signedBeta(signal.side, entryBeta);
        return {
          pair,
          result:
            `${pair}: ${signal.side} skipped — factor-exposure cap (net BTC-beta ` +
            `${netBeta.toFixed(2)} → ${next.toFixed(2)} > ${betaCap} · this pair β ${entryBeta.toFixed(2)})`,
          entered: false,
        };
      }
    }
    // Chase guard verdict; it is evaluated only after a slot is available.
    if (cfg.chaseGuardEnabled) {
      const anchor = pendingSignals.get(pair);
      const guard = evaluateChaseGuard(anchor, signal.side, entryPrice, now, cfg);
      if (!guard.allow) {
        // DRIFT blocks KEEP the anchor: they must keep blocking every tick
        // until price comes back inside tolerance or the anchor ages out.
        // Deleting it here would let the pair re-enter UNGUARDED on the very
        // next scan at an equally bad price — the exact chase the guard exists
        // to stop. STALE blocks DELETE it: the setup is dead, so a genuinely
        // fresh signal (new anchor, new price) may enter normally.
        if (guard.reason === "stale") pendingSignals.delete(pair);
        const why =
          guard.reason === "stale"
            ? `first ${signal.side} signal stale (${guard.ageMin?.toFixed(0)}m > ${cfg.signalMaxAgeMin}m)`
            : `price ${guard.driftPct?.toFixed(2)}% away from first ${signal.side} signal @ ${anchor?.price} (max ${cfg.maxSignalDriftPct}%)`;
        return { pair, result: `${pair}: ${signal.side} skipped — chase guard: ${why}`, entered: false };
      }
    }
    const intentLockOn = rLockEnabled({ startR: cfg.trailLockStartR });
    const intentLockMaxR = cfg.trailLockMaxR > 0 ? cfg.trailLockMaxR : 6;
    cap.used++;
    if (entryBeta != null) cap.netBeta = (cap.netBeta ?? 0) + signedBeta(signal.side, entryBeta);

    // Durable intent FIRST. The exchange call below is now recoverable: a
    // successful fill can always be matched back to this row, even if the
    // process dies before the final ledger patch.
    const intent: any = await ctx.runMutation(api.liveEngine.beginLiveEntry, {
      coin: pair,
      type: signal.side,
      entryTime: now,
      signalTime: signalBarTime,
      signalPrice: entryPrice,
      entryPrice,
      slPrice,
      tpPrice,
      trailStartR: intentLockOn ? cfg.trailLockStartR : undefined,
      trailStepR: intentLockOn ? cfg.trailLockStepR : undefined,
      trailMaxR: intentLockOn ? intentLockMaxR : undefined,
      riskPx: Math.abs(entryPrice - slPrice) || undefined,
      rLockAnchorPrice: entryPrice,
      volContracts: vol,
      notionalUsd,
      marginUsd,
      leverage,
      externalOid,
      session: entrySession,
    });
    if (!intent?.inserted) {
      cap.used--;
      if (entryBeta != null) cap.netBeta = (cap.netBeta ?? 0) - signedBeta(signal.side, entryBeta);
      return {
        pair,
        result: `${pair}: entry intent not created (${intent?.reason ?? "duplicate/unknown"})`,
        entered: false,
      };
    }
    const intentId = intent.id as any;
    await ctx
      .runMutation(api.liveEngine.markLiveEntrySubmitting, { id: intentId })
      .catch(() => {});

    let order: any;
    try {
      // PLAIN market open — MEXC rejects stopLossPrice / takeProfitPrice on
      // a market order (5003 "The price of stop-limit order error"), so the
      // protective bracket is attached AFTER the fill via the dedicated
      // TP/SL-by-position endpoint (attachBracket below). Exchange-enforced
      // stops still land within ~1s of the fill.
      order = await privateRequest("POST", "/api/v1/private/order/create", {
        symbol: toMexcSymbol(pair),
        price: 0, // 0 = market price
        vol,
        leverage,
        side: sideNum,
        type: 5, // market
        openType: 1, // isolated
        externalOid,
      });
    } catch (e: any) {
      const definitive = isDefinitiveMexcError(e);
      await ctx
        .runMutation(api.liveEngine.markLiveEntryIntentError, {
          id: intentId,
          error: e?.message ?? String(e),
          definitive,
        })
        .catch(() => {});
      if (definitive) {
        cap.used--;
        if (entryBeta != null) cap.netBeta = (cap.netBeta ?? 0) - signedBeta(signal.side, entryBeta);
      }
      return {
        pair,
        result: definitive
          ? `${pair}: entry order rejected — ${e?.message ?? e}`
          : `${pair}: entry intent unresolved (${e?.message ?? e}); reconciliation will inspect MEXC before any retry`,
        entered: !definitive,
      };
    }
    const orderId = String(order?.orderId ?? "");
    await ctx
      .runMutation(api.liveEngine.markLiveEntrySubmitted, { id: intentId, orderId: orderId || undefined })
      .catch(() => {});

    // Protective bracket (post-fill, 2026-09-07): anchor SL/TP to the
    // exchange's ACTUAL average fill (not the signal ticker) so the stop
    // distance is correct even with slippage, rounded to the contract's
    // price unit. exchangeStop = true only when MEXC accepted the bracket;
    // otherwise the trade is monitor-managed and the 5-min exit tick is its
    // closer (previous behavior — safe, just gap-exposed until the check).
    let entryPx = entryPrice;
    let bracketSl = slPrice;
    let bracketTp = tpPrice;
    let exchangeStop = false;
    let bracketNote = "";

    // ── R-LOCK TRAILING EXIT (2026-09-20) ──
    // When the lock is armed the exchange bracket's TP becomes the lock's
    // MAX-TARGET price instead of the fixed takeProfitPct. A fixed 2R bracket
    // would close every winner before the ratchet could ever matter, and the
    // whole measured edge is the right tail a 2R cap structurally cannot
    // reach (see src/lib/r-lock.ts for the numbers). The SL stays exactly
    // where it was: it is the crash floor the bot-side ratchet sits above, so
    // a dead bot still gets the original protection. The bot closes early
    // when a locked rung is breached (rLockExit.liveRLockTick, its own 5-min
    // cron); the exchange order remains the backstop. Params are stamped on
    // the row so a config change never re-prices an open position.
    const lockOn = rLockEnabled({ startR: cfg.trailLockStartR });
    const lockMaxR = cfg.trailLockMaxR > 0 ? cfg.trailLockMaxR : 6;
    try {
      const pos = await findNewPosition(pair, signal.side === "LONG" ? 1 : 2);
      if (pos) {
        if (pos.avgPrice > 0) {
          entryPx = pos.avgPrice;
          const slPct = cfg.stopLossPct / 100;
          const tpPct = cfg.takeProfitPct / 100;
          bracketSl = signal.side === "LONG" ? entryPx * (1 - slPct) : entryPx * (1 + slPct);
          bracketTp = lockOn
            ? signal.side === "LONG"
              ? entryPx * (1 + slPct * lockMaxR)
              : entryPx * (1 - slPct * lockMaxR)
            : signal.side === "LONG"
              ? entryPx * (1 + tpPct)
              : entryPx * (1 - tpPct);
        }
        // Store the SAME tick-rounded levels that MEXC accepts. Previously the
        // exchange rounded inside attachBracket while the row kept the raw
        // value, so a bracket row's ledger stop could differ from the actual
        // resting stop by up to half a price unit.
        bracketSl = roundPrice(bracketSl, meta.priceUnit);
        bracketTp = roundPrice(bracketTp, meta.priceUnit);
        if (pos.vol > 0) {
          // Persist the ACTUAL filled exposure and the exact levels MEXC will
          // use, even when bracket attachment subsequently fails. The monitor
          // fallback must never revert to the pre-order ticker geometry.
          vol = pos.vol;
          notionalUsd = vol * meta.contractSize * entryPx;
          marginUsd = notionalUsd / leverage;
        }
        slPrice = bracketSl;
        tpPrice = bracketTp;
        const attach = await attachBracket({
          pair,
          positionId: pos.positionId,
          vol: pos.vol > 0 ? Math.min(pos.vol, vol) : vol,
          slPrice: bracketSl,
          tpPrice: bracketTp,
          priceUnit: meta.priceUnit,
        });
        exchangeStop = attach.ok;
        if (!attach.ok) bracketNote = ` · bracket attach failed: ${attach.error}`;
      } else {
        bracketNote = " · position not visible after fill — monitor-managed entry";
      }
    } catch (e: any) {
      bracketNote = ` · bracket attach error: ${e?.message ?? e}`;
    }

    // R-LOCK parity fix (2026-09-20 audit): when the lock is armed the
    // MONITOR-managed TP must sit at the lock's MAX target too — not just the
    // exchange bracket's. bracketTp already carries the max target, but it is
    // only populated inside the `pos && avgPrice > 0` branch above; if the
    // bracket attach FAILED (or the position was never visible) the row
    // previously stored computeOrderSize's FIXED takeProfitPct price, so
    // liveExitTick's monitor path would close an armed winner at 2R — the
    // exact early truncation the lock exists to remove, and a silent divergence
    // from the paper book (whose stored tpPrice is always the lock max target).
    // Anchor the fallback to entryPx so it matches the bracket's own anchor.
    const monitorTp = lockOn
      ? signal.side === "LONG"
        ? entryPx * (1 + (cfg.stopLossPct / 100) * lockMaxR)
        : entryPx * (1 - (cfg.stopLossPct / 100) * lockMaxR)
      : tpPrice;

    const rec = await ctx.runMutation(api.liveEngine.recordLiveEntry, {
      coin: pair,
      type: signal.side,
      entryTime: now,
      signalTime: signalBarTime,
      signalPrice: entryPrice,
      entryPrice: entryPx,
      slPrice: exchangeStop ? bracketSl : slPrice,
      tpPrice: exchangeStop ? bracketTp : monitorTp,
      // R-lock policy this position closes under (2026-09-20). Left undefined
      // when the lock is off so the row keeps meaning "fixed TP".
      trailStartR: lockOn ? cfg.trailLockStartR : undefined,
      trailStepR: lockOn ? cfg.trailLockStepR : undefined,
      trailMaxR: lockOn ? lockMaxR : undefined,
      // Frozen R ruler (2026-09-21): 1R in price against the stop this row
      // actually carries. liveExitTick later refines entryPrice to the
      // exchange's average fill (refineLiveEntry); without this stamp that
      // refinement re-scaled R under the already-stored peak/lock levels, so
      // the trailing exit drifted from the ruler its rungs were set on.
      // 0 would mean a zero-distance stop — leave it undefined instead.
      riskPx: Math.abs(entryPx - (exchangeStop ? bracketSl : slPrice)) || undefined,
      volContracts: vol,
      notionalUsd,
      marginUsd,
      leverage,
      orderId,
      externalOid,
      session: entrySession,
      exchangeStop,
      // Paper parity, entry side (2026-09-23): the score vector and the churn
      // gauges were previously sent only to strategySignals, so the trade row
      // itself could not answer what the decision looked like.
      longScore: signal.longScore,
      shortScore: signal.shortScore,
      dayOfWeek: new Date(now).getUTCDay(),
      ...(metrics.churnPct !== undefined ? { churnPctAtEntry: metrics.churnPct } : {}),
      ...(metrics.churnRatio !== undefined ? { churnRatioAtEntry: metrics.churnRatio } : {}),
      ...(metrics.churnTradedUsd !== undefined
        ? { churnTradedUsdAtEntry: metrics.churnTradedUsd }
        : {}),
      // Factor-exposure cap (2026-09-23): the beta this entry was admitted on
      // and the book's signed net beta after it — undefined while the cap is
      // off, since no beta is measured then.
      btcBetaAtEntry: entryBeta,
      netBtcBetaAtEntry: entryBeta != null ? +(cap.netBeta ?? 0).toFixed(4) : undefined,
      // H4 shadow tags (2026-09-23): record-only forward test, paper parity.
      ...shadowFields,
    });

    if (!rec.inserted) {
      // Defensive: exchange accepted but the ledger deduped (shouldn't happen
      // after the openCoinSet pre-check). Log and move on.
      return { pair, result: `${pair}: order ${orderId} placed but ledger deduped (${rec.reason})`, entered: true };
    }

    // PAPER PARITY (2026-09): the paper book stores buildTradeEnrichment
    // (regime, vol%, spread, funding, OI, BTC trend, HTF EMAs, imbalance,
    // pair-vs-BTC) and logs the signal to strategySignals on every entry.
    // Live now mirrors both — enrichment runs AFTER the order filled so its
    // latency can never delay a real entry, and both are best-effort: a
    // failure leaves the trade intact, only the analytics context missing.
    try {
      const [enrich, oiCtx] = await Promise.all([
        buildTradeEnrichment(pair, klines as any, signalBarTime),
        ctx
          .runQuery(api.marketData.getOiContext, { pair })
          .catch(() => null),
      ]);
      await ctx
        .runMutation(api.liveEngine.updateLiveEnrichment, { id: rec.id, enrichment: enrich })
        .catch(() => {});
    } catch { /* enrichment must never break an entry */ }
    try {
      await ctx.runMutation(api.strategyEngine.logSignal, {
        pair,
        side: signal.side,
        entryPrice,
        longScore: signal.longScore,
        shortScore: signal.shortScore,
        reasons: signal.reasons ?? [],
        blockers: signal.blockers ?? [],
        emaFast: signal.emaFast,
        emaSlow: signal.emaSlow,
        imbalance: metrics.imbalance,
        flowBias: metrics.flowBias,
        fundingRate: metrics.fundingRate,
        spreadPct: metrics.spreadPct,
        atrPct: metrics.atrPct,
        entered: true,
        timestamp: now,
        ...shadowFields,
      }).catch(() => {});
    } catch { /* signal log is best-effort */ }

    pendingSignals.delete(pair); // chase guard: this pair entered — anchor consumed
    recentTimes.set(pair, signalBarTime);
    return {
      pair,
      result:
        `${pair}: ENTERED ${signal.side} @ ${entryPx.toFixed(4)} ${fmtUsd(notionalUsd)} notional ` +
        `(${vol} contracts · SL ${bracketSl.toFixed(4)} · TP ${bracketTp.toFixed(4)} · ` +
        `${exchangeStop ? "bracket SL/TP attached on exchange" : "NO exchange bracket — 5-min monitor backstop"}` +
        `${bracketNote || ""}${leverageNote} · ` +
        `L:${signal.longScore.toFixed(1)} S:${signal.shortScore.toFixed(1)} · order ${orderId})`,
      entered: true,
    };
  } catch (e: any) {
    errors.count += 1;
    const msg = e?.message ?? String(e);
    if (errors.messages.length < 3) errors.messages.push(msg);
    errors.log.push({ time: now, pair, message: msg });
    return { pair, result: `${pair}: ERROR ${msg}`, entered: false };
  }
}

/**
 * CHASE GUARD dry run — used when the position cap blocks ALL entries. Each
 * candidate pair's signal is evaluated (klines only — the same I/O a normal
 * scan does) and the FIRST signal anchor is recorded so a later entry can't
 * chase a worse fill once a slot frees. Cheaper than the real scan: no HTF
 * fetch (re-run fully at entry time), no ticker/meta/sizing/order I/O. The
 * anchor price is the just-closed signal bar's close (processPairLive anchors
 * on the live ticker instead — sub-0.1% basis difference, immaterial at the
 * 0.5% default guard).
 */
async function recordPendingAnchor(
  ctx: any,
  pair: string,
  metrics: any,
  cfg: any,
  now: number,
  openCoinSet: Set<string>,
  recentTimes: Map<string, number>,
): Promise<{ result: string; pending: PendingSignal | null }> {
  // Chase guard OFF (2026-09-20): the dry scan exists only to feed the guard's
  // anchors, so when the guard is disabled this returns before ANY I/O — the
  // capped path can never pay for a klines sweep nothing reads.
  if (!cfg.chaseGuardEnabled) return { result: `${pair}: chase guard off`, pending: null };
  const lastTime = recentTimes.get(pair);
  if (lastTime && now - lastTime < COOLDOWN_MS) return { result: `${pair}: cooldown`, pending: null };
  if (openCoinSet.has(pair)) return { result: `${pair}: open position`, pending: null };
  const klines = await fetchKlines(pair, "15m", EMA_KLINE_BARS);
  if (!klines || klines.length < EMA_MIN_BARS) {
    return { result: `${pair}: no candles (${klines?.length ?? 0})`, pending: null };
  }
  const integrity = validateKlines(klines, { intervalMs: 15 * 60_000, minBars: EMA_MIN_BARS });
  if (!integrity.ok) {
    return { result: `${pair}: bad candle data (${integrity.reason})`, pending: null };
  }
  const closes = klines.map((k: any) => k.close);
  const signalBarTime = resolveSignalBarTime(klines);
  if (signalBarTime == null) return { result: `${pair}: no signal bar`, pending: null };
  const signal = computeLayer2Signal(
    closes,
    metrics.imbalance,
    metrics.flowBias,
    resolveFundingRate(metrics.fundingRate, metrics.fundingValid),
    metrics.atrPct,
    metrics.candleRangePct,
    metrics.spreadPct,
    metrics.vol24h,
    cfg,
  );
  if (!signal.side) {
    return {
      result: `${pair}: no signal (L:${signal.longScore.toFixed(1)} S:${signal.shortScore.toFixed(1)})${signal.stretchBlocked ? " · EMA-stretch veto" : ""}${signal.trendBlocked ? " · trend-gate veto" : ""}`,
      pending: null,
    };
  }
  if (signal.side === "LONG" && !cfg.allowLong) return { result: `${pair}: long disabled`, pending: null };
  if (signal.side === "SHORT" && !cfg.allowShort) return { result: `${pair}: short disabled`, pending: null };
  const allowedSessions = signal.side === "LONG" ? cfg.longSessions : cfg.shortSessions;
  const entrySession = sessionOf(signalBarTime);
  if (allowedSessions.length > 0 && !allowedSessions.includes(entrySession)) {
    return { result: `${pair}: ${signal.side} blocked — ${entrySession} session`, pending: null };
  }
  if ((cfg.blocklist ?? []).includes(pair)) return { result: `${pair}: blocklist`, pending: null };
  const price = closes[closes.length - 1] ?? 0;
  if (!(price > 0)) return { result: `${pair}: no price`, pending: null };
  return {
    result: `${pair}: pending ${signal.side} anchored @ ${price}`,
    pending: { side: signal.side, price, time: signalBarTime },
  };
}

// ── Entry tick (mirrors strategyTick, fires every 15 min via cron) ──

export const liveEntryTick = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; scanned: number; entries: number; results: string[] }> => {
    // Heartbeat first (src/lib/heartbeat.ts): recorded before the stopped/no-creds
    // early returns, so a paused bot still shows the cron is alive.
    await ctx.runMutation(internal.heartbeat.record, { job: "live-entry" }).catch(() => {});

    const results: string[] = [];
    let entryCount = 0;

    const account: any = await ctx.runMutation(api.liveEngine.ensureLiveAccount, {});
    const now = Date.now();
    if (!account.enabled) {
      return { status: "paused", scanned: 0, entries: 0, results: ["live bot is stopped — no entry scan"] };
    }
    if (!creds()) {
      await ctx.runMutation(api.liveEngine.setLiveMeta, {
        lastScanAt: now,
        lastScanResult: "SKIPPED — MEXC_API_KEY / MEXC_API_SECRET not configured on this deployment",
      });
      return { status: "no-creds", scanned: 0, entries: 0, results: ["credentials missing"] };
    }

    const lease: any = await ctx.runMutation(api.liveEngine.acquireLiveTickLock, { leaseMs: TICK_LEASE_MS });
    if (!lease.locked) {
      return { status: "skip", scanned: 0, entries: 0, results: ["skip: another live tick in flight (lease held)"] };
    }

    try {
      // Shared config + Layer 1 metrics — same inputs as the paper engine.
      // LIVE config row (2026-09-08): paper and live now trade under separate
      // configs — the strategy console panel controls one book at a time, so
      // a session/switch edit can never leak across books.
      const configRecord: any = await ctx.runQuery(api.strategyEngine.getConfig, { book: "live" });
      const cfg: any = resolveConfig(configRecord);

      // One-time layer2 HTF-gate era stamp (idempotent; see
      // ensureLayer2GateMigration in strategyEngine.ts) — keeps the live row
      // on the measured 4h EMA75 read without a manual panel edit.
      for (const note of await ctx.runMutation(api.strategyEngine.ensureLayer2GateMigration, {})) {
        results.push(note);
      }

      // LIVE CIRCUIT BREAKER (2026-09-10): N consecutive losses veto ALL
      // entry signals for a cooldown (default 3 losses / 12h), then the scan
      // resumes. Checked BEFORE the metrics fetch so a paused bot skips the
      // whole scan (kline fetches included). Exit protection is unaffected —
      // liveExitTick is a separate cron and always runs. A new trip persists
      // pausedUntil/triggeredAt on the account doc so the cooldown survives
      // ticks; an expired cooldown re-arms unless FRESH post-trigger losses
      // re-trip it (see src/lib/live-breaker.ts for the state machine).
      if (cfg.liveBreakerEnabled) {
        const recentClosed: any[] = await ctx.runQuery(api.liveEngine.getLiveClosedTrades, { limit: 20 });
        const breaker = computeLiveBreakerState(
          cfg,
          recentClosed,
          { pausedUntil: account.liveBreakerPausedUntil, triggeredAt: account.liveBreakerTriggeredAt },
          now,
        );
        if (breaker.paused) {
          if (breaker.shouldTrip) {
            await ctx.runMutation(api.liveEngine.setLiveMeta, {
              liveBreakerPausedUntil: breaker.pausedUntil,
              liveBreakerTriggeredAt: breaker.triggeredAt,
            }).catch(() => {});
          }
          const note = `CIRCUIT BREAKER — entries vetoed: ${breaker.reason}`;
          await ctx.runMutation(api.liveEngine.setLiveMeta, {
            lastScanAt: now,
            lastScanResult: note,
          }).catch(() => {});
          return { status: "breaker", scanned: 0, entries: 0, results: [note] };
        }
      }

      const allMetrics: any[] = await ctx.runQuery(api.strategyEngine.getAllStrategyStates);
      const freshMetrics = allMetrics.filter((m: any) => now - m.fetchedAt < STALE_METRICS_MAX_AGE_MS);

      // VISIBLE DEGRADATION (audit fix 2026-09-11): all-stale metrics used to
      // mean a silent zero-pair scan reported as success. Surface it instead
      // of appearing to run normally while the marketData cron is down.
      if (freshMetrics.length === 0) {
        const note = `LAYER 1 METRICS STALE — no pair metrics newer than ${STALE_METRICS_MAX_AGE_MS / 60_000} min; scan skipped (check the marketData cron)`;
        await ctx
          .runMutation(api.liveEngine.setLiveMeta, { lastScanAt: now, lastScanResult: note })
          .catch(() => {});
        return { status: "stale-metrics", scanned: 0, entries: 0, results: [note] };
      }

      // HTF advisor state: newest advisorTicks doc read ONCE per tick, then
      // indexed per pair inside processPairLive — zero extra MEXC calls per
      // pair. Same freshness gate as the paper engine: an old doc (missed
      // cron, stalled deployment) fails open so stale divergence flags can
      // never veto live entries.
      const advisorState: any = await ctx
        .runQuery(api.advisor.getAdvisorState, { interval: "4h" })
        .catch(() => null);
      const advisorMap: Record<string, any> | null =
        advisorState && now - advisorState.timestamp < ADVISOR_MAX_AGE_MS
          ? advisorState.metrics
          : null;
      // 1H advisor layer (2026-09-12): mirror of paper — same query, same
      // freshness gate, read only when the live config turns it on.
      const advisor1hState: any = (cfg as any).advisor1hEnabled
        ? await ctx.runQuery(api.advisor.getAdvisorState, { interval: "1h" }).catch(() => null)
        : null;
      const advisor1hMap: Record<string, any> | null =
        advisor1hState && now - advisor1hState.timestamp < ADVISOR_MAX_AGE_MS
          ? advisor1hState.metrics
          : null;
      // UBI SHADOW CONTEXT (2026-09-23, record-only — ubiCache.ts): shared
      // per-tick reading, at most one recompute per 30 min across both
      // books. Shadow-only: no live gate reads it.
      const ubiState = await getUbiCached(ctx, freshMetrics.map((m: any) => m.pair));
      // BTC regime verdict (layer2-v3): BTC's 4h series fetched ONCE per
      // tick, shared by every pair — zero extra per-entry MEXC calls.
      // Fail-open: undefined verdict leaves the gate inactive.
      let btcRegime: BtcRegime | undefined;
      if ((cfg as any).btcRegimeEnabled !== false) {
        // Bar-guarded cache (2026-09-16, cron I/O opt): shared with the
        // paper/proxy engines — same verdict, one fetch per 4h bar.
        btcRegime = await getBtcRegimeCached(ctx);
      }

      // FAIL OPEN (reverted 2026-09-11): mirror of the paper engine — a
      // missing/stale advisor doc must not blackout live entries. The earlier
      // fail-closed version returned status "advisor-stale" with scanned: 0,
      // so one missed 4H advisor run silently stopped the live book. Degrade
      // loudly (results + lastScanResult) and keep scanning with the veto
      // layer absent instead of halting the book.
      if (cfg.advisorEnabled && !advisorMap) {
        const note =
          "WARNING: HTF ADVISOR DATA MISSING/STALE — scanning WITHOUT the 4H veto layer (fix the advisor cron; entries are NOT blocked)";
        results.push(note);
        await ctx
          .runMutation(api.liveEngine.setLiveMeta, { lastScanAt: now, lastScanResult: note })
          .catch(() => {});
      }

      // Live equity from the exchange (never trusted from a stored doc).
      let balanceUsd = 0;
      let walletUsd = 0;
      try {
        const assets = await fetchAssets();
        balanceUsd = assets.balanceUsd;
        walletUsd = assets.walletBalanceUsd;
      } catch (e: any) {
        await ctx.runMutation(api.liveEngine.setLiveMeta, {
          lastScanAt: now,
          lastScanResult: `BALANCE FETCH FAILED — ${e?.message ?? e}`,
        });
        return { status: "error", scanned: 0, entries: 0, results: [String(e?.message ?? e)] };
      }

      // Open live positions + max-open-position cap. Exposure is counted on
      // EXCHANGE TRUTH: real open positions from MEXC (union with the ledger,
      // which can briefly lag a manual close on the exchange). The exchange
      // fetch is best-effort — on failure we fall back to ledger-only guards
      // and say so in the diagnostics. Cap is "3 for now — raise with funds".
      const openTrades: any[] = await ctx.runQuery(api.liveEngine.getLiveOpenTrades);
      const openCoinSet = new Set(openTrades.map((t: any) => t.coin));
      let exchangeCount = 0;
      let exchangeOk = false;
      try {
        const exchangePositions = await fetchOpenPositions();
        exchangeOk = true;
        const seenSyms = new Set<string>();
        for (const key of exchangePositions.keys()) {
          // Keys are `${coin}_USDT_${sideNum}` plus a `${coin}_USDT_0`
          // fallback per row — count each underlying symbol once.
          const sym = key.replace(/_\d+$/, "");
          if (seenSyms.has(sym)) continue;
          seenSyms.add(sym);
          exchangeCount++;
          // Exchange symbol -> internal coin id (alias-aware: PUMPFUN maps to PUMP)
          openCoinSet.add(fromMexcSymbol(sym));
        }
      } catch { /* ledger-only fallback below */ }

      // Per-pair cooldowns (1h since last live ENTRY — mirrors the paper
      // cooldowns doc). The persisted account.lastSignalTimes map is the ONLY
      // record that survives a close — open-trade rows vanish when the exit
      // tick closes them, so a map rebuilt from open trades alone lets a pair
      // re-enter minutes after a stop-loss. Seed from the persisted map first
      // (pruning entries older than the cooldown so the map self-trims), then
      // let still-open trades override with their fresher signal times. Built
      // BEFORE the cap check so the capped chase-guard dry scan can use it.
      const recentTimes = new Map<string, number>();
      if (account.lastSignalTimes) {
        for (const [coin, t] of Object.entries(account.lastSignalTimes)) {
          if (typeof t === "number" && now - t < COOLDOWN_MS) recentTimes.set(coin, t);
        }
      }
      for (const t of openTrades) {
        if (t.signalTime != null) recentTimes.set(t.coin, t.signalTime);
      }

      // CHASE GUARD (2026-09-07): seed per-pair first-signal anchors from the
      // persisted map, pruning anchors that went stale (older than
      // signalMaxAgeMin) or whose pair is now open. The map is shared across
      // the tick and persisted back at the end.
      const pendingSignals = new Map<string, PendingSignal>();
      const storedPendings: Record<string, PendingSignal> = (account.pendingSignals ?? {}) as Record<
        string,
        PendingSignal
      >;
      for (const [coin, p] of Object.entries(storedPendings)) {
        if (!p || typeof p.price !== "number" || typeof p.time !== "number" || typeof p.side !== "string") continue;
        if (now - p.time > cfg.signalMaxAgeMin * 60_000) continue; // stale
        if (openCoinSet.has(coin)) continue; // pair now open — no anchor needed
        pendingSignals.set(coin, { side: p.side, price: p.price, time: p.time });
      }

      // Rolling error log (2026-09-08): count + first-3 summary for the tick
      // diagnostics, plus a full per-failure log (time/pair/message) that
      // setLiveMeta persists — the counter alone was a blind record.
      const errors = {
        count: 0,
        messages: [] as string[],
        log: [] as { time: number; pair: string; message: string }[],
      };

      // Conservative pressure = whichever count is higher; entries only ever
      // ADD to it, so starting at the max of the two can't under-guard.
      const maxOpen = account.maxOpenPositions ?? LIVE_DEFAULT_MAX_OPEN_POSITIONS;
      // FACTOR-EXPOSURE CAP (2026-09-23): seed the net BTC-beta from the open
      // book (each position charged its recorded entry beta, falling back to
      // 1.0) and fetch BTC's 15m closes ONCE for the whole tick, so every
      // candidate's beta is a pure regression against bars already in memory.
      // When the cap is off this fetches nothing and measures nothing.
      const betaCap =
        typeof cfg.maxNetBtcBeta === "number" && cfg.maxNetBtcBeta > 0 ? cfg.maxNetBtcBeta : 0;
      let btcCloses: { openTime: number; close: number }[] = [];
      if (betaCap > 0) {
        btcCloses = await fetchKlines("BTC", "15m", EMA_KLINE_BARS)
          .then((ks) => ks.map((k) => ({ openTime: k.openTime, close: k.close })))
          .catch(() => []);
      }
      const cap = {
        max: maxOpen,
        used: Math.max(openTrades.length, exchangeCount),
        betaCap,
        netBeta: netBtcBeta(
          openTrades.map((t: any) => ({ side: t.type, beta: t.btcBetaAtEntry })),
        ),
      };
      if (cap.used >= cap.max) {
        const note = exchangeOk ? "" : " · exchange count unknown — ledger only";
        // CHASE GUARD dry scan: while capped, keep evaluating signals (klines
        // only — the same I/O a normal scan does) and record each candidate's
        // FIRST signal anchor so a later entry can't chase a worse fill.
        // Per-pair errors are caught and counted — one bad fetch must never
        // kill the tick (parity with the normal scan's processPairLive).
        const dry: string[] = [];
        for (let b = 0; b < freshMetrics.length; b += PARALLEL_BATCH_SIZE) {
          const batch = freshMetrics.slice(b, b + PARALLEL_BATCH_SIZE);
          const out = await Promise.all(
            batch.map(async (m: any) => {
              try {
                const r = await recordPendingAnchor(ctx, m.pair, m, cfg, now, openCoinSet, recentTimes);
                return { ...r, pair: m.pair };
              } catch (e: any) {
                errors.count += 1;
                const msg = e?.message ?? String(e);
                if (errors.messages.length < 3) errors.messages.push(msg);
                errors.log.push({ time: now, pair: m.pair, message: msg });
                return { result: `${m.pair}: ERROR ${msg}`, pending: null, pair: m.pair };
              }
            }),
          );
          for (const r of out) {
            dry.push(r.result);
            if (r.pending) mergePendingSignal(pendingSignals, r.pair, r.pending, cfg, now);
          }
        }
        await ctx.runMutation(api.liveEngine.setLiveMeta, {
          lastScanAt: now,
          lastScanResult:
            `POSITION CAP REACHED — ${cap.used} of ${cap.max} open · ${dry.length} candidates checked · ` +
            `${pendingSignals.size} pending signal anchor(s) · ${errors.count} error(s)${note}`,
          balanceUsd,
          walletBalanceUsd: walletUsd,
          pendingSignals: pendingSignals.size > 0 ? Object.fromEntries(pendingSignals) : undefined,
          totalEntryErrors: (account.totalEntryErrors ?? 0) + errors.count,
          entryErrors: errors.log.length ? errors.log : undefined,
        });
        return {
          status: "ok",
          scanned: dry.length,
          entries: 0,
          results: [...dry, `position cap reached (${cap.used}/${cap.max}) — no new entries this tick`],
        };
      }
      for (let b = 0; b < freshMetrics.length; b += PARALLEL_BATCH_SIZE) {
        const batch = freshMetrics.slice(b, b + PARALLEL_BATCH_SIZE);
        const out = await Promise.all(
          batch.map((m: any) =>
            processPairLive(
              ctx,
              m.pair,
              m,
              cfg,
              account,
              balanceUsd,
              now,
              openCoinSet,
              recentTimes,
              pendingSignals,
              cap,
              errors,
              advisorMap,
              advisor1hMap,
              btcRegime,
              btcCloses,
              ubiState,
            ),
          ),
        );
        for (const r of out) {
          results.push(r.result);
          if (r.entered) entryCount++;
        }
      }

      // Persist cooldown map + diagnostics in one patch.
      const lastSignalTimes: Record<string, number> = {};
      for (const [coin, t] of recentTimes) {
        if (t != null) lastSignalTimes[coin] = t;
      }
      const summary =
        `${results.length} scanned · ${entryCount} entered · ${errors.count} error(s)` +
        (errors.messages.length ? ` · ${errors.messages.join(" | ")}` : "") +
        ` · positions ${cap.used}/${cap.max}` +
        (exchangeOk ? "" : " · exchange position count unknown — ledger-only cap");
      await ctx.runMutation(api.liveEngine.setLiveMeta, {
        lastScanAt: now,
        lastScanResult: summary,
        balanceUsd,
        walletBalanceUsd: walletUsd,
        lastSignalTimes: Object.keys(lastSignalTimes).length > 0 ? lastSignalTimes : undefined,
        pendingSignals: pendingSignals.size > 0 ? Object.fromEntries(pendingSignals) : undefined,
        totalEntryErrors: (account.totalEntryErrors ?? 0) + errors.count,
        entryErrors: errors.log.length ? errors.log : undefined,
      });
      return { status: "ok", scanned: freshMetrics.length, entries: entryCount, results };
    } finally {
      await ctx.runMutation(api.liveEngine.releaseLiveTickLock, {}).catch(() => {});
    }
  },
});

// ── Exit tick (mirrors resolveLayer2Exits; 15m bar-aligned :01/:16/:31/:46,
//    was 5 min until 2026-09-09 — ALWAYS runs, even when the bot is stopped,
//    so open positions stay protected) ──

export const liveExitTick = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; checked: number; closed: number; results: string[] }> => {
    const results: string[] = [];
    let closedCount = 0;

    await ctx.runMutation(api.liveEngine.ensureLiveAccount, {});
    const openTrades: any[] = await ctx.runQuery(api.liveEngine.getLiveOpenTrades);
    const now = Date.now();
    if (openTrades.length === 0) {
      const account: any = await ctx.runQuery(api.liveEngine.getLiveAccount, {});
      if (account?.enabled) {
        await ctx.runMutation(api.liveEngine.setLiveMeta, { lastExitAt: now, lastExitResult: "no open positions" });
      }
      return { status: "ok", checked: 0, closed: 0, results: ["no open live positions"] };
    }
    if (!creds()) {
      const account: any = await ctx.runQuery(api.liveEngine.getLiveAccount, {});
      if (account?.enabled) {
        await ctx.runMutation(api.liveEngine.setLiveMeta, {
          lastExitAt: now,
          lastExitResult: `cannot manage ${openTrades.length} open position(s) — MEXC credentials missing`,
        });
      }
      return { status: "no-creds", checked: openTrades.length, closed: 0, results: ["credentials missing"] };
    }

    // Exchange truth: current open positions + snapshot balance.
    // positionsFetchOk is load-bearing: when the fetch FAILS the map stays
    // empty, and an empty map is indistinguishable from "no positions". Only a
    // SUCCESSFUL fetch may conclude a position is gone — a failed fetch must
    // leave every ledger row open or the bot would mark real positions closed
    // (and stop managing them) on a transient MEXC error.
    let positionsFetchOk = false;
    let positionMap = new Map<string, { vol: number; avgPrice: number }>();
    try {
      positionMap = await fetchOpenPositions();
      positionsFetchOk = true;
    } catch (e: any) {
      results.push(`open-positions fetch failed: ${e?.message ?? e}`);
    }
    let balanceUsd = 0;
    let walletUsd = 0;
    try {
      const assets = await fetchAssets();
      balanceUsd = assets.balanceUsd;
      walletUsd = assets.walletBalanceUsd;
    } catch { /* balance snapshot is best-effort */ }

    const pairs = [...new Set(openTrades.map((t: any) => t.coin))];
    const priceMap = new Map<string, number>();
    // I/O (2026-09-16): ONE batched universe request (fetchAllTickers, the
    // same unauthenticated /contract/ticker call the paper exit tick uses)
    // replaces the per-pair ticker fetch. Positions missing from the universe
    // response (non-crypto symbols like XAU/TESLA) fall back to the per-pair
    // fetch, so a batched-fetch failure can never strand a real position with
    // "no price".
    let liveTickerMap: Awaited<ReturnType<typeof fetchAllTickers>> | undefined;
    try {
      liveTickerMap = await fetchAllTickers();
    } catch {
      liveTickerMap = undefined; // per-pair fallback below
    }
    const missingLivePrice = liveTickerMap
      ? pairs.filter((pair) => !((liveTickerMap!.get(pair)?.last ?? 0) > 0))
      : pairs;
    await Promise.all(
      missingLivePrice.map(async (pair) => {
        try {
          const p = await fetchTickerPrice(pair);
          if (p && p > 0) priceMap.set(pair, p);
        } catch { /* keep going */ }
      }),
    );
    if (liveTickerMap) {
      for (const pair of pairs) {
        const last = liveTickerMap.get(pair)?.last;
        if (last && last > 0) priceMap.set(pair, last);
      }
    }

    for (const trade of openTrades) {
      const isLong = trade.type === "LONG";
      const sym = toMexcSymbol(trade.coin); // alias-aware (PUMP -> PUMPFUN_USDT)
      const posKey1 = `${sym}_${isLong ? 1 : 2}`;
      const posKey0 = `${sym}_0`;
      const pos = positionMap.get(posKey1) ?? positionMap.get(posKey0);
      const price = priceMap.get(trade.coin);
      // Prefer the exchange's average fill for PnL math once known.
      const bestEntry = pos && pos.avgPrice > 0 ? pos.avgPrice : trade.entryPrice;

      if (!pos) {
        if (!positionsFetchOk) {
          // Position status UNKNOWN — the exchange fetch failed this run.
          // Never fabricate a close on missing data: keep the ledger row open
          // (and managed) and retry on the next exit check.
          results.push(
            `${trade.coin}: holding (exchange positions fetch FAILED — not closed; will retry next exit check)`,
          );
          continue;
        }
        // Confirmed absent after a SUCCESSFUL fetch → closed somewhere. If this
        // row carried an exchange bracket and current price is past a level,
        // the bracket almost certainly fired it: label the close and record the
        // same ledger estimate the monitor path uses (exchange is still truth
        // for cash). Without breach evidence (manual close, liquidation,
        // price recovered) keep the generic reconciliation — no fabricated PnL.
        if (trade.exchangeStop && price && price > 0) {
          const tSl = trade.slPrice;
          const tTp = trade.tpPrice;
          let bracketTrigger: string | null = null;
          if (isLong) {
            if (price <= tSl) bracketTrigger = "Stop Loss";
            else if (tTp && price >= tTp) bracketTrigger = "Take Profit";
          } else {
            if (price >= tSl) bracketTrigger = "Stop Loss";
            else if (tTp && price <= tTp) bracketTrigger = "Take Profit";
          }
          if (bracketTrigger) {
            const expectedExit = expectedExitPrice({
              trigger: bracketTrigger as "Stop Loss" | "Take Profit",
              side: trade.type as "LONG" | "SHORT",
              slPrice: tSl,
              tpPrice: tTp,
            });
            const est = estimateExit({
              notionalUsd: trade.notionalUsd,
              entryPrice: trade.entryPrice ?? price,
              exitPrice: expectedExit,
              side: trade.type as "LONG" | "SHORT",
              slPrice: tSl,
            });
            await ctx.runMutation(api.liveEngine.markLiveClosed, {
              id: trade._id,
              exitPrice: expectedExit,
              exitTime: now,
              reason: bracketTrigger,
              pnlUsd: est.pnlUsd,
              realizedR: est.realizedR,
              feesUsd: est.fees,
            }).catch(() => {});
            closedCount++;
            results.push(
              `${trade.coin}: closed by exchange ${bracketTrigger} bracket @ ~${expectedExit.toFixed(4)} (est. ${est.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(est.pnlUsd).toFixed(2)} · verify on MEXC)`,
            );
            continue;
          }
        }
        // Position vanished with no bracket-breach evidence (manual close on
        // MEXC, exchange-side TP-SL, liquidation). Try to reconstruct REAL
        // pnl from the exchange's deal history before reconciling at $0.
        const recon = await reconstructClosedPnl({
          coin: trade.coin,
          type: trade.type,
          entryTime: trade.entryTime,
          entryPrice: trade.entryPrice,
          volContracts: trade.volContracts,
          notionalUsd: trade.notionalUsd,
          slPrice: trade.slPrice,
        });
        if (recon) {
          // NAME THE EXIT from the exchange's own fill against THIS row's
          // bracket (2026-09-22). The previous label - "Closed on exchange
          // (manual / TP-SL / liquidation)" - was a shrug that covered 47%
          // of the live book (34 of 72 exits) and identified none of them;
          // it is what hid six winners whose realizedR exceeded their own
          // recorded trailPeakR. The fill is the evidence, and a fill that
          // matches no bracket is reported as exactly that.
          const named = nameExitFromFill({
            fillPrice: recon.exitPrice,
            slPrice: trade.slPrice,
            tpPrice: trade.tpPrice,
            trailLockPrice: trade.trailLockPrice,
          });
          await ctx.runMutation(api.liveEngine.markLiveClosed, {
            id: trade._id,
            exitPrice: recon.exitPrice,
            exitTime: now,
            reason: named.name,
            pnlUsd: recon.pnlUsd,
            realizedR: recon.realizedR,
            feesUsd: recon.feesUsd,
          }).catch(() => {});
          closedCount++;
          results.push(
            `${trade.coin}: position not found on exchange — reconciled from deal history (pnl ${recon.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(recon.pnlUsd).toFixed(2)} @ ${recon.exitPrice.toFixed(4)})`,
          );
        } else {
          // No fill recoverable at all - say that, instead of guessing
          // between four causes. Row closes with no PnL, exactly as before.
          await ctx.runMutation(api.liveEngine.markLiveClosed, {
            id: trade._id,
            exitTime: now,
            reason: "Closed off-engine (no fill recovered)",
          }).catch(() => {});
          closedCount++;
          results.push(`${trade.coin}: position not found on exchange — ledger marked closed (verify on MEXC)`);
        }
        continue;
      }

      // Refine the stored entry with the exchange's average fill when known.
      if (pos.avgPrice > 0 && (!trade.entryPrice || Math.abs(pos.avgPrice - trade.entryPrice) / trade.entryPrice > 0.0005)) {
        await ctx.runMutation(api.liveEngine.refineLiveEntry, {
          id: trade._id,
          entryPrice: pos.avgPrice,
        }).catch(() => {});
      }

      if (!price || price <= 0) {
        results.push(`${trade.coin}: holding (no ticker — skipped SL/TP check)`);
        continue;
      }
      const slPrice = trade.slPrice;
      const tpPrice = trade.tpPrice;
      let trigger: string | null = null;
      if (isLong) {
        if (price <= slPrice) trigger = "Stop Loss";
        else if (tpPrice && price >= tpPrice) trigger = "Take Profit";
      } else {
        if (price >= slPrice) trigger = "Stop Loss";
        else if (tpPrice && price <= tpPrice) trigger = "Take Profit";
      }
      if (!trigger) {
        // Price recovered between the levels — clear any recorded bracket
        // breach so a later re-test restarts the backstop clock instead of
        // inheriting the old one.
        if (trade.exchangeStop && trade.bracketBreachSince != null) {
          await ctx.runMutation(api.liveEngine.setLiveBracketBreach, { id: trade._id }).catch(() => {});
        }
        results.push(`${trade.coin}: holding (${price.toFixed(4)} · SL ${slPrice.toFixed(4)} · TP ${tpPrice?.toFixed(4) ?? "—"})`);
        continue;
      }

      // Bracket rows: the exchange's own stop/TP order is the closer — never
      // race it with a second market close (one would fill, the other would
      // error against the now-empty position, and the open bracket side would
      // be canceled). The fill shows up as a missing position on the next
      // check and is reconciled above with its labeled close.
      let backstopNote: string | null = null;
      if (trade.exchangeStop) {
        const since = trade.bracketBreachSince;
        if (since != null && now - since >= BRACKET_BACKSTOP_MS) {
          // Dead-bracket backstop: a live exchange stop fills within ms of a
          // trade through the level, so a breach this old means the bracket
          // orders are gone (canceled on the exchange) — close at market
          // rather than let the position ride past its SL.
          backstopNote =
            `bracket backstop — exchange stop did not close ${trigger} within ${Math.round((now - since) / 60_000)} min`;
        } else {
          if (since == null) {
            await ctx.runMutation(api.liveEngine.setLiveBracketBreach, {
              id: trade._id,
              since: now,
            }).catch(() => {});
          }
          results.push(
            `${trade.coin}: ${trigger} level hit — exchange bracket is closing the position (ledger reconciles on the next check)`,
          );
          continue;
        }
      }

      // Place a real market close: close long = 4, close short = 2.
      const closeSide = isLong ? 4 : 2;
      const expectedExit = expectedExitPrice({
        trigger: trigger as "Stop Loss" | "Take Profit",
        side: trade.type as "LONG" | "SHORT",
        slPrice,
        tpPrice,
      });
      try {
        // Close min(our recorded size, actual position size) so a partial fill
        // or a manual downscale on the exchange can never oversize the close.
        const closeVol = pos.vol > 0 ? Math.min(trade.volContracts, pos.vol) : trade.volContracts;
        const closeRes: any = await privateRequest("POST", "/api/v1/private/order/create", {
          symbol: sym,
          price: 0, // market
          vol: closeVol,
          side: closeSide,
          type: 5,
          openType: 1,
        });
        const closeOrderId = String(closeRes?.orderId ?? "");

        // Ledger estimate — shared pure math (src/lib/live-math.ts), signed R
        // included. Scaled by the fraction actually closed when a partial or
        // downscaled position exists; exchange is truth for cash.
        const entryPx = bestEntry ?? price;
        const closeRatio = trade.volContracts > 0 ? Math.min(1, closeVol / trade.volContracts) : 1;
        const est = estimateExit({
          notionalUsd: trade.notionalUsd * closeRatio,
          entryPrice: entryPx,
          exitPrice: expectedExit,
          side: trade.type as "LONG" | "SHORT",
          slPrice: trade.slPrice,
        });

        await ctx.runMutation(api.liveEngine.markLiveClosed, {
          id: trade._id,
          exitPrice: expectedExit,
          exitTime: now,
          reason: trigger,
          pnlUsd: est.pnlUsd,
          realizedR: est.realizedR,
          feesUsd: est.fees,
          exitOrderId: closeOrderId,
        });
        closedCount++;
        results.push(
          `${trade.coin}: CLOSED ${trigger} @ ${expectedExit.toFixed(4)} (est. ${est.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(est.pnlUsd).toFixed(2)} · close order ${closeOrderId}` +
            (backstopNote ? ` · ${backstopNote}` : "") +
            ")",
        );
      } catch (e: any) {
        results.push(`${trade.coin}: ${trigger} close order FAILED — ${e?.message ?? e} (position still open)`);
      }
    }

    await ctx.runMutation(api.liveEngine.setLiveMeta, {
      lastExitAt: now,
      lastExitResult:
        `${results.length} checked · ${closedCount} closed` +
        (balanceUsd ? ` · balance ${fmtUsd(balanceUsd)}` : "") +
        (positionsFetchOk
          ? ""
          : " · ⚠ open-positions fetch failed — no positions closed (next check retries)"),
      balanceUsd,
      walletBalanceUsd: walletUsd,
    }).catch(() => {});
    return { status: "ok", checked: openTrades.length, closed: closedCount, results };
  },
});

// ── Manual close from the Live page ──

export const manualCloseLiveTrade = action({
  args: { id: v.id("liveTrades") },
  handler: async (ctx, args): Promise<{ ok: boolean; reason?: string }> => {
    const openTrades: any[] = await ctx.runQuery(api.liveEngine.getLiveOpenTrades);
    const trade = openTrades.find((t: any) => t._id === args.id);
    if (!trade) return { ok: false, reason: "trade not open" };
    if (!creds()) return { ok: false, reason: "MEXC credentials missing on deployment" };
    const isLong = trade.type === "LONG";
    const sym = toMexcSymbol(trade.coin); // alias-aware (PUMP -> PUMPFUN_USDT)
    try {
      // Actual exchange position FIRST — never submit more volume than the
      // exchange holds (mirrors the exit tick's min() guard): a partial fill
      // or a manual downscale must not produce an oversized close order. If a
      // successful fetch shows the position is already gone (manual close on
      // MEXC, TP/SL placed there, liquidation), reconcile the ledger instead
      // of erroring. If the fetch itself fails, nothing is touched.
      const positionMap = await fetchOpenPositions();
      const pos =
        positionMap.get(`${sym}_${isLong ? 1 : 2}`) ?? positionMap.get(`${sym}_0`);
      if (!pos) {
        // Position is gone. Name the exit from the exchange's deal history
        // instead of shrugging - same attribution rule as the exit tick.
        const recon = await reconstructClosedPnl({
          coin: trade.coin,
          type: trade.type,
          entryTime: trade.entryTime,
          entryPrice: trade.entryPrice,
          volContracts: trade.volContracts,
          notionalUsd: trade.notionalUsd,
          slPrice: trade.slPrice,
        });
        if (recon) {
          const named = nameExitFromFill({
            fillPrice: recon.exitPrice,
            slPrice: trade.slPrice,
            tpPrice: trade.tpPrice,
            trailLockPrice: trade.trailLockPrice,
          });
          await ctx.runMutation(api.liveEngine.markLiveClosed, {
            id: trade._id,
            exitPrice: recon.exitPrice,
            exitTime: Date.now(),
            reason: named.name,
            pnlUsd: recon.pnlUsd,
            realizedR: recon.realizedR,
            feesUsd: recon.feesUsd,
          }).catch(() => {});
          return {
            ok: true,
            reason:
              "Position already gone - " +
              named.name +
              ", reconciled from deal history (pnl " +
              (recon.pnlUsd >= 0 ? "+" : "-") +
              "$" +
              Math.abs(recon.pnlUsd).toFixed(2) +
              ").",
          };
        }
        await ctx.runMutation(api.liveEngine.markLiveClosed, {
          id: trade._id,
          exitTime: Date.now(),
          reason: "Closed off-engine (no fill recovered)",
        }).catch(() => {});
        return {
          ok: true,
          reason: "Position already gone on the exchange — ledger reconciled (no PnL recorded).",
        };
      }

      const price = await fetchTickerPrice(trade.coin);
      const closeVol = pos.vol > 0 ? Math.min(trade.volContracts, pos.vol) : trade.volContracts;
      const closeRes: any = await privateRequest("POST", "/api/v1/private/order/create", {
        symbol: sym,
        price: 0,
        vol: closeVol,
        side: isLong ? 4 : 2,
        type: 5,
        openType: 1,
      });
      const exitPx = price > 0 ? price : trade.entryPrice;
      const entryPx = pos.avgPrice > 0 ? pos.avgPrice : trade.entryPrice ?? exitPx;
      const closeRatio = trade.volContracts > 0 ? Math.min(1, closeVol / trade.volContracts) : 1;
      const est = estimateExit({
        notionalUsd: trade.notionalUsd * closeRatio,
        entryPrice: entryPx,
        exitPrice: exitPx,
        side: trade.type as "LONG" | "SHORT",
        slPrice: trade.slPrice,
      });
      await ctx.runMutation(api.liveEngine.markLiveClosed, {
        id: trade._id,
        exitPrice: exitPx,
        exitTime: Date.now(),
        reason: "Manual close",
        pnlUsd: est.pnlUsd,
        realizedR: est.realizedR,
        feesUsd: est.fees,
        exitOrderId: String(closeRes?.orderId ?? ""),
      });
      return { ok: true };
    } catch (e: any) {
      return { ok: false, reason: e?.message ?? String(e) };
    }
  },
});
