import { writeFile, mkdir } from 'node:fs/promises';
import { transfersByTx, type Transfer } from '@sorobanpulse/evidence-core';
import { matchSettlements } from '../src/match.ts';
import { toEvidenceJson } from '../src/evidence.ts';
import { explorerTx } from '../src/manifest.ts';
import { NETWORK } from './server.ts';
import { env, startLive } from './live.ts';

const OUT = new URL('../../../docs/evidence/day5-gate.json', import.meta.url);
const live = await startLive([{ merchantId: 'gate', payTo: env('MERCHANT_PAY_TO') }]);
const [merchant] = live.merchants;

const paid = await live.pay(merchant, '/weather');
const settledAt = Date.now();
if (!paid.txHash) throw new Error(`paid request failed: HTTP ${paid.status}`);
const txHash = paid.txHash;
console.log(`settled ${txHash}`);

let transfer: Transfer | undefined;
const ingestStart = Date.now();
const ingested = await live.ingestUntil(async () => { [transfer] = await transfersByTx(live.db, txHash); return Boolean(transfer); }, 60_000);
const settleToIngestedMs = transfer ? Date.now() - settledAt : null;
const match = (await matchSettlements(live.db, merchant.merchantId, NETWORK)).filter(m => m.txHash === txHash);
const supported = await live.facilitator.getSupported();
const facilitatorSigners = Object.entries(supported.signers).filter(([k]) => k.startsWith('stellar:')).flatMap(([, v]) => v);
const merchantEvents = (await live.db.query(
  'select kind, occurred_at, network, asset, pay_to, amount::text, payer, payment_id, tx_hash from merchant_events where merchant_id = $1 and occurred_at >= $2 order by id',
  [merchant.merchantId, live.startedAt])).rows;

await mkdir(new URL('.', OUT), { recursive: true });
await writeFile(OUT, toEvidenceJson({
  txHash, stellarExpert: explorerTx(txHash), merchantEvents, transfer: transfer ?? null, match,
  feePayerIsFacilitator: transfer ? facilitatorSigners.includes(transfer.feePayer) : null,
  settleToIngestedMs, ingestEventsPerSec: ingested / ((Date.now() - ingestStart) / 1000),
}));
await live.close();
console.log(`match: ${match[0]?.status ?? 'none'} — evidence: docs/evidence/day5-gate.json`);
process.exitCode = match[0]?.status === 'MATCHED' ? 0 : 1;
