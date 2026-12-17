import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import { migrate, withTx, writePage, type Transfer } from '@sorobanpulse/evidence-core';
import { reconcileManifest, type ManifestRow } from '../src/manifest.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const NET = 'stellar:testnet';
const tx = (n: number) => n.toString(16).padStart(64, '0');

const transfer = (n: number, amount = 100000n): Transfer => ({
  eventId: `${String((100n << 32n) | (BigInt(n) << 12n)).padStart(19, '0')}-0000000000`, ledger: 100, closedAt: new Date('2026-12-14T12:00:00Z'),
  txHash: tx(n), opIndex: 0, contractId: SAC, kind: 'transfer', asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  from: PAYER, to: PAY_TO, amount, toMuxedId: null, memoType: 'none', memo: null, feePayer: PAY_TO, feeCharged: 100n, authNonce: null,
});
const row = (n: number, o: Partial<ManifestRow> = {}): ManifestRow => ({
  id: `m${n}`, endpoint: '/weather', network: NET, asset: SAC, payTo: PAY_TO, payer: PAYER, amount: 100000n, txHash: tx(n), error: null, ...o,
});

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => {
  ({ db, drop } = await testDb());
  await migrate(db);
  await withTx(db, c => writePage(c, { transfers: [1, 2, 3].map(n => transfer(n)).concat(transfer(4, 99999n)), issues: [], checkpoint: { stream: 'manifest-test', lastLedger: 120, cursor: null } }));
});
after(() => drop());

test('every manifest row with its transfer on the ledger is MATCHED with a stellar.expert link', async () => {
  const r = await reconcileManifest(db, [row(1), row(2), row(3)]);
  assert.deepEqual(r.summary, { rows: 3, matched: 3, mismatch: 0, missing: 0, allMatched: true });
  assert.equal(r.results[0].stellarExpert, `https://stellar.expert/explorer/testnet/tx/${tx(1)}`);
  assert.equal(r.results[0].ledgerClosedAt?.toISOString(), '2026-12-14T12:00:00.000Z');
});

test('a payment that never reached the ledger is MISSING and the manifest fails', async () => {
  const r = await reconcileManifest(db, [row(1), row(9), row(10, { txHash: null, error: 'HTTP 402' })]);
  assert.deepEqual(r.results.map(x => x.status), ['MATCHED', 'MISSING', 'MISSING']);
  assert.equal(r.results[2].stellarExpert, null);
  assert.equal(r.summary.allMatched, false);
});

test('an on-chain amount different from the manifest is MISMATCH(amount)', async () => {
  const [x] = (await reconcileManifest(db, [row(4)])).results;
  assert.equal(x.status, 'MISMATCH');
  assert.deepEqual(x.reasons, ['amount']);
  assert.equal(x.transferEventId, transfer(4).eventId);
});

test('an empty manifest does not pass', async () => {
  assert.equal((await reconcileManifest(db, [])).summary.allMatched, false);
});
