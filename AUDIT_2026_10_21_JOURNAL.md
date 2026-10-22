# LINE-BY-LINE AUDIT of this session's commits — 2026-10-21

Scope: every commit authored since 2026-10-20, read hunk by hunk and checked
against the live deployment:

| commit | what it shipped |
|---|---|
| `01a4f884` | session profitability breaker (paper→live), session-window prune + carry |
| `aac018e2` | coin priority (paper→live ordering/veto), shared gate config |
| `28d9baf4` | MEXC request pacer, live ledger reset + card, 10 new pairs, per-pair isolation |
| `5d3dea0e` | journal update only |

Method: read the full diff of each commit, then verify the claims that can be
checked against `tacit-cow-15` (query results, row counts, snapshot tiers) and
the pure modules against their tests. Money paths (cap, session veto, coin
veto, reset guards) were re-read for concurrency and for fail-open vs
fail-closed behaviour.

## Findings

1. **Pacer could leak its slots (mine, fixed).** `pacedFetch` had no request
   timeout. A slot is held until the underlying fetch settles, and the gate is
   module-level on purpose (MEXC limits are per IP, not per action), so a
   stalled connection never returns its slot; four stalls would wedge every
   later market-data read in that isolate — including the next tick.
   Fix: 20s `AbortSignal.timeout` per request unless the caller supplied its
   own signal. ~6× the slowest kline call observed (3.1s for 400 bars).
   Tests: hung request rejects and frees the slot; caller signal preserved.

2. **Reset card understated what it deletes (mine, fixed).** The card's count
   came from the Live page's closed list, capped at 100 rows for the table.
   Measured: 138 live rows stored, so the dialog promised "All 100 stored live
   trades" while the mutation deleted 138. Fix: new
   `reset.getLiveLedgerCounts` (indexed, bounded at 2000) feeds the card, and
   a test pins 138 closed + 1 open out of a 139-row mock.

3. **Live tick's `scanned` was a row count, not a coverage count (mine, fixed).**
   With coin priority's two-pass scan the `results` array also carries
   diagnostic lines (skip notes, cap notices), so `results.length` no longer
   equalled "pairs evaluated". Now a dedicated counter, used by both the
   persisted summary and the action's return value.

4. **Spot trades fallback used the wrong symbol (pre-existing, fixed).**
   The v3 fallback in `fetchRecentTrades` stripped `_USDT` entirely
   (`symbol=BTC`), which the endpoint rejects, so the fallback had been
   returning `[]`. Flow bias then read 0, and the SHORT flow gate reads 0 as
   "no sell flow" — a veto — so a futures-deals outage silently killed every
   short. Now `BTCUSDT`.

### Checked and found correct (no change)

- **Position cap is race-safe.** `cap.used++` happens with no `await` between
  the `cap.used >= cap.max` check and the increment, so the 6-way batch cannot
  overshoot the cap.
- **Reset guards cover the real risk.** `status` is only ever written as
  `open`/`closed` (no `pending` rows exist in this codebase), so the open-row
  guard is the complete condition; armed and open-position guards both tested.
- **Coin priority fails open.** Null/empty snapshot → `preferred = all`,
  `rest = []`; a failed `readCoinPriority` therefore restores the old
  unordered 40-pair scan instead of skipping every pair.
- **Session veto uses the same label as the trade record** (`sessionOf(signalBarTime)`),
  and fails open on a missing snapshot.
- **Prune ordering** (fold counters out → delete → add carry) cannot double
  count or lose P&L, and the expired/orphan sets are disjoint (`exitTime < cutoff`
  vs `exitTime == null`).
- Heartbeat entries match the registered cron names (`session-breaker-refresh`,
  `coin-priority-refresh`) with daily-appropriate stale windows (900 / 1560 min).
- Deployed snapshot sanity: coin tiers `priority 8 · neutral 3 · avoid 4` of 15
  recorded coins, fresh (`stale: false`).

## VERIFICATION — audit fixes

- date / harness: 2026-10-21 · `bun run test` (vitest) · `bunx tsc -b --noEmit`
  · `bun run build` (tsc + vite).
- checks: **1270/1270 tests** (92 files) · tsc clean · production build clean
  (`Live-*.js` emitted).
- new tests: pacer timeout frees the slot; caller signal preserved; reset
  count reports 138 (not the 100-row window).
- deployed state: shipped to `tacit-cow-15` 2026-10-21 22:05:28Z, exit 0,
  "Schema validation complete". `reset.getLiveLedgerCounts` on the live
  deployment returns `{closed: 138, open: 0, capped: false}` — the number
  the card now promises, and 38 more than the page window it used to read.
- first tick on the deployed build: live 22:18:02Z
  (`BOT STOPPED — no entry scan`), paper 22:18:14Z
  (`40 scanned · 27 signal(s) · 1 entered · 26 blocked`) — crons, pacing and
  the paper entry path all healthy after the push.

## Remaining limitations

- The live archive writes every closed trade into ONE `liveLedgerArchive` doc.
  138 rows is fine; at ~1000+ rows the insert approaches Convex's 1MB document
  cap, at which point the reset would fail (transaction aborts — nothing is
  deleted, so it is safe but stuck). Batching it like the paper archive is the
  durable fix.
- Pacer rate (4 in flight / 125ms) was measured from this host's egress, not
  the deployment's; an armed tick is still the final proof.
- `liveStats.closedCount` reads 181 while the ledger holds 138 rows (drift that
  predates this session). The reset card now counts rows, not stats, so the
  number it shows is the number it deletes — but the drift itself is unexplained.

---

# SECOND PASS — 2026-10-21 22:2x–23:0xZ (deeper: wiring, not just diffs)

The first pass read the diff of each change. This pass followed the data instead:
who calls what, which row each reader actually opens, and which runtime a request
leaves from. Five of the six findings below were invisible in the diff.

## 1. The pacer did not cover the relay fan-out (high)

`pacedFetch` bounds requests inside ONE action execution. The paper/Layer-1 ticks
do not fetch in-process — they fan out through `ctx.runAction(marketRelay.*)`, one
execution per call, each with its own gate. Layer 1 fires ~5 relay calls per pair
(40 pairs), so the burst the gate was built to prevent was still there, just
spread across actions. The journal's "Layer 1's 240-request scan is now paced
too" claim was therefore false in production.

Fix: `convex/marketFetch.ts` now runs every relay call through a caller-side
`createGate()` (4 in flight, 125ms apart), which sees the whole tick's fan-out.
`createGate` is the same primitive the fetch pacer is built on, tested for the
concurrency ceiling and for freeing a slot on a throw. Private/order calls stay
outside the file, so execution never queues behind market data.

## 2. Retention used the narrower of two tunable windows (medium)

Two rankings read the pruned ledger: the session breaker (`sessionBreakerLookbackDays`)
and coin priority (`coinPriorityLookbackDays`). The prune used only the session
window, so setting the coin lookback to 30 days would compute a 14-day record and
label it 30 — silently. Fix: `measuredWindowDays()` (pure, tested) returns the
wider of the two; each reader still filters to its own window.

## 3. Per-book config fields were savable where nothing reads them (medium)

`updateConfig` writes per-book fields to the saved book's row, but the engines
read the MEASURED thresholds from the PAPER row (`resolveSessionBreakerConfig` /
`resolveCoinPriorityConfig`) and the ARM switches from the LIVE row. Editing a
lookback on the Live tab patched the live row only — the panel showed a number
the gate never used. Fix: the mutation mirrors each field to the row that reads
it (measurement knobs → paper, arm switches → live), so a save is effective from
either tab.

## 4. Two ticks could fail silently (medium)

- The paper tick wrote its summary only at the end and had no top-level catch: a
  throw left the tile showing the previous scan as current, and the run lease
  un-released for one or two fires. `strategyTick` is now a thin public wrapper
  around `strategyTickRun` that records `TICK FAILED — <reason>`, frees the lease
  and rethrows.
- The live EXIT tick (the pass that manages real stops) had per-case messages
  but no unexpected-throw trace. `liveExitCron` now stamps
  `EXIT TICK FAILED — <reason> (open positions not managed this pass)` before
  rethrowing.

## 5. Reset card could print the stats number as the ledger count (low)

While the new count query was loading, the dialog fell back to
`liveStats.closedCount` — which is exactly the number known to drift (181 vs 138
rows). It now shows the authoritative count or "…", never the stats fallback.

## Checked and found sound this pass

- `sessionOf` labels are identical in all three copies (paper, live, engine), so
  the veto's `session|side` key cannot miss.
- Paper tags the trade with `sessionOf(signalBarTime)`; live gates on the same
  anchor — boundary bars cannot disagree.
- `foldBookStatsBatch`'s missing-doc rebuild is correct as written (rebuild is
  taken before deletion and before the carry patch, so it already equals
  ledger-after + carry-after); its comment was the only wrong part.
- Indexes used by the prune and the breaker (`by_book_status_exitTime`,
  `by_book_status_entryTime`, `by_status`, `by_day`) all exist; the prune had
  nothing to delete yet because layer2's oldest close is 2026-10-13 (the 46
  expired rows belong to the aplus/proxy books, which are not pruned).
- Position cap, session veto, coin veto, coin ordering and the reset guards all
  behave as documented on re-read; the coin veto inside `processPairLive` is
  unreachable by design when the losing tier is blocked upstream.

## NOT fixed — reported, because the fix is a policy or scale decision

- **Unauthenticated destructive mutations.** `reset.resetBookData` (wipes both
  ledgers) and `strategyEngine.updateConfig` (rewrites gates/leverage) accept
  calls with no identity, while live order placement and the live arm/disarm
  controls DO require the owner (`assertLiveOwner`). Convex deployment URLs are
  public, so anyone who knows `tacit-cow-15.convex.cloud` can POST a reset.
  Adding the owner check is a three-line change but breaks the documented CLI
  reset flow and changes who may operate the book — the operator's call.
- **Live archive is one document.** ~1000 closed rows approaches Convex's 1MB
  doc cap; the reset would then abort (nothing deleted, but stuck).
- **Pacer rate is calibrated on this host's egress**, and two crons that fire on
  the same minute (:03 paper, :03 live) each own a private gate — their rates add.
- `liveStats.closedCount` (181) still disagrees with the ledger (138 rows); the
  card no longer trusts it, but the drift itself is unexplained.

## VERIFICATION — second pass

- `bunx tsc -b --noEmit` clean · **1274/1274 tests** (92 files) · `bun run build` clean.
- new tests: `createGate` ceiling + throw-release, `measuredWindowDays` bands,
  reset count (138 vs a 100-row window), pacer timeout + caller-signal passthrough.

Deployed 2026-10-21 22:46Z (`bunx convex deploy`, exit 0, schema validation
complete). First ticks on the deployed build: live entry 22:48:02Z
(`BOT STOPPED`), live exit 22:48:29Z (`no open positions`), paper 22:48:22Z
(`40 scanned · 24 signal(s) · 0 entered · 24 blocked`). The paper scan now writes
~19s after its :03/… fire (was ~11s) — that is the caller-side gate spacing the
relay fan-out, not a blocked tick.

---

# THIRD PASS — 2026-10-21 23:2xZ

The second pass followed the wiring. This one followed the **data**: every claim
below was checked against the live deployment as well as against the code, so it
also retracts one earlier finding and grounds the rest in measured numbers.

## 6. The real-money rail had no request timeout at all (high)

`privateRequest` is the single funnel for every signed MEXC call — 19 call sites:
balance, open positions, order create, market close, order history, TP/SL attach,
cancel, amend. **None of them passed a signal.** The public market reads are
bounded (`pacedFetch` → `AbortSignal.timeout(20s)`); the private rail that manages
real money was not.

Consequence, in the two places it matters:

- An exit pass that stalls in `fetchOpenPositions()` never reaches its own
  "open positions fetch failed — no ledger closes fabricated" branch, so the pass
  manages nothing and says nothing until the platform kills the action.
- An entry pass stalls before its summary write, so the 15-minute slot is gone
  with the previous scan still on screen.

Fix: `PRIVATE_REQUEST_TIMEOUT_MS = 15_000` (`AbortSignal.timeout`), with the
**body read inside the same try** — a stalled body is the same hang, and an abort
there rejects `res.text()`, not `fetch`. An aborted request is classified
`ambiguous: true`, which is already what every network failure in this function
means, so the durable-intent reconciliation (not a blind retry) governs the
follow-up. No call-site changes were needed: `isDefinitiveMexcError` is false for
an unclassifiable error everywhere it is read, so all 19 sites already take the
"do not assume the order failed" path.

## 7. A failing reconcile silently swallowed the live entry slot (high)

`liveEntryCron` runs `reconcileLiveIntents` **before** the entry tick, and that
call was unguarded. Any throw there (a MEXC private call, a DB write) meant the
tick never started — so its own `TICK FAILED` trace never ran — and the Live page
kept rendering the previous scan as current. The `reconciliation-pending` branch
had the same defect from the other side: it returned without writing
`lastScanResult` at all.

The exit cron already wraps the identical call in `.catch(...)`; the entry cron
did not. Fix: both failure paths now write a visible
`ENTRY SCAN DEFERRED — …` line and return. Entries stay deferred rather than
proceeding (opening a duplicate position is the worse error), but the deferral and
its reason are now on the page.

## 8. The archive prune broke the balance invariant it promises to keep (medium)

`archive.pruneClosedDetailsPage` deletes closed detail rows and deliberately
leaves the lifetime counters alone — the card says "Balance is NOT touched". But
the paper book does not store its balance as a running total; it RE-DERIVES it as
`start + carry + ledger` (`restoreLayer2Balance`, `mining.reconcileBalances`).
Deleting a row without moving its P&L into the carry therefore made the next
"restore balance" come out short by exactly the pruned P&L. The measured-window
prune already folded its deletions into the carry; this second prune path did not,
so the two disagreed about what "carried" means.

Fix: the page handler now accumulates the deleted rows' realized P&L, wins, fees
and R and folds them into the same `archived*` accumulators the window prune uses
(one patch per page). Live is deliberately skipped — its equity is the exchange's
and nothing rebuilds its counters from the ledger.

Measured reachability: today the 14-day window prune deletes everything older
first, and the live prune is offered at 30 days — so at the CURRENT settings this
path deletes nothing for layer2 (its oldest close is 2026-10-13, inside the
window). It becomes live the moment the lookback is widened past the retention
clicked, which is exactly why it must fold, not just be documented.

## RETRACTED: "`liveStats.closedCount` drift is unexplained"

It is explained, and by design. Measured against the deployment:

| reading | value |
| --- | --- |
| `liveStats.closedCount` / wins / P&L | **181 / 65 / −$2.2815** |
| `liveTrades` closed rows / wins / P&L | **138 / 44 / −$4.5519** |
| oldest stored close | **2026-09-21** |
| last live reset (archived 45 rows) | 2026-09-12 |

138 + 43 = 181, and the ledger's oldest row sits at exactly the 30-day retention
boundary — the 43 rows closed 09-12…09-21 were removed by the closed-trades
**Prune** control, which by design leaves the lifetime counters alone. So the two
numbers answer different questions ("all time" vs "stored"), the gap is 43 pruned
rows, and the Live page now shows both side by side. The journal's earlier entry
claimed a silent drift; that was wrong, and no code change is warranted.

## Verified against the deployment (not just read)

- **Paper ledger/stats agreement is exact.** Paginated all 213 closed layer2 rows:
  213 rows, 97 wins, +30.7015 P&L, fees 30.3557 — `bookStats` says 213 / 97 /
  +30.70147 / 30.3557. The incremental fold has never drifted.
- **Balance identity holds.** `paperAccount.balance` = 180.70147 =
  150 (`startBalance`) + 30.70147 (ledger); carry is empty, as it must be for a
  book nothing has been pruned from yet.
- **Every registered cron is punctual.** Heartbeat ages at 23:20Z matched each
  schedule to within its own run time (live-entry/exit 2.9m, L1 5.6m, exit 3.2m,
  rlock 3.1m, 15m/4h/12h/daily jobs all on their boundaries). No queue backlog —
  the earlier 5-minute offset I suspected was my own timestamp arithmetic.
- **Cron/heartbeat table is in sync** with `crons.ts` for all 13 registered jobs
  (the extra rows in `cronHeartbeats` are retired jobs — aplus, wolfe, proxy — that
  the panel never renders).

## Also checked and found sound this pass

- `processPair` (paper) wraps its whole body in a try/catch that journals
  `pair-scan-error`, so the paper tick's `Promise.all` is safe per pair; the live
  tick's `allSettled` is needed only because `processPairLive` has no such guard.
  No asymmetry to fix.
- The live position cap's check-and-increment (`cap.used >= cap.max` → `cap.used++`)
  has no `await` between the two, so a 6-wide parallel batch cannot over-open.
  Ledger-only fallback is conservative (`Math.max(ledger, exchange)`).
- `PAIR_CONFIGS` is dead weight for the universe: it is read only to seed
  `account.pairs` on first creation, and nothing iterates it. The stale 29-name
  array on the layer2 account is therefore inert (no code path reads it, no UI
  renders it).
- All indexes used by the new paths exist (`by_status` on liveTrades, `by_name` on
  paperAccount, `by_book_status_exitTime` on paperTrades).

## VERIFICATION — third pass

- `bunx tsc -p tsconfig.json --noEmit` clean · **1276/1276 tests** (92 files, +2)
  · `bun run build` clean.
- New tests: pruned paper rows fold into the carry (P&L, wins, fees, R, newest
  exit, accumulation over existing values) and the live book is left alone. Both
  fail on the pre-fix handler.
- Deployed 2026-10-21 23:33Z (`bunx convex deploy`, exit 0, schema validation
  complete). Ticks after deploy: live entry 23:48:02Z (`BOT STOPPED`), live exit
  23:48:29Z (`no open positions`), paper 23:48:17Z
  (`40 scanned · 24 signal(s) · 1 entered · 23 blocked`), L1 23:45:46Z
  (all 40 pairs written), r-lock 23:47:46Z, intent reconcile 23:50:01Z.
- **NOT exercised post-deploy: the private rail itself.** The bot is stopped and
  there are no open positions, so no signed request runs on a normal tick; the
  public connection probe requires the owner's identity. The primitive it now
  relies on (`AbortSignal.timeout`) is the same one `pacedFetch` uses, and the L1
  tick at 23:45:46Z fetched and wrote all 40 pairs through it in the same Node
  runtime — so the API is available, but the private path's first real execution
  will be the next entry/exit, and the abort branch has not been seen live.

---

# PAPER IS UNCAPPED / LIVE IS CAPPED AT 10 — 2026-10-22 00:0xZ

Operator rule: paper is the data-gathering sensor, so it takes every qualified
signal it can; the concurrent-position limit exists ONLY on live, and it is 10.

## What was already true (verified, no behaviour change needed)

- `maxOpenPositions` is a field on **liveAccount only** (`schema.ts`); the paper
  book has no equivalent field and no code path reads a position count as a gate.
  Grep of `strategyEngine` / `paperTrading` for `maxOpen|MAX_OPEN` returns
  nothing.
- The only concurrency rules on paper are the **one-position-per-coin duplicate
  lock** (a duplicate guard, not a count cap) and the **1h per-pair cooldown**.
  Neither limits how many pairs are open at once.
- Both exit paths read the whole open book with `collect()`
  (`rLockExit.layer2ExitTick` and `strategyEngine.resolveLayer2Exits` via
  `getOpenLayer2Trades`), so positions past any imagined limit are still managed
  to their stops. There is no de-facto cap hiding in the management path.
- Evidence from the deployment: **7 open paper positions** (FIL, HBAR, MUU, PYTH,
  SEI, TAO, UNI) and the 00:03:39Z scan entered **2 in one tick**
  (`40 scanned · 19 signal(s) · 2 entered · 17 blocked`).
- The last 120 signal-log rows contain **zero** cap-like vetoes. What actually
  blocks a paper signal is the gate set: no sell-flow 13, ATR spike 12, RSI heat
  9, HTF EMA 6, 3m confluence 3, 1h volume climax 2, 1h candle-size 2, 1h
  dead-candle 1.
- Live carries `maxOpenPositions: 10` on its account row (read from the
  deployment), inside the 1–20 clamp.

## What changed (so it stays true)

- `LIVE_DEFAULT_MAX_OPEN_POSITIONS` 3 → **10**: the seed/fallback value only
  applies to a fresh or reseeded account row, and dropping an armed book back to
  3 on a reseed would be a silent business change. The clamp stays 1–20.
- The paper tick's open-position read now carries the invariant in writing — no
  slot count on this book, ever, and why (a cap would make the record every gate
  is validated on depend on how many other pairs happened to be open).
- `paper-uncapped.test.ts`: pins that the two open-book reads never truncate
  (60 open rows in, 60 out, across both books). A `.take(n)` added to either
  query fails the test instead of silently stranding stops.

## BLOCKED: the backend redeploy

`bunx convex deploy` now returns `401 Invalid Convex deploy key` for the key in
`.env.deploy` (unmodified, same key that deployed successfully at 23:33Z; two
retries, ~00:07Z and ~00:09Z). The site deploy is unaffected and already current.

Nothing the operator asked for depends on this deploy: the deployed build already
has no paper cap, and live's row already reads 10. What is unshipped is the new
default constant (fresh accounts only), the comments, and the test. Refresh the
deploy key (Convex dashboard → project settings → deploy keys) and re-run
`bunx convex deploy` to pick them up.

---

# LIVE LEDGER WIPED FOR A FRESH PERFORMANCE RECORD — 2026-10-22 00:19:45Z

Operator request: delete every closed live trade, then arm for a clean record.

Preconditions checked before the wipe: `liveAccount.enabled = false` (stopped),
`liveTrades` open rows = 0, closed rows = 138. Both guards in
`reset.resetBookData` therefore passed rather than being bypassed.

Result (`reset:resetBookData {paper:false, live:true}`):
`archivedTrades 138 · statsReset true · accountReset true · signalsDeleted 0`
— the paper books and the decision log were not touched.

- Archived first: a new `liveLedgerArchive` doc, `tradeCount 138`,
  `reason "fresh live performance record before arming (2026-10-22)"`,
  `purgedAt 1792628385724`. (One document, ~200 KB at ~1.5 KB/row — inside
  Convex's 1 MB cap. It is readable in the Convex dashboard under Data →
  liveLedgerArchive; the app has no UI for archive bodies.)
- Deleted: all 138 `liveTrades` rows and the `liveStats` doc.
- Reset: `totalEntries/totalCloses/totalEntryErrors 0`, `lastSignalTimes`,
  `pendingSignals`, `entryErrors` cleared (so no 1h cooldown can block the first
  entry of the new window); balance snapshot kept (`$13.2974`, refetched from the
  exchange each tick), leverage 30, max open 10.
- Verified after: `getLiveLedgerCounts {closed:0, open:0}`,
  `getLiveClosedStats` all zeros, paper `bookStats` unchanged (214 / +28.7225).
- First tick on the empty ledger, 00:33Z: entry `BOT STOPPED`, exit
  `no open positions`, r-lock idle — no errors, safe to arm.
