import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import type { FacilitatorClient } from '@x402/core/server';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { migrate } from '@sorobanpulse/evidence-core';
import { migrateSorobanpulse } from '../src/capture.ts';
import { createMerchant } from '../demo/server.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

const PAY_TO = Keypair.random().publicKey();
const facilitator: FacilitatorClient = {
  getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'stellar:testnet', extra: { areFeesSponsored: true } }], extensions: [], signers: {} }),
  verify: async () => { throw new Error('not used'); },
  settle: async () => { throw new Error('not used'); },
};

let db: pg.Pool;
let drop: () => Promise<void>;
let http: Server;
let base: string;
before(async () => {
  ({ db, drop } = await testDb());
  await migrate(db); await migrateSorobanpulse(db);
  ({ http, base } = await start(db));
});
after(async () => { http.close(); await drop(); });

async function start(pool: pg.Pool) {
  const http = createMerchant({ db: pool, merchantId: 'm1', payTo: PAY_TO, facilitator, facilitatorLabel: 'stub' }).listen(0);
  await new Promise(r => http.once('listening', r));
  return { http, base: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

test('unpaid request gets 402 naming stellar:testnet, the USDC contract and payTo', async () => {
  const res = await fetch(`${base}/weather`);
  assert.equal(res.status, 402);
  const [accept] = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!).accepts;
  assert.equal(accept.scheme, 'exact');
  assert.equal(accept.network, 'stellar:testnet');
  assert.equal(accept.asset, USDC_TESTNET_ADDRESS);
  assert.equal(accept.payTo, PAY_TO);
  assert.equal(accept.amount, '100000');
});

test('an unpaid request is captured as a request and a quote', async () => {
  await db.query('truncate merchant_events');
  await fetch(`${base}/weather?city=paris`);
  const { rows } = await db.query('select kind, endpoint, amount::text, facilitator from merchant_events order by id');
  assert.deepEqual(rows, [
    { kind: 'request', endpoint: '/weather', amount: null, facilitator: 'stub' },
    { kind: 'quoted', endpoint: '/weather', amount: '100000', facilitator: 'stub' },
  ]);
});

test('the report route settles upfront', async () => {
  const res = await fetch(`${base}/report`);
  const [accept] = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!).accepts;
  assert.equal(accept.amount, '200000');
  assert.equal(accept.extra.paymentFlow, 'upfront');
});

test('capture failures never change the merchant response', async () => {
  const dead = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await dead.end();
  const original = console.error;
  console.error = () => {};
  try {
    const s = await start(dead);
    const res = await fetch(`${s.base}/weather`);
    s.http.close();
    assert.equal(res.status, 402);
    assert.ok(res.headers.get('PAYMENT-REQUIRED'));
  } finally { console.error = original; }
});
