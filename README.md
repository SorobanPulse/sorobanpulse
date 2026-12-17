# SorobanPulse

Merchant revenue reconciliation for x402 payments on Stellar (testnet). Apache-2.0.

x402 tells a merchant that a payment settled, and application logs tell it how the request went. SorobanPulse joins the two to confirmed Stellar transfers. Every request that was paid on-chain but not served becomes an item to refund, deliver or write off.

The project was built under the working name RevRecon. The recorded runs in `docs/evidence/` and the day-1 testnet memo `revrecon-day1` keep that name.

- **`packages/evidence-core`** (`@sorobanpulse/evidence-core`, published separately):
  - closed-ledger ingestion from Stellar RPC `getEvents`;
  - one normalized `Transfer` record;
  - a replay-safe Postgres evidence ledger with checkpoints, `ledger_gaps` and `ingest_issues`.
- **`packages/sorobanpulse`**:
  - capture through the x402 server lifecycle hooks (request, quote, verify, settle, failure, cancel);
  - request-to-transfer reconciliation and a paid-but-rejected detector;
  - a resolve queue, a dashboard with CSV export, and controlled-manifest matching;
  - the 2,000-event replay;
  - the demo merchant and evidence scripts (`demo/`).

## Quick start

Node >= 24.13 and PostgreSQL. Put `DATABASE_URL` in `.env.local` (see `.env.example`).

```bash
npm install
npm test && npm run typecheck && npm run lint
npm run demo        # offline: pay → settle → service fails → flag → resolve → replay, then the dashboard on :4402
```

The full walkthrough, including the testnet steps, is in [docs/setup-guide.md](docs/setup-guide.md). The acceptance report is [docs/sow1-acceptance-report.md](docs/sow1-acceptance-report.md).

## Run the day-5 gate

This makes one real x402 payment on Stellar testnet and follows it to the evidence ledger.

```bash
npm run setup:accounts   # creates and funds testnet merchant, merchant2 and payer keys into .env.local; buys 5 test USDC for the payer
npm run gate:day5        # pays GET /weather, ingests, matches; writes docs/evidence/day5-gate.json
```

Exit code 0 means the settlement was matched against a confirmed transfer.

## Commands

| Command | Network | What it does |
| --- | --- | --- |
| `npm test` | none (2 live tests opt-in) | unit and integration tests against Postgres |
| `npm run demo` | none | offline end-to-end demo with the dashboard |
| `npm run replay` | none | 2,000-event replay runs; writes `docs/evidence/d2-replay-log.json` |
| `npm run setup:accounts` | testnet writes | creates and funds accounts and USDC trustlines, buys 5 test USDC for the payer on the testnet DEX |
| `npm run gate:day5` | testnet payment | one x402 payment end to end |
| `npm run manifest:live` | 50 testnet payments | controlled manifest; writes `docs/evidence/d2-manifest-report.json` |
| `npm run demo:live` | 3 testnet payments | live paid-but-rejected demo |
