# ENTRY RISK AUDIT — can the ENTRY logic be changed to lessen the drawdown?

**Question (2026-09-22):** be the antagonist. Find the flaws in the stack — specifically the
*entry* logic — and say what to change or add so the drawdown is smaller.

**Answer, up front:** the drawdown on this record is **not** an entry-quality problem, and the
obvious portfolio fixes all made risk-adjusted return **worse** when measured. The one thing that
did work was not a new rule at all: **the paper book was not enforcing the blocklist the live book
enforces**, and it had been trading 21 pairs the live book refuses for the whole record. That is
shipped. Everything else is either refuted below or proposed with its numbers.

---

## 0. The antagonist's own first hypothesis, refuted by its own data

The losing cluster on 2026-09-21 was all LONG and every entry carried `htfTrend1h = "down"`
against a falling tape. Obvious suspect: **gate longs on the 1H trend.**

That hypothesis is dead on contact:

| paper LONGs | n | WR | avg R | net R |
|---|---|---|---|---|
| `htfTrend1h = down` | **364** | 52.5% | **+0.428** | +155.8 |
| `htfTrend1h = up` | 23 | 60.9% | +0.691 | +15.9 |

Trading against the 1H read is the book's *normal, profitable* state. Turning the gate on removes
**364 of 390 longs** — it deletes the book, not the drawdown. (The stored config agrees and says
why: `DEFAULT_CONFIG.htfGateLong = false` with a measured note that at every period 5–100 the
1H-down long bucket was the *most* profitable long bucket. Both stored rows instead gate on the
**4H** EMA75 read, which is the spec's filter — a different gate from the one this hypothesis
attacks.)

The lesson this sets up: on this book, a gate that looks obviously right from the losing cluster
is usually wrong across the whole record.

---

## 1. The flaw inventory (verified, not inferred)

### F1 — The two books run different *safety* lists. **This is the finding.** (SHIPPED)

Per-book config rows are deliberate: paper reads `"ema-momentum"`, live reads `"live"`, so a panel
edit on one book can never leak into the other. That is right for strategy knobs. It is wrong for a
blocklist, because a blocklist is a decision about pairs, not about a book.

| row | blocklist | read by |
|---|---|---|
| `live` | **21 pairs** — ADA, JASMY, PYTH, WIF, PENDLE, DOT, LINK, XRP, RENDER, SEI, WLD, ONDO, ZEC, ARB, PONS, USOIL, XAU, TESLA, SPCX, NVDA, XAG | the live book |
| `ema-momentum` | **`["ENA","JASMY"]`** | the paper book |

So the paper book — *the bed every gate in this system is validated on* — took **115 of its next
201 entries (57%)** on pairs the live book will not trade at all. The live book took **zero**
blocklisted entries in the same window (`liveBroker.ts` checks the list before it fetches).

### F2 — Both circuit breakers are disarmed

| row | `breakerEnabled` | `liveBreakerEnabled` |
|---|---|---|
| `proxy` *(retired book)* | **true** | **true** |
| `live` | `undefined` → off | **false** |
| `ema-momentum` *(paper)* | **false** | n/a |

`computeBreakerState` returns `paused: false` with the reason `"Circuit breaker disabled"` whenever
`breakerEnabled` is false — it is not a soft limit, it is a no-op. And `liveBreakerEnabled: false`
is why the live loss-streak breaker last tripped on **2026-09-11**, not during the 09-21 episode,
despite streaks of 3 and 5 consecutive losses that day. The only book with either breaker armed is
the one that doesn't trade.

### F3 — The breaker measures *loss*, not *drawdown* — so it structurally cannot see this

The daily-loss trigger is `dailyPnl <= -(balance × breakerMaxDailyLossPct)` measured from **the
day's starting balance**. On 2026-09-21:

| time | realized R | realized USD |
|---|---|---|
| peak, 15:17Z | +201 | +$201 |
| trough, 18:12Z | −10R on the episode | **−$69.72 given back** |
| day close | **+196** | **+$196.16** |

A $69.72 peak-to-trough give-back — **15.3% of the $454 book**, and the single largest drawdown in
the record — is invisible to a rule that asks "is the day negative yet?". The day never was. The
threshold is also stale by two orders of magnitude: 5% of balance is $22.72 against a book whose
daily swing is ±$200.

### F4 — Every gate judges ONE candidate; nothing judges the book

There are ~10 entry gates (minScore, drift, HTF, flow, trend, RSI, stretch, advisor veto, session,
side switch) and **not one of them is portfolio-aware**. Measured on the paper record:

- concurrency: median **13**, p90 **20**, peak **25** — all LONG, all BTC-beta alts
- **18 new entries** were opened *during* the 2h55m giveback (5 of them at 15:18Z, seconds after the
  cluster began stopping out), while 8 positions were already open at the peak

One market move is therefore sized 25×, and the entry logic keeps adding to it on the way down.
This is the mechanism F3 fails to catch.

### F5 — Paper's dollar metrics are confounded by sizing tiers (a measurement caveat, not a gate)

Implied risk/trade differs by session ($2.40–2.96 outside `ldn-ny`, median $4.30 inside it). Any
**dollar** drawdown comparison therefore mixes edge with notional. R-space is the honest metric
throughout this audit, and where a rule improves `$`DD far more than `R`DD, that gap is sizing, not
edge. It is called out below where it happens.

### F6 — (context, already fixed) the paper stop could not be hit

Diagnosed and fixed earlier today: paper's stop was a 5-minute ticker sample, so a wick through the
stop was invisible to it while fatal to the live book's resting bracket. Bar-accurate stops take the
book from **54.0% → 50.4%** WR. Any entry comparison on the paper record inherits that artifact's
*absence* once the fix landed on 09-20; it is not re-litigated here.

### Latent, flagged, NOT changed

`DEFAULT_CONFIG.htfGateLong = false` while **both stored rows set it `true`**. A fresh config row
would therefore ship a different long filter than the two rows that actually trade. Currently moot
(`reset.ts` leaves `strategyConfig` alone), but it is drift, and it should be reconciled
deliberately rather than discovered.

---

## 2. The counterfactual: every candidate entry rule, measured

Harness: `bun run lab:portfoliogate` (`src/lib/run-portfolio-gate-lab.ts`). It walks the recorded
paper trades in entry order and, at each entry, asks the candidate rule whether that entry still
gets taken given the book's state at that instant (open positions, realized equity, distance from
its running peak). Taken entries keep their recorded result exactly; sizing is held at each trade's
recorded risk so **selection** is isolated from **compounding**.

`R/DD` = final R ÷ max drawdown in R — return per unit of drawdown. The bar for a rule is that
**R/DD rises *and* R/trade does not fall.** A cap that halves the book mechanically halves final R
without improving the edge, and the table has to show that.

**Two windows.** The stored live blocklist was last written **2026-09-19 04:27Z**, so entries before
that were taken while those pairs were tradeable — and any review that produced the list could see
them. Only entries after the stamp are out-of-sample for the list. Hindsight-fitted rules are not
evidence, so both windows are shown.

| rule | window | n | WR | total R | R/trade | maxDD (R) | R/DD |
|---|---|---|---|---|---|---|---|
| **baseline (as booked)** | full | 337 | 53.7% | +152.4 | 0.452 | 14.09 | **10.82** |
| **baseline (as booked)** | OOS | 201 | 49.8% | +73.5 | 0.366 | 14.09 | **5.22** |
| **drop live-blocklisted** | full | 134 | **64.9%** | +103.6 | **0.773** | **6.16** | **16.83** |
| **drop live-blocklisted** | OOS | 86 | 55.8% | +47.8 | **0.556** | **6.16** | **7.77** |
| no entries 13:00/16:00Z | full | 305 | 56.1% | **+158.4** | 0.519 | 13.33 | **11.88** |
| no entries 13:00/16:00Z | OOS | 179 | 52.0% | **+77.3** | 0.432 | 13.33 | **5.80** |
| no `ldn-ny` bucket | full | 277 | 56.0% | +144.1 | 0.520 | 13.53 | 10.65 |
| no `ldn-ny` bucket | OOS | 165 | 53.9% | **+81.1** | 0.491 | 13.53 | **5.99** |
| concurrency cap ≤ 6 … 20 (FIFO) | full | 149–327 | 48.3–53.5% | +47.9–+145.4 | 0.322–0.445 | 6.95–14.09 | 6.05–**10.32** |
| concurrency cap ≤ 6 … 20 (FIFO) | OOS | 107–200 | 48.1–50.0% | +39.1–+74.5 | 0.328–0.373 | 8.24–14.09 | 3.92–**5.29** |
| **ranked** cap ≤ 6 … 20 | full | 149–326 | 50.8–53.1% | +67.7–+140.8 | 0.371–**0.454** | 9.20–14.09 | 7.36–**9.99** |
| **ranked** cap ≤ 6 … 20 | OOS | 105–200 | 48.0–50.4% | +41.0–+74.5 | 0.311–**0.394** | 9.20–14.09 | 3.55–**5.29** |
| same-side cap ≤ 5 / 8 / 10 | full | 136–230 | 44.1–50.4% | +29.4–+85.6 | 0.216–0.372 | 8.95–12.05 | 3.28–7.11 |
| give-back ratchet ≥ 3R | OOS | **13** | 23.1% | **−4.2** | −0.323 | 8.16 | **−0.51** |
| give-back ratchet ≥ 4.5R | full | 149 | 55.7% | +71.1 | 0.477 | 8.16 | 8.71 |
| blocklist + **ranked cap 10** | full | 134 | 64.9% | +103.6 | 0.773 | 6.16 | 16.83 |
| blocklist + **ranked cap 10** | OOS | 86 | 55.8% | +47.8 | 0.556 | 6.16 | 7.77 |
| **blocklist + no 13/16:00Z** | full | 125 | **67.2%** | +104.4 | **0.835** | 6.16 | **16.95** |
| **blocklist + no 13/16:00Z** | OOS | 78 | **59.0%** | +50.2 | **0.644** | 6.16 | **8.15** |

### The autopsy on the blocklist rule

Out-of-sample, derived from the two cohorts (the lab's two rows):

| cohort | n | WR | R/trade |
|---|---|---|---|
| **blocked** by the live row | 115 | **45.3%** | **+0.223** |
| kept | 86 | **55.8%** | **+0.556** |

A 0.33 R/trade gap in the direction the list was drawn for, on entries *after* the list was
written. An independently cut window (entry ≥ 2026-09-19T00:00Z) agrees: 42.3% vs 53.9% WR,
+0.217 vs +0.549 R/t. And the live book, which does enforce the list, took **0** such entries.

### The autopsy on the cap — why it fails, including when ranked

Ranking by the signal score already in hand (instead of arrival order) *does* repair the edge
destruction: at cap 6, ranked holds R/trade at **0.454** against a 0.452 baseline, where FIFO
collapses to 0.322. But total R still falls 152.4 → 67.7 while maxDD only falls 14.09 → 9.20. **You
give up 56% of the return to remove 35% of the drawdown**, at every cap level, in both windows. The
drawdown is not concentrated in the trades a cap removes; it is spread across the book, so removing
trades removes edge proportionally.

The give-back ratchet is worse than inert, it is **degenerate**: once realized equity sits `level`
below its running peak the book stops opening positions, so it cannot earn its way back — the OOS
3R and 4.5R rows are identical (n=13 both) precisely because it never re-arms. −4.2R over three
days.

### The structural point the cap family misses

`blocklist + ranked cap 10` is **identical** to `blocklist` alone in both windows (full: n=134,
+103.6R; OOS: n=86, +47.8R). With 10 tradeable crypto pairs and one position per pair, the book
**cannot** hold more than 10 at once. The universe cut *is* the exposure cap — measured peak
concurrency drops from 25 to **9**. A separate concurrency knob is not just unnecessary, it is
harmful when it acts on the 30-pair universe, which is the only place it does anything.

---

## 3. What shipped

**Blocklist parity — resolved at READ time** (`strategyEngine.getConfig`, both books):

```ts
if (name !== "live") {
  const liveRow = await readConfigRow(ctx, "live");
  merged.blocklist = blocklistUnion(existing.blocklist ?? [], liveRow?.blocklist ?? []);
}
```

- New pure `blocklistUnion(a, b)` in `src/lib/layer2-signal.ts` — sorted, de-duplicated, **monotone**:
  adding a pair to *either* list blocks it on both; **removing one takes an edit to both rows**. A
  safety list that can shrink from one side alone is exactly how this divergence happened.
- **Paper only.** The live row is never written, from anywhere, so this can never widen or narrow
  what the trading book may do. `getConfig({ book: "live" })` still returns its own 21 pairs.
- Resolved on **read**, not migrated into the row: no writes, no cron, no race with the tick, and
  the strategy console now displays the list the gate actually enforces.
- `pairReview` now reports `blocklist` (the **enforced** union), `paperBlocklist`, `liveBlocklist`,
  and `blocklistDivergence` — so the panel that *decides* the list can no longer silently disagree
  with the gate that *enforces* it. Reading one row is how a 2-vs-21 split stayed invisible.
- **Verified through the real query path** (not just by reading the diff):
  `getConfig` → 22 pairs, `getConfig({book:"live"})` → 21 pairs unchanged,
  `pairReview` → `blocklistDivergence` = 21 pairs.

**Side effects, all in the drawdown-reducing direction:** 21 fewer pairs of 400-bar kline fetches
per paper tick (the gate is checked before any MEXC I/O), and concurrency bounded at 10 by
construction.

## 4. Proposed, not shipped — and honestly, it is a smaller fish

**A UTC-hour entry block on 13:00 and 16:00** (`longBlockHours`, both engines, ships OFF pending a
6-month A/B, in the `chopGate` style). It is the only *new* rule in the family that improves both
windows on both metrics:

- full book: **+158.4R vs +152.4** on 305 vs 337 trades, R/t 0.519 vs 0.452, R/DD 11.88 vs 10.82
- OOS: **+77.3R vs +73.5**, R/t 0.432 vs 0.366, R/DD 5.80 vs 5.22
- independent support from the session study: shoulders (13+16) vs rest gap **0.80R, p = 0.0003**
  pooled, replicating in each book (paper p = 0.0026, live p = 0.0100); the 13:00/16:00 half of
  `ldn-ny` runs −0.320 R/t at 26% WR against +0.360 R/t for its own 14:00/15:00 half (p = 0.033)

**The existing knob cannot express it.** `longSessions` is a *bucket* allowlist (`asia | london |
ldn-ny | ny | late`), and 13:00 and 16:00 both live in `ldn-ny`. Dropping the whole bucket is the
wrong instrument: it improves the recent window (+81.1R OOS) but **costs R over the full book**
(+144.1 vs +152.4) and does not improve R/DD there. So this needs an hour-level field, not a
`longSessions` edit — that is the entire reason it is a proposal and not a config change.

**Its `$`DD win (−36%) is mostly sizing, not edge** (F5): those hours carry larger notional, so the
dollar drawdown improves more than the R drawdown does (14.09 → 13.33). Quoted as R-space above.

## 5. Refuted / rejected, explicitly

| candidate | verdict |
|---|---|
| gate longs on `htfTrend1h = down` | **refuted** — deletes 364 of 390 longs; those longs run +0.428 R/t |
| FIFO concurrency cap (6–20) | **rejected** — R/DD 6.05–10.32 full, 3.92–5.29 OOS, all below baseline |
| ranked concurrency cap (6–20) | **rejected** — fixes R/t, still loses 56% of R for 35% of DD; inert once the universe is cut |
| same-side (long) cap 5/8/10 | **rejected** — R/DD 3.28–7.11, worst of the family |
| give-back ratchet (3R–20R) | **rejected** — degenerate (never re-arms); −4.2R OOS at 3R |
| arm the breaker as designed | **cannot help this case** — measured from day-start balance, and 09-21 closed +$196 |
| `longSessions` bucket edit | **rejected** — wrong granularity; costs R over the full book |

## 6. Caveats that cap how far this goes

1. **Windows are short.** Paper's record is 8.9 days / 337 trades; the OOS slice is 3.1 days / 201.
   The blocklist effect survives OOS, but a 3-day confirmation is a 3-day confirmation.
2. **The blocklist is the trader's own decision, not a discovered rule** — it was drawn on live
   before this window. The OOS split is what makes it evidence rather than hindsight; the list was
   not chosen with these trades in view, and the live book's zero-violation record is independent
   corroboration.
3. **The paper book is not the live book** even after this fix: live also runs a 7-slot position cap
   and takes 10 pairs to paper's 30-pair candidate set minus 21 = 9, plus separate tick timing. The
   audit closes the *blocklist* divergence; it does not make the two records interchangeable.
4. **No shorts were taken in either window** (390 paper + 86 live entries, all LONG) despite
   `allowShort: true` and `htfGateShort: true`. Untested here and worth its own look — a book with
   no short participation has one shape of drawdown and no hedge against it.
5. Nothing in this audit re-priced entries. Every number is *selection on the recorded book*; a
   dropped trade's capital was not re-deployed.

---

## VERIFICATION — entry rules against the drawdown on the paper record, 2026-09-13 → 09-22

- **date / harness / window / universe:** 2026-09-22 · `bun run lab:portfoliogate`
  (`src/lib/run-portfolio-gate-lab.ts`) · paper book `layer2`, **337 closed trades**,
  2026-09-13 23:31Z → 2026-09-22 20:37Z (8.9 days) · OOS slice after the blocklist stamp
  (2026-09-19 04:27Z): **201 trades**, 09-19 17:03Z → 09-22 20:37Z (3.1 days).
  Config facts read from the live `strategyConfig` rows (`bun convex data strategyConfig`),
  query-path behaviour verified with `bun convex run strategyEngine:getConfig`.
- **parity anchors:** baseline replay reproduces the recorded book exactly —
  as-booked **n=337, WR 53.7%, +152.4R, maxDD 14.09R / $69.72, peak concurrency 25**; the
  2026-09-21 max-DD episode reproduces as **16 closes inside 15:17Z→18:12Z, −$52.49**, matching the
  ledger. `getConfig({book:"live"})` returns its stored 21 pairs unchanged after the fix.
- **promotion bar:** **met for the blocklist rule** on the project's own terms — the effect is
  positive in both windows and direction (R/DD **10.82 → 16.83** full, **5.22 → 7.77** OOS;
  R/trade 0.452 → 0.773 full, 0.366 → 0.556 OOS), with the blocked cohort at 45.3% WR / +0.223 R vs
  the kept cohort at 55.8% / +0.556 R out-of-sample. The paired-day *t* statistic of the
  `backtest:6m` form is **not** available for this rule: it is a universe cut on a 3-day OOS slice,
  not a 6-month fixed-strategy A/B, so no *t* is quoted rather than a proxy one. **NOT met** for
  every other candidate — all rejected on the numbers in §2.
- **autopsy:** the blocklist rule removes **115 of 201 OOS entries (57%)** carrying **45.3% WR and
  +0.223 R/trade** while the kept 86 run **55.8% / +0.556** — the removed cohort is the worse one on
  both metrics, which is the opposite of the cap family, where removed trades are *better* than
  average (FIFO cap 6 drops the book from 53.7% to 48.3% WR). Skew: all entries LONG, and the effect
  is a LONG-only effect by construction since no shorts exist in the window.
- **shipped state:** **armed** — blocklist parity resolved at read time in
  `strategyEngine.getConfig`; `blocklistUnion` in `src/lib/layer2-signal.ts`; `pairReview` divergence
  reporting. **Logged-only / proposed:** the 13:00+16:00Z hour gate (ships OFF). **Refuted:** the
  1H-trend long gate. **Rejected:** FIFO + ranked concurrency caps, same-side caps, give-back
  ratchet, breaker-as-designed, `longSessions` bucket edit.
- **checks:** `bun convex dev --once` clean · `bun tsc -b --noEmit` clean ·
  **560 tests / 38 files passing** (+7 `blocklist-parity` pins, one of which is a source guard that
  fails if a second mechanism for the list ever reappears).
