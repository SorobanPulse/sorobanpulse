# SorobanPulse SOW 1: sprint acceptance report

Date: 2026-12-14 · Network: Stellar testnet · Source of truth: the SorobanPulse SOW 1 document

**Status.** The code for all three deliverables is complete and tested. On 2026-12-14 the live testnet runs were made against the public x402 facilitator (`https://x402.org/facilitator`): the day-5 gate, the 50-payment manifest and the live demo all passed. Three items remain, and each needs the project owner:

- the npm publish (needs an npm login and the `@sorobanpulse` scope);
- the public repository (the code is in a local git repository, not pushed);
- the demo recording (needs a person).

## Evidence against section 6.1

### Deliverable 1: Open-source payment-evidence core

| SOW evidence | Status | Where |
| --- | --- | --- |
| Published package (repository and npm) | Built and pack-verified (18 files: `dist`, README, LICENSE, package.json). **npm publish pending.** | `packages/evidence-core`, `test/pack.test.ts` |
| Checkpoint logs | Read-only live re-ingest of the day-1 classic payment from the public RPC: 58 windows, 1 transfer inserted, checkpoint at ledger 6241008. A new testnet payment made by the opt-in write test was ingested with its memo and fee payer ([tx f65c623c…](https://stellar.expert/explorer/testnet/tx/f65c623cbfd80504418999fee9980645b639081ffca0add791487fca5109cf39)). | `docs/evidence/d1-live-reingest-2026-12-14.json` |
| Gap-record test output | `RETENTION_EXCEEDED` on start and on resume, `RPC_RANGE_REJECTED`, idempotent gaps, resume without duplicates. | `docs/evidence/test-results.txt` |

### Deliverable 2: Merchant instrumentation and reconciliation

| SOW evidence | Status | Where |
| --- | --- | --- |
| Day-5 gate: one real x402 payment recorded end to end | **Passed.** Settled by the public facilitator, ingested from closed ledgers and `MATCHED` ([tx e96c1c44…](https://stellar.expert/explorer/testnet/tx/e96c1c44bcd7acbb2d9239ae91d22ab93f8593765fbb32f8ff46539a1e7940ff)). The fee payer is the facilitator's signer. | `docs/evidence/day5-gate.json` |
| Manifest-versus-ledger match report with stellar.expert links | **50 of 50 `MATCHED`**, 0 mismatch, 0 missing: 50 real payments, two merchants, two endpoints, 0.74 USDC in total, each row linked to stellar.expert. An earlier run gave 49 matched and 1 missing: the facilitator's submission of one payment was refused by the network (`txInsufficientFee`), the payer was not charged, and the row is reported as unsettled with that error. Both runs are kept. | `docs/evidence/d2-manifest-report.json`, `docs/evidence/d2-manifest.json`; first run: `d2-manifest-report-run1.json`, `d2-manifest-run1.json` |
| Replay run logs | 2,000 events across two merchants. Four runs: two orders, a crash after 1,000 steps followed by a restart, and a second full pass on the same database. `identicalTotals: true`. | `docs/evidence/d2-replay-log.json` |

### Deliverable 3: Paid-but-rejected detector, dashboard and evidence pack

| SOW evidence | Status | Where |
| --- | --- | --- |
| Detector output on seeded paid-but-rejected cases | All 7 statuses for both merchants match the fixture's ground truth exactly. One item was resolved as a refund through the dashboard with its source error kept. A replay afterwards left the totals identical and the resolution kept. | `docs/evidence/d3-demo.json` (`npm run demo`) |
| CSV sample | 261 rows. Includes settlement time (ledger close) and integer amounts; formula cells are neutralized. | `docs/evidence/d3-csv-sample.csv` |
| Live demo on testnet | **Passed.** Three real payments; the `/report` handler failed after settlement and the request was flagged `PAID_BUT_REJECTED` with its source error (`handler_failed (HTTP 500)`). It was resolved as a refund through the dashboard's form route (submitted by a script, not by a person clicking), and a replay of the same ledgers inserted 0 new transfers and left the totals identical. Dashboard pages before and after the resolution are saved. | `docs/evidence/d3-live-demo.json`, `d3-live-dashboard-before.html`, `d3-live-dashboard-after.html` |
| Recorded demo | **Pending.** Needs a person to record `npm run demo:live` (testnet) or `npm run demo` (offline). | — |

## Test results

| Command | Result |
| --- | --- |
| `npm test` | 131 tests: 129 pass, 0 fail, 2 skipped (live, opt-in) |
| `npm run typecheck` | clean |
| `npm run lint` | clean (`--noUnusedLocals --noUnusedParameters`) |
| `LIVE=1 … live.test.ts` (read-only) | pass, 2026-12-14, about 228 s |
| `npm run demo -- --no-serve` | PASS |
| `npm run replay` | `identicalTotals: true` |
| `LIVE_WRITE=1 … live.test.ts` (testnet write) | pass, 2026-12-14 |
| `npm run gate:day5` (testnet) | `MATCHED`, exit 0 |
| `npm run manifest:live` (testnet) | 50/50 matched, exit 0 (first run 49/50, exit 1) |
| `npm run demo:live` (testnet) | exit 0, replay identical |

Scenario coverage is planned in two files:

- `docs/sow1-w1-test-scenarios.md` covers week 1.
- `docs/sow1-w2-4-test-scenarios.{md,json}` covers weeks 2–4 with 47 scenarios across happy paths, edge cases, errors, empty states, concurrency, accessibility, security and performance. The coverage validator reported 0 fail, 0 warn.

## Remaining actions (need the project owner)

```bash
npm login                                             # the owner's npm account, with the @sorobanpulse scope
npm publish -w @sorobanpulse/evidence-core --access public
```

Push the local git repository to a public host, add its URL to `package.json` (`repository`), and record the demo.

## What the live runs found

- **Address-v2 credentials.** The x402 client and the public facilitator sign with protocol 30 `sorobanCredentialsAddressV2`. The first live settlement showed that the auth nonce was not being read from these. It is fixed in `packages/evidence-core/src/transfer.ts`, with the real settlement envelope kept as a test fixture (scenario E11). Payments captured before the fix have a `NULL` nonce and are matched by transaction hash.
- **A real settlement failure.** One of 100 manifest payments failed at the facilitator with `txInsufficientFee`. It was captured as `settle_failed` and reported as unsettled, with no on-chain transfer.
- **No faucet step.** `npm run setup:accounts` buys the payer's test USDC on the testnet DEX with Friendbot XLM.
- **Timing.** A payment took about 7 seconds on average from request to settled response. In the two gate runs, the settlement was in the evidence ledger 1 second and 15 seconds after the response.

## Known limits

- **One facilitator tested.** Live settlement has been checked against the public x402.org facilitator only (107 settled payments on 2026-12-14).
- **An undecodable payment payload leaves a stray request.** If a payload's Soroban auth cannot be decoded and it carries no payment identifier, its `verified` event cannot be joined to the settlement. The settlement is still matched by transaction hash, but the `verified` event shows as a separate `NOT_PAID` request. This happened to the payments captured before the address-v2 fix.
- **The public RPC rejects large scans.** It returns `-32001` (processing limit) on 10,000-ledger scans of the USDC contract. Ingestion therefore uses 2,000-ledger windows, and a full retention scan takes about 4 minutes.
- **History is capped at about 7 days** (120,960 ledgers of RPC retention). Older ledgers become a `RETENTION_EXCEEDED` gap. There is no archive backfill yet.
- **Watch limits.** A stream watches at most 5 addresses and 5 contracts.
- **Fee data comes from the transaction.** Fee payer and fee charged are read from the envelope and result. CAP-67 `fee` events are not ingested.
- **Settlement-timeout joins need a single nonce.** The (payer, auth nonce) join only works when the payer has exactly one auth nonce in the transaction. Otherwise the nonce is stored as `NULL` (unknown), and the request stays `SETTLEMENT_UNRESOLVED` until its auth expiration ledger has passed.
- **Retry correlation.** Retries are grouped by payment identifier. Without one, they are grouped by (payer, auth nonce), so a retry that signs a new nonce counts as a new request.
- **`UNCONFIRMED` has no age threshold.** A settlement the merchant saw but the chain never showed stays in the queue until someone resolves it.
- **The dashboard is demo-grade.**
  - Logins: HTTP Basic, one login per merchant, set in config.
  - No TLS: run it behind a TLS proxy.
  - Cross-site protection checks the `Origin` and `Sec-Fetch-Site` headers.
  - Each page load reconciles from scratch. That is fast at SOW 1 scale but needs precomputed results for large merchants.
- **Display assumes 7 decimals.** Dashboard amounts use 7 decimals, as all Stellar classic and SAC assets do. The CSV keeps integer base units.
- **Visible capture extension.** Quote capture uses an x402 resource-server extension, so 402 responses carry an empty `extensions.sorobanpulse` object.

## SOW 2 entry criteria

1. **SOW 1 accepted:**
   - day-5 gate `MATCHED`;
   - 50/50 manifest rows `MATCHED`, with stellar.expert links;
   - replay identical;
   - `@sorobanpulse/evidence-core` published on npm;
   - demo recording delivered.
2. **No changes to past records.** MPP channel states (funding, each commitment, close) are added as new evidence tables next to `transfers` and `merchant_events`. Existing transfer and request semantics stay unchanged.
3. **`@stellar/mpp` works on testnet.** The session intent must be usable, and channel funding and close must show up as RPC-visible SAC transfer events. If not, the agreed fallback is hardening payment-identifier correlation, recorded as a scope change.
4. **Partner data.** Two facilitators or payment gateways have agreed to share consented testnet data or redacted data for the embeds.
5. **Interviews scheduled.** Five facilitator operators and five merchants.

## Open questions

- Who owns the npm scope `@sorobanpulse`, and what repository URL should go in `package.json`?
- Should the request grouping also use a per-HTTP-request id, so an undecodable payload never leaves a stray `NOT_PAID` request?
- Is the empty `extensions.sorobanpulse` key on 402 responses acceptable? The alternative is capturing quotes in the HTTP layer only.
- Which RPC provider should the live runs and the demo use? The public endpoint rate-limits large scans.
