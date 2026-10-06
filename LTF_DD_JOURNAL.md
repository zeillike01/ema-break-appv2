# LTF-DD Journal — lower-timeframe alignment that reduces drawdown

**Run:** 2026-10-06 · `bun run lab:ltfdd` · code `src/lib/run-ltf-dd-lab.ts` (+4 tests in `src/lib/__tests__/ltf-dd-lab.test.ts`) · raw output `data/lab/ltf-dd-lab.json` · tails cached under `data/lab/ltf-dd/` (`data/klines/` untouched)
**Parents:** `run-ltf5m-92d-lab.ts` (same BASE engine + stats machinery) · `src/lib/ltf5m.ts` (shipped 5m-against gate) · `ENTRY_FAMILY_JOURNAL.md` (DD-policy: spend ≤25% net to remove ≥30% DD, both)

## 0. Why this exists

The 5m-against gate (last closed 5m close vs EMA20) shipped 2026-09-26 on R/t evidence (t=3.63) — and the stop-out surge + stall regime arrived *with it on*. Position-vs-one-EMA is exhausted as an idea. The question: is there a deeper minute-scale alignment state at the 15m signal that specifically cuts **drawdown**?

## 1. Pre-registered arms (declared before any number printed)

- **A1** del stack-against (5m EMA5 < EMA20) — fast/slow stack, not just position
- **A2** del against AND rolling (strict AND; 92d tested OR only)
- **A3** del aligned-but-extended (above EMA20 AND ≥9 bars since 5m low OR drift ≥2.5 ATR) — fade the late move
- **A4** del rolling (slope < −0.1%) — re-price
- **A5** del 5m-against — shipped control
- **A6–A9** re-prices: against-or-rolling, RSI≥85, chased/vol, stack combo

## 2. Sample (drawdown window 2026-09-19 → 10-06, unseen by the 92d lab)

25 pairs · **286 LONGs · R/t −0.107 · WR 34.6% · net −30.7R · maxDD 37.7R**. The window *is* the bleed — base net is negative, so the DD-policy "spend" ratio is N/A (deleting losers earns); the read is net + DD together. H1 (09-19→09-27) overlaps the disk era; H2 (09-27→10-06) is fresh-fetch era. Both halves are out-of-sample to the shipped gate's 06-19→09-19 evidence.

## 3. Results (bar |t| ≥ 2.10, k=9)

| arm | del n (delR) | kept R/t | t | rand p95 | DD kept vs 37.7 | verdict |
|---|---|---|---|---|---|---|
| A1 stack-against | 92 (−37.7) | −0.107→**+0.036** | **3.34** ✓ | +0.087 ✓ | **17.5 (−53%)** | clears R/t bar + control, both halves win (H1 t=2.65, H2 t=2.22), net −30.7→+7.0R |
| A2 against AND rolling | 42 (−17.3) | →−0.055 | 3.24 | ✓ | 26.0 (−31%) | significant but kept book still negative — not a veto alone |
| A3 aligned-but-extended | 163 (**+22.4**) | →−0.431 | −3.93 | — | 55.8 (+48%) | **significantly destructive**: the extended aligned move is where the money is — never fade it |
| A5 shipped 5m-against | 115 (−57.6) | →**+0.158** | **5.41** ✓ | ✓ | **14.2 (−62%)** | re-confirmed out-of-sample; dominates every new arm |
| A6 against-or-rolling | = A5 (all rolling ⊆ against here) | +0.158 | 5.41 | ✓ | 14.2 | no info over shipped |
| A7 stack combo | 253 (−13.2) | →−0.531 | −1.01 | — | 20.8 | poisoned by A3 |
| A8 RSI≥85 / A9 chased-vol | 5 / 87 | flat | −1.12/−0.45 | — | — | nothing |

Consistency notes: A2 = A4 exactly (every rolling bar is also against on this window); A6 = A5 exactly.

## 4. Verdict

1. **No new veto ships.** A1 (the only new arm clearing the bar) is strictly dominated by the shipped A5 on both axes that matter: kept R/t +0.036 vs +0.158, DD cut 53% vs 62%. The extra 23 trades A5 deletes beyond A1 are worth −19.9R (−0.87/t) — the plain position gate catches more losers than the stack. The drawdown reduction the user asked for **already exists and is already on**: on unseen drawdown-window data the shipped gate turns −30.7R into +27.0R kept-net and cuts maxDD 62%.
2. **A3 is a clean kill with a useful sign:** never build "fade the extended aligned move" — it deletes +22.4R of winners at t=−3.93.
3. **Ship as shadow tag only:** `ltf5m-stack-against` (5m EMA5<EMA20 at decision) joins the record-only forward test. It is the one new alignment state with bar-clearing evidence; if a future regime flips the A1/A5 ranking, the forward record will show it. Re-price at n≥30 tagged closes, t≥2.5.
4. **Limitations:** single 17-day window, n=286, no train/test split (H1/H2 are same-regime halves, not OOS); audited-engine book, not layer2; LONG-only like the shipped gate.

## 5. 4-state split (position x stack) — ADDENDUM 2026-10-06, same replay + `stackState()`

| state | n | net R | R/t | WR | DD-without (vs 37.7) | read |
|---|---|---|---|---|---|---|
| S1 with + stack-up | 167 | +28.7 | +0.172 | 44% | 59.3 | the money: removing S1's winners nearly doubles DD |
| S2 with BUT stack-against | 4 | −1.7 | −0.427 | 25% | 36.6 | the topping slice **essentially never occurs** (1.4% of entries): price above EMA20 almost always has EMA5 above it too |
| S3 against but stack-up | 27 | −21.6 | **−0.799** | 11% | 21.5 | snap-backs are the **worst** cohort (t=4.30 vs rest) — re-admission would add −21.6R. Idea dead |
| S4 cascade | 88 | −36.0 | −0.409 | 25% | 17.5 | the core losers |

Exact decomposition (cross-check): A1 del 92 = S2(4)+S4(88); A5 del 115 = S3(27)+S4(88). The shipped gate beats the stack veto **entirely because it catches S3**, the −0.80/t cohort the stack calls "recovering."

## 6. Wire/no-wire verdict: NO WIRE — question closed, not deferred

- The only incremental slice a stack tag adds beyond shipped is S2: **n=4**. Nothing to promote, nothing worth a forward record — a tag firing 1.4% of the time re-measures `ltf5m-against` at full schema cost.
- The re-admission refinement is refuted by S3 (−0.799 R/t, 11% WR): the shipped gate's deleted set is exactly right to include it.
- The stack question is therefore fully decomposed with no residue: position gate dominates because slope disagrees with price precisely when price is right (S3 loses) and agrees when it doesn't matter (S4). No shadow tag, no gate, no revisit without a new window showing S2 at n≥30.

*Nothing here changes live behavior. Shipped gate stays ON.*
