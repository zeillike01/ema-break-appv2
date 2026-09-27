# EMA 7 / EMA 30 on 15m + THE STRETCH FLOOR — is the fast/slow EMA *shape* worth gating on?

Asked 2026-09-22 while the live book is disarmed, right after the session-hours verdict
(`LIVE_SESSION_HOURS_JOURNAL.md`) fixed the run window at **17:00 → 12:59Z** (1:00 AM – 8:59 PM PHT) and
blocked the `ldn-ny` bucket. The question was: *inside that run window, what are EMA 7 and EMA 30 doing on
the 15m chart — and if that is valuable, can it go into the scoring system?*

Note what those periods are: **7 / 30 is the LIVE row's own 15m EMA pair** (`DEFAULT_CONFIG` carries 5/20
for paper; live was left at 7/30). So this is not a new indicator request — it is "is the pair we already
trade on telling us anything we are not already scoring?"

---

## 1. Verdict

| question | answer |
|---|---|
| EMA **30** on 15m — slope, gap, position | **No.** Slope carries no order (Spearman +0.016), and the gap/|gap| terms are already scored. Nothing added. |
| EMA **7** on 15m — slope | **No.** Spearman −0.028 (noise). |
| EMA **7** on 15m — **distance from the close** | **Yes.** The only EMA-shape feature with any order: Spearman **+0.132**. |
| Is it a session artifact? | **No.** It holds in both halves of the run window independently (§4), so it stacks with the session cut instead of repackaging it. |
| Shipped | A new layer-2 veto, `src/lib/stretch-floor.ts`, enforced inside `computeLayer2Signal`, config-gated per book, **disabled by default** — then **removed from the tree on 2026-09-23** (§9) after the 6-month A/B (§7/§8) failed it. |

The requested "add it to the scoring system" was satisfied — but **not as a score weight**, and §3 shows why
a weight is structurally impossible here.

---

## 2. The measurement

`src/lib/run-ema-shape-lab.ts` (`bun run lab:emashape`). Universe: **394 closed LONGs across 29 coins**,
paper 09-13 → 09-22 plus live 09-19 → 09-22. Real 15m series fetched per trade and the EMAs recomputed at
each trade's signal bar, so every feature is knowable at decision time (closed candles only).

**Spearman(feature, realized R), all features read on the signal bar:**

| feature | ρ | read |
|---|---|---|
| **close vs EMA7 (stretch %)** | **+0.132** | the only one with order |
| \|gap\| / ATR | +0.100 | weak, and a re-cut of the stretch |
| bars since EMA cross | +0.088 | noise |
| gap magnitude (EMA5−EMA20 %) | +0.031 | noise |
| **EMA30 slope** | **+0.016** | noise — this is the headline "no" |
| **EMA7 slope** | **−0.028** | noise, and the wrong sign for a momentum read |

**Deciles of close-vs-EMA7** (the gradient lives entirely in the lower half):

| decile | range | WR | avg R |
|---|---|---|---|
| D1 | −2.46% … −0.71% (deep under the fast EMA) | 41% | +0.127 |
| … | | | |
| D7 | +0.34% … +0.46% | 64% | +0.819 |

So: **entries taken while price sits UNDER the fast EMA are the worst cohort in both books**; entries
modestly above it are the best. The engine has only ever bounded this from ABOVE (`maxEmaStretchPct` 1.5%,
the anti-chase ceiling) — the lower bound was never instrumented.

---

## 3. Why a veto, not a score weight

An aligned candidate already banks **+16** (EMA fast > slow) **+ 6** (strong gap) = **22** against
`minScore` 8, and `minGap` 2 is a dead knob (see its `DEFAULT_CONFIG` note). A demotion of a few points can
never push such a candidate below the threshold, so a negative weight would be **inert exactly on the
trades it exists to catch**. The instrument that changes the decision is the veto — the same shape as the
ceiling it mirrors. This is the answer to "can we add it to the scoring system?": it *is* in the scoring
path, as a gate inside `computeLayer2Signal`, not as a weight.

---

## 4. Does it hold inside the run window? (the actual question)

Yes, and separately in both halves of the 24h clock — which is what makes it additive to the session cut
rather than a duplicate of it:

| window | avg R as-is | avg R with the 0% floor |
|---|---|---|
| run window 17:00–12:59Z | 0.521 | **0.646** |
| blocked bucket 13:00–16:59Z | 0.001 | **0.167** |

Guards against it being a re-labelled filter: Spearman(stretch, ATR%) = **−0.138** and
Spearman(stretch, |gap|/ATR) = **+0.241**, so it is neither an ATR proxy nor an EMA-gap proxy.

**Cost/benefit of the floor level** (pooled over the same 394 LONGs):

| setting | pooled | live book |
|---|---|---|
| disabled (as-is) | avgR **0.431** over 394 | avgR 0.204 · netR **17.5** |
| floor **0%** | avgR **0.567** over 243 | avgR **0.370** · netR 19.6 |
| floor **−0.75%** | netR 169.8 → **170.2** (+0.4R, i.e. free), avgR +0.035 | netR 17.5 → **19.4** |

The 0% floor is the interesting one for this book: **the same money from 38% fewer entries**, which is what
a capacity-capped book (live holds 7 positions) actually wants — fewer correlated longs competing for the
same slots and the same stop cluster. The −0.75% floor is the "free" variant if trade count matters.

---

## 5. What shipped (and was afterwards removed — see §9)

| knob | default | where |
|---|---|---|
| `stretchFloorEnabled` | **false** | `layer2-signal.ts` config + `schema.ts` + `updateConfig` args |
| `stretchFloorPct` | **0** (a real floor, not a sentinel) | "Min EMA stretch · long" in the panel |
| `stretchFloorPctShort` | **null** (= shared floor) | "Min EMA stretch · short (blank = shared)" |

- Pure logic: `src/lib/stretch-floor.ts` (no I/O, no clock, fail-open on a missing/non-finite reading).
- **Enforced inside `computeLayer2Signal`** beside the ceiling — the one scoring function both engines
  share — so arming a book is a single config write, no code change: the panel switch, or
  `updateConfig { book, stretchFloorEnabled: true, stretchFloorPct: 0 }`.
- `SignalResult` gains `stretchFloorBlocked`; both engines' scan lines now report `· EMA-floor veto` (the
  paper engine also carries the reason string), so a silent stop of entries is visible.
- Panel: new "EMA stretch floor" section with the measurement inline, mirroring the chop-gate section.**Ships OFF — and now parked.** It shipped off pending the 6-month A/B; **that A/B ran on 2026-09-23 and failed**
(§7). The 9-day measurement above is a counterfactual on trades already taken, and it is superseded:
section 7 is the verdict of record.

---

## 6. Caveats — read before arming (superseded by §7: do not arm)

1. **n = 394 LONGs / 9 days, one regime.** This is a cross-sectional decile read on a short window, not a
   6-month A/B. It is the same evidence class as the chop gate (which then failed its own 6-month test) —
   so treat it as a *cheap, structural* filter, not a promoted edge.
2. **All 394 are LONGs.** There are no shorts in either book (390 paper + 86 live entries, all LONG), so the
   SHORT mirror is code-complete but **entirely unmeasured** — it is not evidence, it is symmetry. Do not
   cite it as validated.
3. **The floor and the ceiling can both be on.** They are disjoint (`stretch < floor` vs
   `stretch > ceiling`), and the floor runs immediately after the ceiling so a stretched entry still reports
   the ceiling (distance) rather than a downstream RSI symptom.
4. **Live is at $0.15 risk/trade and disarmed.** Nothing about the live record changes until the row is
   written; this feature is a hypothesis to settle *before* scaling, exactly like the session cut.
5. **The 0% floor removes 151 of 394 trades.** That is a big universe cut; if the paper forward record
   disagrees, the −0.75% variant is the fallback that costs ~nothing in net R.

## 7. THE 6-MONTH A/B — **FAILED** (2026-09-23)

`bun run backtest:stretchfloor` → `src/lib/run-stretch-floor-backtest.ts`. Same harness, window
(2026-03-20 → 2026-09-20), universe (25 pairs), cost model, `confirmLag` and R-LOCK exit as the chop gate's
A/B, with the floor fed through the audited `entryVeto` hook so the book is **re-simulated with freed
slots** instead of filtered after the fact. Parity reproduced exactly, so the instrument is on the
documented engine:

```
gate OFF anchor:  3,212 trades · net/t +0.026   (documented: 3,212 · +0.026)  → PARITY OK
fixed 2R:         3,071 trades · net/t −0.065   (documented: 3,071 · −0.065)
```

**Arms (Δ = gated minus anchor; bar is Δnet/t > 0 AND paired-day |t| ≥ 2):**

| arm | blocked | Δ net R | Δ net/t | paired-day t | clears? |
|---|---|---|---|---|---|
| **PRIMARY `stretch < 0% · both`** (the shipped rule) | 2,361 (73%) | −82.3 | **−0.025** | 0.48 | **NO** |
| `stretch < −0.75% · both` | 163 | −4.2 | 0.000 | 0.78 | no |
| `stretch < −0.25% · both` | 1,040 | −55.7 | −0.013 | 0.96 | no |
| `stretch < 0% · LONG` | 1,105 | −17.2 | +0.005 | −0.64 | no |
| `stretch < 0% · SHORT` | 1,246 | −71.5 | −0.020 | −0.46 | no |
| `EMA30 slope · block LONG` | 36 | −19.8 | −0.006 | −2.13 | no (negative) |
| `EMA30 slope · block SHORT` | 1,650 | −42.1 | 0.000 | −0.84 | no |
| CONTROL `floor −5% · both` | 1 | −5.6 | −0.002 | −1.00 | no — **no-op as designed** |

- **Primary splits fail too:** Δnet/t **−0.009 in the first half, −0.041 in the second**, positive in only
  4 of 7 months. There is no half of the window where the rule pays.
- **Autopsy:** the rule removes **1,015 winners worth 1,665.9R** to remove **1,420 losers worth −1,586.0R**.
  Worst-hit pairs (AVAX −28.5R/106t, DOGE −17.9R, ARB −17.6R) and best-hit (PUMP +31.9R, WLD +29.1R,
  SUI +22.2R) look like coin selection, not a tape condition the veto identifies.
- **The cohort claim does not survive 3,212 trades.** LONG net/t by stretch band: `s<−0.75%` **+0.073**,
  `−0.75…−0.25` +0.010, `−0.25…0` **−0.006**, `0…+0.25` −0.029, `+0.25…+0.75` **+0.378**, `≥+0.75` −0.210.
  Non-monotone, with the best long band sitting ABOVE the fast EMA — the §2 decile curve was 9-day noise.
- **The EMA 30 question, re-measured on the real book:** the strongest LONG cohort is `EMA30 slope ≤ 0`
  (**+0.423 net/t**, n=39) and the strongest SHORT cohort is `slope > 0` (+0.390, n=31). Blocking either —
  which is what "EMA30 is dead weight, gate on its slope" would do — is **costing money**, exactly as the
  Spearman +0.016 predicted. EMA 30 stays out.

**What this does and does not settle.** The A/B's entry core is the EMA50-break proxy (`ema15m: 50`), not
layer2's scored entry, so the stretch distribution it filters is not literally the live book's — and no
harness in this repo can replay a score-core knob. So: strong evidence **against arming** the floor, not
proof that layer2's own entries would lose. Either way the rule is not shippable on the evidence it has, and
the module stays in the tree, OFF, with its verdict attached — the chop-gate precedent.

## 8. EMA 7 INSIDE THE RUN WINDOW — the behaviour, and the answer (2026-09-23)

Asked after §7: *the live book only runs 17:00 → 12:59Z — what is EMA 7 doing THERE, and can
whatever we find go into the scoring?* Measured on the same anchor book (§7), split by the clock.

**Behaviour — EMA 7 does the same thing on both sides of the clock.** No window-specific signature:

| window | side | n | WR | net R | net/t | mean stretch | % under EMA7 |
|---|---|---|---|---|---|---|---|
| 17:00–12:59Z **kept** | LONG | 1,294 | 40.0% | +4.0 | +0.003 | **−0.226%** | **75.6%** |
| 17:00–12:59Z **kept** | SHORT | 1,486 | 41.9% | +46.0 | +0.031 | −0.158% | 76.6% |
| 13:00–16:59Z **blocked** | LONG | 219 | 43.4% | +27.0 | +0.123 | −0.205% | 71.7% |
| 13:00–16:59Z **blocked** | SHORT | 213 | 41.3% | +5.9 | +0.028 | −0.133% | 74.6% |

The mean stretch differs by 0.02pp and the under-EMA share by 3.9pp — the same shape in both windows.
The entry bar sits under the fast EMA **~3 times out of 4 in the window the book RUNS**, because the core
enters at the HL/LH confirmation ~5 bars after the pivot, by which time price has pulled back through a
7-period EMA. "Under the fast EMA" is therefore the **base rate of the core, not a condition** — which is
why a floor on it deletes 73% of the book instead of selecting a bad cohort.

**Cohort shape inside the run window** (net/t; the bands a scoring change would cut on):

| window | side | under EMA7 | 0…+0.25% | ≥ +0.25% |
|---|---|---|---|---|
| kept 17:00–12:59Z | LONG | −0.007 (n=978) | −0.053 (n=239) | **+0.306** (n=77) |
| kept 17:00–12:59Z | SHORT | **+0.046** (n=1,139) | −0.003 (n=284) | −0.091 (n=63) |
| blocked 13:00–16:59Z | LONG | +0.106 (n=157) | +0.108 (n=41) | +0.279 (n=21) |
| blocked 13:00–16:59Z | SHORT | +0.091 (n=159) | −0.107 (n=45) | −0.420 (n=9) |

Two things kill the idea. Inside the run window the only positive LONG band sits **above** the fast EMA
while its neighbour (0…+0.25%) is negative — **no gradient, one sparse bucket** (77 trades in 6 months).
And the SHORT mirror's worst-looking band is the one the shipped floor would NOT block: `under EMA7` shorts
inside the window are **+0.046 net/t on 1,139 trades**, i.e. the biggest short cohort is a winner.

**Window-conditional arms** (the floor applied ONLY at 17:00–12:59Z — the form that would actually ship):

| arm | blocked | Δ net/t | paired-day t | clears? |
|---|---|---|---|---|
| `stretch < 0% · both · IN-WINDOW` (the shipped rule, windowed) | 2,008 | **−0.041** | −0.10 | no |
| `stretch < 0% · LONG · IN-WINDOW` | 926 | −0.004 | −0.78 | no |
| `stretch < 0% · SHORT · IN-WINDOW` | 1,075 | −0.020 | −0.75 | no |
| `stretch < −0.75% · both · IN-WINDOW` | 131 | −0.000 | 0.89 | no |
| `stretch < +0.25% · LONG · IN-WINDOW` (minimum-stretch, the one positive cohort) | 1,166 | −0.003 | −0.33 | no |
| `stretch < +0.25% · both · IN-WINDOW` | 2,554 | −0.047 | −1.22 | no |
| CONTROL `−5% · both · IN-WINDOW` | 1 | −0.002 | −1.00 | no-op ✔ |

**Answer: nothing here goes into the scoring.** Restricting the rule to the hours the book actually trades
makes it *worse* (−0.041 vs −0.025 globally, because the blocked window was the milder cohort), and the one
respectable-looking bucket fails as a rule. The session cut keeps its standing as the only window-level
change with support, and EMA 7's information stays where it already is: the alignment term (+16 / −10
per side), the separation bonus, and the hard trend gate. A 0% floor on top of those three is not a new
signal — it is the same EMA read counted a fourth time, as a veto.

---

## 9. REMOVED — the gate and its whole config surface are gone (2026-09-23)

Per the operator's call: a rule that fails its own 6-month A/B does not get to sit in the config
surface "off by default" where it can be armed by a stray click. Deleted:

| removed | detail |
|---|---|
| `src/lib/stretch-floor.ts` | the pure gate module (`stretchFloorVerdict`, `STRETCH_FLOOR_DEFAULTS`) |
| `src/lib/__tests__/stretch-floor.test.ts` | 19 specs (tautish once the wiring is gone — the A/B is the real test) |
| `StrategyConfig` | `stretchFloorEnabled` / `stretchFloorPct` / `stretchFloorPctShort` — interface, `DEFAULT_CONFIG`, `resolveConfig` |
| `SignalResult` | `stretchFloorBlocked` + both veto sites inside `computeLayer2Signal` (the ceiling, the RSI guards and the trend gates are untouched) |
| Convex | the three optional `strategyConfig` fields, the `updateConfig` args, and the `· EMA-floor veto` scan-log flag in both engines |
| Panel | the "EMA stretch floor" section, its toggle handler, and the two Filters number fields |

**Kept, deliberately:**

- `src/lib/run-stretch-floor-backtest.ts` + `bun run backtest:stretchfloor` — the falsification record.
  Its arm constants (`FAST_EMA = 7`, `FLOOR = 0`) are now inlined, and its header says why it outlives
  the gate: **any future version of this idea has to clear it before it is believed.** Same precedent as
  `backtest:chopgate` surviving the rejected chop gate.
- This journal — the measurement, the counterfactual that misled, the A/B that killed it, and the
  window analysis that finished it.

**Checks after removal:** `bun convex dev --once` clean · `bun tsc -b --noEmit` clean · **560 tests / 38
files passing** — exactly the pre-feature baseline, i.e. the removal left no residue.

---

## VERIFICATION

- **date / harness / window / universe:** 2026-09-22 · `bun run lab:emashape`
  (`src/lib/run-ema-shape-lab.ts`, fetched 15m series + EMAs recomputed at each signal bar) · paper
  09-13 → 09-22 + live 09-19 → 09-22 · **394 closed LONGs, 29 coins**; the shipped gate is pure logic
  (`src/lib/stretch-floor.ts`) covered by `src/lib/__tests__/stretch-floor.test.ts`.
- **parity anchors:** the lab's feature values are computed from the same `ema()` / Wilder RSI the engine
  uses; the wiring test replays two hand-checked series through `computeLayer2Signal` itself (uptrend 100.0
  → 119.5 then a 1.5 dip ⇒ close 118.00 / EMA5 118.33 / EMA20 115.15, RSI7 66.7) and asserts the
  as-is book takes the entry, the 0% floor vetoes it, and the −0.75% floor keeps it — i.e. the gate fires
  exactly on the measured cohort and nowhere else.
- **promotion bar:** **NOT met and not claimed.** No paired-day t is quoted for the floor: this is a decile
  read on a 9-day cross-section, and the project's bar needs an A/B on the long instrument, which (per §5)
  cannot see layer-2 knobs. Shipped OFF, so the bar is not bypassed — it is deferred to the forward record.
- **autopsy:** the veto removes 151 LOW-quality longs (D1–D6 of the stretch distribution: 41–52% WR) while
  keeping the cohort that reads 64% WR / +0.82R; pooled net R is essentially unchanged at the 0% floor
  (169.8 → 170.2 at −0.75%, 0.431 → 0.567 avgR at 0%), so the gain is risk-per-trade, not raw P&L.
- **6-month A/B:** `bun run backtest:stretchfloor` — anchor parity exact (3,212t · +0.026 R/t and
  3,071t · −0.065 fixed-2R both reproduced), **16 arms** (global, EMA30-slope, window-conditional and two
  no-op controls), controls a no-op (1 trade blocked, Δ−0.002). PRIMARY and every other arm fail the
  promotion bar (§7, §8). ~8s on the local 25-pair cache, `localOnly: true`.
- **window split (§8):** the anchor book re-cut at 17:00–12:59Z vs 13:00–16:59Z — EMA 7's behaviour is the
  same either side (mean stretch −0.226% vs −0.205%; 75.6% vs 71.7% of entry bars under the fast EMA), so
  the feature is not window-specific, and every window-conditional arm is ≤ 0.
- **shipped state:** **REMOVED (2026-09-23, §9).** Module, spec, config fields, `updateConfig` args, panel
  section and the scan-log flag are all gone; no config row was ever written, so both books ran unchanged
  for the gate's whole life and the live book remains disarmed. `backtest:stretchfloor` and this journal
  are the retained record.
- **checks:** `bun convex dev --once` clean · `bun tsc -b --noEmit` clean · **560 tests / 38 files
  passing** after the removal — the pre-feature baseline exactly (it was 579/39 while the gate existed).

---

## 10. THE SAME IDEA AT DAILY SCALE — the D1 extension veto FAILS its own A/B (2026-09-27)

Asked 2026-09-27, from two screenshots rather than a lab. The operator attached a MEXC **INJ 1D** chart
(close 7.805, EMA7 7.751, EMA20 6.993, ATR14 0.649 → **+1.28 normal daily moves** above its EMA20) and
then an **AVAX 1D** chart (close 10.950, EMA20 9.442, ATR14 0.686 → **+2.25**) and asked the same thing
both times: *"is it a good entry?"* then *"how can we avoid this entry in the future?"*

Those reads are the staircase §2 measured at 15m scale, one timeframe up: the engine's only anti-chase
rule (`maxEmaStretchPct` 1.5%) is a **close-vs-fast-EMA ceiling measured on 15m**, where "too far" is a
fraction of a percent. It is structurally incapable of seeing an 8%-ATR daily chart. So the proposed rule
was the same idea at the scale the two charts live on:

```
ext(D) = (last CLOSED 1D close − EMA20(1D)) / ATR14(1D)      [normal daily moves]
block LONG when ext > k          block SHORT when ext < −k
```

### 10.1 The lab and one genuine methodology upgrade

`src/lib/run-d1-extension-veto-lab.ts` — same harness as `run-rlock-max-audit.ts` (25 era-frozen pairs,
2026-03-20 → 2026-09-19, EMA50 break + HL/LH, 4H EMA75, confirmLag ON, shipped R-lock
1.5R/0.25R/**8R**, all costs charged, 1R = 1.5%, r = leveraged pnl% / 75). 1D klines fetched fresh from
MEXC per pair (400 bars, read-only — no cache file written).

**It uses `runBacktest`'s `entryVeto` hook, so the book is genuinely re-simulated.** The confirmed-entry
path evaluates vol-gate → rsi-gate → `entryVeto` → cooldown → enter, and a veto `continue`s past the
signal without resurrecting it later — so a blocked entry lets the engine take the NEXT signal on that
pair sooner. §7 and every earlier gate lab had to caveat that their "kept" stats were an upper bound
because a static deletion cannot back-fill the freed slot. Here they are not a bound: the veto is *inside*
the simulation.

**Anchor parity:** the `base` arm reproduces the `run-rlock-max-audit` 8R arm **exactly** — 3,212 trades ·
+84.892R · PF 1.040 · bestR 7.88. Any arm read below is a difference from a book this repo has already
shipped.

**Causality:** the veto reads the newest daily bar with `closeTime <=` the **signal** bar's closeTime, so
the day forming at entry is never used, and the engine's own 5-bar confirm-lag means the fill is up to
75 min *after* that read. Zero no-reads in-window (25/25 pairs had ≥208 daily bars of warm-up before
2026-03-20). The rule's identity was checked against the motivating charts at the newest bar: INJ
**+1.281**, AVAX **+2.247** — the same numbers the verdicts were argued from, recomputed independently.

### 10.2 A statistic that had to be fixed before a verdict could be read

Every prior lab in this tree quotes a paired-day **mean R per trade per day**. That statistic is nearly
blind to a *veto*, whose entire effect is that fewer trades happen. The contradiction is explicit in the
k1 arm: **+0.031 R/t (t = 0.98)** on the per-trade stat, while the book actually lost **−0.386 R/day
(t = −1.06)** and 71R of net. So the lab reports both, and the **money stat — paired-day net R/day, with a
non-trading day scored 0 — is what a veto has to clear.**

### 10.3 Verdict: FAILS. 18 arms, none clears the bar.

| family | arms | result |
|---|---|---|
| **A — blunt** `ext > k`, k ∈ 0.75…3.0 | 7 | all ΔnetR/day **negative** (−0.07 … −0.40); best \|t\| 1.85 |
| **B — duration-aware** `ext > k` for n ∈ 2,3 consecutive daily closes | 7 | 1 of 7 nominally positive (k1d3 **+0.070 R/day, t = 0.29**); rest negative |
| **L — LONG-only** k ∈ 1.25, 1.5, 2.0 | 4 | all negative (−0.12 … −0.23); best \|t\| 1.85 |

Not one arm reaches \|t\| ≥ 2. **17 of 18 are negative, none is positive-significant**, and the two
sharpest are k1.5L (−0.233, t = −1.30) and k2d3L (−0.151, t = −1.85). The nominal best (k1d3, +97.7R vs
+84.9R baseline) is **+25.2R on the short side and −12.4R on the long** — the long book got *worse*
(+32.9R → +20.6R) and the headline only rose because freed slots on the short side paid. Noise with a t of
0.29, and the same shape as §7's PRIMARY arm: the highest headline number in the set is the one that fails.

Per-side net R says the same thing more bluntly. The blunt veto **destroys the long book**: baseline LONG
+32.95R → k1 **−17.07R** (n 1513→1021), k1.25 −8.99R, k1.5 −9.98R, k2 −11.41R. It never recovers: even at
k3 only +12.60R of the original +32.95R survives.

### 10.4 WHY it fails — the same reason §7 failed, and it is now a pattern

The bin table is the whole answer, and it is **inverted from the hypothesis**:

| LONG cohort by ext at entry | n | net R | R/t | PF |
|---|---|---|---|---|
| **< −1.0** (short-stretched) | 21 | +12.51 | +0.596 | 2.40 |
| −1.0 … −0.5 | 99 | −16.42 | −0.166 | 0.77 |
| **−0.5 … 0** (at/under the mean) | 279 | **−21.29** | **−0.076** | **0.89** |
| **0 … 0.5** | 335 | **+30.40** | +0.091 | 1.14 |
| 0.5 … 1.0 | 284 | −21.39 | −0.075 | 0.89 |
| 1.0 … 1.5 (**INJ's zone**) | 197 | +4.83 | +0.024 | 1.04 |
| 1.5 … 2.0 | 104 | −0.04 | −0.000 | 1.00 |
| **2.0 … 3.0 (AVAX's zone)** | **120** | **+24.01** | **+0.200** | **1.32** |
| **> 3.0** | **74** | **+20.34** | **+0.275** | **1.46** |
| *cumulative* ext > 2.0 | 194 | **+44.35** | **+0.229** | **1.37** |

The cohort the rule deletes is **the most profitable cohort in the long book** (+0.229 R/t vs the book's
+0.022 — a 10× read), and it is **13% of the longs carrying 135% of the long book's entire net R**. The
bleeding half is everything from −1.0 up to ~1.0 — i.e. the longs that had *not* run: −37.7R pooled below
the mean (n=378) plus −21.4R in the 0.5–1.0 band (n=284). Both of the operator's two charts are drawn
from the population that pays; that is why the rule cannot work.

Robustness of that cohort — run because §6 is the precedent for how this family dies:

- **leave-one-month-out R/t: +0.172 … +0.267** — removing any single month leaves it 8–12× the book.
- **25 of 25 pairs** contribute; top pair ZEC is 30% of the cohort's net. Not one pair's story.
- Monthly: 2026-05 +19.6R (n=50), 2026-08 +25.3R (n=85), 09 +2.8R (n=35); only 04 (−5.0, n=9) and 07
  (−0.07, n=5) are negative.
- **INJ itself, inside the cohort: n=9, +5.97R (+0.663 R/t)** — the pair quoted as proof that stretched
  entries are bad is, in this book, a winner precisely when stretched.

So the honest read is *not* "the veto is harmless and untested". It is: **the feature is real at this
scale and points the other way.** At 15m (§2) the stretch was the only EMA feature with order (ρ = +0.132)
and the shipped ceiling bounds it from above; at 1D, "further above the mean" is again where the tail
lives — and a rule that cuts it cuts the payoff.

### 10.5 What this does and does not say

- **It tests the 15m engine, not the operator's manual 1D trade.** The engine's entries are 15m structure
  with a 5-bar confirm-lag; the two screenshots were discretionary daily longs. This lab says the engine
  must not adopt the rule. It does not retroactively make either screenshot a good trade — §10.4 of the
  analysis given with those charts stands: those were stop-distance and *location* problems (INJ's 1.5%
  stop = 0.18 daily ATR; AVAX entering mid-range at 48%, risking 13% to make 8%), and the extension veto
  only ever addressed the one row that was not the cause.
- **One window, and a trending one.** A 6-month up-trend is exactly the regime where buying strength
  pays, so the +0.229 R/t cohort may be regime rather than edge. That is an argument for not *inverting*
  the rule either — nothing here licenses arming the opposite bet.
- **NOT INSTALLED, and nothing to remove.** The gate never reached `StrategyConfig`, so unlike §9 there is
  no config surface, no spec and no panel section — the falsification record is the whole deliverable.

**Kept, deliberately:** `src/lib/run-d1-extension-veto-lab.ts` + `data/lab/d1-extension-veto-lab.json`,
and this section. Per §9's terms: *any future version of this idea has to clear this before it is believed.*
This is the second member of the stretch family to fail its A/B, at a scale 100× larger, for the same
structural reason — the deleted population is where the tail is.

**Checks:** `bun tsc -b --noEmit` clean (new file only; no module, config or engine file touched).
