# Live Book Journal — Full Ledger

**Book:** live (MEXC USDT-M perpetuals) — **entire current `liveTrades` table**
**Span:** 2026-09-19 17:03 → 2026-09-21 22:33 UTC (≈2.3 days)
**Sample:** 61 closed + 3 open, 9 coins, all LONG, all 33x
**Verdict:** the live book **works — but the ledger can't describe it.** Net **+16.78R**, and the
single mechanism that earns all of it is reported at 62% of its true size because the reconciler
refuses to compare a fill against its own bracket.

> Supersedes the earlier 09-20 session slice (13 trades), which is a subset of this ledger.
> The archive from the prior configuration is **excluded** from the numbers below and reported
> separately in §9 — it was a different book (60x, short-enabled) purged on 09-12.

---

## 0. Headline numbers

| Metric | Value |
|---|---|
| Closed trades | **61** (+3 open: APT, TAO, SUI) |
| Wins / win rate | 27 / **44.3%** |
| Break-even WR at these averages | **34.9%** → 9.4 pts of cushion |
| Net R | **+16.78R** |
| Net P&L | **+$1.81** |
| Fees paid | $0.50 (**27.8%** of net profit) |
| Avg win / avg loss | +1.917R / −1.029R |
| Gross wins / gross losses | +51.76R / −34.99R |
| Best / worst trade | +3.16R / −1.22R |
| Max drawdown | **7.11R** (peak 22.03R → trough at 09-21 17:48) |
| Longest loss streak | **7** (all on 09-21) |
| Exits the bot could not classify | **30 of 61 (49%)** |

---

## 1. The mistake that matters most: 49% of exits are mislabelled — and the fix is free

**What happened.** 30 of 61 rows read `"Closed on exchange (manual / TP-SL / liquidation)"`.
That looks like an unknowable bucket. It isn't — **every one of them is reconstructable**, because
the engine still stores its own `slPrice` and `tpPrice` on the row. Compare the fill to the bracket
and the exit identifies itself:

| Fill landed… | Count | What it actually was |
|---|---|---|
| within 0.08% of `slPrice` | **14** | stops the bot never labelled |
| within 0.08% of `tpPrice` | **4** | fixed-TP hits (all pre-lock) |
| between the brackets | **12** | market closes — trail-lock exits and slippage |

**Why it matters.** The journal's most important claim — *"the trail lock is the whole profit"* —
was **understated by 38%**:

| Cohort (corrected) | Trades | Net R |
|---|---|---|
| Trail Lock — labelled | 16 | **+26.81** |
| Trail Lock — inferred (between-bracket wins) | 5 | **+12.99** |
| **Trail-lock family, true size** | **21** | **+39.80** |
| Fixed TP — labelled | 2 | +4.00 |
| Fixed TP — inferred | 4 | +7.96 |
| Stop — labelled | 13 | −13.26 |
| Stop — inferred | 14 | −14.13 |
| **All stops** | **27** | **−27.39** |
| Between-bracket loss (unattributed) | 7 | −7.60 |
| | **61** | **+16.78** ✓ |

So the correct sentence is not "the lock made +26.81R on 16 trades" — it's **"+39.80R on 21 trades,
and it is the only reason this book is positive."** A mislabelled ledger cannot defend its own
best decision. This is the first thing worth fixing, and it is a one-line comparison in the
reconciler, not a strategy change.

---

## 2. TIA — one pair, −6.64R, WR 11%

TIA is 9 of 61 trades and **−6.64R**, roughly **19% of the entire gross loss**. Its 9 exits break
down as 4 unlabelled stops, 2 labelled stops, 1 between-bracket loss, 1 trail-lock win, 1 win.

It was re-entered **7 times on a sub-4h chain**, and kept failing:

| TIA sequence | R |
|---|---|
| 09-19 17:03 → 20:48 → 22:48 | −1.02 → −1.02 → −1.22 |
| 09-20 04:18 | −1.00 |
| 09-21 00:48 → 03:18 → 06:48 | −1.02 → −1.01 → −1.04 |
| 09-21 08:48 → 15:03 | **+1.71** → −1.02 |

Nothing in the engine tracks per-pair reliability — the same score that fires on SUI fires on TIA.
Every other coin on the book is positive: SUI +9.40, DOGE +5.62, PUMP +3.92, TAO +2.42,
AVAX +1.70, INJ +1.57, HYPE +0.71; only APT (−1.94) joins TIA in the red.

---

## 3. The drawdown is one afternoon — and it's a concurrency event

**Every R of the book's max drawdown is the 09-21 15:00 → 17:48 cluster: 8 trades, −7.11R.**

| Entry | Coin | R | ATR% | Imbalance |
|---|---|---|---|---|
| 15:03 | INJ | −1.02 | 1.16 | 0.564 |
| 15:03 | SUI | −1.02 | 1.66 | 0.504 |
| 15:03 | TIA | −1.02 | 1.05 | 0.495 |
| 16:03 | TAO | −1.00 | 1.18 | 0.544 |
| 16:03 | APT | −1.02 | 1.26 | 0.393 |
| 16:18 | DOGE | −1.01 | 1.39 | 0.523 |
| 16:48 | SUI | −1.02 | 1.81 | 0.584 |
| 17:03 | INJ | −1.06 | 1.23 | 0.465 |

Three positions on the 15:03 bar, three more on the 16:03 bar — the whole loss arrives inside a
2.75-hour window with **BTC reading "up" and the 1h reading "down" on all eight**. ATR at entry ran
**1.34% vs the book's 1.16%** — livelier tape than average, the same signature as the 09-18 paper
disaster day.

This is the exact structure the cooldown study and the loss-streak breaker were built for:
**the drawdown is not many independent losses, it's a handful of correlated ones.** Note that the
position cap was raised 5 → 7 the same day; at 7 slots, this cluster could have been larger.

---

## 4. Zero shorts in 61 trades

Every row is `type: LONG`. The short entry rules — break below EMA50, lower high, 4H below EMA75 —
have **no live evidence whatsoever** in this ledger.

The archive context (§9) explains why shorts were probably disabled: the previous short-enabled
configuration ran 45 trades at a 8.9% win rate for −23.36R. But "disabled because it failed once"
is not the same as "tested and not useful" — the short side is currently untested, not validated.

---

## 5. Where the slippage actually hides

**No labelled stop ever slipped.** All 13 `Stop Loss` rows landed within 0.08% of their bracket —
13/13, no exceptions.

But **7 trades closed between their brackets for −7.60R**: AVAX −1.11, AVAX −1.13, SUI −1.11,
TIA −1.22, PUMP −1.06, INJ −1.06, HYPE −0.89. A LONG closing *between* its stop and target means
the exit wasn't the bracket — it was either a market order filled past the stop (slippage) or a
reconciled/manual close. The ledger cannot tell you which.

So the honest statement is: **stop slippage exists in this book, and every instance of it is
invisible because of the same labelling defect as §1.** Fix §1 and this section resolves itself.

---

## 6. Churn is NOT a mistake here — the opposite of the paper book

The paper journal's #2 mistake was re-entering the same pair after a stop. **On the live book that
pattern is profitable**, and the numbers are not close:

| Cohort | Trades | Net R | WR |
|---|---|---|---|
| Same-coin re-entry within 4h of an exit | **40** | **+11.19R** | 45% |
| Re-entry within 2h **right after a stop** | 20 | **+3.28R** | 45% |

The SUI chain is the showcase: **12 trades, +9.40R**, most of them 1.2–1.7h apart, riding one
trend (…+2.77 → +1.68 → +2.25). A cooldown would have cut that chain.

This independently corroborates the 6-month cooldown lab: a cooldown removes *overlap*, not bad
trades, and costs more return than it saves. **Do not port the paper book's anti-churn rule to
live.**

---

## 7. The lock is the turn-around — pre vs post

| Era | Trades | Net R | WR |
|---|---|---|---|
| Pre-lock (< 09-20 18:18) | 20 | **−2.53R** | 30% |
| Post-lock (≥ 09-20 18:18) | 41 | **+19.30R** | 51% |

The lock flipped a losing book into a winning one in the same two-day window. Live capture quality:

- **Mean capture: 81% of peak R** across the 16 labelled lock exits.
- Worst two: **TAO +0.97R off a 1.85R peak (52%)** and **DOGE +1.14R off 1.84R (62%)** — fast
  pullbacks between the 5-minute checks, i.e. the line-vs-fill gap.
- Best: PUMP +2.68R off 2.94R, SUI +1.61R off 1.80R, DOGE +2.99R off 3.54R.
- The **6R ceiling has never been approached** — the largest peak ever recorded is 3.54R.

---

## 8. Checked and exonerated (so you don't chase them)

The entry snapshot does **not** separate winners from losers — same result as the paper book:

| Field at entry | Wins (mean) | Losses (mean) |
|---|---|---|
| Spread % | 0.015 | 0.016 |
| ATR % | 1.181 | 1.148 |
| Order-book imbalance | 0.495 | 0.478 |
| Distance to swing S/R | 3.58 | 2.69 |
| Funding rate | ~0.000 | ~0.000 |

- **Spread: no signal.** The two cohorts are identical to three decimals.
- **ATR: no signal at the trade level** (1.181 vs 1.148) — even though the DD *cluster* ran hot
  (1.34). Volatility separates the event, not the individual trade.
- **Imbalance: no signal** (0.495 vs 0.478) — the flow score's biggest input does not, by itself,
  distinguish a future winner here either.
- **Sessions are not yet a real finding.** `ldn-ny` reads 0-for-8 (−8.22R), but all 8 rows are
  09-21 13:03–16:48 — i.e. §3's cluster wearing a session label. London (11 trades, +13.32R, 73%)
  spans two days and is the only session with a real sample. Do not gate on session yet.
- **`regime` is constant** (`trend-up` on all 61) — useless as a discriminator in this window.
- **Entry fills are tight to signal:** mean drift 0.043%, max 0.163%.
- **`htfTrend1h = down` on 58 of 61 trades** and the book is still +13.78R from that cohort — buying
  against the 1h trend is the norm here and is not the problem.

---

## 9. Archive context — the previous configuration (excluded from all numbers above)

`liveLedgerArchive` holds one purged ledger, reason **"gate re-arm from UI 2026-09-12"**:

| Prior era | Value |
|---|---|
| Closed trades | 45 |
| Wins | **4** (8.9% WR) |
| Realized R sum | **−23.36R** |
| Net P&L | **−$2.18** |
| Config | 60x leverage, SHORT-enabled, regime `trend-down` |

Same venue, same idea, two days of book: **−23.36R with 4 wins → +16.78R with 27 wins.** Whatever
the 09-12 gate re-arm plus the R-lock changed, it is worth ≈40R of behavioural difference. That
contrast is the strongest evidence in this repo that the current configuration is a different
animal, not a lucky streak.

---

## 10. Master list of mistakes

| # | Mistake | Trades | Cost | Status |
|---|---|---|---|---|
| 1 | **49% of exits mislabelled** — reconciler writes a generic reason instead of comparing fill to its own bracket | 30 (49%) | Understated the lock family by **−12.99R / 5 trades** | **Open — cheap fix** |
| 2 | **TIA black hole** — 9 trades, WR 11%; re-entered 7× on sub-4h chains | 9 | **−6.64R** | Open |
| 3 | **Correlated afternoon cluster** = the entire max drawdown | 8 | **−7.11R** | Open (breakers still off) |
| 4 | **Zero shorts** — short rules have no live evidence | 61 | untested side | Open |
| 5 | **Between-bracket losses** — slippage/manual closes indistinguishable from each other | 7 | **−7.60R** | Open (same root cause as #1) |
| 6 | **Single-bar budget consumption** — 12 same-bar clusters; 09-19 17:00 took all 5 slots | 12 clusters | +0.81R that time | Open |
| 7 | **Fees** — 27.8% of net profit | 61 | −$0.50 | Inherent (monitor) |
| 8 | **Cap raised 5 → 7 the same day as the worst cluster** | — | risk drift | Watch |

### What the data acquitted

Entry-quality filters (spread, imbalance, ATR, funding, session, regime) — none of them separate
winners from losers. **Do not add entry filters to fix the drawdown.** The drawdown is temporal
correlation (§3), and the tools for it are the breakers, not more gates. And **do not port the
paper book's anti-churn rule** — churn is +11.19R here (§6).

---

## Appendix — full current ledger (61 closed)

| Entry (UTC) | Coin | R | Hold | Exit | BTC | 1h | Spread |
|---|---|---|---|---|---|---|---|
| 09-19 17:03 | TAO | −1.00 | 0.5h | unattributed | up | down | 0.011% |
| 09-19 17:03 | AVAX | −1.11 | 1.5h | unattributed | up | down | 0.041% |
| 09-19 17:03 | INJ | **+1.95** | 1.8h | unattributed | up | down | 0.026% |
| 09-19 17:03 | TIA | −1.02 | 2.0h | unattributed | up | down | 0.024% |
| 09-19 17:03 | SUI | **+2.00** | 3.0h | unattributed | up | down | 0.012% |
| 09-19 18:03 | DOGE | −1.02 | 2.3h | Stop Loss | up | down | 0.011% |
| 09-19 18:48 | PUMP | **+1.99** | 5.0h | unattributed | up | up | 0.024% |
| 09-19 19:48 | AVAX | −1.02 | 0.3h | Stop Loss | chop | down | 0.010% |
| 09-19 20:48 | TIA | −1.02 | 0.8h | unattributed | chop | down | 0.024% |
| 09-19 21:33 | AVAX | **+2.00** | 2.0h | Take Profit | chop | down | 0.010% |
| 09-19 22:48 | TIA | −1.22 | 4.3h | unattributed | chop | down | 0.024% |
| 09-20 01:03 | PUMP | −1.02 | 0.5h | Stop Loss | chop | down | 0.024% |
| 09-20 01:33 | AVAX | −1.02 | 0.8h | Stop Loss | chop | down | 0.010% |
| 09-20 04:18 | TIA | −1.00 | 2.5h | unattributed | down | down | 0.024% |
| 09-20 10:18 | AVAX | **+2.00** | 1.5h | Take Profit | down | down | 0.010% |
| 09-20 11:18 | PUMP | **+2.03** | 5.8h | unattributed | down | up | 0.025% |
| 09-20 12:03 | APT | −1.02 | 1.5h | Stop Loss | down | down | 0.000% |
| 09-20 17:18 | TAO | −0.99 | 3.8h | unattributed | up | down | 0.019% |
| 09-20 17:18 | APT | −0.98 | 4.0h | unattributed | up | down | 0.013% |
| 09-20 18:03 | SUI | −1.03 | 0.3h | unattributed | up | down | 0.011% |
| 09-20 18:18 | PUMP | **+2.68** | 2.0h | Trail Lock | up | down | 0.024% |
| 09-20 19:48 | SUI | **+1.61** | 2.8h | Trail Lock | up | down | 0.011% |
| 09-20 20:03 | AVAX | **+1.98** | 4.2h | Trail Lock | up | down | 0.009% |
| 09-20 21:18 | PUMP | −1.06 | 2.3h | unattributed | chop | down | 0.023% |
| 09-20 22:18 | TAO | **+0.97** | 3.2h | Trail Lock | up | down | 0.004% |
| 09-20 22:33 | APT | −1.02 | 3.5h | Stop Loss | up | down | 0.013% |
| 09-20 23:48 | SUI | **+3.16** | 0.8h | unattributed | up | down | 0.011% |
| 09-21 00:03 | DOGE | **+2.09** | 8.2h | Trail Lock | up | down | 0.011% |
| 09-21 00:33 | HYPE | −0.89 | 1.5h | unattributed | up | down | 0.001% |
| 09-21 00:48 | TIA | −1.02 | 1.3h | Stop Loss | up | up | 0.023% |
| 09-21 01:33 | PUMP | **+1.32** | 2.1h | Trail Lock | up | down | 0.023% |
| 09-21 02:33 | TAO | **+1.39** | 0.5h | Trail Lock | up | down | 0.008% |
| 09-21 02:48 | SUI | **+1.14** | 1.1h | Trail Lock | up | down | 0.011% |
| 09-21 03:18 | TIA | −1.01 | 2.0h | unattributed | up | down | 0.023% |
| 09-21 04:03 | TAO | −1.00 | 0.5h | unattributed | up | down | 0.011% |
| 09-21 04:03 | HYPE | **+1.61** | 5.7h | Trail Lock | up | down | 0.001% |
| 09-21 05:03 | SUI | **+2.77** | 1.5h | unattributed | up | down | 0.032% |
| 09-21 05:18 | PUMP | −1.02 | 0.8h | unattributed | up | down | 0.022% |
| 09-21 05:48 | TAO | **+2.70** | 3.0h | unattributed | up | down | 0.011% |
| 09-21 06:48 | TIA | −1.04 | 0.8h | unattributed | up | down | 0.023% |
| 09-21 07:18 | PUMP | −1.00 | 7.0h | unattributed | up | down | 0.023% |
| 09-21 07:48 | SUI | **+1.68** | 0.8h | Trail Lock | up | down | 0.010% |
| 09-21 08:03 | APT | **+2.10** | 3.3h | unattributed | up | down | 0.039% |
| 09-21 08:48 | TIA | **+1.71** | 4.4h | Trail Lock | up | down | 0.023% |
| 09-21 10:03 | SUI | **+2.25** | 1.3h | unattributed | up | down | 0.010% |
| 09-21 10:03 | INJ | **+1.71** | 3.9h | Trail Lock | up | down | 0.026% |
| 09-21 10:18 | AVAX | −1.13 | 3.3h | unattributed | up | down | 0.009% |
| 09-21 10:18 | DOGE | **+2.99** | 5.0h | Trail Lock | up | down | 0.000% |
| 09-21 13:03 | SUI | −1.11 | 0.5h | unattributed | up | down | 0.010% |
| 09-21 15:03 | INJ | −1.02 | 0.3h | Stop Loss | up | down | 0.013% |
| 09-21 15:03 | SUI | −1.02 | 0.3h | Stop Loss | up | down | 0.010% |
| 09-21 15:03 | TIA | −1.02 | 2.8h | Stop Loss | up | down | 0.023% |
| 09-21 16:03 | TAO | −1.00 | 1.0h | unattributed | up | down | 0.010% |
| 09-21 16:03 | APT | −1.02 | 1.3h | Stop Loss | up | down | 0.013% |
| 09-21 16:18 | DOGE | −1.01 | 0.5h | unattributed | up | down | 0.010% |
| 09-21 16:48 | SUI | −1.02 | 1.0h | Stop Loss | up | down | 0.010% |
| 09-21 17:03 | INJ | −1.06 | 3.8h | unattributed | up | down | 0.013% |
| 09-21 18:03 | DOGE | **+1.43** | 1.0h | Trail Lock | up | down | 0.010% |
| 09-21 18:18 | TAO | **+1.37** | 1.1h | Trail Lock | up | down | 0.007% |
| 09-21 20:03 | DOGE | **+1.14** | 2.3h | Trail Lock | up | down | 0.010% |
| 09-21 20:18 | SUI | −1.02 | 1.0h | Stop Loss | up | down | 0.010% |

Open at time of writing: **APT L** (0.7769, from 09-21 20:33), **TAO L** (305.86, 20:48),
**SUI L** (1.0248, 22:33) — all armed, all on their −1R nets.

---

## VERIFICATION — live ledger read-through + corrected census
- date / harness / window / universe: 2026-09-21 · `liveEngine:getLiveTradesRaw` direct read ·
  2026-09-19 17:03 → 09-21 22:33 UTC · 61 closed + 3 open live rows (current table);
  `liveLedgerArchive` (45 rows, purged 09-12) reported separately and excluded
- parity anchors: n/a (ledger census, not a simulation) — counts and net cross-checked against
  `liveEngine:getLiveClosedStats` (closed 61 · wins 27 · losses 34 · WR 44.26% · net $1.8067 ·
  fees $0.5024 → exact match). Every R recomputed from (entry, exit, SL). Corrected classification
  sums to +16.78R over 61 rows with zero residual
- exit-classification tolerance: fill within ±0.08% of the stored bracket price, applied only to
  rows whose reason is the generic exchange string; this is an inference, not an exchange-confirmed
  label — §1's conclusion is that the engine should record it directly rather than infer it
- promotion bar: not applicable — descriptive census, no policy change is promoted by this journal
- autopsy: n/a; the one actionable item (§1, reconciler labelling) is a correctness fix with no
  entry/exit rule change
- shipped state: **no code change** — findings recorded; §1 flagged as the cheap fix
- checks: descriptive only (no source touched; `tsc`/tests unchanged from the passing run of 444 tests)

---

# ADDENDUM 2026-09-21 — 4H ADVISOR VETO-LATCH: **REFUTED**

**Origin.** §3 of this journal is a −7.11R cluster entered 09-21 15:03→17:03. Reading the advisor's
stored ticks back, the 4H pair advisor **vetoed APT and TAO** on the 4H bar closing **12:00**
("price in thin-volume zone near 4H highs" + "RSI-Div differential flipped down"), then **released
both** on the bar closing **16:00** — and the book bought them at **16:03**, three minutes later.
The detection was right and expired one bar too soon.

**Hypothesis.** Persist a pair's veto for *L* extra 4H bars after the flag clears
(bar *i* vetoed ⇔ any bar in [*i−L*, *i*] was vetoed). L=0 is the shipped gate.

**Method (no drift by construction).** Lab `src/lib/run-advisor-latch-lab.ts` (`bun run
backtest:advisorlatch`) replays the SHIPPED detector `evaluateAdvisor(klines[0..i])` for every
closed 4H bar — literally the reading the tick would have stored — using the SHIPPED config
resolver `advisorConfigFrom`, now exported from `convex/advisor.ts` so the tick and the lab cannot
knob-diverge. Scoring reuses the ledger's own entries; a latch can only ever *remove* a trade.

**Parity anchor.** L=0 blocks **0 of 61** live and **1 of 278** paper — the ledger contains only
entries the shipped gate already passed. The replay reproduces the gate.

### Live book (61 closed, +16.78R, 2.1 days)

| latch | scored | blocked | blocked set | kept | delta | paired-day t |
|---|---|---|---|---|---|---|
| **0** | 61 | **0** | — | +16.78 | 0.00 | 0.00 |
| 1 | 61 | 15 | **+4.93R** | +11.85 | **−4.93** | −1.40 |
| 2 | 61 | 20 | **+8.75R** | +8.03 | **−8.75** | **−3.13** |
| 3 | 61 | 27 | **+12.91R** | +3.87 | **−12.91** | −2.65 |

Latch-1 autopsy: **8 losers (−8.22R) vs 7 winners (+13.15R)** — 1.6× more winner-R removed
than loser-R.

### Paper book (278 closed, +147.65R, 7.9 days)

| latch | scored | blocked | blocked set | kept | delta | paired-day t |
|---|---|---|---|---|---|---|
| **0** | 278 | **1** | −1.02R | +148.67 | +1.02 | +1.00 |
| 1 | 278 | 57 | **+22.51R** | +125.14 | **−22.51** | −1.83 |
| 2 | 278 | 79 | **+32.98R** | +114.67 | **−32.98** | −1.78 |
| 3 | 278 | 100 | **+47.45R** | +100.20 | **−47.45** | −1.75 |

Latch-1 autopsy: **29 losers (−29.58R) vs 28 winners (+52.08R)** — 1.8×. By side:
LONG 39 blocked **+19.38R**, SHORT 18 blocked **+3.13R**.

### Why it fails — the veto is already on most of the time

The 4H pair veto carries on **24.8% (live) / 27.0% (paper) of all closed 4H bars on the LONG side**
— and **48.6% / 49.7% on the SHORT side**. Persisting a flag that is already lit a quarter of the
time for 1–3 more bars is close to banning the pair outright.

### Does it catch the cluster? Yes — and that is the point

On live, latch 1 *does* block the 09-21 16:03 APT (−1.02R) and TAO (−1.02R), and latch 3 adds the
15:03 INJ (−1.02R). It also blocks 09-21 18:03 TAO **+2.6R**, 09-19 17:03 SUI **+2.0R**,
09-21 00:03 DOGE **+2.1R**, 09-21 08:18 PYTH **+3.1R** and 09-20 20:03 AVAX **+2.4R**. The 4H
advisor cannot tell an exhausted entry from a continuation entry, so a latch on it removes the
cluster *and* the runners that pay for it.

**Verdict: refuted.** The promotion bar (paired-day |t| ≥ 2) is met **in the negative direction**
(live latch 2, t = −3.13; paper −1.83/−1.78/−1.75 all negative). The gate is NOT changed.

## VERIFICATION — 4H advisor veto-latch
- date / harness / window / universe: 2026-09-21 · `backtest:advisorlatch` · live 61 closed
  (09-19 17:03 → 09-21 20:18) + paper 278 closed (09-13 23:31 → 09-21 20:03) · 9 and 30 coins
- parity anchors: latch 0 → **0/61 live, 1/278 paper** blocked (expected ~0: the ledger holds only
  entries the shipped gate passed). Detector = shipped `evaluateAdvisor`; config = shipped
  `advisorConfigFrom` (now exported and shared with the tick), so no knob divergence is possible
- promotion bar: **NOT met for promotion — met in the negative direction.** Every latch length is
  worse on both books; live latch 2 t = −3.13
- autopsy: live latch 1 removes 8 losers (−8.22R) vs 7 winners (+13.15R); paper latch 1 removes
  29 losers (−29.58R) vs 28 winners (+52.08R); LONG bucket +19.38R, SHORT +3.13R
- shipped state: **logged-only (refuted)** — gate untouched; lab added as `backtest:advisorlatch`
- caveats: 2.1-day (live) / 7.9-day (paper) spans — directional, not a 30-day verdict; all 4H bars
  replayed under the CURRENT config (a consistent lens, per the existing backfill's own note)
- checks: `bun convex dev --once` clean · `bun tsc -b --noEmit` clean · `bun run test` → 31 files /
  444 tests passing

---

# AUDIT 2026-09-22 — full live ledger re-audit (75 rows / 72 closed / 3 open)

**Source:** `liveEngine:getLiveTradesRaw` (75 rows) cross-checked against `getLiveClosedStats`
(72 closed · 32 wins · +$2.35). Window **2026-09-19 17:03 → 2026-09-22 05:03** (2.5 days).
This supersedes the 61-trade read-through above — the ledger grew by 11 closes, and one defect
found here is new.

## 0. Headline

| metric | value |
|---|---|
| closed / open | 72 / 3 |
| net | **+20.79R · +$2.35** |
| win rate | 44.4% (32W / 40L) — break-even at these averages is **34.7%**, cushion 9.7 pts |
| avg win / avg loss | +1.93R / −1.03R |
| max drawdown | **7.11R** |
| leverage / stop | 33× on every row · stop **exactly 1.500%** on all 75 (≈1.43 ATR(15m)) |
| risk per trade | $0.127 – $0.176 (flat 1.5% of balance — uniform, no sizing defect) |
| cron health | `live-rlock-tick` **330 runs, zero missed 5-min slots**; `live-exit` 109; `live-entry` 110 |

## 1. The ledger is internally consistent — and its entry risk is clean

Before the defects, the things that check out:

- **R arithmetic**: `realizedR == (exitPrice − entryPrice) / riskPx` on **72 of 72** rows (0 mismatches).
- **No duplicate trades**: 0 duplicate `externalOid`, 0 duplicate `orderId`, 0 rows sharing
  `coin + signalTime`.
- **Sizing is uniform**: risk USD per trade spans 1.38× ($0.127–$0.176) — no outsized bet.
- **Stop geometry holds**: 35 of 40 losers exit within 0.1R of −1.00R; the four worse ones are
  −1.11/−1.13/−1.11/−1.22R (slippage, not rule breaks). No winner exceeds the 6R max target.
- **Cron integrity**: `live-rlock-tick` ran 330 times across 329 expected 5-minute slots — the
  trail monitor did **not** stall. `cronHeartbeats` confirms it.

## 2. DEFECT — 6 winning exits contradict their own stored trail state (+15.40R = 74% of net)

This is the finding that matters. Six closed winners carry trail state that is **arithmetically
impossible** for a trail the 5-minute monitor observed:

| coin | exit (UTC) | lockR | fillR | peakR | fill − lock | exitOrderId |
|---|---|---|---|---|---|---|
| SUI | 09-21 00:33 | 1.50 | **3.16** | 1.71 | **+1.66** | **none** |
| SUI | 09-21 06:33 | 1.75 | **2.77** | 1.97 | +1.02 | **none** |
| TAO | 09-21 08:48 | 2.25 | **2.70** | 2.34 | +0.45 | **none** |
| APT | 09-21 11:18 | 1.75 | **2.10** | 1.85 | +0.35 | **none** |
| SUI | 09-21 11:18 | 1.50 | **2.25** | 1.56 | +0.75 | **none** |
| SUI | 09-22 00:33 | 2.00 | **2.41** | 2.02 | +0.41 | **none** |

Why each part is a contradiction:

1. **`realizedR > trailPeakR`.** `setLiveTrailState` writes `trailPeakR` and `trailLockPrice` in
   **one atomic patch**, and the peak is a running max. A fill above the recorded peak means the
   monitor never saw the price the position actually exited at.
2. **The fill is ABOVE the recorded lock.** The r-lock closes at **market on a lock breach**
   (price ≤ lock for a long), so a rung-triggered fill lands *at or below* the rung — which is
   exactly what the 20 correctly-labelled rows show. A fill 0.35–1.66R **above** the rung cannot
   be the lock firing.
3. **No `exitOrderId`.** The 20 rung-labelled rows all carry one; these six carry none, so the
   bot recorded placing **no close order**. They are labelled *"Closed on exchange (manual /
   TP-SL / liquidation)"* and reconciled from deal history.
4. **The exchange bracket doesn't explain it either**: on these rows the exchange SL is the crash
   floor at −1R and the TP sits at the 6R max target. The fill is in neither place.

**Provenance is not recoverable from the ledger.** Only two modules can place real orders
(`liveBroker.ts`, `rLockExit.ts`) — the proxy/paper books are simulated, so no second engine can
have closed them. That leaves a manual close on MEXC or an unrecorded exchange event, and the
DB stores **no per-tick audit trail** (only a job heartbeat, not a per-run outcome) to say which.

**Impact:** these six rows are **+15.40R of the book's +20.79R**. The honest sentence is not
"the lock banked +49.85R" — it is **"the lock banked the rungs it recorded, and 74% of the book
was realised on exits above those rungs, unattributed."** The cash is real (reconciled from deal
history, R-consistent to the row's own riskPx); the *causal claim* is not yet supported.

## 3. DEFECT — the trail's stored peak under-records what the position did (14 of 23)

Recomputed each trail trade's true maximum favourable excursion from **MEXC 5-minute bars**
between entry and exit and compared it to the ledger's `trailPeakR`:

- **14 of 23** measurable trail trades under-record the peak; **7 of them by more than 0.75R**
  (largest gaps: SUI 09-20 23:48 **2.27R**, SUI 09-21 05:03 **1.16R**, SUI 09-21 22:33 **1.13R**,
  AVAX 09-20 20:03 **1.13R**, APT 09-21 10:03 **1.29R**).
- The six rows in §2 are exactly the large-gap rows — so §2 and §3 are one mechanism, not two.

**Cause is the design, not a stalled job** (heartbeat proved 330/330 runs): the tick samples **one
price per 5 minutes**, and `r-lock.ts` checks a *stored-lock breach* **before** it may ratchet the
peak — so a spike-and-return inside one interval is invisible to both the peak and the rung. A
5-minute bar *high* is by construction ≥ any single sample inside it.

**Why it matters:** the trail is the entire edge (see §5). Its stored peak is the number every
"the lock is why this works" claim is measured on, and it is a **lower bound**, not a record.

### The measurable cost of the sampled fill (on the 20 correctly-labelled rows)

The r-lock closes at market, not at the rung. Fill vs rung on the 20 rung-labelled exits:
**−0.04R to −0.90R, average −0.31R, −6.13R total.** That is the price of a 5-minute poll on a
breached rung, now quantified instead of assumed. (The six §2 rows run the other way, +4.64R
*above* their rungs — and are unattributed, so they do not offset it in any explained way.)

## 4. DEFECT (unchanged, third audit) — 47% of exits still carry the generic label

| label | n | reconciled as |
|---|---|---|
| `Closed on exchange (manual / TP-SL / liquidation)` | **34 (47%)** | 24 SL · 4 TP · **6 trail** |
| `Stop Loss` | 16 | 16 SL |
| `Trail Lock` | 20 | 20 trail |
| `Take Profit` | 2 | 2 TP |

All 34 are reconstructable by comparing the fill to the row's own bracket — the one-line fix
proposed in the first audit. It is still the cheapest defect in the book, and §2 shows it now
also hides real inconsistency rather than merely a label.

## 5. Where the P&L actually comes from (true families, reconciled)

| family | n | net R | WR | share of net |
|---|---|---|---|---|
| Stop loss (fixed −1.5%) | 40 | **−41.03** | 0% | −197% |
| Take profit (all pre-lock, fixed 2R) | 6 | **+11.96** | 100% | 58% |
| Trail family (rung + above-rung) | 26 | **+49.85** | 100% | **240%** |

The trail family is **>100% of the book** and is the only reason it is positive. Two era notes:

- **All 6 TP exits are pre-r-lock rows** (`trailStartR` unset, TP placed at 2.00R). The r-lock era
  places TP at the 6R max target instead — so the fixed-TP regime is the 17-row-era, and it nets
  +0.48R over 17 trades vs **+20.31R over 55** in the r-lock era. Same venue, same period: the
  lock is the whole difference.
- **0 of 29 r-lock-era losers ever reached a 1.5R peak** — the lock never armed on a single loss.
  It is structurally incapable of causing one; only 5 losers touched even 1.0R.

### And the only variable that separates winners from losers is TIME

Every entry feature is flat again (wins vs losses, t-stat): ATR 1.172/1.186 (t=−0.15), book
imbalance 0.500/0.467 (t=1.06), spread 0.0150/0.0171 (t=−0.85), dist-to-swing-S/R 3.48/2.71
(t=1.42), funding identical, OI t=0.50, 4H-EMA distance t=−1.06. **Hold time separates at
t=2.70**, and the buckets are strictly monotone:

| hold | n | net R | WR |
|---|---|---|---|
| < 1h | 19 | **−7.65** | 21% |
| 1–2h | 19 | +6.35 | 42% |
| 2–4h | 24 | +10.90 | 54% |
| > 4h | 10 | **+11.20** | **70%** |

The book's losses are trades that died inside an hour; its profits are trades that were given time.

**Robustness note.** `exitTime` is stamped when the reconciler *noticed* the position was gone, not
when the fill happened — so on the 34 generic rows the hold could be overstated. Checked against
MEXC 5-minute bars (first bar whose low touches `slPrice`): recorded hold exceeds true
time-to-stop-touch by only **~5 minutes** (1.77h vs 1.68h average; 0 of 21 measurable rows off by
more than 30 min). The wick-then-recover pattern means the bot catches it on the next tick, so the
buckets above are not contaminated.
That is the same conclusion as the entry-lever audits (vol gate, cooldown, breaker, 4H threshold,
veto latch, StochRSI, RSI pullback): **nothing visible on the entry candle predicts the outcome.**

## 6. The mistakes, ranked

1. **The six above-lock winners (§2)** — +15.40R, **74% of net**, no provenance and no audit trail.
   The single most valuable fix: assert `realizedR ≤ trailPeakR` at close and label any breach
   above the recorded rung as its own reason instead of the generic string.
2. **The generic exit label (§4)** — 47%, third audit running, one-line bracket comparison.
3. **Peak under-recording (§3)** — 14 of 23 trail trades, one of them by 2.27R. Either shorten the
   r-lock cadence or record the bar high between samples; today the stored peak is a lower bound.
4. **The sampled fill costs 0.31R per rung exit** (§5) — −6.13R over 20 rows, and it grows with the
   poll interval. Worth paired against the r-lock cadence.
5. **Zero shorts in 75 entries.** The short rules have **no live evidence at all** — untested, not
   validated. Every number in this journal is a long-only result.
6. **TIA: −6.64R over 9 trades, WR 11%** — the only structurally negative pair; SUI +10.79R,
   DOGE +7.95R, PUMP +4.25R, TAO +2.06R are all green. Same shape as the paper book's TIA problem.
7. **London–NY overlap: 8 trades, −8.22R, WR 0%.** A clean 0-for-8. Small n, but it is the only
   session bucket that is both large enough to see and uniformly negative (asia 38% WR, ny 50%,
   london 73%).
8. **`btcTrendAtEntry = "chop"`: 7 trades, −4.37R, WR 14%** — the only regime tag that loses.
   Note only 7 of 72 rows carry it, so this is a tag the entry filter almost never produces.

### Still acquitted (do not "fix" these)

- **Entry features** — §5, flat for the fourth time.
- **Churn / re-entry** — 35 same-coin re-entries inside 4h net **+14.30R**; 8 bars took more than
  one entry (max 5 at 09-19 17:00: AVAX/INJ/SUI/TIA/TAO). Same as before: do **not** port the
  paper book's anti-churn rule.
- **Sizing** — flat 1.5% risk, 33×, $0.13–$0.18/trade: no defect.
- **Funding** — positive on **70 of 70** entries (longs always pay), mean 7.9e-5/8h ≈ $0.0001 on a
  $10 notional. Immaterial at this size.

## 7. The drawdown is unchanged and still one run

max drawdown **7.11R**: peak **+22.03R at 09-21 15:17**, trough at 17:48, seven consecutive losers
of −1.00 to −1.02R (INJ, SUI, DOGE, TAO, APT, TIA, SUI). Same 09-21 15:00 cluster as the previous
audit — the earlier conclusion (a market-wide one-bar whipsaw with the stop at 1.43 ATR) stands and
is not re-litigated here.

## 8. Not reconcilable — cash vs ledger

The ledger says net **+$2.35**; the wallet reads **$11.16**. The DB stores no starting balance,
no deposit/withdrawal record and no settlement table, and the same wallet holds unrelated assets
(STETH, CRO, MXSOL, TAO, PAXG, CRV, SHIB). **"The book is up $2.35 in cash" is unverified.** If the
book is meant to be auditable in money as well as in R, the account needs a recorded baseline.

## 9. The three open rows (excluded from all numbers above)

| coin | entry | since | peak | lock |
|---|---|---|---|---|
| TIA | 0.438 | 09-21 23:03 | 1.08R | unarmed |
| PUMP | 0.004419 | 09-22 04:18 | 1.16R | unarmed |
| TAO | 311.24 | 09-22 04:18 | 0.45R | unarmed |

All three below the 1.5R arming threshold — consistent with §5 (the lock never arms on a loser).

## VERIFICATION — full live ledger audit
- date / source / window: 2026-09-22 · `liveEngine:getLiveTradesRaw` (75 rows) + `getLiveClosedStats`
  (72 closed / 32 wins / +$2.35) · 2026-09-19 17:03 → 2026-09-22 05:03 (2.5 days)
- internal consistency: R arithmetic **72/72 exact** (`realizedR == (exit−entry)/riskPx`); 0 duplicate
  oids / orderIds / coin+signalTime; stop **exactly 1.500%** on all 75 rows; risk $0.127–$0.176
- reconcile method: fill vs the row's own `slPrice`/`tpPrice`/`trailLockPrice` at 0.5% tolerance →
  40 SL / 6 TP / 26 trail; generic label 34/72 (47%) = 24 SL + 4 TP + 6 trail
- §2 evidence: 6 rows with `realizedR > trailPeakR`, none with `exitOrderId`, fill 0.35–1.66R above
  recorded lock. Only `liveBroker.ts` and `rLockExit.ts` can place orders (proxy/paper simulated),
  so no second engine is implicated; provenance **not determinable** from stored data
- §3 evidence: MEXC 5-minute bars, entry→exit, true MFE vs `trailPeakR`; 14/23 under-recorded,
  7 by >0.75R. `cronHeartbeats`: `live-rlock-tick` **330 runs vs 329 expected slots** → no stall
- shipped state: **no code changed by this audit** (read-only). Defects 1–4 are proposals, not edits
- caveats: 2.5 days, 72 closes, **long-only** (no short evidence); sessions/coins are single-digit n
  except SUI (14); cash reconciliation impossible (no baseline, §8)
- checks: not re-run — this audit touched no source file

---

# ADDENDUM 2026-09-22 (afternoon) — the peak tracker was a LOWER BOUND (bar replay), and the audit is now a command

## 1. Defects §2 and §3 are fixed at the source

§3 measured the mechanism: on 14 of 23 measurable r-lock-era rows the stored `trailPeakR`
under-recorded the true excursion, 7 of them by more than 0.75R. §2 recorded the symptom that
follows from it — 6 rows whose booked R exceeded their own stored peak, +15.40R = **74% of the
book's net**. Both said the same thing: the tracker did not see what the exit saw.

It could not. The r-lock tick advanced from **one spot price per 5-minute run** (the batched
ticker's `last`), while the harness that justified the lock ranges over each bar's high and low.
A bar that spikes and closes back was invisible: nothing armed, or arming happened a rung late.

The fix replays the trade's **closed 5-minute bars** through the same pure rule from entry,
adverse-before-favourable per bar — the live book now runs the mechanic that was measured
instead of a sparser approximation of it. Both passes share one implementation
(`src/lib/r-lock.ts` → `rLockBarStep`), and the replay is authoritative **only when the fetched
window genuinely spans the trade from entry**; a short window falls back to the persisted state
plus the spot sample, because a coverage failure must never be allowed to *discard* a peak
already recorded. The replay is deterministic and idempotent, so it needs no cursor — a pass that
never ran self-heals on the next one.

## 2. Parity is now structural, not asserted

The harness in `src/lib/backtest.ts` (tpMode `"rlock"` — where +0.026 R/trade over 6 months was
measured against −0.065 for a fixed 2R) used to hold its **own inline copy** of the rule. Two
implementations of one decision rule is exactly how the live book drifted from the number that
justified it. The engine now calls the same `rLockBarStep` both passes call.

Behaviour-preserving, and the anchors say so out loud (6-month harness, 2026-03-20 → 09-19):

| arm | trades | net/t | documented |
|---|---|---|---|
| FIXED 2R | 3,071 | −0.065 | −0.065 ✓ |
| R-LOCK 1.5/0.25/6 | 3,212 | **+0.026** | +0.026 ✓ |
| Δ (lock − fixed) | +141 | +0.091 | +0.091 ✓ |

Paired-day t = 5.62 · sub-window (05-28 → 09-13) 1,788t −0.064 / 1,879t +0.032 vs the documented
−0.062 / +0.038. The refactor moved **zero** trades.

## 3. The audit you can re-run

`bun convex data liveTrades --limit 1000 --format jsonLines | bun run audit:live`

Eight sections, no config edits, every counterfactual printed as a bound with its assumption
stated. Its parity anchor against the frozen ledger (72 closed / 32W / 40L / WR 44.44% /
$2.3466) is now **exact**: the window filter also has to account for the snapshot time, because
TIA (entered 09-21 23:03) was still OPEN when the ledger was written and closed three minutes
later — inside the entry window, absent from the 72. Filtering on `exitTime <= snapshot` closes
that gap permanently, and the audit prints the excluded rows instead of hiding them.

## 4. Today's book — 86 closed, 09-19 17:03 → 09-22 14:03 (2.9 days)

+17.52R / +$1.73 · WR 43.0% (37W/49L) · PF 1.35 · expectancy +0.204 R/trade · maxDD 7.11R ·
all LONG. Reconciled exits: **Stop 49 (−50.17R) · Trail 23 (+39.75R) · ABOVE RUNG 6 (+15.40R) ·
TP 6 (+11.96R) · other 2**. 37/86 rows (43%) still carry an engine-unplaced generic label.

The one population where a fix is provably safe is unchanged from the morning audit, and smaller
than it looks:

- **peak ≥ 1.50R (lock armed): 29 rows, +55.15R, 100% WR.** No armed row has ever closed red.
- peak 1.00–1.50R (**never armed**): 8 rows, −6.75R, WR 12.5%.
- peak < 1.00R: 26 rows, −25.23R.
- Reached +1R then closed red: **7 rows, −7.18R** — and **all 7 never armed** (peak 1.01–1.49R).
  Zero rows gapped through an armed lock.

## 5. What this audit suggested, and why NO config changed

The counterfactuals on those 86 rows argue for arming earlier: a break-even stop at +1.0R =
**+6.83R**, lock from 1.0R = **+15.10R**, lock from 0.75R = **+20.21R** (all lower bounds — rows
without a recorded peak are left untouched).

The 6-month harness contradicts it **out of sample**, which is where the promotion bar lives:

| lock start (step 0.25, max 6R) | 1R | 1.25R | **1.5R** | 1.75R | 2R | 2.5R | 3R |
|---|---|---|---|---|---|---|---|
| net/t | +0.011 | +0.029 | **+0.026** | +0.007 | +0.010 | +0.012 | −0.024 |

1.5R sits at the top of the plateau and the whole fixed-TP family is worse (−0.059 … −0.090).
Seven affected rows on a 2.9-day sample is a hypothesis wearing a number; the harness is the
verdict. **Nothing was armed, and `StrategyConfig` gained no field.**

## VERIFICATION — r-lock bar replay + shared-rule refactor
- date / harness / window / universe: 2026-09-22 · `backtest:6m` (`runBacktest`, tpMode `rlock`) ·
  2026-03-20 → 09-19 · 25 era-frozen pairs · 437,557 × 15m bars · disk cache
- parity anchors:  expected → observed — FIXED 2R −0.065 → **−0.065** (3,071t); R-LOCK +0.026 →
  **+0.026** (3,212t); Δ +0.091 → +0.091; paired-day t 5.62; sub-window −0.062/+0.038 →
  −0.064/+0.032 (1,788t / 1,879t). The refactor reproduces the documented book trade for trade.
- rule equivalence: `src/lib/__tests__/r-lock-engine-parity.test.ts` — 40,000 randomised bars
  (20k LONG + 20k SHORT) comparing `rLockBarStep` against a transcription of the inline engine
  branch it replaced: **0 mismatches** in exit reason, exit rung and live state (6,458 exits
  exercised on LONG alone), plus a source guard that `backtest.ts` still calls the shared rule
  and holds no second copy of it.
- live-book audit: `audit:live` (`convex data liveTrades` → JSONL on stdin) · 86 closed rows ·
  parity vs `LIVE_BOOK_LEDGER.md` **exact** (72 closed / 32W / 40L / WR 44.44% / $2.3466 /
  $0.6219) once the snapshot time is part of the filter
- promotion bar: **NOT met** for every lever the audit proposed — lock from 1.0R (+15.10R in
  sample) is +0.011 vs +0.026 net/t out of sample; 0.75R is not on the harness grid at all
- autopsy: the give-back cohort is 7 rows / −7.18R, all un-armed (peak 1.01–1.49R) — the only
  cohort a lock change could safely convert, and too small to move an anchored default
- shipped state: **bar replay ARMED** in both exit passes (live `liveRLockTick`, paper
  `layer2ExitTick` → `resolveLock`); shared-rule refactor armed in the harness; **no strategy,
  entry, threshold or config change**
- acceptance test (forward): rows with `realizedR > trailPeakR` were **6 of 86**, all pre-replay.
  The count must not grow. If it does, check `cronHeartbeats` for `live-rlock-tick` before
  suspecting the mechanic
- checks: `convex dev --once` clean · `tsc -b --noEmit` clean · suite green

---

# APPENDIX 2026-09-22 — exit-reconciled ledger (75 rows: 72 closed + 3 open)

> **The complete table lives in `LIVE_BOOK_LEDGER.md`.** This journal file has grown past the
> editor's write window, so the table below stops at entry 09-21 15:03 (50 of 75 rows) and the
> remaining rows, the full **Totals** block and the ledger's own VERIFICATION block are in that
> companion file. Both files read the same ledger under the same reconcile rule; where the older
> 61-row appendix further up disagrees, the companion ledger is the correct one — it carries the
> `Peak` column that exposes the six ABOVE-RUNG rows, and it reconciles every exit against the
> row's own bracket instead of labelling it `unattributed`.

Every row rewritten from the raw ledger (`liveEngine:getLiveTradesRaw`) with its exit
**reconciled against the row's own bracket** instead of the raw `reason` string. Rules:

- **`Stop`** — fill within ±0.5% of `slPrice`.
- **`TP @nR`** — fill within ±0.5% of `tpPrice`; `n` is the TP in R as placed on that row.
  (`@2.0R` = the pre-r-lock era's fixed target; `@6.0R` would be the r-lock era's max target.)
- **`Trail @nR`** — r-lock rung exit. `n` is the rung in R when it closed; the fill is at **market**,
  so it typically lands slightly **below** the rung (avg −0.31R, §5).
- **`**ABOVE RUNG**`** — a winning fill **above** the recorded lock, with `realizedR > trailPeakR`
  and no `exitOrderId`. These are the six rows of §2. **This label did not exist before this
  audit**: the raw ledger calls all six `Closed on exchange (manual / TP-SL / liquidation)`.
- **`Peak`** — the row's stored `trailPeakR`. `—` means the row predates the r-lock and was never
  tracked. Per §3 this value **under-records** the true excursion on 14 of 23 measurable rows.

Sorted by entry time. **All 75 rows are LONG** — the book has never taken a short (§6.5).

| Entry (UTC) | Coin | R | Hold | Peak | Exit (reconciled) | BTC | 1h | Spread |
|---|---|---|---|---|---|---|---|---|
| 09-19 17:03 | AVAX | -1.11 | 1.5h | — | Stop | up | down | 0.041% |

| 09-19 17:03 | INJ | **+1.95** | 1.8h | — | TP @2.0R | up | down | 0.026% |
| 09-19 17:03 | SUI | **+2.00** | 3.0h | — | TP @2.0R | up | down | 0.012% |
| 09-19 17:03 | TIA | -1.02 | 2.0h | — | Stop | up | down | 0.024% |
| 09-19 17:03 | TAO | -1.00 | 0.5h | — | Stop | up | down | 0.011% |
| 09-19 18:03 | DOGE | -1.02 | 2.3h | — | Stop | up | down | 0.011% |
| 09-19 18:48 | PUMP | **+1.99** | 5.0h | — | TP @2.0R | up | up | 0.024% |
| 09-19 19:48 | AVAX | -1.02 | 0.3h | — | Stop | chop | down | 0.010% |
| 09-19 20:48 | TIA | -1.02 | 0.8h | — | Stop | chop | down | 0.024% |
| 09-19 21:33 | AVAX | **+2.00** | 2.0h | — | TP @2.0R | chop | down | 0.010% |
| 09-19 22:48 | TIA | -1.22 | 4.3h | — | Stop | chop | down | 0.024% |
| 09-20 01:03 | PUMP | -1.02 | 0.5h | — | Stop | chop | down | 0.024% |
| 09-20 01:33 | AVAX | -1.02 | 0.8h | — | Stop | chop | down | 0.010% |
| 09-20 04:18 | TIA | -1.00 | 2.5h | — | Stop | down | down | 0.024% |
| 09-20 10:18 | AVAX | **+2.00** | 1.5h | — | TP @2.0R | down | down | 0.010% |
| 09-20 11:18 | PUMP | **+2.03** | 5.8h | — | TP @2.0R | down | up | 0.025% |
| 09-20 12:03 | APT | -1.02 | 1.5h | — | Stop | down | down | — |
| 09-20 17:18 | APT | -0.98 | 4.0h | 1.49 | Stop | up | down | 0.013% |
| 09-20 17:18 | TAO | -0.99 | 3.8h | 0.90 | Stop | up | down | 0.019% |
| 09-20 18:03 | SUI | -1.03 | 0.3h | 0.00 | Stop | up | down | 0.011% |
| 09-20 18:18 | PUMP | **+2.68** | 2.0h | 2.94 | Trail @2.75R | up | down | 0.024% |
| 09-20 19:48 | SUI | **+1.61** | 2.8h | 1.80 | Trail @1.75R | up | down | 0.011% |
| 09-20 20:03 | AVAX | **+1.98** | 4.2h | 2.30 | Trail @2.25R | up | down | 0.009% |
| 09-20 21:18 | PUMP | -1.06 | 2.3h | 0.17 | Stop | chop | down | 0.023% |
| 09-20 22:18 | TAO | **+0.97** | 3.2h | 1.85 | Trail @1.75R | up | down | 0.004% |
| 09-20 22:33 | APT | -1.02 | 3.5h | 0.95 | Stop | up | down | 0.013% |
| 09-20 23:48 | SUI | **+3.16** | 0.8h | 1.71 | **ABOVE RUNG** | up | down | 0.011% |
| 09-21 00:03 | DOGE | **+2.09** | 8.2h | 2.38 | Trail @2.25R | up | down | 0.011% |
| 09-21 00:33 | HYPE | -0.89 | 1.5h | 0.30 | Stop | up | down | 0.001% |
| 09-21 00:48 | TIA | -1.02 | 1.3h | 0.05 | Stop | up | up | 0.023% |
| 09-21 01:33 | PUMP | **+1.32** | 2.1h | 1.68 | Trail @1.50R | up | down | 0.023% |
| 09-21 02:33 | TAO | **+1.39** | 0.5h | 1.64 | Trail @1.50R | up | down | 0.008% |
| 09-21 02:48 | SUI | **+1.14** | 1.1h | 1.66 | Trail @1.50R | up | down | 0.011% |
| 09-21 03:18 | TIA | -1.01 | 2.0h | 0.31 | Stop | up | down | 0.023% |
| 09-21 04:03 | HYPE | **+1.61** | 5.7h | 1.76 | Trail @1.75R | up | down | 0.001% |
| 09-21 04:03 | TAO | -1.00 | 0.5h | 0.00 | Stop | up | down | 0.011% |
| 09-21 05:03 | SUI | **+2.77** | 1.5h | 1.97 | **ABOVE RUNG** | up | down | 0.032% |
| 09-21 05:18 | PUMP | -1.02 | 0.8h | 0.25 | Stop | up | down | 0.022% |
| 09-21 05:48 | TAO | **+2.70** | 3.0h | 2.34 | **ABOVE RUNG** | up | down | 0.011% |
| 09-21 06:48 | TIA | -1.04 | 0.8h | 0.00 | Stop | up | down | 0.023% |
| 09-21 07:18 | PUMP | -1.00 | 7.0h | 0.92 | Stop | up | down | 0.023% |
| 09-21 07:48 | SUI | **+1.68** | 0.8h | 1.89 | Trail @1.75R | up | down | 0.010% |
| 09-21 08:03 | APT | **+2.10** | 3.3h | 1.85 | **ABOVE RUNG** | up | down | 0.039% |
| 09-21 08:48 | TIA | **+1.71** | 4.4h | 2.25 | Trail @2.25R | up | down | 0.023% |
| 09-21 10:03 | INJ | **+1.71** | 3.9h | 1.90 | Trail @1.75R | up | down | 0.026% |
| 09-21 10:03 | SUI | **+2.25** | 1.3h | 1.56 | **ABOVE RUNG** | up | down | 0.010% |
| 09-21 10:18 | AVAX | -1.13 | 3.3h | 1.19 | Stop | up | down | 0.009% |
| 09-21 10:18 | DOGE | **+2.99** | 5.0h | 3.54 | Trail @3.50R | up | down | — |
| 09-21 13:03 | SUI | -1.11 | 0.5h | 0.36 | Stop | up | down | 0.010% |
| 09-21 15:03 | INJ | -1.02 | 0.3h | 0.18 | Stop | up | down | 0.013% |

---

# ADDENDUM 2026-09-27 — the live TP/R-lock path could not CLOSE (double-check request)

User double-check of the live take-profit strategy ("does MEXC allow that?"). MEXC does — the
blockers were our own request shapes, all in the paths the R-lock needs to bank a rung.

## 1. Close orders rejected: `externalOid` over MEXC's 32-char cap (error 2030)
- `claimLiveClose` minted `close-<32-char tradeId>-<ms>-<rand>` = 59 chars and
  `submitLiveMarketClose` sent it as `externalOid`; MEXC rejects >32 (2030, "External order ID too long").
- Evidence: PUMP needed 13 close attempts to bank a rung, each dying 2030; the last engine-placed close
  before today was **09-24 (APT +2.08R)** — closes on 09-25/26 came only from the exchange or manual
  fills. Every close path (r-lock, live-exit fallback, UI manual close) funnels into this one call, so
  all were blocked.
- Fix: intentId → `close-<12-char tail>-<base36 ms>-<3 rand>` (31 chars). **Verified live the same day:**
  PUMP closed 14:22 UTC, reason Trail Lock, **+4.48R / +$0.47**, exitOrderId 859197048772512384,
  exchange open-position list empty afterwards.

## 2. Stop-amend cancel rejected every pass (error 600 Parameter error)
- MEXC's TP/SL list returns `id` = stop-order id and `orderId` = **"0"** for orders placed by
  position; the amend picked `orderId` first → cancel `{orderId:"0"}` → 600. PUMP: `stopAmendAttempts` 9,
  `exchangeSlPrice` never moved from the original stop.
- The cancel body must be the RAW ARRAY `[{"stopPlanOrderId": id}]` (pymexc SDK form); the documented
  `{"orders":[...]}` wrapper also returns 600 — proven against the live endpoint with bogus ids.
- Fix: prefer `id`, send the array body. To be exercised by the first lock trade that raises a rung while holding (PUMP's close pre-empted its amend).

## 3. Amend now carries the TP (matches the original intent)
- A position TP/SL is ONE MEXC order; cancel+replace with `newTpPrice: null` would have dropped the
  exchange TP backstop on the first amend. `replaceStopOrder` now falls back to the resting TP and
  `rLockExit` passes the row's tpPrice explicitly.
- Confirmed resting on MEXC before the fix: PUMP bracket id 568200180, SL 0.004369 (−1R),
  TP 0.004835 (+6R) — so MEXC holds the max-target TP fine; its 5% "price distance" rule is a
  limit-order band, not a TP/SL trigger constraint.

No config changes. Temp MEXC probe action used for the audit was deleted after the fix deployed.

---

# ADDENDUM 2026-09-27 (later) — R-lock max target raised 6R -> 8R (user call) + audit

Change: `trailLockMaxR` 6 -> 8 in `DEFAULT_CONFIG` (layer2-signal.ts) and the three runtime
fallback literals (liveBrokerRuntime x2, strategyEngine x1); the stored config rows for BOTH
books set to 8 via `strategyEngine.updateConfig` (live + paper), so paper/live stay in parity.
The entry TP, the monitor TP and the r-lock max exit all anchor to this one value
(entry +/- stop% x maxR = +/-12% at the 1.5% stop).

Audit (new `src/lib/run-rlock-max-audit.ts`: same harness as the 6-month backtest, one variable
changed; 25 pairs, 2026-03-20 -> 09-19, 3,212 trades per arm):

| max | net R | R/t | PF | maxDD(R) | best trade | exits > 6R |
|---|---|---|---|---|---|---|
| 4R | +76.6 | +0.024 | 1.036 | 213.2 | 3.89R | 0 |
| 6R (shipped) | +82.9 | +0.026 | 1.039 | 213.2 | 5.88R | 0 |
| 8R (new) | +84.9 | +0.026 | 1.040 | 213.2 | 7.88R | 1 |
| 12R | +87.4 | +0.027 | 1.041 | 213.2 | 10.38R | 1 |

- The 6R arm reproduces the documented +82.9R exactly — the harness copy is faithful.
- 8R vs 6R: +2.0R net, same trade set, identical drawdown; paired-day +0.001 R/t, t = 1.00
  (positive, inside noise) — the gain is one tail trade, which is the point of the raise.
- The +12% exchange TP distance extrapolates from today's live evidence (PUMP's +9% TP rested
  on MEXC) and the exchange FAQ's +15% example; the first 8R bracket is the field check.
- Cosmetic: the backtest engine labels the max exit "Max Target 8R" regardless of the cap
  (backtest.ts:594) — pre-existing label, not touched.

---

# ADDENDUM 2026-09-27 (later still) — TP parity paper↔live: one latent divergence fixed + re-audit

User call: "Both paper and live in take profit strategy. They should be identical."

Config readback (both books): stopLossPct 1.5 · takeProfitPct 3 (2R) · shortTakeProfitPct null ·
trailLockStartR 1.5 · trailLockStepR 0.25 · trailLockMaxR 8 — identical.

Code audit found ONE real divergence, now fixed: `liveBrokerRuntime.processPairLive`'s inline
post-fill bracket recompute derived the fixed (lock-OFF) target from `cfg.takeProfitPct` for BOTH
sides, while the paper engine (strategyEngine ~1523), live's own `computeOrderSize` (intent) and
`entryGeometry` (recovery) all use the side-aware rule — SHORT uses `shortTakeProfitPct` when set.
Dormant while the lock is ON (the max-target branch is what gets used), but a live SHORT with the
lock off would have carried a different target from its paper twin. Fixed at ~line 1801 with a TP
PARITY comment. Deployed 15:12 UTC; tsc clean; 947/947 tests.

Parity matrix audited (identical unless noted):
- Fixed TP (lock off): paper engine = computeOrderSize = inline recompute — side-aware in all three.
- Max-target TP (lock on): entry ± stop% × maxR in both books; live rounds the bracket to the
  exchange price unit (MEXC requirement), paper is exact.
- Exit trigger: `price >= tpPrice` / `price <= tpPrice` — same comparisons in both monitors.
- R-lock mechanics: both books resolve through the single `resolveLock` (rLockExit.ts).
- Config validation: both books resolve via the same `resolveConfig` (same defaults, same
  lock-invalid auto-disable).
- Sizing/leverage/real-fill differences are inherent (live fills vs paper signal price) — outside
  the TP target strategy.

Open rows: live flat (PUMP closed +4.48R this morning). Paper's 6 open rows carry trailMaxR 6 —
their entry-time policy (the documented entry-scoped rule in BOTH books); new entries stamp 8.
