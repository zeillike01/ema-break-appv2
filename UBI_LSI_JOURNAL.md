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
- **Read-only. No gate, threshold, score, or config was changed.**
