/**
 * WOLFE BOOK BACKFILL (2026-10-08) — fill every reconstructible field on
 * wolfe rows from historical MEXC data, using the repo's own helpers so
 * values match what entry/close-time code would have written:
 * - session / regime / volPct: same trade-context helpers the mining
 *   backfill uses (sessionOf / regimeFrom4hBars / atrPctOf).
 * - volRatioAtEntry / atrPctAtEntry / btcTrendAtEntry / btcChange1h /
 *   btcSlopeRaw: same formulas as backfillKlineFields.
 * - fundingRate: first settlement at/after entry (fundingRateAtEntry).
 * - entrySlippageBps: 0 — wolfe fills ARE the signal-bar close by design.
 * - HTF market structure (2026-10-08): htfTrend1h, htfEma20/50_4h, htfVol4h,
 *   htfVol4hAvg, distToSwingSr — EXACT buildTradeEnrichment formulas over
 *   history-anchored bars (closeTime <= entryTime), so old rows match what
 *   entry-time code writes on new rows.
 * - closed rows: full-life excursion (computeExcursion over held 15m bars)
 *   → mfeR/maeR/capture, durationBucket+barsHeld from hold time,
 *   fundingCostUsd = completed 8h windows × 0.01% × notional.
 *
 * NOT reconstructible (ticker/depth snapshots, gone forever): spreadPct,
 * bidAskImbalance, oiAtEntry, htf* levels, distToSwingSr, signalPrice,
 * volAtExit, btc/ethMoveDuringTrade (exit-moment reads), churn. New rows
 * get these at entry/close time; old rows keep them missing.
 *
 * Usage: bun run src/lib/backfill-wolfe-book.ts        (dry run, prints)
 *        APPLY=1 bun run src/lib/backfill-wolfe-book.ts (patches deployment)
 */
import { sessionOf, regimeFrom4hBars, atrPctOf, adx14Of } from "./trade-context";
import {
  fetchKlines,
  fetchFundingRateHistory,
  fundingRateAtEntry,
} from "./mexc/mexcFetchers";
import { computeExcursion, captureRatio } from "./exit-telemetry";

const DEPLOYMENT = process.env.MINING_CONVEX_URL ?? "https://tacit-cow-15.convex.cloud";
const APPLY = process.env.APPLY === "1";

type Raw = Record<string, any>;

async function call(kind: "query" | "mutation", fn: string, args: Raw): Promise<any> {
  const res = await fetch(`${DEPLOYMENT}/api/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: fn, args, format: "json" }),
  });
  const body = (await res.json()) as any;
  if (body.status !== "success")
    throw new Error(`${fn} -> ${body.errorMessage ?? JSON.stringify(body).slice(0, 300)}`);
  return body.value;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

async function main() {
  const rows = (await call("query", "paperTrading:getBookTrades", { book: "wolfe" })) as Raw[];
  if (!rows.length) throw new Error("no wolfe rows");
  const coins = [...new Set(rows.map((t) => String(t.coin)))];

  // One fetch set per coin; entries are Oct-2026, well inside these windows.
  const H: Record<string, { k15: Raw[]; k4h: Raw[]; k1h: Raw[] }> = {};
  for (const coin of coins) {
    const [k15, k4h, k1h] = await Promise.all([
      fetchKlines(coin, "15m", 500).catch(() => []),
      fetchKlines(coin, "4h", 80).catch(() => []),
      fetchKlines(coin, "1h", 60).catch(() => []),
    ]);
    H[coin] = { k15: k15 as Raw[], k4h: k4h as Raw[], k1h: k1h as Raw[] };
  }
  const btc1h = (await fetchKlines("BTC", "1h", 720).catch(() => [])) as Raw[];
  const funding: Record<string, Array<{ rate: number; settleTime: number }>> = {};
  for (const coin of coins) {
    try {
      const earliest = Math.min(...rows.filter((t) => t.coin === coin).map((t) => t.entryTime));
      funding[coin] = await fetchFundingRateHistory(coin, earliest);
    } catch {
      funding[coin] = [];
    }
  }

  let patched = 0;
  for (const t of rows) {
    const u: Raw = {};
    const h = H[t.coin]!;
    const entryTime = num(t.entryTime) ?? 0;
    const k15closed = h.k15.filter((k) => k.closeTime <= entryTime);
    const k4hclosed = h.k4h.filter((k) => k.closeTime <= entryTime);

    if (t.session == null) u.session = sessionOf(num(t.signalTime) ?? entryTime);
    if (t.regime == null) {
      const r = regimeFrom4hBars(k4hclosed as any);
      if (r != null) u.regime = r;
    }
    if (t.volPct == null) {
      const v = atrPctOf(k15closed as any);
      if (v != null) u.volPct = v;
    }
    if (t.volRatioAtEntry == null && k15closed.length >= 21) {
      let s = 0;
      for (let j = k15closed.length - 21; j < k15closed.length - 1; j++) s += k15closed[j].volume;
      if (s / 20 > 0) u.volRatioAtEntry = +(k15closed[k15closed.length - 1].volume / (s / 20)).toFixed(3);
    }
    if (t.atrPctAtEntry == null && k15closed.length >= 15) {
      let s = 0;
      for (let i = k15closed.length - 14; i < k15closed.length; i++)
        s += Math.max(
          k15closed[i].high - k15closed[i].low,
          Math.abs(k15closed[i].high - k15closed[i - 1].close),
          Math.abs(k15closed[i].low - k15closed[i - 1].close),
        );
      const px = k15closed[k15closed.length - 1].close;
      if (px > 0) u.atrPctAtEntry = +((s / 14 / px) * 100).toFixed(4);
    }
    const btcClosed = btc1h.filter((k) => k.closeTime <= entryTime);
    if ((t.btcTrendAtEntry == null || t.btcChange1h == null) && btcClosed.length >= 20) {
      const closes = btcClosed.map((k) => k.close);
      const kf = 2 / 21;
      let ema = closes[0];
      const slopes: number[] = [];
      for (let i = 1; i < closes.length; i++) {
        const prev = ema;
        ema = closes[i] * kf + ema * (1 - kf);
        if (prev > 0) slopes.push((ema - prev) / prev);
      }
      if (t.btcTrendAtEntry == null && slopes.length >= 5) {
        const sorted = [...slopes].sort((a, b) => a - b);
        const cur = slopes[slopes.length - 1];
        u.btcTrendAtEntry = cur > sorted[Math.floor(sorted.length * 0.67)] ? "up" : cur < sorted[Math.floor(sorted.length * 0.33)] ? "down" : "chop";
        u.btcSlopeRaw = +cur.toFixed(8);
      }
      if (t.btcChange1h == null && closes.length >= 2)
        u.btcChange1h = +(((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2]) * 100).toFixed(4);
    }
    if (t.fundingRate == null) {
      const m = fundingRateAtEntry(funding[t.coin] ?? [], entryTime);
      if (m) u.fundingRate = m.rate;
    }
    // Wolfe fills ARE the signal-bar close — slippage is structurally zero.
    if (t.entrySlippageBps == null) u.entrySlippageBps = 0;
    const k1hclosed = h.k1h.filter((k) => k.closeTime <= entryTime);
    // Trend strength (spec §2): same Wilder's ADX(14) the tick stores.
    if (t.adx14_1h == null) {
      const a = adx14Of(k1hclosed as any);
      if (a != null) u.adx14_1h = a;
    }

    // HTF block: verbatim buildTradeEnrichment math, history-anchored.
    if (t.htfTrend1h == null && k1hclosed.length >= 20) {
      const c = k1hclosed.map((k) => k.close);
      let e = c[0];
      const k1 = 2 / 21;
      for (let i = 1; i < c.length; i++) e = c[i] * k1 + e * (1 - k1);
      const prev = c[c.length - 2] ?? e;
      u.htfTrend1h = e > prev ? "up" : e < prev ? "down" : "flat";
    }
    if (k4hclosed.length >= 50) {
      const closes = k4hclosed.map((k) => k.close);
      if (t.htfEma20_4h == null) {
        let e = closes[0];
        const k20 = 2 / 21;
        for (let i = 1; i < closes.length; i++) e = closes[i] * k20 + e * (1 - k20);
        u.htfEma20_4h = +e.toFixed(8);
      }
      if (t.htfEma50_4h == null) {
        let e = closes[0];
        const k50 = 2 / 51;
        for (let i = 1; i < closes.length; i++) e = closes[i] * k50 + e * (1 - k50);
        u.htfEma50_4h = +e.toFixed(8);
      }
      const vols = k4hclosed.map((k) => k.volume);
      if (t.htfVol4h == null) u.htfVol4h = vols[vols.length - 1];
      if (t.htfVol4hAvg == null && vols.length >= 1)
        u.htfVol4hAvg = vols.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, vols.length);
      if (t.distToSwingSr == null) {
        const recent = k4hclosed.slice(-20);
        const swH = Math.max(...recent.map((k) => k.high));
        const swL = Math.min(...recent.map((k) => k.low));
        const px = closes[closes.length - 1];
        if (px > 0)
          u.distToSwingSr = +(Math.min(Math.abs(px - swH) / px * 100, Math.abs(px - swL) / px * 100)).toFixed(4);
      }
    }

    if (t.status === "closed") {
      const exitTime = num(t.exitTime) ?? 0;
      if ((t.mfeR == null || t.maeR == null) && exitTime > entryTime) {
        const held = h.k15.filter((k) => k.closeTime > entryTime && k.closeTime <= exitTime);
        if (held.length > 0) {
          const exc = computeExcursion(
            { type: t.type, entryPrice: t.entryPrice, slPrice: t.slPrice, entryTime },
            held.map((k) => ({ high: k.high, low: k.low, closeTime: k.closeTime })),
          );
          u.mfeR = +exc.mfeR.toFixed(4);
          u.maeR = +exc.maeR.toFixed(4);
          const cap = captureRatio(num(t.realizedR) ?? NaN, exc.mfeR);
          if (cap != null) u.mfeCaptureRatio = cap;
        }
      }
      if (t.barsHeld == null || t.durationBucket == null) {
        const bars = Math.round((exitTime - entryTime) / 900_000);
        if (t.barsHeld == null) u.barsHeld = bars;
        if (t.durationBucket == null) u.durationBucket = bars <= 4 ? "fast" : bars <= 16 ? "medium" : "slow";
      }
      if (t.fundingCostUsd == null && exitTime > entryTime) {
        const windows = Math.floor((exitTime - entryTime) / (8 * 3_600_000));
        u.fundingCostUsd = +(windows * 0.0001 * t.entryPrice * t.sizeCoin).toFixed(6);
      }
    }

    const keys = Object.keys(u);
    console.log(`${t.status === "closed" ? "CLOSED" : "OPEN"} ${t.coin} ${t.type}: ${keys.length ? keys.map((k) => `${k}=${u[k]}`).join(" ") : "(complete)"}`);
    if (APPLY && keys.length > 0) {
      await call("mutation", "paperTrading:patchTradeFields", { tradeId: t._id, ...u });
      patched++;
    }
  }
  console.log(APPLY ? `patched ${patched}/${rows.length} rows` : `dry run — set APPLY=1 to write (${rows.length} rows scanned)`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
