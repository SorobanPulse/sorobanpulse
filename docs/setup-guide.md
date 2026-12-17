# SorobanPulse setup guide (SOW 1, Stellar testnet)

This guide takes you from a fresh checkout to the demo. Steps 1–4 run offline against a local Postgres and need no Stellar accounts. Steps 5–7 send real testnet transactions.

## 1. Prerequisites

- Node 24.13 or newer (`node --version`). TypeScript runs natively; there is no build step for the app.
- PostgreSQL 15 (other recent versions should work, but only 15 is tested).
- For steps 5–7: internet access to `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org`, `friendbot.stellar.org` and `x402.org/facilitator`.

## 2. Install and configure

```bash
npm install
createdb sorobanpulse_dev
cp .env.example .env.local
```

Set `DATABASE_URL` in `.env.local`, for example `postgres://localhost:5432/sorobanpulse_dev`. `.env.local` is git-ignored. It will also hold the testnet secret keys from step 5, so never commit or share it.

If your main Postgres needs a password you don't have, run a private no-password cluster instead. With Homebrew:

```bash
/opt/homebrew/opt/postgresql@15/bin/initdb -D .pgdata --auth=trust
/opt/homebrew/opt/postgresql@15/bin/pg_ctl -D .pgdata -o "-p 54329 -k $PWD/.pgdata -c listen_addresses=localhost" -l .pgdata/server.log start
/opt/homebrew/opt/postgresql@15/bin/createdb -h localhost -p 54329 sorobanpulse_dev
# DATABASE_URL=postgres://$USER@localhost:54329/sorobanpulse_dev
```

## 3. Verify

```bash
npm test          # 130 tests; the 2 live-network tests are skipped unless enabled
npm run typecheck
npm run lint
```

Each test file works in its own throwaway Postgres schema (`t_<random>`) and drops it afterwards.

## 4. Offline demo: pay, settle, service fails, detector flags, resolve, replay

```bash
npm run demo
```

The demo:

1. Replays a seeded 2,000-event fixture for two isolated merchants, `acme-weather` and `globex-data`. The fixture contains:
   - paid and delivered requests, including HTTP retries;
   - settlements that landed after the facilitator timed out;
   - upfront settlements whose handler then returned HTTP 500;
   - verify and settle failures;
   - mismatched amounts, double payments and settlements missing from the chain;
   - duplicate deliveries, reordering and delayed ledgers.
2. Prints what the detector flagged for each merchant and checks it against the fixture's ground truth.
3. Resolves one paid-but-rejected request as a `refund` through the dashboard's HTTP endpoint. The source error code is kept.
4. Replays the same 2,000 events again in a different order. The totals must be identical, and the resolution must still be there.
5. Writes `docs/evidence/d3-demo.json` and `docs/evidence/d3-csv-sample.csv`, then keeps the dashboard running at `http://127.0.0.1:4402/`.

The dashboard uses HTTP Basic auth, with one login per merchant. Usernames are the merchant ids. Random passwords are generated for each run and printed at the end of it. Each merchant sees only its own items:

- the open queue, with a resolve form per item;
- settled receipts;
- revenue by endpoint and by payer;
- resolved items and totals by status;
- a CSV export.

Other useful commands:

- `npm run demo -- --no-serve`: run headless. The exit code is 0 only if every check passes.
- `DASHBOARD_PORT=5000 npm run demo`: use a different dashboard port.
- `npm run replay`: run four replays of the fixture (two fresh orders, a crash after 1,000 steps followed by a restart, then a second full pass on the same database). Writes `docs/evidence/d2-replay-log.json` with `identicalTotals` and events per second.

## 5. Testnet accounts (writes to testnet)

```bash
npm run setup:accounts
```

This creates and friendbot-funds three testnet accounts: merchant, merchant2 and payer. It adds a USDC trustline to each and saves their keys to `.env.local` (mode 600).

Running it again reuses the saved keys. It prints only public keys. It also makes sure the payer holds 5 testnet USDC, buying it with Friendbot XLM on the testnet DEX when short; the demo needs about $1. If the DEX has no USDC offer, fund the payer at <https://faucet.circle.com> (choose Stellar testnet) instead.

Optional overrides in `.env.local`: `RPC_URL` (default `https://soroban-testnet.stellar.org`) and `FACILITATOR_URL` (default `https://x402.org/facilitator`).

## 6. Day-5 gate: one real x402 payment end to end

```bash
npm run gate:day5
```

The gate:

1. Starts the demo merchant and pays `GET /weather` ($0.01 USDC) with the payer key through the facilitator.
2. Ingests closed ledgers until the settlement transaction appears.
3. Matches it.
4. Writes `docs/evidence/day5-gate.json`, which contains the tx hash, the stellar.expert link, the captured merchant events, the normalized transfer, the match result and whether the fee payer is a facilitator signer.

Exit code 0 means `MATCHED`.

## 7. Live evidence

- **50-payment manifest** (`npm run manifest:live`). Makes 50 paid requests, alternating between two merchants and between `/weather` ($0.01) and `/report` ($0.02, upfront settlement). About $0.75 USDC in total; `COUNT=10` makes fewer. Writes the manifest to `docs/evidence/d2-manifest.json`, then ingests and writes `docs/evidence/d2-manifest-report.json` with one stellar.expert link per row. Exit code 0 only when every row is `MATCHED`.
- **Live demo** (`npm run demo:live`):
  1. Pays `/weather` and `/report?fail=1` at merchant 1, and `/weather` at merchant 2. The `/report?fail=1` call settles, then the handler returns HTTP 500.
  2. Ingests until the settlements are on chain.
  3. Prints the flagged `PAID_BUT_REJECTED` item.
  4. Serves the dashboard and **waits for you to resolve the item there**.
  5. Re-ingests the same ledgers under a new checkpoint stream. This must insert nothing and leave the totals identical.
  6. Writes `docs/evidence/d3-live-demo.json`.
- **Raw ingestion checks**:
  - `LIVE=1 node --conditions=sorobanpulse-source --env-file=.env.local --test packages/evidence-core/test/live.test.ts` re-ingests the day-1 classic payment. Read-only, about 4 minutes.
  - `LIVE_WRITE=1` with the same command also sends a new XLM payment between two fresh friendbot accounts and checks its amount, memo and fee payer.

## 8. Release the evidence core

```bash
npm pack -w @sorobanpulse/evidence-core --dry-run   # builds dist/, lists the 18 files that ship
npm publish -w @sorobanpulse/evidence-core --access public
```

The tarball holds only `dist/` (JavaScript, type declarations and `schema.sql`), `README.md`, `LICENSE` and `package.json`. `test/pack.test.ts` enforces this.

## Troubleshooting

- **`request exceeded processing limit threshold` (-32001)** from the public RPC. Ingestion already scans in 2,000-ledger windows. Lower `scanWindow` in `ingestOnce`, or use a dedicated RPC provider (`RPC_URL`).
- **A `RETENTION_EXCEEDED` row in `ledger_gaps`.** The checkpoint fell outside the RPC's history window (about 7 days). The gap is recorded, never skipped silently. Backfill from an archive RPC if you need those ledgers.
- **`status: 'locked'` from `ingestOnce`.** Another process is ingesting the same stream. This is safe; let that one finish.
