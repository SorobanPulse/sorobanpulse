import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { toEvidenceJson, upsertEnv } from '../src/evidence.ts';

test('evidence JSON writes bigints as decimal strings and dates as ISO', () => {
  const json = toEvidenceJson({ amount: 2n ** 100n, at: new Date('2026-12-07T00:00:00Z') });
  assert.deepEqual(JSON.parse(json), { amount: '1267650600228229401496703205376', at: '2026-12-07T00:00:00.000Z' });
});

test('evidence JSON refuses to contain a secret seed', () => {
  const secret = Keypair.random().secret();
  assert.throws(() => toEvidenceJson({ note: `oops ${secret}` }), /secret/);
  assert.ok(!String((() => { try { toEvidenceJson({ secret }); } catch (e) { return (e as Error).message; } })()).includes(secret));
});

test('public keys are allowed in evidence', () => {
  assert.doesNotThrow(() => toEvidenceJson({ payer: Keypair.random().publicKey() }));
});

test('upsertEnv replaces existing keys and appends new ones, keeping the rest', () => {
  const before = 'DATABASE_URL=postgres://x\n# note\nPAYER_SECRET=old\n';
  assert.equal(upsertEnv(before, { PAYER_SECRET: 'new', MERCHANT_PAY_TO: 'G1' }),
    'DATABASE_URL=postgres://x\n# note\nPAYER_SECRET=new\nMERCHANT_PAY_TO=G1\n');
  assert.equal(upsertEnv('', { A: '1' }), 'A=1\n');
});
