import { writeFile } from 'node:fs/promises';
import { reconcile, STATUSES, type Totals } from '../src/reconcile.ts';
import { replay, syntheticFixture, type ReplayMerchant } from '../src/replay.ts';
import { toCsv } from '../src/dashboard.ts';
import { toEvidenceJson } from '../src/evidence.ts';
import { freshSchema, startDashboard } from './server.ts';

const OUT = new URL('../../../docs/evidence/', import.meta.url);
const serve = !process.argv.includes('--no-serve');
const fixture = syntheticFixture(2026);
const [acme] = fixture.merchants;
const opts = (m: ReplayMerchant) => ({ network: fixture.network, stream: m.stream });
const db = await freshSchema('sorobanpulse_demo');

console.log('1. pay → settle → service fails: 2,000 merchant and ledger events for two isolated merchants');
const first = await replay(db, fixture, { orderSeed: 1 });

console.log('2. detector flags');
const detector: Record<string, unknown> = {};
for (const m of fixture.merchants) {
  const r = await reconcile(db, m.merchantId, opts(m));
  const counts = Object.fromEntries(STATUSES.map(s => [s, r.totals.byStatus[s].count]));
  const flagged = r.queue.filter(i => i.status === 'PAID_BUT_REJECTED').slice(0, 3)
    .map(i => ({ key: i.key, endpoint: i.endpoint, payer: i.payer, txHashes: i.txHashes, sourceErrors: i.sourceErrors }));
  detector[m.merchantId] = { counts, expected: fixture.expected[m.merchantId], openQueue: r.queue.length, flagged };
  console.log(`   ${m.merchantId}: ${r.queue.length} open — ${STATUSES.map(s => `${s} ${counts[s]}`).join(', ')}`);
}
const detectorExact = fixture.merchants.every(m => STATUSES.every(s => first.totals[m.merchantId].byStatus[s].count === fixture.expected[m.merchantId][s]));

console.log('3. resolve a paid-but-rejected request through the dashboard');
const dash = await startDashboard(db, fixture.merchants, serve ? Number(process.env.DASHBOARD_PORT ?? 4402) : 0);
const target = (await reconcile(db, acme.merchantId, opts(acme))).queue.find(i => i.status === 'PAID_BUT_REJECTED' && i.sourceErrors.some(e => e.includes('HTTP 500')));
if (!target) throw new Error('fixture has no upfront paid-but-rejected request');
const res = await fetch(new URL('resolve', dash.url), {
  method: 'POST', redirect: 'manual', body: new URLSearchParams({ key: target.key, action: 'refund', note: 'refunded: report generator failed' }),
  headers: { authorization: dash.auth(acme.merchantId), 'content-type': 'application/x-www-form-urlencoded', origin: new URL(dash.url).origin },
});
console.log(`   POST /resolve ${target.key} refund → HTTP ${res.status} (source errors kept: ${target.sourceErrors.join('; ')})`);

console.log('4. replay the same 2,000 events again, in a different order, on the same ledger');
const second = await replay(db, fixture, { orderSeed: 2 });
const withoutQueue = (t: Totals) => toEvidenceJson({ ...t, queue: null });
const identical = fixture.merchants.every(m => withoutQueue(first.totals[m.merchantId]) === withoutQueue(second.totals[m.merchantId]));
const queueBefore = first.totals[acme.merchantId].queue;
const queueAfter = second.totals[acme.merchantId].queue;
const resolutionKept = queueAfter.resolved === 1 && queueAfter.open === queueBefore.open - 1;
console.log(`   totals identical: ${identical}; ${acme.merchantId} queue ${queueBefore.open} open → ${queueAfter.open} open, ${queueAfter.resolved} resolved`);

const acmeItems = (await reconcile(db, acme.merchantId, opts(acme))).items;
await writeFile(new URL('d3-csv-sample.csv', OUT), toCsv(acmeItems));
const ok = detectorExact && res.status === 303 && identical && resolutionKept;
await writeFile(new URL('d3-demo.json', OUT), toEvidenceJson({
  generatedAt: new Date(), seed: fixture.seed, events: fixture.events, detector, detectorExact,
  resolve: { key: target.key, action: 'refund', httpStatus: res.status, sourceErrors: target.sourceErrors },
  replay: { first: first.totals, second: second.totals, identical, queueBefore, queueAfter }, ok,
}));
console.log(`\n${ok ? 'PASS' : 'FAIL'} — evidence: docs/evidence/d3-demo.json, docs/evidence/d3-csv-sample.csv`);
if (!serve) {
  dash.close();
  await db.end();
  process.exit(ok ? 0 : 1);
}
console.log(`\nDashboard (one login per merchant; Ctrl-C to stop):\n${dash.logins()}`);
