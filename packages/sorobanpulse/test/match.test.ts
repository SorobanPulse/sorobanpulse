import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { migrate, withTx, writePage, type Transfer } from '@sorobanpulse/evidence-core';
import { migrateSorobanpulse } from '../src/capture.ts';
import { matchOne, matchSettlements, type SettledEvent } from '../src/match.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const FAKE = StrKey.encodeContract(Buffer.alloc(32, 9));
const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const TX = 'cd'.repeat(32);
const NET = 'stellar:testnet';
const closedAt = new Date('2026-12-07T12:00:00Z');

const transfer = (o: Partial<Transfer> = {}): Transfer => ({
  eventId: '0000000429496733696-0000000000', ledger: 100, closedAt, txHash: TX, opIndex: 0, contractId: SAC, kind: 'transfer',
  asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', from: PAYER, to: PAY_TO, amount: 100000n, toMuxedId: null,
  memoType: 'none', memo: null, feePayer: OTHER, feeCharged: 100n, authNonce: null, ...o,
});
const event: SettledEvent = { id: '1', network: NET, asset: SAC, payTo: PAY_TO, amount: 100000n, payer: PAYER, txHash: TX };

test('matching transfer gives MATCHED with the ledger close time', () => {
  assert.deepEqual(matchOne(event, [transfer()], NET), {
    merchantEventId: '1', txHash: TX, status: 'MATCHED', reasons: [], transferEventId: '0000000429496733696-0000000000', settledAt: closedAt });
});

test('no transfer yet gives UNCONFIRMED, not unpaid', () => {
  const r = matchOne(event, [], NET);
  assert.equal(r.status, 'UNCONFIRMED'); assert.deepEqual(r.reasons, []); assert.equal(r.settledAt, null);
});

test('a non-transfer event in the tx does not confirm it', () => {
  assert.equal(matchOne(event, [transfer({ kind: 'mint', from: null })], NET).status, 'UNCONFIRMED');
});

test('look-alike token contract with the same topics is MISMATCH(asset)', () => {
  const r = matchOne(event, [transfer({ contractId: FAKE })], NET);
  assert.equal(r.status, 'MISMATCH'); assert.deepEqual(r.reasons, ['asset']); assert.equal(r.settledAt, null);
});

test('amount differs gives MISMATCH(amount)', () => {
  assert.deepEqual(matchOne(event, [transfer({ amount: 99999n })], NET).reasons, ['amount']);
});

test('transfer to another address gives MISMATCH(pay_to)', () => {
  assert.deepEqual(matchOne(event, [transfer({ to: OTHER })], NET).reasons, ['pay_to']);
});

test('wrong network gives MISMATCH(network)', () => {
  const r = matchOne({ ...event, network: 'stellar:pubnet' }, [transfer()], NET);
  assert.equal(r.status, 'MISMATCH'); assert.deepEqual(r.reasons, ['network']);
});

test('reasons come from the closest candidate, in a fixed order', () => {
  const far = transfer({ eventId: 'a', contractId: FAKE, to: OTHER, amount: 1n });
  const near = transfer({ eventId: 'b', from: OTHER, amount: 5n });
  assert.deepEqual(matchOne(event, [far, near], NET).reasons, ['payer', 'amount']);
});

test('contract-address payer matches', () => {
  const c = StrKey.encodeContract(Buffer.alloc(32, 3));
  assert.equal(matchOne({ ...event, payer: c }, [transfer({ from: c })], NET).status, 'MATCHED');
});

test('null payer still matches on the other fields', () => {
  assert.equal(matchOne({ ...event, payer: null }, [transfer({ from: OTHER })], NET).status, 'MATCHED');
});

test('one matching transfer among several in the tx is found', () => {
  const r = matchOne(event, [transfer({ eventId: 'a', to: OTHER }), transfer({ eventId: 'b' })], NET);
  assert.equal(r.status, 'MATCHED'); assert.equal(r.transferEventId, 'b');
});

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); await migrateSorobanpulse(db); });
after(() => drop());
beforeEach(() => db.query('truncate transfers, checkpoints, merchant_events'));

const writeTransfer = () => withTx(db, c => writePage(c, { transfers: [transfer()], issues: [], checkpoint: { stream: 's', lastLedger: 100, cursor: null } }));
const writeSettled = (merchantId = 'm1') => db.query(`insert into merchant_events (merchant_id, event_key, kind, network, asset, pay_to, amount, payer, tx_hash)
  values ($1, $1, 'settled', $2, $3, $4, 100000, $5, $6)`, [merchantId, NET, SAC, PAY_TO, PAYER, TX]);

test('matchSettlements gives the same result whichever was written first', async () => {
  await writeSettled();
  assert.equal((await matchSettlements(db, 'm1', NET))[0].status, 'UNCONFIRMED');
  await writeTransfer();
  const eventFirst = (await matchSettlements(db, 'm1', NET)).map(({ merchantEventId, ...r }) => r);
  await db.query('truncate transfers, merchant_events');
  await writeTransfer();
  await writeSettled();
  const transferFirst = (await matchSettlements(db, 'm1', NET)).map(({ merchantEventId, ...r }) => r);
  assert.equal(eventFirst[0].status, 'MATCHED');
  assert.deepEqual(eventFirst, transferFirst);
});

test('matchSettlements only returns the given merchant', async () => {
  await writeTransfer();
  await writeSettled('m1');
  await writeSettled('m2');
  const r = await matchSettlements(db, 'm2', NET);
  assert.equal(r.length, 1);
});
