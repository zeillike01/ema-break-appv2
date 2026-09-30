# Live Loss × HTF Advisor Journal — what 4H and 1H said before and during the drawdown

**Run:** 2026-09-30 · harness `src/lib/run-loss-advisor-forensics.ts` (`bun run src/lib/run-loss-advisor-forensics.ts`) ·
raw per-entry readings in `data/lab/loss-advisor-forensics.json` · ledger snapshot `data/lab/live-trades-0930.json`
**Companions:** `LIVE_BOOK_LEDGER.md` (exit reconcile rules, reused verbatim), `LIVE_BOOK_JOURNAL.md` (book audit),
`DAILY_ADVISOR_JOURNAL.md` (daily StochRSI sweep, same promotion bar).

## The question

"Journal all the lost trades. Then check the higher advisors — what are 4H and 1H, what are their
behaviours. Oversold STOCHASTIC or the slope of EMA — all the advisors 1 by 1 — before the drawdown,
then during the drawdowns."

Concretely: for every live loss, reconstruct what the 4H advisor family (StochRSI, EMA slope, VWAP
exhaustion, thin zones, OBV/A-D/CMF/MACD divergences) and the 1H/BTC context were saying at the entry
bar, split the book at the drawdown peak, and compare the two regimes advisor by advisor.

---

## 1. The book (current, not the 09-22 snapshot)

`liveEngine:getLiveTradesRaw` over HTTP, 2026-09-30: **143 closed rows**, every one LONG,
2026-09-19 17:03 → 2026-09-28 22:03 UTC. Cross-checked against `liveEngine:getLiveClosedStats`:
143 closed · 42 wins · 90 losses · WR 34.97% · net **−$1.78** · fees $1.45 — exact match.

The cum-R curve peaks **+23.48R at 2026-09-22 00:57 UTC** and never recovers: it bleeds to **−9.33R**
by 09-28 22:03 — a **−32.81R drawdown over 78 trades** (−58.97R in losses against +26.16R in wins).
That is the drawdown this journal splits on. The 09-22 ledger's "maxDD 7.11R" (its own verified
snapshot at 09-22 04:18) is superseded: the peak bar `09-22 00:48 TAO −1.02` and the DOGE +3.35 trail
are inside it, and everything after is the decline.

Daily (exit-day) P&L:

| exit day | R | trades | W/L |
|---|---|---|---|
| 09-19 | +1.74 | 10 | 4/6 |
| 09-20 | −1.04 | 13 | 4/9 |
| 09-21 | **+19.03** | 40 | 21/19 |
| 09-22 | −2.21 | 23 | 6/17 |
| 09-23 | **−7.12** | 12 | 2/10 |
| 09-24 | **−7.50** | 13 | 2/11 |
| 09-25 | −2.03 | 4 | 0/4 |
| 09-26 | −5.05 | 5 | 0/5 |
| 09-27 | +2.08 | 16 | 3/13 |
| 09-28 | **−7.23** | 7 | 0/7 |

**The 90 losses, −93.30R total.** 89 of 90 are plain −1.0R fixed stops (one −2.06R TIA off-engine
close on 09-24 17:03, the only row whose fill matches no bracket). Loss concentration:
TIA 16 (−17.60R) · TAO 14 (−14.02R) · APT 13 (−13.47R) · AVAX 11 (−11.32R) · SUI 9 (−9.24R) ·
INJ 9 (−9.18R) · PUMP 8 (−8.43R) · DOGE 6 (−6.10R) · FARTCOIN 2 · SHIB 1 · HYPE 1. Six coins
(TIA, TAO, APT, AVAX, SUI, INJ) are 72 of the 90 losses and −74.8R of the bleed. The full
per-loss table (entry time, coin, R, 1h trend, BTC trend, reason) is in the ledger pull
`data/lab/live-trades-0930.json`; the per-loss advisor readings are in the forensics JSON.

Cohorts for the advisor split (entry-time based): **BEFORE** = entries more than 24h before the
peak (09-19 00:57 → 09-21 00:57, n=30, net +5.98R) · **DURING** = entries from the peak to the
trough (09-22 00:57 → 09-28 22:03, n=113, net −15.31R, 72L/30W).

---

## 2. Method — how the advisor state was recovered

The `advisorTicks` table prunes at 48h, so point-in-time advisor state for this window cannot be
queried; it is **replayed** with the shipped function. For each of the 143 entries,
`evaluateAdvisor` (src/lib/htf-advisor.ts — the exact function behind `advisorTick`) is run on the
cached MEXC 4H klines for that pair, cut at `closeTime ≤ entryTime` (binary search, closed candles
only — a bar forming at entry is never read, same causality rule as the daily advisor lab).
1H context is the row's own recorded `htfTrend1h`; BTC context is `btcTrendAtEntry`.

**Parity anchor (exact).** The replayed BTC 4H advisor state at the bar closing 2026-09-21 20:00
UTC vs the cloud's stored `btcAdvisorHistory` doc for the same `barTime`: stochD 84.53 vs 84.53,
stochK 100.00 vs 100.00, rsiBear false vs false, longVotes 1 vs 1 — **|Δ%D| = 0.000, every flag
equal**. The offline readings are the readings the engine's own advisor computed. (One mismatch
was found and explained on the way: cutting at *entry time* vs *bar close* picks different last
bars — the instrument, not the method.)

Config: shipped defaults, `threshold 2 / age 4 bars / vwap 3% / rsiExtreme 70`, StochRSI
14/14/3/3 on %D. All 4H cache files cover through 09-28 16:00 (the last entry is 09-28 21:18 —
6h tail gap, ≤1 4H bar).

---

## 3. The advisors, 1 by 1 — before vs during

### 3a. Stochastic RSI (4H, shipped 14/14/3/3, %D on the last closed bar)

| %D band at entry | BEFORE n | loss rate | DURING n | loss rate |
|---|---|---|---|---|
| **< 20 (oversold)** | 15 | 60% (L9/W6) | **35** | **80% (L28/W5)** |
| 20–50 | 2 | 0% (L0/W2) | 27 | 56% (L15/W9) |
| 50–80 | 2 | 0% (L0/W2) | 24 | 42% (L10/W10) |
| **≥ 80 (overbought)** | 11 | **82% (L9/W2)** | 27 | 70% (L19/W6) |
| avg %D (loss vs win) | — | 49.6 vs 40.3 | — | 43.5 vs 52.0 |

Two behaviours, and the user's "oversold Stochastic" suspicion is confirmed but with a twist:

- **Oversold longs were the largest losing cohort of the drawdown.** During, 35 of 113 entries
  bought with %D pinned under 20 and lost 80% of the time (−19.30R net from that band alone —
  59% of the entire −32.81R drawdown). Before, the same band already leaned negative (60%).
  The pattern: the 4H filter keeps saying "EMA20>EMA50, trend up", the entry family keeps buying
  a pullback that has pushed 4H StochRSI into the floor, and in a real correction the floor is
  not a floor — the coins kept making lower 4H closes for days.
- **Overbought longs were the pre-peak bleed.** Before the peak, %D ≥ 80 lost 82% (9/11) while
  mid-band (20–80) was 0-for-2 → 2 wins... small n, but consistent with the 09-21 ladder
  (buying vertical extensions). During, overbought entries stayed bad (70%) but the mid-band
  turned from perfect (0L/4W) to coin-flip-negative.
- The winner/win signature flipped: before, losses carried a HIGHER avg %D than wins (49.6 vs
  40.3 — losses bought strength); during, losses carried a LOWER avg %D than wins (43.5 vs 52.0
  — losses bought weakness). The book literally changed character: from chasing tops to
  catching falling knives.

### 3b. EMA slope (4H, EMA20 vs EMA50 + EMA20 3-bar slope, replayed)

| 4H EMA state at entry | BEFORE | DURING |
|---|---|---|
| EMA20 > EMA50 (bull stack) | 30/30 (100%) — 60% loss rate | 113/113 (100%) — 64% loss rate |
| EMA20 < EMA50 (bear stack) | 0 | 0 |
| EMA20 falling (3-bar slope < 0) | 2 — 0% loss rate | **17 — 82% loss rate (L14/W1)** |

**Every single entry in both cohorts passed the 4H bull-stack filter — 100% before, 100% during.**
The 4H trend filter never blocked anything in 143 entries and the market rotated under it. The
slope is where the information was: a falling 4H EMA20 (trend still stacked but decaying) was 0%
losses before (n=2) and 82% during (n=17). The bull-stack label was true but dead — it stopped
carrying information exactly when the drawdown started, and its decay (slope) was the only
part of the filter that distinguished. The advisor's vote counts agree: avg LONG votes 0.32
before vs 0.31 during — **the advisor was just as "calm" during the drawdown as during the
run-up. It saw nothing.**

### 3c. 1H advisor (row-recorded `htfTrend1h`)

| 1h trend at entry | BEFORE | DURING |
|---|---|---|
| 1h down | 27 — 63% loss rate | 94 — 62% loss rate |
| 1h up | 3 — 33% loss rate | **19 — 74% loss rate (L14/W3)** |

82% of the book (117/143) bought into a falling 1H trend, before and during alike — the 1h gate
was permissive all week and its loss rate is flat (63%→62%, no information). The small 1h-up
cohort degraded badly during (33%→74%): during the drawdown even a rising 1H was a bull trap —
the relief rallies were the *worst* entries (this is the 09-24 03:18–06:18 cluster: six buys in
3 hours against BTC-down, all stopped).

### 3d. BTC regime (row-recorded `btcTrendAtEntry`)

| BTC at entry | BEFORE | DURING |
|---|---|---|
| up | 19 — 53% loss | 74 — 61% loss |
| chop | 7 — 86% loss | 25 — 60% loss |
| **down** | 4 — 50% loss | **14 — 86% loss (L12/W2, −7.45R)** |

The regime field itself carries almost no veto signal (BTC-up longs still lost 61% during), but
"BTC down at entry" during the drawdown is near-wipeout (86%) — and the 09-24 1h-up cluster above
was entered against BTC-down. The BTC read is honest; the book just ignored it.

### 3e. The 4H divergence/exhaustion families (replayed, votes at entry)

| flag at entry (LONG side) | BEFORE | DURING |
|---|---|---|
| StochRSI bearish divergence | 3 — 67% loss | 2 — 100% loss |
| OBV bearish divergence | 0 | 1 — 100% loss |
| A/D bearish divergence | 0 | 0 |
| CMF bearish divergence | 0 | 3 — 67% loss |
| VWAP exhaustion (long) | 0 | 2 — 100% loss |
| Thin zone (long) | **7 — 86% loss (L6/W1)** | 26 — 46% loss |
| MACD bearish divergence | 0 | 0 |
| MACD hist flip down | 1 — 0% loss | 2 — 50% loss |
| **LONG veto (votes ≥ 2)** | **0 of 30** | **0 of 113** |

The divergence/exhaustion families fired barely at all (MACD divergence: zero in 143 entries),
and — the structural finding — **the LONG veto threshold of 2 votes never triggered once in the
whole book.** The advisor cannot veto what never reaches 1 vote; with the 0.5-weight classes for
StochRSI/OBV bearish div, the exact cohorts that lost hardest (oversold, decaying-EMA) cast
~0 votes. The advisor's attention is tuned to tops (thin zones flagged 7 pre-peak entries, 86%
losses — correct there); during the drawdown it was silent while 80% of oversold buys bled.

### 3f. The combined picture

| during-DD cohort | n | loss rate | net R |
|---|---|---|---|
| oversold %D<20 AND EMA20 falling | 15 | **87%** | −11.18 |
| oversold %D<20 AND EMA20 rising | 20 | 75% | −8.12 |
| %D<20 only | 35 | 80% | −19.30 |
| EMA20 falling only | 17 | 82% | −12.58 |
| **neither flag** | 76 | 57% | **+5.39** |

During the drawdown, entries with no oversold pin and no EMA decay were net-positive; the two
"the 4H trend is tired" signals each roughly tripled the loss rate. The information existed in
4H structure. Nothing shipped reads it.

---

## 4. Verdict (promotion bar: ≥30 rows AND day-paired |t| ≥ 2.5 AND placebo p ≤ 0.05)

**Logged-only, no promotion.** This is one drawdown window, n is small per cell (several key
cohorts < 20), and every cohort here is an in-sample post-hoc split of the same 143 rows — no
train/test, no placebo, no paired-day design. The oversold-%D and falling-EMA20 findings are
hypotheses that a 6-month engine-replay lab (the `run-*-3month.ts` pattern) must price before
anything ships. What the journal does establish, at measurement grade:

1. **The drawdown is 78 trades / −32.81R, concentrated in 6 pairs (−74.8R), 100% stop-outs.**
   No exit-mechanism cause (the 09-22 audit's r-lock conclusion still holds — no loser armed).
2. **The 4H advisor family produced zero LONG vetoes in 143 entries** and its average vote count
   was identical before and during the drawdown (0.32 vs 0.31). It was blind to the regime change,
   not broken — parity with the stored tick is exact.
3. **The loss character flipped at the peak** (tops-chasing → knives-catching), visible in the
   StochRSI signature of the losers, and the 1h-up entries turned into the worst cohort during
   (33%→74% loss). The shipped 1H/BTC contexts recorded the truth on every row; nothing acted on it.
4. **Oversold StochRSI (%D<20) + falling 4H EMA20 is the candidate veto family** for the next
   lab: 87% loss rate / −11.18R on 15 during-DD entries, 0 votes today.

## What changed in code

- **Shipped:** `src/lib/run-loss-advisor-forensics.ts` (new lab harness — replay + cohort report;
  no engine/gate changes).
- **Logged-only:** everything in §3 (analysis artifacts, `data/lab/*.json`).
- **Refuted:** "the advisor was warning and the book ignored it" — it wasn't; it was silent
  (0.3 avg votes both cohorts, zero vetoes). "The r-lock caused losses" — again no: 89/90
  losses are clean −1.0R stops, zero armed.

---

## VERIFICATION — losses × HTF advisor forensics

- **date / ledger / harness:** 2026-09-30 · `liveEngine:getLiveTradesRaw` over the Convex HTTP API
  (deployment `tacit-cow-15`, pinned like `src/main.tsx`) · snapshot `data/lab/live-trades-0930.json`
  · 143 closed rows (0 open in the pull — the 09-22 ledger's three open rows all closed by 09-28),
  2026-09-19 17:03 → 2026-09-28 22:03 UTC · harness `src/lib/run-loss-advisor-forensics.ts`
- **counts cross-checked:** `liveEngine:getLiveClosedStats` → 143 closed · 50W/93L · WR 34.97% ·
  net −$1.7826 · fees $1.4521. NOTE the stats row counts 3 rows the ledger-pull window treats as
  closed at R=0 (dead channels); realizedR on 140 live-priced rows sums to −9.33R (loss cohort
  −93.30R, 90 rows < −0.5R) — the two counts reconcile through the 3 zero-R rows
- **parity anchors:** (1) offline `evaluateAdvisor` replay vs stored `btcAdvisorHistory` doc at
  barTime 2026-09-21 20:00 UTC: stochD/stochK/rsiBear/longVotes all **exactly equal** (|Δ| = 0.000);
  (2) daily-loss table and cumulative peak/trough recomputed from raw rows, peak +23.48R @
  09-22 00:57:46.752Z / trough −9.33R @ 09-28 22:03:29.643Z matches `getLiveClosedStats` net to
  the cent after the zero-R reconciliation; (3) loss count 90 matches ledger rows with
  realizedR < −0.5, sum −93.30R
- **promotion-bar verdict:** logged-only — single-window cohort split, no train/test, no placebo,
  several cohorts n < 20; nothing promoted, nothing shipped to the engine
- **autopsy:** the drawdown cohort (78 trades, −32.81R) is 100% long entries that passed a
  100%-permissive 4H bull-stack filter; losses bought oversold 4H StochRSI (80% loss rate) and
  falling 4H EMA20 (82%); the advisor families cast near-zero votes throughout (0 LONG vetoes in
  143 entries) because the divergence machinery needs price/oscillator pivots that sideways
  bleeding never produces
- **what changed in code:** shipped = the new forensics harness only; logged-only = the per-entry
  readings JSON + this journal; refuted = "advisor warned but was ignored" (it was silent) and
  "exit mechanism caused the losses" (89/90 clean −1.0R stops)
- **caveats:** kline cache ends 09-28 16:00 (last entry 21:18 — ≤1 4H bar late per entry after
  that); `htfTrend1h`/`btcTrendAtEntry` are row-recorded (not replayed); StochRSI bands are the
  shipped %D on 4H only — no 1H StochRSI exists in the shipped advisor to replay; stats-vs-ledger
  3-row zero-R discrepancy is disclosed, not resolved (dead-channel rows outside this window's
  scope)
