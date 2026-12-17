import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { x402Client, wrapFetchWithPayment } from '@x402/fetch';
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { migrate, stellarRpc, ingestOnce, type RunReport } from '@sorobanpulse/evidence-core';
import { migrateSorobanpulse } from '../src/capture.ts';
import { createMerchant, NETWORK } from './server.ts';

export const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required (run npm run setup:accounts)`); return v; };
export interface LiveMerchant { merchantId: string; payTo: string; stream: string; url: string }

export async function startLive(configs: { merchantId: string; payTo: string }[]) {
  const db = new pg.Pool({ connectionString: env('DATABASE_URL') });
  await migrate(db);
  await migrateSorobanpulse(db);
  const rpc = stellarRpc(process.env.RPC_URL || 'https://soroban-testnet.stellar.org');
  const startLedger = (await rpc.getHealth()).latestLedger;
  const startedAt = new Date();
  const facilitator = new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL || 'https://x402.org/facilitator' });
  const servers = configs.map(c => createMerchant({ db, ...c, facilitator }).listen(0));
  await Promise.all(servers.map(s => once(s, 'listening')));
  const merchants: LiveMerchant[] = configs.map((c, i) => ({ ...c, stream: `live-${c.merchantId}`, url: `http://127.0.0.1:${(servers[i].address() as AddressInfo).port}` }));
  const signer = createEd25519Signer(env('PAYER_SECRET'), NETWORK);
  const paidFetch = wrapFetchWithPayment(fetch, new x402Client().register('stellar:*', new ExactStellarScheme(signer)));

  async function pay(m: LiveMerchant, path: string): Promise<{ status: number; txHash: string | null }> {
    const res = await paidFetch(m.url + path).catch(err => { console.error(`pay ${path}: ${err instanceof Error ? err.message : err}`); return null; });
    const header = res?.headers.get('PAYMENT-RESPONSE');
    return { status: res?.status ?? 0, txHash: header ? decodePaymentResponseHeader(header).transaction : null };
  }

  async function ingestAll(streamSuffix = ''): Promise<RunReport[]> {
    const reports: RunReport[] = [];
    for (const m of merchants) {
      reports.push(await ingestOnce({ db, rpc, stream: m.stream + streamSuffix, watch: { contractIds: [USDC_TESTNET_ADDRESS], addresses: [m.payTo] }, startLedger }));
    }
    return reports;
  }

  async function ingestUntil(done: () => Promise<boolean>, timeoutMs: number): Promise<number> {
    let inserted = 0;
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
      inserted += (await ingestAll()).reduce((a, r) => a + r.inserted, 0);
      if (await done()) break;
      await sleep(2000);
    }
    return inserted;
  }

  async function close(): Promise<void> {
    for (const s of servers) s.close();
    await db.end();
  }

  return { db, facilitator, merchants, payer: signer.address, startedAt, pay, ingestAll, ingestUntil, close };
}
