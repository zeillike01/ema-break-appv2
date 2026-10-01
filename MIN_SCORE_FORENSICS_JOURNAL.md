# Min-Score Forensics Journal — the scores the losing trades entered with, priced as a floor

**Run:** 2026-10-01 · `CONVEX_URL=https://tacit-cow-15.convex.cloud bun run lab:minscore` · code
`src/lib/run-min-score-forensics.ts` · raw rows in `data/lab/min-score-forensics.json`
**Parents:** `VETO_COUNTERFACTUAL_JOURNAL.md` (what the gates refused) and
`ARM_SCORE_JOURNAL.md` (score-ranked replay entries). This pass turns the lens on the trades
the books **actually took**: what were the losers' scores, and would a higher minimum score
have kept the losses out?

## The question

Operator, verbatim: *"What if we adjust the scoring. We will make a minimum score for entering
a trade. Check all the scores of the lost trades and what are their scores. Let's see if we can
dig something useful."*

The engine already has a minimum-score gate (`minScore`, currently **8** on both books, with
`minGap 2`). The question is whether **raising** it — or reworking the score around a floor —
would have filtered the losses.

## The method

- **Source:** the production deployment, both real books —
  `paperTrading.getAllTradesRaw` (book `layer2`) + `liveEngine.getLiveTradesRaw` — **closed
  rows only** (644).
- **Entry-side score:** the decision score recorded at entry — `longScore` for LONG rows,
  `shortScore` for SHORT rows (same convention as `mining.exportTrades`' `byScore` grouping).
- **Missing stays missing:** live only carries these fields from the 2026-09-23 paper-parity
  block, so 57 of 143 live closes are scored; the rest are counted in coverage and excluded
  from the analysis, never imputed.
- **Floor sweep:** for each candidate `t`, the counterfactual book keeps closed trades with
  `score ≥ t` and drops the rest. Reported: kept n/%, net R kept, the refused pile's net R,
  the difference, and a **day-paired t** of (filtered − actual) daily net R over **all 17 UTC
  days** in the window (days without refusals count as diff 0), plus a chronological H1/H2
  split. Winner count uses `r > 0`.
- **Realized R as booked** (no recompute, no extra cost model — these are executed trades).

## The sample

| | |
|---|---|
| closed rows | **644** — layer2 501 · live 143 |
| window (entry days) | 2026-09-13 → 2026-09-29 · **17 UTC days** |
| scored + realized (analysis set) | **558** — layer2 **501/501** · live **57/143** |
| baseline (as-is) | n 558 · net **+124.5R** · WR 46% · R/t +0.22 |
| current gate | paper `minScore=8 minGap=2` · live `minScore=8 minGap=2` |

## What the losers' scores were

**Score→win AUC 0.543** (0.5 = no separation; SE ≈ 0.025 → ~1.7σ — not significant). The
score barely ranks winners above losers on this book:

| set | n | mean | median | p25 | p75 |
|---|---|---|---|---|---|
| winners | 257 | 33.9 | 29.9 | 24.5 | 44.8 |
| losers | 301 | 32.2 | 29.0 | 22.7 | 43.8 |

LONG: winners median 29.1 vs losers 28.4. SHORT: 43.0 vs 43.3 (n 13/18 — no readable
difference). In one line: **losing trades do not wear low scores** — the typical loser and the
typical winner entered at almost the same score.

Every score bucket of the closed books (`n` = closed trades, W/L, net R at the book's own
realized R, WR, R/t):

| bucket | n | W/L | netR | WR | R/t |
|---|---|---|---|---|---|
| < 8 | **0** | — | — | — | — |
| 8–12 | 5 | 1/4 | −2.4 | 20% | −0.47 |
| 12–16 | 29 | 8/21 | **−8.3** | 28% | −0.28 |
| 16–20 | 37 | 17/20 | +6.7 | 46% | +0.18 |
| 20–24 | 73 | 29/44 | +1.3 | 40% | +0.02 |
| 24–28 | 98 | 50/48 | +27.1 | 51% | +0.28 |
| 28–32 | 65 | 35/30 | +36.6 | 54% | +0.56 |
| 32–36 | 23 | 11/12 | +6.3 | 48% | +0.27 |
| 36–40 | 32 | **9/23** | **−9.6** | **28%** | −0.30 |
| 40–44 | 53 | 29/24 | +25.6 | 55% | +0.48 |
| 44+ | 143 | 68/75 | +41.2 | 48% | +0.29 |

Two facts jump out. First, **the lowest closed score is 11.4** — the 8–12 bucket holds only
5 trades (11.4–11.9, net −2.4R), so raising 8→12 is nearly a **no-op** on the record; the
other gates already keep the low tail out. Second, the low end that did trade (12–16) is
genuinely negative (−8.3R on 29 trades, WR 28%) and the 8–12 sliver −2.4R (n=5).

## The floor sweep — directionally positive, statistically short

`diff` = net R the floor would have added (positive = the refused pile net-lost that much);
`day-t` = paired t of (filtered − actual) daily net R over the 17-day window; H1/H2 = kept
net R in the chronological halves.

| t | kept | keep% | net kept | refused | ref netR | diff | day-t | H1 | H2 |
|---|---|---|---|---|---|---|---|---|---|
| 8 (as-is) | 558 | 100% | +124.5 | 0 | +0.0 | +0.0 | +0.00 | +137.7 | −13.2 |
| 12 | 553 | 99% | +126.9 | 5 | −2.4 | +2.4 | +0.77 | +138.7 | −11.9 |
| 14 | 536 | 96% | +132.6 | 22 | −8.1 | +8.1 | +1.40 | +137.4 | −4.9 |
| 16 | 524 | 94% | +135.1 | 34 | −10.6 | +10.6 | +1.46 | +136.8 | −1.6 |
| **18** | 510 | 91% | +136.2 | 48 | −11.7 | **+11.7** | **+1.80** | +135.5 | +0.6 |
| 20 | 487 | 87% | +128.5 | 71 | −4.0 | +4.0 | +0.37 | +126.2 | +2.2 |
| **22** | 456 | 82% | +142.3 | 102 | −17.8 | **+17.8** | **+1.15** | +129.3 | +13.0 |
| 24 | 414 | 74% | +127.2 | 144 | −2.7 | +2.7 | +0.13 | +118.4 | +8.8 |
| 26 | 366 | 66% | +113.2 | 192 | +11.3 | **−11.3** | −0.43 | +105.4 | +7.9 |
| 28 | 316 | 57% | +100.1 | 242 | +24.4 | **−24.4** | −0.71 | +93.7 | +6.3 |

- The useful cut lives in a narrow band: **18–22** is where the refused pile is net negative
  (−11.7R / −17.8R) while the bulk of the book survives (91% / 82% kept).
- The whole sub-12 tail is those same 5 trades (11.4–11.9, −2.4R): t=8 and t=10 change
  nothing, t=12 refuses exactly them; above 24 the floor starts cutting into net-positive
  territory (−11.3R / −24.4R), and 28+ is the best bucket in the book. The floor
  is a blunt instrument on a score whose top end is not monotone.
- The near-miss reading: at **18** the window's second half moves −13.2R → +0.6R with 91%
  kept (day-t +1.80); at **22** H2 becomes +13.0R with 82% kept (day-t +1.15). Positive, but
  **below the project bar** (diff > 0 AND paired-day |t| ≥ 2; the fuller bar also wants |t| ≥
  2.5, placebo p ≤ 0.05, ≥10 blocks, OOS — see README and the veto journal).

## Autopsy of the refused piles

| floor | refused n | winners (given up) | losers (avoided) | net |
|---|---|---|---|---|
| 18 | 48 | 14 → **+23.2R** | 34 → **−34.8R** | **+11.7R** |
| 22 | 102 | 33 → **+52.8R** | 69 → **−70.6R** | **+17.8R** |

- **Side skew is total:** every refused row at both floors is LONG. All 31 scored SHORTs sit
  at score ≥12 and survive every floor up to 26 (median score 43) — this is a LONG-side
  instrument only. A per-side floor (higher for LONG, unchanged for SHORT) is what the data
  would support, *if* anything were promoted.
- **Pair skew:** refused-at-22 concentrates in APT 10, SUI 10, TIA 9, TAO 8, ZEC 7 (n=102);
  at 18: TAO 7, SUI 6, TIA 4, ZEC 4, DOGE 3. The floor leans on a handful of pairs, which is
  a concentration warning, not a finding.

## The worst trades — the floor cannot fix them

Deepest ten losses (all live, all LONG):

| coin | score | R | | coin | score | R |
|---|---|---|---|---|---|---|
| TIA | 12.5 | −2.06 | | APT | 28.8 | −1.06 |
| APT | 18.1 | −1.17 | | APT | 30.0 | −1.05 |
| PUMP | 17.7 | −1.15 | | TAO | 26.4 | −1.05 |
| PUMP | 28.3 | −1.15 | | TIA | 51.2 | −1.05 |
| INJ | 47.2 | −1.06 | | AVAX | 46.2 | −1.05 |

Seven of the ten deepest losses entered at score **26–51**. The score is an entry-quality
ranker; the deep-loss problem is what happens after entry (regime/exit), and no minimum score
addresses it.

## The non-monotone top end

The 36–40 bucket is a negative pocket inside a positive region: −9.6R on 32 trades, WR 28%,
while 32–36 (+6.3R) and 40–44 (+25.6R, WR 55%) are both positive. n=32 over 17 days is
noise-level and nothing here is actionable — but it is the *only* place where an "adjust the
scoring" effort has a concrete question to ask: why do the 36–40 entries underperform both
their neighbours? (If it is real, it is a calibration issue in the score's high band, not a
floor issue.)

## The honest read

- The score **does** carry a weak signal: the 8–16 tail is net negative (≈ −10.7R over 34
  trades) and the highest buckets have the best R/t — but winner/loser separation is tiny
  (AUC 0.543), and the worst losses are high-score.
-The existing `minScore 8` gate is effectively **dead in practice** — only 5 trades (net
−2.4R) scored under 12, the floor of what was actually taken is 11.4 — so raising it has a
very small lever: at 18–22 it would have added **+11.7R / +17.8R** over 17 days. That is a real but modest effect (**+0.02 → +0.03 R/t overall**),
  well short of significance (day-t 1.80 / 1.15).
- This is a **within-window filter counterfactual on executed trades**, not a gate arm test
  and not a replay: it can only remove trades the books took, never add the ones the gates
  refused (that question is the veto journal's). Promotion bar therefore **not met**.

## Verdict

**Logged-only. Change nothing.** No score floor clears the project bar (best day-t +1.80,
below |t| ≥ 2), the score separates winners from losers only marginally (AUC 0.543), and the
score's top end is non-monotone. The one thing worth remembering: **if** a floor change is
ever wanted, the only band the record supports is **18–22, applied LONG-only**, worth ≈
+12–18R per 17 days on this window — logged, not licensed. Re-run monthly as the ledger
grows; the two open questions are whether the 12–16 count keeps losing and whether the 36–40
pocket persists.

## What changed in code

- **Shipped:** `src/lib/run-min-score-forensics.ts` + the `lab:minscore` script — harness
  only. Engine, gates, and `minScore` untouched (still 8/2 on both books). Logged-only result.

---

## VERIFICATION — min-score forensics

- **date / harness / window / universe:** 2026-10-01 ·
  `src/lib/run-min-score-forensics.ts` via `lab:minscore` · production deployment
  `https://tacit-cow-15.convex.cloud` · both real books, closed rows only · entry days
  2026-09-13 → 2026-09-29 (17 UTC days) · universe 644 closed (layer2 501 + live 143), analysis
  set 558 scored+realized (layer2 501 · live 57; live parity fields exist from 2026-09-23)
- **parity anchors:** expected → observed — closed counts: layer2 501 / live 143 (the same
  identities the veto journal reconciles to 644 entered) → observed 501 / 143 exactly; layer2
  score+R coverage expected 501/501 → observed 501; score extraction convention is
  `mining.exportTrades`' `byScore` rule (LONG→longScore, SHORT→shortScore); baseline
  reconciles: `kept(0)` n=558 net +124.5R = full analysis set, and per-bucket net R sums to
  the baseline within rounding
- **promotion bar: NOT met.** Best candidates: t=18 → diff **+11.7R**, day-paired
  **|t| = 1.80** over 17 days; t=22 → diff **+17.8R**, **|t| = 1.15**. Diff > 0 holds at
  12–24, but no threshold reaches |t| ≥ 2 (project bar diff > 0 AND paired-day |t| ≥ 2;
  fuller bar ≥2.5 + placebo + ≥10 blocks + OOS also unmet). Nothing promoted.
- **autopsy:** @18 — 48 refused (all LONG), 14 winners **+23.2R given up** vs 34 losers
  **−34.8R avoided** → net protective **+11.7R**; @22 — 102 refused (all LONG), 33 winners
  **+52.8R given up** vs 69 losers **−70.6R avoided** → net **+17.8R**. Side skew: SHORT is
  untouched by any floor ≤26 (31 scored, median 43). Pair skew: refused-at-22 concentrated in
  APT 10 / SUI 10 / TIA 9 / TAO 8 / ZEC 7. Pair-level attribution is not broken out beyond
  the concentration counts — stated as a limitation.
- **what changed in code:** shipped the harness + `lab:minscore`; engine and gates untouched,
  `minScore` remains 8/`minGap` 2 on both books. Logged-only: nothing promoted, nothing
  refuted.
- **check status:** `bun tsc -b --noEmit` ✓ clean · `bun run test` ✓ 65 files / 981 tests
  pass (2026-10-01 23:25 UTC)
- **caveats:** the analysis sees only trades the gates **allowed** — refused candidates'
scores are out of scope here (veto journal territory), so the low tail is censored and the
effective floor is ~11.4 by construction; live is half-covered (57/143 scored) and
  layer2-heavy (501 of 558); realized R is as booked (paper R is the ledger's own measure, no
  fees recompute); SHORT n is 31 with a much higher score distribution (median 43) so the
  pooled sweep is essentially a LONG experiment; one 17-day window in a chop/down-block
  regime; bucket n ≤ 37 (below 20) and the 36–40 pocket (n=32) are noise-level; a within-window
  filter counterfactual cannot price what the freed risk budget would have done instead.
