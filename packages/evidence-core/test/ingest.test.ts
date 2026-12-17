import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { Keypair, xdr, Address } from '@stellar/stellar-sdk';
import { migrate } from '../src/db.ts';
import { loadCheckpoint } from '../src/ledger.ts';
import { ingestOnce, buildFilters, type IngestOptions, type WatchConfig } from '../src/ingest.ts';
import type { RawEvent, RawTransaction } from '../src/rpc-types.ts';
import { fakeRpc, type FakeRpc } from './fake-rpc.ts';
import { makeEvent, makeTx } from './make.ts';
import { testDb } from './helpers.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let stream: string;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); });
after(() => drop());
beforeEach(async () => {
  stream = `ingest-${randomBytes(4).toString('hex')}`;
  await db.query('truncate transfers, checkpoints, ledger_gaps, ingest_issues');
});

const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const USDC = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const watch: WatchConfig = { contractIds: [SAC], addresses: [PAY_TO] };

function payments(specs: { ledger: number; index?: number; amount?: bigint }[]): { events: RawEvent[]; txs: Record<string, RawTransaction> } {
  const events = specs.map(s => makeEvent({ topics: ['transfer', { address: PAYER }, { address: PAY_TO }, USDC], value: { i128: s.amount ?? 1000n }, contractId: SAC, ledger: s.ledger, index: s.index }));
  return { events, txs: Object.fromEntries(events.map(e => [e.txHash, makeTx({ source: PAYER })])) };
}

const run = (rpc: FakeRpc, o: Partial<IngestOptions> = {}) => ingestOnce({ db, rpc, stream, watch, startLedger: 100, ...o });
const totals = async () => (await db.query('select count(*)::int n, coalesce(sum(amount), 0)::text s from transfers')).rows[0];
const getEventsCalls = (rpc: FakeRpc) => rpc.calls.filter(c => c.startsWith('getEvents'));
const seedCheckpoint = (lastLedger: number) =>
  db.query('insert into checkpoints (stream, last_ledger) values ($1, $2)', [stream, lastLedger]);

test('fresh database starts at startLedger and stores the page', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100 }, { ledger: 101 }, { ledger: 102 }]), oldestLedger: 50, latestLedger: 110 });
  const r = await run(rpc);
  assert.equal(r.status, 'ok'); assert.equal(r.inserted, 3); assert.equal(r.lastLedger, 110);
  assert.equal(getEventsCalls(rpc)[0], 'getEvents start=100');
  assert.equal((await loadCheckpoint(db, stream))?.lastLedger, 110);
});

test('start older than retention records RETENTION_EXCEEDED and resumes at oldestLedger', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 120 }]), oldestLedger: 100, latestLedger: 130 });
  const r = await run(rpc, { startLedger: 5 });
  assert.deepEqual(r.gaps, [{ fromLedger: 5, toLedger: 99, reason: 'RETENTION_EXCEEDED' }]);
  assert.equal(getEventsCalls(rpc)[0], 'getEvents start=100');
  const { rows } = await db.query('select from_ledger, to_ledger, reason from ledger_gaps where stream = $1', [stream]);
  assert.deepEqual(rows, [{ from_ledger: 5, to_ledger: 99, reason: 'RETENTION_EXCEEDED' }]);
  assert.equal(r.inserted, 1);
});

test('checkpoint older than retention on resume records a gap', async () => {
  await seedCheckpoint(50);
  const rpc = fakeRpc({ events: [], txs: {}, oldestLedger: 100, latestLedger: 130 });
  const r = await run(rpc);
  assert.deepEqual(r.gaps, [{ fromLedger: 51, toLedger: 99, reason: 'RETENTION_EXCEEDED' }]);
  assert.equal(getEventsCalls(rpc)[0], 'getEvents start=100');
});

test('empty range advances the checkpoint to latestLedger', async () => {
  const rpc = fakeRpc({ events: [], txs: {}, oldestLedger: 50, latestLedger: 110 });
  const r = await run(rpc);
  assert.equal(r.inserted, 0); assert.equal(r.lastLedger, 110);
  assert.equal((await loadCheckpoint(db, stream))?.lastLedger, 110);
});

test('events of one ledger split across pages are each stored once', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100, index: 0 }, { ledger: 100, index: 1 }, { ledger: 100, index: 2 }]), oldestLedger: 50, latestLedger: 110 });
  const r = await run(rpc, { pageLimit: 2 });
  assert.equal(r.inserted, 3); assert.equal(r.duplicates, 0);
});

test('a page of exactly pageLimit events triggers one more request', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100 }, { ledger: 101 }]), oldestLedger: 50, latestLedger: 110 });
  await run(rpc, { pageLimit: 2 });
  assert.equal(getEventsCalls(rpc).length, 2);
  assert.equal((await totals()).n, 2);
});

test('a catch-up longer than one scan window walks windows to latestLedger', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100 }, { ledger: 115 }, { ledger: 130 }]), oldestLedger: 50, latestLedger: 140 });
  const r = await run(rpc, { scanWindow: 10 });
  assert.equal(r.inserted, 3); assert.equal(r.lastLedger, 140);
  assert.deepEqual(getEventsCalls(rpc), [100, 110, 120, 130, 140].map(l => `getEvents start=${l}`));
});

test('an RPC that scans less than the requested window is never over-claimed', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100 }, { ledger: 125 }]), oldestLedger: 50, latestLedger: 130, scanCap: 10 });
  const r = await run(rpc, { scanWindow: 1000 });
  assert.equal(r.inserted, 2); assert.equal(r.lastLedger, 130);
  assert.deepEqual(getEventsCalls(rpc), [100, 110, 120, 130].map(l => `getEvents start=${l}`));
});

test('a full page keeps only ledgers it saw completely', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100 }, { ledger: 101 }, { ledger: 102 }]), oldestLedger: 50, latestLedger: 110 });
  const r = await run(rpc, { pageLimit: 2 });
  assert.equal(r.inserted, 3); assert.equal(r.duplicates, 0);
  assert.deepEqual(getEventsCalls(rpc), ['getEvents start=100', 'getEvents start=101', 'getEvents start=102']);
});

test('resume continues from the checkpoint without duplicates', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 100 }]), oldestLedger: 50, latestLedger: 110 });
  await run(rpc);
  const later = payments([{ ledger: 115, amount: 7n }]);
  const rpc2 = fakeRpc({ events: [...rpc.events, ...later.events], txs: { ...later.txs, ...payments([{ ledger: 100 }]).txs }, oldestLedger: 50, latestLedger: 120 });
  const r = await run(rpc2);
  assert.equal(r.inserted, 1); assert.equal(r.duplicates, 0);
  assert.equal(getEventsCalls(rpc2)[0], 'getEvents start=111');
});

test('RPC failure on page 2 keeps page 1; rerun matches an uninterrupted run', async () => {
  const data = payments([100, 101, 102, 103, 104].map((ledger, i) => ({ ledger, amount: BigInt(10 ** i) })));
  const mk = (o = {}) => fakeRpc({ ...data, oldestLedger: 50, latestLedger: 110, ...o });
  await assert.rejects(run(mk({ failGetEventsOnCall: 2 }), { pageLimit: 2 }), /rpc unavailable/);
  assert.deepEqual(await totals(), { n: 1, s: '1' });
  await run(mk(), { pageLimit: 2 });
  const resumed = await totals();
  await db.query('truncate transfers, checkpoints');
  await run(mk(), { pageLimit: 2 });
  assert.deepEqual(resumed, await totals());
  assert.deepEqual(resumed, { n: 5, s: '11111' });
});

test('RPC range rejection is recorded as RPC_RANGE_REJECTED and ingestion continues', async () => {
  const rpc = fakeRpc({ ...payments([{ ledger: 250 }]), oldestLedger: 100, latestLedger: 300 });
  const health = rpc.getHealth;
  rpc.getHealth = async () => { const h = await health(); rpc.oldestLedger = 200; return h; };
  const r = await run(rpc, { startLedger: 150 });
  assert.deepEqual(r.gaps, [{ fromLedger: 150, toLedger: 199, reason: 'RPC_RANGE_REJECTED' }]);
  assert.equal(r.inserted, 1);
  assert.deepEqual(getEventsCalls(rpc), ['getEvents start=150', 'getEvents start=200']);
});

test('a range rejection inside retention retries once with no gap', async () => {
  await seedCheckpoint(150);
  const rpc = fakeRpc({ ...payments([{ ledger: 160 }]), oldestLedger: 100, latestLedger: 200, rejectRangeOnCall: 1 });
  const r = await run(rpc);
  assert.deepEqual(r.gaps, []); assert.equal(r.inserted, 1);
  assert.deepEqual(getEventsCalls(rpc), ['getEvents start=151', 'getEvents start=151']);
});

test('more watched events in one ledger than pageLimit raises the limit for that window', async () => {
  const rpc = fakeRpc({ ...payments([0, 1, 2, 3, 4].map(index => ({ ledger: 100, index }))), oldestLedger: 50, latestLedger: 110 });
  const limits: number[] = [];
  const getEvents = rpc.getEvents;
  rpc.getEvents = r => { limits.push(r.limit); return getEvents(r); };
  const r = await run(rpc, { pageLimit: 2 });
  assert.equal(r.inserted, 5);
  assert.deepEqual(limits, [2, 4, 8]);
});

test('getTransaction NOT_FOUND fails the page without writing it', async () => {
  const { events } = payments([{ ledger: 100 }]);
  await assert.rejects(run(fakeRpc({ events, txs: {}, oldestLedger: 50, latestLedger: 110 })), /NOT_FOUND/);
  assert.equal((await totals()).n, 0);
  assert.equal(await loadCheckpoint(db, stream), null);
});

test('skipped topics and unparseable values are counted, never stored as transfers', async () => {
  const good = payments([{ ledger: 100 }]);
  const approve = makeEvent({ topics: ['approve', { address: PAYER }, { address: PAY_TO }], value: { i128: 5n }, ledger: 101 });
  const bad = makeEvent({ topics: ['transfer', { address: PAYER }, { address: PAY_TO }], value: 'oops', ledger: 102 });
  const r = await run(fakeRpc({ events: [...good.events, approve, bad], txs: good.txs, oldestLedger: 50, latestLedger: 110 }));
  assert.deepEqual(r.skipped, { approve: 1 }); assert.equal(r.issues, 1); assert.equal(r.inserted, 1);
  assert.equal((await db.query('select count(*)::int n from ingest_issues')).rows[0].n, 1);
});

test('start beyond latestLedger does nothing yet', async () => {
  const rpc = fakeRpc({ events: [], txs: {}, oldestLedger: 50, latestLedger: 110 });
  const r = await run(rpc, { startLedger: 200 });
  assert.equal(r.status, 'ok'); assert.deepEqual(r.gaps, []); assert.equal(getEventsCalls(rpc).length, 0);
  assert.equal(await loadCheckpoint(db, stream), null);
});

test('second concurrent ingester on the same stream reports locked', async () => {
  const data = payments([{ ledger: 100 }, { ledger: 101 }]);
  const mk = () => fakeRpc({ ...data, oldestLedger: 50, latestLedger: 110, healthDelayMs: 50 });
  const [a, b] = await Promise.all([run(mk()), run(mk())]);
  assert.deepEqual([a.status, b.status].sort(), ['locked', 'ok']);
  assert.equal((await totals()).n, 2);
});

test('a Soroban payment stores the payer`s auth nonce on the transfer', async () => {
  const e = makeEvent({ topics: ['transfer', { address: PAYER }, { address: PAY_TO }, USDC], value: { i128: 100000n }, contractId: SAC, ledger: 100 });
  const tx = makeTx({ source: Keypair.random().publicKey(), auths: [{ address: PAYER, nonce: 77n, expirationLedger: 200 }] });
  await run(fakeRpc({ events: [e], txs: { [e.txHash]: tx }, oldestLedger: 50, latestLedger: 110 }));
  assert.deepEqual((await db.query('select from_addr, auth_nonce from transfers')).rows, [{ from_addr: PAYER, auth_nonce: '77' }]);
});

test('two streams ingest concurrently without blocking each other', async () => {
  const mk = () => fakeRpc({ ...payments([{ ledger: 100 }]), oldestLedger: 50, latestLedger: 110, healthDelayMs: 30 });
  const [a, b] = await Promise.all([run(mk()), ingestOnce({ db, rpc: mk(), stream: `${stream}-b`, watch, startLedger: 100 })]);
  assert.deepEqual([a.status, b.status], ['ok', 'ok']);
});

test('buildFilters makes five topic patterns per address and caps at five addresses', () => {
  const [f, ...rest] = buildFilters(watch);
  assert.equal(rest.length, 0);
  assert.deepEqual(f.contractIds, [SAC]);
  const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');
  const a = new Address(PAY_TO).toScVal().toXDR('base64');
  assert.deepEqual(f.topics, [[sym('transfer'), '*', a, '**'], [sym('transfer'), a, '**'], [sym('mint'), a, '**'], [sym('burn'), a, '**'], [sym('clawback'), a, '**']]);
  const six = Array.from({ length: 6 }, () => Keypair.random().publicKey());
  assert.throws(() => buildFilters({ contractIds: [SAC], addresses: six }), /at most 5 watched addresses/);
  assert.throws(() => buildFilters({ contractIds: Array(6).fill(SAC), addresses: [PAY_TO] }), /at most 5 contract ids/);
});
