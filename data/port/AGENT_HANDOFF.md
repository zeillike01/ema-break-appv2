# Handoff — porting this project

The paste-ready prompt is at the bottom. Everything above it is the detail behind it.

## Two different jobs

**A. New branch of this repo** — nothing to import. The code and `data/port` are already
here; only the kline cache needs restoring: `cp -r data/port/klines/. data/klines/`

**B. New repo + new Convex deployment + new MEXC key** — the full port. Four things are
pinned to the old infrastructure and must be repointed by hand:

| what | where | why it breaks |
|---|---|---|
| deployment URL | `src/main.tsx:94` (`new ConvexReactClient("https://tacit-cow-15.convex.cloud")`) | the app talks to the old backend |
| lab defaults | `src/lib/run-trade-mining.ts`, `run-bar-cap-lab.ts`, … | override with `MINING_CONVEX_URL` / `CONVEX_URL` instead of editing each |
| deploy guard | `.github/workflows/deploy-convex.yml` | it errors unless `CONVEX_DEPLOY_KEY` targets `tacit-cow-15` |
| exporter | `data/port/export-port.py` (`DEPLOYMENT`) | re-exporting would read the old deployment |

## New deployment + new MEXC key

- **Deploy key:** generate one on the NEW deployment (Settings → Deploy keys, `deployment:deploy`)
  and use that as `CONVEX_DEPLOY_KEY`. The workflow's guard compares the key's target to the
  literal `tacit-cow-15`; update it or deploy by hand with `npx convex deploy --yes`.
- **MEXC:** create a separate API key for this project. If the existing key is IP-restricted,
  the new deployment's egress IPs are different, so the key will authenticate-fail until it is
  either unrestricted or whitelisted for the new IPs. Validate with the **Test connection**
  button (`liveBroker.probeLiveConnection`) and read `lastProbeOk` / `lastProbeDetail`.
- **Order of operations:** restore history and verify it *before* adding MEXC keys. A restored
  ledger plus live keys is the one combination that can trade without you asking for it.

## Restore checklist

1. `bun install` — CI runs `bun install --frozen-lockfile`. Do not upgrade dependencies to restore.
2. `cp -r data/port/klines/. data/klines/`
3. Import the ledgers into the new deployment: `liveTrades` ← `trades/live.json` (141 closed
   rows), `paperTrades` ← `trades/paper.json` (468 closed rows). Convert the arrays to JSONL for
   `npx convex import --table <table> --format jsonLines`. If the importer rejects system fields,
   drop `_id` / `_creationTime` — ids are local to a deployment anyway.
4. Copy `config/paper.json` into the new `strategyConfig` row. The paper row is the source of the
   gate values; the live view overlays it at read time. A fresh deployment has no row, so
   `getConfig` would fall back to shipped defaults that may not match what the book ran.
5. Set the deployment environment (table below).
6. Deploy: `CONVEX_DEPLOY_KEY=… npx convex deploy --yes`
7. Add `MEXC_API_KEY` / `MEXC_API_SECRET`, run Test connection, confirm `lastProbeOk: true`.
8. Verify: `bun tsc -b --noEmit`, `bun run test`, then confirm cron heartbeats appear.

## Header stats after an import

`liveStats` and `bookStats` are LIFETIME aggregate documents maintained on each close, not
derived views. They do not come with the ledger. Both self-heal: `getLiveClosedStats` scans the
closed book while the `liveStats` doc is missing, and paper rebuilds `bookStats` from the ledger
when absent. Still, compare the header against `state/book.json → liveClosedStats` and against
`manifest.json` counts before trusting it, and let one real close write the doc.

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

- **Never push `main`.** `deploy-convex.yml` deploys the backend on every main push. Work on a
  branch and open a PR; CI (`ci.yml`) runs typecheck + tests there.
- **No secrets in the repo.** `.env.local` / `.env.deploy` are ignored — keep them that way.
  The new MEXC key goes into the deployment environment, never into a file.
- **No interactive Convex login in a cloud sandbox.** Use the deploy key and
  `npx convex deploy --yes`.
- **This bundle is real trading data** (order ids, prices, PnL). Keep the repo private.
- **Keep the live book disarmed** (`liveAccount.enabled === false`) until you deliberately arm it.

## Known gaps

- Signals reach back only to 2026-10-20 (deployment retention).
- Paper history starts 2026-10-13, live history 2026-09-19.
- `liveLedgerArchive` (rows purged before 2026-09-12) is not included.
- `data/port/klines` is a copy; the working cache at `data/klines` stays gitignored.

---

## Prompt to paste

```
Port this project to a brand-new repo, a brand-new Convex deployment, and a new MEXC API key.
Read data/port/AGENT_HANDOFF.md first.

- Repoint everything pinned to tacit-cow-15: src/main.tsx, the lab defaults, the deployment-name
  guard in .github/workflows/deploy-convex.yml, and DEPLOYMENT in data/port/export-port.py.
- Restore data/klines from data/port/klines. Import data/port/trades/live.json (141 closed rows)
  and data/port/trades/paper.json (468 closed rows) into the new deployment, and copy
  data/port/config/paper.json into the strategy config row. Check row counts and header stats
  against data/port/manifest.json.
- Set CRONS_ENABLED=1, OPERATOR_EMAILS and FREEBUFF_EMAIL_API_KEY. Leave MEXC keys unset until
  the import is verified, then add the NEW MEXC key (unrestricted, or whitelist the new
  deployment's egress IPs) and confirm with the Test connection probe.
- The live book must stay disarmed. Imported rows are history, not open positions.
- Never push main, never commit env files or keys, and do not run an interactive convex login —
  deploy with the new CONVEX_DEPLOY_KEY and npx convex deploy --yes.
- Finish with bun tsc -b --noEmit and bun run test, and confirm cron heartbeats are being written.
```
