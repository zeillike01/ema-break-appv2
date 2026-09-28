# MARKET STRUCTURE JOURNAL

Structure = confirmed swings, levels with memory, and BOS/CHoCH/sweep events, read causally at the
entry bar. Record-only. Nothing in this arc gates, sizes, or vetoes anything.

**Status: NOT PROMOTED (both samples). Do not build a structure gate from this.**

---

## §0 — Why structure was considered at all

Every feature the strategy scores on is **local and Markovian** — this bar plus a short lookback:
EMA5/20, book imbalance, flow bias, ATR, RSI. None of them describes *where price is*. A human
reading a chart is not doing more arithmetic per bar; they hold a small set of **persistent objects**
(levels that were rejected before, the last confirmed swing, whether the market just broke or just
failed) and compare the current bar against them.

That is the real gap, and it is a *representation* gap, not a missing indicator:

| Gap | Evidence in the code |
|---|---|
| No persistent per-pair state | every call recomputes from a window; nothing remembers a level |
| No level identity | `paperTrading.ts:246` uses `Math.max(...recent)` — a rolling max, a different number every bar |
| Almost nothing relational | one relational feature exists (`distToSwingSr`), built on the wrong primitive |
| No event identity | displacement is detected but nothing consumes it into "trend up, BOS at t" |
| Two incompatible "pivots" | `strategy.ts:493` uses left-only pivots (a rolling max); `:765` uses 5-bar confirmed swings — same name, different objects |

**Cost of the honest version (audited against `CRON_IO_JOURNAL.md`, 2026-09-23):** ~0. Function
invocations unchanged (no new cron), **MEXC unchanged** (the tick already fetches the 15m series
pivots need — `strategyEngine.ts:973`), writes unchanged (tags ride the decision document that is
already being written; `shadowTags` exists at `schema.ts:1090`). The anti-patterns that would have
cost real money: a new `structureCache` read per pair per tick, a `structureLevels` upsert table, or
reading the 380k-row `klineBars` table. Rule adopted: **derive structure in memory, persist only the
tags on the row you already write.**

**On LuxAlgo:** there is no installable library. Their market-structure work is Pine Script for
TradingView (CHoCH = a broken swing against the prevailing direction; BOS = a break of the trailing
extreme — the same primitives), delivered as a catalog of indicators, not an npm package. And a
community reimplementation would inherit the one failure mode this repo cannot tolerate silently:
**repainting** (an unconfirmed pivot re-labelled as new bars arrive). This repo has zero TA
dependencies; everything is hand-rolled pure TS. So: built, not vendored.

## §1 — Design (deliberately two parameters)

`src/lib/structure.ts` — 3 primitives, 2 parameters, ~10 tags.

- **confirmed swings** — fractal pivots, `lookback` bars *each side* (default 3)
- **levels with memory** — swings clustered within `zoneTolAtr` × ATR (default 0.5), carrying
  touch count and last-touch index — the thing a rolling window cannot express
- **two events** — BOS and CHoCH are *the same event* (a close beyond the last swing) labelled by the
  prevailing trend; a sweep is a wick beyond it that closes back inside

Deliberately **not** built: order blocks, FVGs, premium/discount, equal highs/lows, inducements. The
full SMC toolkit runs to ~15 parameters; this repo has buried nine tuned gates and had just rolled
back UBI. **The smaller surface is the feature.**

**The causal contract.** A pivot is definitionally hindsight — a swing high *is* a swing high only
because nothing after it exceeded it. So the tradeoff is unavoidable: confirm it and you are
`lookback` bars late; don't confirm it and you don't have a pivot, you have a rolling max.
`structureAt(bars, index)` reads `bars[0..index]` only and indexes nothing past `index`.
Pinned by `src/lib/__tests__/structure.test.ts` (16/16 passing), including the test that matters:

> computing at time *t* from a **truncated** series must equal computing at *t* from the full series

That single test is what makes it repaint-proof.

### The analytical claims, recorded BEFORE measuring (so they can be scored)

1. **Structure-as-directional-score is inert.** The trend gate already owns direction (`LONG` requires
   `emaFast > emaSlow`, strictly). Agreement can therefore only *loosen* entry (more bars clear
   `minScore`); disagreement is nulled upstream and has no effect at all. It is a volume knob, not a
   quality knob.
2. **The only dimension structure is not inert in is location.** The form with a natural unit is
   *R of room to the next opposing level*; `+12 for being near a level` is an arbitrary weight on a
   score that already has a documented dead knob (`minGap`).
3. **My hypothesis:** low runway (< 1R to the next opposing level) is the bad cohort.

Claims 1 and 2 were confirmed. **Claim 3 was refuted — in both samples, with the sign reversed.**

## §2 — Sample 1: the 2-week forward record (`lab:structure`, 2026-09-28)

Priced against the books' actual closed trades — `paperTrades` 509/512, `liveTrades` 135/136 (compare
UBI's 19.9% coverage: this lab computes structure itself from the local disk cache, so coverage is
near-total). Zero MEXC, zero writes, one Convex read per table.

| Cohort (paper, book = **0.338** R/t) | n | R/t | day-paired t |
|---|---|---|---|
| structure **agrees** | 221 | 0.336 | — |
| structure **against** | 288 | 0.338 | −0.81 |
| at a level | 146 | 0.244 | 1.03 |
| · level, 1st touch | 13 | **−0.554** | (n < 30) |
| · level, Nth touch | 133 | 0.322 | — |
| sweep on entry bar | 46 | 0.133 | — |
| BOS on entry bar | 58 | 0.272 | — |
| **CHoCH on entry bar** | **128** | **0.488** | — |
| fresh EMA cross ≤3 bars | 133 | 0.240 | −0.00 |

Live was worse for the idea: book −0.008, agrees **−0.113** vs against **+0.071** (t −1.28, wrong
direction), BOS −0.740 (n=11), fresh cross −0.341. **No cut on either book reached t ≥ 2.5; best 1.28.**
Day-paired blocks were only **8–15**, so "cannot be promoted" was the strongest claim available.
Runway: paper `<0.5R` was **0.445** (above the book) and the worst cohort was **"no level above, clear
runway" 0.215** (n=228, 55% stops) — the opposite of claim 3.

Thread flagged for follow-up: **CHoCH, paper n=128 at +0.488 R/t, 45.3% stops vs the book's 50.3%** —
but live only +0.068 (n=25), reversal-shaped (counter to the trend gate's thesis), one book, no
replication.

## §3 — Sample 2: the 6-month replay (`lab:structure6m`, 2026-09-28)

**Why:** 8–15 day-blocks cannot support a verdict in either direction. Six months takes them to ~184.

**Method.** A 6-month replay cannot use the book's entries — `computeLayer2Signal` scores on order-book
imbalance, flow bias and spread, microstructure that does not exist in historical klines (the same
limitation the 6-month R-lock lab documents). So entries come from the audited engine
(`runBacktest`): **EMA50 break → HL/LH confirmation → 4H EMA75 filter → `confirmLag` ON**, exits the
shipped **R-lock 1.5R / 0.25 step / 6R max**, SL 1.5%, COSTS charged by the engine (0.06% taker / 0.02%
maker, entry 0.03% + exit 0.05% slip, 0.01%/8h funding). Universe: `SEP11_25_SNAPSHOT` (25 pairs).
Structure read **at the entry bar**, `bars ≤ t` only; the engine stamps `entryTime = bar.closeTime`, so
the entry bar has genuinely closed. Loaded pair-by-pair and each pair's bars dropped before the next —
deliberately **not** `lab-replay`'s `allBars` map.

> **Caveat that governs how far any number here travels.** This is the *engine's* entry set, not the
> book's. The two share a directional thesis (price vs a slow EMA) but not a single entry bar.
> `lab:structure` prices the books; this prices the engine. Complementary, not comparable.

**Parity anchor** (the check that makes the harness trustworthy): on the documented
2026-05-28 → 09-13 window, `r-lock.ts` records **1,878 signals at +0.038 R/t**; this harness reads
**1,879 trades at +0.032 R/t**. Dead-on.

```
book: 3212 trades · net +82.893R · R/t +0.026 · WR 41.2% · stops 58.8% · 184 trading days
      (25/25 pairs · 437,557 15m bars · 3,243 engine trades · 6s wall)
```

| Cohort | n | R/t | vs rest | Δ | day-paired t | placebo p |
|---|---|---|---|---|---|---|
| all | 3212 | +0.026 | — | — | — | — |
| structure agrees | 1713 | −0.019 | | | −1.28 | — |
| structure **against** | 1499 | **+0.077** | −0.019 | +0.095 | **1.28** (183 d) | 0.084 |
| at a level | 1078 | +0.046 | +0.016 | +0.030 | 0.33 (184 d) | 0.352 |
| · level, 1st touch | 108 | **+0.309** | +0.016 | +0.293 | 0.21 (70 d) | 0.386 |
| · level, Nth touch | 970 | +0.017 | | | 0.59 | — |
| sweep on entry bar | 391 | +0.004 | +0.029 | −0.025 | −0.25 | 0.590 |
| BOS on entry bar | 431 | +0.085 | +0.017 | +0.069 | 0.09 | 0.470 |
| **CHoCH on entry bar** | **463** | **−0.069** | +0.042 | −0.111 | **−1.29** (166 d) | 0.898 |
| fresh EMA5/20 cross ≤3 b | 298 | +0.078 | +0.020 | +0.057 | 0.16 | 0.404 |

Runway bands: `<0.5R` **+0.061** (n=1549, best) · 0.5–1R −0.019 · 1–2R +0.014 · 2–3R +0.296 (n=36) ·
≥3R −0.066 · **no level at all −0.017** (n=712, worst-but-one).

**Nothing clears the bar — in either direction.** Best |t| = 1.29 (CHoCH, delete-shaped). The
structure-against cohort is the closest: t 1.28, Δ +0.095 R/t over 183 day-blocks, placebo
**p 0.084**. With ~12 cohorts tested in one table, p 0.084 is not even nominally significant.

## §4 — Verdict: two findings, one of them a clean kill

### (a) CHoCH is refuted — this is what the 6-month spend bought

The one thread the 2-week sample raised (paper +0.488 R/t, n=128, above a 0.338 book) **does not
replicate**: 6 months gives **−0.069 R/t vs rest +0.042, t −1.29, better in only 2 of 7 months**.
A single-book two-week positive on a reversal-shaped cohort was noise.

### (b) A sign that keeps repeating — and it points *against* SMC theory

Three samples, consistent direction, never significant:

| | structure **against** | structure **agrees** |
|---|---|---|
| 2-week, paper | 0.338 | 0.336 (flat) |
| 2-week, live | **+0.071** | **−0.113** (t −1.28) |
| 6-month, engine | **+0.077** | **−0.019** (t 1.28, p 0.084) |

And the same reversal on location: the *2-week* worst cohort was clear runway (0.215 vs a 0.338 book);
the *6-month* worst-but-one is again no-level (−0.017), while the best band is the tightest runway,
`<0.5R` (+0.061). My pre-registered hypothesis got the sign exactly backwards, twice.

**The honest reading is suspicion, not enthusiasm.** The pattern says "enter after a counter-move, near
a level you are trading into" — the opposite of the SMC story this module was built to test. Two
candidate explanations, neither tested: (i) `trend` from 15m HH/HL lags by `lookback`, so "against
structure" is partly a proxy for "entered on a pullback/reversal", which may be the real variable;
(ii) it is noise that happens to have a consistent sign in three overlapping samples (April 2026 alone
is the concentration month the 6-month lab already flags, and April is negative for every cohort here).

## §5 — Limitations (what this does NOT say)

- **Engine entries, not book entries.** A positive here is a *lead* for the engine and only an indirect
  hint for the live book. `lab:structure`'s 2-week numbers price the books and are the only direct read.
- **Not "structure is absent" — "structure is unpromotable at this bar."** Every cohort is within noise
  of the book.
- **No forward evidence is accumulating.** `structure.ts` is record-only and **nothing calls it** — the
  tags are not wired into `shadowFields`. So, unlike a shadow tag, this module currently generates no
  live sample at all.
- The 1st-touch cohort (n=108, +0.309, t 0.21, 70 day-blocks) has the loudest R/t and the weakest
  significance in the table. It also *reversed sign* from the 2-week sample (n=13, −0.554). Both are
  below the floor in one dimension or the other; neither is evidence.
- Cost of the search: memory-peak unchanged, 0 cgroup limit hits, 0 `oom_kill` (the streaming
  pair-by-pair design — nothing like `lab:replay`'s `allBars` bomb). Zero MEXC, zero Convex writes.

## §6 — Decision, and what would change it

**Decision: do not build a structure gate. Do not wire a structure weight.** Not as a veto (no cohort
reaches a deletable significance) and not as a bonus (agreeing with structure, the only thing a bonus
could reward, is the *worse* cohort in every sample).

This is the fourth entry-filter family this repo has measured to a negative (exhaustion, volume-size,
R-lock-vs-fixed families, and now structure) — consistent with the standing finding that **direction is
already owned by the EMA trend gate**, and consistent with `rsiPullbackMode` shipping `"off"`.

If it is ever revisited, the pre-registration must be **one** hypothesis, not ten:

1. the claim would be **counter-trend entries** (structure-against), not structure generally;
2. wiring must be **record-only tags** first, so the forward sample grows — the UBI lesson is that an
   armed gate deletes exactly the rows needed to price it (57 blocks, 48 of them on one day, and the
   tagged cohort was the *better* one);
3. promotion stays n ≥ 30 priced rows **and** day-paired |t| ≥ 2.5 **and** positive in every
   out-of-sample month — and the placebo (≥95% of matched random subsets) must pass too, which is the
   bar `split()` now automates.

### Files added by this arc

| File | Role |
|---|---|
| `src/lib/structure.ts` | pure causal primitives (pivots, levels, BOS/CHoCH/sweep, runway) |
| `src/lib/__tests__/structure.test.ts` | 16 specs incl. the truncated-series no-lookahead pin |
| `src/lib/run-structure-lab.ts` (`lab:structure`) | prices the books' 2-week forward record |
| `src/lib/run-structure-6m.ts` (`lab:structure6m`) | 6-month engine replay, cohort + runway pricing, day-paired t, matched-random placebo, per-month stability |

Nothing armed. No config read or written. `bun tsc -b --noEmit` clean.
