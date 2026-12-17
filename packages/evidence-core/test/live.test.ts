import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, Memo } from '@stellar/stellar-sdk';
import { migrate } from '../src/db.ts';
import { ingestOnce } from '../src/ingest.ts';
import { transfersByTx } from '../src/ledger.ts';
import { stellarRpc } from '../src/rpc.ts';
import { testDb } from './helpers.ts';

const RPC_URL = process.env.RPC_URL || 'https://soroban-testnet.stellar.org';
const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const DAY1 = { ledger: 6125351, tx: 'b516f449af346bb2f015a770d36c395de438ff4eb242219470f4d209795f2c8d',
  from: 'GB6F2S2RIMXEOSVWD3I4B5KCRP4IN2DNHA57P5JWGQ3EOM42Y4PRPYZB', to: 'GDGUVTA5PHP2Y35U7OFZLNOOBY4PBDRMLJ23FL6J7CGPLCKWBO5M7RVY' };

async function ingestFor(address: string, startLedger: number) {
  const { db, drop } = await testDb();
  await migrate(db);
  const rpc = stellarRpc(RPC_URL);
  const report = await ingestOnce({ db, rpc, stream: `live-${randomBytes(4).toString('hex')}`, watch: { contractIds: [NATIVE_SAC], addresses: [address] }, startLedger });
  return { db, drop, report };
}

test('live testnet (read-only): the day-1 classic payment is re-ingested from the public RPC', { skip: !process.env.LIVE }, async t => {
  const health = await stellarRpc(RPC_URL).getHealth();
  if (health.oldestLedger > DAY1.ledger) return t.skip(`day-1 ledger ${DAY1.ledger} is out of retention (oldest ${health.oldestLedger})`);
  const { db, drop, report } = await ingestFor(DAY1.to, DAY1.ledger - 1);
  try {
    console.log(JSON.stringify(report));
    const [row] = await transfersByTx(db, DAY1.tx);
    assert.equal(row.amount, 12345678n);
    assert.equal(row.toMuxedId, '424242');
    assert.deepEqual([row.memoType, row.memo], ['text', 'revrecon-day1']);
    assert.equal(row.feePayer, DAY1.from);
    assert.ok(report.lastLedger! >= health.latestLedger);
  } finally { await drop(); }
});

test('live testnet (writes, opt-in): a new classic payment to a watched address is ingested', { skip: !process.env.LIVE_WRITE }, async () => {
  const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
  const a = Keypair.random(), b = Keypair.random();
  for (const k of [a, b]) {
    const r = await fetch(`https://friendbot.stellar.org?addr=${k.publicKey()}`);
    assert.ok(r.ok, `friendbot ${r.status}`);
  }
  const tx = new TransactionBuilder(await horizon.loadAccount(a.publicKey()), { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: b.publicKey(), asset: Asset.native(), amount: '1.2345678' }))
    .addMemo(Memo.text('sorobanpulse-live')).setTimeout(60).build();
  tx.sign(a);
  const sent = await horizon.submitTransaction(tx);
  console.log(`https://stellar.expert/explorer/testnet/tx/${sent.hash}`);
  const { db, drop } = await ingestFor(b.publicKey(), sent.ledger - 1);
  try {
    const [row] = await transfersByTx(db, sent.hash);
    assert.equal(row.amount, 12345678n);
    assert.equal(row.memoType, 'text');
    assert.equal(row.feePayer, a.publicKey());
  } finally { await drop(); }
});
