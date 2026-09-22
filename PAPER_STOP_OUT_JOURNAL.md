# PAPER BOOK — STOP-OUT JOURNAL

**Written 2026-09-21 · book: layer2 paper · window: full ledger, 203 closed trades, 92 stops**

Every number below is computed from the live ledger (`paperTrading:getLayer2Trades`).
Book state at writing: **net +95.33R**, WR 45% (111 wins / 92 stops), avg win +1.70R,
avg stop −1.02R. The book is profitable *with* these stops; this journal exists because
the way it loses is not random, and part of it is addressable.

---

## 1. The one-sentence diagnosis

**Two different losses share one label.** Class A (73% of stops) is the cost of doing
business — false breaks that never went anywhere. Class B (27% of stops) is trades that
*ran ≥1R and then gave all of it back*, concentrated in a handful of over-traded pairs
during a vol spike. Class A is the entry engine's honest failure rate. Class B is an
exit-management failure, and it's the one with an addressable fix.

---

## 2. The two stop populations

| | **Class A — false break** (MFE < 1R) | **Class B — give-back** (MFE ≥ 1R) |
|---|---|---|
| count | 67 stops | 25 stops |
| avg realized | −1.02R | −1.02R |
| total bleed | **−68.3R** | **−25.5R** |
| what they looked like | MAE hits 1R before MFE ever reaches 1R; median life 134 min | peaked at 1.0–1.8R, then reversed to the full stop |
| verdict | **structural** — the entry's honest miss rate | **behavioral** — these were winners |

MFE = max favorable excursion (best R reached in the trade's life). A stop whose MFE
never got going was never a winner. A stop whose MFE cleared 1R *was* a winner and was
not paid. That distinction is the whole journal.

Within Class A, 12 stops never even reached +0.15R — dead-on-arrival entries.

---

## 3. The four mistakes, ranked by measured R

### Mistake 1 — Class B give-backs: winners returned whole (−25.5R, fully addressable)

25 trades peaked at ≥1.0R and still paid the full −1.02R. Five of them post-date the
R-lock's 09-20 ship date: WIF 1.27R, ARB 1.61R, RENDER 1.27R, WLD 1.20R, WLD 1.16R —
all five still died at −1.02R. Paper previously exited at fixed TP with no trail; the
lock exists precisely to convert this bucket into small wins. Expectation going
forward: a runner stop-out should become impossible; the worst a ≥1.5R excursion can
become is a partial give-back inside one 0.25R step (e.g. peak 1.55R, lock at 1.5R,
next 5-min sample ~1.35R). **Verify: re-run this cohort split after ~2 more weeks of
paper — Class B should collapse.**

- The ARB case on 09-20 23:33 is the caution flag: ledger MFE says 1.61R, but the row's
  own `trailPeakR` is 1.38R — the 5-minute sampler never observed the top of the move.
  A rung set from peak 1.38R sits at 1.25R, so a fast reversal can still give back
  ~2.9R-units of price between samples. The lock shrinks Class B; sampling limits
  guarantee it can't zero it.

### Mistake 2 — over-trading a small set of hostile pairs (mechanism of both classes)

| pair | stops / closed | stop rate |
|---|---|---|
| PONS | 7 / 9 | **78%** |
| ARB | 9 / 12 | **75%** |
| DOT | 10 / 15 | **67%** |
| WLD | 7 / 12 | 58% |
| TIA | 6 / 12 | 50% |
| ONDO | 4 / 8 | 50% |
| ADA | 4 / 8 | 50% |
| ZEC | 5 / 11 | 45% |

Eight pairs supply 52 of the 92 stops. The book is not losing to the market broadly;
it is losing to roughly a quarter of the universe, repeatedly. The entry score treats
every pair identically — there is no per-pair reliability feedback anywhere in the
engine. These are the exact trades a per-pair stop-rate gate would starve.

### Mistake 3 — no volatility floor: the book trades dead tape and vol spikes alike (enabler)

- Stops enter at **mean ATR 1.01% vs 0.86% for wins** — the stop cohort skews to
  elevated-vol entries. Extremes are worse: stops' p25→p75 ATR spans 0.57–1.27%, vs a
  much tighter win cohort.
- The **09-18 bleed day** (26 stops, −26.5R, all longs) entered at **mean volPct 1.35
  vs the book's 0.93** — the book chased a broad elevated-vol push and paid for all of
  it at once.
- Verified: **layer2 has no minimum-volatility gate.** (`tightAtrGateAt` exists but is
  wired only into the proxy book.) The proxy book's gate is already the precedent —
  layer2 never adopted it.

Dead-tape losses (ATR ≈ 0.5%) are the mirror image: the stop is wider than the move
the trade can realistically make, so it bleeds a full R to chop.

### Mistake 4 — shorts: 58% stop rate (the entry system barely works on the short side)

31 short trades, 18 stopped (58% vs 43% on longs), net only +3.3R from 15% of the
book's volume. The flow-score entry (book ±22 + tape ±22 vs EMA momentum's max ±22)
was tuned on a long-dominated sample; short-side reliability was never validated on
its own. Options are honest: tighten the short-side gates, or slow shorts down, or
accept them as a scratch side. What's wrong is pretending they're the same book.

---

## 4. What the data says is NOT the mistake

Ruled out as primary causes, with the numbers that acquit them:

- **Spread** — stops 0.023% vs wins 0.021%. Nothing.
- **Order-book imbalance at entry** — 0.513 vs 0.515. Identical. The flow read does not
  separate winners from stops; it gates *direction*, not *survival*.
- **Funding** — ~0 everywhere; never a discriminator.
- **Distance to swing S/R** — 3.23 vs 3.07. No effect.
- **Sessions** — stop share tracks trade share (asia 29%/29%, london 28%/24%). No
  timing edge to harvest here.
- **Regime / BTC trend tags** — distributions match across wins and stops. The
  existing HTF regime gates are not what's letting the losers in.
- **Winners' profile for contrast** — wins ride 239 min median (vs 134 for stops), MFE
  1.70R vs 0.69R, MAE 0.49R vs 0.95R. Stops die in half the time with twice the
  adverse excursion — consistent with hostile microstructure rather than slow rot.

---

## 5. Remedies, in the order I'd actually do them

1. **Already shipped (09-20): the R-lock.** Mistake 1's mechanism is removed going
   forward. This journal's next edition should show Class B near zero. That is the
   single highest-value change and it's already live on both books.
2. **Per-pair stop-rate gate (targets Mistake 2, biggest remaining bleed).** A pair
   above N stops in its last M trades (or stop-rate > X% over a window) cools down for
   K hours. Measure before arming — e.g. replay: how much of the −68.3R Class A bleed
   happens in the gated cohort, and what winners die with it?
3. **ATR floor + cap on layer2 (targets Mistake 3).** Port the proxy book's
   `tightAtrGateAt` and add a symmetric vol-spike ceiling. The 09-18 day alone argues
   for the ceiling; the dead-tape tail argues for the floor. Same discipline: measure
   the replay before flipping it on.
4. **Decide the short side deliberately (Mistake 4).** Either gate shorts harder, or
   budget them as a scratch side. Do not leave them at parity with an unvalidated
   entry.
5. **Do NOT chase Class A with exit tuning.** −68.3R across 67 trades is the entry's
   honest miss rate spread over the whole book. Tightening stops to save Class A
   would re-stop the Class B recovery trades; loosening entries would add noise
   trades. Class A is priced in; the book is net +95R with it.

---

## 6. Scorecard to re-check next edition

- [ ] Class B (MFE ≥ 1R stops) count since 09-20 — expect ~0, small give-backs only
- [ ] PONS / ARB / DOT / WLD stop rates after any pair gate
- [ ] Stop-cohort entry ATR after any vol gate
- [ ] Short-side stop rate (58%) after any short-side decision
- [ ] Book net R (baseline +95.33R at this writing)

*Mistake 1's remedy is shipped; 2–4 are proposals pending measurement. Nothing in this
journal changes live behavior on its own.*

---

## ADDENDUM 2026-09-21 — Mistake 3 backtested (`backtest:volgate`)

The floor/ceiling proposal was run through the audited 6-month engine (same harness as
the R-lock study; both anchors reproduced the documented numbers exactly — 3,212t
+0.026 R/t lock, 3,071t −0.065 fixed). Results, on the SPEC entry:

- **The ceiling is REFUTED.** Every ceiling arm (1.10–1.75%) lost R vs no gate
  (−0.003 to −0.013 net/t). The 09-18 bleed day's vol-spike entries are not, on this
  evidence, systematically bad entries — cutting them costs more than it saves.
- **The floor is promising but NOT promoted.** floor 0.60% ATR: net +32.2R over the
  anchor, compounded return +68% → +169%, maxDD 55% → 26%, on 49% fewer trades.
  Plateau at 0.45–0.60 (0.75 kills absolute returns). Autopsy: removed set was
  987 losers (−1,105R) vs 662 winners (+1,068R); 65% of removals were SHORTS.
  BUT the project promotion bar (paired-day diff > 0, |t| ≥ 2) is **not met**
  (best arm t ≈ 0) — the gate improves exposure and compounding, not provably
  per-trade edge.
- Per project discipline (cf. SmartVol: positive lab, shipped OFF): the floor ships
  as a measured candidate, not an armed gate. Re-judge on forward paper data or an
  explicit decision to buy the exposure reduction for its own sake.

## VERIFICATION — stop-out cohort census + vol-gate grid (2026-09-21)
- date / harness / window / universe: 2026-09-21 ·
  (a) `paperTrading:getLayer2Trades` full-ledger census (203 closed, 92 stops, no window);
  (b) `backtest:volgate` (src/lib/run-vol-gate-backtest.ts) · 2026-03-20 → 09-19 ·
  SEP11_25_SNAPSHOT · 25 pairs · 437,557 15m bars
- parity anchors: lock 3,212t +0.026 R/t (doc +0.026) → **observed exactly**;
  fixed 2R 3,071t −0.065 (doc −0.065) → **observed exactly** — PARITY OK
- promotion bar: floor 0.60 best arm — diff +0.048 R/t (> 0) but paired-day
  **t ≈ 0 → NOT met**; every ceiling arm Δ net/t < 0 → refuted outright
- autopsy (floor 0.60): removed 1,649 anchor trades = 987 losers (−1,104.7R) vs
  662 winners (+1,068.3R); SHORT-skewed (1,062 of 1,649 removals); second-order
  new entries 6 trades −4.2R; compounded +68% → +169%, maxDD 55% → 26%
- shipped state: gate logged-only (engine option default-OFF, `minAtrPct/maxAtrPct`);
  ceiling refuted and archived; R-lock (Mistake 1) already shipped 09-20
- checks: `bun tsc -b --noEmit` clean · `bun run test` 31 files / 439 tests passing

## ADDENDUM 2026-09-21 (2) — Mistake 2's timing axis backtested (`backtest:cooldown`)

The proposal: a 2-hour cooldown per coin after each trade. Run through the audited
6-month engine, same harness, both anchors reproduced exactly (3,212t +0.026 lock,
3,071t −0.065 fixed). `cooldownMin` blocks the NEXT entry of the same pair until N
minutes after its previous position closed; `cooldownOnlyAfterLoss` arms only after
losing closes. All arms ran the shipped R-lock exit.

- **2h (the proposal) is a no-op.** It blocks 35 of 3,212 trades in 6 months (1.1%),
  moves net/t by +0.006 and maxDD by −1.7R. The books almost never re-enter the same
  coin within 2 hours — per-pair re-chaining is already slower than the proposal.
- **The cooldown lever only bites at 24h+.** maxDD(R): anchor 215 → 135 (24h all) →
  118 (48h all) → 80 (72h all, −58R net) → **92 loss-only-72h with net/t +0.030
  (the best R/t of the grid)**. Mechanism, per the autopsy: the 1,818 removed trades
  were net ≈ 0R (726 winners +1,214R vs 1,092 losers −1,220R) — cooldowns do not
  remove bad trades, they remove OVERLAP. Drawdown is a concurrency artifact; the
  gate buys a smaller DD by spacing the same edge across time at the cost of
  absolute R (95R → 80R net) and half the trade count.
- **Promotion bar NOT met** on every arm that materially cuts DD (best t = 0.68).
  The one arm that mechanically cleared it (60min all, t = 2.61) did so on 2 outlier
  days (better 11% of days) and moved DD −0.6R — an accident, not an edge.
- Ship state: logged-only (engine option default-OFF, `cooldownMin`), same as the
  vol floor. The hostile-PAIRS axis (per-pair reliability feedback) remains untested;
  this measured the TIMING axis only.

## VERIFICATION — cooldown grid (2026-09-21)
- date / harness / window / universe: 2026-09-21 · `backtest:cooldown`
  (src/lib/run-cooldown-backtest.ts) · 2026-03-20 → 09-19 · SEP11_25_SNAPSHOT ·
  25 pairs · 437,557 15m bars · 0 skipped
- parity anchors: lock 3,212t +0.026 R/t (doc +0.026) → **observed exactly**;
  fixed 2R 3,071t −0.065 (doc −0.065) → **observed exactly** — PARITY OK
- promotion bar: every DD-material arm — loss-only 72h diff +0.030 R/t but paired-day
  **t = 0.68 → NOT met**; 2h proposal: +0.006 R/t, t = 1.86, DD −1.7R → no-op
- autopsy (loss-only 4320min): removed 1,818 anchor trades worth −5.2R — 726 winners
  (+1,214.5R) vs 1,092 losers (−1,219.7R), i.e. a NEUTRAL removal set; the DD cut
  (215R → 92R) comes from de-overlapping trades, not from skipping bad ones;
  second-order new entries 46 trades −8.4R
- shipped state: cooldown logged-only (engine option default-OFF, `cooldownMin` /
  `cooldownOnlyAfterLoss`); no book behavior changed
- checks: `bun tsc -b --noEmit` clean · `bun run test` 31 files / 444 tests passing
  (+5 cooldown semantics: default-off identity, win-anchor, loss-only exemption,
  loss-anchor, expiry)

## ADDENDUM 2026-09-21 (3) — 15m RSI as a pullback term in the SCORING system
(`backtest:rsipullback` = ledger sweep · `backtest:rsigate` = 6-month grid)

**The question:** put a 15m RSI into the score to detect "entering into a pullback",
sweep its settings for the sweet spot, then backtest it.

**Method, in two stages** (a scoring term can't be 6-month-backtested directly —
the flow/book inputs it scores against have no history, so the score is measured on
the BOOKS' real entries and the 6-month grid measures the same rule as a gate on
the spec entry):

1. `backtest:rsipullback` — Wilder RSI at the signal bar (aligned on `signalTime`,
   the bar's CLOSE) for periods 2/3/5/7/9/14/21 × 18 rule templates × both sides,
   over every closed ledger trade; delta = −R(blocked), paired-day t.
2. `backtest:rsigate` — the same rule as an engine gate (`rsiPeriod` +
   per-side `rsiLongMin/Max`, `rsiShortMin/Max`, fail-closed), 25 pairs × 6 months.

**Stage 1 · the two books disagree in SIGN — and the bigger one is negative.**

| book | window | trades | rule | blocked | delta | paired-day t |
|---|---|---|---|---|---|---|
| paper | 7.9d · 250 LONG / 31 SHORT | 281 | RSI>70 LONG (p2) | 79 | **−30.5R** | −1.9 |
| paper | | | RSI>70 LONG (p7) | 54 | **−39.1R** | −1.6 |
| paper | | | LONG outside [35,65] (p7) | 92 | **−67.8R** | **−2.9** |
| paper | | | RSI falling on signal bar (p2) | 138 | **−75.0R** | −2.2 |
| live | 2.2d · 63 LONG / 0 SHORT | 63 | RSI>65 LONG (p14) | 7 | +4.7R | **+2.1** |
| live | | | RSI>65 LONG (p21) | 7 | +4.7R | **+3.0** |

Every LONG rule in the paper book is negative; the *ceiling* the user was reaching
for ("don't buy the blow-off") is the one that is **reliably harmful** there — the
extended-RSI longs are the good ones. The live book says the opposite at |t| > 2, on
2.2 days and 63 trades. Same shape as the StochRSI study: the small sample likes it,
the big sample refutes it.

**Stage 2 · the 6-month grid (parity-anchored) — no arm clears the bar.**

| arm | Δtrades | Δ net R | Δ net/t | Δ maxDD(R) | t | better% |
|---|---|---|---|---|---|---|
| **Lband40-75@p5** (long only inside [40,75]) | −543 | +14.4 | **+0.011** | **−31.9** | 0.49 | 47% |
| Lband45-70@p7 | −496 | +15.8 | +0.011 | −33.8 | 0.08 | 50% |
| Lmin45@p7 | −470 | +15.1 | +0.010 | −38.6 | 0.08 | 49% |
| **Lmax70@p14** (the literal ask) | **−16** | −1.7 | −0.000 | −3.3 | 0.44 | 3% |
| Sband30-60@p5 (biggest DD cut) | −647 | −55.0 | −0.015 | **−69.2** | −0.25 | 43% |

- **The literal ask is a near no-op**: a `RSI(14) > 70` ceiling removes **16 of 3,212**
  spec trades — the EMA50-break + Higher-Low entry already IS a pullback entry, so it
  rarely prints an extended RSI. (Contrast: it blocked 79 of 281 on the paper book —
  the flow-score entry is the one that buys strength.)
- **Sweet spot, if one must be named**: period **5–7** with a LONG band **[40, 75]**
  (short mirror [30, 60]). It keeps ~83% of the trades, adds ~14R net, and cuts
  maxDD 216R → 184R (Sharpe 1.47 → 1.89). But paired-day **t = 0.49**, better on only
  47% of days → **NOT promoted**.
- **The DD cut is the familiar illusion**: the biggest DD reducer (`Sband30-60@p5`,
  216R → 147R) pays 55R of net R for it — de-overlapping again, not selection.
- **Autopsy of the best arm**: removed 580 anchor trades worth **−7.6R** — 233 winners
  (+379.4R) vs 347 losers (−387.0R), a *balanced* removal set. The gain is profile,
  not picking. Monthly: +0.087 (May) best, −0.019 (Apr/Jul/Sep) worst — no concentration.

**Verdict: REFUTED as an edge.** No arm clears the promotion bar; the ceiling version
is measurably harmful on the book that actually trades and a no-op on the spec book.
The only defensible use is the exposure/DD argument — the same one the vol floor and
the cooldown carry — and it is now the third lever in a row that cuts DD by trading
less rather than by trading better.

**Shipped (mechanism only, nothing armed):**
- `src/lib/layer2-signal.ts` — `rsiPullbackMode` ("off" default | "bonus" | "veto"),
  `rsiPullbackPeriod` 14, bands **40–75 LONG / 30–60 SHORT**, `rsiPullbackWeight` 4,
  + `wilderRsi()` (the shared Wilder recursion) and `rsiPullbackBlocked` on the result.
  Bonus credits only the side the trend agrees with (one RSI value, one credit).
- `src/lib/backtest.ts` — engine gate `rsiPeriod` / `rsiLongMin/Max` / `rsiShortMin/Max`,
  side-specific, evaluated on the signal bar, fail-CLOSED on pre-seed.
- `convex/strategyEngine.ts` — `updateConfig` accepts the new keys (panel-writable).

**VERIFICATION — 15m RSI pullback term (2026-09-21)**
- date / harness / window / universe: 2026-09-21 · `backtest:rsigate`
  (src/lib/run-rsi-gate-backtest.ts) · 2026-03-20 → 09-19 · SEP11_25_SNAPSHOT ·
  25 pairs · 437,557 15m bars · 0 skipped · 52 arms (4 periods × 13 shapes) in 26.0s
- parity anchors: lock 3,212t +0.026 R/t (doc +0.026) → **observed exactly**;
  fixed 2R 3,071t −0.065 (doc −0.065) → **observed exactly** — PARITY OK
- promotion bar: **NOT met by any arm** — best Δ net/t +0.011 at paired-day t = 0.49
  (Lband40-75@p5); the live-book ceiling that motivated the study is refuted on paper
  (t = −2.2 … −2.9) and near-inert on the spec book (`Lmax70@p14` blocks 16/3,212)
- autopsy (Lband40-75@p5): removed 580 anchor trades worth −7.6R — 233 winners
  (+379.4R) vs 347 losers (−387.0R) — a NEUTRAL removal set; the −31.9R DD cut is
  de-overlapping, not selection; second-order entries 37 trades +6.8R
- shipped state: scoring term + engine gate both **default OFF** (`rsiPullbackMode:
  "off"`); resolved config on the live paper row reads mode "off", period 14,
  bands 40–75 / 30–60 — nothing armed, no book behaviour changed
- checks: `bun convex dev --once` clean · `bun tsc -b --noEmit` clean ·
  `bun run test` 32 files / **463 tests passing** (+15 scoring-term semantics:
  default-off identity, mode validation, inclusive band edges, per-side isolation,
  fail-open on missing history, bonus arithmetic, single-side credit; +4 engine gate:
  default-off identity, exact both-bounds pin on the signal bar's RSI, side isolation,
  fail-closed pre-seed)

## ADDENDUM 2026-09-22 — moving the strategy to 1H, advisors to 4H + 12H (`backtest:1hmigration`)

**The question:** move entries to the **1H** timeframe, move the higher layers up with
them (advisors on **4H and 12H**), find the sweetest spot for each setting, backtest —
and find the sweetest entry EMA on 1H too.

**Why it is a lab and not a knob turn.** "Move to 1H" changes four things at once:
entry noise, structure sensitivity (5 pivot bars = 5 *hours* now, not 75 minutes), the
filter's relationship to the entry timeframe, and the stop's size relative to a bar.
A single run cannot say which part helped, so this harness sweeps ONE variable at a
time off a fixed 1H port baseline — A entry EMA, B 4H filter EMA period, C 12H filter
EMA period (new layer, aggregated from 4H since the cache has no 12h interval),
D the dual 4H+12H gate, E the advisor divergence veto on 4H/12H, F pivotLookback,
G stop size. Same window, universe, cost model, confirmLag and R conversion as the
6-month harness, so R/trade is directly comparable to the documented books.

**PARITY held exactly:** lock 3,212t / +0.026 R/t (doc +0.026) and fixed 3,071t /
-0.065 (doc -0.065) — the new engine surface (`htfEmaPeriod`, `klinesHtf2`,
`htf2EmaPeriod`, `entryVeto`) is config-gated and default-off, so the shipped 15M
strategy is bit-for-bit unchanged.

**1. The straight 1H port is strictly worse — not better.**

| book | n | WR | net R | net/t | maxDD(R) | maxDD% | Sharpe |
|---|---|---|---|---|---|---|---|
| 15M shipped (lock) | 3,212 | 41.2% | **+82.9** | +0.026 | 216R | 89.1% | 1.47 |
| 1H port (lock) | 1,218 | 38.5% | **+6.3** | +0.005 | 134R | 74.3% | **0.17** |
| 15M shipped (fixed 2R) | 3,071 | 34.5% | -199.8 | -0.065 | 324R | 97.0% | -3.50 |
| 1H port (fixed 2R) | 1,203 | 33.3% | -125.1 | -0.104 | 181R | 85.3% | -3.53 |

Per trade the two are **statistically indistinguishable** (paired-day diff +0.055 +/-
0.068, t = 0.81 over 182 shared days). But the 1H port fires **3x less often**, so
absolute R collapses 82.9R -> 6.3R, and Sharpe collapses 1.47 -> 0.17. Moving up a
timeframe buys no per-trade edge and costs two thirds of the turnover. (The stop is not
the reason: 1.5% measures 1.24x the signal bar's range at the median, p75 1.79 — it
clears a typical 1H bar.)

**2. Each knob's "sweet spot" (R-lock, net/t per trade).**

| sweep | arm | n | net/t | | arm | n | net/t |
|---|---|---|---|---|---|---|---|
| A entry EMA (4H EMA75) | EMA20 | 945 | -0.035 | | **EMA65** | 1,204 | **+0.012** |
| | EMA50 (spec) | 1,218 | +0.005 | | EMA130 | 1,054 | -0.074 |
| B 4H filter EMA (entry 65) | EMA30 | 1,412 | -0.059 | | **EMA140** | 1,071 | **+0.056** |
| | EMA75 (shipped) | 1,204 | +0.012 | | EMA110 | 1,121 | +0.022 |
| C 12H filter EMA (4H off) | EMA15 | 1,275 | -0.036 | | **EMA75** | 984 | **+0.064** |
| | EMA25 (=4H 75) | 1,181 | -0.005 | | EMA50 | 1,051 | +0.036 |
| D dual gate | 4H140 alone | 1,071 | +0.056 | | **4H140+12H75** | 970 | **+0.067** |
| | 12H75 alone | 984 | +0.064 | | 4H75 alone (base) | 1,204 | +0.012 |
| F pivotLookback (dual) | 3 (3h) | 1,232 | -0.026 | | **12 (12h)** | 416 | **+0.121** |
| | 8 (8h) | 647 | -0.031 | | 5 (5h) | 970 | +0.067 |
| G stop (dual + LB12) | 1.5% (shipped) | 416 | +0.121 | | **2.5%** | 408 | **+0.222** |
| | 4% | 381 | +0.067 | | 3% | 403 | +0.207 |
| E advisor (dual + LB12) | OFF | 416 | +0.121 | | **4H+12H** | 77 | **+0.294** |
| | 4H only | 194 | +0.042 | | 12H thr 3 | 185 | +0.165 |

Two things jump out of the surfaces themselves:

- **The entry-EMA surface is flat and near zero.** Across EMA20..130 the whole range is
  -0.074 to +0.012. EMA65 "wins" by eleven thousandths of an R, and its neighbours
  (EMA80 -0.009, EMA100 -0.047) are negative. That is not a sweet spot, it is noise.
- **The two non-monotone surfaces are the tell.** pivotLookback runs -0.026, +0.067,
  -0.031, +0.121 (up, down, up) and the stop runs +0.121, +0.104, +0.222, +0.207,
  +0.067 (non-monotone). A real parameter has a smooth response; these alternate sign,
  which is what selecting the argmax of noise looks like.

**3. The stacked sweet spot looks spectacular — and that is the warning sign.**
Entry EMA65 + 4H EMA140 + 12H EMA75 + LB12 + SL 2.5% + advisor 4H+12H:

| book | n | WR | net R | net/t | PF | maxDD(R) | maxDD% | Sharpe |
|---|---|---|---|---|---|---|---|---|
| 15M shipped (lock) | 3,212 | 41.2% | +82.9 | +0.026 | 1.04 | 216R | 89.1% | 1.47 |
| 1H baseline port | 1,218 | 38.5% | +6.3 | +0.005 | 1.01 | 134R | 74.3% | 0.17 |
| 1H sweet spot | **77** | 58.4% | **+72.8** | **+0.946** | 2.27 | 8R | 8.2% | 4.92 |

+72.8R on **77 trades** vs the 15M book's +82.9R on **3,212**. But six knobs were each
chosen by argmax on ONE sample, and **0 of the 44 arms clear the promotion bar**
(best Delta net/t +0.941 at paired-day t = **1.66**, on 44 days).

**4. The IS / OOS split — this is the finding that matters.** Re-partitioning the same
rows into 2026-03-20 -> 06-20 (IS) and 06-20 -> 09-20 (OOS), reading each knob as it is
stacked:

| config | IS n | IS net/t | OOS n | OOS net/t | OOS vs base |
|---|---|---|---|---|---|
| 1H baseline port (4H EMA75) | 593 | +0.009 | 625 | +0.002 | +0.000 |
| 4H EMA140 alone | 518 | +0.084 | 553 | +0.029 | **+0.027** |
| 12H EMA75 alone | 478 | +0.086 | 506 | +0.043 | **+0.041** |
| + dual gate (4H140 + 12H75) | 468 | +0.100 | 502 | +0.036 | **+0.034** |
| + LB12 | 192 | +0.364 | 224 | **-0.088** | -0.090 |
| + SL 2.5% | 189 | +0.629 | 219 | **-0.130** | -0.132 |
| + advisor 4H+12H (**full sweet spot**) | 32 | **+1.737** | 45 | +0.384 | +0.382 |

- **Only the trend filter survives.** A slower higher-timeframe EMA (4H EMA140, or a
  12H EMA75, or both) is positive in BOTH halves and beats the baseline in the OOS half
  by +0.03 to +0.04 R/trade. That is a small, duplicated-looking effect — 4H140 alone
  (+0.056 full window) and 12H75 alone (+0.064) are near-substitutes, and the AND of the
  two (+0.067) is worth almost nothing over the stronger one. One slower trend filter,
  not two.
- **Everything stacked on top of it is fitted.** LB12 goes +0.364 IS -> **-0.088 OOS**;
  SL 2.5% goes +0.629 IS -> **-0.130 OOS**. Both flip sign out of sample. The stacked
  headline of +0.946 is the average of a +1.737 IS half and a +0.384 OOS half on 45
  trades — the IS half is doing the work.

**5. Multiple comparisons.** 44 arms were tested against the baseline; the largest
paired-day |t| in the entire grid is **1.66**. Under a pure-noise null the expected
maximum |t| across ~40 mostly-independent arms is ~2.0-2.5. The best arm in this grid is
**weaker than noise's own best arm** — the grid is consistent with no signal at all.

**Verdict: REFUTED as a migration.** Moving the strategy to 1H is not an improvement —
it is a wash per trade (t = 0.81) and a large loss in turnover and Sharpe. The named
"sweet spots" do not survive an out-of-sample split, and the whole 44-arm grid is inside
what noise produces. The single exception worth a second look is the *slower trend
filter* on the 1H entry: 4H EMA140 or a 12H EMA75 is positive in both halves by
+0.03-0.04 R/trade — a candidate for a forward-paper check, not a promotion.

**Shipped (mechanism only, nothing armed):**
- `src/lib/strategy.ts` — `HtfFilterOptions` (`emaPeriod`, `klines2`, `emaPeriod2`),
  shared `buildHtfFilterRows` / `htfDecision` used by BOTH `scanForSignals` and
  `scanReversalSignals`; a second HTF series is AND-ed with the first.
- `src/lib/backtest.ts` — `htfEmaPeriod` (default 75), `klinesHtf2` + `htf2EmaPeriod`
  (optional second gate, AND-ed, fail-closed pre-seed), and `entryVeto` (a lab hook so
  the advisor can be scored INSIDE the audited book instead of by post-hoc subtraction).
  All default-off; the shipped engine is unchanged.
- `src/lib/run-1h-migration-lab.ts` + `bun run backtest:1hmigration`.

**VERIFICATION — 1H migration lab (2026-09-22)**
- date / harness / window / universe: 2026-09-22 · `backtest:1hmigration`
  (src/lib/run-1h-migration-lab.ts) · 2026-03-20 -> 09-19 · SEP11_25_SNAPSHOT ·
  25 pairs · 114,808 1H bars + 14,557 aggregated 12H bars · 0 skipped · 44 arms in 9s
- parity anchors: 15M lock 3,212t +0.026 R/t (doc +0.026) -> **observed exactly**;
  15M fixed 3,071t -0.065 (doc -0.065) -> **observed exactly** — PARITY OK. This is also
  the regression test for the new engine surface: if `htfEmaPeriod`/`klinesHtf2`/
  `entryVeto` had leaked into the default path, these numbers would move.
- promotion bar vs the 1H baseline: **NOT met by any arm** — 0/44 clear
  (Delta net/t > 0 AND |t| >= 2); grid max |t| = 1.66 vs ~2.0-2.5 expected under noise
- 1H port vs 15M shipped: paired-day diff +0.055 +/- 0.068, t = 0.81 over 182 days —
  per-trade indistinguishable, absolute R 82.9 -> 6.3, Sharpe 1.47 -> 0.17
- IS/OOS: filter layer holds (+0.027 / +0.041 OOS), stacking collapses
  (LB12 -0.088, SL2.5% -0.130 OOS); sweet spot +1.737 IS -> +0.384 OOS on 45 trades
- 12H bars are aggregated from 4H and INCOMPLETE buckets are dropped (a partial candle
  can never be a gate input); the gate read is causal (`closeTime < bar openTime`)
- shipped state: `htfEmaPeriod` unset, `klinesHtf2` unset, `entryVeto` unset on both
  books — nothing armed, no book behaviour changed
- checks: `bun tsc -b --noEmit` clean · `bun run test` 32 files / **467 tests passing**
  (+4 engine pins: explicit-75 identity, a 100-period HTF EMA re-gating a fixture from
  3 trades to 2, the second series AND-ed with a fail-closed warm-up case, and
  `entryVeto` inert-when-unset / blocks-when-true / receives the real signal bar)
