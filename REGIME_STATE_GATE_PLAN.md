# Regime-State Gate Lab — plan (UBI latch × BTC trend age)

**Written:** 2026-09-30 · status: PLAN (no lab code written yet)
**Parents:** `FOUR_H_EXHAUSTION_VETO_JOURNAL.md` (per-entry bands refuted → regime-state is the
named next direction) · `LOSSES_HTF_ADVISOR_JOURNAL.md` (the drawdown cohort the gate must have
caught) · `run-dd-reduction-lab.ts` (UBI's origin) · `run-ubi-ema-sweep-6month.ts` (the
gate-arming standard this lab inherits).

## 1. The hypothesis, stated precisely

Per-entry signals (StochRSI bands, EMA slope) cannot separate "pullback in an up regime" from
"first hours of a regime break" — the 4H exhaustion veto lab proved the same band that killed
the drawdown book was profitable across 6 months. A **state variable** is different: it
describes the market's condition *now*, changes slowly, and is identical for every pair. The
claim to test: **the live book's longs stop paying when a fast negative regime transition is in
progress, and a gate that blocks entries during that state skips the bleed without paying for
the recovery trades.**

Two state variables, both already invented and shipped in this repo (new code must combine,
not reinvent):

- **UBI latch** — UBI(t) = (#{pairs with 15m EMA50 rising over 4h} − #{falling}) / n, computed
  on 30-min buckets. The *latch* is the new element: `armed` when UBI crosses below a floor
  (e.g. −0.2) and stays armed until it recovers above a release level (e.g. +0.2) — hysteresis
  so a single bounce doesn't re-open the taps mid-collapse.
- **BTC trend age** — bars since the shipped `btcRegimeFromKlines` classification last changed
  (up/down/chop at the BTC_REGIME_EMA 75 / LOOKBACK 18 / ±0.5% thresholds). Hypothesis: a
  *fresh* "down" or a *fresh* flip out of "up" (age 0–6 bars = first 24h) is the dangerous
  window; an old "down" (age > 24 bars) is already priced in.

## 2. What is swept (the only variables)

| arm | sweep | fixed |
|---|---|---|
| UBI latch floor | release ∈ {−0.2, 0, +0.2} × arm floor ∈ {−0.2, −0.35, −0.5} | 15m EMA50, 16-bar lookback, 30-min buckets (shipped) |
| latch recovery-speed variants | release requires UBI ≥ level for N buckets ∈ {1, 4, 8} | same |
| BTC trend age | block windows: age ∈ {0–3, 0–6, 0–12} bars × transition types ∈ {fresh down, any fresh flip out of up, any fresh flip} | shipped regime params (75/18/±0.5%) |
| **combined** | the best latch × the best age rule (OR), and each alone | — |

Gate rule throughout: **LONGs blocked while the state is armed; SHORTs untouched** (no short
evidence); missing reading fails open — identical contract to `UBI_GATE_LONG_MAX`.

## 3. Statistics — the promotion bar, unchanged

Reused verbatim from the two prior labs (they are the repo standard now):

- cohort = engine trades inside the armed state; rest = the others; day-paired t on (cohort −
  rest) per entry day — `pairedT` from `run-daily-advisor-lab.ts`
- matched-random-deletion placebo, 500 draws, one-sided p — same file
- bar: **≥30 deleted rows · |t| ≥ 2.5 · p ≤ 0.05 · ≥10 day-blocks · OOS confirmation on the
  held-out test third of days** (declare train/test cut before reading: last third of the
  184-day window, ≥ 2026-07-20)
- additionally inherited from `run-ubi-ema-sweep-6month.ts`: **month-by-month split + both-halves
  rule** — a gate that only pays in one half is a window fit, and **net-effect accounting**
  (kept vs deleted R, maxDD kept-vs-base) so we see what the gate costs, not just what it skips
- the honest verdict computed in code, never hand-picked

## 4. Reusable components (verified present, no new data source)

| piece | location | reuse |
|---|---|---|
| UBI timeline builder (30-min buckets, causal) | `buildUbiTimeline` in `run-dd-reduction-lab.ts` | copy + add the latch state machine on top (pure function of the timeline) |
| UBI gate constants + contract | `UBI_GATE_LONG_MAX` in `h4-shadow.ts` | fail-open contract + shipped reference floor |
| BTC regime classifier | `btcRegimeFromKlines` in `btc-regime.ts` | classify BTC 4H per bar via the labs' `slice(0, i+2)` no-lookahead pattern; age = bars since last class change |
| engine entries | `runBacktest` + `getCachedKlines` + `SEP11_25_SNAPSHOT` | identical to the 4H-exhaustion lab (3,212 trades / 25 pairs / 0 missing stamps) |
| stats | `pairedT` / `placebo` / `mulberry32` / `printCohort` | from `run-daily-advisor-lab.ts`, as in the 4H lab |
| R conversion | pnlPercent / 75 | same relative-shape caveat, stated in the journal |

## 5. Proposed structure

`src/lib/run-regime-state-gate-lab.ts` + `lab:regimegate` script:

1. engine pass (identical to the 4H-exhaustion lab — same window/config/snapshot)
2. state builders: `buildUbiLatch(timeline, armFloor, release, holdBuckets)` → boolean timeline;
   `buildBtcAgeTimeline()` → {regime, age} per 4H bar, then per-entry block flags
3. stamp every entry with {ubi, latchArmed, btcRegime, btcAge} — causal reads only, fail-open
4. sweep the arms in §2 → `printCohort` per arm + month-split + both-halves + net-effect table
5. OOS confirmation pass for anything clearing in-sample
6. verdict printed by code; journal written per repo standard

## 6. Initial checks — DONE this session

- **BTC cache:** 4H 13,841 bars (2020-06-05 → 2026-09-28) — covers the window with enormous
  head for the EMA75 seed. 1H ends 09-16 (not needed; age works on 4H).
- **15m cache:** 42 pairs, ends 2026-09-25 02:30 — covers the window fully (same freshness as
  `run-ubi-ema-sweep-6month.ts`, which ran on it).
- **Per-pair 15m + 4H for `SEP11_25_SNAPSHOT`:** verified in the 4H-exhaustion lab run —
  3,212/3,212 entries stamped, 0 fail-open.
- **Machinery:** `pairedT`/`placebo` compile-and-run proven in two labs; UBI builder proven in
  the dd-reduction lab; BTC regime classifier proven with no-lookahead tests.

## 7. What would kill the hypothesis (declared in advance)

- If the latch/age cohorts don't clear the bar over 6 months → refuted, logged, like the 4H
  bands. No gate ships.
- If they clear in TRAIN only → window fit, not believed.
- If the net-effect table shows the gate costs more than it saves (deleted trades were
  profitable) → the gate is a loser even when "significant" — significance without economics
  is not promotion.

## 8. Non-goals

No live-engine changes, no config knobs armed, no paper A/B until the lab clears every bar.
This lab prices; the repo standard decides.
