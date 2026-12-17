import { writeFile, mkdir } from 'node:fs/promises';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { reconcileManifest, type ManifestRow } from '../src/manifest.ts';
import { toEvidenceJson } from '../src/evidence.ts';
import { NETWORK } from './server.ts';
import { env, startLive } from './live.ts';

const OUT = new URL('../../../docs/evidence/', import.meta.url);
const PRICE = { '/weather': 100000n, '/report': 200000n } as const;
const COUNT = Number(process.env.COUNT ?? 50);

const live = await startLive([
  { merchantId: 'live-acme', payTo: env('MERCHANT_PAY_TO') },
  { merchantId: 'live-globex', payTo: env('MERCHANT2_PAY_TO') },
]);
const rows: ManifestRow[] = [];
for (let i = 0; i < COUNT; i++) {
  const m = live.merchants[i % 2];
  const endpoint = i % 4 < 2 ? '/weather' : '/report';
  const paid = await live.pay(m, endpoint);
  rows.push({
    id: `m${i + 1}`, endpoint, network: NETWORK, asset: USDC_TESTNET_ADDRESS, payTo: m.payTo, payer: live.payer,
    amount: PRICE[endpoint], txHash: paid.txHash, error: paid.txHash ? null : `HTTP ${paid.status}`,
  });
  console.log(`${i + 1}/${COUNT} ${m.merchantId}${endpoint} -> ${paid.txHash ?? `no settlement (HTTP ${paid.status})`}`);
}
await mkdir(OUT, { recursive: true });
await writeFile(new URL('d2-manifest.json', OUT), toEvidenceJson({ createdAt: live.startedAt, rows }));

const unsettled = rows.filter(r => !r.txHash).length;
await live.ingestUntil(async () => (await reconcileManifest(live.db, rows)).summary.missing === unsettled, 180_000);
const report = await reconcileManifest(live.db, rows);
await writeFile(new URL('d2-manifest-report.json', OUT), toEvidenceJson({ generatedAt: new Date(), merchants: live.merchants.map(m => m.merchantId), ...report }));
await live.close();
console.log(`${report.summary.matched}/${report.summary.rows} matched, ${report.summary.mismatch} mismatch, ${report.summary.missing} missing — docs/evidence/d2-manifest-report.json`);
process.exitCode = report.summary.allMatched ? 0 : 1;
