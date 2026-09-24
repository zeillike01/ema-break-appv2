# SHADOW TAGS — the record-only forward test (wired 2026-09-23)

> **SUPERSEDED same day (user decision, §0 below): the three strongest tags are
> now REAL GATES on the paper book. The shadow tags remain in place and still
> accumulate — they are the measuring stick the gates must justify themselves
> against at every journal check.**

**Decision this implements.** "Wire it in both, just check it every time we journal.
I'll just disarm the live for now." The three candidate entry filters from this
session's labs are wired to BOTH books as SHADOW TAGS: recorded on every decision
row and entry row, read by nothing. A tag arms as a real gate only when its forward
record clears the pre-committed promotion bar at journal time.

**Status: live book remains disarmed (untouched by this change — it was already
`enabled: false`). Paper continues trading exactly as before. Nothing blocked, no
gate, no threshold, no score changed.**

## §0c. UBI — the invented breadth indicator joins the shadow set (2026-09-23, latest)

User decision: "UBI as a shadow tag today. Wire this in live also as shadow."

The Universe Breadth Index (DD_REDUCTION_JOURNAL, `lab:dd`) — share of
tracked pairs whose 15m EMA50 rose over the last 4h minus the falling share,
in [-1, +1] — is now recorded on BOTH books as a SHADOW tag (blocks nothing):

- `ubi-long-against` — LONG entered while UBI < 0 (the lab's losing alignment:
  −0.09 R/t)
- `ubi-short-against` — SHORT while UBI > 0 (+0.01 R/t, also unaligned)
- raw `ubiAtDecision` number rides every tagged row for finer cuts later.

Wiring: pure `computeUbi`/`ubiShadowTags` in src/lib/h4-shadow.ts (6 unit
tests); one shared 30-min-bucket cache (src/convex/ubiCache.ts, ~48
recomputes/day across BOTH books, ~0 marginal per tick); tags ride the same
shadowFields path as the h4 tags on paper decisions, paper entries, live
entries, and the strategySignals decision rows. `lab:shadowcheck` prices them
automatically (it iterates every tag it finds). Promotion bar unchanged:
≥30 tagged rows AND day-paired t ≥ 2.5, or >95% random-control beat.

What the forward test arbitrates: the lab's side-split (longs against a
falling universe lose) was directionally strong but failed paired-t on 17
days (0.84–1.36). If the alignment tags keep pricing losers on fresh data,
the candidate gate is side-alignment (longs need UBI ≥ 0, shorts ≤ 0) — NOT
the naive blanket veto the lab rejected.

## §0b. FINAL DECISION (2026-09-23, latest): "Keep all the gates run for now — wire it in the live also, monitor at every journaling"

Supersedes §0's paper-only scope. All FOUR gates are now enforced on BOTH
books (paper + live) with the same `h4GateBlocks` code and the same
resolveConfig defaults (default-ON; explicit stored `false` disables one).
The 3-month backtest (`H4GATE_3MONTH_JOURNAL.md`, `lab:gate3m`) held the
climax and RSI-heat gates (−0.135 / −0.655 R/t deleted) but REVERSED the two
size gates (they deleted +0.074 / +0.117 R/t cohorts on engine entries, t too
low to confirm either way); the user chose to keep them all running and let
the journal-time shadow record arbitrate — if a bucket keeps being profitable
on fresh data, flip its toggle off (config, no code).

Audit note (fixed same day): `resolveConfig` originally STRIPPED the four
fields (fixed literal), which made the toggles dead knobs and the engines ran
gates at defaults regardless of the config row. Now mapped in the resolver
and covered by the read-back verification below.

## §0. SUPERSEDING DECISION (2026-09-23, later): "Just wire it in the paper. No shadowing"

User decision: enforce the three strongest findings as REAL gates on the PAPER
book only; live keeps no gate (and stays disarmed). The shadow tags stay wired on
both books — they remain the journal-time evidence that the gates are behaving
as the labs predicted (and the measuring stick if one needs to be switched off).

**What is enforced now (paper only, `strategyEngine.processPair`, via
`h4GateBlocks` in src/lib/h4-shadow.ts):**

| gate | rule | lab evidence (17-day replay) |
|---|---|---|
| 4h volume climax | block ANY entry while the newest closed 4h bar's volume ≥ 4× its prior-20 median | −0.39 R/t, 22.6% WR (n=115) |
| 4h big-before-pullback | block PULLBACK entries (extAtr < 0.55 ATR beyond EMA21) when the last closed 4h range ≥ 4% | 0.07 R/t, 38.4% WR (n=331) |
| 4h dead-before-pullback | block PULLBACK entries when the last closed 4h range < 1% | 0.12 R/t, 42.7% WR (n=218) |
| RSI heat | block both sides when side-aligned RSI(7) ≥ 80 | −0.19 R/t, 29.5% WR (n=129) |

- **Fail-open everywhere**: a missing 4h reading or RSI never blocks (tested).
- **Config knobs (all default to the lab-measured ON values)**:
  `h4VolClimaxBlock` / `h4PullbackBigBlock` / `h4PullbackDeadBlock` (booleans),
  `rsiHeatMax` (number, 0 = off) — paper config panel/`updateConfig` only; the
  live engine's code path never reads them.
- **Ordering**: the gates run AFTER the decision record is captured and BEFORE
  the price fetch, so a gated candidate is journaled with its full score vector
  (shadow tags + fields) and also lands in the veto journal via the standard
  "LONG/SHORT blocked —" result shape. No extra MEXC call on a block.
- **The paper vs live difference is now deliberate and documented**: paper
  carries these three quality gates + longSlopeMin; live carries the shipped
  stack. Compare books knowing that.
- **9 new unit tests** for `h4GateBlocks` (24 total in the file): boundaries
  (4% is big, 1% is not dead, 4× is climax), fail-open on null readings,
  per-gate toggles, side alignment, priority (climax first).

## The tags (src/lib/h4-shadow.ts — pure, 15 unit tests)

| tag | fires when | lab evidence (17-day replay) |
|---|---|---|
| `h4-vol-climax` | newest closed 4h bar volume ≥ 4× its prior-20 median (log2 ≥ 2) | 115 trades, −0.39 R/t, 22.6% WR |
| `h4-big-before-pullback` | 4h range ≥ 4% of price AND entry is a pullback (extAtr < 0.55) | 331 pullback trades, 0.07 R/t, 38.4% WR |
| `h4-dead-before-pullback` | 4h range < 1% AND pullback | 218 pullback trades, 0.12 R/t, 42.7% WR |
| `rsi-heat-70` / `rsi-heat-80` | side-aligned 15m RSI(7) ≥ 70 / ≥ 80 on the signal bar | ≥80: 129 trades, −0.19 R/t, 29.5% WR |

Thresholds are exported constants measuring exactly what the labs measured.

## How it's wired (zero extra MEXC load beyond ~192 fetches/day)

- **`src/lib/h4-shadow.ts`** — pure tag evaluation. No I/O, no Convex imports.
- **`src/convex/h4ShadowCache.ts`** — bar-guarded per-pair cache of the newest
  closed 4h bar's (rangePct, volLog2), the `btcRegimeCache` pattern generalized
  per pair: cached while the 4h bucket is current (hit = byte-identical to a
  fetch), else one 21-bar 4h fetch + best-effort store. Shared by BOTH books.
  Worst case ≈ 32 pairs × 6 bars/day = ~192 fetches/day, ~0.13 req/min, against
  the ~19,200/day the stack already spends (≈1% — and ~0 marginal on the live
  book while disarmed, since disarmed ticks scan nothing).
- **Paper** (`strategyEngine.processPair`): shadow context computed once per
  gated candidate → written into the decision-record rows (`strategySignals`,
  both entries and rejections) AND onto `paperTrades` via `insertTrade`.
- **Live** (`liveBroker.processPairLive`): same context → `recordLiveEntry`
  (fields are optional in the mutation args; old rows stay valid).
- **Schema**: `shadowTags: string[]` + `shadowH4RangePct` / `shadowH4VolLog2` /
  `shadowRsi7` (optional) on `paperTrades`, `liveTrades`, `strategySignals`; new
  `h4ShadowCache` table (by_pair, by_fetched indexes).
- **Retention**: `cleanup.pruneH4ShadowCache`, daily, 8-day retention (~1.5k rows).
  Stale rows are never trusted (bar-guarded), so pruning only reclaims space.
- **Missing readings stay missing** — no 4h reading → no tags fire, fields absent.
  A null is never rendered as zero.

## The journal-time check

```
bun run lab:shadowcheck
```

Read-only. Per book: tag coverage (a wiring failure shows up as 0% coverage, not
as a null result), fire counts, and per-tag pricing of the deleted population
(n, netR, R/t, WR) with the day-paired kept-vs-deleted t — over the closed
tagged trades only.

**Pre-committed promotion bar (agreed before any data):** a tag becomes a real
config gate only if, with ≥30 deleted rows, its day-paired t ≥ 2.5 — or its
deletion beats 95% of matched random deletions. Expected accumulation at paper's
~68 entries/day: first readable review in ~1 week, clean 2.5-t review in ~3–4
weeks. Live accumulates only while armed.

## §0d. LSI / lockstep — side-split result (2026-09-24)

The second drawdown indicator remains record-only. Re-run after the lab was
extended to print a side-split same-day contrast:

- **Base replay:** 20,124 entries, +4,787.85R, R/t 0.24, PF 1.44, maxDD
  1,284.02R.
- **Lockstep entries:** 372 entries, all on 2026-09-11, net **-124.50R**,
  R/t **-0.33**, WR 22.85%, PF 0.57.
- **LONG split:** 309 lockstep entries, R/t **-0.47**, WR 17.48%. Calm LONGs
  were +0.31 R/t overall.
- **SHORT split:** 63 lockstep entries, R/t **+0.33**, WR 49.21%. Calm SHORTs
  were +0.19 R/t overall.
- **Same-day LONG check:** on 2026-09-11, lockstep LONGs were -0.47 R/t, but
  calm LONGs on that same day were also negative at -0.72 R/t. The day effect
  is therefore still material and the fair contrast is not clean enough to
  promote a LONG-only veto.
- **Short side:** lockstep shorts were profitable, so deleting all lockstep
  SHORTs would remove positive expectancy.
- **Block thesis:** 53 qualifying 6h blocks; LSI/block-net correlation was
  -0.17. The worst blocks had mean LSI 0.48 versus 0.36 for the best blocks,
  which is directionally consistent with clustering but weak.

**Decision:** no gate, no live change, and no shadow-tag threshold change.
Continue recording `lsi-lockstep-long` and `lsi-lockstep-short` and review the
same side-split at each journal. The current 372-row population is not enough
for promotion because it is concentrated in one day, despite beating 0/500
matched random deletions; that control is not a substitute for independent
forward days. The safe read is: LSI is promising for LONG drawdown tagging,
but not yet proven as a production veto.

## §0e. LSI three-month lookback sweep (2026-09-24)

The new `lab:lsi3m` replay covers 2026-06-19 → 2026-09-19 (92 days) on 25
pairs. It uses the audited EMA50 break + HL/LH engine, 4H EMA75 filter, and
shipped R-lock exit. Only the LSI window changes; the LSI threshold remains 0.65.

Base book after correcting 4H warmup: 1,618 entries, +49.10R, R/t 0.03, PF 1.05, maxDD 94.4R.

| Lookback | LSI n | LONG lockstep R/t | Same-day L−calm | LONG-delete kept maxDD |
|---:|---:|---:|---:|---:|
| 2h / 8 bars | 357 | -0.34 | t -1.09 | **65.9R** |
| **3h / 12 bars** | **347** | **-0.24** | **t -1.88** | 77.2R |
| 4h / 16 bars | 312 | -0.43 | t -1.37 | 78.2R |
| 6h / 24 bars | 337 | -0.37 | t +0.39 | 80.1R |
| 8h / 32 bars | 333 | -0.23 | t +0.46 | 74.5R |
| 12h / 48 bars | 292 | -0.13 | t +0.48 | 75.8R |

The first run used only about 19 warmup 4H candles, so the 4H EMA75 was not
fully seeded at the start of the window. After fixing that to 300 warmup 4H
candles, the 3-hour result is weaker: same-day t is **-1.88**, not -2.45.
The 3-hour window remains the best day-level candidate among the short
windows, but **no lookback clears the standing promotion bar**. The 2-hour
window gives the best drawdown cut, while 4 hours has the worst lockstep long
result but still weaker day-level evidence.

**Decision:** keep all lookbacks lab-only for now. No lookback is a live
setting. The correct next step is a forward shadow comparison of 3h versus 4h,
long side only, with the cache timestamp recorded for staleness auditing. No
gate or live configuration changed.

## §0f. 3h LSI candidate added as a second shadow reading (2026-09-24)

The 3-hour LSI is now recorded alongside the existing 4-hour reading on paper
and live decision/entry rows. It uses the same shared 30-minute universe cache
and the same 15m fetch pass; it adds no new market-data request and changes no
entry, score, or exit behavior.

New tags:

- `lsi-3h-lockstep-long`
- `lsi-3h-lockstep-short`

New raw fields: `lockstep3hAtDecision` and `lockstep3hComputedAt`. The 4-hour
field remains unchanged. Both readings are fail-open when unavailable. The
3-hour reading is a research comparison only; it is not a veto and not a
scoring weight. The carrier no longer drops LSI when UBI is missing, and the
cache timestamp is stored so a later review can audit 30-minute bucket staleness.

While auditing the added path, the existing 1H failed-breakout helper had an
off-by-one range slice that included the breakout candle in its prior range.
The fix keeps the detector's intended contract and restores its two existing
failure tests.

## Verification

- Convex codegen completed with the new optional fields.
- `bun tsc -b --noEmit` passed.
- Full suite passed: **45 test files, 677 tests**.
- The 3h candidate remains shadow-only; no config row changed and no book was
  armed or disarmed by this work.
