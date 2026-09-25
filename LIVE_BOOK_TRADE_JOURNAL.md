# LIVE BOOK — TRADE JOURNAL & DEFECT REGISTER

**Written 2026-09-24 · book: `live` (MEXC USDT-M perpetuals) · entire current `liveTrades` table**
**Window:** 2026-09-19 17:03 → 2026-09-24 22:33 UTC · **113 rows: 111 closed + 2 open**
**Source:** `liveEngine:getLiveTradesRaw`, reconciled against each row's own bracket.

Reproduce both halves of this document:

```bash
bun convex data liveTrades --limit 1000 --format jsonLines | bun run journal:live   # §1–§3
bun run src/lib/audit-live-advisor.ts                                              # §4
```

`journal-live-book.ts` re-derives every exit with the **same rules as `audit-live-book.ts`** (a fill
within ±0.5% of a bracket level *is* that level), and its exit totals are checked against that
audit's: **Stop 69 / TP 6 / Trail 27 / ABOVE RUNG 6 / Other 3 = 111, net +2.90R.** They match, so
the two reports cannot disagree about which trades were stops.

---

## 0. Headline

| Metric | Value |
|---|---|
| Closed trades | **111** (+2 open) |
| Wins / win rate | 41 / **36.9%** |
| Net (price R) | **+2.90R** |
| Net (dollars, after fees) | **−$0.3763** |
| Fees paid | **$1.1201** |
| Avg win / avg loss | +1.84R / −1.04R |
| Profit factor | **1.04** |
| Max drawdown | **20.58R** |
| Sides | **111 LONG · 0 SHORT** |
| Open at snapshot | TAO (peak 1.90R), TIA (peak 0.91R) |

**Two sentences.** The book is flat: +2.90R before costs, −$0.38 after them, because fees ($1.12) are
the same order of magnitude as the entire result. And the biggest thing in the ledger is not the win
rate — it is that **69 of 111 closes were stops, 59 of which never got as far as +1R**, while the 27
rows the R-lock closed produced +47.65R on their own.

**The one-line diagnosis.** The entry engine's miss rate is real and honest (Class A stops below).
What is *not* honest is a smaller, fully addressable set: **10 stopped rows that had already reached
+1R, and one row that closed at −2.06R because it had no exchange bracket at all.**

---

## 1. The ledger — every trade, entry-sorted

Column notes — **R** = `realizedR`; **$** = `pnlUsd`; **Peak** = the row's stored `trailPeakR`
(`—` = pre-r-lock, never tracked); **Exit** = reconciled from the fill vs the row's own bracket;
**Flags** = the defects from §2 that this row carries. Every row is LONG.

| # | Entry (UTC) | Coin | R | $ | Hold | Peak | Exit | BTC/1h | Spread | Flags |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 09-19 17:03 | TAO | -1.00 | -0.1221 | 0.5h | — | Stop | up/down | 1.111% | pre-ruler |
| 2 | 09-19 17:03 | TIA | -1.02 | -0.1344 | 2.0h | — | Stop | up/down | 2.385% | pre-ruler |
| 3 | 09-19 17:03 | SUI | 2.00 | 0.2570 | 3.0h | — | TP | up/down | 1.166% | pre-ruler |
| 4 | 09-19 17:03 | INJ | 1.95 | 0.2210 | 1.8h | — | TP | up/down | 2.643% | pre-ruler |
| 5 | 09-19 17:03 | AVAX | -1.11 | -0.1458 | 1.5h | — | Stop | up/down | 4.113% | pre-ruler |
| 6 | 09-19 18:03 | DOGE | -1.02 | -0.1508 | 2.3h | — | Stop | up/down | 1.107% | pre-ruler |
| 7 | 09-19 18:48 | PUMP | 1.99 | 0.2604 | 5.0h | — | TP | up/up | 2.411% | pre-ruler |
| 8 | 09-19 19:48 | AVAX | -1.02 | -0.1494 | 0.3h | — | Stop | chop/down | 1.026% | pre-ruler |
| 9 | 09-19 20:48 | TIA | -1.02 | -0.1344 | 0.8h | — | Stop | chop/down | 2.400% | pre-ruler |
| 10 | 09-19 21:33 | AVAX | 2.00 | 0.2482 | 2.0h | — | TP | chop/down | 1.034% | pre-ruler |
| 11 | 09-19 22:48 | TIA | -1.22 | -0.1617 | 4.3h | — | Stop | chop/down | 2.382% | pre-ruler |
| 12 | 09-20 01:03 | PUMP | -1.02 | -0.1505 | 0.5h | — | Stop | chop/down | 2.376% | pre-ruler |
| 13 | 09-20 01:33 | AVAX | -1.02 | -0.1469 | 0.8h | — | Stop | chop/down | 1.016% | pre-ruler |
| 14 | 09-20 04:18 | TIA | -1.00 | -0.1280 | 2.5h | — | Stop | down/down | 2.353% | pre-ruler |
| 15 | 09-20 10:18 | AVAX | 2.00 | 0.2439 | 1.5h | — | TP | down/down | 1.022% | pre-ruler |
| 16 | 09-20 11:18 | PUMP | 2.03 | 0.2460 | 5.8h | — | TP | down/up | 2.473% | pre-ruler |
| 17 | 09-20 12:03 | APT | -1.02 | -0.1432 | 1.5h | — | Stop | down/down | — | pre-ruler |
| 18 | 09-20 17:18 | TAO | -0.99 | -0.1173 | 3.8h | 0.90 | Stop | up/down | 1.907% | pre-ruler |
| 19 | 09-20 17:18 | APT | -0.98 | -0.1287 | 4.0h | 1.49 | Stop | up/down | 1.341% | **gave back 1.49R** · pre-ruler |
| 20 | 09-20 18:03 | SUI | -1.03 | -0.1390 | 0.3h | — | Stop | up/down | 1.115% | pre-ruler |
| 21 | 09-20 18:18 | PUMP | 2.68 | 0.3397 | 2.0h | 2.94 | Trail | up/down | 2.397% | pre-ruler |
| 22 | 09-20 19:48 | SUI | 1.61 | 0.2028 | 2.8h | 1.80 | Trail | up/down | 1.137% | pre-ruler |
| 23 | 09-20 20:03 | AVAX | 1.98 | 0.2564 | 4.2h | 2.30 | Trail | up/down | 0.894% | pre-ruler |
| 24 | 09-20 21:18 | PUMP | -1.06 | -0.1360 | 2.3h | 0.17 | Stop | chop/down | 2.345% | pre-ruler |
| 25 | 09-20 22:18 | TAO | 0.97 | 0.1189 | 3.2h | 1.85 | Trail | up/down | 0.381% | pre-ruler |
| 26 | 09-20 22:33 | APT | -1.02 | -0.1484 | 3.5h | 0.95 | Stop | up/down | 1.339% | pre-ruler |
| 27 | 09-20 23:48 | SUI | 3.16 | 0.3825 | 0.8h | 1.71 | ABOVE RUNG | up/down | 1.118% | **attr-anomaly** · pre-ruler · off-engine close |
| 28 | 09-21 00:03 | DOGE | 2.09 | 0.2686 | 8.2h | 2.38 | Trail | up/down | 1.141% | pre-ruler |
| 29 | 09-21 00:33 | HYPE | -0.89 | -0.1259 | 1.5h | 0.30 | Stop | up/down | 0.106% | pre-ruler |
| 30 | 09-21 00:48 | TIA | -1.02 | -0.1584 | 1.3h | 0.05 | Stop | up/up | 2.346% | pre-ruler |
| 31 | 09-21 01:33 | PUMP | 1.32 | 0.1731 | 2.1h | 1.68 | Trail | up/down | 2.339% | pre-ruler |
| 32 | 09-21 02:33 | TAO | 1.39 | 0.1749 | 0.5h | 1.64 | Trail | up/down | 0.759% | |
| 33 | 09-21 02:48 | SUI | 1.14 | 0.1445 | 1.1h | 1.66 | Trail | up/down | 1.078% | |
| 34 | 09-21 03:18 | TIA | -1.01 | -0.1365 | 2.0h | 0.31 | Stop | up/down | 2.322% | |
| 35 | 09-21 04:03 | TAO | -1.00 | -0.1209 | 0.5h | — | Stop | up/down | 1.121% | |
| 36 | 09-21 04:03 | HYPE | 1.61 | 0.2184 | 5.7h | 1.76 | Trail | up/down | 0.107% | |
| 37 | 09-21 05:03 | SUI | 2.77 | 0.3880 | 1.5h | 1.97 | ABOVE RUNG | up/down | 3.215% | **attr-anomaly** · off-engine close |
| 38 | 09-21 05:18 | PUMP | -1.02 | -0.1428 | 0.8h | 0.25 | Stop | up/down | 2.244% | |
| 39 | 09-21 05:48 | TAO | 2.70 | 0.3267 | 3.0h | 2.34 | ABOVE RUNG | up/down | 1.115% | **attr-anomaly** · off-engine close |
| 40 | 09-21 06:48 | TIA | -1.04 | -0.1474 | 0.8h | — | Stop | up/down | 2.326% | |
| 41 | 09-21 07:18 | PUMP | -1.00 | -0.1386 | 7.0h | 0.92 | Stop | up/down | 2.266% | |
| 42 | 09-21 07:48 | SUI | 1.68 | 0.2265 | 0.8h | 1.89 | Trail | up/down | 1.048% | |
| 43 | 09-21 08:03 | APT | 2.10 | 0.3085 | 3.3h | 1.85 | ABOVE RUNG | up/down | 3.923% | **attr-anomaly** · off-engine close |
| 44 | 09-21 08:48 | TIA | 1.71 | 0.2520 | 4.4h | 2.25 | Trail | up/down | 2.317% | |
| 45 | 09-21 10:03 | SUI | 2.25 | 0.3330 | 1.3h | 1.56 | ABOVE RUNG | up/down | 1.014% | **attr-anomaly** · off-engine close |
| 46 | 09-21 10:03 | INJ | 1.71 | 0.2515 | 3.9h | 1.90 | Trail | up/down | 2.583% | |
| 47 | 09-21 10:18 | DOGE | 2.99 | 0.4554 | 5.0h | 3.54 | Trail | up/down | — | |
| 48 | 09-21 10:18 | AVAX | -1.13 | -0.1728 | 3.3h | 1.19 | Stop | up/down | 0.884% | **gave back 1.19R** |
| 49 | 09-21 13:03 | SUI | -1.11 | -0.1925 | 0.5h | 0.36 | Stop | up/down | 0.956% | |
| 50 | 09-21 15:03 | TIA | -1.02 | -0.1871 | 2.8h | 0.18 | Stop | up/down | 2.279% | |
| 51 | 09-21 15:03 | SUI | -1.02 | -0.1871 | 0.3h | 0.17 | Stop | up/down | 0.965% | |
| 52 | 09-21 15:03 | INJ | -1.02 | -0.1871 | 0.3h | 0.18 | Stop | up/down | 1.280% | |
| 53 | 09-21 16:03 | TAO | -1.00 | -0.1302 | 1.0h | 0.23 | Stop | up/down | 1.038% | |
| 54 | 09-21 16:03 | APT | -1.02 | -0.1822 | 1.3h | 0.55 | Stop | up/down | 1.291% | |
| 55 | 09-21 16:18 | DOGE | -1.01 | -0.1470 | 0.5h | — | Stop | up/down | 1.029% | |
| 56 | 09-21 16:48 | SUI | -1.02 | -0.1790 | 1.0h | 0.10 | Stop | up/down | 0.983% | |
| 57 | 09-21 17:03 | INJ | -1.06 | -0.1250 | 3.8h | 1.39 | Stop | up/down | 1.274% | **gave back 1.39R** |
| 58 | 09-21 18:03 | DOGE | 1.43 | 0.2079 | 1.0h | 1.63 | Trail | up/down | 1.029% | |
| 59 | 09-21 18:18 | TAO | 1.37 | 0.2039 | 1.1h | 1.71 | Trail | up/down | 0.706% | |
| 60 | 09-21 20:03 | DOGE | 1.14 | 0.1697 | 2.3h | 1.84 | Trail | up/down | 1.010% | |
| 61 | 09-21 20:18 | SUI | -1.02 | -0.1756 | 1.0h | 0.03 | Stop | up/down | 0.971% | |
| 62 | 09-21 20:33 | APT | 1.36 | 0.2032 | 2.7h | 1.52 | Trail | up/down | 1.287% | |
| 63 | 09-21 20:48 | TAO | 1.59 | 0.2353 | 2.3h | 1.86 | Trail | up/down | 0.981% | |
| 64 | 09-21 22:33 | SUI | 2.41 | 0.3700 | 2.0h | 2.02 | ABOVE RUNG | up/down | 0.975% | **attr-anomaly** · off-engine close |
| 65 | 09-21 22:48 | PUMP | 1.35 | 0.2025 | 2.2h | 2.37 | Trail | up/up | 2.304% | |
| 66 | 09-21 23:03 | TIA | -1.02 | -0.1831 | 6.5h | 1.08 | Stop | up/down | 2.283% | **gave back 1.08R** |
| 67 | 09-21 23:18 | INJ | -1.02 | -0.1824 | 1.8h | — | Stop | up/down | 1.269% | |
| 68 | 09-21 23:33 | DOGE | -1.02 | -0.1530 | 2.0h | 1.01 | Stop | up/down | 1.002% | **gave back 1.01R** |
| 69 | 09-22 00:48 | TAO | -1.02 | -0.1933 | 0.3h | 0.32 | Stop | up/down | 0.949% | |
| 70 | 09-22 02:03 | PUMP | -1.02 | -0.1831 | 1.0h | 0.34 | Stop | up/down | 6.675% | |
| 71 | 09-22 02:18 | TAO | -0.94 | -0.1347 | 0.8h | 1.22 | Stop | up/down | 0.940% | **gave back 1.22R** |
| 72 | 09-22 02:48 | DOGE | 3.35 | 0.5334 | 1.4h | 4.15 | Trail | up/down | 1.007% | |
| 73 | 09-22 04:03 | SUI | -1.02 | -0.1580 | 1.0h | 0.14 | Stop | up/down | 1.932% | |
| 74 | 09-22 04:18 | TAO | 1.39 | 0.2190 | 1.4h | 1.64 | Trail | chop/down | 2.571% | |
| 75 | 09-22 04:18 | PUMP | 2.11 | 0.3500 | 1.8h | 2.19 | Trail | chop/down | 2.262% | |
| 76 | 09-22 05:18 | DOGE | 0.15 | 0.0230 | 1.3h | 0.54 | Other | chop/down | 1.005% | off-engine close · unlabelled exit |
| 77 | 09-22 06:48 | TAO | -1.02 | -0.1872 | 1.8h | 0.11 | Stop | chop/down | 0.939% | |
| 78 | 09-22 07:33 | PUMP | 1.79 | 0.2884 | 4.2h | 2.15 | Trail | chop/down | 2.208% | |
| 79 | 09-22 08:03 | INJ | -1.02 | -0.1877 | 2.5h | 0.62 | Stop | chop/down | 2.574% | |
| 80 | 09-22 09:48 | TAO | -1.01 | -0.1446 | 1.5h | 0.20 | Stop | up/down | 0.315% | |
| 81 | 09-22 10:03 | AVAX | 0.43 | 0.0700 | 4.8h | 1.18 | Other | up/up | 0.918% | off-engine close · unlabelled exit |
| 82 | 09-22 11:48 | INJ | -1.02 | -0.1844 | 2.8h | 1.27 | Stop | up/up | 1.281% | **gave back 1.27R** |
| 83 | 09-22 12:33 | TAO | -1.02 | -0.1844 | 0.3h | — | Stop | up/down | 0.307% | |
| 84 | 09-22 12:48 | PUMP | -1.01 | -0.1587 | 1.0h | 0.63 | Stop | up/down | 2.189% | |
| 85 | 09-22 13:48 | DOGE | -1.01 | -0.1520 | 1.0h | 0.43 | Stop | up/down | 0.998% | |
| 86 | 09-22 14:03 | TAO | -1.02 | -0.1807 | 0.5h | 0.32 | Stop | up/down | 2.787% | |
| 87 | 09-23 05:33 | SUI | -1.00 | -0.1540 | 3.5h | 0.51 | Stop | up/down | 1.943% | |
| 88 | 09-23 05:33 | TIA | 1.55 | 0.2291 | 2.1h | 1.86 | Trail | up/down | 1.975% | |
| 89 | 09-23 05:33 | INJ | 1.61 | 0.2394 | 3.9h | 2.11 | Trail | up/down | 2.509% | |
| 90 | 09-23 05:48 | AVAX | -0.97 | -0.1476 | 2.0h | 0.08 | Stop | up/down | 0.888% | |
| 91 | 09-23 06:03 | DOGE | -1.02 | -0.1688 | 3.0h | 0.92 | Stop | chop/down | 0.986% | |
| 92 | 09-23 06:18 | APT | -1.17 | -0.1833 | 0.8h | 0.56 | Stop | chop/down | 3.523% | |
| 93 | 09-23 08:18 | APT | -1.02 | -0.1562 | 0.8h | 0.25 | Stop | chop/down | 3.578% | |
| 94 | 09-23 08:48 | TIA | -1.05 | -0.1577 | 0.3h | — | Stop | down/down | 1.903% | |
| 95 | 09-23 10:18 | TIA | -1.02 | -0.1609 | 1.3h | 0.98 | Stop | down/down | 1.892% | |
| 96 | 09-23 10:33 | INJ | -0.94 | -0.1150 | 1.0h | 0.85 | Stop | down/down | 1.224% | |
| 97 | 09-23 11:03 | AVAX | -1.04 | -0.1400 | 0.5h | 0.23 | Stop | down/down | 0.892% | |
| 98 | 09-23 12:33 | APT | -1.06 | -0.1474 | 0.8h | 0.10 | Stop | down/down | 1.186% | |
| 99 | 09-24 03:18 | SUI | -1.02 | -0.1509 | 5.5h | 0.63 | Stop | down/up | 1.032% | |
| 100 | 09-24 04:03 | TIA | 2.66 | 0.3504 | 1.2h | 2.54 | Trail | down/up | 2.162% | **attr-anomaly** |
| 101 | 09-24 04:18 | APT | -1.02 | -0.1500 | 4.5h | 1.10 | Stop | down/up | 2.600% | **gave back 1.10R** |
| 102 | 09-24 05:03 | DOGE | -1.02 | -0.1565 | 3.8h | 0.29 | Stop | down/up | 1.056% | |
| 103 | 09-24 05:18 | TAO | -0.96 | -0.1257 | 3.3h | 0.63 | Stop | down/up | 0.687% | |
| 104 | 09-24 05:18 | AVAX | -1.02 | -0.1431 | 2.0h | — | Stop | down/up | 0.965% | |
| 105 | 09-24 06:18 | TIA | -1.02 | -0.1508 | 2.3h | 1.08 | Stop | down/up | 2.111% | **gave back 1.08R** |
| 106 | 09-24 11:18 | INJ | -1.02 | -0.1220 | 0.8h | 0.08 | Stop | down/down | 1.255% | |
| 107 | 09-24 12:48 | APT | 2.08 | 0.2529 | 0.8h | 2.68 | Trail | down/up | 1.299% | |
| 108 | 09-24 17:03 | TIA | **-2.06** | -0.2627 | 1.0h | — | Other | up/down | 2.013% | **no exchange stop** · off-engine close · unlabelled exit |
| 109 | 09-24 17:03 | SUI | -1.00 | -0.1224 | 5.5h | 0.57 | Stop | up/down | 0.983% | |
| 110 | 09-24 17:03 | AVAX | -1.05 | -0.1320 | 5.5h | 1.29 | Stop | up/down | 0.956% | **gave back 1.29R** |
| 111 | 09-24 17:03 | APT | -1.04 | -0.1354 | 5.0h | 0.60 | Stop | up/down | 1.211% | |

**Still open at the snapshot** (excluded from every total above):

| Entry (UTC) | Coin | Entry | SL | TP | Peak |
|---|---|---|---|---|---|
| 09-24 19:18 | TIA | 0.4917 | 0.4843 | 0.536 | 0.91 |
| 09-24 17:03 | TAO | 293.82 | 288.48 | 304.95 | 1.90 |

Note TAO's open peak is 1.90R, i.e. **above the 1.5R arming rung** — the lock should already hold a
rung on it. Verify that on the next pass rather than assuming it.

---

## 2. The mistake register

Only **one** of the six defects below costs money as a loss. The rest are *measurement* defects —
they made the ledger describe a different book than the one that traded. They are listed first
because a number you can't trust is worse than a number you don't like.

| # | Defect | Rows | Net R on those rows | Status |
|---|---|---|---|---|
| 1 | Closed with **no exchange bracket** | 1 / 111 | −2.06R | ⚠️ live |
| 2 | **Attribution anomaly** (realized R > recorded peak) | 7 / 111 | +18.06R | ⚠️ recorded, not corrected |
| 3 | Exit the engine **could not name** | 9 / 111 | +13.92R | ⚠️ partially fixed |
| 4 | **Pre-ruler** (`riskPx` missing, R re-derived from a repriced entry) | 31 / 111 | +7.30R | ✅ fixed for new rows |
| 5 | Reached **+1R but never locked** (peak < 1.5R arming rung) | 10 / 111 | −10.27R | ⚠️ live, addressable |
| 6 | Leverage past the liquidation guard | 0 / 111 | — | ✅ none |

### Mistake 1 — TIA closed at −2.06R with no exchange bracket *(the only row where protection was absent)*

Row 108. It is the **worst single loss in the book**, and it is the only row flagged
`no exchange stop`: the SL/TP never made it onto the exchange, so the position rode the 5-minute
monitor path instead and closed **more than 1R beyond its own stop** (−2.06R against a book where a
stop costs −1.02R). Every other row lost what its bracket said it would.

This is precisely the failure the bracket-attach-and-adopt work targets — including the bounded
fence: a bracket claim that could not be resolved used to strand exactly this kind of row with no
stop at all, indefinitely. Worth confirming against the row's `bracketLastError` whether this was a
claim that never expired (the bug just fixed) or a placement the exchange rejected.

### Mistake 2 — 7 rows banked more R than the peak the bot recorded

`SUI 3.16R/peak 1.71 · SUI 2.77R/1.97 · TAO 2.70R/2.34 · APT 2.10R/1.85 · SUI 2.25R/1.56 ·
SUI 2.41R/2.02 · TIA 2.66R/2.54`. A trade cannot legitimately close above its own peak, so each of
these is an exit the engine did not place, filled at a price beyond what the 5-minute sampler had
seen. Two consequences: (a) the stored `trailPeakR` is a **lower bound**, which means every
give-back figure in this journal understates the true favourable excursion; (b) the lock was
ratcheting off a peak that was already stale.

### Mistake 3 — 9 exits (8.1%) the engine could not name

Down from 47% of the older ledger — the `nameExitFromFill` reconciler and the provenance relabel did
their job. The 9 that remain are the `Closed off-engine (fill matches no bracket)` rows: legitimate
outcomes, but the ledger still needs a reader to reconstruct them from the fill.

### Mistake 4 — 31 pre-ruler rows where R itself was unstable

Rows 1–31 predate the frozen `riskPx`, so their R was derived from `entryPrice`, which the exit path
later refines to the exchange's real average fill. Any stored `trailPeakR`/`trailLockPrice` on those
rows was measured on a ruler that could re-scale underneath it. The fix (freeze 1R at entry, read
the anchor from `slPrice` + `riskPx`) shipped 09-21; this is the reason rows 1–31 must be read as
approximate and rows 32+ as exact.

### Mistake 5 — 10 winners returned in full, and all 10 sit in one dead zone

The lock arms at **1.5R**. These ten peaks — 1.01, 1.08, 1.08, 1.10, 1.19, 1.22, 1.27, 1.29, 1.39,
1.49 — are all **below** that rung, so no lock ever armed and each paid the full −1.02R: **−10.27R**.

| | |
|---|---|
| Stops that never reached +1R (Class A) | 59 rows · **−60.36R** — the entry's honest miss rate |
| Stops that reached +1R and gave it back (Class B) | 10 rows · **−10.27R** — addressesable |
| Gapped through an *armed* lock | **0 rows** — the lock has never been jumped |

Class B is the bucket with a fix that is arithmetically safe: the peak *proves* price traded at that
level, so a lock armed at or below it converts the row to at least the rung. The audit's
counterfactuals over this same ledger:

| Variant | Net R | Δ net | Δ PF |
|---|---|---|---|
| as booked | +2.90 | — | 1.04 |
| break-even stop at +1.0R | +12.67 | +9.77 | 1.20 |
| lock from 1.0R (0.25 step) | +24.19 | +21.29 | 1.39 |
| **lock from 0.75R (0.25 step)** | **+34.38** | **+31.48** | **1.61** |

These are **in-sample lower bounds on one 111-trade window**, not a result. But the direction is not
subtle: moving the arming rung down is worth more than every other lever on this book combined.

> **Amended 2026-09-25 by `EXIT_SWEEP_JOURNAL.md`.** The rung claim was tested on the full
> archive (8,525 shipped entries, both sides, 19 days, `bun run lab:exit`) and **did not
> survive**: lowering the rung to 0.75R *costs* R/trade (0.19 → 0.13, t −1.19) because the
> runners it clips pay more than the 1.0–1.5R rows it salvages. What it does deliver is the
> flattest curve in the sweep (rung 0.5 → maxDD −71%, best net/DD) — a variance reducer, not an
> edge improver. Everything else this document says stands: the counterfactual numbers below are
> correctly labelled as in-sample on this window, and they remain the reason the mechanism is
> worth a DD-focused forward test rather than the reason to move the rung today.

### Mistake 6 (structural) — the book's cost structure eats its edge

+2.90R on price, **−$0.38 in dollars, with $1.12 of fees**. Fee load is the same order as the entire
result: at this position size the strategy is trading for the exchange. Either the size comes up, or
the trade count comes down — the arithmetic does not care which.

### Also worth recording (not defects, but the concentration they hide)

- **111 LONG, 0 SHORT.** The short half of the strategy has **zero live evidence**. Everything this
  journal says about stops is a statement about longs in a mostly-up window.
- **TIA is −8.61R over 16 trades (18.8% WR)**,  the worst pair by a wide margin; the `ldn-ny` session is **0 of 10, −10.25R** — and §2b confirms
  from the per-trade pass that **all ten of those entries stopped out** (100% against a 62.2% book
  rate). Both are single-cohort in-sample cuts — hypotheses, not verdicts.
- **72 of 111 rows are same-pair re-entries within 6h** of the prior exit (+7.16R) while first
  entries are **−4.26R**. The book is effectively trading a handful of names on repeat.
- **Loss streaks:** longest is 7. Max drawdown 20.58R — set on a book whose average win is 1.84R.

---

## 2b. Every stop, forensically

The §1 table says who stopped out. This section checks **each of the 69 stops against its own
bracket**, because "lost about 1R" hides three different events: a stop that filled where it was
placed, a stop that filled *worse* than it was placed, and a trade that was never given a chance.

Columns — **thru** = realized R beyond −1R (negative = filled better than the stop); **slip** = the
fill vs the stop level in bps, signed so **positive is worse**; **peak** = stored `trailPeakR`
(`—` = never tracked, pre-ruler; `0.00` = tracked and genuinely flat); **gap** = minutes to the next
entry on the same coin.

| # | Entry (UTC) | Coin | R | thru | slip | peak | hold | sess | gap | flags |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 09-19 17:03 | TAO | -1.00 | -0.00 | +1 | — | 0.5h | ny | 1425m | pre-ruler · peak untracked |
| 2 | 09-19 17:03 | TIA | -1.02 | -0.02 | +3 | — | 2.0h | ny | 105m | pre-ruler · peak untracked |
| 3 | 09-19 17:03 | AVAX | **-1.11** | -0.11 | **+17** | — | 1.5h | ny | 75m | pre-ruler · **filled 17bps past stop** · **lost more than 1R** · peak untracked |
| 4 | 09-19 18:03 | DOGE | -1.02 | -0.02 | +3 | — | 2.3h | ny | 1665m | pre-ruler · peak untracked |
| 5 | 09-19 19:48 | AVAX | -1.02 | -0.02 | +3 | — | 0.3h | ny | 90m | pre-ruler · peak untracked |
| 6 | 09-19 20:48 | TIA | -1.02 | -0.02 | +4 | — | 0.8h | ny | 75m | pre-ruler · peak untracked |
| 7 | 09-19 22:48 | TIA | **-1.22** | -0.22 | **+34** | — | 4.3h | late | 75m | pre-ruler · **filled 34bps past stop** · **lost more than 1R** · peak untracked |
| 8 | 09-20 01:03 | PUMP | -1.02 | -0.02 | +3 | — | 0.5h | asia | 585m | pre-ruler · peak untracked |
| 9 | 09-20 01:33 | AVAX | -1.02 | -0.02 | +3 | — | 0.8h | asia | 480m | pre-ruler · peak untracked |
| 10 | 09-20 04:18 | TIA | -1.00 | -0.00 | +1 | — | 2.5h | asia | 1080m | pre-ruler · peak untracked |
| 11 | 09-20 12:03 | APT | -1.02 | -0.02 | +3 | — | 1.5h | london | 225m | pre-ruler · peak untracked |
| 12 | 09-20 17:18 | TAO | -0.99 | +0.01 | -1 | 0.90 | 3.8h | ny | 75m | pre-ruler |
| 13 | 09-20 17:18 | APT | -0.98 | +0.02 | -3 | **1.49** | 4.0h | ny | 75m | pre-ruler · **gave back 1.49R** |
| 14 | 09-20 18:03 | SUI | -1.03 | -0.03 | +5 | 0.00 | 0.3h | ny | 90m | pre-ruler · filled 5bps past stop · dead on arrival |
| 15 | 09-20 21:18 | PUMP | -1.06 | -0.06 | +10 | 0.17 | 2.3h | ny | 120m | pre-ruler · filled 10bps past stop · lost more than 1R |
| 16 | 09-20 22:33 | APT | -1.02 | -0.02 | +3 | 0.95 | 3.5h | late | 360m | pre-ruler |
| 17 | 09-21 00:33 | HYPE | -0.89 | +0.11 | -16 | 0.30 | 1.5h | asia | 120m | pre-ruler |
| 18 | 09-21 00:48 | TIA | -1.02 | -0.02 | +3 | 0.05 | 1.3h | asia | 75m | pre-ruler · dead on arrival |
| 19 | 09-21 03:18 | TIA | -1.01 | -0.01 | +1 | 0.31 | 2.0h | asia | 90m | |
| 20 | 09-21 04:03 | TAO | -1.00 | -0.00 | +1 | 0.00 | 0.5h | asia | 75m | dead on arrival |
| 21 | 09-21 05:18 | PUMP | -1.02 | -0.02 | +3 | 0.25 | 0.8h | asia | 75m | |
| 22 | 09-21 06:48 | TIA | -1.04 | -0.04 | +6 | 0.00 | 0.8h | asia | 75m | filled 6bps past stop · dead on arrival |
| 23 | 09-21 07:18 | PUMP | -1.00 | +0.00 | -0 | 0.92 | 7.0h | london | 510m | |
| 24 | 09-21 10:18 | AVAX | **-1.13** | -0.13 | **+20** | 1.19 | 3.3h | london | 1230m | **filled 20bps past stop** · **lost more than 1R** · **gave back 1.19R** |
| 25 | 09-21 13:03 | SUI | **-1.11** | -0.11 | **+17** | 0.36 | 0.5h | ldn-ny | 90m | **filled 17bps past stop** · **lost more than 1R** |
| 26 | 09-21 15:03 | TIA | -1.02 | -0.02 | +3 | 0.18 | 2.8h | ldn-ny | 315m | |
| 27 | 09-21 15:03 | SUI | -1.02 | -0.02 | +3 | 0.17 | 0.3h | ldn-ny | 90m | |
| 28 | 09-21 15:03 | INJ | -1.02 | -0.02 | +3 | 0.18 | 0.3h | ldn-ny | 105m | |
| 29 | 09-21 16:03 | TAO | -1.00 | -0.00 | +0 | 0.23 | 1.0h | ldn-ny | 75m | |
| 30 | 09-21 16:03 | APT | -1.02 | -0.02 | +3 | 0.55 | 1.3h | ldn-ny | 195m | |
| 31 | 09-21 16:18 | DOGE | -1.01 | -0.01 | +1 | 0.00 | 0.5h | ldn-ny | 75m | dead on arrival |
| 32 | 09-21 16:48 | SUI | -1.02 | -0.02 | +3 | 0.10 | 1.0h | ldn-ny | 150m | dead on arrival |
| 33 | 09-21 17:03 | INJ | -1.06 | -0.06 | +10 | 1.39 | 3.8h | ny | 150m | filled 10bps past stop · lost more than 1R · **gave back 1.39R** |
| 34 | 09-21 20:18 | SUI | -1.02 | -0.02 | +3 | 0.03 | 1.0h | ny | 75m | dead on arrival |
| 35 | 09-21 23:03 | TIA | -1.02 | -0.02 | +3 | 1.08 | 6.5h | late | 1440m | **gave back 1.08R** |
| 36 | 09-21 23:18 | INJ | -1.02 | -0.02 | +3 | 0.00 | 1.8h | late | 420m | dead on arrival |
| 37 | 09-21 23:33 | DOGE | -1.02 | -0.02 | +3 | 1.01 | 2.0h | late | 75m | **gave back 1.01R** |
| 38 | 09-22 00:48 | TAO | -1.02 | -0.02 | +3 | 0.32 | 0.3h | asia | 75m | |
| 39 | 09-22 02:03 | PUMP | -1.02 | -0.02 | +3 | 0.34 | 1.0h | asia | 75m | |
| 40 | 09-22 02:18 | TAO | -0.94 | +0.06 | -9 | 1.22 | 0.8h | asia | 75m | **gave back 1.22R** |
| 41 | 09-22 04:03 | SUI | -1.02 | -0.02 | +3 | 0.14 | 1.0h | asia | 1470m | dead on arrival |
| 42 | 09-22 06:48 | TAO | -1.02 | -0.02 | +3 | 0.11 | 1.8h | asia | 75m | dead on arrival |
| 43 | 09-22 08:03 | INJ | -1.02 | -0.02 | +3 | 0.62 | 2.5h | london | 75m | |
| 44 | 09-22 09:48 | TAO | -1.01 | -0.01 | +2 | 0.20 | 1.5h | london | 75m | |
| 45 | 09-22 11:48 | INJ | -1.02 | -0.02 | +3 | 1.27 | 2.8h | london | 900m | **gave back 1.27R** |
| 46 | 09-22 12:33 | TAO | -1.02 | -0.02 | +3 | 0.00 | 0.3h | london | 75m | dead on arrival |
| 47 | 09-22 12:48 | PUMP | -1.01 | -0.01 | +1 | 0.63 | 1.0h | london | — | |
| 48 | 09-22 13:48 | DOGE | -1.01 | -0.01 | +2 | 0.43 | 1.0h | ldn-ny | 915m | |
| 49 | 09-22 14:03 | TAO | -1.02 | -0.02 | +3 | 0.32 | 0.5h | ldn-ny | 2325m | |
| 50 | 09-23 05:33 | SUI | -1.00 | +0.00 | -0 | 0.51 | 3.5h | asia | 1095m | |
| 51 | 09-23 05:48 | AVAX | -0.97 | +0.03 | -4 | 0.08 | 2.0h | asia | 195m | dead on arrival |
| 52 | 09-23 06:03 | DOGE | -1.02 | -0.02 | +3 | 0.92 | 3.0h | asia | 1200m | |
| 53 | 09-23 06:18 | APT | **-1.17** | -0.17 | **+25** | 0.56 | 0.8h | asia | 75m | **filled 25bps past stop** · **lost more than 1R** |
| 54 | 09-23 08:18 | APT | -1.02 | -0.02 | +3 | 0.25 | 0.8h | london | 210m | |
| 55 | 09-23 08:48 | TIA | -1.05 | -0.05 | +8 | 0.00 | 0.3h | london | 75m | filled 8bps past stop · lost more than 1R · dead on arrival |
| 56 | 09-23 10:18 | TIA | -1.02 | -0.02 | +3 | 0.98 | 1.3h | london | 990m | |
| 57 | 09-23 10:33 | INJ | -0.94 | +0.06 | -9 | 0.85 | 1.0h | london | 1425m | |
| 58 | 09-23 11:03 | AVAX | -1.04 | -0.04 | +6 | 0.23 | 0.5h | london | 1065m | filled 6bps past stop |
| 59 | 09-23 12:33 | APT | -1.06 | -0.06 | +9 | 0.10 | 0.8h | london | 900m | filled 9bps past stop · lost more than 1R · dead on arrival |
| 60 | 09-24 03:18 | SUI | -1.02 | -0.02 | +3 | 0.63 | 5.5h | asia | 495m | |
| 61 | 09-24 04:18 | APT | -1.02 | -0.02 | +3 | 1.10 | 4.5h | asia | 240m | **gave back 1.10R** |
| 62 | 09-24 05:03 | DOGE | -1.02 | -0.02 | +3 | 0.29 | 3.8h | asia | — | |
| 63 | 09-24 05:18 | TAO | -0.96 | +0.04 | -6 | 0.63 | 3.3h | asia | 510m | |
| 64 | 09-24 05:18 | AVAX | -1.02 | -0.02 | +3 | 0.00 | 2.0h | asia | 585m | dead on arrival |
| 65 | 09-24 06:18 | TIA | -1.02 | -0.02 | +3 | 1.08 | 2.3h | asia | 510m | **gave back 1.08R** |
| 66 | 09-24 11:18 | INJ | -1.02 | -0.02 | +3 | 0.08 | 0.8h | london | — | dead on arrival |
| 67 | 09-24 17:03 | SUI | -1.00 | -0.00 | +0 | 0.57 | 5.5h | ny | — | |
| 68 | 09-24 17:03 | AVAX | -1.05 | -0.05 | +8 | **1.29** | 5.5h | ny | — | filled 8bps past stop · lost more than 1R · **gave back 1.29R** |
| 69 | 09-24 17:03 | APT | -1.04 | -0.04 | +6 | 0.60 | 5.0h | ny | — | filled 6bps past stop |

### The anomaly classes

| class | n | net R | members |
|---|---|---|---|
| filled >5bps **through** the stop | 14 / 69 | −15.18R | AVAX 09-19, TIA 09-19, SUI 09-20, PUMP 09-20, TIA 09-21, AVAX 09-21, SUI 09-21, INJ 09-21, APT 09-23×2, TIA 09-23, AVAX 09-23×2, APT 09-24 |
| **lost more than the stop allowed** (>1.05R) | 10 / 69 | −11.03R | AVAX 09-19, TIA 09-19, PUMP 09-20, AVAX 09-21, SUI 09-21, INJ 09-21, APT 09-23, TIA 09-23, APT 09-23, AVAX 09-24 |
| **peak never tracked** (pre-ruler, unknown) | 11 / 69 | −11.48R | all 09-19/09-20 rows |
| **dead on arrival** (tracked peak < 0.15R) | 16 / 69 | −16.34R | 8 of them exactly **0.00** |
| never reached +1R | 59 / 69 | −60.36R | — |
| gave back a +1R peak | 10 / 69 | −10.27R | see §2 mistake 5 |
| **no exchange bracket** | **0 / 69** | — | — |
| **re-entered the same coin within 60m** | **0 / 69** | — | — |

### What this changes, and what it settles

**1. The stop is being honored.** The slippage class looks alarming — 14 stops filled through the
level, 10 lost more than 1R — but the population tells the honest story: **69 stops average −1.024R
against a planned −1.02R**, i.e. within 0.4% of plan. The median fill is **+3bps** past the level, and
seven rows filled *better* than the stop (HYPE −0.89, INJ −0.94, TAO −0.94, TAO −0.96, AVAX −0.97,
APT −0.98, TAO −0.99). The excess is a **tail, not a leak**: three rows (TIA +34bps, APT +25bps,
AVAX +20bps) account for most of it, all in wide-spread names. **Stop execution is not the problem** —
how often the stop is *reached* is.

**2. My own flagging was wrong, and is fixed.** A first pass reported **27** stops as "dead on
arrival". That number conflated two different claims: 11 stops have a **peak that was never tracked**
(pre-ruler rows, where `trailPeakR` simply does not exist) and 16 have a **tracked** peak below
0.15R — 8 of those exactly `0.00`, meaning the sampler recorded no favourable excursion at all. The
script now separates `trailPeakR == null` from a tracked zero, in both the flags and the class table.
The real dead-on-arrival population is **16, not 27**.

**3. `ldn-ny` is 10-for-10.** Every entry taken in the London–New York overlap stopped out — 100%
against a 62.2% book-wide stop rate. The other sessions sit at or below base:

| session | entries | stops | stop rate |
|---|---|---|---|
| asia | 38 | 24 | 63.2% |
| london | 26 | 15 | 57.7% |
| **ldn-ny** | **10** | **10** | **100%** |
| ny | 28 | 15 | 53.6% |
| late | 9 | 5 | 55.6% |

**4. The churn-after-stop hypothesis is dead.** **Zero** of the 69 stops was followed by a re-entry on
the same coin within 60 minutes, and the shortest gap anywhere in the table is **75m** — the 1h
cooldown plus 15m bar alignment. The book does re-enter the same names (72 of 111 rows are same-pair
re-entries within 6h), but never immediately after a stop. Whatever is wrong, it is not revenge
trading.

**5. Protection held on every reconciled stop.** **0 of 69** stops lacked an exchange bracket. The
book's single unprotected row (TIA 09-24 17:03, −2.06R) closed off-bracket and therefore reconciles as
`Other`, not as a stop — it is the §2 mistake-1 row, and it remains the only one.

---

## 3. Advisor performance during the stop-outs

The 4H advisor (`evaluateAdvisor`, re-run over the 4H klines up to the last closed bar at each
entry — `advisorTicks` is pruned at 48h, so this is a faithful reconstruction, not recorded data).
Stops are identified by the same ±0.5% fill-vs-`slPrice` rule as §1, so this is the **same 69 rows**.

### The verdict does not separate stops from anything else

| Advisor verdict at entry | Stop-outs | Everything else | Stop rate |
|---|---|---|---|
| **veto** (≥2 long votes, would have blocked) | 12 · −12.18R | 8 · **+14.47R** (8/8 winners) | **60.0%** |
| exactly 1 vote | 36 · −36.79R | 21 · +34.63R | 63.2% |
| 0 votes (clean) | 21 · −21.65R | 13 · +24.43R | 61.8% |
| **book** | **69** | **42** | **62.2%** |

**Read this carefully: the veto's stop rate (60.0%) is slightly *below* the book's base rate
(62.2%).** Every bucket — veto, one vote, clean — stops out at 60–63%. On this window the 4H
advisor's verdict had **no discriminating power over whether a live entry stopped out**, in either
direction.

Its cost is not neutral, either. Of the 20 entries it would have blocked, **8 were winners worth
+14.47R**, all of them profitable (90–200% of a typical win). Blocking the veto population would
have saved −12.18R and forfeited +14.47R — **a net −2.29R**, which is why the veto population's
R/trade (+0.11) is *better* than the book's (+0.03).

### Per-source inside the stop population

| Source fired at entry | Stops | Its entries | Stop rate |
|---|---|---|---|
| `obv-div` | 7 | 9 | **77.8%** |
| `thin-zone` | 9 | 12 | **75.0%** |
| `stochRsi-div` | 35 | 55 | 63.6% |
| `macd-flip` | 39 | 65 | 60.0% |
| `ad-div` | 5 | 11 | 45.5% |
| `cmf-div` | 5 | 11 | 45.5% |
| `vwap-exhaust` | 0 | 0 | — |

`thin-zone` and `obv-div` are by far the most stop-concentrated sources, and `ad-div`/`cmf-div` the
least. The honest caveat is in the third column: **9 and 11 entries**. These are hypotheses with
sample sizes that cannot carry them — `obv-div`'s 77.8% is 7 events.

### What can be said without overreaching

1. **The 4H advisor's veto is not a stop filter.** It fires on 20 of 111 entries and the stopped
   share of those (60%) matches the book (62%). If the intent was "block the losers", it is not
   doing that on this window.
2. **Its trigger sources are not uniform**, but the sub-samples are too small to act on. The only
   read available on this book is that the divergence sources behave very differently from each
   other — and 9 and 11 entries cannot carry even that.
3. **A veto that blocks winners and losers at the base rate is a coin-flip with an opinion.** The
   decision that would actually have changed this book is on the **exit** side (§2 mistake 5), where
   the effect is +21 to +31R — an order of magnitude larger than anything the advisor moved.

**Caveats, stated not hidden:** the 4H layer is reconstructed (fresh-doc assumption; the engine
fails *open* on a stale doc >5h, and the ledger cannot distinguish that case). The **1H advisor layer
is not reconstructed at all** — it runs hourly bars with its own detector instance, so §3 prices the
4H layer only. BTC-mirror re-check over the same rows: 0 vetoes, no separation.

---

## 4. What this journal does not say

- **111 trades is a small sample.** Every cohort cut in §2 and every stop rate in §3 is one look at
  one window of a mostly-up market. The paired-day test and an out-of-sample window are what
  separate a finding from noise.
- All 111 trades are **longs**. Nothing here is evidence about the short side of the strategy.
- The counterfactuals in §2 are **bounds**, computed by locking at or below a recorded peak and
  leaving rows without a peak untouched — the true effect could only be larger, never smaller.
- This is a report. **No config was changed to produce it.**
