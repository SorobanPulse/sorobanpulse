import { Keypair, Horizon, rpc, TransactionBuilder, Networks, Operation, Asset, Memo, MuxedAccount, Account, scValToNative, xdr } from '@stellar/stellar-sdk';

const RPC_URL = process.argv[2] ?? 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC_URL);
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');

const a = Keypair.random(), b = Keypair.random();
for (const k of [a, b]) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${k.publicKey()}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
}
const src = await horizon.loadAccount(a.publicKey());
const muxed = new MuxedAccount(new Account(b.publicKey(), '0'), '424242');
const tx = new TransactionBuilder(src, { fee: '1000', networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.payment({ destination: muxed.accountId(), asset: Asset.native(), amount: '1.2345678' }))
  .addMemo(Memo.text('revrecon-day1'))
  .setTimeout(60).build();
tx.sign(a);
const res = await horizon.submitTransaction(tx);
console.log('classic payment tx', res.hash, 'ledger', res.ledger);

const nativeSac = Asset.native().contractId(Networks.TESTNET);
await new Promise(r => setTimeout(r, 8000));
const ev = await server.getEvents({ startLedger: res.ledger, endLedger: res.ledger + 1, filters: [{ type: 'contract', contractIds: [nativeSac] }], limit: 200 });
const mine = ev.events.filter(e => e.txHash === res.hash);
console.log('events in tx:', mine.length);
for (const e of mine) console.log(JSON.stringify({ topics: e.topic.map(t => String(scValToNative(t))), value: scValToNative(e.value), opIndex: e.operationIndex, txIndex: e.transactionIndex, type: e.type }, (k, v) => typeof v === 'bigint' ? v.toString() : v));
const transfer = mine.find(e => scValToNative(e.topic[0]) === 'transfer');
console.log(transfer ? 'PASS: classic payment emitted a transfer event' : 'FAIL: no transfer event for classic payment');
process.exitCode = transfer ? 0 : 1;
