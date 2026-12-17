# SorobanPulse SOW 1, weeks 2–4: test scenarios

Scope: SOW 1 D2 (merchant capture of request/quote/verify/settle/failure/cancel, retry correlation through payment identifiers, request-to-transfer joins, controlled manifest, 2,000-event replay, restart, two isolated merchants) and D3 (paid-but-rejected detector, resolve queue, dashboard, CSV, package release). Week 1 is in `sow1-w1-test-scenarios.md`; its deferred X8 is X8 here.

Feature type: **payment**. Validator input: `sow1-w2-4-test-scenarios.json`. Coverage check: `test_scenario_generator.py` on 2026-12-14 found 0 failures and 0 warnings. It raised 1 info item:
- **Cross-platform: not applicable.** Node 24 server and CLI; the dashboard is plain server-rendered HTML with no client script.

Facts these scenarios rely on (checked 2026-12-14 against `@x402/*` 2.33.0 and the public testnet RPC):
- Stellar `exact` supports two payment flows: `authorization` (default: verify, run the handler, settle after) and `upfront` (settle before the handler). With `upfront`, a handler failure after settlement is a real paid-but-rejected case; the server fires `onVerifiedPaymentCanceled` with `reason: handler_failed`.
- The client signs only a Soroban auth entry (payer address, nonce, signature expiration ledger); the facilitator rebuilds and submits the transaction. The tx hash is unknown until settle returns, but the (payer, nonce) pair is in both the payment payload and the on-chain envelope. That pair is the exact join for a settle that timed out (x402 issue #1062).
- A signed auth entry can land on chain until its expiration ledger. A payment with no transfer is "not paid" only once ingestion has scanned past that ledger; before that it is unresolved.
- `onProtectedRequest` (HTTP server) sees every protected request; a registered resource-server extension sees every 402 quote with its exact requirements.

Statuses per logical request (merchant, payment-identifier or auth nonce, payer): `PAID_DELIVERED`, `PAID_BUT_REJECTED`, `UNCONFIRMED`, `SETTLEMENT_UNRESOLVED`, `MISMATCH`, `DUPLICATE_PAYMENT` (all but the first go to the resolve queue), `NOT_PAID`.

| ID | Category | Pri | Scenario | Owner |
|---|---|---|---|---|
| H1 | happy | P0 | Paid request (authorization flow) captured as request, quoted, verified, settled; reconciled PAID_DELIVERED with endpoint and payer attribution | reconcile |
| H2 | happy | P0 | Controlled manifest reconciles every row MATCHED with stellar.expert links (fixture-backed; 50 live payments HELD) | manifest |
| H3 | happy | P0 | Flagged PAID_BUT_REJECTED item resolved as refund keeps its source error code and leaves the queue; CSV lists receipts with settlement time and integer amounts | resolve, csv |
| E1 | edge | P0 | HTTP retries carrying one payment-identifier collapse into one logical request with attempt count N | reconcile |
| E2 | edge | P0 | Settle timeout with no tx hash: transfer found by (payer, auth nonce) gives PAID_BUT_REJECTED | core auth nonce, reconcile |
| E3 | edge | P0 | Upfront flow: settled, then handler failed (canceled handler_failed, status 500) gives PAID_BUT_REJECTED | reconcile |
| E4 | edge | P0 | Settle failed, no transfer, ingestion checkpoint past the auth expiration ledger gives NOT_PAID with no queue item | reconcile |
| E5 | edge | P0 | Settle failed, no transfer, checkpoint before expiration gives SETTLEMENT_UNRESOLVED in the queue | reconcile |
| E6 | edge | P1 | Two confirmed transfers for one logical request (client re-signed) give DUPLICATE_PAYMENT | reconcile |
| E7 | edge | P1 | Same address authorizing two nonces in one tx: transfer auth_nonce is NULL (unknown), never guessed | core auth nonce |
| E8 | edge | P1 | Payment payload without a decodable Soroban address auth: nonce and expiration NULL, capture still records | capture |
| E9 | edge | P2 | Amount above 2^53 appears in CSV as an exact integer string | csv |
| E10 | edge | P2 | Endpoint attribution strips the query string and groups by path | capture, dashboard |
| E11 | edge | P0 | Settlement signed with protocol-30 address-v2 credentials (as the public facilitator does) yields the payer's auth nonce and expiration. Found by the first live settlement on 2026-12-14 | evidence-core transfer |
| R1 | error | P0 | Request or quote capture write fails: merchant response unaffected, onError called | capture |
| R2 | error | P0 | Settled event with no transfer ingested yet is UNCONFIRMED in the queue, never unpaid or zero | reconcile |
| R3 | error | P0 | Settled but on-chain amount differs: MISMATCH queue item with reasons | reconcile |
| R4 | error | P0 | Resolve with an invalid action: 400, nothing written | resolve |
| R5 | error | P0 | Resolve a key that is not an open queue item of this merchant: 404 | resolve |
| R6 | error | P0 | Manifest row whose payment never reached the ledger: report says MISSING and the run exits non-zero | manifest |
| R7 | error | P0 | Manifest row with an on-chain amount different from the manifest: MISMATCH(amount) | manifest |
| R8 | error | P0 | Replay killed midway then rerun: totals identical to an uninterrupted run (restart without double counting) | replay |
| R9 | error | P1 | Dashboard DB error returns a generic 500 without stack traces or connection strings | dashboard |
| R10 | error | P1 | Verify failure or cancel before any settle, no transfer: NOT_PAID, not queued | reconcile |
| M1 | empty | P0 | Merchant with no events: dashboard shows empty-state messages; CSV is header only | dashboard, csv |
| M2 | empty | P1 | After resolving the last queue item the queue shows its empty-state message | dashboard |
| C1 | concurrent | P0 | 2,000-event replay with duplicates and reordering: identical totals on three runs with different orders | replay |
| C2 | concurrent | P0 | Delayed settlement: UNCONFIRMED before the transfer is ingested, PAID_DELIVERED after; final totals equal | reconcile |
| C3 | concurrent | P0 | Same queue item resolved twice concurrently: one resolution row, second gets 409 | resolve |
| C4 | concurrent | P0 | Duplicate delivery of one merchant event (same event key): one row | capture |
| C5 | concurrent | P2 | Two merchants' ingestion streams run concurrently without blocking each other | core ingest |
| A1 | a11y | P1 | Dashboard tables have captions and th scope; statuses are text, not colour only | dashboard |
| A2 | a11y | P1 | Resolve controls are native labelled select and button elements (keyboard operable) | dashboard |
| A3 | a11y | P2 | Page has lang, title, a main landmark and a skip link | dashboard |
| A4 | a11y | P2 | Visible focus outline; no animation (reduced motion safe); contrast checked manually | manual |
| X1 | security | P0 | Dashboard requires Basic auth for the merchant; missing or wrong credentials give 401 | dashboard |
| X2 | security | P0 | Merchant A credentials cannot view, export or resolve merchant B items | dashboard |
| X3 | security | P0 | Two merchants sharing a payment-identifier or tx hash never cross totals or queues | reconcile |
| X4 | security | P0 | Attacker-controlled strings (facilitator error, endpoint, payer) are HTML-escaped (XSS) | dashboard |
| X5 | security | P0 | CSV cells starting with = + - @ are neutralized (formula injection) | csv |
| X6 | security | P1 | Cross-site POST to resolve is rejected | dashboard |
| X7 | security | P0 | Manifest report, replay log and demo evidence never contain secret seeds | replay, manifest |
| X8 | security | P1 | Same payment-identifier from two payers is not merged into one logical request | reconcile |
| X9 | security | P0 | A payer-to-merchant transfer with a different auth nonce does not confirm another request (no fuzzy payer+amount matching) | reconcile |
| X10 | security | P1 | Packed evidence-core tarball holds only dist, schema, README, LICENSE, package.json (no env files, no tests) | package |
| P1 | performance | P2 | 2,000-event replay duration and events/s are measured and logged (not gated) | replay |
| P2 | performance | P2 | Detector reads one merchant's state in a fixed number of queries regardless of event count | reconcile |
