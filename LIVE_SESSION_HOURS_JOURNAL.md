# LIVE SESSION HOURS — which hours should the live book run?

Asked 2026-09-22 while the live book is disarmed, after the blocklist-parity fix landed
(see `ENTRY_RISK_AUDIT_JOURNAL.md`).

**This file supersedes one verdict in that journal.** `ENTRY_RISK_AUDIT_JOURNAL.md` §2/§5 lists the
`longSessions` bucket edit as *rejected* — correct on the **30-pair** paper book (+144.1 vs +152.4R).
That verdict is **universe-dependent and does not hold on the live universe**, where the bucket cut
is positive in *both* books. The difference is which hours the bucket carries; the reasoning is in
§3 below.

---

## 1. What "the live book" actually is

After the blocklist fix, the live book is a *narrower* universe than the paper book's history. It has
only ever traded **9 coins**:

> APT, AVAX, DOGE, HYPE, INJ, PUMP, SUI, TAO, TIA

— the tracked universe minus the 21 blocked pairs — and **all 86 of its entries are LONG**. The
hours below are therefore profiled on those 9 coins in *both* books: live's own 86 trades, plus
**126 paper trades on the same 9** (same signal core, same universe, 9 days) for statistical power.

Session boundaries (`sessionOf`, `src/lib/trade-context.ts`):
asia `00:00–06:59`, london `07:00–12:59`, **ldn-ny `13:00–16:59`**, ny `17:00–21:59`, late `22:00–23:59` UTC.

## 2. The session profile

| session | UTC | **PHT (UTC+8)** | LIVE n | WR | net R | avg R | pooled n | WR | avg R |
|---|---|---|---|---|---|---|---|---|---|
| asia | 00–06:59 | 08:00–14:59 | 25 | 44.0% | +5.98 | +0.239 | 62 | 58.1% | +0.612 |
| london | 07–12:59 | 15:00–20:59 | 18 | 55.6% | +10.46 | +0.581 | 56 | 62.5% | **+0.722** |
| **ldn-ny** | **13–16:59** | **21:00–00:59** | **10** | **0.0%** | **−10.25** | **−1.025** | **30** | **33.3%** | **−0.128** |
| ny | 17–21:59 | 01:00–05:59 | 24 | 50.0% | +8.75 | +0.365 | 48 | 58.3% | +0.603 |
| late | 22–23:59 | 06:00–07:59 | 9 | 44.4% | +2.58 | +0.287 | 16 | 50.0% | +0.466 |
| **total** | — | — | **86** | **43.0%** | **+17.52** | +0.204 | **212** | 55.2% | +0.523 |

`ldn-ny` is the only negative bucket in **both** books. Pooled, ldn-ny vs the other four buckets:
gap **−0.758R, one-sided permutation p = 0.0036** (n=30).

Counterfactuals (pooled net R, live-only net R):

| rule | pooled | live only |
|---|---|---|
| all hours | +110.94 (n=212, avgR 0.523) | +17.52 (n=86, avgR 0.204) |
| drop 13:00+16:00 | **+117.83** (n=197) | +23.69 (n=80) |
| drop 13:00–16:59 (= the `ldn-ny` bucket) | +114.78 (n=182, avgR 0.631) | **+27.77** (n=76, avgR 0.365) |
| drop 12:00–17:59 | +115.83 (n=154, avgR **0.752**) | +33.05 (n=65) |

## 3. The recommendation, and why the bucket form is the one to use

> **Set `longSessions = ["asia","london","ny","late"]` on the live row before re-arming it.**

That is exactly "no entries 13:00–16:59Z" — **no code change needed**. The gate already exists
(`strategyEngine` blocks a side when `allowedSessions.length > 0` and the entry's session is not in
the list; an empty list is unrestricted, which is the current live row). One call:
`updateConfig { book: "live", longSessions: [...] }`.

**In Philippine time (UTC+8, no DST — fixed year-round):** the blocked window is
**9:00 PM – 12:59 AM PHT**, and the run window is **1:00 AM – 8:59 PM PHT**. Every one of live's ten
`ldn-ny` losses falls between **21:03 PHT and 00:48 PHT**. The wider 12:00–17:59Z alternative is
**8:00 PM – 1:59 AM PHT**. Best single hour pooled is 10:00Z = **6:00 PM PHT** (n=16, 81% WR,
+1.278 avgR); the overnight block 20:00–21:00Z = **4:00–5:00 AM PHT** is the next best (+1.114,
+1.379), so the hours a Manila-based trader would sleep through are among the book's best.

**Set the paper row to match**, or the two books diverge on a *strategy* knob immediately after the
blocklist divergence was closed — and paper's record stops being evidence about live.

**Why the bucket cut, when the hour-precise cut scores better on paper.** The bucket carries four
hours and the effect lives in two of them (13:00, 16:00). On the 30-pair pooled read the bucket's
`14:00/15:00` hours were *good* (+0.360 avgR) — which is precisely why the bucket edit was rejected
there. On live's 9 coins, live's own 14:00/15:00 went **0-for-4**, so the wider cut measures better
on live's record (+27.77 vs +23.69). Pooled, the hour-precise form keeps its edge (+117.83 vs
+114.78). Both agree the cut helps; the bucket form is the one available today, so it is the
recommendation, and the hour-precise `longBlockHours` field stays the §4 proposal from the audit.

### The mechanism (why this is worth acting on at this n)

`13:00Z` is 30 minutes before the US cash open (09:00 ET); `16:00Z` is NY lunch (12:00 ET). Both are
sweep-and-reverse windows rather than trend windows — which is why a book holding up to 25
correlated LONGs gets stopped out together there (2026-09-21 15:17Z→18:12Z: 16 closes, −$52.49).
That structural story is what justifies the cut more than the p-value does.

## 4. Caveats — read these before acting

1. **8 of live's 10 `ldn-ny` entries are 2026-09-21** — one afternoon. n=10 is ~2 independent events,
   not 10. The pooled n=30 is what carries the test.
2. **The block is not uniformly bad.** On 2026-09-18 the 13–16h window was **+10.00R (n=6)**, the best
   part of that day.
3. **On paper the same bucket is positive** (+0.321 avgR) — merely the worst. The pooled negative is
   driven mostly by live's own cohort, so this is closer to "live's worst hours" than "bad hours".
4. **Live is running $0.15 risk/trade.** The entire 86-trade record is ±$2.60 — a forward test at
   minimum size. This is a hypothesis to settle *before scaling*, not a P&L result.
5. **No shorts exist in either window** (390 paper + 86 live entries, all LONG), so this is a
   LONG-hours filter by construction. If shorts ever arm, they need their own read — `shortSessions`
   is a separate list and is currently empty on both rows.
6. The existing knob is **bucket-level**. The wider 12:00–17:59 cut scores best on pooled avgR
   (0.752) but needs the hour-level field, and its extra hours (12:00, 17:00) are individually
   near-zero pooled (avgR −0.011 and −0.054), so most of that gain is live's small sample.

## VERIFICATION — live book by session

- **date / harness / window / universe:** 2026-09-22 · `bun convex data liveTrades` (86 rows) +
  `bun convex data paperTrades` (filtered to live's 9 traded coins) · live 2026-09-19 17:03Z →
  2026-09-22 14:48Z (3.1 d, **86 closed, all LONG, all R present**); paper-on-those-9 = **126 closed**
  over 9 d; pooled **212**.
- **parity anchors:** the live session totals reconcile to the book exactly —
  asia +5.98, london +10.46, ldn-ny −10.25, ny +8.75, late +2.58 = **+17.52R, WR 43.0% (37/86)**,
  matching the ledger's +17.52R / 43.0%. Hour-derived buckets agree with the stored `session` labels
  on every row (13–16h n=10 = ldn-ny n=10), so the `sessionOf` boundaries and the gates' labels are
  the same partition.
- **promotion bar:** **NOT met in the strict form.** This is a session cut on a 3.1-day live record
  plus a 9-day pooled proxy, so the project's paired-day |t| ≥ 2 does not exist for it and none is
  quoted. The permutation p = 0.0036 is reported in its place and is explicitly *not* a substitute —
  it is a single-window, single-partition test. Treated as a **tail-risk control with a structural
  mechanism**, not as a promoted edge.
- **autopsy:** the cut removes 30 pooled `ldn-ny` trades at **33.3% WR / −0.128 avgR** while the kept
  182 run **58.8% / +0.631 avgR**; on live alone it removes **0-for-10 / −1.025 avgR** against
  +0.365 for the remaining 76. Side skew: 100% LONG. Pair skew: the removed cohort is spread across
  all 9 coins (TIA, SUI×3, INJ, TAO×2, APT, DOGE×2 on live), so this is not one pair wearing a
  session label.
- **shipped state:** **logged-only / recommended, NOT applied.** No config was written — the live row
  still has `longSessions: []` and the book remains disarmed. Applying it is one `updateConfig` call.
- **checks:** unchanged from the audit block — `bun convex dev --once` clean,
  `bun tsc -b --noEmit` clean, **560 tests / 38 files passing**. No source file was modified for this
  analysis.
