/**
 * ADVISOR SCORECARD — replay the exact HTF advisor detector over historical
 * 4H bars and score every veto decision against REAL closed-trade outcomes.
 *
 * Answers the user's question directly:
 *   1. How many trades did the advisor veto that turned out to be LOSSES
 *      (good vetoes) vs WINNERS (bad vetoes)?
 *   2. Does it veto winning trades too?
 *
 * Method: for each layer2 closed trade, look up the pair's advisor reading
 * AS OF the trade's signalTime (replayed bar-by-bar from the same 4H klines
 * the advisor consumes, using the imported evaluateAdvisor — zero math
 * duplication). Each pair gets ONE MEXC fetch; the replay is O(bars) after
 * that. Config mirrors the live paper book (SHORT threshold 1, LONG 2,
 * mode "both" = pair OR BTC blocks). BTC's 1H regime is NOT part of veto
 * logic, so no extra fetches needed.
 *
 * Run: bun scripts/advisor-scorecard.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "../src/lib/htf-advisor";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

// Live paper-book thresholds (read from the stored config; defaults mirror getConfig).
const cfg: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfg?.advisorShortThreshold === "number" ? cfg.advisorShortThreshold : 1;
const LONG_TH = typeof cfg?.advisorLongThreshold === "number" ? cfg.advisorLongThreshold : 2;
const MODE = (cfg?.advisorMode ?? "both") as "pair" | "btc" | "both";
console.log(
  `config: SHORT veto @ ${SHORT_TH}v, LONG veto @ ${LONG_TH}v, mode=${MODE}\n`
);

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const trades = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime)
  .sort((a, b) => a.signalTime - b.signalTime);
console.log(`closed layer2 trades with signalTime: ${trades.length}\n`);

// Advisor history coverage (for the honest-caveat)
const btcHist: any[] = await client
  .query((api as any).advisor.getBtcHistory, {})
  .catch(() => []);
const histSpan =
  btcHist.length > 0
    ? `${new Date(btcHist[0].barTime).toISOString().slice(0, 10)} → ${new Date(
        btcHist[btcHist.length - 1].barTime
      ).toISOString().slice(0, 10)}`
    : "empty";
console.log(`(reference) BTC advisor history spans: ${histSpan}\n`);

// ── Replay setup ──
const pairs = [...new Set(trades.map((t) => t.coin))];
const BAR_MS = 4 * 3600 * 1000;

type Row = ReturnType<typeof evaluateAdvisor> & {};
/** evaluateAdvisor returns the nested live shape ({long:{status,votes}});
 *  the gate functions read the FLAT stored doc shape. Map it identically to
 *  advisor.ts's toStored so the replay verdicts match the live engine. */
const toFlat = (s: Row): StoredAdvisorMetrics => ({
  price: s.price, barTime: s.barTime, rsi: s.rsi, cmf: s.cmf, vwapDistPct: s.vwapDistPct,
  rsiBear: s.rsiBear, rsiBull: s.rsiBull, obvBear: s.obvBear, obvBull: s.obvBull,
  adBear: s.adBear, adBull: s.adBull, cmfBear: s.cmfBear, cmfBull: s.cmfBull,
  vwapExhaustLong: s.vwapExhaustLong, vwapExhaustShort: s.vwapExhaustShort,
  thinZoneLong: s.thinZoneLong, thinZoneShort: s.thinZoneShort,
  longStatus: s.long.status, longVotes: s.long.votes,
  shortStatus: s.short.status, shortVotes: s.short.votes,
  longReasons: s.long.reasons, shortReasons: s.short.reasons,
});
const replayCache = new Map<string, { barTimes: number[]; rows: Row[] }>();

const scorecard = { vetoed: 0, goodVeto: 0, badVeto: 0, vetoPnl: 0, vetoWinPnl: 0, allowed: 0, allowedPnl: 0, allowedLosses: 0, allowedWins: 0 };
const missedBySide: Record<string, { n: number; pnl: number }> = { LONG: { n: 0, pnl: 0 }, SHORT: { n: 0, pnl: 0 } };
const vetoedBySide: Record<string, { n: number; good: number; bad: number; pnl: number }> = {
  LONG: { n: 0, good: 0, bad: 0, pnl: 0 },
  SHORT: { n: 0, good: 0, bad: 0, pnl: 0 },
};

let fetched = 0;
for (const pair of pairs) {
  let klines;
  try {
    klines = await fetchKlines(pair, "4h", 400);
  } catch (e: any) {
    console.log(`${pair}: kline fetch failed (${e?.message ?? "?"}) — trades skipped`);
    continue;
  }
  fetched++;
  const { barTimes, rows } = (() => {
    const barTimes: number[] = [];
    const rows: Row[] = [];
    for (let i = 119; i < klines.length; i++) {
      const state = evaluateAdvisor(klines.slice(0, i + 1), {
        advisorVetoThreshold: 2,
        advisorLongThreshold: LONG_TH,
        advisorShortThreshold: SHORT_TH,
        advisorDivergenceAgeBars: 6,
        advisorVwapExtremePct: 3,
        advisorRsiExtreme: 70,
        advisorStrongWeight: 2,
        advisorWeakWeight: 0.5,
      } as any);
      if (state) {
        barTimes.push(klines[i].closeTime);
        rows.push(state);
      }
    }
    return { barTimes, rows };
  })();
  replayCache.set(pair, { barTimes, rows });

  const btcReplay = replayCache.get("BTC");
  const asOf = (t: number): Row | null => {
    const c = replayCache.get(pair)!;
    // Last row whose bar CLOSED at or before the trade's signal time.
    let lo = 0,
      hi = c.barTimes.length - 1,
      idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (c.barTimes[mid] <= t) {
        idx = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return idx === -1 ? null : c.rows[idx];
  };
  const btcAsOf = (t: number): Row | null => {
    if (!btcReplay) return null;
    let lo = 0,
      hi = btcReplay.barTimes.length - 1,
      idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (btcReplay.barTimes[mid] <= t) {
        idx = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return idx === -1 ? null : btcReplay.rows[idx];
  };

  for (const t of trades.filter((tr) => tr.coin === pair)) {
    const pr = asOf(t.signalTime);
    const br = btcAsOf(t.signalTime);
    const v = advisorVetoForMode(
      (pr ? toFlat(pr as any) : null) as StoredAdvisorMetrics | null,
      (br ? toFlat(br as any) : null) as StoredAdvisorMetrics | null,
      t.type,
      t.type === "SHORT" ? SHORT_TH : LONG_TH,
      MODE
    );
    const pnl = t.pnlUsd ?? 0;
    if (v.status === "veto") {
      scorecard.vetoed++;
      vetoedBySide[t.type].n++;
      vetoedBySide[t.type].pnl += pnl;
      if (pnl <= 0) {
        scorecard.goodVeto++;
        vetoedBySide[t.type].good++;
      } else {
        scorecard.badVeto++;
        vetoedBySide[t.type].bad++;
        scorecard.vetoWinPnl += pnl;
      }
      scorecard.vetoPnl += pnl;
    } else {
      scorecard.allowed++;
      scorecard.allowedPnl += pnl;
      if (pnl <= 0) scorecard.allowedLosses++;
      else scorecard.allowedWins++;
    }
  }
}
console.log(`pairs replayed: ${fetched}/${pairs.length}\n`);
console.log("=== ADVISOR SCORECARD (replayed over the full closed book) ===");
console.log(`trades the advisor WOULD HAVE VETOED : ${scorecard.vetoed} (PnL avoided: $${scorecard.vetoPnl.toFixed(2)})`);
console.log(`  ✅ good vetoes (were losses)        : ${scorecard.goodVeto}`);
console.log(`  ❌ bad vetoes (were WINNERS)        : ${scorecard.badVeto}  (PnL given up: $${scorecard.vetoWinPnl.toFixed(2)})`);
console.log(`trades the advisor WOULD HAVE ALLOWED : ${scorecard.allowed} (PnL: $${scorecard.allowedPnl.toFixed(2)})`);
console.log(`  losses still allowed through        : ${scorecard.allowedLosses}`);
console.log(`  wins kept                           : ${scorecard.allowedWins}`);
const wrVetoedPnl = scorecard.vetoPnl;
const wrTotalPnl = scorecard.vetoPnl + scorecard.allowedPnl;
console.log(`\nnet effect: book PnL $${wrTotalPnl.toFixed(2)} → $${scorecard.allowedPnl.toFixed(2)} (advisor adds $${(scorecard.allowedPnl - wrTotalPnl).toFixed(2)})`);
console.log(`veto precision: ${scorecard.vetoed ? ((scorecard.goodVeto / scorecard.vetoed) * 100).toFixed(0) : "—"}% of vetoes were real losses`);

// side breakdown
console.log("\n=== By side ===");
for (const s of ["LONG", "SHORT"]) {
  const v = vetoedBySide[s];
  console.log(`${s.padEnd(5)} vetoes: ${String(v.n).padStart(3)}  (good ${v.good} / bad ${v.bad})  avoided PnL $${v.pnl.toFixed(2)}`);
}

// examples of bad vetoes — need per-trade detail, so re-run quickly for LONG/SHORT misses
console.log("\n=== Winners the advisor would have blocked (bad vetoes) ===");
for (const pair of pairs) {
  const c = replayCache.get(pair);
  if (!c) continue;
  const btcReplay = replayCache.get("BTC");
  for (const t of trades.filter((tr) => tr.coin === pair && (tr.pnlUsd ?? 0) > 0)) {
    const asOfIdx = (cache: { barTimes: number[] }, tt: number) => {
      let lo = 0, hi = cache.barTimes.length - 1, idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cache.barTimes[mid] <= tt) { idx = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return idx === -1 ? null : idx;
    };
    const pi = asOfIdx(c, t.signalTime);
    const bi = btcReplay ? asOfIdx(btcReplay, t.signalTime) : -1;
    const v = advisorVetoForMode(
      pi == null || pi === -1 ? null : (toFlat(c.rows[pi]) as StoredAdvisorMetrics),
      !btcReplay || bi == null || bi === -1 ? null : (toFlat(btcReplay.rows[bi]) as StoredAdvisorMetrics),
      t.type,
      t.type === "SHORT" ? SHORT_TH : LONG_TH,
      MODE
    );
    if (v.status === "veto") {
      const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
      console.log(`${d}  ${t.coin.padEnd(9)} ${t.type.padEnd(5)} pnl=$${(t.pnlUsd ?? 0).toFixed(2).padStart(7)}  R=${t.realizedR?.toFixed(2) ?? "—"}  [${v.source}] ${v.votes}v: ${v.reasons.slice(0, 2).join("; ").slice(0, 90)}`);
    }
  }
}
