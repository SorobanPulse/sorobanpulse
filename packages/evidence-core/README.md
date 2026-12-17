# @sorobanpulse/evidence-core

Closed-ledger payment evidence for Stellar. It ingests Stellar Asset Contract `transfer`, `mint`, `burn` and `clawback` events through Stellar RPC `getEvents`, normalizes each into one transfer record, and writes them to a replay-safe Postgres ledger.

## Install

```sh
npm install @sorobanpulse/evidence-core
```

Requires Node 24+ and Postgres (tested on 15).

## Use

```ts
import pg from 'pg';
import { migrate, stellarRpc, ingestOnce, transfersByTx } from '@sorobanpulse/evidence-core';

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migrate(db);

const rpc = stellarRpc('https://soroban-testnet.stellar.org');
const report = await ingestOnce({
  db, rpc,
  stream: 'merchant-a',
  watch: { contractIds: ['CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'], addresses: ['G...'] },
  startLedger: (await rpc.getHealth()).latestLedger,
});
console.log(report);
const [transfer] = await transfersByTx(db, '<tx hash>');
```

Run `ingestOnce` on a timer. Each stream resumes from its checkpoint. If two processes run the same stream, the second one returns `status: 'locked'`.

## Guarantees

- **Closed ledgers only.** A ledger is checkpointed only once every one of its events has been written.
- **Replay-safe.** Events are keyed by their RPC event id, so re-ingesting a range inserts nothing new and never double counts. A checkpoint never moves backwards.
- **Unknown is not zero.** A field the chain does not give (memo, muxed id, auth nonce) is stored as `NULL`.
- **Gaps are explicit.** If the checkpoint has fallen out of RPC retention, or the RPC rejects the range, a `ledger_gaps` row (`RETENTION_EXCEEDED` or `RPC_RANGE_REJECTED`) is written. Ingestion never skips ahead silently.
- **Unparseable events are kept.** They are stored in `ingest_issues` with their raw payload, not dropped.

Each transfer record holds:

- asset and contract id;
- from and to, including any muxed id;
- the amount as an integer (`numeric(39,0)`, a `bigint` in JS);
- memo type and memo;
- tx hash, operation index and ledger close time;
- fee payer (the fee-bump sponsor when there is one) and fee charged;
- the payer's Soroban auth nonce, when exactly one nonce identifies it. This is the join key for x402 settlements whose facilitator response was lost.

## Tables

`transfers`, `checkpoints`, `ledger_gaps` and `ingest_issues`. See `dist/schema.sql`.

## Limits

- A stream watches at most 5 addresses and 5 contracts (the RPC filter limit). For more, run more streams.
- History is limited to the RPC's retention window (about 7 days on public RPCs).
- Tested on Stellar testnet.

## License

Apache-2.0
