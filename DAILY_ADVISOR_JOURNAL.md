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
