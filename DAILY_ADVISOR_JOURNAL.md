# 1D (DAILY) RSI ADVISOR LAB — 2026-09-28

## 0. Motivation

User asked for a "1 day advisor": a higher-timeframe opinion from the DAILY
candle, starting with RSI, and the "sweet spot" where daily behaviour favours
the book. Context at writing: live book is OFF (no new entries), paper book
still trades and bleeds. Any gate recommendation here would apply to the paper
book first and to live on re-arm.

Family pattern follows `one-hour-advisor.ts` (advisor family): read only bars
that CLOSED at or before the decision time, missing data fails OPEN, params
overridable, pure module. RSI is the repo's `wilderRsi` (same recursion as the
15m wick guard). A daily bar closes at 00:00 UTC; the reading at any entry is
the last CLOSED daily bar's RSI — never the bar forming at entry time.

## 1. Design (run-daily-advisor-lab.ts, `lab:dailyrsi` + `lab:dailyrsi:paper/live`)

Two passes, deliberately kept separate because they price different entry sets:

- **Engine pass** — 6 months (2026-03-20 → 09-20), the audited backtest entry
  set (EMA50 break + HL/LH, 4H EMA75, confirmLag ON, shipped R-lock exits,
  COSTS charged). Same caveat as `run-structure-6m.ts`: this prices the
  ENGINE'S entries, not the books' — book microstructure does not exist in
  historical klines. Sample: 3,212 trades, 25/25 pairs, 0 unpriceable.
- **Book pass** — recorded rows via stdin (`paperTrades` limit 3000 → 475
  closed rows over 14.6 d; `liveTrades` limit 1000 → 136 rows over 8.2 d).
  Parser gotcha recorded: paper rows stamp `book: "layer2"`, not `"paper"` —
  the lab accepts both shapes after this bit us once (0 rows parsed).

Sweep: periods {7, 14, 21, 28}; bands at 5-point steps (bottom = RSI ≤ edge,
top = RSI ≥ edge); mid-band 45–70 reported as the mirror question. Stats are
the repo's: day-paired t on (cohort − rest), matched-random-deletion placebo
(500 draws, one-sided p), bar = n ≥ 30 AND |t| ≥ 2.5 AND ≥ 10 day-blocks AND
placebo p ≤ 0.05. First run also widened the kline cache head back to
2025-11 (daily bars, MEXC Day1) for RSI(28) warmup — one-time fetch.

## 2. Engine pass (6 months) — nothing clears the bar

Best cohort: **RSI(14) ≥ 70** → n 175, **+0.290 R/t vs +0.010 rest**, Δ +0.280,
t **2.37** (60 d), placebo p **0.012**. Directionally interesting, placebo
clean — but t < 2.5, and it is one survivor among ~100 swept cohorts, which is
exactly what a multiple-comparisons harvest looks like. NOT promotable.

Consistent sub-signal (not a pass, a shape): the engine does *best* when the
daily is already hot (top bands positive everywhere) and *worst* in mid-band:

- RSI(7): mid 45–70 → −0.038 vs +0.095 rest, t −1.69 (177 d)
- RSI(14): mid 45–70 → −0.007 vs +0.078, t −1.45 (179 d)
- Bottom bands (≤ 35–40) are mildly positive, not negative, on the engine.

Note the direction: this is the OPPOSITE of classical overbought-fear. The
engine's trend-following thesis apparently *wants* daily momentum behind it.

## 3. Book pass (14.6 d paper / 8.2 d live) — underpowered, shapes disagree with the engine

Paper (475 rows, 463 priced):

- RSI(7) bottom ≤ 55 → n 98, **+0.770 vs +0.232**, Δ +0.538, **t 2.86**,
  p 0.000 — but only **7 day-blocks**. The lab now prints
  "reported, NOT believed" for exactly this case (< 10 blocks).
- RSI(7) top ≥ 80 → n 49, **−0.122 vs +0.401** — hot dailies bled here.
- Same side-aware shape at RSI(14): ≤ 60 → +0.663 vs +0.174; ≥ 75 → −0.146.

Live (136 rows): RSI(14) bottom ≤ 65 → n 65, +0.184 vs −0.198, t 2.73,
p 0.012 — again only **6 blocks**. Same "daily weakness entries outperform"
tilt, nowhere near promotable.

The books' tentative shape is the MIRROR of the engine's: books did better
entering into *weak* dailies and worse into hot ones — the engine did the
reverse. With 14.6 d and 8.2 d of book data, this is hypothesis material only.

## 4. Verdict

**No daily-RSI setting is promotable today.** Nothing cleared all four bars on
any pass. Two directional hypotheses survive for future testing, and they
point in opposite directions depending on the entry set:

- H1 (engine entry set): daily-hot continuation is fine, mid-band 45–70 is the
  dead zone. Best measured line: RSI(14) ≥ 70 (+0.29 R/t, t 2.37, p 0.012).
- H2 (book entry sets): daily-weak entries outperform (paper t 2.86 @ ≤55,
  live t 2.73 @ ≤65 — both under-blocked). If real, this would argue for
  *encouraging* — not vetoing — entries when the last closed daily is weak,
  i.e. a mean-reversion-flavoured tilt on the book.

H1 and H2 cannot both be causal properties of daily RSI; more likely one of
them is noise, or daily RSI is proxying entry-timing differences between the
engine's 15m mechanical entries and the book's L2-scored ones.

## 5. Next step (pre-registered here, cheap to run weekly)

Do nothing to config. Keep the lab; re-run `lab:dailyrsi:paper` weekly as the
paper book accumulates days. Decision rule, written now: if the paper shape
(H2) holds at ≥ 10 day-blocks with t ≥ 2.5 and placebo p ≤ 0.05, design a
*daily-weak bonus/arm* experiment; if the engine shape (H1) instead replicates
on the books once more data lands, design the RSI(14) ≥ 70 keep-filter. Until
one of those fires, the 1D advisor stays a measurement, not a gate.

## 6. Provenance

- Lab: `src/lib/run-daily-advisor-lab.ts` (engine + `--book=` passes)
- Scripts: `lab:dailyrsi`, `lab:dailyrsi:paper`, `lab:dailyrsi:live`
- Data: local kline cache (`1d` interval, head widened to 2025-11 on first run),
  `paperTrades`/`liveTrades` via `bun convex data ... --format jsonLines`
- Typecheck: `bun tsc -b --noEmit` clean at journaling time
- Sandbox note: this session had heavy container flapping; the engine pass and
  both book passes each ran to completion inside stable windows.

## 7. StochRSI follow-up (--indicator=stochrsi, `lab:dailystoch` + `:paper/:live`) — 2026-09-28

**Question:** the user asked "what if Stochastic RSI?" on the 1D timeframe — same
lab, same bars, same causality, swapping the oscillator. The sweep REUSES the
SHIPPED `stochRsiSeries` from `htf-advisor.ts` (the exact function behind
`advisorStochRsiEnabled` / `advisorStochRsiUseD` on the 4H advisor), so the
daily read cannot drift from the book's own StochRSI definition.

**Design deltas vs the RSI sweep (§1):**
- Grid: rsiPeriod {7, 14, 21} × stochPeriod {14, 21}, smoothing 3/3 (the 4H
  advisor's own `ADVISOR_STOCHRSI_DEFAULTS`), = 6 configs, ~500 cohorts total.
- BOTH lines read at the last closed daily bar: %K and %D swept separately.
- Band edges 10→95 at 5-point steps PLUS the saturation rails (%D ≥ 90/≤ 10,
  %K ≥ 95/≤ 5) — StochRSI pins at the rails far more than RSI.
- %K/%D cross-state read (impossible in the RSI lab): fresh cross UP/DOWN
  (crossed ON the last closed bar — stricter than the planned ≤3-bar window;
  only prev-bar values are stored) and stale above/below.
- Same bars everywhere: ≥30 rows, |t| ≥ 2.5, ≥10 day-blocks, placebo p ≤ 0.05.
- Printer bug fixed en route: the "reported, NOT believed" caveat could never
  fire (barOk already required ≥10 blocks); now fires on |t|+p clear but
  blocks short. 27 such lines in the paper pass alone — this caveat is load
  bearing at 14.9-day book windows.

**Engine pass (6 months, 3,212 trades, 25/25 pairs, 0 unpriceable):**
- NOTHING comes close. Max |t| across all configs and cohorts: **1.87**
  (%D bottom ≤ 80, rsi 7/stoch 14: +0.064 vs −0.159 rest, Δ +0.223, 126d,
  p 0.030 — still t < 2.5 and one survivor of ~250 bottom-band cohorts).
- Cross state: dead everywhere (all |t| ≤ 1.34). Rails: dead (Δ +0.037 to
  −0.043, |t| ≤ 1.2). Fresh crosses are NOT the tell on the engine book.
- Weak systematic shape, same direction as the RSI lab: low daily StochRSI at
  entry does mildly better than the rest (bottom cohorts drift +0.05 to +0.15
  R/t), and %D top-band cohorts (≥ 80–90) drift NEGATIVE (−0.10 to −0.17) —
  but never past t 1.9. No promotable setting. Nothing wired into any book.

**Paper pass (14.9 d, 484 closed rows, 472 with readings):**
- Same MIRROR shape as the RSI lab, now across both lines: LOW daily
  StochRSI at entry = the book's best trades. %D bottom ≤ 70 (rsi 14/21):
  +0.457 vs +0.153 rest, t 3.53 (6d), p 0.000. %D bottom ≤ 65 (rsi 21/21):
  +0.550 vs −0.015, t 2.89 (7d), p 0.008. %K bottom ≤ 85 (rsi 21/14):
  +0.407 vs +0.052, t 3.49 (9d), p 0.002.
- High daily StochRSI bleeds: %K top ≥ 85 (rsi 21/14) +0.052 vs +0.407 rest,
  t −3.49 (9d) — hot dailies are where the book's losers live. This replicates
  the RSI lab's RSI(7) top ≥ 80 finding on a second oscillator.
- BUT: every one of these clears |t| and placebo on only 5–9 day-blocks —
  27 "reported, NOT believed" lines. Best rail cohort (rails, rsi 7/14):
  +0.547 vs +0.233, t 1.69 (10d) — doesn't even clear |t|. Fresh crosses:
  nothing (all |t| ≤ 1.7).

**Live pass (9.2 d, 143 closed rows, 143 with readings):**
- Direction agrees with paper (low daily StochRSI cohorts positive, e.g. %D
  bottom ≤ 50: +0.366 vs −0.185, t 32.9 — on TWO day-blocks, meaningless),
  but the live window is so short that most significant-looking cohorts sit
  on 2 day-blocks. Zero cohorts carry ≥10 blocks. Nothing to believe yet.

**Verdict (§7):**
- ENGINE: daily StochRSI offers nothing promotable — max |t| 1.87 over ~500
  cohorts, crosses and rails dead. The engine's verdict is FINAL for this
  window: do not gate engine entries on daily StochRSI.
- BOOKS: the paper shape ("enter weak dailies, avoid hot dailies") now
  replicates on TWO oscillators (RSI §3, StochRSI §7) in the same 2-week
  window, but still on <10 blocks. This upgrades it from "one-off" to
  "consistent tentative shape" — still NOT promotable.
- The 4H advisor's StochRSI swap (2026-09-11) is untouched and unaffected:
  this lab reads the DAILY bar on books/engine entries; it changes no config.

**Next step (pre-registered):** keep the weekly re-run rule from §5, now
covering BOTH indicators (`lab:dailyrsi:paper` + `lab:dailystoch:paper`).
Promotion trigger unchanged: book shape holds at ≥10 day-blocks, |t| ≥ 2.5,
placebo p ≤ 0.05 → then, and only then, design the daily-weak arm as a
shadow filter (never a hard veto first). If instead the engine's "hot daily
continuation" side ever clears (§2 RSI(14) ≥ 70 was closest at t 2.37), the
keep-filter candidate is RSI(14) ≥ 70, NOT a StochRSI band — StochRSI lost
every head-to-head on the engine book.

**Provenance (§7):** run-daily-advisor-lab.ts `--indicator=stochrsi` (this
commit), scripts `lab:dailystoch` / `lab:dailystoch:paper` / `lab:dailystoch:live`;.
`stochRsiSeries` imported from src/lib/htf-advisor.ts (shipped 4H definition,
line ~424); local 1d kline cache; typecheck `bun tsc -b --noEmit` clean.
Sandbox flapped heavily during the session; all three passes completed inside
stable windows (exit 0, full output archived at /tmp/dstoch_{engine,paper,live}.txt).

## 8. Sep 27–28 drawdown audit + `d1-stoch-exhaust` shadow tag (2026-09-28)

**Trigger:** user asked what went wrong on the Sep 27–28 drawdown and what the
higher timeframes said, so it can be avoided.

**What happened (both books, Sep 27 + 28):** paper −15.8R over 37 trades
(21% win); live −7.2R on Sep 28 (0/7) after a +2.1R Sep 27. Every loser
(44 of them, −43.7R combined) was a LONG, stopped ≈ −1R. Losses clustered in
the NY block (12:00–21:00 UTC: −27R of −33R). 19 losers came from 5 coins
(TAO, AVAX, APT, INJ, SOL) re-entered 2–3× each.

**The HTF signature at losing entries (causal, closed bars only):**
- Daily StochRSI %K (14/14/3/3) med **76.7** at losers vs 70.6 at winners —
  buying coins whose daily stochastic was still pinned near 100 after a run.
- Price only **~2.3% above the 4H EMA20** at losers vs **5.1%** at winners —
  the "pullback" had already decayed back to the 4H mean. Fuel gone.
- 44/60 entries tagged `htfTrend1h = down`; the 15 tagged `up` went **0/15**
  (−14.6R) — buying after the up-move already extended.
- Combo: LONG + dK ≥ 75 + ≤4% above 4H EMA20 → last 2 days: **19 trades,
  −0.99 R/t, 0% wins**. Excluding them, the remaining 41 trades ≈ flat
  (−2.2R) instead of −20.9R.

**But (honesty, repo bar):** on full book history (~20 days, 622 longs) the
%K ≥ 75 cohort is still the book's worst (0.13 vs 0.27 R/t rest) yet the
day-paired test gives only **7 day-pairs, |t| ≤ 1.0** — under the promotion
bar (≥10 blocks, |t| ≥ 2.5, placebo p ≤ 0.05). Direction is consistent with
the engine's own hot-daily weakness (§2/§7), but this is a HYPOTHESIS.

**Action taken — SHADOW TAG ONLY, no behavior change:**
- `src/lib/d1-shadow.ts`: `D1Reading` gains `dStochK` (daily StochRSI %K from
  the shipped `stochRsiSeries`, same closed-bar series); new LONG-only tag
  `d1-stoch-exhaust` (constant `D1_STOCH_EXHAUST_K = 75`) in `d1ShadowTags`.
  Fail-open: null reading never tags, nothing blocks, nothing scores.
- `src/convex/d1ShadowCache.ts` + schema: `dStochK` carried in the cached
  reading (optional field, old rows read as null — no backfill needed).
- `strategyEngine.ts` + `liveBrokerRuntime.ts`: `d1StochK` stamped onto
  decision/entry rows next to the existing d1 shadow numbers.
- Note: the audit's exact combo also used the 4H-EMA20 distance, which the
  tag does not capture; the forward record prices the %K clause alone, and
  `d1StochK` on each row lets the journal re-derive richer forms later.
- Tests: `d1-shadow.test.ts` extended (fires at ≥75, not below, never on
  null, never on SHORT); 13/13 pass. `bunx convex dev --once` +
  `tsc -b --noEmit` clean.

**Pre-registered promotion rule (same as §5/§7):** run the shadow check
weekly. If `d1-stoch-exhaust`-tagged longs accumulate a forward record that
clears ≥10 day-blocks with day-paired |t| ≥ 2.5 and placebo p ≤ 0.05, design
a real gate (likely the two-clause combo, vetoes only). Until then it
records, it does not block.
