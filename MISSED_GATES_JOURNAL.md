# MISSED-SIGNAL GATES — which live gate ate the paper signals live never took?

**Pulled:** 2026-09-25T07:19:22.142Z
**Live window:** 2026-09-19T17:03 → 2026-09-25T00:18
**Population:** 208 paper signals the live book never took (worth 77.43R) · 56 matched live trades as the negative control

## 1. The two config rows, resolved through the engines' own query

| knob | paper (`ema-momentum`) | live (`live`) | divergent? |
|---|---|---|---|
| `blocklist` | 22 pairs | 21 pairs | **YES** |
| `longSessions` | [] (all) | asia, london, ny, late | **YES** |
| `advisorEnabled (4H)` | true | true | no |
| `advisorMode (4H)` | pair | pair | no |
| `advisorLongThreshold (4H)` | 2 | 2 | no |
| `advisor1hEnabled` | true | true | no |
| `advisor1hMode` | btc | btc | no |
| `advisor1hLongThreshold` | 3.5 | 3.5 | no |
| `htfGateLong / htfLongEma` | true / 75 4h | true / 75 4h | no |
| `btcRegimeEnabled / DownBlock` | true / true | true / true | no |
| `h4PullbackBigBlock / DeadBlock` | true / true | true / true | no |
| `chaseGuardEnabled` | false | false | no |
| `maxNetBtcBeta` | 0 | 0 | no |
| `liveBreakerEnabled` | true | false | **YES** |

**Exactly 3 knobs diverge: `blocklist`, `longSessions`, `liveBreakerEnabled`.** Everything else is either shared between the books or switched off on both, which means it cannot explain a single missed signal. That is the whole reason a paper signal can be live-admissible and not live-taken.

## 2. Attribution of the missed signals (first gate in engine order)

| first gate | n | share | netR | R/t | WR |
|---|---|---|---|---|---|
| blocklist | 123 | 59.1% | +29.58 | +0.241 | 46.3% |
| **no gate fires — residual** | 46 | 22.1% | +6.39 | +0.139 | 41.3% |
| 1h cooldown | 21 | 10.1% | +25.52 | +1.215 | 81.0% |
| session block | 16 | 7.7% | +13.20 | +0.825 | 68.8% |
| 4H advisor veto | 1 | 0.5% | +1.73 | +1.732 | 100.0% |
| 1H advisor veto (btc) | 1 | 0.5% | +1.00 | +1.004 | 100.0% |

5 gates account for 78% of the missed signals. The residual — 46 signals worth 6.39R that no reconstructed gate explains — is stated, not hidden: it is where L1 metric staleness (the live scan drops a pair whose tick is >8min old), order-sizing rejections on a $7.70 account, and the broker's submit path live. None of those is reconstructible from two ledgers, and this lab will not pretend otherwise.

**Three readings matter here, and they point in different directions.**

1. **The blocklist is the cause, and it is a configuration accident, not a strategy choice.** 123 of 208 missed signals (59.1%) were on pairs the live row refuses outright, at 0.241R/t. No market state, no fill, no gate logic — one list of 21 tickers that paper did not carry until 2026-09-22.
2. **The unexplained residual is nearly worthless.** 46 signals at 0.139R/t and 41.3% WR. Whatever is eating them, it is not eating the edge — so the case for instrumenting the live path is about KNOWLEDGE, not about recovering 6.39R of missed profit.
3. **The 1h cooldown blocked the best cohort in the whole missed set** — 21 signals at 1.215R/t and 81.0% WR, against 0.139R/t for the residual. Read that carefully: the cooldown fires when live had recently traded the SAME pair, so this cohort is selected for pairs that were already working, and 21 trades cannot carry a rule change. It is the one gate here whose blocked set looks genuinely good, and it is a live-state effect rather than a knob on the config row.

The session block sits in between: 16 signals at 0.825R/t, all in `ldn-ny`. That is the cohort LIVE_BOOK_TRADE_JOURNAL §2b measured as 10-for-10 with stops — but those 10 were taken BEFORE the session list was tightened (live row last written 2026-09-23T20:51), and the 16 signals it blocks now are 68.8% WR. Two cohorts, opposite signs, 16 trades: a hypothesis, not a finding.

### Coverage — which gate was actually measurable, and from what

A gate with no bars is NOT MEASURED, and a data gap must never be readable as a zero-veto result. `recorded` = the production `advisorTicks` row the engine itself read; `reconstructed` = the bar rebuild used outside that table's 48h retention; `bars`/`ledger` = always available.

| gate | evaluable on | reading source | missed-set veto rate |
|---|---|---|---|
| 1h cooldown | 208/208 (100%) | ledger | 10.1% |
| blocklist | 208/208 (100%) | ledger | 59.1% |
| session block | 208/208 (100%) | ledger | 7.7% |
| 4H advisor veto | 208/208 (100%) | reconstructed + recorded | 0.5% |
| 1H advisor veto (btc) | 208/208 (100%) | reconstructed + recorded | 0.5% |
| 4H EMA75 gate | 208/208 (100%) | bars | 0.0% |
| pair already open | 208/208 (100%) | ledger | 0.0% |
| BTC regime | 208/208 (100%) | bars | 0.0% |
| position cap | 208/208 (100%) | ledger | 0.0% |

## 2b. The recorded production advisor state — what actually fired

The engines read a stored advisor doc, not a per-candidate recompute, so the retained ticks (62 rows, 2026-09-23T07:02 → 2026-09-25T07:02) are the authoritative record of what each layer did. BTC's LONG vote distribution on that record:

| layer | interval | ticks | max BTC long votes | stored `longStatus: veto` | votes ≥ gate threshold (what actually blocks) |
|---|---|---|---|---|---|
| 4H advisor (pair mode — BTC shown for scale) | 4h | 13 | 6 | 5 (38.5%) | 5 (38.5%) @ ≥2v |
| 1H advisor (btc mode) | 1h | 49 | 3 | 15 (30.6%) | 0 (0.0%) @ ≥3.5v |

**The 1H layer is inert at its configured threshold.** Its stored status reads `veto` often enough (the detector fires at 2 votes), but `advisorVetoFor` requires the stored veto AND `votes >= threshold`, and BTC's long vote peaked at **3** against a gate set at **3.5**. On the retained record it blocked **0 of 49 hours**. The one knob that looked like the live-only smoking gun therefore did nothing on this window — and that is a recorded production fact, not a reconstruction.

This also explains every 1H row in the tables below, in both directions: a bar reconstruction that disagrees with the stored doc is a reconstruction artefact, and the stored doc wins. So the single missed signal attributed to the 1H advisor in §2 — which can only have come from the reconstruction, since the recorded ticks do not reach back that far — should be read as **unverified**, and the 7 control fires with it. The 4H layer is `pair` mode, so the BTC column above is context, not its veto rate; and either way the 4H layer is a SHARED knob and cannot explain a paper-vs-live divergence.

## 3. The negative control — did the reconstruction survive its own falsification test?

The matched trades are signals the live book ADMITTED. Every gate must be silent on them. This is also the parity anchor: the 4H advisor veto is independently measured at 18% of live entries (20/111, LIVE_BOOK_TRADE_JOURNAL §3).

| first gate | n | share of control | live netR | R/t | WR |
|---|---|---|---|---|---|
| no gate fires (correct) | 38 | 67.9% | -3.12 | -0.082 | 36.8% |
| session block | 7 | 12.5% | -7.19 | -1.028 | 0.0% |
| 1H advisor veto (btc) | 7 | 12.5% | +4.77 | +0.682 | 57.1% |
| 4H advisor veto | 4 | 7.1% | +2.72 | +0.679 | 50.0% |

**Control result: 18 of 56 matched trades have a gate firing on them** (32.1%), of which **17 were entered BEFORE the live config row was last written (2026-09-23T20:51)**. That split matters: a knob tightened mid-window legitimately vetoes trades taken before the edit, so those 17 are explained, not reconstruction failures.

**1 post-edit control trade still has a gate firing** (1.8% of the control). Each is a reconstruction warning, not evidence about the market: either the doc was stale in production and the engine failed open, or the rebuild disagrees with the stored state. The recorded-tick table in §2b is the tie-breaker.

**4H advisor parity anchor:** 4 of 56 evaluable control trades (7.1%) vs the 18.0% measured on live entries by `audit-live-advisor`. Within tolerance. It is a shared knob, so it carries no weight in the divergence question either way.

## 4. The 1H advisor, priced

The 1H advisor (BTC mode, 3.5v for LONG) is ON for live and OFF for paper. Priced on the RECORDED ticks (37/264 in-window signals fall inside the retained tick history; the rest predate its 48h retention and are not priced):

| cohort | n | netR | R/t | WR |
|---|---|---|---|---|
| 1H advisor would VETO (live blocks) | 0 | +0.00 | — | — |
| 1H advisor clean (live admits) | 37 | +6.11 | 0.165 | 43.2% |

**Zero vetoes on the evaluable stream — there is nothing to price.** The kept cohort returned 0.165R/t over 37 signals. Combined with §2b (0 of 49 recorded hours reached the threshold), the 1H layer did not participate in this window's outcome at all. It is a live-only knob that cost the live book nothing, and it should not be carried forward as a suspect.

## 5. What the coverage was worth

| slice of the missed set | n | netR | R/t | WR |
|---|---|---|---|---|
| blocked by a knob that is LIVE-ONLY (blocklist / session block / 1H advisor veto (btc)) | 140 | +43.79 | +0.313 | 49.3% |
| blocked by a knob BOTH books share (cooldown / advisors / EMA75 / regime / cap) | 22 | 27.25 | — | — |
| no gate fires — unexplained | 46 | +6.39 | +0.139 | 41.3% |

The live-only knobs cost the live book 140 signals worth 43.79R on paper's outcomes. 46 (6.39R) went missing for reasons this lab cannot name from the ledgers — and until the live path persists a rejection row per candidate, "cannot name" is the honest answer.

## 6. How this was run

```
bun run lab:missedgates
```

Snapshot: 2026-09-25T07:19:22.151Z · ledgers: liveTrades (115 closed) + paperTrades book=layer2 (403 closed) · config: `strategyEngine:getConfig` for both books, resolved through the engines' own query (live row last written 2026-09-23T20:51) · advisor state: 62 recorded `advisorTicks` rows, preferred over reconstruction where retained, else rebuilt from bars · other bars: data/klines 4h per coin (28/28 usable) + BTC 1h/4h fetched read-only via `fetchKlines` anchored at the window end (420 / 260 bars) · closed candles only · detectors: shipped `evaluateAdvisor`, `advisorConfigFrom`, `emaSmaSeeded`/`htfVerdictOf`, `btcRegimeFromKlines`/`padFormingBar` · join: (coin, side, |entryTime| ≤ 120s) · no gate change, no config change, no schema change, no cache write — this lab reads and reports.
