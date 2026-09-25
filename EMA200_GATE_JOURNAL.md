# 15m EMA200 Support/Resistance Gate — 3-Month Backtest

**Asked (2026-09-25):** *"How about we make another gate in the 15 mins tf? Don't take long when the price is below 200EMA and it's acting as resistance. Long only if it's acting as support and below the price. Mirror in short. Then backtest it for 3 months."*

**Built:** `src/lib/ema200-structure.ts` (the gate) · `src/lib/__tests__/ema200-structure.test.ts` (18 tests) · `src/lib/run-ema200-gate-3month.ts` (`bun run lab:ema200`) · `data/lab/ema200-gate-3month.json`.

**Verdict: do not wire this into the entry path. The position clause is inert on this book, and the role clause ("acting as support") is an anti-signal on the long side — it keeps the losing half of the long book.** No cell in the sweep clears the multiplicity bar; the one direction with a real edge signal (shorts) is the side the account does not trade.

---

## 1. What the rule actually contains

The sentence packs two different filters, so they are tested separately:

| arm | meaning | how it reads |
|---|---|---|
| **P** position | price on the trade's side of the EMA | `close > EMA200` for a LONG |
| **T** role | the EMA *acted* as support/resistance | a candle wicked into the EMA zone (tol %) and closed back off it within N candles |
| **S** slope | the EMA points the trade's way | EMA rising for LONG / falling for SHORT |
| **X** extension | not already stretched | \|close−EMA\| ≤ maxExtensionPct |

Read at the **signal candle's close** (the first moment the decision is knowable), EMA built by the engine's own `calculateEMA`, costs and `confirmLag` on. A null (warm-up) read **allows**, matching `one-hour-rejection.ts`.

**Gotcha pinned in the module:** a touch window wider than `maxTouchAgeBars + 1` is inert — the age test already rejects anything older. My first sweep had a `lookback 10 / age 1` cell that reproduced `lookback 20 / age 3` **exactly** (1323 blocked, +26.000R, to the digit). The role arm therefore has two honest readings, not one:

- **tight** — the EMA is being tested *right now*: within 0.35% of it, in the last 3 candles.
- **loose** — it was tested *recently*: within 1%, in the last 10 candles (~2.5h).

## 2. Window and baseline — validated against the sibling labs

2026-06-19 → 2026-09-19, 92 days, 25 pairs, 225,493 15m bars, identical BASE to `lab:gate3m`.

| | n | WR | net R | R/t | PF | maxDD |
|---|---|---|---|---|---|---|
| baseline (gate off) | 1618 | 41.1% | +49.100 | **+0.030** | 1.046 | 94.4 |

This reproduces `data/lab/h4gate-3month-lab.json` **exactly** on n, WR, net R, R/t and PF — so this is literally the same book the 4H-gate and chop gates were priced on. `maxDD` differs by 0.26R (94.38 vs 94.12) on an identical trade set; maxDD is exit-ordered, so sub-1R cross-lab DD gaps are measurement noise, not results.

## 3. Result: the position clause does nothing (it is the rule's headline)

| cell | nBlk | WR | net R | blocked R/t | kept R/t | blocked−kept (paired-day t) |
|---|---|---|---|---|---|---|
| **P** | 119 | 40.3% | **+0.168** | **+0.001** | +0.033 | +0.007 (t **0.04**, 59d) |

"Don't take a LONG below the 200EMA / mirror in SHORT" removes **7.4%** of the book, and the population it removes is **flat** (+0.168R over 119 trades). Per side: 69 longs worth **+0.017** R/t, 50 shorts worth **−0.019**. There is no loser cohort here to delete.

Why so few: the book's longs are almost never below the 15m EMA200 — see §5.

## 4. Result: the role clause is the opposite of a filter on longs

Blocked-population pricing (a gate is only worth its deletions; `t` bar for k=8 cells is **2.04**):

| cell | nBlk | blocked R/t | kept R/t | blocked−kept t | |
|---|---|---|---|---|---|
| P+S | 192 | +0.042 | +0.029 | 0.60 | deletes *above*-average trades |
| P+T(tight) | 1323 | +0.020 | +0.078 | −0.47 | |
| P+T(loose) | 966 | +0.030 | +0.031 | −0.80 | indistinguishable |
| P+S+T(loose) | 1039 | +0.035 | +0.021 | −0.10 | |
| P+S+T+X(loose) | 1058 | +0.030 | +0.030 | −0.35 | |
| **T(loose) longs** | 503 | **+0.125** | −0.012 | −0.46 | deletes the **best** cohort in the book |
| **T(loose) shorts** | 463 | **−0.073** | +0.072 | **−1.61** | directionally right, **fails** the bar |

Per side, the same split on every role cell: the blocked **longs** are worth **+0.079…+0.125 R/t** (2.6–4.2× the book's +0.030) while the blocked **shorts** are worth **−0.038…−0.073**. So the mirrored rule is real on shorts and inverted on longs — and even the short side (t −1.61) does not clear 2.04.

**Priced on the long half alone — the only book this account actually runs** (115 live rows, zero shorts):

| | nLong | WR | net R | R/t | maxDD |
|---|---|---|---|---|---|
| BASELINE longs | 782 | 40.8% | +35.734 | **+0.046** | 79.7 |
| after P | 713 | 41.0% | +34.595 | +0.049 | 75.9 |
| after P+S | 670 | 41.2% | +34.314 | +0.051 | 85.4 |
| after **P+T(tight)** | **131** | 35.1% | **−15.820** | **−0.121** | 33.8 |
| after **P+T(loose)** | **279** | 36.2% | **−27.076** | **−0.097** | 53.3 |
| after P+S+T+X(loose) | 225 | 36.4% | −22.862 | −0.102 | 49.2 |

The role arm does not trim the long book — it **inverts** it: +35.7R/+0.046 becomes −27.1R/−0.097. Under the rule as written, 64–83% of the longs are vetoed, and the survivors are the ones that lose.

## 5. Why — the distance gradient (the finding worth keeping)

Measured on the same window: the **median 15m bar sits 1.49% from its EMA200** and only 4.4% of bars are more than 8% away. The traded longs sit **further** out (p50 2.31%, p90 7.33%, 8.8% beyond 8%) — and R/t rises monotonically with that distance:

| \|close−EMA200\| at entry | nLong | WR | net R | **R/t** | maxDD |
|---|---|---|---|---|---|---|
| <0.5% | 83 | 36.1% | −8.301 | **−0.100** | 21.7 |
| 0.5–1% | 102 | 36.3% | −12.716 | **−0.125** | 26.6 |
| 1–2% | 167 | 39.5% | −3.235 | −0.019 | 21.7 |
| 2–4% | 226 | 41.2% | +11.678 | +0.052 | 37.8 |
| 4–8% | 135 | 45.9% | +26.406 | +0.196 | 17.9 |
| ≥8% | 69 | 44.9% | +21.902 | **+0.317** | 6.2 |

The three nearest buckets — 352 longs, **45% of the long book** — are all negative (−24.3R); the three farthest (430 longs) are all positive (+60.0R).

That is the mechanism behind §4, and it is the opposite of the premise: **"the EMA200 is right under the price, acting as support" marks the worst place this book can enter.** An entry hugging the 15m EMA200 means the whole move is still at the long-term average — a reclaim/reversal attempt — while the shipped logic (EMA50 break + confirmed HL + 4H EMA75) only pays when it catches an established trend. The rule asks the entries to crowd into the losing half of their own distribution.

## 6. Book level — honest re-simulation, and the refill trap

`entryVeto` re-runs the engine so blocked candidates free their slot for the next signal. Δ net R is split into its two causes, because only one of them is gate skill:

| arm | n | R/t | maxDD | Δ net R | = deleted | + refill |
|---|---|---|---|---|---|---|
| P | 1518 | +0.041 | 87.1 | **+13.211** | +0.168 | **+13.044** |
| P+T(loose) | 692 | +0.053 | 69.0 | **−12.697** | +28.793 | −41.490 |
| P+S+T+X(loose) | 605 | +0.042 | 61.8 | **−23.779** | +32.262 | −56.041 |
| BASELINE | 1618 | +0.030 | 94.4 | 0.000 | — | — |

Only the **P** arm looks like an improvement (+13.2R), and **98.7% of it is the refill lottery** — the deleted cohort itself is worth +0.17R. Nothing about deleting those 119 trades earned that money; the freed slots happened to catch better signals. Both role cells make the book **worse**, and their decompositions show why: they delete a cohort worth +29…+32R and then refill it with trades that lose 41–56R.

**Matched-random-deletion control** (delete 966 at random from 1618, 500 draws, arm = P+T(loose)):

- kept netR 20.3 → random deletion beats it **47.4%** of the time
- kept R/t +0.031 → beaten **47.4%** of the time → **the gate is indistinguishable from deleting 60% of the book at random**
- kept maxDD 66.5R → random deletion lands ≤ it **90.2%** of the time → the DD reduction is book shrinkage

## 7. Stability

| month | n base/gated | R/t base | R/t gated | Δ |
|---|---|---|---|---|
| 2026-06 | 220 / 82 | +0.012 | +0.072 | +0.059 |
| 2026-07 | 528 / 231 | −0.065 | −0.128 | −0.063 |
| 2026-08 | 515 / 212 | +0.045 | +0.021 | −0.023 |
| 2026-09 | 355 / 127 | +0.163 | +0.311 | +0.148 |

Sign flips month to month. The gated book's appeal (R/t +0.053 on 692 trades, maxDD 69 vs 94) is concentrated in September and is not a mechanism.

## 8. What to do instead

1. **Don't ship it.** No cell clears the bar; the long half inverts; the random control matches it.
2. **If the objective is "minimal drawdowns," this is the wrong lever.** It halves the long book's DD by deleting 64–83% of it while turning its R/t negative — a smaller book, not a better entry. The exit sweep's already-measured lever (arming rung 1.5R → 0.5–0.75R) cuts drawdown while keeping a positive R/t, and stays the better candidate.
3. **The one live-relevant signal is the distance gradient (§5)** — on the long side, distance from the 15m EMA200 looked like a **ranking variable**, suggesting an **extension floor** (skip longs closer than ~2% to the EMA200) rather than a support requirement.

   > **AMENDMENT (same day, `FULLSTACK_EMA_GATE_JOURNAL.md` §4).** That gradient **does not survive the stack.** With the H4 gates + 4H advisor + EMA5/20 + stretch + RSI guard layered underneath, the gradient is non-monotone at all three periods (EMA200: +0.018 / +0.068 / −0.014 / −0.110 / +0.047). And the same gate flips sign with the book: the identical `P+T` arm deletes **+28.8R of winners** here and **−15.9R of losers** on the full-stack book. Treat §5 as a bare-spec observation, not a finding, and do **not** build the extension floor on it.
4. **The mirrored clause is the one worth a forward record** — on shorts it deletes a −0.073 R/t cohort (t −1.61). But the account has taken **zero shorts in 115 live rows**, so it gates a book that does not exist yet. Fixing the long-only/shorts-missing asymmetry remains the larger lever.
5. Note the redundancy: the strategy already has a positional higher-timeframe filter (4H EMA75) and two refuted chop mechanisms (`chop-gate.ts` ER floor, `displacement.ts` structure confirmation). A third positional filter at the entry timeframe inherits the same problem — position alone carries no information here (t 0.04).

## 9. Reproduce / caveats

```
bun run lab:ema200      # 3-month sweep, ~2s, writes data/lab/ema200-gate-3month.json
bun run test src/lib/__tests__/ema200-structure.test.ts
```

- 3 months has **no L1 order-book snapshots**, so this prices the kline-derivable gate only; entries are held constant between baseline and gated books.
- Static deletion cannot back-fill a freed slot; the re-simulation can. Both are reported above, and they disagree — that disagreement (§6) is the reason the re-simulation exists.
- The live book (115 closed rows) was **not** re-derived here; this is a 3-month kline replay, not a live-book result.
- `maxDD` is exit-ordered; treat cross-lab differences under ~1R as noise.
