# SorobanPulse SOW 1, Week 1: test scenarios

Scope: the payment-evidence core (closed-ledger ingestion, the `Transfer` record, the Postgres evidence ledger) and x402 merchant capture, as far as the day-5 gate (one real testnet x402 payment recorded end to end and joined to its on-chain transfer). Weeks 2–4 get their own matrix.

Feature type: **payment**. Coverage check: `test_scenario_generator.py` on 2026-12-07 found 0 failures. It raised 1 warning (a11y) and 1 info item (cross-platform):
- **a11y: none in week 1, on purpose.** Week 1 has no UI. The dashboard arrives in week 4, and its a11y scenarios go in that week's matrix.
- **Cross-platform: not applicable.** The code is a Node 24 server and CLI only.

Assumptions: testnet only; the facilitator is `https://x402.org/facilitator`, which sponsors fees for `stellar:testnet`; there is one watched asset (testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`) plus native XLM for the fixtures; there are up to 5 watched addresses per stream.

Facts verified at kickoff (2026-12-07) that these scenarios rely on:
- The public testnet RPC (`soroban-testnet.stellar.org`, RPC 30.0.1, protocol 30) emits classic-operation events. A classic payment produced a `transfer` event with an integer amount (`12345678`) and a separate `fee` event. The day-1 gate passed, and the fixture is `packages/evidence-core/test/fixtures/day1-classic-payments.json`.
- `to_muxed_id` in the event holds the muxed id when the destination is muxed, and the transaction memo otherwise. With both present, the event drops the memo, so the memo has to be read from the transaction.
- A transfer's event data is a bare `i128` when there is no muxed id or memo, and a map `{amount, to_muxed_id}` when there is one.
- The RPC retention window is 120,960 ledgers (about 7 days).

| ID | Category | Pri | Scenario | Owner |
|---|---|---|---|---|
| H1 | happy | P0 | A classic XLM payment to a muxed address is ingested as one transfer with an integer amount, `to_muxed_id`, tx hash and event id | Task 2 (fixture), Task 4 (live) |
| H2 | happy | P0 | An x402 USDC settlement (SEP-41 transfer, bare `i128` data) is ingested with fee payer = the facilitator sponsor and the ledger close time | Task 2, Task 7 |
| H3 | happy | P0 | Day-5 gate: a real testnet x402 payment produces verified and settled merchant events, then an on-chain transfer, then `MATCHED` | Task 7 |
| E1 | edge | P0 | An amount above 2^53 (i128 range) round-trips exactly as bigint/NUMERIC | Task 1, Task 2 |
| E2 | edge | P1 | Muxed destination plus memo: the muxed id comes from the event and the memo from the transaction; both are stored | Task 2 |
| E3 | edge | P1 | No memo and no muxed id: `to_muxed_id` is NULL, not `''` or `0` | Task 2 |
| E4 | edge | P0 | Checkpoint older than the RPC's `oldestLedger`: a `LEDGER_GAP` row is written and ingestion resumes at `oldestLedger` | Task 4 |
| E5 | edge | P0 | One ledger's events split across pages: no duplicate, no miss | Task 4 |
| E6 | edge | P1 | An unrecognized topic (e.g. `fee`) is skipped and counted, with no transfer row | Task 2 |
| E7 | edge | P1 | A custom SEP-41 token (3 topics, no asset string) has asset = contract id | Task 2 |
| E8 | edge | P1 | A contract (`C…`) address as payer or recipient is stored and matched | Task 2, Task 6 |
| E9 | edge | P1 | No payment-identifier: the event is stored with `payment_id` NULL and still matched by tx hash | Task 5, Task 6 |
| E10 | edge | P2 | mint / burn / clawback events are normalized, with the missing side NULL | Task 2 |
| R1 | error | P0 | RPC failure mid-run: the checkpoint is not advanced, and a rerun has no duplicates | Task 4 |
| R2 | error | P0 | The RPC rejects the start ledger or cursor as outside retention: recorded as `LEDGER_GAP`, no crash | Task 4 |
| R3 | error | P0 | A DB failure during a page write rolls the whole page back, checkpoint included | Task 3 |
| R4 | error | P0 | An unparseable event value goes to `ingest_issues`, never to a zero-amount transfer | Task 2, Task 3 |
| R5 | error | P0 | Settled hook seen but no transfer ingested yet: `UNCONFIRMED`, never unpaid or 0 | Task 6 |
| R6 | error | P0 | Settle failure, or `success:false`: a `settle_failed` event that keeps the error reason and message | Task 5 |
| R7 | error | P1 | Verify failure and cancel-after-verify are recorded with their reasons | Task 5 |
| R8 | error | P0 | A capture write fails inside a hook: the hook resolves, the error is logged, and the merchant response is unaffected | Task 5 |
| R9 | error | P1 | The day-1 script exits non-zero when classic events are missing | done at kickoff |
| R10 | error | P0 | Killed between pages: a restart gives identical counts and sums | Task 4 |
| M1 | empty | P0 | Fresh DB starts at `startLedger`; a start older than retention records a gap | Task 4 |
| M2 | empty | P1 | A range with zero events produces zero rows and still advances the checkpoint | Task 4 |
| C1 | concurrent | P0 | Two ingesters on one stream: the advisory lock lets only one run | Task 4 |
| C2 | concurrent | P0 | Ingesting the same range twice gives an identical count and sum | Task 3, Task 4 |
| C3 | concurrent | P0 | The settle hook fires twice for one tx: one settled row | Task 5 |
| C4 | concurrent | P0 | Merchant event and transfer arriving in either order give the same match result | Task 6 |
| X1 | security | P0 | Secret keys come from env only and are never stored or logged | Task 5, Task 7 |
| X2 | security | P0 | No raw HTTP bodies or headers are stored | Task 5 |
| X3 | security | P0 | Attacker-chosen memo text is stored verbatim (parameterized queries) | Task 1, Task 2 |
| X4 | security | P0 | A look-alike token contract emitting `transfer` does not match | Task 6 |
| X5 | security | P0 | The on-chain amount differs from the required amount: `MISMATCH(amount)` | Task 6 |
| X6 | security | P0 | A transfer to another payTo in the settled tx: `MISMATCH(pay_to)` | Task 6 |
| X7 | security | P1 | Settle response on the wrong network: `MISMATCH(network)` | Task 6 |
| X8 | security | P1 | The same payment-identifier from two payers is not merged | **week 2** (retry correlation) |
| X9 | security | P1 | `@x402/*` and `@stellar/stellar-sdk` are pinned to exact versions | Task 1 |
| P1 | performance | P2 | Measured (not gated): ingestion events/s and settle-to-ingested latency for the gate payment | Task 7 |
