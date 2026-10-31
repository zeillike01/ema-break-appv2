# TRACKED PAIRS JOURNAL

Universe changes and the measurements behind them. Format follows the README
journal standard: every claim carries a VERIFICATION block.

---

## 2026-10-26 — SIX LAGGARDS DELETED (40 → 34 pairs)

**Request.** "Let's remove some coins in the list. Unprofitable or less quality
signals. I want to remove at least 5 for now. Delete them in the cron jobs too."

**Where a coin actually lives.** One constant: `LAYER1_PAIRS`
(`src/lib/tracked-pairs.ts`). `crons.ts` names no coin — `layer1-market-data`,
`layer2-strategy`, `live-entry`, both advisors and the down-block capture all
iterate that list at runtime, so deleting an entry is the *only* edit that
removes a pair from every scheduled job. The one exception is BTC, which the
advisor adds explicitly as the regime leader (`ADVISOR_PAIRS`), and none of the
six are BTC.

**The two windows this was ranked on.** There is no longer single window long
enough to judge a coin, so both were used:

| window | source | what it is |
|---|---|---|
| **14 days** (10-10 → 10-24) | `paperTrading:getAllTradesRaw`, closed rows | the ledger the live book's coin-priority ranking already reads; pruned to 14d by `coin-priority-refresh` |
| **22 days** (→ 10-05) | `TRADE_MINING_JOURNAL.md` §8 (730 rows, n≥10 coins) | the last full-book mining dump, before the ledger prune |
| live, all time | `liveEngine:getLiveTradesRaw` (135 closed) | real money; too thin per coin (≤4 closes) to rank on, used only as a cross-check |

**Rule.** Pooled R per trade over both windows, then win rate, then
participation (`n` and closes in the last 14 days). Cut = negative expectancy
in both windows, or ≈zero expectancy on a large sample, or a coin that is
scanned every 15 minutes and simply never trades.

**Deleted.**

| coin | 14d paper | 22d mining | pooled | live | why it goes |
|---|---|---|---|---|---|
| **INJ** | −1.55R / 21n / 38% | −1.84R / 35n / 37% | 56n, **−0.061 R/t** | none | the only coin negative in **both** windows; the single member of the coin-priority `avoid` tier; worst long bleeder in the book (−7.14R / 7n) |
| **DOT** | +3.98R / 4n | −3.33R / 19n / **31.6%** | 23n, +0.028 R/t | none | second-worst win rate in the universe on a real sample, and its own `PAIR_CONFIGS` entry says it was *never screened* |
| **APT** | +7.40R / 21n / 52% | −0.58R / 38n / 39.5% | 59n, +0.116 R/t | −0.77R / 3n | the largest sample in the group producing nothing; the 14d recovery is why this is the **weakest** of the six cuts |
| **TAO** | +0.29R / 22n / 41% | +8.45R / 41n / 46% | 63n, +0.139 R/t | none | the book's most-traded coin for no edge; the coin-priority doc's own worst-pair example (TAO −3.88R/14n on 2026-10-21) |
| **DASH** | −1.02R / **1n** | n/a (added 10-21) | 1n | none | $9.8M 24h flow, the thinnest of the ten twins, and it has signalled once |
| **WLD** | +1.45R / **1n** | <10n in 22d | 1n | none | 1 close in 14 days, <10 in 22: it costs a scan slot every tick and teaches the ranking nothing |

**Runners-up, kept for now** (all positive but thin, in case a further trim is
wanted): SOL (+0.09 R/t, 13n, 46% WR), PENGU (3 closes, $7.1M flow, live
−0.62R), ZEC (4 closes, live −1.06R/2n — worst live coin), MUU (8 closes,
+0.11 R/t), LIT/RENDER (4 closes each).

**How much this can actually move.** With sd ≈ 1R, a 56-close sample has
SE ≈ 0.13R — so the whole table sits inside one standard error of zero. This is
a **prune**, not an edge change: it stops paying ~6 pairs of scan I/O per tick
and stops surfacing signals whose record is nil, and it cannot move P&L
materially either way. No gate, threshold or exit rule changed.

**Untouched on purpose.** `SEP11_25_SNAPSHOT` (the 2026-09-11 era freeze that
~60 labs read — a live-list alias would rewrite every era cohort), and the
per-coin friction/sizing maps (`PAIR_CONFIGS`, `SLIPPAGE_BPS_OVERRIDES`), which
already hold untracked coins (PEPE, OP, JTO, GRASS, FLOKI) and are not
universes: deleting keys there would silently change sizing fallbacks
(`maxLev` 50 → 40) with nothing to gain.

> ## VERIFICATION — six-coin prune
> - date / harness / window / universe: 2026-10-26 · paper ledger 14 days
>   (`paperTrading:getAllTradesRaw`, closed rows 10-10 → 10-24 — the window
>   `coin-priority-refresh` keeps) + the 22-day trade-mining dump
>   (TRADE_MINING_JOURNAL.md §8, 730 rows) + the live ledger
>   (`liveEngine:getLiveTradesRaw`, 135 closed, all time) · universe before the
>   cut: the 40 pairs of `LAYER1_PAIRS`.
> - parity anchors: the 14-day per-coin numbers reproduce the live book's own
>   ranking snapshot (`strategyEngine:getCoinProfitState`, day 2026-10-26, 40
>   buckets, `stale: false`) — its only `avoid` member is INJ at −1.6R/21n,
>   matching this table's −1.55R/21n, and its TAO / APT / HYPE / MUU ordering
>   matches too. Two readers of the same ledger, agreeing.
> - promotion bar: n/a — a universe prune, not a strategy variant. The honest
>   bound (sd ≈ 1R → SE ≈ 0.13R at 56 closes) is stated above rather than sold
>   as an edge.
> - autopsy: nothing removed silently. The six are tabulated against both
>   windows; the kept-but-weak coins (SOL, PENGU, ZEC, MUU, LIT, RENDER) are
>   named as runners-up, and `SEP11_25_SNAPSHOT` plus the friction maps are
>   explicitly declared untouched.
> - shipped state: armed — `LAYER1_PAIRS` 40 → 34; deployed to the managed
>   deployment (tacit-cow-15) 2026-10-26 23:47Z.
> - checks: `tsc -b` clean · `vitest run` 1,385 passing (96 files) · the first
>   post-deploy cron run (00:00Z) wrote a Layer-1 tick with **34 pairs** and none
>   of the six (the 23:45Z tick, written before the deploy, still carried all
>   40, so this is the scheduler picking up the new list, not a coincidence) ·
>   the paper entry tick at 00:03Z logged `34 scanned · 28 signal(s) · 0 entered
>   · 28 blocked` — the same all-blocked tape as before the cut, i.e. the
>   down-block still owns the book and no gate moved with the universe.
> - residual-work check (2026-10-27 01:13Z, asked: does any job still idle on
>   the six?). NO. The only scheduled work left was 2 `downBlockShadow` rows
>   recorded BEFORE the cut (APT, TAO): the 01:11Z resolver settled both
>   (`time` marks, −0.48R / −0.19R) and **0 unsettled rows on the six remain**.
>   Also verified empty/inert: both books have no open position and no pending
>   intent on them; the live analytics backfill queue is 0 rows (all 82 closed
>   live rows already carry mfeR/volRatioAtEntry/fundingCostUsd); no new
>   `strategySignals` row for any of the six after the 23:48Z pre-deploy tick
>   (they read the 40-pair 23:45Z snapshot — that is the expected last print).
>   Every per-pair job derives its list at runtime (LAYER1_PAIRS for Layer 1 /
>   the advisors / the retired short book; the newest `layer1Ticks` doc for the
>   paper and live entry scans), and the exit/r-lock/reconcile jobs are driven
>   by rows, not a coin list. Left in place as INERT history — not deleted:
>   `cooldowns` keys, `paperAccount.pairs` (a creation-time snapshot nothing
>   reads), the h4/nvct/d1 shadow-cache rows (frozen at the cut, pruned by
>   retention) and `shortEntryState` rows of the retired short book.

---

## 2026-10-21 — TEN PUMP/VIRTUAL-TWINS ADDED (30 → 40 pairs)

**Request.** "Add 10 new coins that have the same chart movement characteristics
just like PUMP and VIRTUAL … as long as it can be traded for 30x leverage."

**Method.**
1. Pulled MEXC's authoritative contract list (`/api/v1/contract/detail`, 1,198
   contracts) and its 24h ticker, keeping only USDT perps that are `state=0`,
   not hidden, not pre-market, and **`maxLeverage ≥ 30`** — 397 contracts.
2. Excluded everything already tracked and every tokenized stock/metal/ETF perp
   (`*STOCK`, XAU/XAUT/SILVER/USOIL, …). The non-crypto bloc stays out for the
   reason measured on 2026-09-26 (UBI shifted, median 0.076/bucket; see
   `PAPER_WEEKLY_2026_W39.md` §7) — the request allowed stocks, the prior
   measurement argues against re-adding them.
3. Took the 60 most liquid survivors and pulled 500 closed 15m bars each from
   MEXC (`/api/v1/contract/kline/{symbol}?interval=Min15`, ≈5 days), plus the
   same for PUMP (`PUMPFUN_USDT`) and VIRTUAL (`VIRTUAL_USDT`) as references.
4. Scored each survivor on the three characteristics that describe *how* a coin
   moves, not what it is:
   - **ATR%(14)/close** — how far a bar travels.
   - **ER10** (Kaufman efficiency ratio, mean over the window) — how much of that
     travel is directional instead of chop, i.e. trend persistence.
   - **tail** — mean of the worst 5% of |15m returns| ÷ median |return|: the
     "pumpy" jump signature.
   - plus **15m log-return correlation** to PUMP and VIRTUAL, as a cross-check
     that the pair co-moves with the two reference books.
5. Required ≥ $7M 24h flow (the live row has no spread/slippage guard armed — see
   the second section — so thin contracts would be a real fill problem), and
   excluded anything on the live blocklist (`ENA`).

**Reference band.**

| Reference | ATR% | ER10 | tail |
|---|---|---|---|
| PUMP | 0.961 | 0.338 | 7.08 |
| VIRTUAL | 0.493 | 0.312 | 5.66 |
| **band used** | 0.49–0.96 | 0.30–0.35 | 5.2–6.9 |

**Added (all 30x-capable with headroom).**

| Coin | MEXC symbol | maxLev | 24h amount | ATR% | ER10 | tail | corr PUMP | corr VIRTUAL |
|---|---|---|---|---|---|---|---|---|
| NEAR | `NEAR_USDT` | 200x | $213.3M | 0.885 | 0.318 | 5.54 | 0.62 | 0.80 |
| QNT | `QNT_USDT` | 200x | $73.0M | 0.795 | 0.307 | 5.24 | 0.58 | 0.72 |
| UNI | `UNI_USDT` | 200x | $21.6M | 0.641 | 0.318 | 5.65 | 0.66 | 0.82 |
| HBAR | `HBAR_USDT` | 200x | $21.2M | 0.590 | 0.318 | 6.13 | 0.56 | 0.75 |
| MUU | `MUU_USDT` | 50x | $12.8M | 0.790 | 0.339 | 6.73 | 0.43 | 0.55 |
| FIL | `FILECOIN_USDT` | 50x | $10.5M | 0.718 | 0.316 | 5.28 | 0.53 | 0.75 |
| DASH | `DASH_USDT` | 100x | $9.8M | 0.539 | 0.330 | 5.62 | 0.62 | 0.83 |
| FET | `FET_USDT` | 200x | $9.0M | 0.700 | 0.314 | 5.53 | 0.67 | 0.86 |
| LIT | `LIT_USDT` | 100x | $7.1M | 0.834 | 0.347 | 6.37 | 0.55 | 0.66 |
| PENGU | `PENGU_USDT` | 125x | $7.1M | 0.582 | 0.296 | 6.11 | 0.63 | 0.83 |

**Symbol notes.** FIL is the only new alias: MEXC lists Filecoin as
`FILECOIN_USDT` (verified in the contract list), so `MEXC_SYMBOL_ALIASES` gained
`FIL → FILECOIN_USDT`. The other nine resolve as `${coin}_USDT` and were each
confirmed present in the contract list with `state=0`.

**Coins considered and rejected.** ENA (live blocklist), PEPE (−0-$0 record,
removed 09-03), OP (−1.39R/6, removed 09-03), AERO/USELESS/KAS/EIGEN/ETHFI/ALGO
(< $5M 24h — would be the first fills to suffer, since the live row has no
slippage cap), and the tokenized-stock perps (see step 2).

**Cost.** Layer 1 now scans 40 pairs instead of 30 (+33% kline fetches per 15m
tick; the scan is batched, so this is I/O growth, not a new cadence), and the
4H/1H advisor ticks cover the same extra ten. `SEP11_25_SNAPSHOT` is deliberately
untouched — era labs keep their frozen 25-pair universe and no parity anchor
moves.

**Shipped state:** armed. New pairs are scannable the moment the backend is
pushed; the frontend pair picker reads the same constant.

> ## VERIFICATION — universe character match
> - date / harness / window / universe: 2026-10-21 · ad-hoc MEXC probe
>   (`/api/v1/contract/detail` + `/api/v1/contract/ticker` + 500 closed 15m bars
>   per symbol, 2026-10-16 → 10-21) · 397 contracts clearing `maxLeverage ≥ 30`,
>   60 most liquid screened.
> - parity anchors: PUMP 0.961/0.338/7.08 and VIRTUAL 0.493/0.312/5.66
>   (ATR%/ER10/tail) reproduced from the same kline source as every candidate —
>   all ten additions land inside that band: ATR% 0.539–0.885, ER10 0.296–0.347,
>   tail 5.24–6.73.
> - promotion bar: n/a — this is a universe/character selection, not a strategy
>   variant; no P&L claim is made for the new pairs.
> - autopsy: the excluded set (blocklisted, previously removed for negative R,
>   or < $5M flow) is listed above with its reason; nothing was dropped silently.
> - shipped state: armed (`src/lib/tracked-pairs.ts`, LAYER1_PAIRS 30 → 40,
>   alias FIL → FILECOIN_USDT).
> - checks: `tsc --noEmit` clean · `vitest run` 1,265 passing **after** this
>   change (91 files, 12:19Z) · deployed Layer 1 run on the new universe:
>   `{"pairs":40,"errors":0,"status":"ok"}` in 14.2s, all ten new pairs
>   returning fresh metrics (FIL through the `FILECOIN_USDT` alias).

---

## 2026-10-21 — STALE / LATE-SIGNAL AUDIT (live book, 138 trades)

**Question.** Will the live engine enter on a stale or late signal while the
book is open?

**What the code does.**
1. The entry signal is computed from the **last CLOSED 15m bar**
   (`resolveSignalBarTime` = that bar's `closeTime`), never the in-progress one.
2. `live-entry` runs at :03/:18/:33/:48 — 3 minutes after each 15m boundary — and
   reads a fresh Layer 1 snapshot, so the newest closed bar is normally 3 minutes
   old at decision time.
3. **Metrics freshness:** every pair metric older than
   `STALE_METRICS_MAX_AGE_MS` (8 min) is dropped; if *no* pair survives, the tick
   returns `stale-metrics` and opens nothing (`audit fix 2026-09-11`).
4. **Late/expensive fills:** `entryGuardBlock` compares the live ticker price with
   the signal bar's close and refuses the entry past `maxEntrySlippageBps`, and
   separately refuses wide spreads past `maxSpreadPct`.
5. **Chase guard** (optional): anchors the first signal price per pair and
   refuses a later entry that has drifted more than `maxSignalDriftPct`, and
   drops anchors older than `signalMaxAgeMin`.

**What the live row actually has armed** (`strategyConfig` live):

| Knob | Value | Effect today |
|---|---|---|
| `maxEntrySlippageBps` | **null** | slippage-vs-bar-close guard **off** |
| `maxSpreadPct` | **null** | spread guard **off** |
| `chaseGuardEnabled` | **false** | drift anchor **off** (0.5% unused) |
| `signalMaxAgeMin` | 120 | only prunes anchors; not an entry gate |

So the *only* anti-staleness defences live and armed are the closed-bar rule, the
3-minute cadence, and the 8-minute metrics freshness gate.

**Measured on the real book** (`liveEngine:getLiveTradesRaw`, 138 rows):

| bar close → fill | value |
|---|---|
| p50 | 3.0 min |
| p90 | 3.1 min |
| p99 | 3.1 min |
| max | 3.1 min |
| fills on a bar > 18 min old | **0 / 138** |

Every entry so far is the intended 3-minute post-close execution; the book has
never taken a late-bar entry. (Closed subset: 137 trades, −31.48R, −0.230 R/t,
32% WR — that is a strategy-quality number, not a lateness artifact: there is no
lateness to explain it.) The open position at audit time is AVAX, filled 3.0 min
after its bar close, held 5.5h.

**Residual risk (not observed, but possible).** If the `live-entry` cron is
delayed while Layer 1 keeps refreshing (so metrics stay < 8 min old), the engine
will still trade the previous bar: with both `maxEntrySlippageBps` and
`maxSpreadPct` null, nothing rejects a fill that has run away from that bar's
close. The gates that *are* armed fail open on missing input by design
(advisor/session/coin-priority snapshots), so a stalled gate can never black the
book out — the same design choice that makes staleness invisible in the P&L.

**Recommendation (not applied — it is a risk-parameter change).** Arm
`maxEntrySlippageBps` (e.g. 15–25 bps) and `maxSpreadPct` on the live row before
the ten new pairs season; both are already implemented and unit-tested, and both
are currently dead code on the live path.

> ## VERIFICATION — late-signal behaviour
> - date / harness / window / universe: 2026-10-21 · live ledger read via
>   `liveEngine:getLiveTradesRaw` (138 live rows, all time) + `strategyEngine:getConfig`
>   for the armed knobs + source review of `liveBrokerRuntime.liveEntryTick`.
> - parity anchors: the 3-minute lag is exactly the cron offset (:03/:18/:33/:48
>   vs the 15m boundary) — measured p50 3.0 min, p99 3.1 min, consistent with the
>   scheduler rather than with per-trade luck.
> - promotion bar: n/a — audit only, no engine change shipped.
> - autopsy: 0/138 entries older than 18 min; the only unguarded path is a
>   delayed tick with fresh metrics, which has not occurred in this ledger.
> - shipped state: logged-only (no code change); the recommended gate arming is
>   left to the operator because it changes trade admission.
> - checks: `tsc --noEmit` clean · `vitest run` 1,265 passing at audit time.

---

## 2026-10-21 — SCAN / ENTRY DELAY AUDIT (40 pairs, paper + live)

**Question.** Can both books scan every tracked coin and enter every qualifying
signal without delays, now that the universe is 40 pairs? ("Every single coin.")

**The grid** (`src/convex/crons.ts`):

| job | schedule | scope |
|---|---|---|
| `layer1-market-data` | `0,15,30,45 * * * *` | all 40 pairs → metrics |
| `layer2-strategy` (paper entries) | `3,18,33,48 * * * *` | all 40 pairs |
| `live-entry` | `3,18,33,48 * * * *` | all non-`avoid` pairs |
| `layer2-exit-tick` | every 5 min (`:02,:07,…`) | open paper trades |
| `live-exit` | `3,18,33,48 * * * *` | open live trades (bracket backstop) |
| `live-rlock-tick` | every 5 min | live trailing locks |

**Measured cron punctuality** (heartbeat `lastRunAt`, 12:30–12:48Z): Layer 1
12:30:21 (21s past the minute), paper 12:33:05 (5s), live 12:33:02 (2s), live
exit 12:33:29 (29s), r-lock 12:32:46. The scheduler runs the grid; nothing is
minutes late.

**Paper — full coverage, no lateness.**
`layer2-strategy` reported `40 scanned · 23 signal(s) · 0 entered · 23 blocked`
for the 12:33 tick, with all 23 rejection rows written in the same second
(12:33:05). Signal-bar→fill lag over the last 198 closed layer2 trades:
p50 3.1 min, p90 3.1, p99 3.1, max 3.2 — zero trades older than 18 minutes.
Paper reads bars from the server-side kline cache, so its scan does not depend
on MEXC latency.

**Live — the 40-pair expansion exposed a silent tick kill.**
The live ledger (138 trades, pre-expansion) shows the same 3-minute behaviour
(p50 3.0, p99 3.1, max 3.1 min). But after the universe grew to 40 pairs:

- **12:33:02 tick**: heartbeat fired, `lastScanAt` stayed at the previous tick
  (12:18:02), `scanLockUntil` was back to 0 (the lease was released), and
  `totalEntryErrors` was unchanged — the action died before its summary write.
- **12:48:02 tick**: identical (runs 2924 → 2925, no summary for 3.6+ min).

**Root cause: the bot was STOPPED, not crashed.** `liveAccount.enabled` reads
`false`, and the stopped branch of `liveEntryTick` returns before any scan and
wrote **nothing** — no `lastScanAt`, no summary. That is why 12:33/12:48/13:03
left the page showing the last armed scan (12:18, "27 scanned"). The engine has
no automatic disarm path: `enabled:false` is set only by the Live page's Stop
control (or account creation), so this was an operator stop (the same stop the
reset-card instructions asked for), not a failure. Verified by reading the
account doc and by the absence of any deployment-log error while the stream was
open across a tick.

**A real throttling risk was found anyway (and hardened).** Replaying the live
tick's I/O — 40 pairs × (400 15m bars + 40 5m bars + contract detail) at the
tick's 6-way concurrency — hit MEXC's limiter: **34/40 pairs succeeded, 6 failed
with `MEXC Requests are too frequent`** (wall 9.4 s, per-pair p50 488 ms). The
normal pass used a bare `Promise.all` (the capped dry scan already isolated per
pair), so under a live throttle one pair would have aborted the whole tick.
Paper is immune today because it reads cached bars.

**Fixed and deployed.**

1. `live-entry` normal pass → `Promise.allSettled` with a per-pair catch that
   appends an `ERROR <message>` result and counts/logs the failure (deployed
   12:41:36Z).
2. A top-level `catch` around the entry tick that writes `TICK FAILED — <message>`
   into `lastScanResult` before rethrowing, so any future abort is visible in
   the Live page diagnostics (deployed 12:52:01Z).
3. The stopped branch now writes `BOT STOPPED — no entry scan` + `lastScanAt`,
   so a paused bot can never again look like a dead or stale tick (deployed
   13:13:50Z).

**Still open.**
- The throttling headroom itself: 40 pairs × 2 kline requests per 15-minute live
  tick with no kline cache (paper has one). Options: stagger batches, cache
  closed 15m bars like paper, or trim the bar count.
- While the bot is stopped there is no live scan at all — by design. Paper keeps
  scanning all 40 pairs and recording the evidence the live book ranks on.

**Missed-signal accounting.** While a tick dies, no pair is evaluated for that
slot — a full 15-minute cycle of signals is lost, and the position cap is not
what blocks it. Once a tick survives, the cap (currently 1/10 used) admits up
to 10 concurrent live positions; signals beyond that are skipped by design, not
queued.

> ## VERIFICATION — scan/entry delay audit
> - date / harness / window / universe: 2026-10-21 · live deployment reads
>   (`heartbeat:list`, `liveEngine:getLiveAccount`, `strategyEngine:getRecentSignals`,
>   `paperTrading:getLayer2ClosedSince`) + an offline MEXC replay at the tick's
>   6-way concurrency · 40 pairs.
> - parity anchors: paper summary `40 scanned · 23 signals` reproduces the 23
>   rejection rows written at 12:33:05; live lag p50 3.0 min matches the
>   :03/:18/:33/:48 cron offset exactly.
> - promotion bar: n/a — audit plus three robustness fixes, no strategy change.
> - autopsy: ticks 12:33/12:48/13:03 wrote no summary and raised no error in
>   the deployment log because `liveAccount.enabled` was false — the stopped
>   branch was silent by construction. Separately, the offline replay failed
>   6/40 pairs with MEXC throttling, which the pre-fix bare `Promise.all` would
>   have turned into a whole-tick abort; that path is now isolated per pair.
> - shipped state: armed (per-pair isolation, visible tick failure, visible
>   pause), deployed 12:41:36Z · 12:52:01Z · 13:13:50Z.
> - checks: `tsc --noEmit` clean · `vitest run` 1,265 passing · live-entry mock
>   suite 14/14 passing.
