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
- [ ] Book net R (baseline +95.33R at this writing)*Mistake 1's remedy is shipped; 2–4 are proposals pending measurement. Nothing in
this journal changes live behavior on its own.*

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

## ADDENDUM 2026-09-22 (2) — two-sided scoring: does the score's own margin predict R? (`backtest:2sided`)

**The question.** The entry audit on 166 paper trades found the score's own TWO-SIDED
read was the strongest discriminator in the whole investigation, while every
market-state feature measured at the entry candle was flat (|t| < 1.5):

| feature at entry | wins | losses | t |
|---|---|---|---|
| **counter-case** (the losing side's score) | -17.4 | -12.0 | **-2.89** |
| **score margin** \|L-S\| | 52.6 | 42.8 | **+2.63** |
| decisiveness (margin / sum) | 0.98 | 0.94 | +1.94 |
| flowBias | 0.422 | 0.247 | +2.10 |

and the shape lived in the TAILS: the ambiguous fifth was the only unprofitable bucket
(**-0.062 R/t**, 33% WR) and the decisive fifth the best (**+0.935 R/t**, 68% WR).
Proposal on the table: rewrite the entry score around dominance (margin) vs quality (the
side's own merit), margin gate held out.

But n = 166 with ~10 features tried is not evidence — noise over 10 arms throws a best
arm at |t| ~ 2.0-2.3. So this lab asks ONE question, with the margin gate **held out of
the entry rule** and the margin used **only as a measured term**: does the two-sided read
predict R at full sample, and does the tail structure survive?

**Why this is not a 6-month backtest — and provably cannot be.**
The 6-month kline grid cannot carry this idea (its header documents that the entry score
needs order-flow inputs that do not exist in historical klines). It is worse than "the
data is missing". The margin decomposes EXACTLY as

```
margin = ownScore - oppScore
       = 26 (EMA trend)  +- 6 (EMA gap)
         + 2*bookWeight*imbalance + 2*flowWeight*flowBias
```

because every SHARED penalty (spread +4/-14, ATR spike -28, missing vol -20) is applied
to BOTH scores and cancels in the margin identically. Two consequences, both measured:

1. The margin is **immune to the shared-penalty level pollution** that makes `minScore` a
   mixed quantity (an argument FOR the redesign).
2. Inside the entered population the trend term is a **near-constant** — the hard trend
   gate already requires emaFast > emaSlow for a LONG and < for a SHORT, so it contributes
   +26 to almost every entry. Measured variance share of the margin (5,054 obs):

| term | sd | variance share |
|---|---|---|
| EMA trend (26) | **0.00** | **0.00%** |
| EMA gap (+-6) | 0.95 | 0.18% |
| book imbalance (2*w*i) | 9.55 | 18.46% |
| **trade flow (2*w*f)** | 20.05 | **81.36%** |
| residual | 0.00 | 0.00% |

Decomposition check: \|residual\| max **1.42e-14 -> EXACT** (margin sd 21.09 vs the two
L1 flow terms' 21.06). So a kline-only replay of the margin would measure a CONSTANT —
vacuous by construction, not merely data-limited. The L1 archive is the only possible
full sample.

**Method.** `marketData:exportLayer1Ticks` — the L1 snapshot archive `cleanup.ts` keeps
for 60 days, which exists for exactly this job. 4,736 ticks / 32 pairs / 2026-09-05 ->
09-22 (17.0 days), joined to 15m candles (L1 read known at the moment the bar closed),
scored with the REAL `computeLayer2Signal` under the paper config (emaFast 7 / emaSlow 30,
bookWeight 22, flowWeight 22, fundingMode off, minScore 8, minGap 2) on the last 400
closed bars = `EMA_KLINE_BARS`, exactly as `strategyEngine` fetches them. Entry gate
UNCHANGED. Exits simulated with `backtest.ts`'s own `tpMode: "rlock"` semantics
(adverse-first within-bar: stop, then trail rung, then max target; peak from `bar.high`),
shipped lock 1.5R / 0.25 / 6R. R is gross = (exit - entry) / (entry * 1.5%), matching
`liveTrades.realizedR`.

**Sample.** 29,142 (pair, 15m bar) cells scored -> 18,942 gate-passing bars -> **5,054
fresh setups** (one observation per gate flip-ON, so consecutive bars of one setup are
not counted as separate evidence). 14 UTC days · 32 pairs · LONG 2,658 / SHORT 2,396.
Simulated book: +1,179R · **+0.233 R/t** · WR 45.6% · avg win +1.696R / avg loss -0.991R
· exit mix Stop Loss 2,718 · Trail Lock 2,243 · End of data 92 · Max Target 1.

### Result 1 — the tail structure does NOT survive

| margin quintile | n | R/trade | WR | claimed at n=166 |
|---|---|---|---|---|
| Q1 (ambiguous) | 1,011 | **+0.233** | 45.1% | -0.062 |
| Q2 | 1,011 | +0.170 | 44.0% | +0.427 |
| Q3 | 1,011 | +0.217 | 44.8% | +0.379 |
| Q4 | 1,011 | +0.261 | 46.4% | +0.363 |
| Q5 (decisive) | 1,010 | **+0.286** | 47.5% | +0.935 |

The claimed Q1-vs-Q5 spread of **+0.997 R/trade** collapses to **+0.053** — a 19x
overstatement — and the full-sample curve is non-monotone (Q2 is the worst bucket, not
Q1). Counter-case is flatter still: +0.283 / +0.216 / +0.201 / +0.249 / +0.218 (spread
0.065). The "ambiguous fifth is the only unprofitable bucket" result is gone: every
margin quintile is positive.

### Result 2 — both pre-registered features lose most of their t

| feature | t at n=166 | Welch t at n=5,054 | corr t |
|---|---|---|---|
| counter-case | **-2.89** | -1.32 | -1.11 |
| score margin | **+2.63** | +1.76 | +1.54 |
| own score | +2.33 | +2.17 | +1.94 |
| decisiveness | +1.94 | +0.53 | +0.26 |

A 30x sample increase should have multiplied t by ~5 if the effect were real. It halved
it. That is the winner's-curse signature: the n=166 numbers were the maximum of ~10
noise draws.

### Result 3 — two candidate features are degenerate, and one is a data default

- **decisiveness is exactly 1.000 on 92.4% of observations.** Whenever
  `ownScore >= 0 >= oppScore` the ratio `margin / (|own| + |opp|)` is identically 1, which
  is the normal case. It cannot be meaningfully split — the Q5 +0.748 R/t line in the raw
  output is a TIME artifact of splitting ties in index order, not a feature effect.
- **`flowBias === 0` exactly on 68.5%** (3,461/5,054) while `imbalance === 0` on 0%.
  That zero is the L1 fetcher's documented *safe numeric fallback* for a failed fetch — so
  trade flow is unavailable two-thirds of the time and silently reads neutral. Yet it
  carries **81% of the margin's variance**. The redesign's main ingredient is a
  missing-data default. (Nonzero subset alone: flow Welch t 2.01, and zero-flow trades
  made +0.229 R/t vs +0.242 for nonzero — no separation there either.)

### The promotion bar (day-paired t)

Contrast = top-quintile mean R minus bottom-quintile mean R, computed WITHIN each UTC day
and then tested across days, so shared-tape and cross-pair dependence cannot buy
significance. A claim must survive the day blocking — the pair-day column has more blocks
but treats pairs as independent, so it is anti-conservative.

| contrast (Q5 - Q1) | day-paired t | blocks | pair-day t | IS R/t | OOS R/t | verdict |
|---|---|---|---|---|---|---|
| **score margin** (pre-reg) | +0.43 | 14 | +1.29 | -0.07 | +0.09 | **SIGN FLIPS** |
| **counter-case** (pre-reg) | -0.49 | 14 | -1.22 | +0.09 | -0.11 | **SIGN FLIPS** |
| decisiveness | +0.83 | 3 | +0.01 | -0.22 | +0.81 | DEGENERATE |
| ATR % (exploratory) | -1.00 | 14 | -0.93 | -0.20 | -0.06 | consistent Q5<Q1, t weak |
| spread % (exploratory) | -0.89 | 14 | -0.56 | -0.29 | -0.05 | consistent Q5<Q1, t weak |

Bar: \|t\| > 2.0 with the direction holding in both halves. 13 arms were tested, so
noise's own best arm reaches \|t\| ~ 2.26 on the naive statistics. **No contrast clears
2.0 — none is within a factor of two of the bar.** Both pre-registered features also flip
sign between the halves (margin IS -0.07 -> OOS +0.09; counter-case IS +0.09 -> -0.11).

**VERDICT — the two-sided scoring redesign is REFUTED at full sample. Nothing promoted.**

- **No entry rule changed.** `minScore` / `minGap` untouched; no margin term is read by any
  book. Lab-only file, not imported by Convex or any runtime path.
- **The structural critique survives even though the feature does not.** `minGap: 2` is
  still a dead knob (observed margin range 3...113, so the threshold sits below the floor
  and has never discriminated anything), and `minScore` still mixes absolute level with
  shared penalties. Those are code-hygiene facts, not edges: fixing them will not make
  money, and this lab says nothing should be stacked on the entry score to try.
- **Controls worth remembering but NOT promoted:** high ATR and wide spread at entry are
  both directionally worse in both halves (consistent Q5<Q1, agreeing with the 09-18
  vol-spike cluster), but the day-paired t is -1.00 / -0.89 and neither was
  pre-registered. Any follow-up must be pre-registered on fresh data.
- This is the **9th entry lever refuted** (vol gate, cooldown, breaker, 4H threshold, veto
  latch, StochRSI, RSI pullback, heat sizing, now two-sided scoring) — and it was the one
  with the strongest apparent t. The removed sets keep coming out balanced in R. The
  standing lesson: **the 15m entry score does not carry trade-quality information**, and
  further entry-side tuning of it is the wrong place to look.

New surface: `src/lib/run-2sided-score-lab.ts` + `bun run backtest:2sided`.

**VERIFICATION — two-sided score lab (2026-09-22)**
- date / harness / window / universe: 2026-09-22 · `backtest:2sided`
  (src/lib/run-2sided-score-lab.ts) · L1 archive 2026-09-05 -> 09-22 (17.0d) ·
  4,736 ticks / 32 pairs · analysed window 09-05 08:00 -> 09-18 13:15 UTC (bounded above
  by last bar - 192 fwd bars so no outcome is right-censored) · 29,142 (pair, bar) cells
- sample discipline: 5,054 FRESH setups = gate flip-ON only (18,942 gate-passing bars
  collapsed), so one setup is never counted as several pieces of evidence; 346 pair-day
  clusters, 14 day-blocks; L1 read is the last tick <= the signal bar's closeTime
  (closed-candle discipline), rejected as stale beyond 20 min
- decomposition check: \|residual\| max **1.42e-14 -> EXACT**, proving the addendum's
  margin formula and that the EMA trend term contributes 0.00% of the margin's variance
- pre-registration honoured: margin + counter-case were named before the run and are the
  only hypothesis rows; decisiveness / ATR / spread are labelled exploratory in the
  program output, and the arm count (13) covers all of them in the threshold
- two bugs found and fixed mid-run, each caught by the lab's own checks:
  (1) the decomposition initially omitted the side sign on the two flow terms — residual
  60% of variance -> 0.00% after the flip; (2) the verdict logic required both halves
  positive, which misreported the consistent-but-NEGATIVE ATR/spread contrasts as sign
  flips (they are now reported as `sign consistent (Q5<Q1), t weak`)
- degeneracy measured, not assumed: decisiveness modal 92.4% (identically 1.000 when
  `ownScore >= 0 >= oppScore`), flowBias modal 68.5% (= the L1 fetcher's 0 fallback for a
  failed fetch); every other feature < 0.2%. Degenerate features are excluded from the
  verdict rather than silently quintile-split (which would be a time split in disguise)
- exit model: `backtest.ts` `tpMode: "rlock"` semantics replicated bar-for-bar
  (adverse-first within-bar: stop -> trail rung -> max target; peak from `bar.high`; book
  at the rung), shipped lock 1.5R / 0.25 / 6R; R gross = (exit - entry) / (entry * 1.5%)
  to match `liveTrades.realizedR`
- scope limit, stated in the code header too: the window OVERLAPS the 166-trade sample, so
  this raises the sample ~30x and tests the noise explanation — it is NOT an
  out-of-period test. The only generalization test available was the IS/OOS split inside
  the window, which is what the two pre-registered features fail
- shipped state: **no engine or config change** · `bun tsc -b --noEmit` clean ·
  `bun run test` 32 files / **467 tests passing** (count unchanged — no engine pin was
  added because no engine behaviour changed)

---

## ADDENDUM 2026-09-22 (3) — the paper book's stop could not be hit (`lab:stopfidelity`)

**The question.** Why is the paper book's win rate (54.0%, 335 closed) 11 points above the
live book's (43.0%, 86 closed)? Restricting paper to the live's window explains only ~3 of
those points (50.8%, n=193). On the 46 signals BOTH books took, paper won **43.5%** where
live won **39.1%**, at a mean **−0.214 R/trade**. So most of the gap is not the window and
not selection. It is execution, on identical signals.

**The answer is mechanical, and it is in the exit path.**

| | how its stop is enforced |
|---|---|
| **live** | a real SL/TP bracket resting on MEXC (`exchangeStop`); the 15m exit tick is a *backstop* ("the SL/TP brackets are attached ON the exchange — this tick is the backstop, not the primary protection"). A wick fills it. |
| **paper** | **no bracket at all.** `rLockExit.ts`: "Paper has NO exchange bracket, so this tick is its only exit path." The stop is `price <= slPrice` against a batched ticker snapshot polled every **5 minutes** (`layer2-exit-tick` → `resolveLayer2Exits`, `fetchAllTickers`). |

So a wick that touches the stop and recovers inside a 5-minute window is **visible to live
and invisible to paper**.

**The proof case — DOGE, entered 2026-09-21 23:33 UTC** (bars pulled from MEXC, not inferred):

| | stop | outcome |
|---|---|---|
| paper | 0.0983424 | exited 04:12 @ 0.10453 → **+3.13R** (Trail Lock) |
| live | 0.0982341 | exited 01:33 @ 0.0982 → **−1.02R** |
| **actual 01:15 bar** | — | **low 0.09791** (through BOTH stops), **close 0.09950** (above both) |

Live was right. Paper's sampler never saw the wick and rode the 04:00 rally to +3.13R — a
4.15R swing on one trade, entirely an artifact of the poll interval.

**The replay was already computing the answer, and throwing it away.** `rLockBarStep` tests
`bar.low <= slPrice` on EVERY 5-minute bar — and `rLockStep` step 0 then "stands down and
lets the book's own stop logic own the outcome". That is correct in principle: the backtest
books −1R on such a bar, and the live book's bracket fills it. But the paper book's "own
stop logic" WAS the ticker sample. Paper was the one book where the documented rule was not
executed.

Note the bias is **one-sided, and in the flattering direction**: paper's trailing *peak* is
rebuilt from 5-minute bar replay (so it sees favorable wicks) while its *stop* is a ticker
sample (so it misses adverse ones).

**The live book's own labels corroborate it from the other side.** 36 of 86 live exits carry
the shrug `"Closed on exchange (manual / TP-SL / liquidation)"`, and **23 of those 36 exited
at or below their own recorded stop price** — real stop-outs arriving through the exchange
bracket rather than the engine's label. Paper had **zero** unlabeled exits (all 335
engine-labeled).

### The fix — paper only, live untouched

`stopBreached` is now a reported fact rather than a discarded one:

- `src/lib/r-lock.ts` — `rLockStep` returns `stopBreached` on every path (including the
  disabled-lock early return, since a stop is a property of the sample, not the lock
  params); `rLockBarStep` surfaces it; `rLockReplayBars` returns `stopBreach
  { atTime, price }` for the first bar whose adverse extreme crossed the stop and **ends the
  replay there** (later bars must not ratchet the peak of a position that no longer exists).
- `src/convex/rLockExit.ts` — `resolveLock` surfaces it; `layer2ExitTick` (paper) books a
  Stop Loss at the **stop level + slippage** (not at the sampled price, which is the thing
  that missed the breach) and stamps the **breach bar's `closeTime`**, so the row's
  session/hour attribution matches when price actually traded rather than when the cron
  noticed.
- `liveRLockTick` is **unchanged**: its bracket already owns the stop.
- **Lock-era semantics are untouched.** A bar that reaches BOTH the armed rung and the stop
  in one 5-minute window stays rung-favouring — the behaviour the lock's +0.026 R/t edge was
  measured under. That residual is counted by the lab, not silently repriced.

### The measurement (`lab:stopfidelity`, this 10-day window)

Replays every closed paper trade's real 5-minute bars through the same `rLockReplayBars` the
engines run. **Coverage 335/335** — nothing excluded, nothing guessed.

| | n | WR | net R | R/trade |
|---|---|---|---|---|
| as booked (all rows) | 335 | **54.0%** | 154.4 | 0.461 |
| bar-accurate stop | 335 | **50.4%** | 119.3 | 0.356 |
| as booked (lock era, 09-20→09-22) | 171 | 53.2% | 76.9 | 0.450 |
| bar-accurate stop | 171 | **48.5%** | 52.6 | 0.307 |

**12 trades (3.6%) survived a bar that traded through their own stop — and all 12 were
booked as WINS.** They carried +22.8R as booked; the bar-accurate rule books −12.2R. Δ
**−35.1R** (−23% of the book's R). 8 were labelled Trail Lock, 4 Take Profit.

The four largest flips:

| coin | entry (UTC) | booked | corrected |
|---|---|---|---|
| ARB | 2026-09-21 11:33 | +3.91R | −1.02R |
| DOGE | 2026-09-21 23:33 | +3.13R | −1.02R |
| ARB | 2026-09-20 17:48 | +1.94R | −1.02R |
| WIF | 2026-09-22 11:48 | +1.77R | −1.02R |

**Sensitivity — the result is not carried by one thin breach**, but it IS concentrated in
thin ones (the thinnest is 0.015% past the stop, i.e. 1-2 ticks):

| breach depth | flips | WR | net R | Δ |
|---|---|---|---|---|
| > 0.00% | 12 | 50.4% | 119.3 | −35.1R |
| > 0.05% | 8 | 51.6% | 131.9 | −22.5R |
| > 0.10% | 6 | 52.2% | 136.8 | −17.6R |
| > 0.25% | 2 | 53.4% | 147.8 | −6.6R |

So the defensible range is **50.4% – 51.6%**, and roughly half the R impact sits in breaches
shallower than 0.05%. Stated plainly: **~3 points of the paper book's headline win rate is a
polling artifact**, which is about half the in-window gap to live's 43.0% — the rest being
live's 7-slot concurrency cap, which took 86 of paper's 193 signals and, on paper's numbers,
skipped the better half (the skipped rows won 53.1% versus 43.5% on the shared 46).

**Scope limits.** One 10-day window, one book. The lock era only starts 2026-09-20, and 4 of
the 12 flips are pre-lock-era rows that exited on a fixed Take Profit — so this is not a
statement about the lock, it is a statement about the stop. The corrected WR is not a
prediction of the live book: live also pays real entry slippage (entry prices differ from
paper's on 34 of the 46 shared signals, up to 0.132%) and runs a capacity-constrained
portfolio, so the corrected paper book is *more comparable*, not *equal*.

## VERIFICATION — paper stop fidelity vs the ticker sample (2026-09-22)
- date / harness / window / universe: `lab:stopfidelity` (`src/lib/run-paper-stop-fidelity-lab.ts`),
  `paperTrades` book=layer2 closed with a booked outcome, 2026-09-13 23:31 → 2026-09-22 21:42,
  30 pairs, **335/335 rows replayed** against real MEXC 5-minute bars
- parity anchors: the lab reproduces the hand-checked case exactly — DOGE 2026-09-21 23:33,
  stop 0.0983424, breach at the 01:20Z bar low 0.0979100, corrected −1.02R (live's bracket
  filled −1.02R; paper booked +3.13R). Second independent agreement: DOGE 2026-09-21 16:18,
  lab breach bar 16:40Z vs live's recorded exchange fill at 16:48
- the rule is pinned by tests, not by the lab: `src/lib/__tests__/r-lock.test.ts` — 39 tests,
  including the wick-and-recover case, the breach-ends-the-replay case, mutual exclusion with
  lock exits, the same-bar rung-wins residual, the SHORT mirror, and the disabled-lock return.
  `r-lock-engine-parity.test.ts` (4 tests, 40,000 randomised bars) still shows 0 mismatches,
  confirming the added field does not move `exit`/`peakR`/`lockPrice` — so the lock's measured
  edge and the backtest are untouched
- promotion bar: **NOT APPLICABLE / NOT met as a strategy change** — nothing was promoted.
  This is a fidelity fix plus its cost measurement. No gate, no parameter, no entry rule changed
- autopsy: 12 rows (3.6%) flipped; those 12 were 12/12 winners worth +22.8R booked, −12.2R
  corrected. Kept cohort (323 rows) unchanged. Delta −35.1R on the full book, −22.5R ignoring
  breaches shallower than 0.05%. No pair/side skew beyond LONG dominance (11 of 12 LONG; the
  paper book is 304/335 LONG)
- shipped state: **armed for future paper trades** (bar-accurate stop in `layer2ExitTick`); the
  historical 335 rows are NOT rewritten — the recorded book stays the record, and the delta is
  reported by the lab. Live path deliberately untouched. Pre-lock-era trades with the lock
  disabled still fall back to the ticker sample (documented at the `armed` gate in `rLockExit.ts`)
- checks: `bun convex dev --once` clean · `bun tsc -b --noEmit` clean ·
  `bun run test` **36 files / 545 tests passing** (was 36 / 536 — +9 new pins)

---

## ADDENDUM 2026-09-27 — Mistake 3 RE-JUDGED: the floor lost to a statistic, not to its P&L
(`bun run src/lib/run-vol-floor-rejudge.ts`)

Triggered by the operator's read of the last 60 paper closes — *"almost the SL of the last trades comes
from that data"* — which sent this session down two threads: (a) is the **stop** the cause, and (b) is
there a lever here that was already measured and mis-filed. (a) is answered negative in
`run-stop-width-sweep.ts`; this addendum is (b).

### What was wrong with the 09-21 verdict

The floor was rejected on the project's paired-day bar, and its own note records the score:
*"best arm t ≈ 0"*. **t ≈ 0 was read off a statistic a gate cannot move.** Every paired-day test in this
tree compares mean R **per trade** per day, so a rule whose defining effect is that 49% fewer trades
happen is scored on the *quality of the trades it left behind*, not on what the book earned. The
2026-09-27 D1-extension lab made the distortion explicit: an arm reading **+0.031 R/t (t = 0.98)** had
actually **lost 71R** of net (−0.386 R/day, t = −1.06).

Re-run on the identical harness (anchor reproduced exactly: **3,212t · +84.892R · PF 1.040**), the 09-21
arm comes back with its numbers **unchanged** — floor 0.60%: **+117.08R net, +32.19R over the anchor,
maxDD 216.0 → 85.8R, compounded ×1.71 → ×2.74**, on 1,569 of 3,212 trades. The old note's `+32.2R` and
its `0.75 kills absolute returns` clause both reproduce to the decimal.

**And the statistic that killed it reads `−0.000`.** The gate does something real; that statistic simply
cannot see what a gate does.

### The cut the grid implied and never ran: the floor is a LONG-side tool

The global arms hid the mechanism — they lift LONGs hard while degrading SHORTs (+32.9R → +78.3R long,
+51.9R → +38.8R short at 0.60), which is the 09-21 autopsy's "65% of removals were SHORTS" seen from the
other side. The engine has no per-side floor, so the per-side arms were run through `runBacktest`'s
`entryVeto` hook against the same `atrPctSeries` the engine's own gate reads, with its fail-CLOSED
warm-up convention. **Restricting the floor to longs is worth more than the whole global gate:**

| arm | n | net R | R/t | PF | maxDD(R) | LONG | SHORT | compounded | removed cohort |
|---|---|---|---|---|---|---|---|---|---|
| anchor (no gate) | 3212 | +84.9 | +0.026 | 1.040 | 216.0 | +32.9 | +51.9 | ×1.71 | — |
| both 0.60 *(09-21 arm)* | 1569 | +117.1 | +0.075 | 1.116 | 85.8 | +78.3 | +38.8 | ×2.74 | −36.4R (1649t) |
| **LONG 0.60** | 2636 | +126.0 | +0.048 | 1.074 | 195.3 | +78.3 | **+47.7** | ×2.71 | −48.2R (589t) |
| **LONG 0.65** | 2530 | **+136.2** | +0.054 | 1.083 | 185.2 | **+88.5** | **+47.7** | **×3.03** | **−56.2R (693t)** |
| LONG 0.75 | 2330 | +100.4 | +0.043 | 1.066 | 176.4 | +52.7 | +47.7 | ×2.16 | −20.4R (893t) |
| SHORT 0.60 | 2161 | +67.1 | +0.031 | 1.047 | 111.5 | +28.3 | +38.8 | ×1.58 | **+16.2R** (1067t) |

Two things follow. **The floor removes a genuinely losing cohort on the long side** — 693 trades worth
**−56.2R (−0.081 R/t, 58% of them stops)** — while every short-side floor removes trades that were
*making* money (+16.2R at 0.60). That asymmetry is why the global gate plateaued at 0.60 and collapsed at
0.75: it was subtracting profitable shorts the whole way. **And the shorts are not the problem to fix
here** — the short book is +51.9R ungated and every attempt to gate it costs money.

### Verdict — promising on both statistics, NOT certified (bar still not met)

The honest promotion reading, both statistics quoted:

| arm | per-trade/day | net R/day |
|---|---|---|
| both 0.60 *(the 09-21 arm)* | −0.000, t = −0.00 | +0.175, t = 0.32 |
| LONG 0.65 | +0.012, t = 0.47 | +0.279, t = 0.82 |

**No arm reaches \|t\| ≥ 2 on either statistic**, so the gate is *not certified* on this evidence — and
what changes is the *reason*. It is not that the gate does nothing (the 09-21 reading); it is that a
+0.28 R/day effect is unprovable against day-level noise of SE ≈ 0.34 R/day at this sample size:
the floor is not a null, it is an **uncertified positive** whose mechanism is visible, whose removed
cohort is unambiguously negative, and whose drawdown behaviour is unchanged-to-better. Day-level variance
(SE ≈ 0.34 R/day on ~184 days) simply swamps a +0.28 R/day effect.

**Two cautions against arming it on this alone.** The optimum sits at the last point before collapse
(long peak 0.65, −36R at 0.75), which is the classic fragile-plateau shape this journal has already been
burned by. And `atrPct` is correlated with trend, so in a 6-month trending window a floor is partly a
regime bet. If it is ever armed, **0.60 on LONGs only** is the defensible point — inside the plateau, one
step back from the edge — and it needs a config change that does not exist yet (`minAtrPct` is global;
a per-side floor would be a new field, plus panel wiring).

**Kept:** `src/lib/run-vol-floor-rejudge.ts`, `src/lib/run-stop-width-sweep.ts`, and this addendum.

**SUPERSEDED AT ARM TIME (2026-09-27, later the same session):** on this evidence — an uncertified
positive whose previous rejection reason was invalid — the operator directed that the floor be **armed on
both books** as a forward test ("better to have fewer trades that have quality"). Shipped state is
**LONG-only 0.60**: `atrFloorPct 0` / `atrFloorPctLong 0.60` / `atrFloorPctShort null` on both the paper
and live config rows. Enforced in `computeLayer2Signal` (shared by both engines) via
`src/lib/vol-floor.ts`. **See `VOL_FLOOR_JOURNAL.md`** for the arm-time pre-registration, the runtime-ATR
calibration table, the scorecard, and the one-call rollback — that file is now the live record for this
gate; this journal section is the measurement trail that led to it.

### Side finding — the stop is NOT the problem (`run-stop-width-sweep.ts`)

Same harness, flat stop swept 0.75% → 3.0%, everything else in R-space and therefore stop-invariant:

| stop | 0.75% | 1.00% | 1.25% | **1.50%** | 2.00% | 2.50% | 3.00% |
|---|---|---|---|---|---|---|---|
| net R | −297.8 | −131.5 | +32.2 | **+84.9** | +6.7 | −2.7 | −3.1 |
| stop-out share | 61.2% | 60.3% | 59.2% | **58.8%** | 59.3% | 59.6% | 59.5% |
| paired t vs 1.50% netR/day | **−3.50** | **−2.90** | −1.04 | — | −1.23 | −1.00 | −0.82 |

**The shipped 1.5% is the optimum of its own sweep**, and tight is *significantly* worse (0.75% t = −3.50,
1.0% t = −2.90) while wider is within noise but negative everywhere. Decisively for the operator's
reading: **the stop-out SHARE does not move at all** — 58.8% at 1.5%, 59.5% at 3.0%. Widening the stop
does not convert stop-outs into winners; those trades simply stop out later at a wider level. The ~59%
stop rate is a property of the entries, not of the stop's width, which is this journal's Class A
("structural — the entry's honest miss rate") restated at 6-month scale.

That also kills **volatility-scaled stops** as a rescue: ATR-scaling only redistributes width per trade.
The sweep was re-run split by each arm's own entry-ATR cohort to check, and the cohorts want the *same*
width (calm best at 1.25%, volatile best at 1.50%) — so there is no redistribution to harvest. The split
did surface the floor's thesis independently, though: the calm half (median entry ATR 0.45%) is
**net-negative at every stop width from 0.75% to 3.0%** (−242R … −43R) while the volatile half carries the
entire edge (+127.5R at 1.5%). Different method, same conclusion as the grid above.

**Checks:** `bun tsc -b --noEmit` clean · both lab files are new and touch no module.
*(0.45–0.65% floors and 0.75–3.0% stops are the same shapes this journal has refuted four times before —
chop gate, stretch floor, vol ceiling, D1 extension veto. This one differs in that its removed cohort is
provably unprofitable rather than merely present.)*
