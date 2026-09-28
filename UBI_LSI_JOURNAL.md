# UBI + LSI — PERFORMANCE JOURNAL (LIVE BOOK)

**Written 2026-09-24 · book: `live` only · source: `liveTrades` (113 rows: 111 closed + 2 open) + the cached universe readings in `ubiCache`**

```bash
bun run lab:ubilsi      # live forward record: coverage, bands, buckets, stop share
bun run lab:shadowcheck # the pre-committed promotion-bar check
bun run lab:lsi         # LSI replay (20,124 entries, 09-05 → 09-22)
bun run lab:lsi3m       # LSI lookback sweep (1,618 entries, 92 days)
```

**Scope note.** This journal reads **only the live book**. The paper book is deliberately excluded —
a paper aggregate printed next to a live one gets read as one sample, and the live book is the one
being armed and audited. Nothing below is a claim about paper.

UBI (Universe Breadth Index) prices the universe's **direction**; LSI (Lockstep Index) prices its
**structure**. Both are **record-only**: nothing gates on either, and no config was changed to produce
this file.

> **SUPERSEDED IN PART — 2026-09-27 (see §7).** UBI has **not** been record-only since 2026-09-25: it
> is an armed long-side gate on both books (`ubiGateEnabled`, default ON, blocks LONGs below
> `ubiLongMax = −0.2`). That arming was recorded in code comments only, nowhere in this tree's
> journals — §7 both fixes that gap and refreshes every number below. LSI is still record-only. This
> file's scope note (live book only) is also widened in §7 to include paper, because paper is now the
> only book where tagged rows accumulate at any rate.
>
> **RESOLVED — 2026-09-28 (see §8).** The veto was rolled back: UBI is **record-only again** on both
> books (`ubiGateEnabled` is now opt-IN and stored `false` on paper + live), so the "armed gate"
> warning above no longer describes the running system. The shadow tag still writes every decision.

---

## 0. Verdict

| | UBI | LSI |
|---|---|---|
| Forward readings on the live book | 13 of 111 closed rows (11.7%) | 12 of 111 closed rows (10.8%) |
| Tag ever fired? | **yes** — `ubi-long-against`, 9 rows | **NEVER — 0 rows** |
| Live band vs fire line | p50 −0.742 (line 0) | max **0.553** (line 0.65) — never crossed |
| Live record supports the thesis? | **cannot say** — too thin, and its one apparent signal is a single cluster (§3) | **untestable** — no data |
| Replay direction | real, wrong sign for a blanket veto | **unanimous negative**, all six lookbacks |
| Clears the promotion bar? | **no** (n=9 < 30) | **no** (single-day population, no paired t) |

> **Refreshed 2026-09-27 in §7** — the live band, the tagged rows, the LSI fire line and the sign of
the UBI cut have all moved since this table was written. Read §7 before citing any row above.

**One sentence each.** **LSI has no forward performance at all** — its fire line has never been
crossed on the live book, so the shadow tag is accumulating nothing and its entire case rests on
replays that cannot clear the bar. **UBI is writing, and its tagged rows underperform the rest — but
the live sample is far too small to confirm or refute the replay finding**, and the one bucket that
looked like a contradiction is four rows from a single 15-minute window.

---

## 1. Coverage — is the indicator even writing?

| field | live rows carrying it (closed) |
|---|---|
| `ubiAtDecision` | 13 / 111 (11.7%) |
| `lockstepAtDecision` | 12 / 111 (10.8%) |
| `lockstep3hAtDecision` | 7 / 111 (6.3%) |

The wiring is correct and the values are real — I checked each live row against the `ubiCache`
bucket it was stamped from and they match exactly. Coverage is low for the right reason: UBI was
wired 2026-09-23 and LSI 2026-09-24, so only the last ~1.5 days of a five-day live book carries them.

**Every UBI/LSI number in this journal is therefore drawn from ~10% of the book.** That is the first
thing to hold in mind before reading any table below.

---

## 2. LSI — the fire line has never been reached on the live book

### 2a. The band vs the line

| reading | n | min | p50 | max | fire line | crossed |
|---|---|---|---|---|---|---|
| LSI 4h (`lockstepAtDecision`) | 12 | 0.404 | 0.518 | **0.553** | ≥ 0.65 | **0 / 12** |
| LSI 3h (`lockstep3hAtDecision`) | 7 | 0.269 | 0.602 | **0.602** | ≥ 0.65 | **0 / 7** |

The last 60 `ubiCache` buckets independently confirm it: over 09-19 → 09-24 the 4h LSI ranged
**0.265 → 0.599**, never approaching 0.65. The cache averaged **31 pairs** — essentially the same
universe size the replay labs use (32) — so this is **not** a universe-size mismatch shrinking the
mean. The universe simply never went into lockstep, by this definition, during the entire life of the
live book.

**Consequence: the LSI shadow tag's forward record is empty by construction, not by prediction.**
`lab:shadowcheck` reporting "no LSI tag" on the live book is not a null result; there is no result.
No amount of reading the live ledger produces an LSI performance figure.

### 2b. What the replays say (the only LSI evidence that exists)

`lab:lsi` — 20,124 entries — the tag as wired (LSI ≥ 0.65, both sides):

| | n | net R | R/t | WR | PF | stop share | maxDD |
|---|---|---|---|---|---|---|---|
| deleted (lockstep) | 372 | **−124.50** | **−0.335** | 22.8% | 0.57 | **77.2%** | 209 |
| kept | 19,752 | +4,912 | +0.249 | 46.0% | 1.46 | 53.5% | 1,160 |

Side split: **LONG in lockstep −145.25R / −0.470 R/t (n=309, stop share 82.5%)**; **SHORT in lockstep
+20.75R / +0.329 R/t, PF 1.65 (n=63)**. A matched-random deletion control (500 draws, same n and
sides) is beaten outright (`pct = 0`). The block test backs the mechanism weakly: across 53 six-hour
blocks, corr(LSI at block open, block net R) = **−0.172**.

`lab:lsi3m` — 92 days, every lookback, same 0.65 line:

| lookback | lockstep n | R/t | LONG n · R/t | SHORT n · R/t | calm R/t | baseline |
|---|---|---|---|---|---|---|
| 2h (8 bars) | 357 | −0.134 | 122 · −0.336 | 235 · −0.029 | +0.077 | +0.030 |
| 3h (12) | 347 | −0.178 | 133 · −0.235 | 214 · −0.143 | +0.087 | |
| **4h (16) — shipped** | **312** | **−0.241** | **86 · −0.425** | 226 · −0.172 | **+0.095** | |
| 6h (24) | 337 | −0.118 | 81 · −0.370 | 256 · −0.038 | +0.069 | |
| 8h (32) | 333 | −0.138 | 83 · −0.235 | 250 · −0.106 | +0.074 | |
| 12h (48) | 292 | −0.171 | 80 · −0.130 | 212 · −0.187 | +0.075 | |

**Every arm agrees on the sign**, and the shipped 4h lookback is the *most* discriminating of the six
(long −0.425 vs calm +0.095 — the widest separation in the table).

### 2c. The live-book hint, and why it is only a hint

The 12 live LSI readings cluster in two bands, and the ordering is the one the replay predicts:

| live LSI bucket | n | R/t | net R | WR | stops | stop % |
|---|---|---|---|---|---|---|
| 0.35..0.45 | 6 | +0.119 | +0.72 | 33.3% | 4 | 66.7% |
| 0.45..0.65 (**highest observed**) | 6 | **−1.199** | −7.19 | 0.0% | 5 | **83.3%** |

Higher lockstep → worse, which is the mechanism LSI was invented for — on **six rows per band**,
not one of which reached the fire line. This is a reason to keep the recorder running, nothing more.

### 2d. So why can't it promote?

Because the bar is day-paired, and the population isn't spread across days. In `lab:lsi` **all 372
tagged entries land on one day (2026-09-11)** — `blocks = 1`, `days = 1`, so no paired t can be
computed at all (`t = null`). The 3-month sweep fires far more freely (~19% of its entries), but it is
a different harness; no arm in either lab clears the pre-committed bar.

**The structural worry:** lockstep regimes arrive as *bursts*, and a burst is exactly what a
day-paired test cannot price. If LSI only ever fires in a few convulsions per quarter, the live
forward test may need many months to accumulate 30 tagged rows across ≥2 blocks. Worth knowing now
rather than at the next journal check — and it argues for tracking tagged entries per **distinct
DAY** as the progress metric, not the raw count.

---

## 3. UBI — a real live record, and the honest read of it

### 3a. The live buckets (n=13 — read as a sketch)

Almost every live reading is strongly negative — p50 **−0.742**, mean −0.285 — because 09-24's
morning entries were taken into a falling universe while the same day's evening entries came in at
**+0.677** after it flipped. Nothing landed in the middle bands at all.

| UBI at entry | n | R/t | net R | WR | stops | stop % |
|---|---|---|---|---|---|---|
| ≤ −0.5 (broad down) | 8 | −0.165 | −1.32 | 25.0% | 6 | 75.0% |
| −0.5..−0.2 | 1 | −1.020 | −1.02 | 0.0% | 1 | 100% |
| ≥ +0.5 (broad up) | 4 | −1.288 | −5.15 | 0.0% | 3 | 75.0% |

### 3b. The shipped read — side alignment

The replay's finding was that **longs against a falling universe are the poison** (−0.09 R/t) while
longs into a rising one are the book's bread (+0.48):

| live population | n | R/t | net R | WR | stop % |
|---|---|---|---|---|---|
| LONG against (UBI < 0) | 9 | −0.260 | −2.34 | 22.2% | 77.8% |
| LONG aligned (UBI ≥ 0) | 4 | **−1.288** | −5.15 | 0.0% | 75.0% |

**On the live book alone this reads backwards** — aligned longs did worse. But the aligned bucket is
not a sample: **all four rows are the same 09-24 17:03 cluster**, and one of them is the book's
*unprotected* row (TIA, −2.06R, no exchange bracket — see the trade journal §2, mistake 1). Drop that
single defective row and the aligned bucket is −3.09R over 3 rows = **−1.03 R/t**, which is simply
the book's ordinary stop economics.

So the honest statement is **not** "the live book contradicts the lab". It is: **the live book has
four aligned rows, three of them from one 15-minute window, and they cannot distinguish anything.**

### 3c. The one live read that points the right way

The tag itself — `ubi-long-against` (LONG while UBI < 0) — vs everything it excluded:

| population | n | net R | R/t | WR | stops | stop % |
|---|---|---|---|---|---|---|
| tagged (UBI < 0) | 9 | −2.34 | **−0.260** | 22.2% | 7 | 77.8% |
| kept | 102 | +5.25 | +0.051 | — | — | — |

**The tagged rows underperform the rest by 0.31 R/t and stop out 16 points more often** — exactly the
direction the tag was built to detect. That is the most encouraging line in this document, and it is
a sample of **9** against a bar of **30**. It is a reason to keep accumulating, not a reason to arm.

---

## 4. Stop-outs

Of the live book's **69 stop-outs**, only **10 carry a UBI reading** (mean −0.290; 7 of the 10 were
"against") and **9 carry an LSI reading** (mean 0.485, max 0.553 — none in a lockstep regime).

So on the stop side **both indicators are unmeasured, not exonerated.** The one forward hint, from §2c:
live's highest LSI band (0.45–0.65) is where its stops clustered — 6 rows, R/t −1.199, 83.3% stops,
against +0.119 R/t and 66.7% in the band below. The ordering is right and the sample is 6.

---

## 5. What would have to happen for either to promote

1. **LSI needs a lockstep window, not more time.** Its fire line has never been crossed in the live
   book's entire life. Watch `ubiCache.lockstep` directly (it is already logged every 30 minutes): if
   the 4h reading clears 0.65 — the running max is 0.602 on the 3h, 0.599 on the 4h — the tag starts
   collecting. Judge progress by **distinct days with tagged entries**, because the day-paired bar is
   what the promotion decision actually uses.
2. **UBI needs ~3× more tagged rows** — roughly 300–500 more live entries at current coverage. Until
   then the aligned-vs-against cut is a four-row story dominated by one defective trade.
3. **Re-tuning the LSI lookback is not the lever.** Every window in the sweep points the same way and
   the shipped 4h is the strongest separator; sample accumulation is what is missing.
4. **Nothing here should change a gate.** The promotion bar (≥30 deleted rows AND day-paired t ≥ 2.5,
   or >95% random-control beat) exists precisely so a six-row bucket can't get shipped.

## 6. Caveats

- Coverage is ~10% of the live book; both indicators were wired days before the last entry.
- Every live bucket here is below the n ≥ 30 the bar requires. They are hypothesis generators.
- The replays are single windows and are **not** live-book data: `lab:lsi` is 09-05 → 09-22 with its
  tagged population on one day; `lab:lsi3m` is 06-19 → 09-19. Neither is out-of-sample for the other.
- Removing the paper book (this revision) removed the only *confirming* forward sample for UBI's
  alignment read. That makes the live-only UBI case **weaker, not stronger** — it is now one
  9-row tagged sample and one 4-row bucket. The gap is sample size, and only more live entries close it.
- Live entries only began carrying these fields on 09-23, so nothing before row ~99 has a reading.
- **Read-only. No gate, threshold, score, or config was changed.** *(True of the tooling that produced
  this file; no longer true of the system — UBI became an armed gate on 2026-09-25. See §7.)*

---

## 7. 2026-09-27 refresh — UBI is an armed gate now, and its sign is inverted

### 7a. UBI stopped being record-only on 2026-09-25, and that arming has no journal

`ubiGateEnabled` defaults **ON** (`c.ubiGateEnabled !== false`) on **both** books; it blocks **LONGs**
while the reading is below `ubiLongMax = −0.2`; SHORTs are never blocked; it fails **open** on a missing
reading. The code dates it 2026-09-25 ("wired into the live book on the user's call" —
`h4-shadow.ts` / `layer2-signal.ts`). **No journal recorded it**: no config snapshot, no rollback line,
no pre-registered bar. Every other arming in this tree has one, so §7g writes the missing three.

Its replay is `DD_REDUCTION_JOURNAL.md` ARM A — long-side veto UBI < −0.2 kept 27,861 of 30,168
entries, deleted population **0.00 R/t**, paired **t 0.96**, maxDD **959.52 vs 1,284.02** base.
**Below the bar when it was written, and still below it.**

### 7b. It has fired 57 times — and those 57 have no outcomes

From the decision record (`strategySignals`, 4,314 rows, 09-13 → 09-27):

| | |
|---|---|
| blocks | **57 LONG decision rows** — 0 before 09-26 · 9 on 09-26 · **48 on 09-27** |
| on 09-27 | two windows: 00–04 UTC (27) and 16–18 UTC (21) |
| pairs | 12 — SUI 16, AVAX 12, PUMP 9, INJ 7, TIA 4, TAO 2, FARTCOIN 2, SOL/SHIB/DOGE/VIRTUAL/APT 1 each |
| UBI at block | min −0.667 · p50 −0.467 · max −0.226 |
| coverage | **100%** of LONG decision rows carry a reading since 09-25 → no silent fail-open |

A block is a *rejection*, not a trade — so **the gate has deleted its own evidence**. Unlike a shadow
tag, which prices the population it would have removed, an armed gate never lets that population reach
a ledger. The pre-committed bar (≥30 deleted rows **and** day-paired t ≥ 2.5) is therefore
*structurally unreachable* for an armed gate. Its entire priced record is what leaked out before it
armed: **17 paper + 9 live rows, all of them on 09-24, one day.**

### 7c. That priced record does not agree with itself

| book | gate-deleted LONGs (UBI < −0.2) | gate-allowed LONGs | read |
|---|---|---|---|
| paper | n=17 · +4.49R · **+0.264 R/t** | n=80 · +13.32R · +0.167 R/t | deletion would have **hurt** |
| live | n=9 · −2.34R · −0.260 R/t | n=29 · −10.15R · −0.350 R/t | deletion **marginally helped** |

One day, opposite signs, day-paired t incomputable (1 block each). This is not evidence in either
direction, and it is the only priced thing the armed gate has.

### 7d. The tag's record has flipped sign since §3c

§3c called `ubi-long-against` underperforming by 0.31 R/t (n=9) "the most encouraging line in this
document". On the same cut now:

| book | tagged (LONG while UBI < 0) | kept | day-paired t (kept − tagged) |
|---|---|---|---|
| paper | n=26 · **+0.427 R/t** · 46% stops | n=71 · +0.094 R/t · 58% stops | −0.54 (4 blocks) |
| live | n=13 · **+0.323 R/t** · 62% stops | n=25 · −0.668 R/t · 60% stops | **−3.10 (2 blocks)** |

Both books now say the cohort UBI flags is the **better** one, and live nominally clears the 2.5 bar in
the **wrong direction**. It is still one burst — paper 17 of 26 tagged rows on 09-24, live 9 of 13 — so
this is not a refutation. But the line §3c found encouraging is now the line that argues against the
indicator, on both books, and the promotion bar's own statistic is what says so.

### 7e. What the forward record does point at — the opposite end

Closed rows carrying a reading, on the DD lab's edges:

| UBI band | paper | live |
|---|---|---|
| ≤ −0.5 (broad down) | n=13 · +0.057 · 62% stops | n=8 · −0.165 · 75% stops |
| −0.5..−0.2 | n=4 · +0.936 · 25% stops | n=1 · −1.020 · 100% stops |
| **−0.2..+0.2 (chop)** | n=30 · **+0.688** · 33% stops | n=9 · **+0.675** · 22% stops |
| +0.2..+0.5 | n=13 · +0.175 · 54% stops | n=3 · −0.817 · 67% stops |
| **≥ +0.5 (broad up)** | n=37 · **−0.259** · 73% stops | n=17 · **−0.811** · 71% stops |

Not a one-day artifact on paper: the broad-up band lost on 09-25 (−6.2R), 09-26 (−2.5R) and 09-27
(−4.7R), winning only on 09-24 (+3.8R) — negative on 3 of 4 days, and it is the *largest* paper band.
Live's broad-up band lost on every day it appears. The row-level mechanism is visible: 09-27 held UBI at **0.933** for four hours straight (08:48 → 12:48),
six paper longs were entered into it, **all six stopped out at −1.02R** — and the reading then fell
0.933 → 0.200 in two and a half hours and to **−0.133 by 15:48**. Those six were bought at the top of
the window.

This is the **opposite** of the replay that justified the gate (ARM A: LONG with UBI ≥ +0.2 → **+0.44**
R/t; LONG < −0.2 → **0.00**). Two cautions, stated before the number is used: a four-day window that
contains exactly one top and one sustained rollover will make *any* buy-strength rule look bad, and a
breadth **ceiling** has never been replay-tested here (the vol-floor work already refuted a vol
ceiling). So **this is a hypothesis, not a finding.**

It does, however, say the gate's *line* is the less wrong of the two: the floor at −0.2 deletes only
the ≤−0.2 populations and passes both of the best bands through, whereas the tag's line at 0 cuts into
the −0.2..0 half of the chop band, which is the best band on **both** books.

### 7f. Correction to what I reported from §2a/§2c earlier today

I reported that the LSI fire line "has never been crossed", reading the max recorded on *entered rows*
(0.596). That was the wrong quantity. The `ubiCache` series itself (195 readings, 09-24 → 09-27):

| | |
|---|---|
| max reading | 4h **0.796** · 3h **0.828** |
| readings ≥ 0.65 | **22 of 195** |
| decision rows ≥ 0.65 | **285** — 09-26 ×137, 09-27 ×148 (09-24 max 0.599, 09-25 max 0.568) |
| tagged *entered* rows | paper `lsi-lockstep-long` n=2 · +0.37R (both tags) · live **0** |

The line is not unreachable — it was genuinely below on 09-24/25 and has been crossed continuously
since 09-26. What was missing was an **entry** coinciding with it: 285 decision rows cleared the line,
4 became trades. The first tagged entries are now banked (PUMP +1.39R, AVAX −1.02R) and this is the day
the LSI forward record actually started.

### 7g. State, bar, rollback

- **Armed:** UBI long-side floor, `ubiLongMax = −0.2`, both books, since 2026-09-25. Reading at
  2026-09-27T23:38Z: **−0.133** (30 pairs) — not blocking, 0.07 above the line.
- **Pre-registered bar (written here, retroactively):** ≥30 day-paired blocks with t ≥ 2.5 in the
  *correct* direction, **or** a deliberate on/off A/B window. Until then UBI stands where its replay
  put it — a **drawdown** tool (maxDD 959 vs 1,284), not a return edge.
- **Rollback:** `strategyEngine:updateConfig { book, ubiGateEnabled: false }` — one call per book.
- **The structural limit to remember:** an armed gate cannot accumulate its own forward evidence, so
  "wait for n ≥ 30 priced deletions" waits forever. Judge UBI forward only via an on/off A/B, or
  revert it to tag-only and price the tag.

**Caveats.** Paper carries a reading on 19% of closed rows, live 28% (both wired 09-23). Both books'
tagged rows are dominated by 09-24. The live book is still stalled below minimum notional, so its
tagged forward record is effectively frozen — paper is now the only book where these samples grow.
The replay-vs-forward conflict in §7e is unresolved and is the single most important open question
about this indicator.

---

## 8. 2026-09-28 — UBI reverted to tag-only on both books

**Decision: UBI is record-only again.** The `−0.2` long-side veto was rolled back the same way it was
armed on 2026-09-25 — in code — but this time with a journal entry and an explicit stored config row
on each book.

### 8a. Why it came off

All three problems §7 raised survived the day between §7 and this entry:

1. **Its replay never cleared the bar.** `DD_REDUCTION_JOURNAL.md` ARM A (LONG < −0.2 veto, kept
   27,861 of 30,168 entries): deleted population **0.00 R/t**, paired **t 0.96** against this repo's
   **2.5** bar. Its sibling arms measured 0.59 / 0.66 / 1.59. The family's only real effect was
   **maxDD 959.52 vs 1,284.02** — a drawdown tool, not a return edge.
2. **The forward record contradicted its premise.** §7d: the cohort the gate *deletes* is the
   *better* cohort on both books — paper tagged **+0.427 R/t** vs **+0.094** kept; live tagged
   **+0.323** vs **−0.668** kept, day-paired **t −3.10** (the bar's own statistic, in the wrong
   direction). Burst-dominated (≈1 day), so not a refutation — but nothing in it supports the veto,
   and the band the gate passes untouched (broad-up UBI ≥ +0.5) is the *worst* band on both books
   (§7e: paper −0.259 R/t / 73% stops, live −0.811 / 71%).
3. **It could never earn its own evidence.** An armed gate deletes the rows its promotion bar needs:
   **57 blocks ever** (all LONG, 48 of them on 09-27), and the ≥30 *priced* deletions the bar demands
   are structurally unreachable while it is armed (§7b). Leaving it on is a permanent verdict by
   default — the exact failure mode every other arming in this tree was journaled to avoid.

The reading had also gone inert: the last live value before the rollback was **−0.133** (30 pairs,
2026-09-27T23:38Z) — 0.07 *above* the line, blocking nothing while still costing a veto branch.

### 8b. What changed

- `src/lib/layer2-signal.ts` `DEFAULT_CONFIG`: `ubiGateEnabled: false` (was `true`).
- `src/lib/layer2-signal.ts` `resolveConfig`: now `c.ubiGateEnabled === true` — the veto is **opt-IN**.
  A missing or malformed stored value resolves to OFF, so a config reset can never silently re-arm it.
  This is deliberately the *opposite* of the H4 / `ltf5mGateEnabled` default-ON convention, and the
  field's comments now say so.
- Stored rows: `strategyEngine:updateConfig { book, ubiGateEnabled: false }` — **both books written
  `false`** and read back `false` (`getConfig` returns `ubiGateEnabled: false` on paper + live).
- `src/lib/check-arm-readiness.ts` and `src/components/StrategyConfigPanel.tsx`: the mirror default-ON
  reads (`!== false`) → opt-in (`=== true`), matching `resolveConfig`.
- **Unchanged on purpose:** `ubiGateBlocks`, `UBI_GATE_LONG_MAX = −0.2`, the `strategyEngine`
  validator, the live call site, and the shadow tag. The gate is **disarmed, not deleted** — it stays
  wired for a future pre-registered A/B.

### 8c. What actually prices UBI now

The shadow tag (`ubi-long-against` / `ubi-short-against`, `UBI_ALIGN_LONG/SHORT = 0`) is the only UBI
signal that writes, and it now prices the population a gate *would* have deleted instead of silently
removing it. Rebuild the forward record with:

```bash
bun run lab:ubi         # gate firing history + the priced tag cohorts
bun run lab:shadowcheck # the pre-committed promotion-bar check
bun run lab:ubilsi      # live forward record: coverage, bands, buckets, stop share
```

### 8d. Re-arming (deliberately explicit)

```bash
bunx convex run strategyEngine:updateConfig '{"book":"paper","ubiGateEnabled":true}'  # one call per book
```

Pre-requisite before it goes back on: a **pre-registered on/off A/B window** — the only design that can
price an armed gate forward — or ≥30 *priced* deletions with day-paired **t ≥ 2.5** from the tag
record. §7g's bar stands unchanged.
