# TRADE MINING JOURNAL — every trade in the managed deployment

**Mined 2026-10-05 · deployment `tacit-cow-15` (the one the app talks to) · every book, every stored field**

**Reproduce:** `bun run lab:mining` — reads the deployment over HTTP, writes nothing to it.

| Artifact | What it holds |
|---|---|
| `data/lab/mining/trades-2026-10-05.json` | **730 rows × all 85 columns**, plus the deployment's own breakdowns |
| `data/lab/trade-mining.json` | the mined report: headline, 17 cohorts, stability split, per-trade ledger with derived fields |

**Window:** 2026-09-13 23:31 → 2026-10-05 20:18 UTC (21.97 days, 24.63 trades/day).
**Books in the dump:** layer2 **541** (540 closed + 1 open) · live **143** · proxy **40** · aplus **6** · sides LONG 684 / SHORT 46.

Cross-check: the deployment's own `perBook.layer2.summary` says `closed 540 · winRate 47.2 · totalPnl $179.85 · profitFactor $1.16`; the miner reproduces `540 / 47.22 / $179.85 / 1.16` from the raw rows. The two independent paths agree, so the tables below are computed from the same book the engine scored.

---

## 0. Headline — the primary book (layer2, 540 closed)

| Metric | Value |
|---|---|
| Closed / open | **540 / 1** |
| Win rate | **47.22%** |
| Net (R) | **+141.39R** |
| Net (dollars) | **+$179.85** |
| Fees paid | **$146.07** — **81% of net dollars** |
| Funding | $1.42 |
| R per trade | **+0.26** |
| Avg win / avg loss | +1.69R / −1.02R |
| Profit factor | **1.49R** · 1.16$ |
| Max drawdown | **41.38R** |
| Stops | 52.78% of closes |
| Reached the 1.5R arming rung | 30.56% |
| Longest win / loss streak | 21 / 13 |
| Dollars per R | $1.27 |
| Median hold | 2.41h (p90 9.82h) |

**Two sentences.** The book makes money in R and much less in dollars, because fees are four-fifths of the net. And the whole question of whether it works is still the same one event: did price travel 1.5R in our favour before the stop.

### The other books in the same dump

| Book | closed | WR | net R | net $ | fees $ | R/trade | maxDD | stops% | armed% |
|---|---|---|---|---|---|---|---|---|---|
| **layer2** (primary) | 540 | 47.22% | **+141.39** | +$179.85 | $146.07 | +0.26 | 41.38R | 52.78 | 30.56 |
| live | 143 | 34.97% | **−9.33** | −$1.78 | $1.45 | −0.07 | 32.81R | 62.24 | 25.87 |
| proxy | 40 | 40.00% | +6.11 | +$3.17 | $4.17 | +0.15 | 8.37R | 60.00 | 0.00 |
| aplus | 6 | 50.00% | +1.23 | +$1.08 | $0.73 | +0.20 | 2.04R | 50.00 | 50.00 |

The live book is **still in the database** (143 closed rows) even though `src/convex/mining.ts`'s header says the live tables were dropped — the header is stale; those rows were mined like everything else. Its 34.97% win rate and −9.33R are the only other sample of real-size size; the proxy book proves the fees point all by itself ($4.17 of fees on +6.11R of gross edge).

---

## 1. What actually decides the book

Exit labels are reconciled from the fill against the row's own bracket (the `journal-live-book.ts` rule: a fill within ±0.5% of a level *is* that level). **All 540 closes classified, zero unlabelled.**

| Exit | n | share | net R | R/trade |
|---|---|---|---|---|
| Stop | 285 | 52.8% | **−290.63** | −1.02 |
| Trail (r-lock) | 164 | 30.4% | **+277.28** | +1.69 |
| TP | 90 | 16.7% | **+153.00** | +1.70 |
| ABOVE RUNG | 1 | 0.2% | +1.73 | +1.73 |

The R-lock plus the fixed target carry the book: **+430.28R of gross wins carrying −290.63R of stops.**

| Arming cohort (peak ≥ 1.5R) | n | WR | net R | R/trade |
|---|---|---|---|---|
| **armed** | 165 | **100.0%** | **+279.01** | +1.69 |
| **never armed** | 375 | **24.0%** | **−137.63** | −0.37 |

Every armed trade won. Every real loss in the book lives in the never-armed cohort. Nothing else in this journal changes that sentence.

---

## 2. The recent break — the finding of this mining run

Split at **2026-09-27 16:00 UTC** (first two thirds vs last third by entry time):

| | n | WR | net R | net $ | fees $ | PF (R) | stops% | armed% | maxDD |
|---|---|---|---|---|---|---|---|---|---|
| **First 460** | 460 | **51.09%** | **+168.95** | +$322.88 | $121.13 | **1.74** | 48.91 | 31.52 | 18.59R |
| **Last 80** | 80 | **25.00%** | **−27.56** | **−$143.03** | $24.94 | **0.55** | **75.00** | 25.00 | 31.89R |

The last 80 trades give back most of the R and **all** of the dollars, and they are where the drawdown lives (31.89R of the book's 41.38R max). Note the dollar asymmetry: −27.56R cost $143.03 while +168.95R earned $322.88 — **$5.19 per R lost vs $1.91 per R won**, because position size grew with the balance while the losing streak arrived. This is a size-trajectory effect, not (yet) proof the edge is gone — but it is the only live deterioration in the data and it belongs at the top of the next review.

---

## 3. Cohorts (layer2 closed, R-based)

| Session | n | WR | net R | R/t |
|---|---|---|---|---|
| asia | 147 | 48.30% | +44.78 | +0.30 |
| london | 131 | 51.15% | +47.89 | +0.37 |
| ny | 116 | 47.41% | +32.43 | +0.28 |
| ldn-ny | 108 | 41.67% | +10.14 | +0.09 |
| late | 38 | 44.74% | +6.14 | +0.16 |

| BTC trend at entry | n | WR | net R | R/t | | Weekday | n | WR | net R | R/t |
|---|---|---|---|---|---|---|---|---|---|---|
| up | 309 | 44.66% | +59.13 | +0.19 | | Mon | 130 | 48.46% | +44.64 | +0.34 |
| chop | 160 | 53.75% | **+72.18** | **+0.45** | | Fri | 112 | 54.46% | +46.89 | +0.42 |
| down | 60 | 46.67% | +12.58 | +0.21 | | Sun | 84 | 41.67% | +10.59 | +0.13 |
| | | | | | | Tue | 83 | 44.58% | +11.22 | +0.14 |
| | | | | | | Thu | 70 | 54.29% | +32.58 | +0.47 |
| | | | | | | Sat | 37 | 37.84% | +1.55 | +0.04 |
| | | | | | | Wed | 24 | 29.17% | **−6.07** | **−0.25** |

| Duration bucket | n | WR | net R | R/t | | ATR at entry | n | WR | net R | R/t |
|---|---|---|---|---|---|---|---|---|---|---|
| slow | 169 | 57.40% | +92.67 | **+0.55** | | >1% | 223 | 41.70% | +32.00 | +0.14 |
| medium | 244 | 48.77% | +72.12 | +0.30 | | 0.6–1% | 221 | 53.85% | +92.20 | +0.42 |
| fast | 127 | **30.71%** | **−23.40** | **−0.18** | | 0.3–0.6% | 81 | 48.15% | +21.41 | +0.26 |
| | | | | | | <0.3% | 15 | 26.67% | −4.22 | −0.28 |

| Funding at entry | n | WR | net R | R/t | | Entry score (own side) | n | WR | net R | R/t |
|---|---|---|---|---|---|---|---|---|---|---|
| neutral | 461 | 49.02% | +140.99 | +0.31 | | 20+ | 476 | 48.11% | +135.78 | +0.29 |
| negative | 43 | 39.53% | +5.78 | +0.13 | | 10–20 | 64 | 40.63% | +5.61 | +0.09 |
| high >0.0002 | 36 | **33.33%** | **−5.39** | **−0.15** | | <10 | — | — | — | — |

| Spread at entry | n | WR | net R | R/t | | HTF 1h trend | n | WR | net R | R/t |
|---|---|---|---|---|---|---|---|---|---|---|
| <0.02% | 344 | 47.38% | +87.81 | +0.26 | | down | 452 | 47.79% | +122.95 | +0.27 |
| 0.02–0.05% | 168 | 47.02% | +46.86 | +0.28 | | up | 79 | 48.10% | +24.16 | +0.31 |
| 0.05–0.1% | 26 | 46.15% | +5.90 | +0.23 | | | | | |
| >0.1% | 2 | 50.00% | +0.83 | +0.41 | | | | | |

Regime (4h, stored): trend-up 427 / +118.71R, chop 61 / +22.72R, trend-down 44 / +8.11R.
Entry delay: **all 540 rows filled 0–5 minutes after the signal** (median 3.1 min) — the timing defect class is absent from this window.

Volatility (deployment's own bucket, dollars): layer2 high>0.8 **n=327 / +$87.41**; mid 0.4–0.8 **n=184 / +$131.95**; low<0.4 **n=30 / −$39.48**.

---

## 4. Excursion order — the strongest *shape* in the data (with a caveat)

Only 245 of 540 rows carry `timeToMfe`/`timeToMae` (see §6), and that subsample splits hard:

| Excursion order | n | WR | net R | R/t |
|---|---|---|---|---|
| **MAE-first (price went against us, then our way)** | 102 | **83.33%** | **+127.33** | +1.25 |
| **MFE-first (price went our way, then reversed)** | 123 | **3.25%** | **−114.69** | −0.93 |
| same-bar | 20 | 5.00% | −17.71 | −0.89 |

**Caveat, stated up front:** this is partly mechanical — a trade that stops out after running up *must* have MFE first, and one that recovers after dipping *must* have MAE first. It is therefore **not** a standalone predictor, and it must not be quoted as one. What it *does* establish is that the engine's losers are overwhelmingly "entered, went our way briefly, then reversed" — i.e. **the entries that fail are the ones that get an early favourable move and cannot hold it**, not the ones that never move. That distinction is testable (see §9).

---

## 5. The give-back cohort (defect class, not noise)

**38 closed rows reached ≥ +1.0R and still exited at the stop (−1.02R)** — median peak **1.23R**. If those 38 rows had exited at +1.00R instead: `38 × (1.00 + 1.02) ≈ +76.8R`, which is 54% of the book's entire +141.39R net.

The engine's lock does not arm until 1.5R, so all 38 slid from ≥+1R to −1R untouched. This is the same defect the live book's journal measured (its "gave back" cohort); it is now quantified on the paper book at 38 rows over 22 days.

---

## 6. Data quality — what is recorded and what is not

| Field | Coverage (of 540) | Note |
|---|---|---|
| volPct, fundingRate, spreadPct, atrPctAtEntry, totalFeesUsd, leverage, sizeCoin, session, regime, btcTrendAtEntry, mfeR (506) | ~100% | usable |
| `mfeCaptureRatio` | layer2 502/540 (683 rows in the whole dump) | usable on every book |
| `maeR` | 249 | MFE-only analysis is possible, MAE-based is thin |
| `timeToMfe` / `timeToMae` | 245 | §4's sample |
| `entrySlippageBps` / `fundingCostUsd` | 249 | median entry slippage **0 bps** |
| `ubiAtDecision` | 170 | partial |
| `d1StochK` | 39 | too thin to cohort |
| `volRatioAtEntry`, `pairVsBtc1h`, `rollingWr20`, `consecutiveStreak`, `openInterestDelta` | **0** | **not recorded on paper rows** — this is why the deployment's own `byVolRatio` bucket is empty; any vol-ratio cohort must be read from the live book or back-filled |

**9 rows (of 730) have `realizedR > trailPeakR + 0.05`** — the paper-book form of the live journal's ABOVE RUNG anomaly: APT +1.73R (peak 1.64), SUI +3.16R (peak 1.71), SUI +2.77R (peak 1.97), TAO +2.70R (peak 2.34), APT +2.10R, SUI +2.25R, SUI +2.41R, TIA +2.66R, TAO +1.41R. Fills above the recorded lock mean the peak tracker under-records on those rows; none of them is a loss, so the book's R is if anything understated.

---

## 7. Costs and holding

* **Fees $146.07 against +$179.85 net** — fees are **81%** of the result; median $0.29 per closed trade, max $0.43.
* Funding $1.42 total; entry slippage median **0 bps** (n=249) — the execution path is not the problem.
* Median hold **2.41h**, p90 **9.82h**; the "fast" duration bucket (< the engine's own fast cut) is the only clearly negative one (WR 30.71%, −23.40R).

---

## 8. Sides and coins

**LONG 509 / +138.09R (WR 47.54%) · SHORT 31 / +3.30R (WR 41.94%).** The short side is neither a drag nor a proven edge on this sample.

Most-traded coins (n≥10, 22 of 35 coins):

| Coin | n | WR | net R | R/t | | Coin | n | WR | net R | R/t |
|---|---|---|---|---|---|---|---|---|---|---|
| TAO | 41 | 46.34% | +8.45 | +0.21 | | ONDO | 12 | 41.67% | +0.82 | +0.07 |
| SUI | 40 | 55.00% | +20.71 | +0.52 | | HYPE | 12 | 66.67% | +8.92 | +0.74 |
| APT | 38 | 39.47% | −0.58 | −0.02 | | PONS | 11 | 27.27% | −3.21 | −0.29 |
| PUMP | 36 | 58.33% | **+22.73** | +0.63 | | PYTH | 11 | 54.55% | +5.99 | +0.54 |
| INJ | 35 | 37.14% | −1.84 | −0.05 | | PENDLE | 11 | 54.55% | +4.82 | +0.44 |
| TIA | 34 | 47.06% | +8.77 | +0.26 | | SEI | 13 | 38.46% | +0.77 | +0.06 |
| AVAX | 32 | 46.88% | +7.82 | +0.24 | | DOT | 19 | 31.58% | −3.33 | −0.18 |
| DOGE | 23 | 52.17% | +10.99 | +0.48 | | WIF | 20 | 50.00% | +7.90 | +0.40 |

Top individual trades: ARB +3.91R (+$16.09), DOGE +3.17R, DOGE +3.13R, PYTH +3.10R, PUMP +2.98R (+$12.16), TAO +2.95R — every one of them a **Trail** exit, i.e. the r-lock, not a fixed target.
Worst rows are all SHORT stops at −1.02R (TESLA, USOIL, AVAX, WLD, WIF, ADA, XAU …). The whole short side closed **31 rows: 13 wins / 18 losses, +3.30R net** (46 closed SHORT rows exist across every book in the dump) — it neither gave nor cost much on this sample.

---

## 9. What this mining says to test next (falsifiable, in priority order)

1. **A ≥+1R break-even/ratchet arm.** The give-back cohort is 38 rows / ~+76.8R at stake over 22 days. Test: arm a 1.0R lock (instead of 1.5R) on a fresh window and measure the trade-off — the same experiment the live journal's "gave back" finding implies. This is the highest-value single change the data supports.
2. **The last-80 degradation.** 25% WR / −27.56R / 75% stops is either regime (BTC trend/market-wide) or edge decay. Test by comparing the same 80-trade window against the shipped signal on matched days, and re-run this miner weekly so the split is watched rather than discovered.
3. **Position size vs losing streak.** $5.19/R lost against $1.91/R won. Test: cap the size escalation, or flat-size the book, and compare dollar drawdown — R-based stats will not show this defect.
4. **Fast-duration cohort (n=127, WR 30.71%, −23.40R).** Test a minimum-hold or a "don't stop out inside the first N minutes" rule; check whether the losers are simply entered into noise.
5. **Funding > 0.0002 cohort (n=36, WR 33.33%, −5.39R).** Too small to act on, cheap to monitor.

**Limitations.** 21.97 days and 540 trades in one regime family (309 entries with BTC up, 427 trend-up); paper fills, so §7's cost realism depends on the modelled fee/slippage only; `maeR`/excursion fields cover under half the rows; §4 is confounded as described; and the last third of the window is the weakest sample in every table here, which is exactly why it is called out rather than averaged away.

*Source: `bun run lab:mining` → `data/lab/mining/trades-2026-10-05.json` + `data/lab/trade-mining.json`. Numbers in this journal are copied from that run; nothing here is estimated.*
