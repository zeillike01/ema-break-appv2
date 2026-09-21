# Live Book Journal — Current Positions Only

**Book:** live (MEXC USDT-M perpetuals) — **current `liveTrades` table only** (purged archive excluded)
**Span:** 2026-09-19 17:03 → 2026-09-20 01:33 UTC (a single ~8.5-hour session slice)
**Sample:** 13 closed trades, 7 coins
**Verdict:** the current slice is net negative. It reached +$0.22 in the first 45 minutes and gave all of it back.

> Caveat up front: 13 trades in one session is a **small sample** — treat the direction as indicative, not proof. Every row is verified from the live ledger.

---

## 0. Headline numbers

| Metric | Value |
|---|---|
| Closed trades | 13 (all **LONG**, all at **33x**) |
| Wins / win rate | 4 / **30.8%** |
| Break-even win rate required at 2R | 35.3% → **4.5 pts short** |
| Total R | **−1.52R** |
| Net P&L | **−$0.31** |
| Fees paid | $0.108 (**35%** of the gross loss) |
| Peak equity reached | **+$0.22** (hit within the first 45 min) |
| Max drawdown | **−$0.53** |
| Ended at | **−$0.31** |
| Exits the bot could not classify | **8 of 13 (62%)** |

---

## 1. The bot could not classify 8 of its 13 exits — including 3 of the 4 winners

**What happened:** 8 of the 13 rows read `"Closed on exchange (manual / TP-SL / liquidation)"`. The engine never reconciled the exchange fill against its own SL/TP bracket prices, so it cannot say whether a position ended at the stop, at the target, by liquidation, or by hand.

**Evidence — which exits are unattributed:**

| Trade | R | Recorded reason |
|---|---|---|
| TAO 17:03 | −1.00 | Closed on exchange *(unattributed)* |
| TIA 17:03 | −1.02 | Closed on exchange *(unattributed)* |
| **SUI 17:03** | **+2.00** | Closed on exchange *(unattributed)* |
| **INJ 17:03** | **+1.95** | Closed on exchange *(unattributed)* |
| AVAX 17:03 | −1.11 | Closed on exchange *(unattributed)* |
| DOGE 18:03 | −1.02 | Stop Loss ✓ |
| **PUMP 18:48** | **+1.99** | Closed on exchange *(unattributed)* |
| AVAX 19:48 | −1.02 | Stop Loss ✓ |
| TIA 20:48 | −1.02 | Closed on exchange *(unattributed)* |
| AVAX 21:33 | +2.00 | Take Profit ✓ |
| TIA 22:48 | −1.22 | Closed on exchange *(unattributed)* |
| PUMP 01:03 | −1.02 | Stop Loss ✓ |
| AVAX 01:33 | −1.02 | Stop Loss ✓ |

Only **5 of 13** exits are properly attributed. **3 of the 4 wins** were never confirmed as target hits — the bot doesn't know its own winners. Because 62% of the current book is unattributed, the ledger cannot self-diagnose: you can't ask it "did liquidation fire?" and get an answer.

---

## 2. Churn — 9 of 13 trades were re-entries into the same three coins

**What happened:** AVAX, TIA and PUMP were entered repeatedly across the 8.5 hours, including immediately after being stopped. Nine of the thirteen rows are repeat pairs.

**Evidence:**

| Coin | Trades | Sequence | Net R |
|---|---|---|---|
| **TIA** | 3 | −1.02 → −1.02 → −1.22 | **−3.26R** |
| **AVAX** | 4 | −1.11 → −1.02 → +2.00 → −1.02 | **−1.15R** |
| PUMP | 2 | +1.99 → −1.02 | +0.97R |

**Straight-after-stop re-entries (1.2–1.7h):**
- AVAX stopped 18:33 → re-entered 19:48 (1.2h) → stopped → re-entered 21:33 (1.5h)
- TIA stopped 19:03 → re-entered 20:48 (1.7h) → stopped → re-entered 22:48 (1.2h)

TIA alone is **−3.26R** — more than twice the current book's entire net loss. Two-thirds of the book's trades were spent re-testing the same two pairs that had just failed.

---

## 3. Stops slipped past −1R twice

**What happened:** Two stops filled worse than the planned 1R loss: **AVAX −1.11R** (17:03) and **TIA −1.22R** (22:48). In a fast candle the market-order stop fills past its price; the extra 0.11R and 0.22R are real money on a book risking 1.5% of equity per trade.

**Combined slippage cost across the slice: −0.33R** — roughly 22% of the entire net loss, caused by two fills.

Note the AVAX 17:03 row also had the widest spread of the entry set (0.0411%) and an entry sitting **0.06% from a swing level** — i.e. entered straight into resistance — and it produced the book's worst non-TIA loss.

---

## 4. Five one-hour stop-outs — nearly 40% of the book, all losses

**What happened:** 5 of the 13 trades were stopped inside 60 minutes, and **all 5 lost**: TAO (0.5h), AVAX 19:48 (0.3h), TIA 20:48 (0.8h), PUMP 01:03 (0.5h), AVAX 01:33 (0.8h) = **−5.09R**. These are entries taken right on the signal bar, where the 1.5% stop sits inside immediate noise and the structure that triggered the entry never has time to form.

**Compare:** the 8 trades held ≥1 hour netted **+3.57R**; the 5 held <1 hour netted **−5.09R**. The entire loss of the current book is the sub-1-hour cohort.

---

## 5. All 13 trades were LONG — the short side has zero coverage

**What happened:** every current trade is a LONG. There is **not a single SHORT** in the current book, so the "Short Entry Rules" (break below EMA50 + lower high + 4H below EMA75) have no live evidence at all in this slice.

Worse, **12 of the 13 longs were taken while the 1h trend was DOWN** (only PUMP 18:48 had `htfTrend1h = up`), and that cohort cost **−3.51R**. The bot was buying into a falling 1h trend almost exclusively.

---

## 6. The regime flip — +1.78R while BTC trended up, −3.31R once BTC went to chop

**What happened:** the slice splits cleanly on BTC's trend at entry, and the outcome inverts:

| BTC trend at entry | Trades | Net R |
|---|---|---|
| **up** (17:03 → 18:48) | 7 | **+1.78R** |
| **chop** (19:48 → 01:33) | 6 | **−3.31R** |

Every trade after 18:48 was a long opened while BTC was chopping, and **all 6 chop-side trades except AVAX 21:33 lost**. The book's whole net loss comes from the second half of the session — the part where the macro trend disappeared.

This is the single most actionable pattern in the current book: the entries are fine while BTC has a direction and bleed when it doesn't.

---

## 7. Five positions opened on one signal bar

**What happened:** the 17:00 bar opened **5 positions simultaneously** (TAO, TIA, SUI, INJ, AVAX), reaching the 5-position cap in one shot.

| Trade | R |
|---|---|
| TAO | −1.00 |
| TIA | −1.02 |
| SUI | +2.00 |
| INJ | +1.95 |
| AVAX | −1.11 |
| **Net** | **+0.82R** |

This cluster actually netted **positive** — but it consumed the entire position budget on a single bar, which is exactly the correlated-risk structure that produced the −7.05R event in the purged archive. It worked this time; it isn't a controlled bet.

---

## 8. Round-trip equity — up +$0.22, ended −$0.31

| After trade | Cumulative P&L | Peak | Drawdown |
|---|---|---|---|
| TAO 17:03 | −$0.12 | $0.00 | −$0.12 |
| INJ 17:03 | +$0.22 | **+$0.22** | −$0.26 |
| DOGE 18:03 | −$0.08 | +$0.22 | −$0.30 |
| TIA 20:48 | −$0.10 | +$0.22 | −$0.32 |
| **AVAX 01:33** | **−$0.31** | +$0.22 | **−$0.53** |

The book was in profit for the first 45 minutes, then gave the entire gain back and closed −$0.31 — with the heaviest drawdown arriving in the chop half of the session.

---

## 9. Checked and exonerated (so you don't chase them)

- **Spread is not the discriminator.** The two widest-spread entries (TIA 0.0238–0.0264%) split one win and one loss; the tightest (AVAX 0.0102%) also split. Wide spread did not predict the stop-outs — AVAX's 0.0411% outlier was one row, not a pattern.
- **Volatility (ATR%) does not separate the outcomes either** — the biggest losers sat at both 0.72% and 2.15% ATR, and winners at 0.73% and 1.28%.
- **Fills are tight to the signal** — entry prices landed within a few basis points of the signal price across the slice.

---

## 10. Master list of current-book mistakes

| # | Mistake | Trades | Cost | Status |
|---|---|---|---|---|
| 1 | Exits unattributed — 3 of 4 winners unconfirmed | 8 (62%) | unmeasurable | **Open** |
| 2 | Churn / re-entry into the same pair after a stop | 9 of 13 | TIA −3.26R, AVAX −1.15R | **Open** |
| 3 | Stops slipped past −1R | 2 | −0.33R combined | Inherent (monitor) |
| 4 | One-hour stop-outs | 5 | −5.09R | **Open** |
| 5 | Long-only; 12 of 13 longs against the 1h downtrend | 13 | −3.51R on the downtrend cohort | **Open** |
| 6 | Longs taken while BTC chopped | 6 | −3.31R | **Open** |
| 7 | 5 positions opened on one bar (cap consumed) | 5 | +0.82R here, risky by construction | **Open** |
| 8 | Net negative, ended −$0.31 after peaking +$0.22 | 13 | −1.52R | **Open** |

---

## Appendix — full current-book ledger

| Entry (UTC) | Coin | Side | Lev | R | Hold | Exit reason | BTC | 1h | Spread |
|---|---|---|---|---|---|---|---|---|---|
| 09-19 17:03 | TAO | LONG | 33 | −1.00 | 0.5h | unattributed | up | down | 0.0111% |
| 09-19 17:03 | TIA | LONG | 33 | −1.02 | 2.0h | unattributed | up | down | 0.0238% |
| 09-19 17:03 | SUI | LONG | 33 | **+2.00** | 3.0h | unattributed | up | down | 0.0117% |
| 09-19 17:03 | INJ | LONG | 33 | **+1.95** | 1.8h | unattributed | up | down | 0.0264% |
| 09-19 17:03 | AVAX | LONG | 33 | −1.11 | 1.5h | unattributed | up | down | 0.0411% |
| 09-19 18:03 | DOGE | LONG | 33 | −1.02 | 2.3h | Stop Loss | up | down | 0.0111% |
| 09-19 18:48 | PUMP | LONG | 33 | **+1.99** | 5.0h | unattributed | up | up | 0.0241% |
| 09-19 19:48 | AVAX | LONG | 33 | −1.02 | 0.3h | Stop Loss | chop | down | 0.0103% |
| 09-19 20:48 | TIA | LONG | 33 | −1.02 | 0.8h | unattributed | chop | down | 0.0240% |
| 09-19 21:33 | AVAX | LONG | 33 | **+2.00** | 2.0h | Take Profit | chop | down | 0.0103% |
| 09-19 22:48 | TIA | LONG | 33 | −1.22 | 4.3h | unattributed | chop | down | 0.0238% |
| 09-20 01:03 | PUMP | LONG | 33 | −1.02 | 0.5h | Stop Loss | chop | down | 0.0238% |
| 09-20 01:33 | AVAX | LONG | 33 | −1.02 | 0.8h | Stop Loss | chop | down | 0.0102% |

---

## VERIFICATION — live ledger read-through (retrofitted 2026-09-21 per README standard)
- date / harness / window / universe: 2026-09-21 · `liveEngine:getLiveTradesRaw` direct read ·
  2026-09-19 17:03 → 09-20 01:33 UTC · 13 closed live rows
- parity anchors: n/a (ledger census, not a simulation) — counts cross-checked against
  `getLiveClosedStats` aggregate; every row's R recomputed from (entry, exit, SL) fields
- promotion bar: not applicable — descriptive session slice, no policy claim
- autopsy: n/a — the journal's claims are inventory + attribution, not a promoted change
- shipped state: no code change proposed by this journal
- checks: descriptive only
