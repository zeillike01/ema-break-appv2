# ADVISOR REPRICE JOURNAL — the enforced 4H advisor faces its own bar

**Run:** 2026-10-06 · `bun run lab:advreprice` · code `src/lib/run-advisor-reprice-lab.ts` (+3 tests) · raw output `data/lab/advisor-reprice-lab.json`
**Parents:** `FULLSTACK_EMA_GATE_JOURNAL.md` §2 (advisor deletes +54R on 92d) · per-reason attribution (BTC leg +52.2R, SHORT thr-1 +65.7R, parity-exact) · `UBI_LSI_JOURNAL.md` §8 (rollback precedent)
**Standard:** 6-month harness bar — full-window paired-day |t| ≥ 2 AND both halves |t| ≥ 2, plus beating the 200-seed random-deletion p95.

## 0. Why this exists

The advisor ships enforced (mode both, LONG 2 / SHORT 1) on small-sample evidence, while the only bar-cleared read pointed the wrong way. This lab is the test it never took.

## 1. Pre-registered arms (declared before any number printed)

- **A1** shipped (both, L2/S1) — the re-price itself
- **A2** pair-only (pair, L2/S1) — drop the BTC leg
- **A3** short-2 (both, L2/S2) — kill the hair-trigger
- **A4** pair+S2 (pair, L2/S2) — both fixes

Sample: 6-month engine book 2026-03-20 → 09-20, rlock 1.5/0.25/6. **Parity exact: 3,212t / +82.89R / R/t 0.0258 / maxDD 213.2.**

## 2. Results

| arm | del n (delR) | kept R/t | t (H1 / H2) | rand p95 | DD | verdict |
|---|---|---|---|---|---|---|
| A1 shipped | 1126 (**+104.0**) | 0.026→**−0.010** | −0.62 (−0.89 / +0.07) | +0.030 | 213.2→161.1 (−24%) | fails every leg of the bar; kept book goes negative |
| A2 pair-only | 848 (+53.2) | →+0.013 | +0.14 (−0.75 / +1.09) | +0.025 | →161.1 | nothing |
| A3 short-2 | = A1 exactly | — | — | — | — | **zero SHORT vetoes carry exactly 1 vote** — the hair-trigger is not the mechanism; strong-weighted (2v) bullish-div vetoes are |
| A4 pair+S2 | = A2 exactly | — | — | — | — | same |

Top winners killed (A1 reasons): BTC OBV bullish div +63.2 (114), BTC CMF bullish div +35.8 (192), pair thin-zone-lows +31.5 (261), pair MACD bullish div +25.5, pair A/D bearish div +24.5 (winning longs). Correctly caught: pair OBV bullish div −30.6 (150) — same indicator, opposite leg: the sign flips by leg, which is why pair-only halves the damage without clearing.

## 3. Verdict: DEMOTE TO SHADOW TAG (UBI-shaped rollback)

A1 does not clear the bar on any leg (full t=−0.62, halves −0.89/+0.07, inside random), deletes +104R of winners, turns the kept book negative, and buys only a 24% DD cut (below the 30% policy leg). An enforced veto cannot survive its own promotion test with that record. No refined arm clears either — the defect is the votes, not the threshold or the mode.

**Prescription (wiring is a separate user decision):** advisor stops vetoing on both books; every current reason string keeps recording as a shadow tag; `lab:shadowcheck` re-prices at n≥30/t≥2.5. Expected effect on the 6m book: +104R of deleted winners re-admitted, kept R/t −0.010 → +0.026. Live-book caution: this is the engine family (43%-flag population), not scored entries (18%) — the forward tag record is the tiebreaker, exactly as with UBI.

*Nothing here changes live behavior yet. Shipped veto stays ON until the user approves the rollback.*
