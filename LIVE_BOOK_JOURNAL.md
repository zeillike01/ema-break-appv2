# Live Book Journal — Every Mistake in the Trade Record

**Book:** live (MEXC USDT-M perpetuals)
**Span:** 2026-09-08 → 2026-09-20
**Sample:** 58 closed trades across 20 coins (45 from the purged ledger + 13 current)
**Verdict:** the book is negative in every era it traded, including after the Sep-11 leverage fix.

---

## 0. Headline numbers

| Metric | Value |
|---|---|
| Closed trades | 58 |
| Wins / win rate | 12 / **21%** |
| Break-even win rate required (at the era's targets) | ~39.6% (1.67R) → 35.3% (2R) |
| Total R | **−28.49R** |
| Average R per trade | −0.49R |
| Net P&L | **−$2.70** |
| Peak equity reached | **+$0.05** (never in profit at any point) |
| Max drawdown | −$2.76 |
| Total fees paid | ~$0.29 (**11.1%** of gross loss) |
| Exits the bot could not classify | **35 of 58 (60%)** |

Win rate vs. break-even is the whole story: 21% against a bar of ~40%. Everything below is a distinct, evidenced reason the book got there.

---

## 1. Leverage set above the stop's safe ceiling → losses bigger than −1R

**What happened:** With leverage at 60x, the exchange's liquidation line sat ~0.67% from entry — *inside* the 1.5% stop. Price hit liquidation/forced close before the stop ever fired, so the loss was the whole margin, not the planned 1R.

**Evidence — 11 trades lost more than −1.05R:**

| Entry | Coin | Leverage | R | Recorded reason |
|---|---|---|---|---|
| 09-09 13:31 | AVAX | 60 | −1.09 | Closed on exchange |
| 09-09 15:01 | PYTH | 60 | −1.06 | Closed on exchange |
| 09-09 16:31 | PYTH | 60 | −1.10 | Closed on exchange |
| 09-09 22:01 | PENDLE | 60 | −1.15 | Closed on exchange |
| 09-09 22:01 | XRP | 60 | −1.15 | Closed on exchange |
| 09-10 01:31 | LINK | 60 | −1.15 | Closed on exchange |
| 09-11 02:16 | PENDLE | 60 | −1.15 | Closed on exchange |
| 09-11 05:01 | SEI | 60 | −1.16 | Closed on exchange |
| 09-11 06:46 | PUMP | 60 | −1.15 | Closed on exchange |
| 09-19 17:03 | AVAX | 33 | −1.11 | Closed on exchange |
| 09-19 22:48 | TIA | 33 | −1.22 | Closed on exchange |

9 of the 11 happened in the 60x era (before the Sep-11 clamp). **Status: partially fixed** — the broker now clamps leverage to 33x so liquidation sits *behind* the 1.5% stop. The 2 post-fix cases are stop slippage (see §9), not liquidation.

---

## 2. Mass entries on a single bar → correlated risk all stops at once

**What happened:** The engine opened every pair that cleared the gates on the same 15-minute bar, with no cap on how many positions a single signal bar can trigger. When that bar's move reversed, the whole cluster stopped together.

**Evidence — entries sharing one 15m bar:**

| Bar | Count | Combined R | Coins |
|---|---|---|---|
| **09-11 17:00** | **7** | **−7.05R** | ADA, AVAX, PENDLE, PYTH, RENDER, WIF, WLD |
| 09-19 17:00 | 5 | +0.81R | TAO, TIA, SUI, INJ, AVAX |
| 09-11 06:45 | 3 | −3.19R | ADA, PUMP, XRP |
| 09-09 04:30 | 2 | −2.05R | JASMY, SEI |
| 09-11 05:00 | 2 | −2.18R | SEI, TIA |

The 09-11 17:00 event is the single worst moment in the record: **7 positions, 7 losses, zero wins, −7.05R in about an hour** — a quarter of the book's total loss from one signal bar. It also **breached the 5-position cap** (7 opened at once).

---

## 3. Re-entering the same coin immediately after it stops out

**What happened:** Nothing prevented a coin that just stopped from being re-selected on the next signal bar with the same setup. The result is churn — paying the round trip again into the pair that just proved it wasn't working.

**Evidence — 16 re-entries within 24h of a stop**, including same-session repeats:

- AVAX stopped 09-19 18:33 → re-entered 19:48 (1.2h) → stopped → re-entered 21:33 (1.5h)
- TIA stopped 09-19 19:03 → re-entered 20:48 (1.7h) → stopped → re-entered 22:48 (1.2h)
- JASMY stopped 09-09 03:16 → re-entered 04:31 (1.2h)
- PYTH stopped 09-09 15:16 → re-entered 16:31 (1.2h)

**Worst offenders by repeat count:**

| Coin | Trades | Sum R | Sequence |
|---|---|---|---|
| AVAX | 7 | −4.27 | −1.1 −1.0 −1.0 −1.1 −1.0 **+2.0** −1.0 |
| TIA | 4 | −4.28 | −1.0 −1.0 −1.0 −1.2 |
| LINK | 4 | −4.21 | −1.0 −1.2 −1.0 −1.0 |
| PENDLE | 3 | −3.32 | −1.2 −1.2 −1.0 |
| XRP | 5 | −3.27 | +0.7 −0.8 −1.2 −1.0 −1.0 |
| ADA | 4 | −2.45 | −1.0 +0.6 −1.0 −1.0 |
| SEI | 2 | −2.18 | −1.0 −1.2 |
| JASMY | 2 | −2.04 | −1.0 −1.0 |

AVAX (7), TIA (4), LINK (4), PENDLE (3) alone account for **−16.1R** — more than half the book's total loss.

---

## 4. The bot cannot classify its own exits

**What happened:** 35 of 58 exits are stamped `"Closed on exchange (manual / TP-SL / liquidation)"`. The engine does not reconcile the exchange fill against its own SL/TP bracket prices, so it cannot tell whether a position ended at the stop, at the target, by liquidation, or by hand. Win/loss accounting is then inferred from price with no confirmation.

**Evidence:** 23 of the pre-fix trades and 12 of the 33x-era trades carry this label — including every winner that wasn't a clean bracket hit (RENDER +1.02, ARB +1.54, PYTH +1.93, SUI +2.00). Because 60% of the record is unattributed, **the ledger cannot self-diagnose** — you cannot ask it "how many times did liquidation fire?" and get an answer.

**Also in this bucket:** several partial/early exits that were never explained — RENDER SHORT −0.28R closed 31 min after entry at a price between entry and stop, XRP −0.78R, RENDER −0.86R, ADA +0.61R. No recorded reason for any of them.

---

## 5. A trade booked exactly 0.00R

**What happened:** WIF LONG, entered 09-09 05:01 at 0.2149, closed 09-09 13:31 at **0.2149 — the identical price** — after an 8.5-hour hold, with fees charged and P&L recorded as exactly $0.

**Why it's a mistake:** a position held 8.5 hours with an active stop and target cannot end at precisely its entry price. Either the fill reconciliation wrote the entry price into the exit field, or the close was booked without reading the real fill. Either way this row is not a real outcome and it corrupts the R statistics.

---

## 6. Effectively long-only — the short rules are effectively untested

**What happened:** Of 58 live trades, **57 were LONG and 1 was SHORT.**

**The single short:** RENDER, 09-11 04:16 — entered SHORT at 1.409 with the 1h trend **up** and BTC trend down, and was closed 31 minutes later at 1.415 for −0.28R, mid-range, for no recorded reason.

So the "Short Entry Rules" (break below EMA50 + lower high + 4H below EMA75) have one live sample on which they produced a counter-trend entry that was closed early. There is no live evidence the short side works.

---

## 7. Longs entered against the higher-timeframe context

The 4H EMA75 filter passed these trades, but the surrounding context was adverse. Every bucket is measured on R:

| Context | Trades | Avg R |
|---|---|---|
| **BTC in chop** at entry | 20 | **−0.71** (worst) |
| BTC trending up | 21 | −0.40 |
| BTC trending down | 17 | −0.34 |
| **Regime = trend-down** | 23 | **−0.71** (worst) |
| Regime = trend-up | 28 | −0.34 |
| **LONG against a 1h downtrend** | 34 | −0.47 |
| LONG with a 1h uptrend | 23 | −0.54 |
| Session **ldn-ny** | 4 | **−1.07** (small n) |
| Session asia | 25 | −0.41 |

Two clusters stand out: **20 longs opened while BTC was chopping (−0.71R avg)** and **23 longs opened in a trending-down regime (−0.71R avg)** — 43 of 58 trades, and the two worst buckets in the book. Both are times the strategy's trend-continuation premise does not hold.

---

## 8. Immediate stop-outs — entries that never had room to work

**What happened:** 14 trades were stopped in under an hour, averaging **−0.85R**. These are entries taken right on the breakout bar, so the 1.5% stop sat inside the immediate noise and the structure that triggered the entry never had a chance to form.

| Entry | Coin | Hold | R | Entry → Exit |
|---|---|---|---|---|
| 09-09 15:01 | PYTH | 16m | −1.06 | 0.05579 → 0.05481 |
| 09-09 15:16 | ONDO | 16m | −1.03 | 0.3705 → 0.364 |
| 09-19 19:48 | AVAX | 15m | −1.02 | 9.751 → 9.6019 |
| 09-09 21:31 | AVAX | 46m | −1.02 | 7.862 → 7.7417 |
| 09-20 01:03 | PUMP | 30m | −1.02 | 0.004209 → 0.0041446 |
| 09-20 01:33 | AVAX | 45m | −1.02 | 9.85 → 9.6993 |
| 09-19 20:48 | TIA | 45m | −1.02 | 0.4168 → 0.4104 |
| *(plus 7 more ≤1h)* | | | | |

Compare: trades held **≥1 hour averaged −0.38R**, those stopped **<1 hour averaged −0.85R** — more than double the damage.

---

## 9. Stops still slip past −1R even after the leverage fix

**What happened:** Even at the safe 33x, two stops filled worse than 1R: **AVAX −1.11R** (09-19 17:03) and **TIA −1.22R** (09-19 22:48). In a fast candle the market-order stop fills past its price; TIA alone leaked 22% beyond the planned loss on a book risking 1.5% of equity per trade.

---

## 10. The book lost in every era — fixing leverage did not fix the strategy

| Era | Trades | Win rate | Sum R | Net P&L |
|---|---|---|---|---|
| 50x (09-08 → 09-09) | 9 | 33% | −1.77 | −$0.15 |
| 60x (09-09 → 09-11 08:16) | 26 | 19% | −15.10 | −$1.23 |
| **33x post-fix (09-11 17:00 → 09-20)** | **23** | **17%** | **−11.62** | **−$1.32** |

This is the most important line in the journal. The Sep-11 clamp did exactly what it was designed to do — it removed the >1R losses — **and the book still lost −11.62R at a 17% win rate.** Leverage was never the root cause; the entry logic's live hit rate is roughly half of what the paper book achieves.

---

## 11. Checked and exonerated (so you don't chase them)

- **Entry slippage is not a problem.** Average |fill − signal price| = **0.041%**, and **zero** fills landed more than 0.3% from the signal price.
- **Spread does not separate winners from losers.** Outcome is flat across spread quartiles: −0.47R (lowest) → −0.48R (highest). Wide-spread pairs were not the leak.
- **Fees are small in absolute terms** ($0.0052 avg/trade) — but they are 11.1% of gross loss, and on a $5–9 notional some pairs sit near MEXC's minimum order size, which can floor out or round position sizes.

---

## 12. Master list of mistakes

| # | Mistake | Trades affected | Cost | Status |
|---|---|---|---|---|
| 1 | Leverage above the stop's safe ceiling → losses >1R | 11 | ~−1.5R extra | Fixed 09-11 (clamp 33x) |
| 2 | Mass same-bar entries, no per-bar cap | 20 | −7.05R on 09-11 alone | **Open** |
| 3 | Re-entry into a coin right after it stops | 16 events | −16.1R from 4 coins | **Open** |
| 4 | Bot cannot classify its own exits | 35 (60%) | unmeasurable | **Open** |
| 5 | Trade booked at exactly 0.00R (WIF) | 1 | bad row | **Open** |
| 6 | Long-only in practice; short side untested | 57 vs 1 | — | **Open** |
| 7 | Longs taken in BTC chop / trend-down regime | 43 | avg −0.71R | **Open** |
| 8 | Immediate stop-outs (<1h) | 14 | avg −0.85R | **Open** |
| 9 | Stop slippage past −1R at safe leverage | 2 | −0.11R, −0.22R | Inherent (monitor) |
| 10 | Negative expectancy in every era incl. post-fix | 58 | −28.49R / −$2.70 | **Open** |

---

## Appendix — full live ledger

| Entry (UTC) | Coin | Side | Lev | R | Hold | Flags |
|---|---|---|---|---|---|---|
| 09-08 23:31 | XRP | LONG | 50 | 0.69 | 14.0h | unattributed |
| 09-09 00:31 | ADA | LONG | 50 | -1.02 | 2.8h | — |
| 09-09 02:01 | JASMY | LONG | 50 | -1.01 | 1.3h | unattributed |
| 09-09 03:31 | LINK | LONG | 50 | -1.02 | 6.8h | — |
| 09-09 04:01 | ONDO | LONG | 50 | 0.71 | 9.5h | unattributed |
| 09-09 04:31 | JASMY | LONG | 50 | -1.03 | 6.8h | unattributed |
| 09-09 04:31 | SEI | LONG | 50 | -1.02 | 5.5h | — |
| 09-09 05:01 | PYTH | LONG | 50 | 1.93 | 8.3h | unattributed |
| 09-09 05:01 | WIF | LONG | 50 | 0.00 | 8.5h | zero-R, unattributed |
| 09-09 13:31 | AVAX | LONG | 60 | -1.09 | 1.8h | >1R loss, unattributed |
| 09-09 15:01 | PYTH | LONG | 60 | -1.06 | 0.3h | >1R loss, quick stop, unattributed |
| 09-09 15:16 | ONDO | LONG | 60 | -1.03 | 0.3h | quick stop, unattributed |
| 09-09 16:31 | PYTH | LONG | 60 | -1.10 | 2.8h | >1R loss, unattributed |
| 09-09 17:16 | RENDER | LONG | 60 | 1.02 | 1.5h | unattributed |
| 09-09 18:46 | XRP | LONG | 60 | -0.78 | 1.3h | unattributed |
| 09-09 20:01 | RENDER | LONG | 60 | -0.86 | 1.8h | unattributed |
| 09-09 21:31 | AVAX | LONG | 60 | -1.02 | 0.8h | quick stop |
| 09-09 22:01 | PENDLE | LONG | 60 | -1.15 | 2.5h | >1R loss, unattributed |
| 09-09 22:01 | XRP | LONG | 60 | -1.15 | 11.8h | >1R loss, unattributed |
| 09-10 01:31 | LINK | LONG | 60 | -1.15 | 11.5h | >1R loss, unattributed |
| 09-11 01:31 | DOT | LONG | 60 | 1.50 | 3.5h | — |
| 09-11 02:16 | PENDLE | LONG | 60 | -1.15 | 9.0h | >1R loss, unattributed |
| 09-11 03:46 | ARB | LONG | 60 | 1.54 | 1.0h | unattributed |
| 09-11 03:46 | ONDO | LONG | 60 | 1.50 | 9.0h | — |
| 09-11 04:01 | INJ | LONG | 60 | -1.02 | 5.8h | — |
| 09-11 04:16 | ADA | LONG | 60 | 0.61 | 0.3h | quick stop, unattributed |
| 09-11 04:16 | RENDER | SHORT | 60 | -0.28 | 0.5h | quick stop, unattributed |
| 09-11 04:46 | SUI | LONG | 60 | -1.01 | 5.0h | unattributed |
| 09-11 05:01 | SEI | LONG | 60 | -1.16 | 5.8h | >1R loss, unattributed |
| 09-11 05:01 | TIA | LONG | 60 | -1.02 | 4.8h | — |
| 09-11 05:16 | LINK | LONG | 60 | -1.02 | 5.8h | — |
| 09-11 06:46 | ADA | LONG | 60 | -1.02 | 3.0h | — |
| 09-11 06:46 | PUMP | LONG | 60 | -1.15 | 1.3h | >1R loss, unattributed |
| 09-11 06:46 | XRP | LONG | 60 | -1.02 | 4.3h | — |
| 09-11 08:16 | DOT | LONG | 60 | -1.02 | 1.5h | — |
| 09-11 17:01 | ADA | LONG | 33 | -1.02 | 1.0h | — |
| 09-11 17:01 | AVAX | LONG | 33 | -1.02 | 1.3h | — |
| 09-11 17:01 | PENDLE | LONG | 33 | -1.02 | 1.3h | — |
| 09-11 17:01 | PYTH | LONG | 33 | -1.02 | 0.8h | quick stop |
| 09-11 17:01 | RENDER | LONG | 33 | -0.98 | 0.8h | quick stop, unattributed |
| 09-11 17:01 | WIF | LONG | 33 | -0.99 | 0.8h | quick stop, unattributed |
| 09-11 17:01 | WLD | LONG | 33 | -1.00 | 1.0h | unattributed |
| 09-11 17:16 | LINK | LONG | 33 | -1.02 | 1.8h | — |
| 09-11 17:16 | XRP | LONG | 33 | -1.01 | 1.0h | unattributed |
| 09-11 17:31 | ONDO | LONG | 33 | -1.02 | 0.8h | quick stop |
| 09-19 17:03 | TAO | LONG | 33 | -1.00 | 0.5h | quick stop, unattributed |
| 09-19 17:03 | TIA | LONG | 33 | -1.02 | 2.0h | unattributed |
| 09-19 17:03 | SUI | LONG | 33 | 2.00 | 3.0h | unattributed |
| 09-19 17:03 | INJ | LONG | 33 | 1.95 | 1.8h | unattributed |
| 09-19 17:03 | AVAX | LONG | 33 | -1.11 | 1.5h | >1R loss, unattributed |
| 09-19 18:03 | DOGE | LONG | 33 | -1.02 | 2.3h | — |
| 09-19 18:48 | PUMP | LONG | 33 | 1.99 | 5.0h | unattributed |
| 09-19 19:48 | AVAX | LONG | 33 | -1.02 | 0.3h | quick stop |
| 09-19 20:48 | TIA | LONG | 33 | -1.02 | 0.8h | quick stop, unattributed |
| 09-19 21:33 | AVAX | LONG | 33 | 2.00 | 2.0h | — |
| 09-19 22:48 | TIA | LONG | 33 | -1.22 | 4.3h | >1R loss, unattributed |
| 09-20 01:03 | PUMP | LONG | 33 | -1.02 | 0.5h | quick stop |
| 09-20 01:33 | AVAX | LONG | 33 | -1.02 | 0.8h | quick stop |
