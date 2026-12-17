import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { reconcile, type Totals } from '../src/reconcile.ts';
import { toEvidenceJson } from '../src/evidence.ts';
import { explorerTx } from '../src/manifest.ts';
import { NETWORK, startDashboard } from './server.ts';
import { env, startLive, type LiveMerchant } from './live.ts';

const OUT = new URL('../../../docs/evidence/d3-live-demo.json', import.meta.url);
const live = await startLive([
  { merchantId: 'live-acme', payTo: env('MERCHANT_PAY_TO') },
  { merchantId: 'live-globex', payTo: env('MERCHANT2_PAY_TO') },
]);
const [acme, globex] = live.merchants;
const opts = (m: LiveMerchant) => ({ network: NETWORK, stream: m.stream });
const totals = async () => Object.fromEntries(await Promise.all(live.merchants.map(async m => [m.merchantId, (await reconcile(live.db, m.merchantId, opts(m))).totals] as [string, Totals])));

console.log('1. pay → settle → service fails (testnet)');
const payments = [];
for (const [m, path] of [[acme, '/weather'], [acme, '/report?fail=1'], [globex, '/weather']] as const) {
  const r = await live.pay(m, path);
  payments.push({ merchantId: m.merchantId, path, ...r });
  console.log(`   ${m.merchantId} GET ${path} → HTTP ${r.status} ${r.txHash ?? ''}`);
}

console.log('2. ingest closed ledgers until every settlement is on chain');
const settled = async (): Promise<string[]> => (await live.db.query(
  "select distinct tx_hash from merchant_events where kind = 'settled' and tx_hash is not null and occurred_at >= $1", [live.startedAt])).rows.map(r => r.tx_hash);
const landed = async () => {
  const hashes = await settled();
  const { rows } = await live.db.query('select count(distinct tx_hash)::int as n from transfers where tx_hash = any($1)', [hashes]);
  return hashes.length > 0 && rows[0].n === hashes.length;
};
await live.ingestUntil(landed, 120_000);
const runHashes = new Set(await settled());

console.log('3. detector flags');
const flagged = (await reconcile(live.db, acme.merchantId, opts(acme))).queue.filter(i => i.txHashes.some(h => runHashes.has(h)));
for (const i of flagged) console.log(`   ${i.status} ${i.key} ${i.endpoint} — ${i.sourceErrors.join('; ')}`);
if (!flagged.some(i => i.status === 'PAID_BUT_REJECTED')) {
  console.error('expected a PAID_BUT_REJECTED item for /report?fail=1');
  process.exitCode = 1;
}

const dash = await startDashboard(live.db, live.merchants, Number(process.env.DASHBOARD_PORT ?? 4402));
console.log(`4. resolve the flagged item in the dashboard (refund, deliver or write off); the demo continues once it is resolved:\n${dash.logins()}`);
const resolvedKeys = async () => (await live.db.query('select request_key from resolutions where merchant_id = $1 and request_key = any($2)',
  [acme.merchantId, flagged.map(i => i.key)])).rows.map(r => r.request_key);
while (flagged.length && (await resolvedKeys()).length < flagged.length) await sleep(2000);

console.log('5. replay: re-ingest the same ledgers under a new checkpoint stream');
const before = await totals();
const replayReports = await live.ingestAll(`-replay-${Date.now()}`);
const after = await totals();
const identical = toEvidenceJson(before) === toEvidenceJson(after);
console.log(`   inserted ${replayReports.reduce((a, r) => a + r.inserted, 0)}, duplicates ${replayReports.reduce((a, r) => a + r.duplicates, 0)}, totals identical: ${identical}`);

await writeFile(OUT, toEvidenceJson({
  startedAt: live.startedAt, payments, stellarExpert: [...runHashes].map(explorerTx),
  flagged, resolved: await resolvedKeys(), replay: { reports: replayReports, identical }, totals: after,
}));
dash.close();
await live.close();
console.log(`evidence: docs/evidence/d3-live-demo.json`);
if (!identical) process.exitCode = 1;
