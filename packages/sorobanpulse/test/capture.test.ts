import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import type { x402ResourceServer } from '@x402/core/server';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { appendPaymentIdentifierToExtensions, declarePaymentIdentifierExtension, PAYMENT_IDENTIFIER } from '@x402/extensions/payment-identifier';
import { migrate } from '@sorobanpulse/evidence-core';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import { captureHooks, captureRequests, insertMerchantEvent, migrateSorobanpulse } from '../src/capture.ts';
import { makeTx } from '../../evidence-core/test/make.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); await migrateSorobanpulse(db); await migrateSorobanpulse(db); });
after(() => drop());
beforeEach(() => db.query('truncate merchant_events'));

const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const PID = 'pay_0123456789abcdef';
const TX = 'ab'.repeat(32);
const requirements = { scheme: 'exact', network: 'stellar:testnet', asset: USDC_TESTNET_ADDRESS, amount: '100000', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} };
const NONCE = 4242n;
const signedTx = makeTx({ source: Keypair.random().publicKey(), auths: [{ address: PAYER, nonce: NONCE, expirationLedger: 6300000 }] }).envelopeXdr!;
const payload = (id: string | null, transaction: string = signedTx) => ({ x402Version: 2, accepted: requirements, payload: { transaction },
  resource: { url: 'https://merchant.example/weather?city=paris' },
  extensions: id ? appendPaymentIdentifierToExtensions({ [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(false) }, id) : undefined });
const ctx = (extra: Record<string, unknown>, id: string | null = PID) =>
  ({ paymentPayload: payload(id), requirements, declaredExtensions: {}, phase: 'after-handler', ...extra });

type Hook = (...args: any[]) => Promise<unknown>;
function spyServer() {
  const hooks: Record<string, Hook> = {};
  const spy: Record<string, (f: any) => unknown> = {};
  for (const name of ['onAfterVerify', 'onVerifyFailure', 'onAfterSettle', 'onSettleFailure', 'onVerifiedPaymentCanceled', 'onProtectedRequest']) {
    spy[name] = f => { hooks[name] = f; return spy; };
  }
  spy.registerExtension = (ext: { key: string; enrichPaymentRequiredResponse: Hook }) => { hooks[`ext:${ext.key}`] = ext.enrichPaymentRequiredResponse; return spy; };
  return { server: spy as unknown as x402ResourceServer, hooks };
}

const rows = async () => (await db.query(`select merchant_id, kind, network, asset, pay_to, amount::text, payer, payment_id, tx_hash, reason, message
  from merchant_events order by id`)).rows;

function hooksFor(pool = db, onError?: (e: unknown) => void) {
  const { server, hooks } = spyServer();
  assert.equal(captureHooks(server, pool, { merchantId: 'm1', facilitator: 'https://x402.org/facilitator', onError }), server);
  captureRequests(server as any, pool, { merchantId: 'm1', onError });
  return hooks;
}

test('settled payment is recorded with tx hash, payer, amount and payment id', async () => {
  const h = hooksFor();
  assert.equal(await h.onAfterSettle(ctx({ result: { success: true, transaction: TX, network: 'stellar:testnet', payer: PAYER } })), undefined);
  assert.deepEqual(await rows(), [{ merchant_id: 'm1', kind: 'settled', network: 'stellar:testnet', asset: USDC_TESTNET_ADDRESS, pay_to: PAY_TO,
    amount: '100000', payer: PAYER, payment_id: PID, tx_hash: TX, reason: null, message: null }]);
});

test('success:false settle is settle_failed with errorReason and errorMessage', async () => {
  const h = hooksFor();
  await h.onAfterSettle(ctx({ result: { success: false, transaction: '', network: 'stellar:testnet', errorReason: 'transaction_failed', errorMessage: 'timeout' } }));
  const [r] = await rows();
  assert.deepEqual([r.kind, r.reason, r.message, r.tx_hash], ['settle_failed', 'transaction_failed', 'timeout', null]);
});

test('onSettleFailure records settle_failed with the error message', async () => {
  const h = hooksFor();
  assert.equal(await h.onSettleFailure(ctx({ error: new Error('facilitator timed out') })), undefined);
  const [r] = await rows();
  assert.deepEqual([r.kind, r.message, r.payment_id], ['settle_failed', 'facilitator timed out', PID]);
});

test('verify outcomes and cancel are recorded with reasons', async () => {
  const h = hooksFor();
  await h.onAfterVerify(ctx({ result: { isValid: true, payer: PAYER } }));
  await h.onAfterVerify(ctx({ result: { isValid: false, invalidReason: 'insufficient_funds', invalidMessage: 'balance too low' } }));
  await h.onVerifyFailure(ctx({ error: new Error('verify exploded') }));
  await h.onVerifiedPaymentCanceled(ctx({ reason: 'handler_failed', responseStatus: 500, settledPhases: [] }));
  assert.deepEqual((await rows()).map(r => [r.kind, r.payer, r.reason, r.message]), [
    ['verified', PAYER, null, null],
    ['verify_failed', PAYER, 'insufficient_funds', 'balance too low'],
    ['verify_failed', PAYER, null, 'verify exploded'],
    ['canceled', PAYER, 'handler_failed', null],
  ]);
});

test('settle hook twice for one tx gives one row', async () => {
  const h = hooksFor();
  const c = ctx({ result: { success: true, transaction: TX, network: 'stellar:testnet', payer: PAYER } });
  await h.onAfterSettle(c); await h.onAfterSettle(c);
  assert.equal((await rows()).length, 1);
});

test('no payment-identifier stores NULL payment_id', async () => {
  const h = hooksFor();
  await h.onAfterSettle(ctx({ result: { success: true, transaction: TX, network: 'stellar:testnet' } }, null));
  const [r] = await rows();
  assert.equal(r.payment_id, null); assert.equal(r.payer, PAYER);
});

test('a database error inside a hook resolves and calls onError', async () => {
  const dead = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await dead.end();
  const errors: unknown[] = [];
  const h = hooksFor(dead, e => errors.push(e));
  assert.equal(await h.onAfterSettle(ctx({ result: { success: true, transaction: TX, network: 'stellar:testnet' } })), undefined);
  assert.equal(errors.length, 1);
});

test('transport context is never stored', async () => {
  const h = hooksFor();
  await h.onAfterSettle(ctx({ result: { success: true, transaction: TX, network: 'stellar:testnet' }, transportContext: { headers: { authorization: 'Bearer s3cret' } } }));
  const all = (await db.query('select * from merchant_events')).rows;
  assert.equal(all.length, 1);
  assert.ok(!JSON.stringify(all).includes('s3cret'));
});

const detail = async () => (await db.query(`select kind, endpoint, facilitator, payer, payment_id, auth_nonce, auth_expiration_ledger, http_status,
  network, amount::text from merchant_events order by id`)).rows;

test('payer, auth nonce, expiration, endpoint and facilitator come from the payment payload', async () => {
  const h = hooksFor();
  await h.onAfterSettle(ctx({ result: { success: false, transaction: '', network: 'stellar:testnet', errorReason: 'timeout' } }));
  assert.deepEqual(await detail(), [{ kind: 'settle_failed', endpoint: '/weather', facilitator: 'https://x402.org/facilitator', payer: PAYER,
    payment_id: PID, auth_nonce: '4242', auth_expiration_ledger: 6300000, http_status: null, network: 'stellar:testnet', amount: '100000' }]);
});

test('a payload without a decodable auth entry is still recorded with NULL auth fields', async () => {
  const h = hooksFor();
  await h.onAfterVerify({ ...ctx({ result: { isValid: true } }), paymentPayload: payload(PID, 'not-xdr') });
  const [r] = await detail();
  assert.deepEqual([r.kind, r.payer, r.auth_nonce, r.auth_expiration_ledger], ['verified', null, null, null]);
});

test('cancel keeps the handler HTTP status', async () => {
  const h = hooksFor();
  await h.onVerifiedPaymentCanceled(ctx({ reason: 'handler_failed', responseStatus: 503, settledPhases: ['before-handler'] }));
  const [r] = await detail();
  assert.deepEqual([r.kind, r.http_status, r.payer], ['canceled', 503, PAYER]);
});

test('each protected request is recorded with its path and the payment id from its payment header', async () => {
  const h = hooksFor();
  assert.equal(await h.onProtectedRequest({ path: '/weather', method: 'GET' }, {}), undefined);
  await h.onProtectedRequest({ path: '/weather', method: 'GET', paymentHeader: encodePaymentSignatureHeader(payload(PID) as any) }, {});
  assert.deepEqual((await detail()).map(r => [r.kind, r.endpoint, r.payment_id, r.payer, r.amount]), [
    ['request', '/weather', null, null, null],
    ['request', '/weather', PID, PAYER, null],
  ]);
});

test('a 402 quote is recorded per offered requirement, endpoint without the query string', async () => {
  const h = hooksFor();
  const out = await h['ext:sorobanpulse']({}, { requirements: [requirements], resourceInfo: { url: 'http://127.0.0.1:9/weather?city=paris' } });
  assert.equal(out, undefined);
  assert.deepEqual((await detail()).map(r => [r.kind, r.endpoint, r.amount, r.payer]), [['quoted', '/weather', '100000', null]]);
});

test('request and quote capture errors go to onError and never throw', async () => {
  const dead = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await dead.end();
  const errors: unknown[] = [];
  const h = hooksFor(dead, e => errors.push(e));
  assert.equal(await h.onProtectedRequest({ path: '/weather', method: 'GET' }, {}), undefined);
  assert.equal(await h['ext:sorobanpulse']({}, { requirements: [requirements], resourceInfo: { url: 'http://x/weather' } }), undefined);
  assert.equal(errors.length, 2);
});

test('the same merchant event delivered twice is stored once', async () => {
  const e = { merchantId: 'm1', eventKey: 'evt-1', kind: 'verified' as const, network: 'stellar:testnet', asset: USDC_TESTNET_ADDRESS, payTo: PAY_TO, amount: 1n };
  assert.equal(await insertMerchantEvent(db, e), true);
  assert.equal(await insertMerchantEvent(db, e), false);
  assert.equal((await rows()).length, 1);
});
