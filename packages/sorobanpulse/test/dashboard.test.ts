import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import { migrate, withTx, writePage, type Transfer } from '@sorobanpulse/evidence-core';
import { insertMerchantEvent, migrateSorobanpulse, type MerchantEvent } from '../src/capture.ts';
import { dashboardRouter, toCsv, CSV_COLUMNS } from '../src/dashboard.ts';
import type { RequestItem } from '../src/reconcile.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const NET = 'stellar:testnet';
const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const PAY_TO_B = Keypair.random().publicKey();
const SPONSOR = Keypair.random().publicKey();
const XSS = '<img src=x onerror=alert(1)>';
const merchants = { acme: { password: 'pw-acme', stream: 's-acme' }, globex: { password: 'pw-globex', stream: 's-globex' }, empty: { password: 'pw-empty', stream: 's-empty' } };
const errors: unknown[] = [];

let db: pg.Pool;
let drop: () => Promise<void>;
let server: Server;
let base: string;
const tx = (n: number) => n.toString(16).padStart(64, '0');
const transfer = (n: number, o: Partial<Transfer> = {}): Transfer => ({
  eventId: `${String(n).padStart(19, '0')}-0000000000`, ledger: 400, closedAt: new Date('2026-12-14T10:00:00Z'), txHash: tx(n), opIndex: 0,
  contractId: SAC, kind: 'transfer', asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', from: PAYER, to: PAY_TO,
  amount: 100000n, toMuxedId: null, memoType: 'none', memo: null, feePayer: SPONSOR, feeCharged: 100n, authNonce: null, ...o,
});
const ev = (merchantId: string, kind: MerchantEvent['kind'], o: Partial<MerchantEvent>) => insertMerchantEvent(db, {
  merchantId, eventKey: randomUUID(), kind, endpoint: '/weather', facilitator: 'https://x402.org/facilitator',
  network: NET, asset: SAC, payTo: PAY_TO, amount: 100000n, payer: PAYER, ...o,
});

async function paid(merchantId: string, n: number, o: Partial<MerchantEvent> = {}, rejected = false) {
  await ev(merchantId, 'verified', { paymentId: `pay_${n}`, ...o });
  await ev(merchantId, 'settled', { paymentId: `pay_${n}`, txHash: tx(n), ...o });
  if (rejected) await ev(merchantId, 'canceled', { paymentId: `pay_${n}`, reason: 'handler_failed', httpStatus: 500, message: XSS, ...o });
}

before(async () => {
  ({ db, drop } = await testDb());
  await migrate(db);
  await migrateSorobanpulse(db);
  await withTx(db, c => writePage(c, { transfers: [transfer(1), transfer(2), transfer(3), transfer(9, { to: PAY_TO_B })], issues: [], checkpoint: { stream: 's-acme', lastLedger: 450, cursor: null } }));
  await paid('acme', 1);
  await paid('acme', 2);
  await paid('acme', 3, { endpoint: `/${XSS}` }, true);
  await paid('globex', 9, { payTo: PAY_TO_B, endpoint: '/data' });
  const app = express();
  app.use('/dash', dashboardRouter({ db, network: NET, merchants, onError: e => errors.push(e) }));
  server = app.listen(0);
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dash`;
});
after(async () => { server.close(); await drop(); });

const auth = (id: string, pw = merchants[id as keyof typeof merchants]?.password ?? 'x') => ({ authorization: `Basic ${Buffer.from(`${id}:${pw}`).toString('base64')}` });
const page = async (id: string) => (await fetch(`${base}/`, { headers: auth(id) })).text();
const resolve = (id: string, key: string, action: string, headers: Record<string, string> = {}) => fetch(`${base}/resolve`, {
  method: 'POST', redirect: 'manual', body: new URLSearchParams({ key, action, note: 'refunded via support' }),
  headers: { ...auth(id), 'content-type': 'application/x-www-form-urlencoded', ...headers },
});

test('no credentials, a wrong password or an unknown merchant get 401 with a Basic challenge', async () => {
  for (const headers of [{}, auth('acme', 'nope'), auth('nobody', 'pw-acme'), auth('__proto__', 'x'), { authorization: 'Bearer abc' }]) {
    const res = await fetch(`${base}/`, { headers });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /^Basic realm=/);
  }
  assert.equal((await fetch(`${base}/export.csv`)).status, 401);
});

test('dashboard shows receipts with settlement time, endpoint and payer attribution, and the queue with its source error', async () => {
  const html = await page('acme');
  assert.match(html, /<caption>Settled receipts<\/caption>/);
  assert.match(html, /2026-12-14T10:00:00\.000Z/);
  assert.match(html, /<td>\/weather<\/td><td>2<\/td><td>2<\/td><td>0\.0200000<\/td>/);
  assert.ok(html.includes(PAYER));
  assert.match(html, /PAID_BUT_REJECTED/);
  assert.match(html, /handler_failed \(HTTP 500\)/);
});

test('attacker-controlled strings are HTML-escaped', async () => {
  const html = await page('acme');
  assert.ok(!html.includes(XSS));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('page has lang, title, main landmark, skip link, captioned tables with scoped headers and labelled resolve controls', async () => {
  const html = await page('acme');
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>[^<]+<\/title>/);
  assert.match(html, /<a class="skip" href="#main">/);
  assert.match(html, /<main id="main">/);
  assert.equal((html.match(/<table>/g) ?? []).length, (html.match(/<caption>/g) ?? []).length);
  assert.equal((html.match(/<th(?: |>)/g) ?? []).length, (html.match(/<th scope="(?:col|row)">/g) ?? []).length);
  const ids = [...html.matchAll(/<select id="([^"]+)"/g)].map(m => m[1]);
  assert.ok(ids.length > 0);
  for (const id of ids) assert.match(html, new RegExp(`<label for="${id}">`));
  assert.match(html, /<button type="submit">Resolve<\/button>/);
  assert.doesNotMatch(html, /<script/);
});

test('merchant credentials cannot view, export or resolve another merchant\'s items', async () => {
  const html = await page('globex');
  assert.ok(!html.includes('/weather'));
  assert.ok(html.includes('/data'));
  const csv = await (await fetch(`${base}/export.csv`, { headers: auth('globex') })).text();
  assert.ok(!csv.includes('/weather'));
  assert.equal((await resolve('globex', `pid:pay_3:${PAYER}`, 'refund')).status, 404);
  assert.match(await page('acme'), /PAID_BUT_REJECTED/);
});

test('cross-site resolve POSTs are rejected', async () => {
  const key = `pid:pay_3:${PAYER}`;
  assert.equal((await resolve('acme', key, 'refund', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await resolve('acme', key, 'refund', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.match(await page('acme'), /<caption>Open queue<\/caption>[\s\S]*PAID_BUT_REJECTED/);
});

test('resolve validates the action and key, resolves once, then the queue shows its empty state', async () => {
  const key = `pid:pay_3:${PAYER}`;
  const origin = new URL(base).origin;
  assert.equal((await resolve('acme', key, 'steal', { origin })).status, 400);
  assert.equal((await resolve('acme', 'pid:nope', 'refund', { origin })).status, 404);
  const ok = await resolve('acme', key, 'refund', { origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/dash/');
  assert.equal((await resolve('acme', key, 'deliver', { origin })).status, 409);
  const html = await page('acme');
  assert.match(html, /No open items/);
  assert.match(html, /<caption>Resolved<\/caption>[\s\S]*refund[\s\S]*handler_failed \(HTTP 500\)[\s\S]*refunded via support/);
});

test('a merchant with no events sees empty states and a header-only CSV', async () => {
  const html = await page('empty');
  for (const msg of ['No settled receipts yet', 'No open items', 'No resolved items', 'No paid requests yet']) assert.ok(html.includes(msg), msg);
  const res = await fetch(`${base}/export.csv`, { headers: auth('empty') });
  assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="sorobanpulse-empty\.csv"/);
  assert.equal(await res.text(), `${CSV_COLUMNS.join(',')}\r\n`);
});

test('CSV export lists receipts with settlement time and integer amounts', async () => {
  const csv = await (await fetch(`${base}/export.csv`, { headers: auth('acme') })).text();
  const [header, ...rows] = csv.trimEnd().split('\r\n');
  assert.equal(header, CSV_COLUMNS.join(','));
  const row = rows.find(r => r.startsWith(`pid:pay_1:${PAYER},PAID_DELIVERED,`));
  assert.ok(row);
  assert.ok(row.includes(',100000,100000,2026-12-14T10:00:00.000Z,'));
  assert.ok(row.includes(`,${PAYER},https://x402.org/facilitator,${SPONSOR},`));
});

test('a database error gives a generic 500 without internals', async () => {
  const broken = { query: () => Promise.reject(new Error('connect ECONNREFUSED postgres://admin:hunter2@db:5432/prod')) } as unknown as pg.Pool;
  const app = express().use(dashboardRouter({ db: broken, network: NET, merchants, onError: e => errors.push(e) }));
  const s = app.listen(0);
  await once(s, 'listening');
  const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/`, { headers: auth('acme') });
  s.close();
  const body = await res.text();
  assert.equal(res.status, 500);
  assert.equal(body, 'Internal error');
  assert.ok(errors.length > 0);
});

const item = (o: Partial<RequestItem>): RequestItem => ({
  key: 'k', status: 'PAID_DELIVERED', reasons: [], endpoint: '/weather', payer: PAYER, facilitator: null, paymentId: null, network: NET,
  asset: SAC, payTo: PAY_TO, amount: 1n, attempts: 1, txHashes: [], transfers: [], feeSponsor: null, settledAt: null, sourceErrors: [], resolution: null, ...o,
});

test('CSV amounts above 2^53 stay exact integers', () => {
  const big = 2n ** 53n + 1n;
  const csv = toCsv([item({ amount: big, transfers: [transfer(1, { amount: big })] })]);
  assert.ok(csv.includes(',9007199254740993,9007199254740993,'));
});

test('CSV cells that start with = + - @ tab or CR are neutralized, and commas, quotes and newlines are quoted', () => {
  const csv = toCsv([item({ key: '=HYPERLINK("http://evil")', endpoint: '+1', payer: '-2', facilitator: '@SUM(A1)', paymentId: '\tx', sourceErrors: ['a,b', 'say "hi"\nbye'] })]);
  const row = csv.split('\r\n')[1];
  assert.ok(row.startsWith(`"'=HYPERLINK(""http://evil"")",PAID_DELIVERED,'+1,'-2,'@SUM(A1),`));
  assert.ok(csv.includes(`'\tx`));
  assert.ok(csv.includes('"a,b; say ""hi""\nbye"'));
});
