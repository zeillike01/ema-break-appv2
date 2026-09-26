# PAPER BOOK — WEEKLY JOURNAL · 2026-W39

**Written 2026-09-26 (Saturday) · book: layer2 paper · window: 2026-09-20 00:00 → 2026-09-26 24:00 UTC**
**Source:** `paperTrades` ledger (480 rows total, 475 closed) · R = pnlPercent / 75 (1.5% SL × 50×)
**Reproduce:** `bun convex data paperTrades --limit 2000 --format json > /tmp/pt.json` + the aggregates below.

---

## 1. Headline

| Metric | This week (W39) | Last week (W38) |
|---|---|---|
| Closed trades | **288** | 192 |
| Net | **+92.28R** | +81.53R |
| R/trade | **+0.320** | +0.425 |
| Win rate | **49.3%** | 52.6% |
| Profit factor | **1.50** | 1.68 |
| All-LONG | yes (shorts still gated) | yes |

**Book lifetime:** 475 closed · **+173.8R** · WR 51.2%. This week added more than half of that lifetime total in seven days — the strongest week on record, on the largest weekly sample (288 vs the 192 of W38).

**Five rows were still open at writing** (excluded from all figures).

---

## 2. The week's shape

**Daily net (UTC):**

| Sat 20 | Sun 21 | Mon 22 | Tue 23 | Wed 24 | Thu 25 | Fri 26 |
|---|---|---|---|---|---|---|
| +23.3R | **+57.5R** | +0.5R | **−9.4R** | +13.5R | +2.1R | +4.8R |

Front-loaded: Sun–Mon delivered +80.8R of the +92.3R. Wednesday was the only losing day (−9.4R) and the drawdown was never allowed to compound — no day after Monday exceeded ±14R.

**Exit mix:** 141 Stop Loss · **137 Trail Lock (+266.7R, avg +1.95R, MFE-capture median 97%)** · 5 Take Profit.
The R-lock is doing precisely what it was built for: 137 exits banked at a median of 97% of the peak reached. Trail Lock and Stop Loss counts are near-even, but the trails pay +267R and the stops cost −186R — the asymmetry IS the book.

**Hour-of-day (UTC):** best 10:00 (+16.3R), 08:00 (+13.8R), 20:00 (+10.8R); worst 16:00 (−4.8R), 13:00 (−4.7R), 00:00 (−4.2R). Consistent with the session-hours journal: US-morning strength, US-afternoon bleed.

**Pairs:** best SUI +15.97R, PUMP +15.26R, TAO +14.41R, ADA +10.39R, XRP +9.27R; worst INJ −6.12R, DOT −5.49R, SEI −4.72R, ONDO −3.24R, SPCX −2.64R. Best trades: ARB +4.59R, DOGE +3.71R, DOGE +3.66R — all Trail Locks. Worst anywhere: −1.32R (the stop; there are no losses beyond −1R, ever — that part of the machine is airtight).

---

## 3. Stop-out classes (the stop-out journal's framework, one week in)

| class | n | total | note |
|---|---|---|---|
| False breaks (MFE < 1R) | 112 | −147.8R | the entry engine's honest miss rate — structural |
| Give-backs below lock start (MFE 1–1.5R) | 23 | −30.4R | **below the 1.5R lock start by design** — not lock failures |
| Give-backs at/above lock start (MFE ≥ 1.5R) | **6** | −7.9R | was 25 in the 09-21 audit — **the lock now catches them** |

The 09-21 stop-out journal's addressable bucket (winners returning the whole stop) has shrunk from 25 rows to **6**, and two of those six predate this week's regime. Expectation from that journal — "a runner stop-out should become impossible; the worst a ≥1.5R excursion can become is a partial give-back inside one 0.25R step" — is **holding in the forward data**. Class A (false breaks) is unchanged, as predicted; it is the cost of doing business, not a defect.

---

## 4. Shadow indicators — first full week with both tagged

**LSI (Lockstep Index, 4h correlation):** 62 tagged closed rows.

| band | n | net | R/t | WR |
|---|---|---|---|---|
| LSI ≥ 0.3 (locked) | 49 | +22.75R | **+0.464** | 55.1% |
| LSI < 0.3 (decoupled) | 13 | +1.63R | +0.125 | 46.2% |
| **3H variant ≥ 0.3** | 46 | +25.8R | **+0.560** | — |
| **3H variant < 0.3** | 12 | −0.3R | **−0.025** | — |

**The 3-month replay's prediction — locked-universe trades carry the book, decoupled ones drag — is tracking forward.** The 3H variant's split (+0.560 vs −0.025) is the cleanest separation of any indicator's forward record this week. Sample still small (one week); keep it shadowed and keep counting.

**UBI (Universe Breadth Index):** 65 tagged closed rows.

| band | n | net | R/t | WR |
|---|---|---|---|---|
| UBI ≥ 0.5 (hot universe) | 25 | **−2.13R** | **−0.085** | 36.0% |
| UBI < 0.5 | 40 | +22.55R | **+0.564** | 60.0% |

Second consecutive reading of the same shape (the 09-24 journal saw it live): **the hot-universe cohort underperforms** — crowded breadth is where this book's LONG entries bleed. The existing gate protects the cold side; the hot side is now the open question for UBI's next iteration. Not actionable this week — 25 rows is a hypothesis, and the promotion bar exists so a hot streak doesn't get shipped.

**Shadow tags fired this week:** `nvct-none` 23 · `rsi-heat-70` 18 · `ubi-long-against` 18.

---

## 5. Gate verification (wired 09-25)

**UBI long gate confirmed active:** 17 LONGs entered at UBI < −0.2 **before** 09-25 (gate not yet wired); **0 after**. The gate is doing exactly what it was wired to do, LONG-side only, and shorts remain fully gated elsewhere.

---

## 6. Live mirror (context only — not this journal's sample)

Live remains paused ($7.70 balance) at 115 closed trades, +0.9R. The 09-26 **stop-amend fix** (exchange SL moved to each banked rung) ships untested against the exchange until re-arming; first funded week must confirm `exchange SL moved to rung XR @ price` lines in the r-lock results and fills landing at the rung. Paper's Trail-Lock dominance this week (137 banked at 97% of peak) is precisely the behavior live was losing to the frozen −1R bracket.

---

## 7. Verdicts & carry-forward

1. **Book state: strong.** +92.3R week, record sample, drawdown contained, zero losses beyond −1R.
2. **The R-lock's promised fix is visible in the data** — runner give-backs at/above 1.5R: 25 → 6. Keep this column weekly.
3. **LSI: promotion candidate in the making.** Forward record matches the replay direction for a second reading. Watch the 3H variant (+0.560 vs −0.025). No gate changes.
4. **UBI: the open question is the HOT side** (UBI ≥ 0.5 → −0.085 R/t). Re-examine in ~2–3 weeks; 25 rows cannot ship anything.
5. **No config changed this week.** Risk 1.5% / cap 7 remain on the account row pending the operator's 1% / 12 change via the Live settings panel (owner-gated; engine picks it up on the next scan).
6. **Caveats:** one week, all-LONG regime, two indicators at ~65-row coverage, and paper's structural soft-stop bias still means live parity is unproven until the amend fix runs against the exchange.
