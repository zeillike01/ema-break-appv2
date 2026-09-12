/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - layer1-market-data: 5 min (fetches MEXC data for 20 pairs)
 *   - layer2-strategy: 15m BAR-ALIGNED (fires 1 min after each 15m candle
 *     closes — :01/:16/:31/:46 UTC — so entries act on the just-closed candle
 *     instead of an arbitrary phase that could lag the close by up to ~14 min)
 *   - layer2-exit-tick: 5 min (checks SL/TP for open Layer 2 trades)
 *   - live-entry: SAME bar-aligned schedule as paper (:01/:16/:31/:46 UTC) —
 *     real MEXC orders, only when the live bot is armed from the /live page
 *     AND MEXC creds are configured
 *   - live-exit: 15m BAR-ALIGNED (:01/:16/:31/:46 — same slot as entries;
 *     exchange brackets do the real SL/TP work, this tick is the backstop)
 *   - scalper-tick: DISABLED (paused)
 *
 * Removed: meanrev, ravs, session-spike, volume-spike, fibonacci (2026-09)
 *
 * Free tier: 1M calls/month. Rough monthly estimate (see the 2026-09 I/O
 * audit in the git history / conversation): L1 at 5 min × 20 pairs ≈ 184K
 * function calls, strategy tick ≈ 15K, exit tick ≈ 18K.
 *
 * I/O: exit tick slowed from 2 min → 5 min (2026-09) because re-reading
 * ~25 open trades every 2 min was ~650MB/month of Database I/O — the single
 * biggest line on the free-tier meter. 5-min checks still resolve exits on
 * the same 15m-bar logic.
 *
 * ── CRON GATE ──
 * Paper + live engines run on the single managed deployment (tacit-cow-15),
 * which has CRONS_ENABLED=1. The gate registers crons ONLY where
 * CRONS_ENABLED == "1", so a stale deployment that happens to receive a push
 * can't run its own engine in parallel.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";
import { internal } from "./_generated/api";

const CRONS_ENABLED = process.env.CRONS_ENABLED === "1";

const crons = cronJobs();

if (CRONS_ENABLED) {
  // ── TWO-LAYER STRATEGY ENGINE ──
  // Layer 1: Market Data Engine — fetches MEXC data, computes fast metrics
  // Layer 2: Strategy Engine — reads metrics, scores, qualifies signals
  //
  // Layer 1 at 5min: the per-pair upsert loop was ~184K calls/month; since
  // 2026-09 marketDataTick writes ONE layer1Ticks doc per tick instead (288
  // writes/month — see marketData.recordLayer1Tick), which is what removed
  // Layer 1 from the top of the function-call meter.

  crons.interval(
    "layer1-market-data",
    { minutes: 5 },
    api.marketData.marketDataTick,
    {},
  );

  // 2026-09-07 (Option A): the interval anchor drifted ~7 min past the 15m
  // candle grid, so live entries fired ~7 min after the signal bar closed
  // (paper was faster by luck of its own anchor). Bar-aligned unix cron:
  // fire 1 min after each 15m close (:00/:15/:30/:45 UTC + 1). NOT at the
  // boundary itself — MEXC needs a few seconds to finalize the closed candle,
  // and a scan at the exact close would read the PREVIOUS bar, dedupe the
  // signal, and skip until the next fire (15 min late). ~60s margin makes
  // every signal actionable on the first scan after its bar closes.
  crons.cron(
    "layer2-strategy",
    "1,16,31,46 * * * *",
    api.strategyEngine.strategyTick,
    {},
  );

  // Layer 2 Exit Scanner — checks SL/TP for all open Layer 2 trades every 5 min
  // strategyTick enters; this exits. Separate cron so exits resolve faster.
  crons.interval(
    "layer2-exit-tick",
    { minutes: 5 },
    api.strategyEngine.resolveLayer2Exits,
    {},
  );

  // ── HTF ADVISOR (2026-09-08) ──
  // 4H divergence / volume-exhaustion layer read by strategyTick. Bar-
  // ALIGNED to the 4H close (1 min after 00/04/08/12/16/20 UTC) — every
  // input is a CLOSED 4H bar, so running more often would recompute
  // identical results (an hourly cron re-fetched all 20 pairs 3x per bar
  // for nothing). 6 runs/day = 4x fewer MEXC fetches and doc writes vs the
  // original 60-min cadence. A 30-min dedupe guard in advisorTick also
  // makes the panel's manual "Run now" a zero-fetch no-op right after a
  // cron fire. The strategy tick reads the newest batched doc per run (zero
  // extra per-entry MEXC calls). Docs pruned to <48h on insert.
  crons.cron(
    "advisor-htf-tick",
    "1 0,4,8,12,16,20 * * *",
    api.advisor.advisorTick,
    {},
  );

  // ── 1H ADVISOR (2026-09-12) ──
  // The SAME detector on 1H bars (pass { interval: "1h" }): fires hourly at
  // :03 — 1 min after each 1H close + 2 min clear of the 4H tick in the
  // shared hours (00/04/08/12/16/20 UTC) so the two layers never race.
  // Writes to the same advisorTicks table with interval="1h"; getAdvisorState
  // filters per interval, and strategyTick/liveBroker only read the 1H doc
  // when the book's advisor1hEnabled is on. 30-min dedupe guard in
  // advisorTick makes a manual "Run now" right after the cron a no-op.
  crons.cron(
    "advisor-1h-tick",
    "3 * * * *",
    api.advisor.advisorTick,
    { interval: "1h" },
  );

  // ── PROXY BOOK (2026-09-12) ──
  // An INDEPENDENT paper book (book="proxy", its own paperAccount + config
  // row) trading the proxy entry mechanic — 15m EMA7/30 + MACD 12/26/10
  // histogram flip. See convex/proxyEngine.ts for why it exists and exactly
  // which gates it does/doesn't share with layer2.
  // Entries reuse the layer2 slot (:01/:16/:31/:46) so both books evaluate the
  // SAME closed bar; exits run every 5 min like the layer2 exit tick.
  // I/O (corrected 2026-09-12 — the first number here was off by ~30×): one
  // MEXC kline request per pair per 15m tick = 25 × 96 × 30 ≈ 72K kline calls/
  // month while the book is enabled, and it lands on the SAME minute as
  // layer2's strategyTick, so the 15m-minute fetch volume doubles with it (not
  // cached — lib/mexc/mexcFetchers.fetchKlines hits the exchange each call).
  // It does its own fetches by design: folding it into strategyTick would have
  // coupled this book to layer2's early-return gates, and a book that stops
  // trading when another book's gates trip is not an independent record.
  crons.cron(
    "proxy-entry-tick",
    "1,16,31,46 * * * *",
    api.proxyEngine.proxyTick,
    {},
  );

  crons.interval(
    "proxy-exit-tick",
    { minutes: 5 },
    api.proxyEngine.proxyExitTick,
    {},
  );

  // ── LIVE MEXC ENGINE (separate page/route, same Layer 2 auto-bot) ──
  // Entries mirror paper layer2-strategy (15m cadence, identical scoring
  // inputs); exits mirror layer2-exit-tick (5m). Both early-return cheaply
  // when the live bot is stopped or creds are absent — the tick body gates
  // itself on liveAccount.enabled before any private API call.
  crons.cron(
    "live-entry",
    "1,16,31,46 * * * *",
    api.liveBroker.liveEntryTick,
    {},
  );
  // live-exit (2026-09-09): 5 min → 15m BAR-ALIGNED (same :01/:16/:31/:46
  // slot as entries). Safe because the SL/TP brackets are attached ON the
  // exchange — this tick is the backstop (bracket-failure recovery + ledger
  // settlement), not the primary protection, so checking at each 15m close
  // cuts its reads 3x (288 → 96/day) with zero additional risk. Paper's
  // exit tick stays at 5 min: it has NO exchange bracket, so it is the
  // primary exit path there.
  crons.cron(
    "live-exit",
    "1,16,31,46 * * * *",
    api.liveBroker.liveExitTick,
    {},
  );

  // ── DAILY DATA PRUNE ──
  // Convex has no TTL index, so history growth is bounded by an explicit
  // scheduled mutation: legacy layer1Ticks rows and other recurring tables
  // are cleaned up daily.
  crons.interval(
    "cleanup-layer1-ticks",
    { hours: 24 },
    internal.cleanup.pruneLayer1Ticks,
    {},
  );
  // Drain the legacy per-pair marketMetrics rows (no longer written after the
  // batched-tick switch) so the old table doesn't linger forever.
  crons.interval(
    "cleanup-market-metrics",
    { hours: 24 },
    internal.cleanup.pruneMarketMetrics,
    {},
  );
  // Cap the strategySignals audit log. NOTE: logSignal only runs on ENTRY
  // (never for gate-blocked signals), so a quiet log means no entries — not
  // a stalled scanner. See the note on pruneStrategySignals for the details.
  crons.interval(
    "cleanup-strategy-signals",
    { hours: 24 },
    internal.cleanup.pruneStrategySignals,
    {},
  );

  // SCALPER — DISABLED
  // crons.interval(
  //   "mexc-scalper-tick",
  //   { minutes: 2 },
  //   api.book45.ScalperScan,
  //   {},
  // );
}

export default crons;
