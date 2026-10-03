# SHADOW-MODE Journal — gates and advisors that watch but never block (2026-10-03)

**Scope:** every mechanism currently in tag-only (record-but-don't-veto) mode,
lowest timeframe to highest, each with its freshest performance and a
stay/promote/retire verdict. Written 2026-10-03. (Chop gate excluded on purpose:
it is OFF entirely, not shadow. H4/LTF5m tags are instrumentation riding ON
gates — listed for completeness, not as promotion candidates.)

## 1. NVCT 4h shadow (`nvctShadowEnabled`) — the permanent observer

- **What:** Net Volume Candle Tension stamped on every candidate/entry; there is
  intentionally no NVCT veto (`nvctBlocksSide` is never called by the engines).
- **Performance:** 6-month sweep (`run-nvct-sweep-6month.ts`) cleared **no arm**
  at the pre-committed promotion bar.
- **Verdict: STAY shadow.** The tag rides free on the 4h read the engines
  already do; a blocking gate stays absent until an arm clears the bar.

## 2. UBI universe-breadth gate → tag-only (rolled back 2026-09-28)

- **What:** Blocked LONGs while universe breadth (share of pairs with 15m EMA50
  rising over 4h) sat below −0.2. Now opt-IN only (`ubiGateEnabled === true`
  arms it; default OFF so a reset can never re-arm silently). Shadow tags
  (`ubi-long-against` / `ubi-short-against`) still record every decision.
- **Performance:** L1 replay measured the −0.2 veto at paired-day **t = 0.96**
  vs the 2.5 bar; the forward record contradicted it on both books. Production
  veto-counterfactual (Sep 13–Oct 1): UBI-blocked LONGs 9 @ **+3.3/+4.0R** —
  vetoing them would have *cost* money.
- **Verdict: STAY tag-only.** The rollback stands; re-test only on a fresh
  regime window.

## 3. LSI lockstep tags (`lsi-lockstep-long/short`, since 2026-09-24) — the live one

- **What:** Mean pairwise 15m-return correlation across the tracked universe
  (16-bar window). Nothing gates on it; `lab:shadowcheck` prices the tags under
  the standing promotion bar. Rides the shared ubiCache recompute, so marginal
  cost is one mutation field.
- **Performance (UBI_LSI_JOURNAL):** LONG in lockstep **−145.25R @ −0.470 R/t
  (n=309, 82.5% stops)** and beats a 500-draw matched-random deletion control
  outright (pct = 0) — but the block test backs it only weakly (53 six-hour
  blocks) and no paired-t is computable yet (`t = null`), so it **cannot
  promote**. Twist: SHORT in lockstep **wins +20.75R @ +0.329 (n=63, PF 1.65)**
  — crash regimes correlate *and* trend down, which is exactly why this ships
  as a tag and not a gate.
- **Verdict: STAY shadow, highest re-price priority.** The only shadow
  mechanism beating its random control outright. Re-run `lab:shadowcheck` as
  the forward record grows; the promotable shape (if any) is LONG-only.

## 4. D1 rejection-wick + dead-zone tags (since 2026-09-26) — the fragile one

- **What:** Last closed daily's upper wick ≥45% of range (`d1-rejection-wick`,
  LONGs after one lost −0.157 R/t, 35% WR, n=156); 5-day drift −8…−3%
  (`d1-dead-zone`, −0.360 R/t, 28% WR, n=92). LONG-only (short book ~27 rows —
  nothing earned there). Pure functions, nothing gates or scores on them.
- **Performance:** The wick+dead-zone deletion hit **paired-day t=2.52**,
  book +0.027→+0.126 R/t — then **failed robustness**: leave-one-out and every
  threshold wiggle dropped below the bar.
- **Verdict: STAY shadow — deliberately.** The forward record is the
  tiebreaker between "fragile artifact" and "regime-dependent edge." Promoting
  on the t=2.52 alone would repeat the exact error the robustness check exists
  to catch.

## 5. H4 shadow tags + numerics (since 2026-09-23) — instrumentation

- **What:** `h4-vol-climax` (≥4× median), `h4-big/dead-before-pullback`,
  `rsi-heat-70/80`, plus numeric `shadowH4RangePct / shadowH4VolLog2 /
  shadowRsi7` on every decision row. These ride alongside the default-ON H4
  quality *gates* — the tags are the audit trail, not candidates.
- **Performance:** Production veto-CF (Sep 13–Oct 1) buckets are all thin
  (n≤8, noise, stated not hidden): heat-SHORT 8 @ −4.1, candle-size S 7 @ −2.9 /
  L 6 @ +3.4, climax-L 1 @ −1.1, dead-candle-S 1 @ −1.2.
- **Verdict: STAY (not a candidate).** Keep recording; the gates they accompany
  carry the edge, the tags carry the receipts.

## 6. LTF-5m with/against tags (since 2026-09-26) — instrumentation

- **What:** `ltf5m-with` / `ltf5m-against` on every row the gate evaluates.
  The gate itself is ON and validated (t=3.63); the tags let the forward record
  re-price the removed cohort without a replay.
- **Verdict: STAY (not a candidate).**

## Summary table

| Shadow mechanism | Since | Freshest read | Verdict |
|---|---|---|---|
| NVCT 4h tag | — | 6-mo sweep: no arm cleared bar | Stay shadow |
| UBI gate→tags | Sep-28 rollback | Replay t=0.96; veto-CF +3.3/+4.0 (vetoing costs) | Stay tag-only |
| **LSI lockstep tags** | Sep-24 | LONG-in-lockstep −0.470 (n=309), beats random outright, t=null | Stay shadow; **re-price first** |
| D1 wick + dead-zone | Sep-26 | Deletion t=2.52 but fragile under robustness | Stay shadow; forward record decides |
| H4 tags + numerics | Sep-23 | Thin buckets (n≤8) | Instrumentation, not a candidate |
| LTF-5m tags | Sep-26 | Gate ON (t=3.63) | Instrumentation, not a candidate |

**Net:** six shadow mechanisms, zero ready to promote. LSI-long is the only one
with a heartbeat (beats random, needs a computable paired-t); D1 is the only
one with a near-miss (needs the forward record to resolve fragility vs regime).
Everything else is either permanently instrument-only (NVCT, H4, LTF5m tags) or
a rolled-back veto under observation (UBI).
