# MISTAKE JOURNAL — full dig, all data collections, ranked by measured R

**Mined 2026-10-06 · deployment `tacit-cow-15` · layer2 543 closed (+138.33R, +$169.02) · window 2026-09-13 → 10-06**
**Reproduce:** `bun run lab:mining` → `data/lab/trade-mining.json`. Every number below is from that ledger unless a lab is named.
**Scope:** all mining files scanned — `data/lab/mining/`, 60+ `run-*-lab.ts` harnesses, 50+ `data/lab/*.json` results, 40+ journals. Prior verdicts are re-stated with their bars, not re-litigated.

**One sentence:** the book is profitable with its mistakes (+138R), every loss lives in the never-armed cohort, and 10 entry levers have been refuted — the remaining prizes are exit management (dead zone +76.7R), the re-entry loop, and the fee drag.

---

## 1. Ranked mistakes (measured R only)

### M1 — Dead-zone exits: winners returned whole (−38.7R realized, +76.7R at stake)
38 rows peaked at ≥1.0R and still stopped out (−1.02R each). Exiting them at +1.00R instead is worth **+76.7R — 55% of the book's entire net** on a ledger counterfactual. 11 of the 38 are in the last 100. Median give-back peak 1.23R, squarely inside the 1.0–1.5R gap between "the lock would have caught it" and "it never armed". **ADDENDUM 2026-10-06 — NOT ARMED, and the counterfactual is an upper bound.** `bun run lab:exit` (fresh: 8,603 scored-stream entries, 19 days, baseline reproduced) prices rung 1.0 with freed slots and truncation: R/t 0.158 vs shipped 0.203 (t=−1.39), worse in BOTH halves (0.076 vs 0.084; 0.210 vs 0.278). The rung family is monotone — lower rung, lower R/t (1.5: 0.203 → 1.0: 0.158 → 0.5: ~0.12) — and nothing beats shipped significantly (only worse-arms clear |t|>2.23). The ledger +76.7R assumes +1R exits with no truncation cost; the replay measures the truncation and it eats the prize. **Status: BLOCKED by the project's own instrument — the kill criterion fired before arming. ADDENDUM 2026-10-06 — scale-out shape tested and REFUTED.** `bun run lab:exit` (same 8,603-entry/19d replay, baseline reproduced on every entry) prices the only open 1.0R shape — bank a fraction at +1.0R, remainder rides the shipped 1.5/0.25/6 runner, adverse-first: 50% scale R/t 0.131 vs shipped 0.203 (t=−4.10, worse in BOTH halves 0.031/0.195 vs 0.084/0.278); 25% scale R/t 0.167 (t=−4.10, both halves worse 0.057/0.237). Both clear the |t|>2.30 look-elsewhere bar in the WRONG direction — the truncation cost eats the prize in every 1.0R shape tested, full or partial. Lock stays 1.5/0.25; M1 closed, no revisit without a new shape.**

### M2 — False breaks: entries that never worked (129 fast deaths, −25.4R, 30% WR)
`durationBucket=fast` (<4 bars): 129 trades, −25.44R. The 12 dead-on-arrival rows never reached +0.15R. This is the entry's honest miss rate — **10 levers refuted** trying to shrink it (vol gate, cooldown, breaker, 4H threshold, veto latch, StochRSI, RSI pullback, heat sizing, 2-sided scoring, stretch floor, stall Rules B/F). Removed sets keep coming out R-balanced. **Status: STRUCTURAL — priced in, do not chase. The book is net +138R with it.**

### M3 — Same-coin re-entry loop (72.7% of all entries; 75.9% of recent ones stopped)
395/543 entries land within 24h of the same coin's prior entry (51.4% stopped full-book). Timing-axis backtest: 2h cooldown is a no-op (blocks 1.1%), 24h+ bites but fails the bar (best t=0.68, pays absolute R for DD). Per-pair reliability feedback untested. **Status: OPEN — needs a ledger-priced per-pair stop-rate gate, then harness.**

### M4 — Fee drag: $146.86 = 87% of net dollars
Median $0.284/trade. Execution is fine (slippage median 0bps, funding $1.42 total); the edge is simply thin per unit of turnover. At this size the book trades partly for the exchange. **Status: STRUCTURAL — sizes with the account, not a knob.**

### M5 — Continuation that stopped continuing (regime, −37.9R last-100)
Peaks stalling in [0.5,1.5) doubled 14.5%→28%; armed rate 31.8%→24%; degradation in every session/regime/coin at once. ATR mix compressed (weekly 0.91→1.06→0.97→0.75%). Not one misfiring gate. **Status: MARKET — answered with exit (M1) + exposure (M3), plus stall shadow tags now recording (`stall-conj`, `stall-low-atr`, PR #21). Both stall rules refuted as gates (t=−0.27/+0.07, OOS sign flips).**

### M6 — Small-cohort bleeds (real but thin)
- High funding (>0.0002): 36 trades, −5.39R, 33% WR. Negative funding fine (+5.78R). Watch, n=36.
- `ldn-ny` session: 108 trades, 0.09 r/t vs 0.27–0.37 elsewhere. Wed (24, −0.25) / Sat (37, +0.04) weak. Likely noise; no action below n≈100 + t-bar.
- Margin Q1 (ambiguous fifth): −2.09R, the only losing quintile — but the veto is dilution (keeps 99.9% net, DD cut below random control). Ranker, not gate.
- RSI 55–70 pocket: −0.374 r/t (n=84) while ≥70 recovers (+0.055). Watch for a floor candidate, not a ceiling cut (78/80 ceilings stay).

### M7 — Short side: unvalidated and now silent (31 trades, +3.3R, 0 since 09-17 13:33)
58% stop rate historically on 31 trades; then 495 entries with zero shorts — the gate stack (`shortTrendGate`, `shortFlowGate`, `btcRegimeDownBlock`) rejects everything and nothing records why. **Status: BLIND — new rejection logging (PR #19) has no trades to prove itself on yet (book idle since 10-06 00:18).**

### M8 — Plumbing gaps (unanswerable questions, not R)
- 6 fields at 0/543: `volRatioAtEntry`, `pairVsBtc1h`, `rollingWr20`, `consecutiveStreak`, `openInterestDelta`, `btcBetaAtEntry`. Instrumented (PR #19/#21 deploy green) but zero new trades since — coverage still 0%.
- `maeR`/`timeToMfe`/`timeToMae`/`entrySlippageBps`/`fundingCostUsd` 46%; `ubiAtDecision` 32%; `d1StochK` 8%. Last-100 has zero excursion timing (r-lock path skips kline scans).
- 61.7h entry gap (09-29→10-02) unexplained; kline cache ends 09-12/25 (no local replay of the drawdown); breaker trigger live (wr20 0.25 < 0.3) but `breakerEnabled: false`; account doc drifts from the ledger it summarizes.
- Live book: 143 closed, −9.33R, idle since 09-28. Only real-size sample is negative.

## 2. Acquitted (measured, not mistakes)
Spread (0.023 vs 0.021%), imbalance (0.504 vs 0.508), funding ≈0, execution lag (3.1 min, 0% bar-late, chase 0.013% = 0.22× fee), stretch ceiling (hot entries win: D9 78% WR +0.94R), RSI ceiling (≥70 cohort positive), sessions overall, ATR gate shape (0.6–1% sweet spot already held by the armed vol floor).

## 3. Tuning order (falsifiable, cheapest first)
1. **Arm 1.0R on paper** (M1, +76.7R prize). Kill criterion: ≥1.5R-peak cohort r/t degrades.
2. **Per-pair stop-rate cooldown** (M3). Price on ledger, then harness, bar-gated.
3. **Stall/UBI/LSI/RSI-pocket shadow watch** (M5/M6) — re-price at n≥30 tagged closes, t≥2.5.
4. **Breaker decision**: enable it or record why off (trigger live now).
5. **Plumbing**: refresh kline cache to book end-date, reconcile account doc, backfill `volRatioAtEntry` via `paperTrading:backfillKlineFields`.
6. **Do NOT**: touch entry score, stretch/RSI ceilings, ATR floor, or any 11th entry lever without a pre-registered harness win.

*Source: `bun run lab:mining` 2026-10-06 + `backtest:stallrule` + `run-ema-shape-lab` + `run-signal-fill-lab` + `run-entry-family-lab` outputs in this session. Nothing here changes live behavior.*
