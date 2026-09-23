# Live Parity Journal — making live findings confirmable, and the two bugs the audit found

**Date:** 2026-09-23
**Shipped:** entry-side and close-side field parity on `liveTrades`, a bounded close-analytics backfill + cron, a repair mutation, and two pure helper modules with tests.
**Verified:** backfill run against the real ledger (55/86 historical rows populated and draining), repair stable at 0, Convex + `tsc -b --noEmit` clean, 591 tests / 40 files passing.

---

## 1. Why this existed

Every measurement this project has made — the give-back cohort, MFE capture,
time-to-peak, churn, excursions, scores — was **paper-only**. The independent
real-money book recorded execution plumbing (`orderId`, `feesUsd`, `marginUsd`…)
and nothing analytical:

| | before |
|---|---|
| live-only fields | `orderId`, `exitOrderId`, `externalOid`, `volContracts`, `exchangeStop`, `riskPx`, `marginUsd`, `notionalUsd`, `feesUsd` |
| live had NONE of | `longScore`/`shortScore`, `mfeR`/`maeR`/`mfeCaptureRatio`/`timeToMfe`, `churn*`, `volDelta`, `entrySlippageBps`, `barsHeld` |
| paper-only analytical fields | 26+ |

So live could only ever be a trade-count and win-rate record. Nothing measured
on paper was confirmable on it.

## 2. What was built

**Entry side** (`recordLiveEntry`, liveBroker): `longScore`, `shortScore`,
`dayOfWeek`, `churnPctAtEntry` / `churnRatioAtEntry` / `churnTradedUsdAtEntry`,
`btcBetaAtEntry`, `netBtcBetaAtEntry`. The 18-key enrichment block
(`regime`, `volPct`, `spreadPct`, funding, OI, BTC trend, HTF EMAs, imbalance,
pair-vs-BTC) was already mirrored through `updateLiveEnrichment` and still is —
its validator matches `buildTradeEnrichment`'s return keys exactly, which matters
because Convex's `v.object()` rejects extra fields and the broker's `catch`
would silently kill **all** enrichment rather than one field.

**Close side** — the 7 close call sites in `liveBroker`/`rLockExit` cannot all
compute these inline (some close on a reconstructed exchange fill, some on a
bracket breach), so they are filled by a bounded, idempotent backfill:
`mfeR`, `maeR`, `timeToMfe`, `timeToMae`, `mfeCaptureRatio`, `barsHeld`,
`durationBucket`, `entrySlippageBps`, `volAtEntry`, `volAtExit`, `volDelta`,
`volRatioAtEntry`, `fundingCostUsd`, `btcMoveDuringTrade`, `ethMoveDuringTrade`,
`churnPctAtExit` / `churnRatioAtExit` / `churnTradedUsdAtExit`.

Supporting pieces: `src/lib/trade-analytics.ts` (pure excursion/duration/capture/
slippage/move helpers, mirroring paper's formulas), `marketData.getLayer1ChurnAt`
(depth-churn gauges resolved **by time**, so a backfill running hours later reads
the window the close actually saw rather than today's tape), a 30-min cron, and
`repairLiveCloseAnalytics`.

## 3. Bug #1 — the backfill wrote permanent zeros (found by audit, not by a test)

The first version called `fetchKlines(coin, "15m", bars)` **without `endMs`**,
which defaults to `Date.now()`. For a trade closed days earlier the returned
window did not contain the trade at all, so `held` was empty — and
`excursionR` returns a literal `{ mfeR: 0, maeR: 0 }` for empty input, not
`undefined`.

Because the work queue is `mfeR == null`, **a written zero marks the row DONE**.
Six live rows were frozen with `mfeR 0 / maeR 0`, including trades that closed at
−1.01R. That is precisely what the module's own doc forbids (*"missing readings
stay missing — never zero"*). It also made `volAtExit` read today's ATR and
`btcMoveDuringTrade` read the last N hours rather than the trade's life.

**Fix:** anchor every fetch at the exit — `fetchKlines(coin, "15m", bars, t.exitTime)`,
and the same for the BTC/ETH 1h legs — plus a structural guard that records
nothing when the fetched window does not even reach the trade.
Same off-by-one class as the signal-fill lab's; caught by rereading the code
against its own contract, which is the only thing that catches this class.

**Repair:** `repairLiveCloseAnalytics` un-measures provably-impossible rows so
the corrected backfill redoes them. It found and fixed exactly the 6.

## 4. Bug #2 — excursions were quoted in a different R than `realizedR`

Live stamps `riskPx` (|entryPx − stop| at entry) precisely because
`refineLiveEntry` later rewrites `entryPrice` to the exchange's average fill,
which re-scales `|entryPrice − slPrice|` under the stored levels. Paper never
refines its entries, so its `excursionRFull`/`slPrice` pair is self-consistent;
live was measuring excursions against the **refined** entry and reporting R
against the **frozen** ruler. Two rows made it visible: a −1.02R stop-out
showing `maeR 0.599`.

**Fix:** the backfill derives the excursion stop from `riskPx` when present
(`slForExcursion = entryPrice ∓ riskPx`), so excursion R and realized R are the
same unit. Still true for future rows; the pre-`riskPx` rows fall back to
`slPrice` and are unchanged.

## 5. A third test for "impossible" that had to be rejected

`maeR < |realizedR|` on a loser *looks* impossible — you cannot exit at your stop
without having reached it — and an earlier version of the repair used it. It is
**not** valid: the excursion counts **completed candles only**
(`closeTime <= exitTime`, paper's convention), so the partial bar in which a
stop-out happens is excluded by construction, and a trade that dies in its final
bar legitimately reports `maeR < |realizedR|`.

It produced three false positives that **re-flagged themselves after every
refill** — which is how the mistake was caught. It was reverted, and the reason
is recorded in the mutation's own doc so it is not reinstated. The surviving
test is `mfeR === 0 && maeR === 0` on a hold spanning at least one completed bar
(timestamps, not `barsHeld`, whose rounding turns an 8-minute hold into "1 bar"
while `held` is still empty). Repair now returns **0** — stable.

## 6. The limitation to hold this to

**Entry-side parity is forward-only and cannot be backfilled.** The score vector
at a past decision is not reconstructible (the config in force at that moment is
not recorded), so:

| field | live coverage now |
|---|---|
| close-side (excursion, churn, vol, cross-asset, duration) | **55/86 and draining to 86** — backfilled from klines |
| `volRatioAtEntry` | 50/86 (5 rows predate 21 bars of pair history) |
| `longScore` / `shortScore` / `btcBetaAtEntry` | **0/86 — and it stays 0 while the live book is disarmed** |

So the honest statement is: **live's historical corpus is now confirmable on the
exit side and only on the exit side.** The score-side fields begin recording on
the next live entry, and there will be no such entry until the live book is
re-armed. When it is, both books will finally be measuring the same things.

Also deliberately **not** mirrored: `shadow*` (a paper TP1-scale-out instrument,
not applicable to the exchange-bracket live path), and the 8 fields that are dead
on *both* books (`consecutiveStreak`, `drawdownPct`, `portfolioHeat`,
`rollingWr20`, `volRatioAtEntry`, `btcSlopeRaw`, `fundingCostUsd`,
`liquidationProx`). Those are declared-and-never-written on paper too, so parity
is not the missing piece there — a writer is.

## 6b. EXIT PROVENANCE — the second half of parity (2026-09-23)

Fields were only half the problem. Parity of *data* does not make two books
comparable if one of them cannot say why a position closed, and paper labelled
**389/389** exits while live labelled **50/86** — the other 36 carried
"Closed on exchange (manual / TP-SL / liquidation)", a string naming four causes
and identifying none.

The forward fix already existed (`nameExitFromFill`, 2026-09-22, wired into both
of liveBroker's reconciliation paths) but could not reach rows that had already
closed. `liveEngine.relabelLiveExitProvenance` applies the same pure rule
backwards — name the exit from the recovered fill against the row's own stored
bracket — and stores the attribution verdict the six anomalies never got. Labels
only: no price, R, PnL or fee was touched.

| exit | before | after |
|---|---|---|
| attributable | 50/86 (58%) | **78/86 (91%)** |
| Stop Loss | 25 · avgR −1.019 | **49 · −1.024** |
| Trail Lock | 22 · +1.711 | **23 · +1.728** |
| Take Profit | 2 · +2.000 | **6 · +1.994** |
| "fill matches no bracket" (unnamed, honest) | 1 | **8 · +1.997, six flagged** |

And the payoff — the fill-versus-level table can now be read on both books, at
reason level, on the same rule:

| exit | level | paper | live |
|---|---|---|---|
| Stop Loss | `slPrice` | −3.00 bps (n=184) | **−3.00 bps (n=49)** |
| Take Profit | `tpPrice` | −0.00 bps (n=105) | −0.23 bps (n=6) |
| Trail Lock | `trailLockPrice` | −30.31 bps (n=99) | −22.83 bps (n=23) |

Paper books −3.00 bps because `EXIT_SLIP_BPS = 3` is its model. Live's **49 real
exchange stop fills** land on the same number, and the labelled stop population
quadrupled. The six `realizedR > trailPeakR` winners (+15.40R) are no longer
invisible: they are the unnamed bucket, each carrying its anomaly string.

The remaining 8 are honestly unnamed — their fill matches no bracket within the
0.5% tolerance, so the ledger says that instead of guessing. They are all ~+2R
winners, i.e. fills past the 1.5R rung where the exchange closed a position the
5-minute monitor never sampled.

The shrug string is now **extinct in the live ledger (0 of 86)** and no writer
emits it: the only surviving occurrence is the `LEGACY_EXIT_REASON` constant the
repair reads. That is what makes the two books comparable at exit level — and
why "will paper and live behave the same when armed" is now a question the
ledger can answer rather than hide.

## 7. Field inventory after the change

Paper-only fields remaining: 19, and every one is either paper-specific by design
(`book`, `variant`, `sizeCoin`, `confirmedAt`, `pnlPercent`, the 6 `shadow*`
fields) or one of the 8 dead-on-both fields above. **No field that paper actually
populates and live could populate is still missing.**
