import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Keypair, Memo, StrKey, nativeToScVal } from '@stellar/stellar-sdk';
import { normalizeEvent, txPart, sorobanAuths, authNonceFor } from '../src/transfer.ts';
import { makeEvent, makeTx, mapValue } from './make.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/day1-classic-payments.json', import.meta.url), 'utf8'));
const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const SPONSOR = Keypair.random().publicKey();
const USDC = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 7));

const xfer = (value: unknown, extra: Partial<Parameters<typeof makeEvent>[0]> = {}) =>
  normalizeEvent(makeEvent({ topics: ['transfer', { address: PAYER }, { address: PAY_TO }, USDC], value, ...extra }));

test('classic payment to a muxed address (fixture)', () => {
  const [fee, ev] = fixture['classic-muxed'].events;
  const r = normalizeEvent(ev); assert.ok(r.ok);
  assert.deepEqual({ ...r.part, closedAt: r.part.closedAt.toISOString() }, {
    eventId: '0026308182221561856-0000000000', ledger: 6125351, closedAt: '2026-12-07T13:33:24.000Z',
    txHash: 'b516f449af346bb2f015a770d36c395de438ff4eb242219470f4d209795f2c8d', opIndex: 0,
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC', kind: 'transfer', asset: 'native',
    from: 'GB6F2S2RIMXEOSVWD3I4B5KCRP4IN2DNHA57P5JWGQ3EOM42Y4PRPYZB', to: 'GDGUVTA5PHP2Y35U7OFZLNOOBY4PBDRMLJ23FL6J7CGPLCKWBO5M7RVY',
    amount: 12345678n, toMuxedId: '424242' });
  assert.deepEqual(normalizeEvent(fee), { ok: false, skip: 'fee' });
});

test('memo comes from the transaction when the destination is muxed', () => {
  assert.deepEqual(txPart(fixture['classic-muxed'].transaction),
    { memoType: 'text', memo: 'revrecon-day1', feePayer: 'GB6F2S2RIMXEOSVWD3I4B5KCRP4IN2DNHA57P5JWGQ3EOM42Y4PRPYZB', feeCharged: 100n });
});

test('text memo arrives as to_muxed_id when the destination is not muxed', () => {
  const r = normalizeEvent(fixture['classic-memo-text'].events[1]); assert.ok(r.ok);
  assert.equal(r.part.toMuxedId, 'revrecon-day1');
  assert.equal(txPart(fixture['classic-memo-text'].transaction).memo, 'revrecon-day1');
});

test('x402 settlement data is a bare i128', () => {
  const r = xfer({ i128: 100000n }); assert.ok(r.ok);
  assert.equal(r.part.amount, 100000n);
  assert.equal(r.part.toMuxedId, null);
  assert.equal(r.part.asset, USDC);
});

test('i128 max amount is exact', () => {
  const max = 2n ** 127n - 1n;
  const r = xfer({ i128: max }); assert.ok(r.ok);
  assert.equal(r.part.amount, max);
});

test('custom SEP-41 token transfer uses the contract id as asset', () => {
  const r = normalizeEvent(makeEvent({ topics: ['transfer', { address: PAYER }, { address: PAY_TO }], value: { i128: 5n }, contractId: TOKEN }));
  assert.ok(r.ok); assert.equal(r.part.asset, TOKEN);
});

test('contract address as recipient', () => {
  const r = normalizeEvent(makeEvent({ topics: ['transfer', { address: PAYER }, { address: TOKEN }, USDC], value: { i128: 5n } }));
  assert.ok(r.ok); assert.equal(r.part.to, TOKEN);
});

test('mint, burn and clawback', () => {
  const mint = normalizeEvent(makeEvent({ topics: ['mint', { address: PAY_TO }, USDC], value: { i128: 9n } }));
  assert.ok(mint.ok); assert.deepEqual([mint.part.kind, mint.part.from, mint.part.to, mint.part.asset], ['mint', null, PAY_TO, USDC]);
  for (const kind of ['burn', 'clawback'] as const) {
    const r = normalizeEvent(makeEvent({ topics: [kind, { address: PAYER }], value: { i128: 9n }, contractId: TOKEN }));
    assert.ok(r.ok); assert.deepEqual([r.part.kind, r.part.from, r.part.to, r.part.asset], [kind, PAYER, null, TOKEN]);
  }
});

test('muxed id as u64, string and bytes', () => {
  const u64 = xfer(mapValue(7n, nativeToScVal(18446744073709551615n, { type: 'u64' }))); assert.ok(u64.ok);
  assert.equal(u64.part.toMuxedId, '18446744073709551615');
  const bytes = xfer(mapValue(7n, nativeToScVal(Buffer.from([0xab, 0x01])))); assert.ok(bytes.ok);
  assert.equal(bytes.part.toMuxedId, 'ab01');
});

test('unparseable value is an issue, never zero', () => {
  assert.deepEqual(xfer('oops'), { ok: false, issue: 'unparseable value' });
  assert.deepEqual(xfer({ i128: -1n }), { ok: false, issue: 'negative amount' });
  assert.deepEqual(xfer(nativeToScVal(5n, { type: 'u64' })), { ok: false, issue: 'unparseable value' });
  assert.deepEqual(xfer(nativeToScVal({ to_muxed_id: 1n }, { type: { to_muxed_id: ['symbol', 'u64'] } })), { ok: false, issue: 'unparseable value' });
});

test('a transfer with a non-address party is an issue', () => {
  const r = normalizeEvent(makeEvent({ topics: ['transfer', 'not-an-address', { address: PAY_TO }], value: { i128: 1n } }));
  assert.deepEqual(r, { ok: false, issue: 'unparseable topics' });
});

test('memo id is reported as id, distinct from a muxed id', () => {
  assert.deepEqual(txPart(makeTx({ source: PAYER, memo: Memo.id('424242') })),
    { memoType: 'id', memo: '424242', feePayer: PAYER, feeCharged: 100n });
});

test('no memo is none with a null memo', () => {
  const p = txPart(makeTx({ source: PAYER }));
  assert.equal(p.memoType, 'none'); assert.equal(p.memo, null);
});

test('hash memo is lowercase hex', () => {
  assert.equal(txPart(makeTx({ source: PAYER, memo: Memo.hash(Buffer.alloc(32, 0xab)) })).memo, 'ab'.repeat(32));
});

test('fee-bump transaction: fee payer is the fee-bump source', () => {
  const p = txPart(makeTx({ source: PAYER, feeBumpSource: SPONSOR, memo: Memo.text('inner'), feeCharged: 250n }));
  assert.deepEqual(p, { memoType: 'text', memo: 'inner', feePayer: SPONSOR, feeCharged: 250n });
});

test('txPart throws on NOT_FOUND', () => {
  assert.throws(() => txPart({ status: 'NOT_FOUND' }), /NOT_FOUND/);
});

test('soroban auth entries are read from the envelope, fee bump included', () => {
  const auths = [{ address: PAYER, nonce: 2n ** 63n - 1n, expirationLedger: 6300000 }];
  const expected = [{ address: PAYER, nonce: '9223372036854775807', expirationLedger: 6300000 }];
  assert.deepEqual(sorobanAuths(makeTx({ source: SPONSOR, auths }).envelopeXdr!), expected);
  assert.deepEqual(sorobanAuths(makeTx({ source: SPONSOR, feeBumpSource: SPONSOR, auths }).envelopeXdr!), expected);
  assert.deepEqual(sorobanAuths(fixture['classic-muxed'].transaction.envelopeXdr), []);
});

test('auth nonce is taken only when the sender authorized exactly one nonce', () => {
  const auths = [{ address: PAYER, nonce: '1', expirationLedger: 10 }, { address: PAY_TO, nonce: '2', expirationLedger: 10 }];
  assert.equal(authNonceFor(auths, PAYER), '1');
  assert.equal(authNonceFor([...auths, { address: PAYER, nonce: '3', expirationLedger: 10 }], PAYER), null);
  assert.equal(authNonceFor(auths, SPONSOR), null);
  assert.equal(authNonceFor(auths, null), null);
});

test('address-v2 credentials from a live facilitator settlement yield the payer nonce (E11)', () => {
  const live = JSON.parse(readFileSync(new URL('./fixtures/x402-settlement-address-v2.json', import.meta.url), 'utf8'));
  const auths = sorobanAuths(live.envelopeXdr);
  assert.deepEqual(auths, [{ address: live.payer, nonce: live.nonce, expirationLedger: live.expirationLedger }]);
  assert.equal(authNonceFor(auths, live.payer), live.nonce);
});
