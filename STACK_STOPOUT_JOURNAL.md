# STACK & STOP-OUT JOURNAL — what is wrong with the stack, and why the stops surged

**Mined 2026-10-06 · deployment `tacit-cow-15` (the one the app talks to) · books: layer2 544 (543 closed + 1 open) · live 143 · proxy 40 · aplus 6**

**Reproduce:** `bun run lab:mining` — read-only over HTTP. Writes `data/lab/mining/trades-2026-10-06.json` (733 rows × all 85 columns) and `data/lab/trade-mining.json` (headline, cohorts, stability split, per-trade ledger with derived fields). Every number below comes from that run or from the ledger it wrote; nothing is estimated.

**Window:** 2026-09-13 23:31 → 2026-10-06 00:18 UTC (22.25 d, 24.45 trades/day — but see §2.6, the *recent* rate is ~10/day).

**Two answers up front.**
1. **The stop-outs are one regime event, not one broken gate.** Since 2026-09-26 the book stops out roughly twice as often as it did before, and the degradation is visible in *every* session, regime, volatility, funding and duration bucket at once — i.e. the market stopped delivering the move the strategy needs.
2. **The stack has a lot of un-instrumented failure modes** — five trade fields are recorded on 0 rows, the local kline cache does not reach the window under study, the breach guard is switched off while its own trigger is violated, and nothing records *why* entries stop. A stop-out surge is exactly the kind of event this stack cannot yet explain from its own data.

---

## 0. Headline (primary book, layer2, 543 closed)

| Metric | Value |
|---|---|
| Closed / open | **543 / 1** |
| Win rate | **46.96%** |
| Net | **+138.33R · +$169.02** |
| Fees paid | **$146.86** — **87% of net dollars** |
| Profit factor | 1.47R · 1.14$ |
| Max drawdown | **41.38R** (of which 24.73R in the last 70 trades) |
| Stops | **53.04%** of closes |
| Reached the 1.5R arming rung | 30.39% |
| $ per R | $1.22 |
| Exits | Stop 288 (−293.68R) · Trail 164 (+277.28R) · TP 90 (+153.00R) · ABOVE RUNG 1 (+1.73R) |
| Armed ≥1.5R | 165 rows, **100% WR, +279.01R** |
| Never armed | 378 rows, **23.81% WR, −140.68R** |

Same single sentence as last week, only more extreme: **every loss in the book lives in the never-armed cohort, and every win lives in the armed one.** The entire strategy is the question "does price reach 1.5R before −1R".

---

## 1. The stop-out surge, measured

### 1.1 The deployment's own month-week table (no derivation involved)

| Bucket | closed | WR | PF | PnL |
|---|---|---|---|---|
| 2026-09 W3 (Sep 15–21) | 284 | 56.3% | **1.85** | **+$326.48** |
| 2026-09 W4 (Sep 22–28) | 206 | 38.3% | **0.85** | **−$99.50** |
| 2026-10 W1 (Sep 29–Oct 6) | 42 | **26.2%** | **0.50** | **−$59.87** |

Two consecutive weeks of PF < 1 against the best week of the book's life. That is the whole "lately".

### 1.2 Weekly stop share (Mon-start, by entry time; my recomputation)

| Week starting | n | stops% | WR | net R | net $ | armed% | avg ATR% | exits |
|---|---|---|---|---|---|---|---|---|
| 2026-09-14 | 199 | 44.22 | 55.78% | +98.81 | +$169.38 | 10.55 | 0.91 | TP 90 · Stop 88 · Trail 21 |
| 2026-09-21 | 272 | 53.68 | 46.32% | +64.08 | +$116.19 | 46.32 | 1.06 | **Trail 125 · Stop 146 · TP 0** |
| 2026-09-28 | 58 | **74.14** | 25.86% | −17.68 | −$91.36 | 25.86 | 0.97 | Stop 43 · Trail 15 |
| 2026-10-05 (part) | 13 | **76.92** | 23.08% | −5.87 | −$23.54 | 23.08 | 0.75 | Stop 10 · Trail 3 |

The exit mix is the tell. **The fixed 3% target was hit 90 times in the first week and has not been hit once since 2026-09-21.** Since then every winner is an r-lock exit and the book is a straight fight between "arm at 1.5R" and "stop at −1R".

### 1.3 Rolling 40-trade stop share

Flat 27.5–65% through Sep 13–25, then **80% (trades 440–500, Sep 26–27), 80%, 72.5% (Sep 28), 70% (Sep 29–Oct 6)** — i.e. the surge began 2026-09-26 and has not reverted.

### 1.4 Windows

| Window | n | stops% | WR | net R | net $ | armed% | median hold | $/R |
|---|---|---|---|---|---|---|---|---|
| prior (first 443) | 443 | 47.86 | 52.14% | +176.20 | +$369.17 | 31.83 | 2.49h | $2.10 |
| **last 100** | 100 | **76.00** | **24.00%** | **−37.87** | **−$200.14** | 24.00 | 1.99h | **$5.29** |
| last 80 | 80 | 75.00 | 25.00% | −27.56 | −$137.59 | 25.00 | 1.91h | — |
| last 60 | 60 | 71.67 | 28.33% | −16.32 | −$79.74 | 28.33 | 1.91h | — |

(The miner's own 2/3–1/3 stability split says the same: first 473 → 49.89% stops, +160.86R; last 70 → **74.29% stops, −22.53R, −$110.06, $4.89/R**.)

Day level, for the worst stretches: **Sep 28** 15 entries / 93.3% stops / −11.3R · **Oct 2** 10 / 90.0% / −8.05R · **Oct 5** 11 / 72.7% / −3.83R.

---

## 2. Why — the mechanism, piece by piece

### 2.1 The peak distribution moved *inward* — that is the actual failure

| Best excursion (peak R) | prior 443 | last 100 |
|---|---|---|
| < 0.25 (barely moved) | **48.76%** | **39.00%** |
| 0.25–0.5 | 4.97% | 9.00% |
| 0.5–0.75 | 4.74% | 11.00% |
| 0.75–1 | 3.61% | 6.00% |
| 1–1.5 | 6.09% | 11.00% |
| 1.5–3 | 28.67% | 22.00% |
| 3+ | 3.16% | 2.00% |
| **reached ≥1.5R (lock arms)** | **31.83%** | **24.00%** |
| **stalled in [0.5, 1.5) — can only stop** | **14.45%** | **28.00%** |

Both tails thinned and the middle fattened. **The share of trades that get a decent favourable move — but not enough to arm the 1.5R lock — doubled, from 14.5% to 28%**, while the dead band shrank too (48.8% → 39%), so this is not fewer entries working: it is entries working *partway*. Because the lock only arms at 1.5R, every trade in the widened middle band has exactly one possible outcome left: the stop. Average MFE fell 1.34R → 1.05R (coverage 431/443 and 76/100).

So the recent losses are not "entries that never worked". They are **entries that worked a little and then reversed** — the classic signature of a stalled/mean-reverting market, entered by a breakout-continuation system.

### 2.2 Volatility compressed and the trend stopped

Weekly average ATR-at-entry: **0.91% → 1.06% → 0.97% → 0.75%**. The ATR mix shifted: >1% ATR entries 45% → 24%; 0.6–1% entries 37% → 59%. On BTC itself (local 4h cache, which ends 2026-09-28): after the Sep 21 break to ~86.6k, price stalled in an **84–87k range** with 4h ATR% falling to **0.57–0.89** by Sep 26–28. Breakout continuations into a compressing range is the worst possible feed for this engine.

### 2.3 The degradation is broad-based — no single gate is misfiring

Stop share, last 100 vs prior 443:

| Session | prior → last | Regime | prior → last | BTC trend | prior → last |
|---|---|---|---|---|---|
| asia | 49.2 → **71.4** | trend-up | 48.5 → **76.9** | up | 50.8 → **79.6** |
| london | 43.6 → **76.2** | chop | 34.2 → **75.0** | chop | 38.9 → **75.7** |
| ny | 45.7 → **80.0** | trend-down | 51.5 → 63.6 | down | 51.0 → 63.6 |
| ldn-ny | 53.1 → **74.1** | | | | |
| late | 50.0 → **83.3** | | | | |

| Duration | prior → last | ATR | prior → last | Funding | prior → last |
|---|---|---|---|---|---|
| fast | 66.4 → 84.0 | >1% | 56.0 → 79.2 | neutral | 46.5 → 73.5 |
| medium | 44.7 → 79.2 | 0.6–1% | 37.4 → 71.2 | high>0.0002 | 64.3 → 75.0 |
| slow | 38.7 → 63.0 | 0.3–0.6% | 44.8 → 86.7 | negative | 50.0 → 100 (n=9) |
| | | <0.3% | 69.2 → 100 (n=2) | | |

Every bucket got worse, and *within* buckets the high-volatility ones got worse too (>1% ATR: 56% → 79%). So this is not "vol fell, so the mix changed" alone — the same setups simply stopped working.

### 2.4 Stops cluster in time — this is one regime, not 288 coin flips

* **P(stop | previous trade stopped) = 63.07%** (n=287) vs **P(stop | previous trade won) = 41.57%** (n=255).
* Longest run of consecutive stops: **13** (matches the report's `maxLossStreak`).
* Same-minute batches stopped 4-for-4 at 2026-09-26 16:03 (BTC, FARTCOIN, INJ, TIA) and 3-for-3 three times (2026-09-27 12:03, 2026-09-27 19:03, 2026-10-02 13:03).
* Last-100 same-minute batches stop **85.71%** (n=35) vs singles 70.77% (n=65). Caveat: across the whole book the relationship is inverted (multi 48.6% vs single 58.0%), so correlation-of-entries is a severity amplifier in this window, not a standing law.

### 2.5 Re-entries into the same failing pairs

58% of the last 100 entries are a re-entry on the same coin within 24 hours, and **75.9% of those stopped**. The recent window is only 15 coins (PUMP 14 entries, APT 13, INJ 11, TAO 11, FARTCOIN 9, AVAX 9, SUI 9, TIA 8, VIRTUAL 7). Two examples from the raw last-100 rows: APT entered 2026-10-06 00:03 and again 00:18 — both stopped; INJ entered eight times between Oct 2 and Oct 5, five of them stopped.

### 2.6 Two more things that changed in the feed, both still unexplained

* **Entry rate collapsed.** 71–95 entries/day on Sep 18–21 → 10–15 by Sep 28–29 → **zero entries on any book on 2026-09-30 and 2026-10-01** → ~10/day since. The gap in layer2 is 61.7 hours (last fill 2026-09-29 20:48 → next 2026-10-02 10:33).
* **The short side has been silent since 2026-09-17 13:33** — 0 shorts in the 495 layer2 entries since. Config says `allowShort: true`, `shortTrendGate: true`, `shortFlowGate: true`, `btcRegimeDownBlock: true`, so this is the gate stack rejecting everything, not a switch. Nothing in the record says so.

### 2.7 The dollar asymmetry (severity, not cause)

$/R went **$2.10 earned → $5.29 lost** because size grew with the balance while the losing streak arrived. The last 100 lost **$200.14** on −37.87R; the prior 443 earned **$369.17** on +176.20R. R-based statistics do not show this defect at all.

### 2.8 What *changed operationally* on 2026-09-22 — and why it is not the answer by itself

Every pair now on the config blocklist last traded at **2026-09-22 20:03–20:33 UTC** (ADA 20:18, ARB 20:33, DOT/PYTH/PONS/XAG/PENDLE/SPCX 20:03…), so the paper book inherited the live blocklist (22 pairs) that evening — the `strategyEngine.getConfig` comment dates the "blocklist parity" change to 2026-09-22 and cites an out-of-sample gain for the kept cohort. Timing overlaps the degradation. But measured within the **kept** universe only:

| Same coins, before vs after | n | stops% | WR | net R |
|---|---|---|---|---|
| pre-blocklist, kept coins only | 137 | **35.04** | 64.96% | +105.85 |
| post-blocklist, kept coins only | 194 | **65.46** | 34.54% | −19.17 |

The stop rate nearly doubled inside an unchanged universe, so the blocklist is not the explanation. The deterioration is progressive regardless: Sep 22→26 55.8% stops / +13.78R · Sep 26→28 68.4% / −7.64R · Sep 28→end **74.7% / −23.55R**. Two candidate causes remain open — the stalled post-breakout regime (§2.2) and an edge that no longer generalises — and they are distinguishable only on a fresh window.

---

## 3. Problems of the stack

Each item is a fact about the system as it stands on 2026-10-06, with its evidence.

### 3.1 Two sources of truth for "which database is this?"

`.env`'s `CONVEX_URL` / `VITE_CONVEX_URL` point at a **local backend `http://127.0.0.1:3210` that holds no book**, while `src/main.tsx` hardcodes `https://tacit-cow-15.convex.cloud` (deliberately, because the env var "can point at stale deployments"). Consequence: `bunx convex run mining:exportTrades` returns `totalTrades: 0` and any tool trusting the env var silently reads an empty database. The miner had to pin the deployment a second time. One of the two must go.

### 3.2 The account document does not describe the book it summarises

`paperTrading:getLayer2Account` currently returns `lastScanResult: "Book reset — 73 trade(s) archived as paper-reset-mu0fdh3e — awaiting new gates"`, `totalScans: 0`, `balance $319.02`, `startBalance $150`. The ledger it is supposed to summarise has 543 closed trades ending minutes earlier. Either the reset is newer than the mining run or the account state is stale — **either way you cannot tell from the app whether the book you are looking at is the book that produced the record.**

### 3.3 The breach guard is off while its own trigger is violated

`getBreakerState` right now: `wr20 = 0.25`, `dailyPnl = −$10.83`, `paused: false`, reason **"Circuit breaker disabled"** — and config says `breakerEnabled: false` while `breakerMinWr: 0.3`, `breakerMaxDailyLossPct: 0.05`. The 20-close win rate is **below the configured floor** and nothing happens. Three other protective gates are also off: `chaseGuardEnabled: false`, `chopGateEnabled: false`, `ubiGateEnabled: false`.

### 3.4 Five fields are recorded on 0 of 544 layer2 rows

`volRatioAtEntry` 544/544 missing · `pairVsBtc1h` 543/544 · `rollingWr20` 544/544 · `consecutiveStreak` 544/544 · `openInterestDelta` 544/544. That is why the deployment's own `byVolRatio` bucket is empty — **the volume-ratio gate cannot be audited from the record at all**, and neither can any cooldown / anti-chase / streak logic that presumably runs on these fields.

### 3.5 Half the diagnostic fields are missing

| Field | missing of 544 |
|---|---|
| `maeR` | 295 |
| `timeToMfe` / `timeToMae` | 299 / 299 |
| `entrySlippageBps` / `fundingCostUsd` | 295 / 295 |
| `ubiAtDecision` | 370 |
| `d1StochK` | 501 |
| `mfeR` | 37 |
| `mfeCaptureRatio` | 41 |

Any MAE-based or timing-based diagnosis of the current drawdown is impossible on the affected rows. Also **9 of 733 rows have `realizedR > trailPeakR + 0.05`** (all winners — SUI ×4, APT ×2, TAO ×2, TIA), so the peak tracker under-records and the book's R is if anything understated.

### 3.6 The local kline cache does not reach the window under study

Every 15m series ends between **2026-09-12 and 2026-09-25**; every 4h series between **2026-09-12 and 2026-09-28**. The book runs to **2026-10-06**. So ~1–3 weeks of the current drawdown **cannot be replayed locally at all** — the only available evidence for it is the live ledger. (`updatedAt` stamps are as late as 2026-10-03, so the fetcher ran and wrote nothing new.)

### 3.7 Nothing records *why* entries stop

There were **zero entries on any book on 2026-09-30 and 2026-10-01**, and a 61.7-hour gap in layer2. The ledger contains only filled trades: no rejected-signal rows, no gate-state rows, no blocked-reason rows. A 2.5-day halt and a 3-week short-side silence are both invisible in the data — which is precisely why §2.6 has to be described as "unexplained".

### 3.8 The risk manager's early-arm boundary sits exactly where the losses are

Config: `trailLockStartR: 1.5`, `trailLockStepR: 0.25`, `trailLockMaxR: 8`, `stopLossPct: 1.5`, `takeProfitPct: 3`. **38 closed rows reached ≥+1.0R and still exited at the stop (−1.02R)**, spanning 2026-09-20 → 2026-10-05, **11 of them in the last 100**. Exiting those at +1.00R instead is worth **≈ +76.75R — 55% of the book's entire +138.33R net**. Median give-back peak is 1.23R, i.e. squarely inside the 1.0–1.5R dead zone between "the lock would have caught it" and "it never armed".

### 3.9 The real-money book does not reproduce the paper book

live 143 closed · WR **34.97%** · **−9.33R / −$1.78** · fees $1.45 · maxDD 32.81R · stops **62.24%** · armed 25.87% (paper: +138.33R, 46.96%, 30.39% armed). The live account is currently `enabled: false`, its breaker last tripped 2026-09-10 (`liveBreakerPausedUntil` 2026-09-11, now in the past → re-armed), and the mined window holds **no live entries after 2026-09-28**. The only real-size sample of this strategy is negative and switched off. (Its `lastExitAt` nonetheless reads 2026-10-06 05:18 — a live exit today — against a dump showing 143 closed and 0 open: a second instance of §3.2's state drift.)

### 3.10 Costs

Fees **$146.86** against **+$169.02** net — **87% of the result this run**; median $0.29/trade. Funding $1.42; entry slippage median 0 bps (n=249). Execution is not the problem; the fee drag is the same size as the edge.

### 3.11 Process

No PR checks existed before this week (`.github/workflows/ci.yml` now runs typecheck + 1,025 tests); `deploy-convex.yml` still fails at its own `CONVEX_DEPLOY_KEY` guard on every push to `main`. `src/convex/_generated/*` had to be committed and un-ignored for a clean checkout to typecheck at all.

---

## 4. What to do / test next (priority order)

1. **Arbitrate the 1.0–1.5R dead zone.** 38 rows, ~+76.8R at stake, and the recent window is where they concentrate. Test an arm at 1.0R (or a partial scale-out at 1.0R) on a fresh window and measure the loss of the ≥1.5R winners it cuts short — the trade-off, not just the upside.
2. **Instrument the failure modes before changing the strategy.** Back-fill or start recording `volRatioAtEntry`, `consecutiveStreak`, `rollingWr20`, `pairVsBtc1h`; log rejected signals with a reason. §2.6 and half of §3 are unanswerable purely for lack of rows.
3. **Re-arm the guard locally if you want a guard.** The breaker's trigger (`wr20 0.25 < breakerMinWr 0.3`) is currently live and disabled. Decide deliberately: either enable it, or record why it is off so the next journal does not have to guess.
4. **Re-run this miner weekly** so the split is observed rather than discovered. The Sep 26 inflection was 10 days old before anyone looked at it.
5. **Stop the same-pair re-entry loop** (58% of recent entries; 75.9% of those stopped) — a per-pair cooldown longer than the current one, tested on the ledger you already have.
6. **Fix the data plumbing**: single Convex source of truth, refresh the kline cache to the book's end date, and reconcile the layer2 account document with the ledger.

**Falsifiable test for the central question:** take the last 100 trades and the 100 before them and ask whether the entry-time *signal* distributions differ (score, gap, ATR, stretch) or whether only the outcomes differ. If the signals are the same and only the outcomes moved, it is regime (§2.2), not decay — and the correct response is a regime filter, not a parameter change.

---

## 5. Limitations

* 22.25 days, one deployment, one strategy variant; 543 closed trades in layer2 is a small sample and the last 100 are the weakest part of it. Nothing here is a significance claim.
* Paper fills: §3.10's cost realism depends entirely on the modelled fee/slippage, and the live book (§3.9) is the only real-size counter-sample.
* The nearby-window cuts use different boundaries (the miner splits by its own 2/3 rule; §1.4 uses fixed last-N). All are reported with their n so the reader can discount them.
* The excursion-order split (MAE-first 102 / +127.33R vs MFE-first 123 / −114.69R) is **confounded by construction** — a trade that runs up and then stops out *must* be MFE-first. It is not evidence for anything and is deliberately not used in §2.
* `regime` / `btcTrendAtEntry` are the engine's own labels from data that is no longer in the local kline cache (§3.6), so §2.3's regime cuts cannot be independently re-verified from the repo.
* The account/config snapshots in §3.1–§3.3 and §3.9 were read live on 2026-10-06 while the system was running; they are a point-in-time state, not the state during the drawdown.

*Source: `bun run lab:mining` → `data/lab/mining/trades-2026-10-06.json` + `data/lab/trade-mining.json` (refreshed 2026-10-06). Deployment state read over HTTP from `tacit-cow-15.convex.cloud`; live config snapshot via `strategyEngine:getConfig`, `strategyEngine:getBreakerState`, `paperTrading:getLayer2Account`, `liveEngine:getLiveAccount`.*
