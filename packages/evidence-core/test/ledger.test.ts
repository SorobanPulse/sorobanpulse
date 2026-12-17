import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { migrate, withTx } from '../src/db.ts';
import { writePage, loadCheckpoint, recordGap, transfersByTx, type Checkpoint } from '../src/ledger.ts';
import type { Transfer, MemoType } from '../src/transfer.ts';
import { makeEvent } from './make.ts';
import { testDb } from './helpers.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); });
after(() => drop());
beforeEach(() => db.query('truncate transfers, checkpoints, ledger_gaps, ingest_issues'));

const TX = 'aa'.repeat(32);
const t1: Transfer = {
  eventId: '0000000000000000100-0000000001', ledger: 100, closedAt: new Date('2026-12-07T10:00:00Z'), txHash: TX, opIndex: 0,
  contractId: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', kind: 'transfer', asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  from: 'GB6F2S2RIMXEOSVWD3I4B5KCRP4IN2DNHA57P5JWGQ3EOM42Y4PRPYZB', to: 'GDGUVTA5PHP2Y35U7OFZLNOOBY4PBDRMLJ23FL6J7CGPLCKWBO5M7RVY',
  amount: 100000n, toMuxedId: null, memoType: 'none', memo: null, feePayer: 'GC6CSXBV4C6RL3HEDTW57KXYXSSXKAWKGYDEOSATXM3XNKXSR2VRYN3K', feeCharged: 100n, authNonce: '18446744073709551615',
};
const t2: Transfer = { ...t1, eventId: '0000000000000000100-0000000000', kind: 'mint', from: null, amount: 2n ** 100n, toMuxedId: '424242', memoType: 'text', memo: 'hi', authNonce: null };
const cp: Checkpoint = { stream: 's', lastLedger: 10, cursor: 'c1' };

test('writing the same page twice inserts once', async () => {
  const page = { transfers: [t1, t2], issues: [], checkpoint: cp };
  assert.deepEqual(await withTx(db, c => writePage(c, page)), { inserted: 2, duplicates: 0 });
  assert.deepEqual(await withTx(db, c => writePage(c, page)), { inserted: 0, duplicates: 2 });
  const { rows } = await db.query('select count(*)::int n, sum(amount)::text s from transfers');
  assert.deepEqual(rows[0], { n: 2, s: String(t1.amount + t2.amount) });
});

test('the checkpoint is upserted with the page', async () => {
  await withTx(db, c => writePage(c, { transfers: [], issues: [], checkpoint: cp }));
  await withTx(db, c => writePage(c, { transfers: [], issues: [], checkpoint: { ...cp, lastLedger: 20, cursor: null } }));
  assert.deepEqual(await loadCheckpoint(db, 's'), { stream: 's', lastLedger: 20, cursor: null });
});

test('a re-delivered older page never moves the checkpoint backwards', async () => {
  await withTx(db, c => writePage(c, { transfers: [], issues: [], checkpoint: { ...cp, lastLedger: 30 } }));
  await withTx(db, c => writePage(c, { transfers: [t1], issues: [], checkpoint: { ...cp, lastLedger: 10 } }));
  assert.equal((await loadCheckpoint(db, 's'))?.lastLedger, 30);
  assert.equal((await db.query('select count(*)::int n from transfers')).rows[0].n, 1);
});

test('a failure mid-page rolls back transfers and checkpoint', async () => {
  const bad = { ...t2, memoType: 'bogus' as MemoType };
  await assert.rejects(withTx(db, c => writePage(c, { transfers: [t1, bad], issues: [], checkpoint: cp })));
  assert.equal((await db.query('select count(*)::int n from transfers')).rows[0].n, 0);
  assert.equal(await loadCheckpoint(db, cp.stream), null);
});

test('issues are stored and never become transfers', async () => {
  const raw = makeEvent({ topics: ['transfer'], value: 'oops' });
  const issue = { eventId: raw.id, ledger: raw.ledger, txHash: raw.txHash, reason: 'unparseable value', raw };
  await withTx(db, c => writePage(c, { transfers: [], issues: [issue], checkpoint: cp }));
  await withTx(db, c => writePage(c, { transfers: [], issues: [issue], checkpoint: cp }));
  const { rows } = await db.query('select reason, raw from ingest_issues');
  assert.deepEqual(rows, [{ reason: 'unparseable value', raw }]);
  assert.equal((await db.query('select count(*)::int n from transfers')).rows[0].n, 0);
});

test('recordGap is idempotent', async () => {
  const g = { stream: 's', fromLedger: 5, toLedger: 99, reason: 'RETENTION_EXCEEDED' as const };
  await recordGap(db, g); await recordGap(db, g);
  const { rows } = await db.query('select stream, from_ledger, to_ledger, reason from ledger_gaps');
  assert.deepEqual(rows, [{ stream: 's', from_ledger: 5, to_ledger: 99, reason: 'RETENTION_EXCEEDED' }]);
});

test('transfersByTx returns bigint amounts in event order, nulls kept', async () => {
  await withTx(db, c => writePage(c, { transfers: [t1, t2], issues: [], checkpoint: cp }));
  assert.deepEqual(await transfersByTx(db, TX), [t2, t1]);
  assert.deepEqual(await transfersByTx(db, 'bb'.repeat(32)), []);
});
