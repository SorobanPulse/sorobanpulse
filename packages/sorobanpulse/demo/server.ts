import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { migrate } from '@sorobanpulse/evidence-core';
import { paymentMiddlewareFromHTTPServer, x402ResourceServer, x402HTTPResourceServer } from '@x402/express';
import type { FacilitatorClient } from '@x402/core/server';
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import { captureHooks, captureRequests, CAPTURE_EXTENSION, migrateSorobanpulse } from '../src/capture.ts';
import { dashboardRouter } from '../src/dashboard.ts';

export const NETWORK = 'stellar:testnet' as const;

export interface MerchantOptions {
  db: pg.Pool;
  merchantId: string;
  payTo: string;
  facilitator: FacilitatorClient;
  facilitatorLabel?: string;
}

export function createMerchant(o: MerchantOptions): express.Express {
  const capture = { merchantId: o.merchantId, facilitator: o.facilitatorLabel };
  const server = captureHooks(new x402ResourceServer(o.facilitator).register(NETWORK, new ExactStellarScheme()), o.db, capture);
  const offer = (price: string, extra?: Record<string, unknown>) =>
    ({ accepts: { scheme: 'exact', price, network: NETWORK, payTo: o.payTo, extra }, extensions: { [CAPTURE_EXTENSION]: {} } });
  const http = captureRequests(new x402HTTPResourceServer(server, {
    'GET /weather': { ...offer('$0.01'), description: 'Weather forecast' },
    'GET /report': { ...offer('$0.02', { paymentFlow: 'upfront' }), description: 'Market report (settles before the handler)' },
  }), o.db, capture);
  const app = express();
  app.use(paymentMiddlewareFromHTTPServer(http));
  app.get('/weather', (_req, res) => { res.json({ forecast: 'sunny' }); });
  app.get('/report', (req, res) => {
    if (req.query.fail === '1') return void res.status(500).json({ error: 'report generator failed' });
    res.json({ report: 'all markets up' });
  });
  return app;
}

export async function freshSchema(name: string): Promise<pg.Pool> {
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`drop schema if exists ${name} cascade; create schema ${name}`);
  await admin.end();
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${name}` });
  await migrate(pool);
  await migrateSorobanpulse(pool);
  return pool;
}

export async function startDashboard(db: pg.Pool, merchants: { merchantId: string; stream: string }[], port = Number(process.env.DASHBOARD_PORT ?? 0)) {
  const config = Object.fromEntries(merchants.map(m => [m.merchantId, { stream: m.stream, password: randomBytes(12).toString('base64url') }]));
  const server = express().use(dashboardRouter({ db, network: NETWORK, merchants: config })).listen(port, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const auth = (id: string) => `Basic ${Buffer.from(`${id}:${config[id].password}`).toString('base64')}`;
  const logins = () => merchants.map(m => `  ${url}  user: ${m.merchantId}  password: ${config[m.merchantId].password}`).join('\n');
  return { url, auth, logins, close: () => server.close() };
}
