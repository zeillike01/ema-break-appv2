# Full-Stack 15m EMA Trend Gate (75 / 100 / 200) — 3-Month Backtest

**Asked (2026-09-25):** *"How about 100 and 75EMA in 15mins. When you backtest it, bring the whole stack with it — advisors and other gates."*

**Built:** `src/lib/run-fullstack-ema-3month.ts` (`bun run lab:fullstack`) · `data/lab/fullstack-ema-3month.json`. Reuses the gate module, `h4-shadow.ts` and `htf-advisor.ts` — no new gate logic.

**Two results, and the second one is bigger than the question asked:**

1. **The EMA75/100 gate does not help on the stack either.** At every period the role arm deletes winning **longs** (+0.220 / +0.160 / +0.088 R/t on the blocked long cohorts) while deleting losing **shorts**. The two cells that clear the multiplicity bar are short-side effects, and neither survives the random-deletion control.
2. **The 4H advisor is the stack's dominant effect on this entry family, and it is destructive**: it removes **583 trades worth +54.0R** (a +0.093 R/t cohort, ~3× the book's average) and takes the book from +46.9R to **−7.1R**. Every other layer is a rounding error next to it.

---

## 1. What "the whole stack" is here

Rebuilt in the order the live engine applies it, restricted to what klines can carry (the `DEFAULT_CONFIG` layers that are default-ON):

| | layer | source |
|---|---|---|
| L0 | spec: EMA50 break + HL/LH · 4H EMA75 · confirmLag · costs · R-lock 1.5R/0.25/6R | `backtest.ts` |
| L1 | **+H4 gates**: 4H vol climax ≥4× median, big pullback ≥4%, dead pullback ≤1%, RSI(7) heat ≥80 | `h4GateBlocks`, live defaults |
| L2 | **+4H advisor**: divergence/exhaustion, mode `both` (pair + BTC), thresholds LONG 2 / SHORT 1 | `evaluateAdvisor` + `advisorVetoForMode` |
| L3 | **+EMA5/20 hard trend gate** on 15m (ties block) | the live `longTrendGate` |
| L4 | **+stretch 1.5%** ceiling vs EMA5 | live `maxEmaStretchPct` |
| L5 | **+RSI(7) wick guard**, LONG blocked >78 | live `maxRsiLong` |

**Not reconstructible and therefore absent:** the L1 order-book score terms (weight 22/22), funding, spread, `minScore`/`minGap`. **The consequence matters:** the live stack is a *scoring* engine and these gates were tuned against *scored* signals, while this lab applies them to the spec's EMA50-break entry family. Read every layer number as "what this gate does to THIS entry family", not "what the live stack did".

**Both anchors pass, so the layers are the audited code, not a re-derivation:**

- ANCHOR 1 — L0 reproduces `lab:ema200` / `lab:gate3m` baseline exactly: **1618t / +49.100R / +0.030346**.
- ANCHOR 2 — L1 reproduces `lab:gate3m`'s "ALL ON (paper default)" arm: **1384t / +46.944R / +0.033919 / maxDD 79.106** → PARITY OK (`H4GATE_3MONTH_JOURNAL.md` line 39 matches).

## 2. The stack, layer by layer (a layer's `removed` ≠ its flag count)

| layer | n | WR | net R | R/t | PF | maxDD | **removed** | **its net R** | its R/t | flags |
|---|---|---|---|---|---|---|---|---|---|---|
| L0 spec | 1618 | 41.1% | +49.100 | +0.030 | 1.046 | 94.4 | — | — | — | 0 |
| +H4 gates | 1384 | 41.3% | +46.944 | +0.034 | 1.052 | 79.1 | 234 | +2.156 | +0.009 | 234 |
| **+4H advisor** | **801** | 40.0% | **−7.098** | **−0.009** | 0.987 | 80.2 | **583** | **+54.042** | **+0.093** | **695** |
| +EMA5/20 gate | 716 | 39.8% | −6.071 | −0.008 | 0.987 | 81.1 | 85 | −1.027 | −0.012 | 171 |
| +stretch 1.5% | 715 | 39.7% | −9.705 | −0.014 | 0.980 | 81.1 | 1 | +3.635 | +3.635 | 7 |
| +RSI7 wick 78 | 708 | 39.7% | −10.655 | −0.015 | 0.978 | 82.1 | 7 | +0.949 | +0.136 | 15 |

(`removed` is what the layer takes out of the book the previous layers left; `flags` is every candidate it dislikes, including rows already removed — mixing the two is how a layer gets credited with work it never did.)

Full stack vs spec: paired-day **−0.069 R/t, t = −1.12** over 88 days (better on 42/88) — worse, not significantly. It keeps **43.8%** of the book and lowers maxDD 94.4 → 82.1R.

**The advisor line is the finding.** It removes 583 trades whose average is **+0.093 R/t** — the best chunk of the book — and 50% of its removals are not made up by anything. Its own maxDD contribution is negative (79.1 → 80.2R), so it does not even buy drawdown here.

**This is the same sign the live book already recorded**, at ~100× the population: `LIVE_BOOK_TRADE_JOURNAL.md` §3 found the veto population's R/t (+0.11) **better** than the book's (+0.03), a net **−2.29R** cost, and "no discriminating power over whether a live entry stopped out". The fire rates differ for a real reason: the live number is **20 of 111 scored entries (18%)**, this is **695 of 1618 raw spec candidates (43% flags, 42% incremental)** — a pre-scored population is a much smaller target.

Caveats, stated not hidden: the advisor read is reconstructed from klines at the signal candle's open (last 4H bar closed strictly before it — causal, no look-ahead), and like the live journal it assumes a fresh advisor doc; the ledger cannot distinguish the stale-doc fail-open case. The BTC leg covers the window (BTC-4h to 09-18T20:00, whose close is 09-19T00:00). The 1H advisor layer is not reconstructed (live runs it on hourly bars; the stored stack has it off).

## 3. The gate on top of the full stack

Static deletion — the blocked cohort priced against what survives (k=6 cells → bar |t| ≥ **1.89**):

| cell | nBlk | WR | net R | blocked R/t | kept R/t | kept maxDD | blocked−kept (paired-day t) | |
|---|---|---|---|---|---|---|---|---|
| EMA75 P | 10 | 20.0% | −5.413 | −0.541 | −0.008 | 73.2 | −0.222 (t −0.41, 9d) | |
| **EMA75 P+T** | 183 | 40.4% | −0.332 | −0.002 | −0.020 | 59.2 | **−0.322 (t −2.14, 68d)** | CLEARS |
| EMA100 P | 24 | 25.0% | −9.843 | −0.410 | −0.001 | 70.6 | −0.511 (t −1.67, 18d) | |
| **EMA100 P+T** | 255 | 38.4% | −11.981 | −0.047 | +0.003 | 48.6 | **−0.402 (t −2.99, 76d)** | CLEARS |
| EMA200 P | 73 | 41.1% | +1.308 | +0.018 | −0.019 | 75.6 | +0.005 (t 0.03, 44d) | |
| EMA200 P+T | 401 | 38.7% | −15.852 | −0.040 | +0.017 | 29.2 | −0.199 (t −1.38, 73d) | |

### …and per side, which is where it falls apart

| cell | blocked LONGs | their R/t | blocked SHORTs | their R/t |
|---|---|---|---|---|
| EMA75 P+T | 112 | **+0.220** | 71 | −0.352 |
| EMA100 P+T | 151 | **+0.160** | 104 | −0.347 |
| EMA200 P+T | 243 | **+0.088** | 158 | −0.236 |
| EMA75 P | 2 | +0.511 | 8 | −0.805 |
| EMA100 P | 10 | −0.195 | 14 | −0.564 |
| EMA200 P | 44 | +0.126 | 29 | −0.146 |

**On the long side the gate deletes winners at every period** — the same inversion `lab:ema200` found on the bare book (blocked longs +0.079…+0.125 there). On the short side it deletes losers at every period. So the two "CLEARS" cells are **short-side arithmetic**: the blocked cohort's pooled R/t is barely negative (−0.002, −0.047), but the blocked rows cluster on days where the kept rows did well, and the paired-day statistic (equal weight per day, ~3 blocked trades a day) reads that as −0.32 / −0.40 R/t.

**The pooled view and the daily view disagree, and the random-deletion control breaks the tie:**

```
strongest cell = EMA100 P+T · delete 255 of 708 at random, 500 draws
  kept netR +1.3   → random deletion beats it 30.6% of the time
  kept R/t +0.003  → 30.6%
  kept maxDD 48.6R → random lands ≤ it 27.8%
```

A gate with real cohort skill should be beaten ~0% of the time on all three. At 28–31% it is **indistinguishable from deleting 36% of the book at random**, so nothing here is promotable on the strength of the paired-day t alone.

## 4. The distance gradient does not survive the stack

`EMA200_GATE_JOURNAL.md` §5 found a clean monotone gradient on the bare book (longs: R/t −0.100 → +0.317 as the entry moved from <0.5% to ≥8% away from the EMA200). **On the full-stack book the gradient is gone** — it is non-monotone and its sign flips mid-range at every period:

| bucket | EMA75 | EMA100 | EMA200 |
|---|---|---|---|
| <0.5% | +0.071 | +0.044 | +0.018 |
| 0.5–1% | −0.150 | −0.108 | +0.068 |
| 1–2% | −0.040 | −0.092 | −0.014 |
| 2–4% | +0.112 | +0.121 | −0.110 |
| ≥4% | +0.066 | +0.055 | +0.047 |

**Amendment to `EMA200_GATE_JOURNAL.md`:** the "extension floor" follow-up I proposed there is **not supported once the stack is attached** — the bundle it was measured on is not stable under a change of book. Treat that gradient as a bare-spec observation only.

## 5. Book level — and why the sign of the gate flips

Re-simulation (`entryVeto`, blocked candidates free their slot; Δ split into the deletion and the refill):

| arm | n | WR | R/t | maxDD | Δ net R | = deleted | + refill |
|---|---|---|---|---|---|---|---|
| FULL STACK (re-sim) | 812 | 39.7% | −0.019 | 78.4 | −64.487 | −4.732 | — |
| EMA75 P | 803 | 39.9% | −0.014 | 70.6 | +4.286 | −5.413 | +9.700 |
| EMA75 P+T | 645 | 39.1% | −0.035 | 59.8 | −7.136 | −0.332 | −6.804 |
| EMA100 P | 791 | 39.9% | −0.011 | 69.1 | +6.462 | −9.843 | +16.305 |
| EMA100 P+T | 576 | 39.6% | −0.025 | 52.0 | +1.146 | −11.981 | +13.127 |
| EMA200 P | 754 | 39.9% | −0.014 | 71.5 | +4.850 | +1.308 | +3.543 |
| EMA200 P+T | 452 | 41.2% | +0.012 | 31.2 | +20.653 | −15.852 | +36.505 |

Only `EMA200 P+T` produces a positive book (+5.3R, maxDD 31.2 vs 78.4) — and **63% of that is refill** (+36.5R from signals that filled freed slots), with the gate's own contribution (−15.9R of avoided losses) the smaller part. The refill is a path-dependent lottery, not gate skill.

**The warning worth keeping:** the identical gate on the identical window deletes **+28.8R of winners** on the bare spec book (`lab:ema200`) and **−15.9R of losers** on the full-stack book. The gate did not change; the *book underneath it* did. Any result that flips sign when a different set of gates precedes it is an in-sample artifact of the composition, not an edge.

## 6. Verdict and next steps

1. **Don't add a 15m EMA75/EMA100 positional gate.** It deletes winning longs at every period tried; the only positive signal is short-side and fails the random control. `EMA75 P` blocks **10 trades** in 3 months; `EMA100 P` blocks 24 — these are not gates, they are rounding.
2. **The live stack already contains the idea.** `longTrendGate`/`shortTrendGate` compare **EMA5 vs EMA20 on 15m** and are ON for both books. Measured here as its own layer: removes 85 trades worth **−1.027R** (a mildly *useful* layer, and the only stack layer besides the H4 gates that isn't a net negative when measured incrementally).
3. **The real result to act on is the advisor layer.** On this entry family it removes the best half of the book (+0.093 R/t) for a −54R swing and does not reduce drawdown. That is the same direction the live book already recorded (−2.29R on 111 rows) and the DD lab recorded (every veto arm failing its t-bar). Before anything else in this project gets tuned, the advisor's *gate* status deserves a re-measurement on its own — it is currently the single largest documented effect in the stack and its sign is negative in every reconstruction available.
4. **If a trend gate is wanted on the entry timeframe, the evidence points at the exit side or at the EMA *pair*, not at price-vs-a-slow-EMA.** Price position relative to a slow EMA carries ~no information on this book (EMA200 P: t 0.03), which is the third independent time that has been measured.

## 7. Reproduce / caveats

```
bun run lab:fullstack    # 3-month full stack + gate sweep, ~5s, writes data/lab/fullstack-ema-3month.json
```

- 3 months has no L1 order-book snapshots → the score terms are absent; entry selection is held constant, the layers are the only variable.
- The stack is the kline-derivable subset, applied to the spec entry family (see §1) — **not** a live-stack simulation.
- Static deletion cannot back-fill a freed slot; the re-simulation can and does (§5). The gap between them is the refill, and it is large enough to reverse conclusions — never read Δ net R without its two parts.
- `maxDD` is exit-ordered; sub-1R cross-lab differences are measurement noise.
- In-sample: one window, no walk-forward split. The two cells that clear the multiplicity bar fail the random control, which is why nothing was adopted.
