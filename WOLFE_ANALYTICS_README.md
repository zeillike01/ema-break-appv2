# Wolfe logging and tuning analytics

Logging and analysis only. No entry or exit rule changed. Every field below
exists so you can answer one tuning question. Timestamps are UTC ms; bar times
are open times.

## Where things live

| Layer | Path |
|---|---|
| Tables | `src/convex/schema.ts` → `wolfeSignals` (detection journal, main), `wolfeTickRuns` (run log, main), `configVersions`, `trades`, `logErrors`, `reports` |
| Detection writes | tick → `paperTrading.logWolfeSignal` (one row per evaluated fire, entered or blocked), with tuning enrichment spread in |
| Tuning writes (internal only) | `src/convex/wolfeLog.ts` → `createConfigVersion`, `patchOutcome48`, `logTrade`, `closeTrade`, `logError`, `putReport` |
| Reads (signed-in, paginated) | `wolfeLog.ts` → `listConfigVersions`, `listSignals`, `listTrades`, `latestReport` |
| Producer | `src/convex/wolfeTick.ts` journals every detection and links each entry to its trade |
| Outcomes, sync, report | `src/convex/wolfeOutcomes.ts` (actions; the only code that calls MEXC) |
| Pure logic + tests | `src/lib/wolfe-analytics.ts`, `src/lib/__tests__/wolfe-analytics.test.ts` |
| Fake data | `src/lib/wolfe-seed.ts`, `wolfeLog.seedFakeWolfe` |
| Dashboard | `src/components/WolfeAnalyticsPanel.tsx` (mounted at the bottom of the Wolfe page) |
| Crons | `src/convex/crons.ts` → `wolfe-outcome-sync` :31 hourly, `wolfe-report` every 6h |

The tuning layer never writes its own signal rows: features ride main's journal
call (`tuningExtras` in `wolfeTick.ts`, picked keys only — `session` and
`atrPctAtEntry` stay owned by main's enrichment and are never clobbered).
`paperTrades` (the book itself) is unchanged.

## Field → tuning question

**configVersions** — *Which parameters produced these trades?* One row per
distinct hash of the config (`WOLFE_CONFIG`, including `codeVersion`). Changing
any parameter creates a new row. `gitCommit` comes from `WOLFE_GIT_COMMIT`, which
you should set at deploy time; otherwise it reads `uncommitted`.

**wolfeSignals** (every detection, entered or blocked — main's journal, extended with tuning fields)

| Field | Question it answers |
|---|---|
| `symbol`, `direction`, `ts` | Which coin and side, and when |
| `p1`…`p5` (ts, price) | The pattern shape, for audit |
| `waveBars`, `waveSlopesAtr` | Are waves too slow or too steep? |
| `symmetryRatio` = \|p3−p1\| / \|p4−p2\| | Is the pattern symmetric? (bucket <0.8 / 0.8–1.25 / >1.25) |
| `channelWidthAtr` | How wide is the channel at point 5? |
| `overshootAtr` | How far point 5 undercut the 1-3 line, in ATR (negative = inside) |
| `sweetZone` | Overshoot between 0 and 1 ATR (assumed definition) |
| `epaPrice` | The 1-4 line projected to the signal bar (assumed EPA) |
| `entryToEpaAtr`, `entryToEpaR` | How much room is left to EPA. R = 1 ATR here, so the two are equal |
| `projectedEtaBars` | Bars to reach EPA at the 4→5 pace (assumed ETA) |
| `confirmation` | Hammer, engulfing, pin, or none |
| `barsP5ToEntry` | How long after point 5 the entry came |
| `trend4h`, `withTrend` | Trade with or against the 4H trend? (4H from complete buckets, EMA50) |
| `atr14`, `atrPercentile` | Volatility regime (percentile over 100 bars) |
| `volVsAvg20` | Volume on the signal bar vs its 20-bar average |
| `session`, `dayOfWeek` | Time-of-day and weekday effects (UTC) |
| `distanceToKeyLevelAtr` | Distance to the nearest recent swing pivot |
| `taken`, `skipReason` | Did the book take it? If not, why (`position open`, bad ATR, zero notional, insert rejected) |
| `outcome24`, `outcome48` | Max favourable and adverse excursion in R, over 24h and 48h after the signal. `complete` says the full window was observed |

**trades** (one per paper entry, linked by `signalId`)

| Field | Question it answers |
|---|---|
| `intendedEntry`, `actualEntry`, `slippageBps` | Did the fill differ from the signal close? |
| `feesUsd`, `fundingUsd` | What costs were paid? |
| `sizeCoin`, `sizeUsd`, `initialRiskUsd` | Position size and the dollar risk of 1R |
| `exitTs`, `exitPrice`, `exitReason` | How it ended: target, stop, time stop, invalidation (SMA20 cross), or manual |
| `rMultiple` | Result in R |
| `mfeR`, `maeR` | Best and worst excursion in R. Are stops too wide? |
| `barsHeld` | How long it was open |
| `pctToEpa` | Share of the distance to EPA reached (MFE in price ÷ entry-to-EPA). Would a partial target help? |
| `targetBeforeEta` | Did the target hit before the projected ETA? |
| `decisionLatencyMs` | Time from signal bar close to the entry decision |
| `rejectedOrders`, `partialFills` | Always 0 on the paper book |
| `apiErrors` | Errors recorded for this symbol before the entry decision |
| `missedCandles` | Gaps in the 1H series at decision time |

**logErrors** — *Is the logging itself failing?* Every logging call is wrapped. A
failure writes here and never blocks a trade.

**reports** — precomputed per configVersion, stored as JSON. Keeps the newest 30 per version.

## Analysis and tuning rules

`buildVersionReport` (pure) computes the report, grouped by configVersion:
trade count, win rate, average win and loss, expectancy (R), profit factor, max
drawdown (R), longest losing streak, and the segment tables by symmetry,
overshoot, trend, confirmation, ATR regime, and session. It also gives the MAE
distribution of winners, MFE vs EPA progress, taken vs skipped outcomes, and the
forward-vs-backtest gap.

Rules applied in the report and gates:
1. Segments under 30 trades are `insufficient data`. Those under 50 are `thin`.
2. One change per configVersion. A new version starts for each change.
3. A candidate is judged only at 30+ trades.
4. The most recent 20% of trades is a holdout. It is reported but never tuned on.
5. A change is recommended only if expectancy improves in both the older and newer halves.
6. A change needs 2+ market regimes (by 4H trend).
7. Drawdown at or above 10R is flagged for review, not tuned.
8. Each recommendation shows sample size, before/after, and caveats.

The backtest expectancy (+0.15R) comes from `WOLFE_BOOK_JOURNAL.md`. A forward gap
above 0.25R is flagged. The EPA, sweet-zone, and ETA definitions are my
assumptions, since no spec was supplied. Change them in `wolfe-analytics.ts` and
bump `CODE_VERSION`.

## Data flow and cost

1. `wolfeTick` (:13) journals each detection before the decision, then links the
   entry to its paper trade. No new exchange calls are made.
2. `wolfeOutcomeSync` (:31) reads up to 60 pending signals. It fetches one 400-bar
   series per symbol, and only when a signal is due. It also copies closed paper
   trades into `trades`.
3. `computeWolfeReport` (every 6h) pages through every version and writes `reports`.

## Operating it

- Deploy Convex. Then `npx convex run wolfeLog:seedFakeWolfe '{"confirm":"FAKE","count":120}'` loads fake data.
- Fake rows carry `codeVersion: "fake-seed"`. Delete them before relying on real numbers.
- Historical trades opened before this deploy have no signal row, so they aren't in `trades`.

## Known limits

- The live path (`wolfeTick` journaling, the sync, and the report job) runs only
  after a Convex deploy and an hourly tick. None of it has been observed live here.
- The `trades` table is copied from paper trades, not written directly, so there
  can be a delay of up to an hour before a close appears.
- `missedCandles` and `apiErrors` are mostly zeros on the paper book, by design.
