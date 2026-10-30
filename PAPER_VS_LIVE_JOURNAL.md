# PAPER vs LIVE — why is the paper book profitable and the live book bleeding?


**Pulled:** 2026-09-25T07:19:24.113Z
**Live window:** 2026-09-19T17:03 → 2026-09-25T00:18
**Multiplicity bar (k=3 arms):** |t| ≥ 1.482

## 1. Census — the two books as the ledgers record them

| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |
|---|---|---|---|---|---|---|---|---|---|---|
| paper (all) | 403 | 51.9% | +159.84 | +0.397 | 5.69 | 1.71 | -1.020 | 0.074 | 5.26 | 18.6 |
| live (all) | 115 | 36.5% | +0.87 | +0.008 | 0.06 | 1.80 | -1.024 | 0.069 | 2.33 | 22.6 |

Paper: 403 closed, 51.9% WR, **+159.84R**, 0.397R/t, t 5.69, maxDD 18.6R, fees $98.55 (0.074R/trade).
Live: 115 closed, 36.5% WR, **+0.87R** gross, 0.008R/t, t 0.06, maxDD 22.6R, fees $1.16 (0.069R/trade).

**The exit ladder is not the difference.** The books pay almost the same per win and per loss:

| | avg win | avg loss | payoff ratio | breakeven WR | actual WR | cushion |
|---|---|---|---|---|---|---|
| paper | 1.71R | -1.020R | 1.68 | 37.3% | 51.9% | 14.5 pts |
| live | 1.80R | -1.024R | 1.76 | 36.3% | 36.5% | 0.3 pts |

Holding time differs by 2.26x (paper 5.26h, live 2.33h) and the universes differ by 3.5x in count (30 coins vs 9).

Exit families:

| book | family | n | netR | mean R |
|---|---|---|---|---|
| paper | Stop Loss | 194 | -197.83 | -1.02 |
| paper | Take Profit | 90 | +153.00 | 1.70 |
| paper | Trail Lock | 119 | +204.67 | 1.72 |
| live | Stop Loss | 71 | -72.68 | -1.02 |
| live | Take Profit | 6 | +11.96 | 1.99 |
| live | Trail Lock | 27 | +47.65 | 1.76 |
| live | Closed off-engine (fill matches no bracket) | 11 | +13.94 | 1.27 |

Live universe (9): APT, AVAX, DOGE, HYPE, INJ, PUMP, SUI, TAO, TIA

Excluded from every comparison below: the paper table's **proxy** book — 40 closed trades, +6.11R, variant `proxy-v5-btcregime`, last entry 2026-09-18. It is a different strategy (own EMA/macd config, BTC-regime variant), not a paper twin of live, and it stopped trading before the live window opened. Paper figures in this document are `book=layer2` only (403 closed).

## 2. Like-for-like — paper restricted to the live window, side and universe

| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |
|---|---|---|---|---|---|---|---|---|---|---|
| paper LONG, live window | 264 | 48.5% | +84.00 | +0.318 | 3.61 | 1.74 | -1.020 | 0.079 | 3.69 | 17.6 |
| paper LONG, live window+universe | 134 | 50.0% | +51.49 | +0.384 | 3.05 | 1.79 | -1.020 | 0.079 | 2.84 | 13.8 |
| live (all long) | 115 | 36.5% | +0.87 | +0.008 | 0.06 | 1.80 | -1.024 | 0.069 | 2.33 | 22.6 |

Paper on the live book's own coins, in the live book's own window, on the live book's own side: **51.49R over 134 trades (0.384R/t)**. Live: **0.87R over 115 (0.008R/t)**. The universe explanation is refuted — the coins live trades are the ones paper made its money on, and the trade counts are within 17% of each other.

Per-coin, paper LONG inside the live window (live's coins marked *):

| coin | paper n | paper R/t | paper netR | live n | live R/t | live netR |
|---|---|---|---|---|---|---|
| ADA | 8 | 1.16 | +9.29 | — | — | — |
| APT * | 14 | 0.24 | +3.35 | 13 | -0.37 | -4.82 |
| ARB | 8 | 0.90 | +7.19 | — | — | — |
| AVAX * | 14 | 0.21 | +2.99 | 12 | -0.16 | -1.95 |
| DOGE * | 14 | 0.51 | +7.13 | 12 | 0.42 | +5.05 |
| DOT | 10 | -0.49 | -4.90 | — | — | — |
| HYPE * | 5 | 0.56 | +2.81 | 2 | 0.36 | +0.71 |
| INJ * | 16 | 0.02 | +0.30 | 10 | -0.18 | -1.83 |
| LINK | 6 | -0.20 | -1.21 | — | — | — |
| NVDA | 1 | -1.02 | -1.02 | — | — | — |
| ONDO | 7 | -0.31 | -2.14 | — | — | — |
| PENDLE | 8 | 0.31 | +2.50 | — | — | — |
| PONS | 2 | 0.30 | +0.59 | — | — | — |
| PUMP * | 13 | 0.77 | +10.07 | 13 | 0.55 | +7.15 |
| PYTH | 5 | 0.27 | +1.36 | — | — | — |
| RENDER | 12 | 0.35 | +4.24 | — | — | — |
| SEI | 10 | -0.42 | -4.23 | — | — | — |
| SOL | 7 | 0.42 | +2.92 | — | — | — |
| SPCX | 3 | -0.01 | -0.04 | — | — | — |
| SUI * | 20 | 0.77 | +15.37 | 18 | 0.43 | +7.82 |
| TAO * | 20 | 0.38 | +7.56 | 18 | -0.09 | -1.61 |
| TESLA | 1 | 1.28 | +1.28 | — | — | — |
| TIA * | 18 | 0.11 | +1.90 | 17 | -0.57 | -9.65 |
| WIF | 16 | 0.41 | +6.61 | — | — | — |
| WLD | 6 | 0.04 | +0.26 | — | — | — |
| XAG | 3 | -0.19 | -0.57 | — | — | — |
| XRP | 8 | 0.91 | +7.27 | — | — | — |
| ZEC | 9 | 0.34 | +3.08 | — | — | — |

## 3. Match and decomposition — where the R actually goes

Join key: same coin, same side, |entryTime delta| ≤ 120s.

| book | n | WR | netR | R/t | t | avg win | avg loss | fee R | hold h | maxDD |
|---|---|---|---|---|---|---|---|---|---|---|
| live matched | 56 | 35.7% | -2.83 | -0.051 | -0.27 | 1.70 | -1.022 | 0.065 | 2.44 | 15.7 |
| paper twin of those | 56 | 39.3% | +6.57 | +0.117 | 0.59 | 1.87 | -1.020 | 0.078 | 2.57 | 12.8 |
| live unmatched (no paper twin) | 59 | 37.3% | +3.70 | +0.063 | 0.32 | 1.89 | -1.026 | 0.072 | 2.22 | 15.6 |
| paper unmatched (no live twin) | 208 | 51.0% | +77.43 | +0.372 | 3.79 | 1.71 | -1.020 | 0.079 | 4.00 | 12.9 |

**56 of 115 live trades have a paper twin (48.7%).** On the twins live gives up **9.40R** (0.168R per trade): live WR 35.7% vs paper's 39.3% on identical signals and identical brackets — though §3b shows every R of that give-up dates from before 2026-09-22 and reverses after it. Paper's unmatched 208 trades are worth **+77.43R** (0.372R/t) — the live book never took them.

**Sensitivity — why the join key matters.** A loose ±15 min signal-time join would report 68 twins and 17.96R of give-up, and would put paper's twin stops at 0.35R/trade. It is wrong: on a pair that signals every 15m it pairs a live stop-out with whatever paper trade happened to be nearest, including paper WINNERS. The strict entry-time join is the one used everywhere below.


Matched-trade direction (a uniform execution cost would show one-sided, small deltas):

| | n | live R | paper R | delta |
|---|---|---|---|---|
| live better | 19 | 1.52 | -0.67 | 2.19 |
| live worse | 22 | 7.93 | 19.52 | -11.59 |
| tie | 15 | -12.28 | -12.28 | 0.00 |

Entry lag live−paper: mean -2.7s (median -3.0s) — the live book is not late.
Entry price gap: mean 0.12 bps in live's disfavour = 0.0008R/trade of entry drag (0.05R over the matched set).

Matched trades by exit family (live vs its own twin):

| live family | n | live netR | paper netR | delta |
|---|---|---|---|---|
| Stop Loss | 36 | -36.80 | -27.90 | -8.90 |
| Trail Lock | 12 | +21.06 | +22.27 | -1.21 |
| Take Profit | 4 | +7.97 | +8.00 | -0.03 |
| Closed off-engine (fill matches no bracket) | 4 | +4.94 | +4.19 | 0.74 |

**Decomposition of the gap** — three disjoint sets of trades, so the terms add:

| term | n | R | share of gap |
|---|---|---|---|
| paper netR, live window, LONG | 264 | 84.00 | — |
| live netR | 115 | 0.87 | — |
| **gap** | | **83.12** | **100%** |
| ↳ paper signals live NEVER took (P\L) | 208 | +77.43 | 93.1% |
| ↳ same signal, worse outcome (P∩L) | 56 | +9.40 | 11.3% |
| ↳ live signals paper never took (L\P) | 59 | -3.70 | -4.5% |
| **check (sums to the gap)** | | **83.12** | |

Cross-cut of the 208 never-taken paper signals (NOT additive — it is a slice of the row above):

| slice of P\L | n | netR | R/t |
|---|---|---|---|
| on coins live never trades | 130 | +32.50 | 0.250 |
| on live's OWN coins, live still skipped | 78 | +44.92 | 0.576 |

Memo, not a term: live fees are 0.069R/trade (-7.93R) and paper's are 0.079R/trade (-20.88R) — the paper book pays MORE fee per unit of risk, so costs cannot be the explanation.

### 3b. The execution term, split at the paper stop-fidelity fix (2026-09-22)

| era | matched n | paper R | paper WR | live R | live WR | live give-up |
|---|---|---|---|---|---|---|
| pre-fix (entries before 09-22) | 36 | +18.56 | 52.8% | +8.00 | 44.4% | 10.55 |
| post-fix (09-22 onward) | 20 | -11.99 | 15.0% | -10.83 | 20.0% | -1.16 |

**The entire execution term is pre-fix.** Before 2026-09-22 live gave up 10.55R on 36 identical signals — the wick-stop artifact `lab:stopfidelity` already priced (12 of 335 paper rows were booked as wins after a bar traded through their own stop, worth −35.1R). Since the fix, on 20 identical signals the live book is **1.16R AHEAD of paper** (-10.83R vs -11.99R) on a higher hit rate (20.0% vs 15.0%). Both books are underwater in that era; they are underwater by the same amount.

So the matched term is not a live-book defect to fix. It is a paper-book measurement bias that has already been fixed, and the 09-22+ rows are the first honest read of the two engines against each other: **on the same signal, the real-money book is at parity with the simulated one.** That is also why the paper book's headline R/t (0.40 all-time, 0.32 in-window) should not be read as achievable — the stopfidelity lab's bar-accurate restatement of the same book was +0.356R/t, not +0.461.

## 4. Why live skipped them — the two books are not configured the same way

The 208 never-taken paper signals are not a mystery: the live broker runs a longer admission gate list than the paper engine, and the two books read **different stored config rows** in `strategyConfig` (paper reads `"ema-momentum"`, live reads `"live"`). The knobs that can change WHICH signals are admitted:

| knob | paper row (`ema-momentum`) | live row (`live`) | what it does to admission |
|---|---|---|---|
| `blocklist` | ENA, JASMY (2) | **21 pairs** incl. ADA, WIF, DOT, XRP, RENDER, ARB, ZEC, ONDO, WLD, SEI, LINK, PENDLE, PYTH | a listed pair is refused outright, before any signal is scored |
| `longSessions` | `[]` (all five) | `asia, london, ny, late` — **`ldn-ny` blocked** | LONG entries in the London–NY overlap are refused |
| `advisor1hEnabled` | **absent → off** (`=== true` in `resolveConfig`) | **true**, btc mode, 3.5v LONG | a live-only 1H advisor layer — see `MISSED_GATES_JOURNAL.md` §2b: it fired **0 of 49** recorded hours |
| `h4PullbackBigBlock` / `h4PullbackDeadBlock` | **true / true** | absent (default off) | live is the PERMISSIVE book on the 4H pullback clauses |
| `btcRegimeLongSlopeMin` | 1 | absent → **now read (2026-10-25)** | paper was the STRICTER book on BTC long-slope; `processPairLive` never read the knob, so the down-block was live's only long blocker. Closed by wiring the same floor into the live path (0 = off, fail-open). |
| `htfGateLong/Short` + `htfLongEma` | true/true, 4h EMA75 | true/true, 4h EMA75 | identical |
| `btcRegimeEnabled` / `btcRegimeDownBlock` | true / true | true / true | identical (both enforce in `strategyEngine` and `processPairLive`) |
| `allowLong` / `allowShort` | true / true | true / true | identical — the 0-short live book is signal scarcity in this window, not a switch |
| `chaseGuardEnabled` | false | absent → **false** | OFF on both — cannot have blocked anything |
| `maxNetBtcBeta` | 0 | absent → **0** | beta cap OFF on both (`> 0` arms it) — cannot have blocked anything |
| `liveBreakerEnabled` | false | **false** | OFF on both — the live circuit breaker did not run |

Attributing the 208 never-taken signals to the gates that are reconstructible from the ledger itself:

| slice of P\L | n | netR | R/t | WR |
|---|---|---|---|---|
| on a pair the live row blocklists | 123 | +29.58 | 0.241 | 46.3% |
| off the live blocklist | 85 | +47.85 | 0.563 | 57.6% |
| in a session the live row refuses (`ldn-ny`) | 43 | +11.32 | 0.263 | 48.8% |

**The blocklist is the single largest identified cause, and the 09-22 union closed it on the paper side.** 123 of the 208 missed signals (29.6R of paper's 77.4R) were on pairs the live row refuses to trade at all. `strategyEngine.getConfig` gained a read-time union on 2026-09-22, so the paper row now inherits the live list and stops offering them too. The price of that parity is in the same table: the blocklisted slice returned 0.241R/t against 0.563R/t for the rest of the missed set, so both books are now giving up a mildly positive cohort — smaller than the cost of running two different strategies, but not zero. The missed set also splits sharply at the stamp:

| era | paper in-window | paper-only (missed) | missed R/t | matched (both took) | paper R | live R |
|---|---|---|---|---|---|---|
| before the parity stamp (09-19 → 09-22) | 170 | 130 | 0.437 | 40 | 14.48 | 4.01 |
| after the parity stamp (09-22 →) | 94 | 78 | 0.265 | 16 | -7.91 | -6.84 |

Two honest limits on that table. (1) The blocklist stamp is a *config* timestamp, not a per-signal record: the live list was written at 2026-09-19T04:27Z and the union landed 2026-09-22, so the rows between those dates are the overlap and the split is a bracket, not a boundary. (2) The remainder — the missed signals on pairs NEITHER row blocks — is not attributable from the ledger alone, because the gates that could have taken them read state a paper row does not carry.

**That remainder is now measured.** `bun run lab:missedgates` (`MISSED_GATES_JOURNAL.md`) replays the live broker's whole admission path over all 208 missed signals and attributes each to the first gate that fires, using the shipped detectors and the recorded `advisorTicks` state. The result: **blocklist 123 · 1h cooldown 21 · session block 16 · 4H advisor 1 · 1H advisor 1 · unexplained 46.** So the three knobs in the table above plus the live-state cooldown own 160 of the 208, the live-only 1H advisor layer fired in **0 of 49** recorded hours (BTC's long vote peaked at 3 against a 3.5 threshold), and the 46-signal residual is worth only +0.139R/t — the case for instrumenting the live path is about knowledge, not about recovering missed profit.

What the ledger can say without guessing: the missed-and-profitable set is **concentrated in breakouts the live book's extra gates refuse**, and the one gate we can name (the blocklist) was refusing 59% of them. That is a configuration divergence, not a market regime and not an execution fault — the two books were never running the same strategy, so "paper works, live doesn't" was comparing two different books.

## 5. Re-simulation — the live book's structural constraints, replayed with freed-slot refill

Each arm walks the paper signal stream in time order, admits a signal only if a slot is free, and lets a later signal take a slot as it frees. A blocked entry contributes no state.

| arm | kept | kept% | netR | R/t | WR | maxDD | vs paper base | random-control percentile (netR) |
|---|---|---|---|---|---|---|---|---|
| A0 paper LONG in-window (base) | 264 | 100.0% | +84.00 | +0.318 | 48.5% | 17.6 | +0.00 | — |
| A1 + 7-slot cap (live's maxOpenPositions) | 166 | 62.9% | +44.17 | +0.266 | 46.4% | 12.5 | -39.83 | 21.9% |
| ↳ blocked by this arm | 98 | 37.1% | +39.83 | 0.406 | 52.0% | 18.0 | +39.83 removed | random keeps a WORSE netR in 78.1% of draws |
| A2 + live 9-coin universe | 134 | 50.8% | +51.49 | +0.384 | 50.0% | 13.8 | -32.50 | 77.0% |
| ↳ blocked by this arm | 130 | 49.2% | +32.50 | 0.250 | 46.9% | 12.2 | +32.50 removed | random keeps a WORSE netR in 23.1% of draws |
| A3 + cap + universe | 132 | 50.0% | +48.48 | +0.367 | 49.2% | 13.8 | -35.52 | 71.0% |
| ↳ blocked by this arm | 130 | 49.2% | +32.50 | 0.250 | 46.9% | 12.2 | +32.50 removed | random keeps a WORSE netR in 28.9% of draws |

**Reading.** A constraint earns its place only if deleting the same number of trades at random does at least as well. Percentile is the arm's netR among 2000 volume-matched random deletions: a low percentile means the arm's own selection is worse than chance, a high one means it kept better-than-random trades.

**Cap sweep on live's own universe** — same replay, cap varied from the live default 3 to the UI ceiling 20:

| cap | kept | netR | R/t | WR | maxDD | blocked (n / netR / R/t) | random-control percentile |
|---|---|---|---|---|---|---|---|
| 3 | 82 | +31.32 | 0.382 | 50.0% | 9.8 | 52 / +20.17 / 0.388 | 50.0% |
| 5 | 116 | +36.97 | 0.319 | 48.3% | 14.5 | 18 / +14.52 / 0.807 | 9.3% |
| 7 ← live | 132 | +48.48 | 0.367 | 49.2% | 13.8 | 2 / +3.01 / 1.507 | 20.4% |
| 10 | 134 | +51.49 | 0.384 | 50.0% | 13.8 | 0 / +0.00 / — | — |
| 15 | 134 | +51.49 | 0.384 | 50.0% | 13.8 | 0 / +0.00 / — | — |
| 20 | 134 | +51.49 | 0.384 | 50.0% | 13.8 | 0 / +0.00 / — | — |

## 6. The number the question turns on

Holding the live book's own payoff (avg win 1.80R, avg loss -1.024R, breakeven WR 36.3%) and substituting the paper in-window LONG hit rate (48.5%):

> live at its own WR: **0.87R** · live at paper's WR: **36.59R** over 115 trades.

So 35.7R of the live book's shortfall is a **hit-rate** deficit, not a payoff, fee or sizing deficit: identical brackets, 12.0 points fewer winners.

## 7. What would actually settle it

The decomposition says 93% selection / 11% execution / -4% live-only — and §3b then removes the execution term from the indictment: it is a pre-2026-09-22 paper artifact, not a live fault. What is left is **almost entirely selection, and selection is currently unmeasured on the live side.** In order:

1. **Persist the live broker's rejection record the way paper already does.** `strategySignals` carries `entered`, `veto` and the full numeric vector on rejection rows; the live path has no equivalent. Writing the same row shape on every live candidate would turn "which gate ate the missed set" from an argument into a query. This is the single highest-value change on this list and it costs one insert per candidate per scan.
2. **Re-run this lab after it lands, split the missed signals by the recorded veto.** The blocklist accounts for the largest named share; the advisor vetoes, stretch cap, beta cap, cooldown, chase guard and breaker account for the rest. If one of them owns most of the missed-and-profitable set, that gate is the bug — and the current evidence (a gate that would have to fire preferentially on the strongest breakouts) points at the momentum-side vetoes: ema-stretch, the HTF/1H advisor vetoes, and the score margin.
3. **Do not change the ladder, the fees, the universe or the cap in response to this.** Each is measured above and none of them explains the gap. The exit sweep already fixed the ladder; the cap sweep shows the cap is inert on this universe; §3b shows the two books are at parity on identical signals since 09-22.
4. **Sample size discipline.** Live is 115 trades at t 0.06. Nothing in this document establishes a live edge or a live lack of one; it establishes that live and paper are not comparable as they stand. The paper book's own t is 5.69 over 403 trades, and its edge is concentrated in two days (2026-09-21 +56R, 2026-09-18 +51R) — a concentration worth keeping in mind before treating 160R as a property of the strategy rather than of the fortnight.

## 8. How this was run

```
{ echo '#LIVE';  bun convex data liveTrades  --limit 1000 --format jsonLines;
  echo '#PAPER'; bun convex data paperTrades --limit 3000 --format jsonLines; } \
  | bun run lab:papervslive
```

Snapshot: 2026-09-25T07:19:25.433Z · live 115 closed rows (2026-09-19T17:03 → 2026-09-25T00:18) · paper `layer2` 403 closed rows (2026-09-13T23:31 → 2026-09-25T06:37) · 115 live rows joined on (coin, side, |entryTime| ≤ 120s) · no row excluded, no row imputed · artifact `data/lab/paper-vs-live.json` · zero engine, config or schema changes; this lab reads two ledgers and two stored config snapshots and writes one markdown file.

