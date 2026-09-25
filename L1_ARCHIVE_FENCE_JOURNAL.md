# L1 Archive Fence Journal — the window every entry lab was frozen on

**Date:** 2026-09-25 · **Files:** `src/lib/l1-archive.ts` (new, shared loader) ·
`src/lib/l1-archive.test.ts` (new, 8 tests) · `src/lib/refresh-l1-archive.ts` (new) ·
`bun run cache:l1` (new script) · `lab-replay.ts`, `run-2sided-score-lab.ts`,
`run-candidate-score-lab.ts` (loader de-duplicated onto it) · stale span labels removed
from `run-dd-reduction-lab.ts`, `run-funding-extreme-lab.ts`

## What was wrong

Every entry lab replays from the same two archives: 15m/4h klines (a year deep) and
**L1 snapshots** (`data/lab/2sided-l1`, a paged dump of Convex's `layer1Ticks`). The L1
archive is the binding constraint — it starts 2026-09-05, the day the batched tick write
landed, so every lab window in this project is "the L1 window", roughly 17 days.

Three labs each carried their own copy of the loader, and all three shared one defect: they
trusted a **cached** page whose payload carried `nextStart: null`. A page only carries that
flag when it reached the archive head *at the moment it was fetched*. Trusting it on later
runs means the walk stops there — forever, silently.

Measured, not theorized:

```
on disk: 2026-09-05T07:52:13.396Z -> 2026-09-22T07:35:26.041Z (16.99 d)   p008 nextStart:null
server:  ...head 2026-09-25T02:45:29.427Z (19.79 d)                      cron never stopped
```

So the ARM-score lab (and every lab before it) re-replayed a 17.0-day window three days
after the data had grown, and would have kept doing it indefinitely. Nothing errored. The
labs simply re-reported the same sample — and a journal that says "17 days" cannot tell you
whether the data grew or the loader broke.

A second, smaller fence: the **kline cache was stale too** — BTC-15m ended 2026-09-16 and
most pairs 2026-09-20 — so even a correct L1 read would have been clipped by the klines.
Topped up with `bun run src/lib/fetch-kline-cache.ts --since disk --only 15m,4h`
(32 pairs × 2 intervals, `0 failed job(s)`, now through 2026-09-25).

## The fix

`src/lib/l1-archive.ts` is now the single loader (the three copies are gone):

- **Completed pages are trusted from disk.** They are also the only copy of anything the
  server has since pruned (`cleanup.ts` caps `layer1Ticks` at 60 days), so the local archive
  is append-only and can outlive the server's retention.
- **The LAST cached page is always re-fetched** and rewritten. Only the server knows whether
  the archive has grown behind it. New pages are then appended from its `nextStart` as usual.
- Ticks are de-duplicated by timestamp, since a page that grows can repeat a tick the next
  page already had.
- The loader prints the span and the head's lag on every run, and **warns when the head is
  more than 6 h old** — a silent-freeze alarm for the failure mode above.
- `L1_CACHE_OFF=1` re-dumps everything from scratch.

`bun run cache:l1` ages the archive forward without running a lab and prints what it found
on disk vs what the server has. 8 tests pin the fence: the grown-tail case, the confirmed
head, the duplicate tick, the cache bypass, retention survival, and the stale-head warning.
Typecheck clean; full suite green (below).

## Effect on the archive

| | before | after |
|---|---|---|
| L1 archive | 2026-09-05 07:52 → 09-22 07:35 (**17.0 d**, 4,736 ticks) | → 09-25 02:45 (**19.8 d**, 5,121 ticks) |
| klines 15m/4h | BTC to 09-16, most pairs to 09-20 | all pairs to **09-25**, 0 failed jobs |
| scoreable days (48 h outcome horizon) | **14** | **19** (train 13 / test 6) |
| ARM-score gated entries | 5,616 | **8,525** |

The recording started 2026-09-05 and `cleanup.ts` retains 60 days, so the archive grows one
day per day until it saturates on **≈2026-11-04 at ~60 days / ~58 scoreable days** — 3× today's
window. Until then, every lab's sample is a moving target and each run is a fresh slice of
walk-forward. Every lab journal written before 2026-09-25 understates its own sample; the ones
re-run here are `lab:armscore` (see ARM_SCORE_JOURNAL.md) and `lab:dd` (see
DD_REDUCTION_JOURNAL.md). The rest are listed in the follow-up queue at the end of this file.

## Honest limits

- **No verdict moved.** Both re-runs land on the same verdicts as the 17-day versions, now
  with ~50% more entries behind them. More days bought robustness, not a new answer.
- 19 days is still 19 days. The walk-forward has 17 test days, and every split of 19 days
  leaves 6 test days in it; nothing here makes a 19-day entry-ranking claim trustworthy.
- The kline top-up and the L1 refresh both need the network (MEXC, Convex). Neither was
  previously *checked*, which is why both fences rotted: no lab printed "this is the window I
  actually got". Two labs lied about it in their own headers (`run-dd-reduction-lab.ts` said
  "L1 09-05 → 09-22" while replaying 09-05 07:52 → 09-25 02:45; `run-funding-extreme-lab.ts`
  carried the same frozen label) — those hard-coded spans are gone and both now print the
  window they actually replayed.

## Still frozen, not yet re-run

Every L1-replay lab journal predates the fix, so its "17-day" sample and its verdict are now
underpowered relative to what the archive can supply. The affected labs are exactly the ones
that read the L1 archive — `backtest:2sided`, `lab:candidatescore`, `lab:exhaustion`,
`lab:volumesize`, `lab:lockstep`, `lab:funding` (plus `lab:armscore` and `lab:dd`, re-run
above). Kline-only labs (the 6m/3m and gate sweeps) are untouched by this fence. They are cheap
to re-run once the archive is refreshed — the build pass is seconds and only the refit is slow
— but each verdict needs its own read against its own bar, not a bulk re-print, so they are
left as the next step rather than claimed here.

**Checks:** `tsc -b --noEmit` clean · **754 tests / 49 files** pass · `bun run cache:l1`
brings the archive to the server head · `bun run lab:armscore` and `bun run lab:dd` complete
on the extended window.
