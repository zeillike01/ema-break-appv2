# Handoff — porting this project

The paste-ready prompt is at the bottom. Everything above it is the detail behind it.

## Two different jobs

**A. New branch of this repo** — nothing to import. The code and `data/port` are already
here; only the kline cache needs restoring: `cp -r data/port/klines/. data/klines/`

**B. New repo / new Convex deployment** — the backend address is hardcoded, so change it
before anything runs:

- `src/main.tsx:94` — `new ConvexReactClient("https://tacit-cow-15.convex.cloud")`
- the labs default to the same URL (`src/lib/run-trade-mining.ts`, `run-bar-cap-lab.ts`, …);
  override with `MINING_CONVEX_URL` / `CONVEX_URL` rather than editing each one.

## Restore checklist

1. `bun install` — CI runs `bun install --frozen-lockfile`. Do not upgrade dependencies to restore.
2. `cp -r data/port/klines/. data/klines/`
3. Import the ledgers into the new deployment: `liveTrades` ← `trades/live.json` (141 rows),
   `paperTrades` ← `trades/paper.json` (468 rows). Convert the arrays to JSONL for
   `npx convex import --table <table> --format jsonLines`. If the importer rejects system
   fields, drop `_id` / `_creationTime` — ids are local to a deployment anyway.
   Verify counts against `manifest.json`.
4. Copy `config/paper.json` into the new `strategyConfig` row. The paper row is the source
   of the gate values; the live view overlays it at read time.
5. Set the deployment environment (table below).
6. Deploy: `CONVEX_DEPLOY_KEY=… npx convex deploy --yes`
7. Verify: `bun tsc -b --noEmit`, `bun run test`, then confirm cron heartbeats appear.

## Environment

| variable | needed for | if missing |
|---|---|---|
| `CRONS_ENABLED=1` | every scheduled job | `crons.ts` registers **nothing** — the app looks alive but never ticks |
| `OPERATOR_EMAILS` | all writes | fail-closed: every guarded write is refused |
| `FREEBUFF_EMAIL_API_KEY` | email OTP login | sign-in is impossible (`auth/emailOtp.ts`) |
| `MEXC_API_KEY` / `MEXC_API_SECRET` | live book only | entry scan reports "SKIPPED — credentials missing" |
| `CONVEX_DEPLOY_KEY` | deploying | deploy fails fast |

`CONVEX_SITE_URL` is supplied by Convex. `VLY_CONVEX_AUTH_ISSUER` defaults to `https://freebuff.com`.

## Guardrails

- **Never push `main`.** `.github/workflows/deploy-convex.yml` deploys the backend on every
  main push. Work on a branch and open a PR; CI (`ci.yml`) runs typecheck + tests there.
- **No secrets in the repo.** `.env.local` / `.env.deploy` are ignored — keep them that way.
- **No interactive Convex login in a cloud sandbox.** Use the deploy key and
  `npx convex deploy --yes`.
- **This bundle is real trading data** (order ids, prices, PnL). Keep the repo private.
- **Keep the live book disarmed** until you deliberately arm it: a restored ledger plus live
  MEXC keys must never start trading on its own.

## Known gaps

- Signals reach back only to 2026-10-20 (deployment retention).
- Paper history starts 2026-10-13, live history 2026-09-19.
- `liveLedgerArchive` (rows purged before 2026-09-12) is not included.
- `data/port/klines` is a copy; the working cache at `data/klines` stays gitignored.

---

## Prompt to paste

```
Port this project to a new repo and Convex deployment. Read data/port/AGENT_HANDOFF.md first.

- Restore data/klines from data/port/klines, import data/port/trades/live.json (141 rows)
  and data/port/trades/paper.json (468 rows) into the new deployment, and copy
  data/port/config/paper.json into the strategy config row. Verify counts against
  data/port/manifest.json.
- Set CRONS_ENABLED=1, OPERATOR_EMAILS and FREEBUFF_EMAIL_API_KEY on the deployment.
  Leave MEXC_API_KEY / MEXC_API_SECRET unset; the live book must stay disarmed.
- Point src/main.tsx and the lab defaults at the new deployment URL.
- Never push main (it auto-deploys the backend), never commit env files or keys, and do not
  run an interactive convex login — deploy with CONVEX_DEPLOY_KEY and npx convex deploy --yes.
- Finish by running bun tsc -b --noEmit and bun run test, and confirm cron heartbeats are
  being written.
```
