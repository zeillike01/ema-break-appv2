# CRON AUDIT — all 13 registered jobs, measured against their own heartbeats (2026-09-22)

Scope: every job registered in `src/convex/crons.ts`. Method: read the registration, then
check it against that job's own `cronHeartbeats` row — observed cadence = `runs ÷ elapsed`
— rather than trusting the comment above it. Cost is ranked in **MEXC requests/month**,
because that is the meter that binds (1M free tier); Convex invocations are the cheaper
meter and are quoted separately.

---

## 1. The grid is not drifting

Ten jobs stamp heartbeats. Every observed cadence matched its registration exactly:

| job | registered | runs | elapsed | observed | verdict |
|---|---|---|---|---|---|
| layer1-market-data | every 5 min | 533 | 44.33 h | 12.02/h = 288/d | ✅ |
| layer2-exit-tick | every 5 min | 533 | 44.33 h | 12.02/h = 288/d | ✅ |
| live-rlock-tick | `2,7,…,57` (5 min) | 533 | 44.33 h | 12.02/h = 288/d | ✅ |
| layer2-strategy | `3,18,33,48` | 178 | 44.33 h | 4.02/h = 96/d | ✅ |
| proxy-entry-tick | `3,18,33,48` | 178 | 44.33 h | 4.02/h = 96/d | ✅ |
| proxy-exit-tick | `8,23,38,53` | 178 | 44.33 h | 4.02/h = 96/d | ✅ |
| live-entry | `3,18,33,48` | 178 | 44.33 h | 4.02/h = 96/d | ✅ |
| live-exit | `3,18,33,48` | 177 | 44.02 h | 4.02/h = 96/d | ✅ |
| advisor-1h-tick | `2 * * * *` | 45 | 44.00 h | 1.02/h = 24/d | ✅ |
| advisor-htf-tick | `1 0,4,8,12,16,20 * * *` | 11 | 40.00 h | 0.275/h = 6.6/d | ✅ |

The three daily cleanup jobs (`cleanup-layer1-ticks`, `cleanup-market-metrics`,
`cleanup-strategy-signals`) do **not** stamp — they are `internal.cleanup.*` mutations
outside `HEARTBEAT_JOBS`, so their cadence is unverifiable by this method. They are plain
`interval({hours: 24})`. Flagged, not changed.

**So the audit is not about correctness.** Nothing was misfiring, drifting, or double-firing.
It is about cost.

## 2. What the grid actually costs

31 pairs. Per-pair requests: L1 = 3 (depth + recent trades + 1m klines) plus one batched
universe call; the proxy ticks = 1 kline each; the advisors = 1 series each.

| # | job | requests/fire | fires/day | requests/day | ≈ /month | share of quota |
|---|---|---|---|---|---|---|
| 1 | **layer1-market-data** | 94 | 288 | **27,072** | **≈ 812K** | **~81%** |
| 2 | proxy-entry-tick | 31 | 96 | 2,976 | ≈ 89K | ~9% |
| 3 | proxy-exit-tick | ~31 | 96 | ~2,976 | ≈ 89K | ~9% |
| 4 | advisor-1h-tick | 31 | 24 | 744 | ≈ 22K | ~2% |
| 5 | advisor-htf-tick | 31 | 6 | 186 | ≈ 6K | <1% |
| 6 | everything else | batched or none | — | small | small | — |

One job is 81% of the quota. That is the only line where an optimisation is not rounding.

## 3. The finding — two thirds of Layer 1 fed nobody

The entry cluster fires at `:03/:18/:33/:48`. **Every one of those minutes is exactly 3
minutes past a 15-minute boundary** — and a 15-minute boundary is also a 5-minute boundary.
The strategy tick reads the *newest* `layer1Ticks` doc, so the doc it reads on the 5-minute
grid is the `:00/:15/:30/:45` one. Which means:

| entry fires at | doc read, 5-min grid | age | doc read, 15-min grid | age |
|---|---|---|---|---|
| :03 | :00 | 3 min | :00 | 3 min |
| :18 | :15 | 3 min | :15 | 3 min |
| :33 | :30 | 3 min | :30 | 3 min |
| :48 | :45 | 3 min | :45 | 3 min |

**Identical in every case.** The `:05/:10/:20/:25/:35/:40/:50/:55` ticks — 192 of 288 fires,
i.e. two thirds of the largest cost line on the deployment — produced documents that **no
entry ever reads**. Their only consumer was the churn gauge (§4).

Nothing else reads `layer1Ticks` at 5-minute resolution: `cleanup.ts` prunes it, and no
component or page queries it.

## 4. What each cadence is actually load-bearing for

L1's outputs are snapshot-semantics **except one**:

| output | semantics | cadence-sensitive? |
|---|---|---|
| spreadPct, imbalance | instantaneous depth | no |
| flowBias, flowValid | newest-500-trades window | no |
| atrPct, candleRangePct | 1m series | no |
| vol24h, oi | batched ticker snapshot | no |
| **churnPct, churnRatio** | **change *since the previous tick*** | **YES** |

`churn*` is the only field whose *value* depends on how far apart the ticks were. And it is
**display-only**: `churnRatioAtEntry` feeds `Layer2DataPanel`'s Calm / Normal / Elevated /
Theater buckets. It is not a gate, not a score term, and no journal uses it. (`churnPctAtExit`
and friends are written and **never read** — dead data, left in place.)

Everything else is already where it needs to be:

- `proxy-exit-tick` 15m — cut 2026-09-14, walks CLOSED bars, cadence cannot change an outcome.
- `live-exit` 15m — the exchange brackets are the protection; this is the recovery/settlement backstop.
- `live-rlock-tick` 5m — banks rungs at market, so the poll IS fill quality.
- `layer2-exit-tick` 5m — see §6.
- advisors — already the minimum for their bars, and `advisorTick` already no-ops when no book has `advisor1hEnabled` on (it is on, so the 24/day is consumed).

## 5. The latent bug the audit turned up

`churnRatio = churnedNotional ÷ tradedNotional`, so **both sides must span the same window.**
The numerator is the depth-ladder change since the previous tick — whatever gap that really
was. The denominator was `klines.slice(-5)`: a hardcoded 5 × 1m bars, i.e. an *assumed*
5-minute cadence. That assumption breaks two ways, both silently:

1. **A skipped tick.** `marketDataTick` returns `skip` when the run-guard lease is held, so a
   slow run's successor does nothing — and the next real tick's numerator spans 10–15 minutes
   against a 5-minute denominator. `churnRatio` inflates ~2–3× with **nothing on the doc to
   say so**.
2. **Any cadence change** — including the one in §6, which would have tripled every reading.

This is why the denominator fix had to land *before* the cadence change, not after.

## 6. What changed

| change | effect |
|---|---|
| `layer1-market-data` 5 min → **15 min**, bar-aligned `0,15,30,45 * * * *` | 27,072 → 9,024 requests/day; **−541K/month** (81% → 27% of quota) |
| new pure `churnWindowBars(deltaMs, availableBars)` (`src/lib/mexc/metrics.ts`) | the divisor now covers the **real** gap, derived from the previous ladder's own `fetchedAt` |
| `computeMetricsForPair` uses it; records `churnWindowMin` | `churnRatio` is now a **rate** — comparable across cadences and immune to skips |
| `churnWindowMin` added to the metrics validator **and** the `layer1Ticks` schema **and** the writer-diff test's `writerSends` | the 2026-09-16 P0 shape (writer field with no validator entry ⇒ every tick write throws) is guarded by `layer1tick-validator.test.ts`, which caught the omission immediately |
| `HEARTBEAT_JOBS` layer1: `everyMin 5 → 15`, `staleAfterMin 12 → 25` | keeps the dead-man's switch aligned with the registration |

`churnWindowBars` is deliberately behaviour-preserving where the old assumption held: a real
5-minute gap still sums exactly 5 bars, so historical and new readings stay comparable. An
unusable stamp (legacy cache doc, no `fetchedAt`) falls back to the same 5-bar default; a real
sub-minute gap floors at 1 bar rather than jumping to the default.

## 7. Examined and deliberately NOT changed

- **proxy ticks while the proxy book is disabled** (it is: `paperAccount.enabled === false`).
  `proxyTick` returns `"disabled"` at `account.enabled === false` **before** building the config
  or touching a single per-pair fetch. A stopped book already costs ~3 DB ops per fire and
  zero MEXC calls. Nothing to save.
- **live-entry / live-exit / live-rlock-tick while the live bot is disabled** (it is: `enabled:
  false`). All three early-return before any price or private-API call — `liveRLockTick` returns
  on `armed.length === 0`, which is every run with no open position. They keep firing **on
  purpose**: a heartbeat that only ticks while a book is armed cannot tell you the grid is alive
  at the moment you re-arm it. Cost: one heartbeat write each.
- **`layer2-exit-tick` at 5 min.** It polls the live ticker, so cadence IS fill fidelity for a
  market close on a breached rung. One qualification worth recording: as of the same date the
  *stop* on this book is bar-detected rather than ticker-sampled (see `PAPER_STOP_OUT_JOURNAL.md`,
  addendum 3), so the **stop path** no longer depends on this cadence — the rung fill and the
  fixed TP still do. Revisiting it needs that split measured, not assumed.
- **Merging the three daily cleanup crons into one.** Would save 2 invocations/day. Not worth
  the diff.
- **Raising `L1_TICK_LEASE_MS` (8 min).** Now *below* the 15-minute cadence, so a slow tick can
  no longer skip its successor at all — the lease became belt-and-braces for free.
- **Cutting per-pair requests.** The 1m klines request fetches 100 bars to use ~15, but the free
  tier meters **calls, not bytes**, so shrinking the payload saves nothing.

## VERIFICATION — cron audit + the L1 cadence cut (2026-09-22)

- date / source / window: read of `src/convex/crons.ts` (13 registered jobs) against
  `cronHeartbeats` (10 rows, table created ≈ 2026-09-20 21:46 UTC, ~44 h of history at read
  time); cost model at `LAYER1_PAIRS = 31`, verified by direct enumeration of the array
- parity anchors: **observed cadence vs registration, all 10 jobs** — 288/d ×3 (`12.02/h`),
  96/d ×5 (`4.02/h`), 24/d (`1.02/h`), 6.6/d. No drift, no double-fire, no missed cadence.
  The 3 cleanup jobs stamp no heartbeat and are therefore **unverified by this method** —
  stated rather than assumed
- promotion bar: **N/A (not a strategy change)** — no gate, parameter, entry rule or exit rule
  moved. This is an infrastructure change; its "verdict" is the request count it removes
  (812K → 271K/month) and the correctness of the field it fixes
- the freshness claim is a **code-level proof, not a measurement**: the entry cluster is
  `:03/:18/:33/:48`, each exactly 3 min past a 15m boundary, and the tick reads the newest
  `layer1Ticks` doc — so the doc read and its age are identical on both grids. Same form of
  argument as the 2026-09-14 `proxy-exit` cut (`resolveProxyExit` walks closed bars)
- **the trade-off, stated**: margin against a LATE entry tick. A tick starting N minutes late
  reads a doc N minutes older, and it ages 3× faster on this grid. Freshness at the nominal
  fire time is unchanged; freshness under scheduler delay is not
- churn-bug autopsy: the divisor was fixed at 5 bars while the numerator spanned the true gap,
  so one skipped tick inflated `churnRatio` ~2× and two ~3× — silently, with no marker on the
  doc. Now derived from the ladder's `fetchedAt` and **recorded** as `churnWindowMin`
- shipped state: **armed** — the 15-minute grid is live on the next deploy, and the churn
  denominator fix is unconditional (behaviour-identical at a true 5-minute gap)
- checks: `bun convex dev --once` clean · `bun tsc -b --noEmit` clean · `bun run test`
  **37 files / 553 tests passing** (was 36 / 545; +8 new `churn-window` pins, and
  `layer1tick-validator.test.ts` was updated for the new field — it failed first, which is
  precisely its job)

---

# ADDENDUM 2026-10-22 — the live book's two avoidable scans

Re-derived against the **deployed** grid (heartbeats read at 10:00Z) at the **current 40-pair
universe**, not the 31 pairs every earlier table quotes.

## The real cost model today

| job | requests/tick | fires/day | requests/day |
|---|---|---|---|
| `layer1-market-data` | 121 (40 × depth/trades/1m + 1 batch) | 96 | **11,616** |
| `layer2-strategy` (paper) | ≤40 (one 15m series per pair; it already skips open/cooldown pairs pre-fetch — 21 of 40 evaluated on the day) | 96 | ≤3,840, **~2,000 actual** |
| `live-entry` | 36 (40 minus the coin-priority avoid tier) | 96 | 3,456 |
| exits (`layer2-exit`, `live-exit`, `live-rlock`) | 1 batched | 288 ×3 | ~860 |
| advisors (`4h`; `1h` no-ops) | 40 / 0 | 6 / 24 | 240 |
| **total** | | | **≈ 18-20K/day ≈ 550-600K/month ≈ 55-60%** |

Invocation count is ~1,290/day ≈ 39K/month — not the binding meter. MEXC is, and Layer 1 is
61% of it. Two things were still being paid for that could only ever be refused.

## 1 · `london` was scanned 23 times a day to enter nothing

The live breaker snapshot (read from the deployment) blocks **`asia LONG`, `london LONG`,
`london SHORT`, `late SHORT`**. `london` is therefore a session where **both** sides are
impossible — and every tick that scores a `london` bar still fetched a 400-bar 15m series for
all 36 candidates before the session test refused each one.

`sessionScanVerdict` (`src/lib/session-breaker.ts`, pure) now answers "can any side enter this
session?" from the same three inputs the entry path already reads — `allowLong`/`allowShort`,
the session allowlists, `sessionBreakerBlock` — and `liveEntryTick` returns early, writing
`SESSION BLOCKED — no entry scan: …` to `lastScanResult` (a silent short-circuit is the exact
failure mode the 2026-10-21 audit fixed for a paused bot).

Two properties make it a no-op rather than a bet:

- it reports `skip` **only when both sides are impossible**, so one open side is never lost;
- it requires the **previous** bar's session to be a prison as well. `validateKlines` does not
  reject a feed one bar behind, so a lagging pair can carry the prior session's bucket; the
  two-bar rule makes that case scan as before. Cost: the two boundary ticks per blocked block.

Simulated over a full UTC day with the measured snapshot: **23 of 96 ticks skipped** (all
`london`, minus the 07:18 boundary tick) ≈ **−830 klines/day**, plus those ticks' private-API
balance/position reads.

## 2 · A held coin paid four MEXC calls to be refused

`processPairLive` checked `openCoinSet` **after** the 15m klines, the 5m klines, the ticker
price and the contract meta — while the paper engine has done that check *before* the fetch
since 2026-09-09 (its comment: "saves ~3 MEXC calls per open coin per tick"). 7 live positions
were open on 2026-10-22 (cap 10) ⇒ ~510 requests/day. The lock now sits with the other free
gates (cooldown, blocklist, coin-priority), logging the same `SKIP / plumbing-skip` row shape,
with paper's trade-off noted: the `entered:false` signal row for a locked coin is dropped.

**Total: ≈ −1,340 requests/day ≈ −40K/month**, i.e. ~7% of the live book's own load and ~4% of
the free tier. Paper is untouched by design — it is the sensor.

## Corrected while auditing

- `advisor-1h-tick` fires 24×/day but **both** config rows have `advisor1hEnabled: false`; the
two-config guard in `advisor.ts` returns before any kline fetch, so it costs 24 invocations and
**zero** MEXC. The `crons.ts` note claiming "it is on" is corrected there.
- The retired books still appear in `heartbeat.list` (`proxy-entry-tick`, `proxy-exit-tick`,
`short-taker-volume`, `short-entry-4h`, `short-entry-15m`, `wolfe-tick`, `aplus-mirror-tick`).
They are dead rows, not running jobs (last fires 09-26 / 10-12 / 10-21 / 02:14 today), left in
place — the heartbeat table is not read as a job registry by any gate.

## VERIFICATION — cron trim 2026-10-22

- measured inputs, not estimates: `cronHeartbeats` (18 rows, deployed) · live `liveAccount`
  (`lastScanResult` "36 scanned · 0 entered · positions 7/10", `maxOpenPositions` 10) ·
  `sessionBreakerState` (blocked buckets listed above) · both config rows
- `sessionScanVerdict` has 6 new unit tests (both-blocked, one-side, disabled sides, allowlist,
  fail-open on a missing snapshot) — 33 tests in `session-breaker.test.ts`, all passing
- full suite **93 files / 1,285 tests passing**; `tsc -b` clean
- the saving is a **counted simulation**, not a runtime measurement: `tmp/cron-savings.ts`
  replays all 96 ticks/day against the live snapshot → 23 skipped. The deploy-time number is
  the next thing to read back from `lastScanResult`
- behaviour claims, stated as proofs: a skipped tick could not have entered (both sides
  impossible for that session, and for the previous bar's session too); a pre-fetch locked
  coin could not have entered (it holds a position). No threshold, score, gate or cadence
  changed. Paper's behaviour is byte-identical.
- not done: no cadence cut. Layer 1 at 15 min is already the minimum the `:03/:18/:33/:48`
  entry cluster can read, and the 5-minute exit ticks are fill fidelity, not overhead.
