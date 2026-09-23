# VOLUME & 4H CANDLE-SIZE LAB — net volume and the just-closed 4h candle (2026-09-23)

**Question.** "How about net volume? And size of the candle in 4h tf?"
**Answer.** Both measured on the shipped 5,616-entry replay (same set as the exhaustion
lab, byte-identical via the new shared harness `src/lib/lab-replay.ts`). One genuine
finding — **4h volume blowoff (≥2× the 20-bar median) is toxic** — everything else is
flat or backwards. The single best-R/t cut fails the promotion bar, so the verdict is
**NULL today** with one small forward-test candidate.

Run: `bun run lab:volumesize` (`src/lib/run-volume-size-lab.ts`,
`data/lab/volume-size-lab.json`). Window 09-05→09-22, 32 pairs, 29,142 bars, shipped
rlock exit constant, 192-bar bound. All features are decision-time-knowable (closed bars
only). Baseline: netR 1,194.32 · R/t 0.21 · WR 44.8% · PF 1.39 · maxDD 296.8.

---

## 1. Net volume (15m) — the answer is *contrarian*, not confirmatory

Signed close-to-close direction × volume over the last N closed 15m bars, [-1,+1],
side-aligned (positive = tape agrees with the entry):

| aligned net-vol (8-bar) | n | R/t | WR |
|---|---|---|---|
| ≤ −0.5 (tape against) | 369 | 0.24 | 45.8% |
| (−0.5, 0) | 1,599 | 0.27 | 46.4% |
| [0, 0.2) | 979 | 0.18 | 43.2% |
| ≥ 0.5 (tape strongly with) | 1,176 | **0.16** | 43.2% |

The pattern repeats at 4-bar and 16-bar windows (the 16-bar mid-negative bucket is the
book's best at 0.30): **entries made against or without heavy bar-volume do as well or
better than entries confirmed by it.** This is a mean-reversion-of-flow effect on a
trend-following book — buying after the crowd has already printed the move buys the top
of the local burst.

Two consequences:

1. **Do NOT add net volume as a confirmation term** (the intuitive ask). Score-delta
   arms that pay +8/+16 for agreeing volume land at netR 1,167–1,168 vs baseline
   1,194 — a cost of ~27R/17d with zero DD benefit. "req net-vol ≥ 0.2 with" deletes
   2,947 entries worth 0.23 R/t (paired t −0.44).
2. The shipped `flowWeight 22` term (5-second order-book bias) should be re-examined
   under this lens: its historical validation (run-flow-ab-test) predates the two-sided
   score, and the bar-volume cousin of the same idea is mildly *anti*-edge here.

## 2. 15m volume expansion — quiet entries beat loud ones (mildly)

| volExp (log2 vs median of prior 20) | n | R/t | WR |
|---|---|---|---|
| < −1 | 1,141 | **0.28** | 47.2% |
| [−1, 0) | 1,749 | 0.26 | 46.9% |
| [0, +1) | 1,722 | 0.13 | 41.9% |
| ≥ +2 (≥4× median) | 320 | **0.12** | 41.6% |

Monotone in the low half; the "≥+2" cut is one of only two cuts with a positive
kept-vs-deleted paired t (0.96) and a real DD reduction (maxDD 250 vs 297). Not
promotable alone (t < 2.5), but consistent with §3: **volume spikes at entry are
adverse selection, not momentum.**

## 3. The 4h candle — size is mostly noise, but 4h VOLUME BLOWOFF is poison

| 4h feature | shape | finding |
|---|---|---|
| range/ATR(14) | buckets 0.17→0.30→0.11 | **non-monotone**: entries after a 1–1.5-ATR 4h candle are the *best* (n=1,308, R/t 0.30, WR 47.9%); tiny (<0.5) and huge (≥2.5) candles are the worst. Cut "del ≥2.5" deletes 162 @ 0.11 (t 1.39, n too small to promote) |
| body share ≥ 0.8 | n=427 | **0.37 R/t, 49.6% WR — the best bucket in the lab.** A decisive 4h candle in the entry's favour is *good*, contradicting "big candle = exhaustion" |
| close position ≥ 0.8 | n=1,080 | 0.34 R/t, 49.4% WR — closes near the extreme are *good*, same contradiction |
| **4h volExp ≥ +2 (log2 = ≥4× median)** | **n=115** | **−0.39 R/t, 22.6% WR.** The single worst bucket measured in any lab this session. Cut: kept netR **1,239.6 (+45R)** with maxDD **291 vs 297**, deleted −0.39 R/t, paired t 1.43 |
| dir agree | 0.23 vs 0.17 | mild confirmation value (+0.06 R/t) but the cut grows maxDD (331 vs 297) — it deletes downside hedges |
| 4h ATR% ≥ 4 | n=659 | flat (0.23 vs 0.21) — regime heat doesn't rank entries |

**Reading:** the 4h candle's *price* shape says "conviction is good" (big decisive body
= best entries), while the 4h candle's *volume* spike says the opposite (climax). Price
conviction without volume climax = trend continuation; volume climax = the crowd's last
mark. That is a coherent microstructure story and it survives both books' direction.

## 3b. Follow-up: the candle BEFORE the pullback (user question, plain % sizes)

Re-cut at the user's actual intent: pullback-type entries only (extAtr < 0.55,
n=2,003, 0.20 R/t), grouped by the just-closed 4h candle's range as a plain % of price:

| last 4h candle | n | R/t | WR |
|---|---|---|---|
| tiny (<1%) | 218 | 0.12 | 42.7% |
| **1–2% (the bell's sweet spot)** | 663 | **0.28** | **47.7%** |
| 2–4% | 791 | 0.22 | 44.6% |
| huge (≥4%) | 331 | **0.07** | **38.4%** |

A bell: pullbacks entered after a **normal-sized** 4h candle are the book's best
pullbacks; pullbacks after a dead (<1%) or explosive (≥4%) 4h candle are the worst.
Momentum entries show the opposite shape (<1% → 0.27), so the effect is specific to
pullback timing. The overlay cuts ("block pullback when 4h ≥4%": deletes 331 @ 0.07;
"<1% or ≥4%": deletes 549 @ 0.09) improve R/t cross-sectionally but the day-paired
test does not rank them (t −0.17 / 0.23) — not armable on 17 days, recorded as the
user-hypothesis shape for the forward-test file alongside h4VolClimaxBlock.

## 4. Promotion bar — the literal best cut fails

Best R/t cut = "req 4h close-dir agree" (0.23): paired t **0.55**, maxDD **grows**
−11.8% vs control p90 16.1%. **VERDICT: NULL.** The lab's real candidate is different:

### Forward-test candidate: `h4VolClimaxBlock` (block entries when the just-closed 4h bar's volume ≥ 4× its 20-bar median, i.e. log2 ≥ 2)

- deleted bucket: n=115, **−0.39 R/t, 22.6% WR** — a *pure loser* population, the
  cleanest deletion profile seen in the four labs this session
- kept book: netR 1,239.6 (+45.3R vs baseline), maxDD 291.3 (−5.5), R/t 0.23
- paired t 1.43 — short of 2.5, and 115 trades over 17 days is a thin base (~7/day,
  so the paper book would accrue a comparable sample in ~2 weeks)
- cost of being wrong: near zero (it only refuses the 2% loudest 4h bars)

Ships-OFF candidate for the paper config panel, same status as the RSI7-heat veto from
the exhaustion lab. The two compose naturally (they overlap in ~0 entries: one reads the
15m entry candle, one reads the 4h background).

## 5. Mechanics

New shared harness `src/lib/lab-replay.ts` (extracted from the exhaustion lab;
`lab:exhaustion` re-run on it reproduced netR 1,194.32 / n=5,616 byte-identical, so the
two labs' entry sets are provably the same population). 4h features use the last 4h bar
whose `closeTime ≤ decision time` — never the forming bar. Net-volume uses the same
21-bar window as candFeatures, closes and volumes index-aligned.

Checks: `tsc -b --noEmit` clean · 619 tests / 41 files · no config touched, nothing armed.
