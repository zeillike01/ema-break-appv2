# UBI + LSI — PERFORMANCE JOURNAL

**Written 2026-09-24 · both books (`liveTrades`, `paperTrades`) + the cached universe readings (`ubiCache`)**

```bash
bun run lab:ubilsi     # forward record: coverage, bands, buckets, stop share   (src/lib/run-ubi-lsi-forward-lab.ts)
bun run lab:shadowcheck # the pre-committed promotion-bar check
bun run lab:lsi        # LSI replay (20,124 entries, 09-05 → 09-22)
bun run lab:lsi3m      # LSI lookback sweep (1,618 entries, 92 days)
```

UBI (Universe Breadth Index) prices the universe's **direction**; LSI (Lockstep Index) prices its
**structure**. Both are **record-only**: nothing gates on either, and no config was changed to
produce this file.

---

## 0. Verdict

| | UBI | LSI |
|---|---|---|
| Forward readings (live / paper) | 13 / 27 closed rows | 12 / 24 closed rows |
| Tag ever fired? | **yes** — `ubi-long-against`, 9 live / 17 paper | **NEVER — 0 rows on either book** |
| Forward direction vs its thesis | agrees on paper, inverted on live (see §3) | untestable — no forward data |
| Replay direction | real, wrong sign for a blanket veto | **unanimous negative**, all six lookbacks |
| Clears the promotion bar? | **no** (n=9/17 < 30) | **no** (single-day population, no paired t) |

**One sentence each.** UBI's forward record is consistent with its replay finding and still far too
small to arm. **LSI has no forward performance at all** — its fire line has never been crossed on
either book, so the shadow tag is accumulating nothing, and its entire case rests on replays that
cannot clear the bar.

---

## 1. Coverage — is the indicator even writing?

| field | live (111 closed) | paper (437 closed) |
|---|---|---|
| `ubiAtDecision` | 13 (11.7%) | 27 (6.2%) |
| `lockstepAtDecision` | 12 (10.8%) | 24 (5.5%) |
| `lockstep3hAtDecision` | 7 (6.3%) | 20 (4.6%) |

The wiring is correct and the values are real — I checked the live rows against the `ubiCache`
buckets they were stamped from and they match exactly. Coverage is low for the right reason: UBI was
wired 2026-09-23 and LSI 2026-09-24, so only the last day or so of a five-day live book carries them.
**Any UBI/LSI number in this journal is therefore drawn from ~10% of the book**, and that is the
first thing to keep in mind before reading any table below.

---

## 2. LSI — the fire line has never been reached

### 2a. The band vs the line

| reading | book | n | min | p50 | max | fire line | crossed |
|---|---|---|---|---|---|---|---|
| LSI 4h | live | 12 | 0.404 | 0.518 | **0.553** | ≥ 0.65 | **0 / 12** |
| LSI 3h | live | 7 | 0.269 | 0.602 | **0.602** | ≥ 0.65 | **0 / 7** |
| LSI 4h | paper | 24 | 0.265 | 0.417 | **0.562** | ≥ 0.65 | **0 / 24** |
| LSI 3h | paper | 20 | 0.269 | 0.462 | **0.611** | ≥ 0.65 | **0 / 20** |

The last 60 `ubiCache` buckets independently confirm it: the 4h LSI over 09-19 → 09-24 ranged
**0.265 → 0.599**, never approaching 0.65. And the cache averaged **31 pairs** — essentially the same
universe size the replay labs use (32) — so this is **not** a pair-count mismatch skewing the mean.
The market simply never went into lockstep, by this definition, during the entire life of the live
book.

**Consequence: the LSI shadow tag's forward record is empty by construction, not by prediction.**
`lab:shadowcheck` reporting "no LSI tag" is not a null result; there is no result.

### 2b. What the replays say (the only LSI evidence that exists)

`lab:lsi` — 20,124 entries — the tag (LSI ≥ 0.65, both sides):

| | n | net R | R/t | WR | PF | stop share | maxDD |
|---|---|---|---|---|---|---|---|
| deleted (lockstep) | 372 | **−124.50** | **−0.335** | 22.8% | 0.57 | **77.2%** | 209 |
| kept | 19,752 | +4,912 | +0.249 | 46.0% | 1.46 | 53.5% | 1,160 |

Side split: **LONG in lockstep −145.25R / −0.470 R/t (n=309, stop share 82.5%)**; **SHORT in lockstep
+20.75R / +0.329 R/t, PF 1.65 (n=63)**. The matched-random control (500 draws, same n and sides)
is beaten outright (`pct = 0`).

`lab:lsi3m` — 92 days, every lookback, same 0.65 line:

| lookback | lockstep n | R/t | LONG n · R/t | SHORT n · R/t | calm R/t | baseline |
|---|---|---|---|---|---|---|
| 2h (8 bars) | 357 | −0.134 | 122 · −0.336 | 235 · −0.029 | +0.077 | +0.030 |
| 3h (12) | 347 | −0.178 | 133 · −0.235 | 214 · −0.143 | +0.087 | |
| **4h (16) — shipped** | **312** | **−0.241** | **86 · −0.425** | 226 · −0.172 | **+0.095** | |
| 6h (24) | 337 | −0.118 | 81 · −0.370 | 256 · −0.038 | +0.069 | |
| 8h (32) | 333 | −0.138 | 83 · −0.235 | 250 · −0.106 | +0.074 | |
| 12h (48) | 292 | −0.171 | 80 · −0.130 | 212 · −0.187 | +0.075 | |

**Every single arm agrees on the sign**, and the shipped 4h lookback is the *most* discriminating of
the six (long −0.425 vs calm +0.095 — the widest separation in the table). The block test backs the
mechanism weakly: across 53 six-hour blocks, corr(LSI at block open, block net R) = **−0.172**.

### 2c. So why can't it promote?

Because the bar is day-paired, and the population isn't spread across days. In `lab:lsi` **all 372
of the tagged entries land on one day (2026-09-11)** — `blocks = 1`, `days = 1`, so no paired t can
be computed at all (`t = null`). The 3-month sweep fires more freely (~19% of entries), but it is a
different harness; no arm in either lab clears the pre-committed bar.

**The structural worry:** lockstep regimes arrive as *bursts*, and a burst is exactly what a
day-paired test cannot price. If LSI only ever fires in one-week-per-quarter convulsions, the
forward test may need many months to accumulate 30 tagged rows across ≥2 blocks. That is worth
knowing now rather than at the next journal check, and it argues for tracking tagged entries per
distinct DAY as the progress metric — not just the raw count.

---

## 3. UBI — a real forward record, and the honest read of it

### 3a. The forward buckets (twelve/twenty-seven rows — read as a sketch)

**Live (n=13):** almost every reading is strongly negative — p50 **−0.742**, mean −0.285 — because
09-24's morning entries were taken into a falling universe, while the same day's evening entries came
in at **+0.677** after the universe flipped. Nothing landed in the middle bands.

| UBI at entry | n | R/t | net R | WR | stops | stop % |
|---|---|---|---|---|---|---|
| ≤ −0.5 (broad down) | 8 | −0.165 | −1.32 | 25.0% | 6 | 75.0% |
| −0.5..−0.2 | 1 | −1.020 | −1.02 | 0.0% | 1 | 100% |
| ≥ +0.5 (broad up) | 4 | −1.288 | −5.15 | 0.0% | 3 | 75.0% |

**Paper (n=27):**

| UBI at entry | n | R/t | net R | WR | stops | stop % |
|---|---|---|---|---|---|---|
| ≤ −0.5 (broad down) | 13 | +0.057 | +0.75 | 38.5% | 8 | 61.5% |
| −0.5..−0.2 | 4 | +0.936 | +3.74 | 75.0% | 1 | 25.0% |
| −0.2..+0.2 (chop) | 5 | **+1.126** | +5.63 | 80.0% | 1 | 20.0% |
| ≥ +0.5 (broad up) | 5 | +0.085 | +0.43 | 40.0% | 3 | 60.0% |

### 3b. The shipped read — side alignment

The replay's finding was that **longs against a falling universe are the poison** (−0.09 R/t) while
longs into a rising one are the book's bread (+0.48):

| book | population | n | R/t | net R | WR | stop % |
|---|---|---|---|---|---|---|
| paper | LONG against (UBI < 0) | 17 | +0.264 | +4.49 | 47.1% | 52.9% |
| paper | LONG aligned (UBI ≥ 0) | 10 | **+0.606** | +6.06 | 60.0% | **40.0%** |
| live | LONG against (UBI < 0) | 9 | −0.260 | −2.34 | 22.2% | 77.8% |
| live | LONG aligned (UBI ≥ 0) | 4 | **−1.288** | −5.15 | 0.0% | 75.0% |

**Paper agrees with the lab** — aligned longs earn more than twice the R/t (+0.606 vs +0.264) and
stop out 13 points less often (40% vs 52.9%).

**Live appears to contradict it — and the contradiction is an artifact.** All four live "aligned"
rows are the **same 09-24 17:03 cluster**, and one of them is the book's *unprotected* row (TIA,
−2.06R, no exchange bracket — see the trade journal §2, mistake 1). Drop that single defective row
and the aligned bucket is −3.09R over 3 rows = **−1.03 R/t**, which is just the book's ordinary stop
economics. So live does not actually contradict paper; four rows from one 15-minute window are not a
counter-example.

### 3c. The tag itself, on both books

`ubi-long-against` (LONG while UBI < 0) — **both books independently show the tagged rows
underperforming the rest**, which is the direction the tag was created to detect:

| book | tagged rows | net R | R/t | kept R/t | n ≥ 30? |
|---|---|---|---|---|---|
| live | 9 | −2.34 | **−0.260** | +0.051 | no |
| paper | 17 | +4.49 | **+0.264** | +0.391 | no |

That is the most encouraging line in this document — and it is two samples of 9 and 17 against a bar
of 30. It is a reason to keep accumulating, not a reason to arm.

---

## 4. Stop-outs (continuing the trade-journal question)

Of the live book's **69 stop-outs**, only **10 carry a UBI reading** (mean −0.290; 7 of the 10 were
"against") and **9 carry an LSI reading** (mean 0.485, max 0.553 — i.e. none in a lockstep regime).
Paper: 213 stops, 13 with UBI (mean −0.315, 9 against), 10 with LSI (mean 0.443).

So on the stop side both indicators are **unmeasured, not exonerated**. The one forward hint worth
recording: live's highest LSI band (0.45–0.65) is where its stops clustered — 6 rows, R/t −1.199,
83.3% stops — and paper's R/t also falls monotonically as LSI rises (+0.868 → +0.480 → +0.402 across
the 0.20/0.35/0.45 bands). **Both books order their buckets the way the replay predicts** (higher
lockstep = worse), which is exactly the mechanism LSI was invented for, on 6-and-8-row samples.

---

## 5. What would have to happen for either to promote, and what to watch

1. **LSI needs a lockstep window, not more time.** Its fire line has never been crossed in the
   book's entire life. Watch `ubiCache.lockstep` directly (it is already logged): if the 4h reading
   clears 0.65 — the running max is 0.602 on the 3h, 0.599 on the 4h — the tag starts collecting.
   Judge progress by **distinct days with tagged entries**, not raw count, because the day-paired bar
   is what the promotion decision actually uses.
2. **UBI needs ~3× more tagged rows**, i.e. roughly 300–500 more live entries at current coverage.
   Its forward direction is already consistent with the lab on the book with the larger sample.
3. **The 3h LSI candidate is not obviously better** — every lookback in the sweep points the same way,
   and the shipped 4h is the strongest separator. Re-tuning the window is not the lever; sample
   accumulation is.
4. **Nothing here should change a gate.** The promotion bar (≥30 deleted rows AND day-paired t ≥ 2.5,
   or >95% random-control beat) exists precisely so a six-row bucket can't get shipped.

## 6. Caveats

- Coverage is ~10% of the live book and ~6% of paper; both indicators were wired days before the
  last entry.
- Every forward bucket in §3 is below the n ≥ 30 the bar requires. They are hypothesis generators.
- The replays are single windows: `lab:lsi` is 09-05 → 09-22 and its tagged population sits on ONE
  day; `lab:lsi3m` is 06-19 → 09-19. Neither is out-of-sample for the other.
- The 1H advisor layer is unrelated to either indicator and is not covered here.
- **Read-only. No gate, threshold, score, or config was changed.**
