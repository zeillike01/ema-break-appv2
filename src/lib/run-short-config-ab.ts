/**
 * SHORT-VETO CONFIG A/B — replay the REAL layer2 paper book against the three
 * candidate short-side advisor configurations.
 *
 * Question (2026-09-11): the live/paper book is effectively long-only
 * (44 LONG vs 1 SHORT in the live ledger) because five short gates stack.
 * The advisor alone can prohibit every short: advisorShortThreshold=1 (any
 * single 4H flag vetoes) plus advisorMode="both" (BTC's own short verdict
 * vetoes shorts on EVERY pair). Which of these restores a tradeable short
 * side without giving up the veto's measured value?
 *
 *   CURRENT  mode="both"  LONG=2  SHORT=1   ← what both books run today
 *   both/S2  mode="both"  LONG=2  SHORT=2   ← lone MACD-hist flip no longer vetoes
 *   pair/S1  mode="pair"  LONG=2  SHORT=1   ← BTC can't unilaterally block shorts
 *   pair/S2  mode="pair"  LONG=2  SHORT=2
 *   btc/S1   mode="btc"   LONG=2  SHORT=1   ← BTC's verdict alone
 *   btc/S2   mode="btc"   LONG=2  SHORT=2
 *
 * ── VERDICT (2026-09-11) — DO NOT CHANGE advisorMode ──
 * The full 2×3 grid was run and the answer is the CURRENT setting. Restricted
 * to production stops (the `PROD-STOP` lines, which are the authoritative
 * ones): CURRENT +43.46R > both/S2 +40.32R > btc +31.98R > pair/S1 +29.04R >
 * pair/S2 +21.81R. Every alternative unblocks shorts that LOSE: pair/S1's 14
 * newly-allowed in-universe shorts are -9.56R at 14.3% WR, pair/S2's 27 are
 * -16.78R at 14.8%. btc mode is the only config that blocks net WINNERS.
 *
 * ⚠ WHY THE MIXED TOTALS LIE — read the PROD-STOP lines, not the ALLOWED ones.
 * The book spans TWO stop regimes: a 0.30%-stop cohort (21 shorts + 8 longs,
 * all inside a 75-MINUTE window on 09-02) and the ~1.5% stop both books run.
 * The 0.30% cohort holds the book's entire short edge (+28.90R of the short
 * book's +17.43R) — noise alone moves 4R at a 30bps stop. Mixed-regime R made
 * pair/S1 look like +16.34R of short edge; at production stops it is -9.56R.
 * Nearly every RRR/regime bucket is also a DATE window (LONG at 1.33R is 70% WR
 * over one stretch, at 1.50R is 4% over another), so bucket comparisons are
 * period effects, not parameter effects. Any R-multiple reported here without
 * the production-stop restriction is contaminated.
 *
 * Also settled by MFE (mfeR is populated on all 404 rows): production-stop
 * shorts peak at a mean MFE of 1.08R — 32% ever reach 1.5R, 15% reach 2R, 1%
 * reach 3R. Widening the short TP cannot help; lowering it to ~1R would need
 * 50% WR against a 50% MFE-reach rate, i.e. breakeven before fees. No short
 * RRR value fixes the short side; the problem is entry drift, not the target.
 *
 * Caveat: in-sample replay on the book that tuned these weights, and the
 * post-advisor trades in the book only exist because the advisor allowed
 * them (survivorship). Treat the short-side delta as a hypothesis to forward
 * test, not as realized PnL.
 * Methodology (no lookahead) — mirrors run-advisor-backtest.ts:
 *   1. `bun convex run mining:getAllTrades > /tmp/trades-export.json`
 *   2. Fetch 300×4H klines per traded coin + BTC (one request each).
 *   3. For every trade, reconstruct the advisor state at its SIGNAL BAR from
 *      4H bars with closeTime <= signalTime only, through the SAME pure logic
 *      (src/lib/htf-advisor.ts) with the SHIPPED vote model: strong 2 /
 *      weak 0.5 · MACD 6/14/10 weight 1 · StochRSI 14/14/3/3 · age 6 ·
 *      VWAP 3% · osc 70. The state is evaluated at threshold 1 on BOTH sides
 *      so each config's threshold can be re-applied afterwards (the verdict
 *      carries raw votes; see advisorVetoForMode).
 *   4. Classify every trade ALLOWED / VETOED per config and compare realized
 *      outcomes (stored realizedR / pnlUsd). Reported per config: whole-book
 *      allowed vs vetoed stats, the net effect (saved losses − forgone wins)
 *      and the SHORT-ONLY slice — which is the actual question.
 *
 * Caveat: in-sample replay on the book that tuned these weights, and the
 * post-advisor trades in the book only exist because the advisor allowed
 * them (survivorship). Treat the short-side delta as a hypothesis to forward
 * test, not as realized PnL.
 *
 * Usage: bun run src/lib/run-short-config-ab.ts /tmp/trades-export.json
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { LAYER1_PAIRS } from "./tracked-pairs";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type AdvisorPairState,
  type StoredAdvisorMetrics,
  type AdvisorMode,
} from "./htf-advisor";

const ADVISOR_BARS = 300; // ~50 days of 4H

// 4H klines are pure history (the replay anchors on past signalTimes), so cache
// them: the first run pays the 26 network calls, reruns are instant. Delete the
// file to force a refresh.
const K4H_CACHE = "/tmp/k4h-cache.json";

function loadK4hCache(): Record<string, Awaited<ReturnType<typeof fetchKlines>>> {
  try {
    return JSON.parse(fs.readFileSync(K4H_CACHE, "utf8"));
  } catch {
    return {};
  }
}

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";

interface Trade {
  coin: string;
  type: string;
  status?: string;
  book?: string;
  signalTime?: number;
  entryTime?: number;
  exitTime?: number;
  realizedR?: number;
  pnlUsd?: number;
  session?: string;
  entryPrice?: number;
  slPrice?: number;
}

/** True when the trade used the production stop. The book spans two stop
 *  regimes: a 0.30%-stop cohort from a 75-minute config window on 09-02 and
 *  the ~1.5% stop the books actually run. R units are NOT comparable across
 *  them, so every verdict is also reported restricted to production stops. */
function atProdStop(t: Trade): boolean {
  if (!t.entryPrice || !t.slPrice) return false;
  return (Math.abs(t.slPrice - t.entryPrice) / t.entryPrice) * 10_000 >= 100;
}

/**
 * Shipped vote model, evaluated PERMISSIVELY (threshold 1 both sides) so each
 * config's own threshold can be re-applied by advisorVetoForMode. See the
 * header comment: AdvisorPairState carries raw votes, and advisorVetoFor
 * requires (status === "veto" && votes >= threshold), so a threshold-1
 * evaluation is the correct base for re-thresholding.
 */
const BASE_CFG = {
  advisorVetoThreshold: 1,
  advisorLongThreshold: 1,
  advisorShortThreshold: 1,
  advisorDivergenceAgeBars: 6,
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
};

interface Config {
  key: string;
  label: string;
  mode: AdvisorMode;
  longTh: number;
  shortTh: number;
}

const CONFIGS: Config[] = [
  { key: "current", label: "CURRENT  both/S1", mode: "both", longTh: 2, shortTh: 1 },
  { key: "short2", label: "both/S2", mode: "both", longTh: 2, shortTh: 2 },
  { key: "pair", label: "pair/S1", mode: "pair", longTh: 2, shortTh: 1 },
  { key: "pairS2", label: "pair/S2", mode: "pair", longTh: 2, shortTh: 2 },
  { key: "btcS1", label: "btc/S1", mode: "btc", longTh: 2, shortTh: 1 },
  { key: "btcS2", label: "btc/S2", mode: "btc", longTh: 2, shortTh: 2 },
];

/** Flat (stored-doc) shape of one pair's verdicts — what the engines gate on. */
function flat(s: AdvisorPairState | undefined): StoredAdvisorMetrics | null {
  if (!s) return null;
  return {
    longStatus: s.long.status,
    longVotes: s.long.votes,
    longReasons: s.long.reasons,
    shortStatus: s.short.status,
    shortVotes: s.short.votes,
    shortReasons: s.short.reasons,
  };
}

interface Stats {
  n: number;
  wins: number;
  wr: number;
  sumR: number;
  avgR: number;
  pf: number;
  pnl: number;
}

function stats(trades: Trade[]): Stats {
  if (!trades.length) return { n: 0, wins: 0, wr: 0, sumR: 0, avgR: 0, pf: 0, pnl: 0 };
  const wins = trades.filter((t) => (t.realizedR ?? 0) > 0);
  const sumR = trades.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const grossWin = wins.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const grossLoss = Math.abs(
    trades.filter((t) => (t.realizedR ?? 0) <= 0).reduce((s, t) => s + (t.realizedR ?? 0), 0),
  );
  return {
    n: trades.length,
    wins: wins.length,
    wr: (wins.length / trades.length) * 100,
    sumR,
    avgR: sumR / trades.length,
    pf: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    pnl: trades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
  };
}

function fmt(s: Stats, label: string): string {
  const pf = s.pf === Infinity ? "∞" : s.pf.toFixed(2);
  return `${label.padEnd(9)} ${String(s.n).padStart(4)}t  WR ${s.wr.toFixed(1).padStart(5)}%  sumR ${
    s.sumR >= 0 ? "+" : ""
  }${s.sumR.toFixed(2).padStart(7)}  avgR ${s.avgR.toFixed(3).padStart(7)}  PF ${pf.padStart(5)}  PnL ${
    s.pnl >= 0 ? "+" : ""
  }$${s.pnl.toFixed(2)}`;
}

/**
 * Max drawdown of the cumulative R curve in REALIZATION order (exitTime).
 * The whole reason advisorMode="both" exists is drawdown control, so a config
 * comparison without this is incomplete: restoring shorts at flat PnL is only
 * acceptable if it does not buy back the tail it was sold to remove.
 */
function maxDrawdownR(trades: Trade[]): number {
  const ordered = [...trades].sort(
    (a, b) => (a.exitTime ?? a.entryTime ?? a.signalTime ?? 0) - (b.exitTime ?? b.entryTime ?? b.signalTime ?? 0),
  );
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const t of ordered) {
    cum += t.realizedR ?? 0;
    if (cum > peak) peak = cum;
    if (cum - peak < dd) dd = cum - peak;
  }
  return dd;
}

/** Net effect of blocking a set: saved losses − forgone wins (in $). */
function netEffect(vetoed: Trade[]): number {
  const saved = Math.abs(
    vetoed.filter((t) => (t.realizedR ?? 0) < 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
  );
  const forgone = vetoed.filter((t) => (t.realizedR ?? 0) > 0).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  return saved - forgone;
}

async function main(): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const trades = raw.filter(
    (t) =>
      t.book === "layer2" &&
      t.status === "closed" &&
      (t.type === "LONG" || t.type === "SHORT") &&
      typeof t.signalTime === "number" &&
      typeof t.realizedR === "number",
  );
  if (trades.length < 10) {
    console.error(`Only ${trades.length} usable trades — export first: bun convex run mining:getAllTrades > /tmp/trades-export.json`);
    process.exit(1);
  }

  const coins = [...new Set(trades.map((t) => t.coin))];
  const t0 = Math.min(...trades.map((t) => t.signalTime!));
  const t1 = Math.max(...trades.map((t) => t.signalTime!));
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log("  SHORT-VETO CONFIG A/B — layer2 paper book replay (no lookahead)");
  console.log(
    `  ${trades.length} closed trades · ${coins.length} coins · ${new Date(t0).toISOString().slice(0, 10)} → ${new Date(t1).toISOString().slice(0, 10)}`,
  );
  console.log("  votes: strong 2 / weak 0.5 · MACD 6/14/10 w1 · StochRSI 14/14/3/3 (%D)");
  console.log("═══════════════════════════════════════════════════════════════════════");

  // 1. 4H klines per coin + BTC (BTC is required for advisorMode "both").
  const k4h = new Map<string, Awaited<ReturnType<typeof fetchKlines>>>();
  const cache = loadK4hCache();
  const want = [...coins, "BTC"];
  const missing = want.filter((c) => !(Array.isArray(cache[c]) && cache[c].length > 150));
  for (const coin of want) {
    if (!missing.includes(coin)) k4h.set(coin, cache[coin]);
  }
  if (missing.length) {
    // Parallel: 26 sequential MEXC round-trips blows the terminal timeout.
    const got = await Promise.all(
      missing.map(async (coin) => {
        try {
          const k = await fetchKlines(coin, "4h", ADVISOR_BARS);
          if (k && k.length > 150) {
            cache[coin] = k;
            return [coin, k] as const;
          }
          console.log(`  ${coin}: insufficient 4H data (${k?.length ?? 0} bars)`);
        } catch (e: any) {
          console.log(`  ${coin}: fetch error (${e?.message ?? "?"})`);
        }
        return null;
      }),
    );
    for (const g of got) if (g) k4h.set(g[0], g[1]);
    try {
      fs.writeFileSync(K4H_CACHE, JSON.stringify(cache));
    } catch (e: any) {
      console.log(`  (cache write failed: ${e?.message ?? "?"})`);
    }
  } else {
    console.log(`  (4H klines from cache: ${K4H_CACHE})`);
  }
  const btcK = k4h.get("BTC");
  if (!btcK) {
    console.error("  BTC 4H klines unavailable — cannot evaluate advisorMode 'both'. Aborting.");
    process.exit(1);
  }

  const baseline = trades.filter((t) => t.type === "SHORT");
  const baselineStats = stats(baseline);
  const wholeStats = stats(trades);

  console.log("");
  console.log("── BASELINE (advisor off) ──");
  console.log(`  ${fmt(wholeStats, "ALL")}  maxDD ${maxDrawdownR(trades).toFixed(1)}R`);
  console.log(`  ${fmt(baselineStats, "SHORTS")}  maxDD ${maxDrawdownR(baseline).toFixed(1)}R`);

  // 2. Reconstruct state per trade, classify per config.
  const byConfig: Record<
    string,
    { allowed: Trade[]; vetoed: Trade[]; shortAllowed: Trade[]; shortVetoed: Trade[] }
  > = {};
  for (const c of CONFIGS) byConfig[c.key] = { allowed: [], vetoed: [], shortAllowed: [], shortVetoed: [] };

  let unusable = 0;
  for (const t of trades) {
    const k = k4h.get(t.coin);
    if (!k) {
      unusable++;
      continue;
    }
    const slice = k.filter((b) => b.closeTime <= t.signalTime!);
    if (slice.length < 150) {
      unusable++;
      continue;
    }
    const win = slice.slice(-200);
    const pairState = flat(evaluateAdvisor(win, BASE_CFG));

    const btcSlice = btcK.filter((b) => b.closeTime <= t.signalTime!);
    const btcState = btcSlice.length >= 150 ? flat(evaluateAdvisor(btcSlice.slice(-200), BASE_CFG)) : null;

    const side = t.type as "LONG" | "SHORT";
    for (const c of CONFIGS) {
      const th = side === "LONG" ? c.longTh : c.shortTh;
      const veto = advisorVetoForMode(pairState, btcState, side, th, c.mode);
      const bucket = byConfig[c.key];
      if (veto.status === "veto") {
        bucket.vetoed.push(t);
        if (side === "SHORT") bucket.shortVetoed.push(t);
      } else {
        bucket.allowed.push(t);
        if (side === "SHORT") bucket.shortAllowed.push(t);
      }
    }
  }

  for (const c of CONFIGS) {
    const b = byConfig[c.key];
    console.log("");
    console.log(`── ${c.label} ──`);
    console.log(`  ${fmt(stats(b.allowed), "ALLOWED")}  maxDD ${maxDrawdownR(b.allowed).toFixed(1)}R`);
    const allowedProd = b.allowed.filter(atProdStop);
    console.log(
      `  ${fmt(stats(allowedProd), "PROD-STOP")}  maxDD ${maxDrawdownR(allowedProd).toFixed(1)}R`,
    );
    console.log(`  ${fmt(stats(b.vetoed), "VETOED")}`);
    console.log(
      `  net effect of the veto: ${netEffect(b.vetoed) >= 0 ? "+" : ""}$${netEffect(b.vetoed).toFixed(2)}  (saved losses − forgone wins)`,
    );
    console.log(
      `  SHORT: allowed ${String(b.shortAllowed.length).padStart(3)}t  sumR ${b.shortAllowed
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)
        .padStart(6)}  |  vetoed ${String(b.shortVetoed.length).padStart(3)}t  sumR ${b.shortVetoed
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)
        .padStart(6)}`,
    );
  }

  // 3. What each alternative changes versus CURRENT on the short side —
  //    the numbers that actually decide the question.
  const cur = byConfig.current;
  const curShortAllowed = new Set(cur.shortAllowed.map((t) => `${t.coin}|${t.signalTime}`));
  // Only pairs the engine still scans can realize a counterfactual today —
  // the book spans coins dropped on 2026-09-03 (OP / NEAR / FARTCOIN) whose
  // unblocked PnL is unreachable, so the delta is reported BOTH ways.
  const universe = new Set(LAYER1_PAIRS);
  console.log("");
  console.log("── SHORT-SIDE DELTA vs CURRENT ──");
  for (const key of ["short2", "pair", "pairS2", "btcS1", "btcS2"]) {
    const b = byConfig[key];
    const allowedSet = new Map(b.shortAllowed.map((t) => [`${t.coin}|${t.signalTime}`, t]));
    const added = b.shortAllowed.filter((t) => !curShortAllowed.has(`${t.coin}|${t.signalTime}`));
    const removed = cur.shortAllowed.filter((t) => !allowedSet.has(`${t.coin}|${t.signalTime}`));
    const c = CONFIGS.find((x) => x.key === key)!;
    console.log(`  ${c.label}`);
    console.log(
      `    shorts ALLOWED: ${b.shortAllowed.length} (current ${cur.shortAllowed.length})  sumR ${b.shortAllowed
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)}`,
    );
    console.log(
      `    newly unblocked: ${added.length}t  sumR ${added.reduce((s, x) => s + (x.realizedR ?? 0), 0).toFixed(2)}  WR ${
        added.length ? (((added.filter((x) => (x.realizedR ?? 0) > 0).length / added.length) * 100).toFixed(1)) : "n/a"
      }%  PnL $${added.reduce((s, x) => s + (x.pnlUsd ?? 0), 0).toFixed(2)}`,
    );
    const addedIn = added.filter((x) => universe.has(x.coin));
    console.log(
      `      …of which IN-UNIVERSE: ${addedIn.length}t  sumR ${addedIn
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)}  WR ${
        addedIn.length ? (((addedIn.filter((x) => (x.realizedR ?? 0) > 0).length / addedIn.length) * 100).toFixed(1)) : "n/a"
      }%  PnL $${addedIn.reduce((s, x) => s + (x.pnlUsd ?? 0), 0).toFixed(2)}`,
    );
    // CONCENTRATION: an edge carried by a couple of full-TP trades is a
    // different claim from one spread across the sample. Split the big winners
    // out so the verdict can't quietly rest on 4-5 fills.
    const bigIn = addedIn.filter((x) => (x.realizedR ?? 0) >= 3);
    const restIn = addedIn.filter((x) => (x.realizedR ?? 0) < 3);
    console.log(
      `      concentration: ${bigIn.length}t >=+3R carry ${bigIn
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)}R  ·  other ${restIn.length}t carry ${restIn
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)}R  [${bigIn.map((x) => `${x.coin} ${(x.realizedR ?? 0).toFixed(1)}R`).join(", ")}]`,
    );
    console.log(`    newly blocked:   ${removed.length}t  sumR ${removed.reduce((s, x) => s + (x.realizedR ?? 0), 0).toFixed(2)}`);
    // The delta-restricted view: the mixed total above is dominated by the
    // 09-02 0.30%-stop cohort, so this is the number that decides the change.
    const addedProd = addedIn.filter(atProdStop);
    const vetoProd = b.shortVetoed.filter(atProdStop);
    console.log(
      `    IN-UNIVERSE @ production stop: unblocked ${addedProd.length}t  sumR ${addedProd
        .reduce((s, x) => s + (x.realizedR ?? 0), 0)
        .toFixed(2)}  WR ${
        addedProd.length ? (((addedProd.filter((x) => (x.realizedR ?? 0) > 0).length / addedProd.length) * 100).toFixed(1)) : "n/a"
      }%  |  vetoed ${vetoProd.length}t  sumR ${vetoProd.reduce((s, x) => s + (x.realizedR ?? 0), 0).toFixed(2)}`,
    );
    if (added.length) {
      console.log(
        `      unblocked trades: ${added
          .slice(0, 12)
          .map((x) => `${x.coin} ${(x.realizedR ?? 0) >= 0 ? "+" : ""}${(x.realizedR ?? 0).toFixed(2)}R`)
          .join(", ")}${added.length > 12 ? ` … +${added.length - 12} more` : ""}`,
      );
    }
  }

  console.log("");
  console.log(`  trades without reusable 4H history: ${unusable}`);
  console.log("");
  console.log("  NOTE: in-sample replay on the book that tuned these weights; the");
  console.log("  post-advisor trades only exist because the advisor allowed them");
  console.log("  (survivorship). Forward-test the winner, don't size on this.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
