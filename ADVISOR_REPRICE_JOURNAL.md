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

## 4. 1H reprice (2026-10-06, same 6-month book, parity exact 3212/+82.89R)

Same detector on 1H bars (tfLabel 1H, divergence age 12 = shipped 1H value). Pre-registered: B1 1H both L2/S1, B2 1H pair L2/S1, B3 1H both L2/S2, B4 1H pair L2/S2, C1 4H-pair ∪ 1H-BTC L2/S1 (the old grid's best cell).

| arm | del n (delR) | kept R/t | t (H1 / H2) | rand p95 | DD | verdict |
|---|---|---|---|---|---|---|
| B1 1H both | 1753 (**+79.4**) | 0.026→0.002 | +0.22 (−0.71 / +0.92) | +0.038 | 213.2→130.9 (−39%) | fails every leg; deletes 55% of the book |
| B2 1H pair | 1365 (+81.4) | →0.001 | +0.39 (−0.26 / +0.78) | +0.035 | →130.9 | nothing |
| B3 1H short-2 | = B1 exactly | — | — | — | — | **zero 1H SHORT vetoes carry exactly 1 vote** — same finding as A3/A4: the hair-trigger is not the mechanism |
| B4 1H pair+S2 | = B2 exactly | — | — | — | — | same |
| C1 4Hpair+1Hbtc | 1478 (+22.5) | →0.035 | +0.46 (−0.39 / +1.07) | +0.035 | →161.1 | best of nine, still inside random (lift +0.009 < p95 +0.035), halves split |

Top winners killed (B1 reasons): pair 1H CMF bullish div +91.3 (560), pair thin-zone-highs +42.6 (164), pair 1H A/D bullish div +26.8 (436). Correctly caught: pair 1H A/D bearish div −26.2 (313), BTC 1H CMF bearish div −19.0 (220). Same disease as 4H one octave up: the volume-divergence family vetoes continuation as exhaustion.

**Verdict: NO 1H ARM SHIPS.** Nothing clears any leg of the bar; the DD-policy leg fails too (B1 spends 96% of net for its 39% DD cut — policy allows ≤25%). C1's +74.3R grid claim does not survive six months (+22.5R deleted, t=+0.46). The 1H layer stays default-OFF; the 4H shadow tags (§3, now wired in `strategyEngine` + `liveBrokerRuntime` as `adv4h-veto-long/short`, record-only) are the forward record for both layers' votes.

## 5. Wired 2026-10-06 (record-only, no behavior change)

- `advisorShadowTags()` (`src/lib/htf-advisor.ts`, +5 tests): side-specific tag when the shipped arm would veto under the book's own thresholds; fail-open on missing readings.
- Stamped into `shadowTags` in `strategyEngine.processPair` (rides the decision record + entry row) and `liveBrokerRuntime` (rides the live entry row). Picked up by `lab:shadowcheck` with no lab change (bar: t≥2.5, n≥30).
- Enforcement untouched: 4H veto stays ON, 1H stays default-OFF until the user approves the §3 rollback.

## 6. Demote wired 2026-10-06 (user-approved)

- `DEFAULT_CONFIG.advisorEnabled` → `false` + `getConfig` null-fill → `false` (`layer2-signal.ts`, `strategyEngine.ts`): both books are TAG-ONLY on fresh/unset rows; an explicit stored `true` still re-arms (panel opt-in). Vote knobs unchanged — they still shape the `adv4h-*` tags.
- Regression test `src/lib/__tests__/advisor-demote.test.ts` (3 tests): fresh rows never enforce, explicit `true` survives, knobs intact. Full suite 74 files / 1051 tests green, tsc clean.
- Expected effect on the 6m book: the +104R of A1-deleted winners is re-admitted (kept R/t −0.010 → +0.026); DD 161.1 → 213.2 until a surviving gate earns the cut back.
- Operational note: rows carrying an explicit stored `true` (if the panel ever saved one) stay enforced — both books should read Off in the Advisor panel after the next tick; flip any straggler there.

## 7. Remaining enforced gates (post-demote inventory, 2026-10-06)

Plumbing (always on): 1h cooldown, open-position lock, blocklist union (default `["ENA"]` + live row's list on paper).

Enforced by default ON: hard EMA trend gates (both sides — the structural veto everything else stacks on), SHORT flow gate (sell-flow confirmation), LTF 5m confluence (LONG-only), H4 quality gates (vol-climax + big/dead pullback + RSI-heat 80), HTF-gate SHORT arm (4h EMA75; LONG arm off), score floor `minScore` 8 (`minGap` 2 is a documented dead knob), spread/ATR-spike penalties, EMA-stretch 1.5% chase cap, RSI long-guard 78, paper circuit breaker.

Armed only by stored row (defaults off): UBI gate, chop gate, vol floor (rows carry 0.60), factor-exposure cap, RSI-pullback band, BTC DOWN-BLOCK + long-slope-min, side/session switches, 1H advisor layer, and now the 4H advisor itself (opt-in).

Deliberately record-only: all shadow tags (`adv4h-*`, `ltf5m-*`, `stall-*`, H4/UBI/LSI/NVCT/D1 families) — priced forward by `lab:shadowcheck` (bar: t≥2.5, n≥30).
