import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import { migrate, withTx, writePage, type Transfer } from '@sorobanpulse/evidence-core';
import { insertMerchantEvent, migrateSorobanpulse, type MerchantEvent } from '../src/capture.ts';
import { reconcile, resolveItem, type RequestItem } from '../src/reconcile.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const NET = 'stellar:testnet';
const PAYER = Keypair.random().publicKey();
const PAYER2 = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const PAY_TO_B = Keypair.random().publicKey();
const SPONSOR = Keypair.random().publicKey();
const opts = { network: NET, stream: 'm1-stream' };

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); await migrateSorobanpulse(db); });
after(() => drop());
beforeEach(() => db.query('truncate transfers, checkpoints, merchant_events, resolutions'));

let seq = 0;
const ev = (kind: MerchantEvent['kind'], o: Partial<MerchantEvent> = {}) => insertMerchantEvent(db, {
  merchantId: 'm1', eventKey: randomUUID(), kind, endpoint: '/weather', facilitator: 'https://x402.org/facilitator',
  ...(kind === 'request' ? {} : { network: NET, asset: SAC, payTo: PAY_TO, amount: 100000n }),
  payer: PAYER, paymentId: 'pay_aaaaaaaaaaaaaaaa', authNonce: '1', authExpirationLedger: 500, ...o,
});
const tx = (n: number) => n.toString(16).padStart(64, '0');
const transfer = (o: Partial<Transfer> = {}): Transfer => {
  seq++;
  return {
    eventId: `${String(seq).padStart(19, '0')}-0000000000`, ledger: 400, closedAt: new Date('2026-12-14T10:00:00Z'), txHash: tx(seq), opIndex: 0,
    contractId: SAC, kind: 'transfer', asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', from: PAYER, to: PAY_TO,
    amount: 100000n, toMuxedId: null, memoType: 'none', memo: null, feePayer: SPONSOR, feeCharged: 100n, authNonce: '1', ...o,
  };
};
const chain = (transfers: Transfer[], lastLedger = 450, stream = opts.stream) =>
  withTx(db, c => writePage(c, { transfers, issues: [], checkpoint: { stream, lastLedger, cursor: null } }));
const items = async (merchantId = 'm1', o = opts) => (await reconcile(db, merchantId, o)).items;
const only = async (): Promise<RequestItem> => { const all = await items(); assert.equal(all.length, 1); return all[0]; };

test('paid request delivered: PAID_DELIVERED with endpoint, payer, fee sponsor and settlement time', async () => {
  const t = transfer();
  await chain([t]);
  await ev('request', { paymentId: null, payer: null, authNonce: null, authExpirationLedger: null });
  await ev('quoted', { paymentId: null, payer: null, authNonce: null, authExpirationLedger: null });
  await ev('request');
  await ev('verified');
  await ev('settled', { txHash: t.txHash });
  const i = await only();
  assert.equal(i.status, 'PAID_DELIVERED');
  assert.deepEqual([i.endpoint, i.payer, i.facilitator, i.feeSponsor, i.settledAt?.toISOString(), i.transfers.map(x => x.eventId)],
    ['/weather', PAYER, 'https://x402.org/facilitator', SPONSOR, '2026-12-14T10:00:00.000Z', [t.eventId]]);
  const { totals } = await reconcile(db, 'm1', opts);
  assert.deepEqual(totals.receipts, { count: 1, amount: '100000' });
  assert.equal(totals.unpaidRequests, 1);
});

test('HTTP retries with one payment-identifier are one logical request', async () => {
  const t = transfer();
  await chain([t]);
  for (let n = 0; n < 3; n++) await ev('request');
  await ev('verified');
  await ev('settled', { txHash: t.txHash });
  const i = await only();
  assert.equal(i.attempts, 3); assert.equal(i.status, 'PAID_DELIVERED');
});

test('the same payment-identifier from two payers is not merged', async () => {
  await ev('verified');
  await ev('verified', { payer: PAYER2 });
  assert.equal((await items()).length, 2);
});

test('settle timeout without tx hash, transfer found by payer and auth nonce: PAID_BUT_REJECTED', async () => {
  const t = transfer({ authNonce: '77' });
  await chain([t]);
  await ev('verified', { authNonce: '77' });
  await ev('settle_failed', { authNonce: '77', reason: 'settle_timeout', message: 'facilitator timed out after 30s' });
  const i = await only();
  assert.equal(i.status, 'PAID_BUT_REJECTED');
  assert.deepEqual(i.sourceErrors, ['settle_timeout: facilitator timed out after 30s']);
  assert.equal(i.settledAt?.toISOString(), '2026-12-14T10:00:00.000Z');
});

test('upfront flow settled then handler failed: PAID_BUT_REJECTED with the HTTP status', async () => {
  const t = transfer();
  await chain([t]);
  await ev('settled', { txHash: t.txHash, endpoint: '/report' });
  await ev('canceled', { reason: 'handler_failed', httpStatus: 500, endpoint: '/report' });
  const i = await only();
  assert.equal(i.status, 'PAID_BUT_REJECTED');
  assert.deepEqual(i.sourceErrors, ['handler_failed (HTTP 500)']);
});

test('settle failed, nothing on chain, ingestion past the auth expiration: NOT_PAID, not queued', async () => {
  await chain([], 500);
  await ev('settle_failed', { reason: 'invalid_transaction' });
  const { items: [i], queue } = await reconcile(db, 'm1', opts);
  assert.equal(i.status, 'NOT_PAID'); assert.equal(queue.length, 0);
});

test('settle failed, nothing on chain yet, before expiration or expiration unknown: SETTLEMENT_UNRESOLVED', async () => {
  await chain([], 499);
  await ev('settle_failed', { reason: 'settle_timeout' });
  await ev('settle_failed', { paymentId: 'pay_bbbbbbbbbbbbbbbb', authNonce: null, authExpirationLedger: null });
  const all = await items();
  assert.deepEqual(all.map(i => i.status), ['SETTLEMENT_UNRESOLVED', 'SETTLEMENT_UNRESOLVED']);
});

test('no checkpoint yet means unresolved, never not-paid', async () => {
  await ev('settle_failed');
  assert.equal((await only()).status, 'SETTLEMENT_UNRESOLVED');
});

test('two confirmed transfers for one logical request: DUPLICATE_PAYMENT', async () => {
  const a = transfer({ authNonce: '1' });
  const b = transfer({ authNonce: '2' });
  await chain([a, b]);
  await ev('settled', { txHash: a.txHash, authNonce: '1' });
  await ev('settled', { txHash: b.txHash, authNonce: '2' });
  const i = await only();
  assert.equal(i.status, 'DUPLICATE_PAYMENT'); assert.equal(i.transfers.length, 2);
});

test('settled but no transfer ingested yet: UNCONFIRMED, never unpaid', async () => {
  await ev('settled', { txHash: tx(9999) });
  const { items: [i], totals } = await reconcile(db, 'm1', opts);
  assert.equal(i.status, 'UNCONFIRMED'); assert.equal(i.settledAt, null);
  assert.deepEqual(totals.byStatus.UNCONFIRMED, { count: 1, onChainAmount: '0', requestedAmount: '100000' });
});

test('settled but the on-chain amount differs: MISMATCH(amount)', async () => {
  const t = transfer({ amount: 99999n });
  await chain([t]);
  await ev('settled', { txHash: t.txHash });
  const i = await only();
  assert.equal(i.status, 'MISMATCH'); assert.deepEqual(i.reasons, ['amount']);
});

test('settled on another network: MISMATCH(network)', async () => {
  await ev('settled', { txHash: tx(1), network: 'stellar:pubnet' });
  const i = await only();
  assert.equal(i.status, 'MISMATCH'); assert.deepEqual(i.reasons, ['network']);
});

test('verify failure or cancel before any settle: NOT_PAID', async () => {
  await ev('verify_failed', { reason: 'insufficient_funds' });
  await ev('canceled', { paymentId: 'pay_cccccccccccccccc', authNonce: '3', reason: 'handler_failed', httpStatus: 500 });
  assert.deepEqual((await items()).map(i => i.status), ['NOT_PAID', 'NOT_PAID']);
});

test('a payer-to-merchant transfer with another auth nonce does not confirm a different request', async () => {
  await chain([transfer({ authNonce: '10' })], 100);
  await ev('settle_failed', { paymentId: 'pay_dddddddddddddddd', authNonce: '10' });
  await ev('settle_failed', { paymentId: 'pay_eeeeeeeeeeeeeeee', authNonce: '11' });
  assert.deepEqual((await items()).map(i => i.status), ['PAID_BUT_REJECTED', 'SETTLEMENT_UNRESOLVED']);
});

test('two merchants sharing a payment-identifier and tx hash never cross', async () => {
  const t = transfer();
  await chain([t]);
  await ev('settled', { txHash: t.txHash });
  await ev('settled', { merchantId: 'm2', txHash: t.txHash, payTo: PAY_TO_B });
  const [m1] = await items('m1');
  const [m2] = await items('m2', { network: NET, stream: 'm2-stream' });
  assert.equal(m1.status, 'PAID_DELIVERED');
  assert.equal(m2.status, 'MISMATCH'); assert.deepEqual(m2.reasons, ['pay_to']);
  assert.equal((await reconcile(db, 'm2', opts)).totals.receipts.count, 0);
});

test('delayed settlement: UNCONFIRMED before ingestion, PAID_DELIVERED after, same as the other order', async () => {
  const t = transfer();
  await ev('settled', { txHash: t.txHash, eventKey: 'k1' });
  assert.equal((await only()).status, 'UNCONFIRMED');
  await chain([t]);
  const eventFirst = (await reconcile(db, 'm1', opts)).totals;
  await db.query('truncate transfers, checkpoints, merchant_events');
  await chain([t]);
  await ev('settled', { txHash: t.txHash, eventKey: 'k1' });
  assert.deepEqual((await reconcile(db, 'm1', opts)).totals, eventFirst);
  assert.equal(eventFirst.byStatus.PAID_DELIVERED.count, 1);
});

test('reconcile reads a merchant in a fixed number of queries', async () => {
  const count = async () => {
    let n = 0;
    const counting = { query: (...a: Parameters<pg.Pool['query']>) => { n++; return (db.query as any)(...a); } } as unknown as pg.Pool;
    await reconcile(counting, 'm1', opts);
    return n;
  };
  await ev('settled', { txHash: tx(1) });
  const one = await count();
  for (let k = 0; k < 20; k++) await ev('settled', { txHash: tx(100 + k), paymentId: `pay_${String(k).padStart(16, '0')}` });
  assert.equal(await count(), one);
});

async function rejectedPayment() {
  const t = transfer({ authNonce: '77' });
  await chain([t]);
  await ev('settle_failed', { authNonce: '77', reason: 'settle_timeout', message: 'facilitator timed out' });
  return (await only()).key;
}

test('resolving a queue item keeps its status and source error codes and removes it from the queue', async () => {
  const key = await rejectedPayment();
  assert.equal(await resolveItem(db, 'm1', key, 'refund', 'refunded off-platform', opts), 'resolved');
  const { items: [i], queue, totals } = await reconcile(db, 'm1', opts);
  assert.equal(i.status, 'PAID_BUT_REJECTED');
  assert.deepEqual([i.resolution?.action, i.resolution?.note], ['refund', 'refunded off-platform']);
  assert.equal(queue.length, 0);
  assert.deepEqual(totals.queue, { open: 0, resolved: 1 });
  const { rows } = await db.query('select status, source_errors from resolutions');
  assert.deepEqual(rows, [{ status: 'PAID_BUT_REJECTED', source_errors: 'settle_timeout: facilitator timed out' }]);
});

test('an invalid resolve action writes nothing', async () => {
  const key = await rejectedPayment();
  assert.equal(await resolveItem(db, 'm1', key, 'delete' as any, null, opts), 'invalid_action');
  assert.equal((await db.query('select count(*)::int n from resolutions')).rows[0].n, 0);
});

test('resolving a key that is not an open queue item of this merchant is not_found', async () => {
  const key = await rejectedPayment();
  assert.equal(await resolveItem(db, 'm2', key, 'refund', null, opts), 'not_found');
  assert.equal(await resolveItem(db, 'm1', 'pid:nope:', 'refund', null, opts), 'not_found');
  const t = transfer();
  await chain([t]);
  await ev('settled', { txHash: t.txHash, paymentId: 'pay_ffffffffffffffff' });
  const delivered = (await items()).find(i => i.status === 'PAID_DELIVERED')!;
  assert.equal(await resolveItem(db, 'm1', delivered.key, 'refund', null, opts), 'not_found');
});

test('the same item resolved twice concurrently gives one resolution', async () => {
  const key = await rejectedPayment();
  const results = await Promise.all([resolveItem(db, 'm1', key, 'refund', null, opts), resolveItem(db, 'm1', key, 'write_off', null, opts)]);
  assert.deepEqual(results.sort(), ['conflict', 'resolved']);
  assert.equal((await db.query('select count(*)::int n from resolutions')).rows[0].n, 1);
});
