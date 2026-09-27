# 15m VOLATILITY FLOOR — the "dead tape" veto

**Armed 2026-09-27 on BOTH books (paper + live) at the operator's direction.** Full report due at the
end of the week; this entry is the pre-registration — what was armed, why, the honest state, and the
scorecard the forward week has to answer.

> Operator's call, verbatim: *"Wire it both on paper and live then let's journal in the end of the week.
> It's better to have fewer trades that have quality."*

Origin was two MEXC 1D screenshots (INJ, then AVAX) and the question *"is it a good entry? … how can we
avoid this in the future?"*. The first answer — a **daily extension veto** — was built, backtested and
**FAILED** (`run-d1-extension-veto-lab.ts`, see `STRETCH_FLOOR_JOURNAL.md` §10). Chasing *why* it failed
led here instead.

---

## 1. WHAT IS ARMED

| config | value | meaning |
|---|---|---|
| `atrFloorPct` | **0** | shared floor OFF |
| `atrFloorPctLong` | **0.60** | **block a LONG whose decision-bar ATR% is below 0.60** |
| `atrFloorPctShort` | `null` | inherits the shared floor = OFF — shorts deliberately untouched |

Written to both stored rows (paper `ema-momentum`, live `live`) via `strategyEngine.updateConfig`; both
read back identical. **No enable toggle** — the number *is* the switch (0 = off), the same convention as
`maxEmaStretchPct`. The panel gains three fields under **Filters**.

Enforced inside `computeLayer2Signal` (`src/lib/layer2-signal.ts`), which **both** engines call with the
same `metrics.atrPct` — so paper and live cannot diverge on this gate by construction. It runs **last**,
after the trend/RSI/stretch vetoes, so a trade already rejected for a specific cause keeps reporting that
cause and this gate is only ever responsible for blocks nothing else caught.

---

## 2. WHY — two independent measurements, same conclusion

**(a) The stop is not the problem.** `run-stop-width-sweep.ts` swept the flat stop 0.75% → 3.0% on the
6-month harness (25 era-frozen pairs, 2026-03-20 → 09-19, shipped 8R lock, all costs; everything else is
in R-space and therefore stop-invariant):

| stop | 0.75% | 1.00% | 1.25% | **1.50%** | 2.00% | 2.50% | 3.00% |
|---|---|---|---|---|---|---|---|
| net R | −297.8 | −131.5 | +32.2 | **+84.9** | +6.7 | −2.7 | −3.1 |
| stop-out share | 61.2% | 60.3% | 59.2% | **58.8%** | 59.3% | 59.6% | 59.5% |
| paired t (netR/day vs 1.5%) | **−3.50** | **−2.90** | −1.04 | — | −1.23 | −1.00 | −0.82 |

The shipped 1.5% is the optimum of its own sweep, and **the stop-out share does not move at all** —
58.8% at 1.5%, 59.5% at 3.0%. Widening a stop does not convert stop-outs into winners; those trades just
die later at a wider level. That also removes **volatility-scaled stops** as a fix: the same sweep split
by each arm's own entry-ATR cohort shows the calm and volatile halves want the *same* width (calm best
1.25%, volatile best 1.50%) — there is no redistribution to harvest.

**(b) But the two halves are not the same book.** That same split, which is where this gate comes from:

- **calm half** (median entry ATR **0.45%**): net-**NEGATIVE at every stop width**, 0.75% → 3.0%
  (−242R … −43R). No stop geometry rescues it.
- **volatile half**: carries the **entire** edge (+127.5R at the shipped 1.5%).

**(c) And the floor was already built and mis-filed.** `minAtrPct` is a shipped, default-OFF backtest
option. It was measured 2026-09-21 and REJECTED — on the premise recorded verbatim in
`PAPER_STOP_OUT_JOURNAL.md`: *"floor 0.60% ATR: net +32.2R over the anchor, compounded +68% → +169%,
maxDD 55% → 26%, on 49% fewer trades … BUT the project promotion bar is not met (best arm t ≈ 0)."*

**`t ≈ 0` was read off a statistic a gate cannot move.** Every paired-day test in this tree compares mean R
**per trade** per day, so a rule whose defining effect is that half the trades stop happening is graded on
the quality of the trades it left behind, not on what the book earned. The distortion was measured
directly: an arm reading **+0.031 R/t (t = 0.98)** had actually **lost 71R** (−0.386 R/day, t = −1.06).

Re-run on the identical harness (`run-vol-floor-rejudge.ts`; anchor reproduces **exactly** — 3,212t,
+84.892R, PF 1.040), the 09-21 arm's own numbers come back **to the decimal**, and the statistic that
killed it reads **`−0.000`** while the money statistic reads **+0.175 R/day**:

| arm | n | net R | vs anchor | maxDD(R) | LONG | SHORT | compounded |
|---|---|---|---|---|---|---|---|
| anchor (no gate) | 3212 | +84.9 | — | 216.0 | +32.9 | +51.9 | ×1.71 |
| both 0.60 *(the 09-21 arm)* | 1569 | +117.1 | **+32.2** | 85.8 | +78.3 | +38.8 | ×2.74 |
| **LONG 0.60** | 2636 | +126.0 | +41.1 | 195.3 | +78.3 | **+47.7** | ×2.71 |
| LONG 0.65 | 2530 | +136.2 | +51.3 | 185.2 | +88.5 | +47.7 | ×3.03 |
| SHORT 0.60 | 2161 | +67.1 | **−17.8** | 111.5 | +28.3 | +38.8 | ×1.58 |

**The floor is a long-side tool.** Restricted to longs it removes a genuinely losing cohort — 693 longs
worth **−56.2R (−0.081 R/t, 58% of them stops)** — while every SHORT-side floor removes trades that were
**making** money (+16.2R at 0.60). That asymmetry is exactly why the global gate plateaued at 0.60 and
collapsed at 0.75: it spent the whole way down subtracting profitable shorts.

---

## 3. THE HONEST STATE — ARMED WHILE UNCERTIFIED

**It does not clear the promotion bar.** No arm reaches |t| ≥ 2 on either statistic; the best is LONG 0.65
at **+0.279 R/day, t = 0.82**. It is armed because the *previous rejection reason* was invalid, not
because the edge is proven — an **uncertified positive** with a visible mechanism and a removed cohort
that unambiguously loses.

Two cautions stand against it, both recorded before the week rather than after:

1. **Fragile-plateau risk.** The optimum sits close to collapse (LONG 0.75% → +100.4R, honest −36R off the
   0.65 peak). This journal's sibling families all died this way.
2. **Regime risk.** ATR% correlates with trend, so on a 6-month trending window a floor is partly a bet on
   regime. **The forward week is the test that a 6-month backtest cannot be.**

---

## 4. IMPLEMENTATION & PARITY NOTES

- **Pure module** `src/lib/vol-floor.ts` (`atrFloorFor` / `volFloorBlocks`), 15 specs in
  `src/lib/__tests__/vol-floor.test.ts` — including the integration cases driven through
  `computeLayer2Signal` itself.
- **Config shape mirrors the chop gate**: shared floor + nullable per-side overrides, where an override of
  `0`/`null` means *inherit the shared floor*, **never** "off for this side". Getting that backwards would
  silently disarm a side; a dedicated spec pins it.
- **THE CALIBRATION SUBTLETY — read before changing the number.** The shipped gate reads the **15m** ATR%
  computed as `computeAtrPct(klines15m, 14)` = `atr(candles,14)` = **ema(TR,14)**, seed `tr[0] = high−low`.
  The backtest's `minAtrPct` gate reads `atrPctSeries` = **Wilder**-smoothed (seed = mean of TR[1..14],
  then (13·prev+TR)/14). These are *different smoothing*, so a floor measured on one does not
automatically mean the same thing on the other. `run-vol-floor-rejudge.ts` therefore carries a `runtime`
  arm family calibrated on exactly that construction (and per §7 the first version of the wiring got the
  **interval** wrong too — that was the more dangerous of the two traps):

  | runtime ATR% floor (longs) | n | net R | maxDD(R) | LONG | compounded |
  |---|---|---|---|---|---|
  | 0.45 | 2972 | +98.8 | 215.4 | +51.1 | ×2.00 |
  | 0.55 | 2745 | +107.7 | 198.3 | +60.0 | ×2.24 |
  | **0.60 (shipped)** | **2650** | **+120.8** | 191.9 | **+73.1** | ×2.57 |
  | 0.70 *(in-sample peak)* | 2448 | +129.8 | 173.6 | +82.1 | ×2.87 |
  | 0.80 | 2274 | +105.2 | 168.6 | +57.5 | ×2.28 |

  Happily the two definitions agree closely in this range (runtime 0.60 keeps 2,650 trades vs Wilder
  0.60's 2,636), so the transfer is sound. **0.60 was chosen over the higher-scoring 0.70 deliberately:
  it is the interior point of the plateau, not the peak.** If the forward week argues for moving it, 0.70
  is the in-sample case to beat — not an obvious upgrade.
- **FAIL-CLOSED**, the one place this module deliberately diverges from its chop-gate sibling: when the
  floor is armed for a side and `atrPct` is not a usable positive number, the entry is **BLOCKED**. That is
  the convention the measured `volGateAllows` used, and it keeps the armed gate and the lab that justified
  it on the same rule.
- Live **safe by construction right now**: the live book is flat and its balance (~$7.41) is below the
  minimum notional of most tracked pairs, so the gate has almost nothing to act on until funding.

---

## 5. PRE-REGISTERED SCORECARD (fill in at the end of the week)

Judged on the **money statistic**, never on the per-trade one — that mistake is what this gate cost a week
to uncover. Baselines below are the values captured at arm time.

**Baseline at arm time (2026-09-27):** paper book **465 closed, net +166.6R**, exit mix 229 Stop Loss /
146 Trail Lock / 90 Take Profit; 7 open longs (APT, PUMP, TIA, INJ, BTC, ETH, HYPE) all entered **before**
the gate and unaffected by it.

| # | question | how to read it |
|---|---|---|
| 1 | **How many LONGs did the floor block?** | scan-log / `atrFloorBlocked` count. Expected: the calm-half share of longs — the 6-month book implies roughly a third of long entries. |
| 2 | **Is net R/day since arming ≥ the pre-arm rate?** | `bun run src/lib/run-vol-floor-rejudge.ts` for the anchor rate; compare on NEW closed trades only. |
| 3 | **Did the stop-out share of long entries fall?** | pre-arm long stop share vs post-arm. The mechanism predicts it falls; the stop sweep says stop *width* cannot move this, so a fall here is real signal. |
| 4 | **Median `atrPctAtEntry` of new longs** | must sit **above 0.60**. This is the cheap mechanical check that the gate is actually firing — if it is not, nothing else in the table means anything. |
| 5 | **Did we lose any runners?** | count post-arm longs reaching ≥3R. The floor's cost is the occasional calm-tape winner; if the count collapses, the floor is too high. |
| 6 | **Live parity** | `exchange SL moved to rung` lines and the first funded live entries must show the same gate behaviour as paper (same `computeLayer2Signal`). Live has 0 closed trades since arming so far. |
| 7 | **Paper↔live config parity** | both rows must still read `atrFloorPctLong 0.60`, `atrFloorPct 0`, `atrFloorPctShort null`. |

**Kill criteria, written before the week:** if post-arm longs' median ATR% is not above 0.60 (gate not
firing) → investigate before drawing *any* conclusion. If net R/day falls below the anchor rate **and**
the ≥3R runner count collapses → the floor is too high; step back toward 0.45 or off. If it neither fires
nor changes anything measurable by week's end → retire it to default-OFF with this journal as the record,
the same disposal the chop gate and stretch floor got.

---

## 6. ROLLBACK (one call per book, no deploy)

```
bun convex run strategyEngine:updateConfig '{"book":"paper","atrFloorPctLong":null}'
bun convex run strategyEngine:updateConfig '{"book":"live","atrFloorPctLong":null}'
```

`null` = inherit the shared floor, which is 0 = off. The code path stays in place (inert), matching the
`minAtrPct` precedent of keeping a measured gate reachable rather than deleting it.

---

## VERIFICATION

- **date / harness / window / universe:** 2026-09-27 · `run-stop-width-sweep.ts` + `run-vol-floor-rejudge.ts` ·
  2026-03-20 → 2026-09-19 · `SEP11_25_SNAPSHOT` (25 pairs, era-frozen) · 15m/4h from the local era cache.
- **parity anchors:** the no-gate arm reproduces the documented 8R R-lock arm **exactly** in both labs —
  `3,212t · +84.892R · PF 1.040 · bestR 7.88`. The 09-21 floor arm reproduces its recorded `+32.2R`
  to the decimal, so the re-judgement is measuring the same gate the earlier verdict did.
- **promotion bar:** **NOT met and not claimed** (best |t| = 0.82 vs the required 2). Armed deliberately as
  an uncertified positive for a forward test — see §3, and the operator's explicit decision.
- **checks at arming:** `bun convex dev --once` → functions ready 23:12:26 · `bun tsc -b --noEmit` clean ·
  `bun test` **964 passing / 64 files** (947 + the 17 new vol-floor specs) · both config rows read back
  `atrFloorPct 0 / atrFloorPctLong 0.6 / atrFloorPctShort null`.
- **shipped state:** **ARMED on paper AND live** (2026-09-27), re-armed on the CORRECTED basis at 23:26 —
  see §7, which supersedes the first arming. Code: `src/lib/vol-floor.ts` + `volFloorBlocks` inside
  `computeLayer2Signal` + `atrFloorPct*` in `StrategyConfig`/schema/`updateConfig`/the config panel.

---

## 7. SELF-AUDIT — the gate was armed against the WRONG ATR (found and fixed 2026-09-27)

**The defect.** The gate's first version read `metrics.atrPct` — which is the **Layer-1 tick's 1-minute
ATR%**, not the 15m quantity the floor was measured on. `marketData.ts` fetches `1m` klines and writes
`atrPct: computeAtrPct(klines, 14)`, and that is the only writer of the tick the engines read.

**Measured, live, after the fact** (the numbers that made the mistake undeniable):

| quantity | range across the 30 tracked pairs | median |
|---|---|---|
| stored tick `atrPct` (1m) — **what the gate read** | 0.057 – 0.391 | **0.205** |
| `computeAtrPct(klines15m, 14)` — **what the floor was measured on** | 0.24 – 1.60 | **0.918** |

So an armed floor of **0.60 sat above every pair's reading**. The intended filter ("drop the calm third of
longs") became "block every long".

**It fired in production.** One block was recorded in the ~13-minute window it was armed, on the 23:18 entry
tick — and the stored reason string is the proof: `ATR 0.25% below the 0.6% volatility floor — dead tape,
LONG blocked`. VIRTUAL's **15m** ATR is above 0.60, so the corrected gate would have **allowed** that entry.
Net cost of the bug: one skipped VIRTUAL long. It was caught before a full cluster ran.

**Root cause of my error:** I read the ledger's persisted `atrPctAtEntry` (≈0.8, 15m-scale) and *assumed*
`metrics.atrPct` was the same number on 15m bars. I never checked which interval fed the tick. The ledger
field and the gate's input are different quantities.

**The fix — structural, not a patch.** `atrPct15m` is now a **required** parameter of
`computeLayer2Signal`, sitting directly after `atrPct`, so TypeScript refuses to compile any caller that has
not stated which ATR it means. Both engines pass `computeAtrPct(klines15m, 14)` — the exact construction
the `rtL` calibration arms measure — and both lab call sites (`lab-replay`, `run-2sided-score-lab`) pass a
real 15m ATR from the same window they already slice. 18 older test call sites were updated too (mirroring
each call's own ATR value, so their semantics are unchanged), and a **regression test** pins the invariant:
sweeping the 1m input across its whole live range cannot change the floor's verdict, while divergent 1m/15m
readings make the gate follow the 15m one in both directions.

**Two more things the audit caught:**
- the §4 claim that the calibration was "the exact series the engines read" was **false when written** and
  is only true as of the fix — the `rtL` arms were right; the wiring was wrong;
- `lab-replay.ts` builds its "no guards" replay from the LIVE paper config, so an armed floor leaked into
  the lab that exists to strip guards. It is now explicitly stripped there (the same class of silent drift
  this repo's journals keep flagging).

**Pre-re-arm verification (the check that should have run before the FIRST arming):**

```
median 15m ATR% across 30 pairs = 0.918
blocked at the 0.60 floor (6/30): BTC 0.24 · ETH 0.32 · HYPE 0.38 · SOL 0.53 · LINK 0.57 · XRP 0.58
allowed (24/30)
```

That is a selective filter, not a blackout — and it matches the 6-month cohort split (the floor removes
roughly a third of longs).

**⚠ NEW BEHAVIOURAL CONSEQUENCE FOR THE WEEK — please confirm this is intended.** The blocked set is
dominated by **majors**: BTC, ETH, SOL, XRP, LINK, HYPE. On the long side the floor is effectively
*"trade alts, not majors"*. That follows directly from the measurement (majors genuinely run a lower 15m
ATR), but it is a real portfolio consequence the operator should sanction rather than discover at week's
end. If it is not wanted, the lever is the per-side override on a different basis (e.g. a per-pair ATR
floor) rather than a single global number.

**Audit corpus:** `bun tsc -b --noEmit` clean · `bun test` **964 passing / 64 files** ·
`bun convex dev --once` functions ready 23:25:44 (the corrected call sites).
