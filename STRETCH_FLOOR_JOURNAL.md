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
| Shipped | A new layer-2 veto, `src/lib/stretch-floor.ts`, enforced inside `computeLayer2Signal`, config-gated per book, **disabled by default**. |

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

## 5. What shipped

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
- Panel: new "EMA stretch floor" section with the measurement inline, mirroring the chop-gate section.

**Ships OFF on purpose.** Per project convention a new layer-2 gate forward-tests on paper before it arms on
live, and the 9-day measurement above is a prior, not a verdict. Note also that **`backtest:6m` cannot
settle this one**: that harness replays `src/lib/strategy.ts`'s original EMA50 core, which has no stretch
term at all — no layer-2 score knob is covered by the 6-month instrument. The forward record is the test.

---

## 6. Caveats — read before arming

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
- **shipped state:** **wired and UNARMED.** `stretchFloorEnabled` defaults false in `DEFAULT_CONFIG`, no
  config row was written, and both books keep their current behaviour. The live book remains disarmed.
- **checks:** `bun convex dev --once` clean · `bun tsc -b --noEmit` clean · **579 tests / 39 files passing**
  (was 560/38; +19 in `stretch-floor.test.ts`, incl. the wiring and "ships off" assertions).
