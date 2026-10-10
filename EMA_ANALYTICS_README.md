# EMA analytics layer — field reference

Instrumentation only. Nothing in this layer gates, scores, sizes, or exits a
trade. Every writer is a **separate scheduled mutation** (`ctx.scheduler.runAfter(0, …)`)
and every call site is wrapped so a logging failure cannot block, alter, or roll
back a trade. Where the trading path calls a helper (`recordSystemEvent`,
`recordConfigChangeFor`, `scheduleExecRecord`, `scheduleEntryRecordByKey`), the
helper catches internally and returns a boolean.

`schema.ts` has `schemaValidation: false`, so these tables are documentation +
index definitions, not enforcement.

## Documents (one per tick), written by `convex/candidateLog.ts`

| Table | Key | Notes |
|---|---|---|
| `candidateLog` | `(tickTs, book)` upsert | One doc per tick per book covering **all pairs**. Retained 30 days. |
| `layer1Ticks` | `timestamp` | Pre-existing batched L1 doc; `candidateLog` copies its shape. |
| `oiTicks` | `timestamp` | Slim OI series. |

### `candidateLog.rows[pair]` — short keys, see `src/lib/ema-instrumentation.ts`

| Key | Meaning |
|---|---|
| `sd` | direction: `"LONG"` \| `"SHORT"` \| `null` (no side → not a candidate) |
| `ls` / `ss` | long score / short score (the winner is the one matching `sd`) |
| `c` | score components: `[{ k, v }]` — ema, gap, imbalance, flow, funding, spread, atrSpike, vol, … |
| `g` | every gate, evaluated **without short-circuiting**: `{ s, v, n }` |
| `fb` / `ab` | `firstBlocker` / `allBlockers` (gate keys) |
| `m` | by-value copy of the L1 metric inputs (`src/lib/ema-instrumentation.ts` `MetricSnapshot`) |
| `st` | **state** skips, kept apart from signal skips: `[{ k, v }]` — cooldown, openPos, blocklist, klines, integrity, signalBar |
| `tk` | taken (the book entered this candidate) |
| `ap` | A+ setup flag |
| `sb` | signal bar time |
| `ses` | session |

`g[key].s` is one of `P` pass, `B` block, `O` off, `FO` failOpen, `FC` failClosed,
`NF` notFetched. `notFetched` means the tick never fetched that gate's input —
these jobs never make a new exchange call to fill it in.

### `candidateLog.ctx` — tick context
`btcS` (4h EMA75 slope %), `btcR` (regime), `btcVs` (4h close vs EMA75 %),
`btcEma`, `ubi`, `lsi`, `atrD` (days behind the ATR percentile), `h`, `dow`, `sess`.

### `candidateLog.m` — metric inputs
`spread`, `imbalance`, `flowBias`, `flowValid`, `fundingRate`, `fundingValid`,
`atrPct`, `candleRangePct`, `vol24h`, `oi`, `churnRatio`, `metricsAgeMs`.
**Invalid flow or funding is stored as missing, never as zero.**

## Counterfactual outcomes — `convex/candidateOutcomes.ts`

`candidateOutcomes`, one row per `(tickTs, book, pair, variant)`: what would have
happened to a decision — **taken or blocked, same fee and funding model** — had
it been entered at the open of the first 1m bar after the decision and run
through the **same** bracket + `rLockBarStep` code the live path uses.

`by_key` is the upsert key, so a retry replaces instead of duplicating.
Variants: the book's own R-lock (`rlock@<start>/<step>/<max>`) plus fixed `2R`.
A bar touching both the stop and a rung books the **stop** and increments
`ambiguousBars`. `horizonCapped` marks the 48h cap (`DEFAULT_HORIZON_MS`).
`complete: false` replays are never stored.

`replayParity` — one row per replayed closed trade: `reasonMatch5` /
`reasonMatch1` (strict reason equality after normalisation), `reasonClose5` (R
within `REASON_TOLERANCE_R` while the reason differed — reported, **not** treated
as a match), `samplingErrorR = |r1m − r5m|`, `mismatch`. A mismatch excludes the
gate from tuning (rule 11).

`replayRuns` — observability for the two jobs: window, pairs fetched, decisions,
resolved, skipped, errors, notes.

## Execution record — `convex/executionRecord.ts`

`exec` on `paperTrades` and `liveTrades` (shape: `src/lib/execution-record.ts`):
intended vs fill price, `slippageBps`, fees, funding, `liqPrice` /
`liqDistancePct`, `decisionToOrderMs`, rejects, partial fills, stop **trigger**
vs stop **fill**, `exitReason`, `maeR` / `mfeR`, `barsHeld`, and `realizedR`
measured from the actual fill (never an assumed −1). A stop fill beyond
`liqPrice` is flagged (`stopBeyondLiquidation`) and surfaced by
`scanLiquidationAnomalies`. A null merge means **no write at all**.

## Daily rollups — `convex/emaRollups.ts`

The incremental layer the report reads instead of rescanning 45 days of fat
`candidateLog` documents (~8,640 docs, ~300–400 MB per day).

- `emaRollup` — compact rows for one UTC day, per book, split into `part`
  documents at `ROLLUP_PART_BYTES` (~500 KB, half the 1 MB doc limit).
- `emaRollupState` — singleton coverage index: which days are already rolled up.
- `ROLLUP_LAG_DAYS = 3`: a day is only rolled up once its outcomes exist (a
  decision needs its 48h horizon plus a daily backfill run, so day D settles
  around D+3). Rolling up sooner would mark a day covered with its outcomes
  missing.
- Rows are produced by `emaReports.decisionRowsFromDoc` / `outcomeRowFromDoc` —
  the **same** functions the live paged readers use, so the report cannot change
  the day the rollup starts covering.
- Days not yet rolled up are read live by the report, bounded by
  `MAX_FALLBACK_QUERIES`, and the split is disclosed in the report payload.

## Records — `convex/emaReports.ts`

| Table | Purpose |
|---|---|
| `reports` (shared, `kind: "ema-daily"`) | The built report. The dashboard reads only this row. One row per day, pruned at 120 days by `pruneEmaReports` — kind-scoped, because `wolfeLog.ts` full-scans this shared table and unbounded EMA payloads would grow ITS cost too. |
| `systemEvents` | breaker trips/resets, lease collisions, stale-metric ticks, config changes, fail-open/fail-closed, cron durations. |
| `emaConfigHistory` | one row per config save: version, hash, git commit, actor, `changedKeys` (rule 3). |
| `experiments` | one row per hypothesis **including the failures**: n, distinct days, dR, t, p, Holm-adjusted p, decision. |

## Crons (`convex/crons.ts`, all UTC)

| Job | Time | What |
|---|---|---|
| `ema-context-daily` | 00:10 | per-day median 1m ATR% and the trailing-30-day percentile cache. |
| `ema-exec-backfill` | 01:05 | fill `exec` for rows written before the instrumentation existed. |
| `cleanup-candidate-log` | 01:35 | 30-day retention, self-draining. |
| `ema-outcome-backfill` | 02:45 | one 1m kline batch per pair (~5 paginated calls); replays every settled candidate. Only reads decisions in `[now−72h, now−48h]` — the band whose horizon has closed. |
| `ema-parity-check` | 03:20 | replays the oldest unchecked closed trades at 5m and 1m. Uses `by_trade` to skip already-checked rows so coverage advances. |
| `ema-rollup-daily` | 03:40 | compacts each unsettled day, oldest first, ≤ `ROLLUP_DAYS_PER_RUN` per fire. |
| `ema-daily-report` | 04:10 | reads rollups (falling back to live for uncovered days) and stores one `reports` row. |
| `cleanup-ema-replay` | 05:25 | retention for `candidateOutcomes` (180d), `replayParity` (120d), `replayRuns` (60d). Self-draining. |
| `cleanup-ema-rollups` | 05:40 | rollup retention (120d). |
| `cleanup-ema-reports` | 05:45 | retention for the EMA rows on the shared `reports` table (120d, `kind`-scoped so the Wolfe book's rows are never touched). |
| `ema-liq-anomaly-scan` | 05:50 | flags stop fills beyond liquidation. |

These are `crons.cron` on the **wall clock**, not `crons.interval({hours: 24})`.
An interval is anchored to the deploy instant, so every daily interval job fires
in the same second — one thundering herd of heavy mutations.

## Exchange request budget

The only added MEXC traffic is the daily 1m kline fetch: ~5 paginated calls per
pair for the backfill (~150/day), plus ~2–3 calls per parity trade. Everything
else is derived from data the tick already fetched or from stored rows. The 5m
parity series is **aggregated** from the 1m bars, clock-aligned, never fetched.

## Tuning rules

Rules 1–13 live in `src/lib/ema-reports.ts` (`tuningWarnings`, `gateTable`,
`componentQuintiles`, `exitVariantComparison`, `leaveOutCheck`, `holdoutSplit`,
`promotionCheck`, `plateauCheck`). They print as warnings and are enforced in
code — notably rule 5 (`promotionCheck`: dR > 0 on both halves, holdout pass,
same sign on the 25-pair SEP11 universe) and rule 2 (Holm-adjusted p < 0.05).
