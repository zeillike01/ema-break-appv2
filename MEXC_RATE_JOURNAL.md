# MEXC RATE LIMITS — what the ceiling actually is, and does 40 pairs exceed it?

2026-10-21. Question: how much can each MEXC call take, does the 40-pair
universe exceed it, and what is the fix that keeps every pair scanned with no
delay?

## 1. The documented limits

Futures (`contract.mexc.com`) are documented **per endpoint**, as calls per
two seconds:

| endpoint | documented | equivalent |
|---|---:|---:|
| `GET /api/v1/contract/kline/{symbol}` | 20 calls / 2s | 10/s |
| `GET /api/v1/contract/ticker` | 10 calls / 2s | 5/s |
| `GET /api/v1/contract/depth/{symbol}` | 10 calls / 2s | 5/s |
| `GET /api/v1/contract/detail` | 10 calls / 2s | 5/s |
| `GET /api/v1/contract/deals/{symbol}` | 10 calls / 2s | 5/s |

Error: code **510 — "Requests are too frequent, please try again later."**
(<https://www.mexc.com/api-docs/futures/error-code>, endpoint pages under
<https://www.mexc.com/api-docs/futures/market-endpoints/>).

Spot (`api.mexc.com`) is a different model: a shared **300 IP weight per 10s**
(≈30 weight/s) pool, where klines weigh 1, depth 3, 24h ticker 25; exceeding it
returns HTTP 429 (<https://www.mexc.com/api-docs/spot-v3/introduction>).

On paper, 40 pairs do **not** exceed any single futures endpoint: a live tick's
worst case is 40 kline + 23 × (5m kline + detail + depth) = **109 calls**, i.e.
63 kline over ~15s ≈ 4/s against a 10/s allowance.

## 2. What the API actually does (measured, 2026-10-21)

Three probes against the live endpoint (read-only market data, same request
shapes the tick uses; `tmp/probe-rate.ts`):

| probe | shape | wall | rate | result |
|---|---|---:|---:|---|
| A | 40 × 15m kline, current 6-way concurrency | 1.0s | **39.8 req/s** | **26 ok · 14 refused (510)** |
| B | same 40, 3-way + 120ms stagger | 3.5s | **11.5 req/s** | **40 ok · 0 refused** |
| C | full tick (40 + 23×3), 6-way | 3.1s | 35.7 req/s | **44 ok · 65 refused** |

So the binding limit is **not** the per-endpoint table — it is an **aggregate
burst budget per IP** with a bucket of roughly 20-26 requests that refills at
somewhere between 11.5/s (proven clean) and ~40/s (proven refused). Six workers
at 130ms latency each dispatch ~7.7 req/s apiece, so the tick's 6-way loop was
issuing ~40 req/s and burning the bucket in the first second; the pairs that
arrived after it was empty were refused. Those refusals are expensive: a
refused pair loses its whole 15-minute slot.

## 3. The fix shipped: one pacer in front of every MEXC read

`src/lib/mexc/rate-gate.ts` — a module-level governor with **max 4 in flight**
and **dispatches spaced 125ms** (≈8 req/s), called by every futures and spot
fetch in `mexcFetchers.ts` plus `contract-meta.ts` (which previously bypassed
`fetchJsonRetry` entirely). Requests **queue** instead of failing, and a
throwing request releases its slot (unit-tested). Private/order endpoints are
deliberately **not** paced: execution must never wait behind market data.

Full live-tick replay through the shipped gate (`tmp/probe-paced.ts`), worst
case = all 40 pairs signal:

```
109 requests · 16.7s · 6.5 req/s · ok 109 · FAIL 0
latency p50 639ms (queued) · max 4149ms
```

A 17-second scan inside a 15-minute slot is not a trading delay: the bar is
already ~3 minutes old by the :03 cron offset, and fills still land within
seconds of each pair's evaluation. What it removes is the failure mode where
the last pairs in the batch were refused and silently skipped the slot.

Paper is unaffected: it reads Layer 1's cached bars and makes **zero** MEXC
calls in its own tick. Layer 1's 240-request scan is now paced too (~37s at
8/s, still finishing well before the :03 paper tick).

> ## VERIFICATION — MEXC rate ceiling + pacing
> - date / harness / window / universe: 2026-10-21 · live public MEXC futures
>   endpoint · `tmp/probe-rate.ts` (3 phases) and `tmp/probe-paced.ts` (shipped
>   pacer) · 40 tracked pairs.
> - parity anchors: documented per-endpoint limits reproduced as *non-binding* —
>   probe A ran 63 kline calls in ~1s (≈4× the documented 10/s only if measured
>   per endpoint) and was refused; probe B at 11.5/s aggregate was clean.
> - promotion bar: n/a — infrastructure audit, no strategy change.
> - autopsy: 14/40 refusals at 6-way concurrency, all code 510, all on the
>   kline endpoint, none after pacing. Pre-fix, `Promise.all` turned a refusal
>   into a whole-tick abort; the 2026-10-21 `allSettled` change isolated it to
>   one pair, and this change removes the refusal itself.
> - shipped state: **deployed** 2026-10-21 21:42:52Z to `tacit-cow-15`
>   (`bunx convex deploy`, exit 0, "Schema validation complete", 14:42 slot),
>   source commit `28d9baf4`; pacer armed at 4 in flight / 125ms. First ticks on
>   the deployed build: live 21:48:02Z (`BOT STOPPED — no entry scan`), paper
>   21:48:10Z (`40 scanned · 25 signal(s) · 0 entered · 25 blocked`).
> - checks: `tsc -b --noEmit` clean · **1267/1267 tests** (92 files, includes
>   the new `mexc-pacer` tests) · deploy exit 0 with schema validation · post-
>   deploy cron ticks wrote their summaries as expected.
> - not proven on the deployment: the paced path itself has not executed live,
>   because `liveAccount.enabled = false` (stopped by the user) and paper reads
>   cache only. The first armed live tick is the final proof; the offline replay
>   above (109/109, 0 refusals) is what stands in for it until then.
