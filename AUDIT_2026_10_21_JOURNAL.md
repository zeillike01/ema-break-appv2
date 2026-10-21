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
