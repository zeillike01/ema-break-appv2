# CRON & I/O AUDIT — 2026-09-23

Measured, not estimated. Method: `cronHeartbeats` rows, a full dump of
`strategySignals` (1,071 rows), the live ledger (86 closed), and direct
invocation of each job in question. All numbers are as of 03:40 UTC unless
stated.

## 1 · The registered grid

| job | cadence | fires/day |
|---|---|---|
| `layer1-market-data` | `:00/:15/:30/:45` | 96 |
| `layer2-strategy` | `:03/:18/:33/:48` | 96 |
| `layer2-exit-tick` | 5 min | 288 |
| `advisor-htf-tick` | `:01` of 00/04/08/12/16/20 | 6 |
| `advisor-1h-tick` | `:02` hourly | 24 |
| `proxy-entry-tick` | `:03` cluster | 96 |
| `proxy-exit-tick` | `:08` cluster | 96 |
| `live-entry` | `:03` cluster | 96 |
| `live-exit` | `:03` cluster | 96 |
| `live-rlock-tick` | 5 min | 288 |
| `live-close-analytics-backfill` | **1 h** (was 30 min) | **24** (was 48) |
| `cleanup-*` × 3 | daily | 3 |
| **total** | | **1,209** |

Heartbeats confirm every wrapped job's cadence matches its registration
(layer1 555 runs, the 15m ticks 200, the 5m ticks 598, advisors 50/12 — all on
grid). No drift.

The grid is ~36K function invocations/month against a 1M free tier: not the
meter that binds. MEXC is.

## 2 · MEXC (31 pairs, the line that decides the plan)

| source | per day | note |
|---|---|---|
| `layer1-market-data` | 9,024 | 31 × 3 (depth + trades + 1m klines) + 1 batched universe |
| `layer2-strategy` | ~2,976 | 1 × 15m klines per pair per tick — **missing from the ranked table in `crons.ts`'s header** |
| `proxy-entry-tick` | ~2,976 | 1 klines per pair per tick |
| `proxy-exit-tick` | ~2,976 | bar-walking |
| `advisor-1h-tick` | 744 | 31 per fire |
| `advisor-htf-tick` | 186 | 31 per fire |
| `layer2-exit-tick` | 288 | 1 batched universe per fire |
| live book (disarmed) | 0 | all three early-return before any price call |
| **total** | **~19,200/day ≈ 570K/month** | ≈ **57%** of the 1M free tier |

So the honest quota figure is **~57%, not the ~48%** the `crons.ts` header
implies: its ranked-by-cost list omits `layer2-strategy`'s per-pair 15m fetch,
which is the same size as the proxy book's (89K/month). `fetchKlines` has no
cache (the 15m series is fetched fresh every tick; only the 4h/1h HTF series,
BTC regime and the exit-tick ticker are cached), and one call = one HTTP
request — the paging loop exits on the first page for a 400-bar ask.

## 3 · Defect 1 — the live backfill had STALLED (found by this audit)

`live-close-analytics-backfill` reported `filled: 6, remaining: 0` on two
consecutive manual runs while **nothing changed**: pending stayed at 35 and
populated `mfeR` stayed at 57. Proven stall.

Two causes, both mine:

1. **Window exactly one bar short.** The kline window was `ageBars + 20`, so the
   pre-entry budget for `volRatioAtEntry` (needs 21 closed bars before the
   fill) is 20. Six rows sat permanently unsatisfiable. Paper's equivalent
   (`backfillKlineFields`) fetches a flat 500 bars for the same reason.
2. **Newest-first queue + unsatisfiable head.** The queue sorts newest first
   and was sliced to `limit`, and `filled` counted rows *processed* rather than
   rows *written*. So the same 6 rows occupied the head forever, wrote nothing,
   and the 29 rows behind them were never reached — at 48 fires/day, ~290 MEXC
   kline fetches/day for zero progress, indefinitely, while the job reported
   success.

Worse, this was invisible to the liveness system by construction: the cron
fired on time, every time. A heartbeat would have read perfectly.

**Fixed:** window `ageBars + 45`; `filled` counts writes; `skipped` counts scans
that produced nothing; writes are bounded by `limit` and scans by
`limit × MAX_SCANS_PER_WRITE` (4), so no row can starve the queue. Drain is
verified below. Cadence cut to hourly, because this is a repair path —
`markLiveClosed` computes these inline on the forward path — and its idle cost
is not zero (the queue lives in the action, so every fire reads the newest 120
closed live rows): halving it removes ~2,900 doc reads/day for no work.

## 4 · Defect 2 — the rejection retention could never fire

The 21-day `cleanup-strategy-rejections` cron added yesterday was removed.
`strategySignals` has **one** index (`by_timestamp`), so the only way to reach
old reject rows is a page of the oldest rows below the cutoff — and that band
(21–60 days) is dominated by rows the pass must not delete: the entry log plus
the batched veto journal, ~164/day ≈ 6,400 rows, against
`MAX_DELETIONS_PER_RUN = 2,000`. The page filled with `veto == null` rows,
returned `deleted: 0`, every day, and the rejects it targeted sat just past it.

Volume was never the problem either: **measured** inflow is ~5 rows/tick ≈
500/day (not the ~2,800/day the comment assumed — that figure counted every
evaluated pair, whereas the near-miss band and the blocker test admit ~5).
60-day retention is ~22k reject rows, a few MB, on a table the existing pass
already bounds at ~33k rows. Rejects now ride that pass, which also *keeps them
longer* — better for the mining they exist for.

## 5 · Defect 3 — the panel counted rejected candidates as signals

Not a cron issue; found by auditing the new rows' consumers. The "Latest
signal" health readout filtered on `side !== "VETO"`, which excluded the old
journal rows but not the new decision rows (they carry a real side with
`entered: false`). A tick that refused everything would have reported a fresh
signal. Now gated on `entered === true`.

## 6 · Measured write volume (`strategySignals`)

| row type | n | avg size | per day |
|---|---|---|---|
| reject (decision record) | ~500 | 789 B | ~390 KB |
| entry (`logSignal`) | ~68 | 623 B | ~42 KB |
| legacy veto journal (`logVeto`) | 96 | **2,079 B** (max 8.1 KB) | **~200 KB** |
| **total** | ~664 | | **~620 KB/day ≈ 18 MB/month** |

**Left unchanged, deliberately: the legacy veto journal.** It is now
redundant — `logRejections` carries the same candidates with real numbers
instead of zeros — and at 2 KB per row it is **32% of this table's write
volume** while contributing zero screenable data. It is kept because it backs a
live UI panel (`Layer2TradesView`'s "why blocked" column, `ui-kit`'s VETO pill)
in a tick-summary form the per-candidate rows do not reproduce, and removing it
means reworking that column plus the readout above — a UI change I cannot
verify visually from here. It costs 96 writes/day (~2,900/month) and 200 KB/day.
Recommend removing it and rendering the decision rows in its place; that is a
deliberate follow-up, not an oversight.

## 7 · Corrections to numbers I reported earlier

- **"Gates refuse ~11 candidates per 1 accepted, ~92% invisible."** Measured:
  ~500 rejects/day against ~68 entries/day → **about 7:1, ~87%**. The 11:1 came
  from a stale doc figure of "~34 entries/day"; the log shows 26–136/day
  (6-day mean 68), and the reject inflow is ~5/tick, not 4. Direction
  unchanged, magnitude overstated.
- **"~2,800 reject rows/day"** (the comment and my first estimate) assumed
  every evaluated pair produced a score. Actual: ~500/day.
- **"~48% of the MEXC quota"** → ~57% (see §2).

## 8 · Changed in this pass

| file | change |
|---|---|
| `src/convex/liveEngine.ts` | backfill: window `+20` → `+45`, `filled` = writes, new `skipped`, scan head `limit × MAX_SCANS_PER_WRITE`, honest `remaining` |
| `src/convex/crons.ts` | backfill 30 min → 1 h; removed `cleanup-strategy-rejections`; both with the measured reasoning in place |
| `src/convex/cleanup.ts` | removed `pruneStrategyRejections` + `REJECTION_MAX_AGE_MS`, replaced with the note explaining why it could not fire |
| `src/convex/strategyEngine.ts` | corrected the `logRejections` header with measured volume and the retention change |
| `src/components/Layer2TradesView.tsx` | "Latest signal" readout gates on `entered === true` instead of `side !== "VETO"` |

No gate, threshold, weight, side, session, EMA or entry/exit rule changed. No
config row written. Both books run the config they ran before. The only runtime
behaviour changes are in a recording job and a display readout.

## 9 · Verified

Live close-side parity after the fix — every field, every row:

| field | populated |
|---|---|
| `mfeR`, `maeR`, `barsHeld`, `volAtExit`, `volDelta`, `btcMoveDuringTrade`, `churnPctAtExit`, `volRatioAtEntry`, `fundingCostUsd` | **86/86** |
| `mfeCaptureRatio`, `timeToMfe` | 85/86 |
| `longScore`/`shortScore`, `btcBetaAtEntry` | 0/86 — forward-only, live armed-only |

Sanity, not just non-nullness: stop-outs (48 rows) have median `maeR` **1.087**
— a stop-out should show ~1R of heat, and the slight excess is gap-through.
`volRatioAtEntry` median 0.744 (range 0.20–3.51). Both are physical, which the
zeros this job was writing before could never be.

Drain proof — before the fix, 3 h of cron produced **1** row while reporting
`filled: 6`; after, 8 manual runs took the queue **35 → 0** and then reported
`filled: 0, remaining: 0`, a true no-op.

Checks: Convex ready · `tsc -b --noEmit` clean · **591 tests / 40 files**.
