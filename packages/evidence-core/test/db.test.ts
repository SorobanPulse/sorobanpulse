import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { migrate } from '../src/db.ts';
import { testDb } from './helpers.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); });
after(() => drop());

const insert = (eventId: string, amount: string, memoType: string, memo: string | null) => db.query(
  `insert into transfers (event_id, ledger, closed_at, tx_hash, op_index, contract_id, kind, asset, from_addr, to_addr, amount, to_muxed_id, memo_type, memo, fee_payer, fee_charged)
   values ($1, 1, now(), 'tx', 0, 'C', 'transfer', 'native', 'GA', 'GB', $2, null, $3, $4, 'GA', 100)`,
  [eventId, amount, memoType, memo]);

test('migrate is idempotent', async () => {
  await migrate(db); await migrate(db);
  const { rows } = await db.query(`select table_name from information_schema.tables where table_schema = current_schema() order by 1`);
  assert.deepEqual(rows.map(r => r.table_name), ['checkpoints', 'ingest_issues', 'ledger_gaps', 'transfers']);
});

test('numeric amount round-trips beyond 2^53', async () => {
  const max = 170141183460469231731687303715884105727n;
  await insert('e-max', max.toString(), 'none', null);
  const { rows } = await db.query(`select amount from transfers where event_id = 'e-max'`);
  assert.equal(BigInt(rows[0].amount), max);
});

test('memo text is stored verbatim', async () => {
  const memo = `'; DROP TABLE transfers; --é🚀`;
  await insert('e-memo', '1', 'text', memo);
  const { rows } = await db.query(`select memo from transfers where event_id = 'e-memo'`);
  assert.equal(rows[0].memo, memo);
});

test('memo_type none with a memo is rejected', async () => {
  await assert.rejects(insert('e-bad', '1', 'none', 'x'));
});
