# Live Book — Exit-Reconciled Ledger

**75 rows: 72 closed + 3 open.** Entry-sorted, **2026-09-19 17:03 → 2026-09-22 04:18** (UTC).
Source: `liveEngine:getLiveTradesRaw`. Counts cross-checked against `liveEngine:getLiveClosedStats`
(72 closed · 32 wins · 40 losses · WR 44.44% · net $2.3466 · fees $0.6219 — exact match).

Written 2026-09-22. Companion to `LIVE_BOOK_JOURNAL.md` (the audit narrative and the reasoning);
this file is the raw record — one row per trade, with every exit **reconciled against its own
bracket** instead of the raw `reason` string.

---

## How the `Exit` column was derived

The engine labels an exit only when **it** placed the closing order. Otherwise the row keeps a
shrug — `Closed on exchange (manual / TP-SL / liquidation)` — which on this ledger is **34 of 72
closes (47%)**. That shrug is recoverable, because the row stores its own bracket and the reconciler
already pulls the real fill from MEXC deal history. The rules applied here:

| label | rule |
|---|---|
| `Stop` | fill within ±0.5% of `slPrice` |
| `TP @nR` | fill within ±0.5% of `tpPrice`; `n` = the TP in R as placed on that row (`@2.0R` = pre-r-lock fixed target) |
| `Trail @nR` | r-lock rung exit — `n` is the rung in R at the close. The fill is at **market**, so it usually lands slightly **below** the rung (avg −0.31R over 20 rows) |
| `**ABOVE RUNG**` | a winning fill **above** the recorded lock, with `realizedR > trailPeakR` and no `exitOrderId` — the six rows the engine did not record closing. **This label did not exist before the 2026-09-22 audit**: the raw ledger files all six under the shrug |

The reconcile rounds to **40 Stop / 6 TP / 20 Trail / 6 ABOVE RUNG**, summing to **+20.79R with
zero residual**.

## Column notes

- **`Peak`** = the row's stored `trailPeakR`. `—` means the row predates the r-lock and was never
  tracked (all 17 such rows are 09-19/09-20). Per the audit this value is a **lower bound**: against
  MEXC 5-minute bars the true maximum favourable excursion exceeds it on **14 of 23** measurable
  trail rows, 7 of them by more than 0.75R.
- **`Hold`** = `exitTime − entryTime`, rounded to 0.1h. `exitTime` is stamped when the reconciler
  *noticed*, not when the fill happened — measured against 5-minute bars it overstates the true
  time-to-stop-touch by only ~5 minutes on average, so the column is usable.
- **`BTC` / `1h`** = `btcTrendAtEntry` / `htfTrend1h` as recorded at entry.
- **`Spread`** = `spreadPct` at entry; `—` where it was not recorded.
- **Every row is LONG.** The book has never taken a short in 75 entries — the short rules have no
  live evidence at all.
- **`R`** = `realizedR`, rounded to 2dp for display. Because every row is rounded, the column adds
  to **20.83** rather than the exact **20.79** — a display artifact, not a ledger discrepancy (the
  exact value is computed from unrounded per-row R). Signed, bolded when positive; `**open**` rows
  are excluded from all totals.

---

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
| 09-21 15:03 | SUI | -1.02 | 0.3h | 0.17 | Stop | up | down | 0.010% |
| 09-21 15:03 | TIA | -1.02 | 2.8h | 0.18 | Stop | up | down | 0.023% |
| 09-21 16:03 | APT | -1.02 | 1.3h | 0.55 | Stop | up | down | 0.013% |
| 09-21 16:03 | TAO | -1.00 | 1.0h | 0.23 | Stop | up | down | 0.010% |
| 09-21 16:18 | DOGE | -1.01 | 0.5h | 0.00 | Stop | up | down | 0.010% |
| 09-21 16:48 | SUI | -1.02 | 1.0h | 0.10 | Stop | up | down | 0.010% |
| 09-21 17:03 | INJ | -1.06 | 3.8h | 1.39 | Stop | up | down | 0.013% |
| 09-21 18:03 | DOGE | **+1.43** | 1.0h | 1.63 | Trail @1.50R | up | down | 0.010% |
| 09-21 18:18 | TAO | **+1.37** | 1.1h | 1.71 | Trail @1.50R | up | down | 0.007% |
| 09-21 20:03 | DOGE | **+1.14** | 2.3h | 1.84 | Trail @1.75R | up | down | 0.010% |
| 09-21 20:18 | SUI | -1.02 | 1.0h | 0.03 | Stop | up | down | 0.010% |
| 09-21 20:33 | APT | **+1.36** | 2.7h | 1.52 | Trail @1.50R | up | down | 0.013% |
| 09-21 20:48 | TAO | **+1.59** | 2.3h | 1.86 | Trail @1.75R | up | down | 0.010% |
| 09-21 22:33 | SUI | **+2.41** | 2.0h | 2.02 | **ABOVE RUNG** | up | down | 0.010% |
| 09-21 22:48 | PUMP | **+1.35** | 2.2h | 2.37 | Trail @2.25R | up | up | 0.023% |
| 09-21 23:03 | TIA | **open** | — | 1.08 | — | up | down | 0.023% |
| 09-21 23:18 | INJ | -1.02 | 1.8h | 0.00 | Stop | up | down | 0.013% |
| 09-21 23:33 | DOGE | -1.02 | 2.0h | 1.01 | Stop | up | down | 0.010% |
| 09-22 00:48 | TAO | -1.02 | 0.3h | 0.32 | Stop | up | down | 0.009% |
| 09-22 02:03 | PUMP | -1.02 | 1.0h | 0.34 | Stop | up | down | 0.067% |
| 09-22 02:18 | TAO | -0.94 | 0.8h | 1.22 | Stop | up | down | 0.009% |
| 09-22 02:48 | DOGE | **+3.35** | 1.4h | 4.15 | Trail @4.00R | up | down | 0.010% |
| 09-22 04:03 | SUI | -1.02 | 1.0h | 0.14 | Stop | up | down | 0.019% |
| 09-22 04:18 | PUMP | **open** | — | 1.16 | — | chop | down | 0.023% |
| 09-22 04:18 | TAO | **open** | — | 0.45 | — | chop | down | 0.026% |

---

## Totals

| family | n | net R | note |
|---|---|---|---|
| Stop loss (fixed −1.5%) | 40 | **−41.03** | 35 of 40 land within 0.1R of −1.00R |
| TP @2.0R | 6 | **+11.96** | all pre-r-lock (fixed 2R target); r-lock era places TP at the 6R max target |
| Trail family | 26 | **+49.85** | 20 rung exits + 6 ABOVE RUNG |
| — of which **ABOVE RUNG** | 6 | **+15.40** | **74% of the book's net, unattributed** |
| **Book** | **72** | **+20.79** | **+$2.35 · WR 44.4% · maxDD 7.11R** |

**The trail family is 240% of the book's net** — it is the only reason the book is positive. And
**0 of the 29 r-lock-era losers ever reached a 1.5R peak**: the lock never armed on a single loss,
so it is structurally incapable of causing one.

**Era split:** pre-r-lock 17 trades / +0.48R (WR 35%) vs r-lock era 55 trades / +20.31R (WR 47%).

**The six ABOVE RUNG rows** — fill above the recorded lock, `realizedR > trailPeakR` (arithmetically
impossible for a trail the 5-minute monitor observed, since it writes peak and lock in one atomic
patch), and no `exitOrderId` (the engine recorded placing no close order):

| coin | exit (UTC) | lockR | fillR | peakR | over |
|---|---|---|---|---|---|
| SUI | 09-20 23:48 | 1.50 | **3.16** | 1.71 | +1.66 |
| SUI | 09-21 05:03 | 1.75 | **2.77** | 1.97 | +1.02 |
| TAO | 09-21 05:48 | 2.25 | **2.70** | 2.34 | +0.45 |
| APT | 09-21 08:03 | 1.75 | **2.10** | 1.85 | +0.35 |
| SUI | 09-21 10:03 | 1.50 | **2.25** | 1.56 | +0.75 |
| SUI | 09-21 22:33 | 2.00 | **2.41** | 2.02 | +0.41 |

Only `liveBroker.ts` and `rLockExit.ts` can place real orders (the paper/proxy books are simulated),
so no second engine closed them. Provenance is **not recoverable from stored data** — there is no
per-tick audit trail. The cash is real and R-consistent; the causal attribution is not.

## Open positions

| coin | entry | since (UTC) | peak | lock |
|---|---|---|---|---|
| TIA | 0.438 | 09-21 23:03 | 1.08R | unarmed |
| PUMP | 0.004419 | 09-22 04:18 | 1.16R | unarmed |
| TAO | 311.24 | 09-22 04:18 | 0.45R | unarmed |

All three below the 1.5R arming threshold — consistent with the losers above, none of which armed.

---

## VERIFICATION — exit-reconciled ledger

- **date / source / window:** 2026-09-22 · `liveEngine:getLiveTradesRaw` · 75 rows
  (72 closed + 3 open) · entry-sorted, 2026-09-19 17:03 → 2026-09-22 04:18 UTC
- **reconcile rule:** fill vs the row's own `slPrice` (±0.5%) → `Stop`; vs `tpPrice` (±0.5%) →
  `TP @nR`; else `trailLockPrice > 0` → `Trail @nR`; and `realizedR > lockR + 0.15` with no
  `exitOrderId` → `ABOVE RUNG`. Rounds to 40 / 6 / 20 / 6, summing to **+20.79R with zero residual**
- **counts cross-checked:** `liveEngine:getLiveClosedStats` → 72 closed · 32 wins · 40 losses ·
  WR 44.44% · net $2.3466 · fees $0.6219 — exact match
- **internal consistency:** `realizedR == (exitPrice − entryPrice) / riskPx` on **72 of 72** rows;
  0 duplicate `externalOid`, 0 duplicate `orderId`, 0 rows sharing `coin + signalTime`; stop is
  exactly 1.500% on all 75 rows
- **`Peak` column:** `—` on all 17 pre-r-lock rows. Against MEXC 5-minute bars the stored peak
  under-records true MFE on 14 of 23 measurable trail rows (7 by >0.75R, max 2.27R). Cause is
  design, not a stall — `cronHeartbeats` shows `live-rlock-tick` ran **330 times vs 329 expected
  5-minute slots**
- **`Hold` column:** `exitTime` is the reconciler's notice time, not the fill time. Checked against
  5-minute bars: overstates true time-to-stop-touch by ~5 min on average (1.77h vs 1.68h), 0 of 21
  rows off by more than 30 min
- **shipped state: no code changed** — documentation only
- **caveats:** 2.5-day window, **long-only** (no short evidence), single-digit n on most coins and
  sessions; the ledger cannot be reconciled to cash (no starting-balance record — the wallet holds
  unrelated assets, so "up $2.35" is unverified)
