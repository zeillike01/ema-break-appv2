# Port bundle — trading record as of 2026-11-03T13:46:16Z

Snapshot of deployment `https://tacit-cow-15.convex.cloud` so a ported project starts with the history it
would otherwise take two weeks to accumulate. Produced by `export-port.py` using
**public queries only** — no credentials, no account document, no writes.

| path | rows | window (UTC) | what it is |
|---|---|---|---|
| `trades/live.json` | 141 | 2026-10-22T00:48:02Z → 2026-10-31T07:18:02Z | the real-money ledger, every row ever recorded |
| `trades/paper.json` | 468 | 2026-10-13T09:33:05Z → 2026-10-31T12:45:00Z | paper ledger, current table + the Oct-24 scratch dump (pruned rows restored, deduped by `_id`) |
| `trades/open-live.json` | 0 | — | positions open at export time (`[]` = flat) |
| `config/paper.json` | — | — | resolved paper config |
| `config/live.json` | — | — | resolved live config (paper gates overlaid with live session-breaker/priority fields) |
| `state/book.json` | — | — | breaker, session breaker, coin priority, strategy states, live closed stats, breaker transition log |
| `state/down-block.json` | — | — | DOWN-block forward test: settled record, monitor, open tail |
| `state/down-block-raw.jsonl` | 941 | 2026-10-25 → 10-28 | raw veto-capture rows from the scratch dump |
| `signals.jsonl.gz` | 51244 | since 2026-10-20T13:46:16Z | every `strategySignals` row, one JSON object per line |
| `klines/` | 120 files | 15m / 1h / 4h per pair | local columnar kline cache (warmup bars for labs) |

## Restoring

```bash
cp -r data/port/klines/. data/klines/     # seed the lab cache
```

Trades import straight into `liveTrades` / `paperTrades`; `config/*.json` are read-time
overlays, so the paper gates are the ones to copy first. Signals are gzipped JSONL
(`zcat signals.jsonl.gz | head -1`).

## Known edges

- Signals older than 2026-10-20T13:46:16Z were never retained (the page walk stops at 14 days).
- Paper history starts 2026-10-13T09:33:05Z — anything pruned before that dump is gone.
- `liveLedgerArchive` (rows purged before 2026-09-12) is not in this bundle.
- The kline cache is regenerable with `bun run cache:seed`, but is included so a fresh
  checkout can run labs with no network.
- No API keys, no `.env`, no `liveAccount` document (balance/owner fields deliberately excluded).
