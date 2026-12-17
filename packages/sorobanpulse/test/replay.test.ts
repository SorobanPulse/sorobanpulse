import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '@sorobanpulse/evidence-core';
import { migrateSorobanpulse } from '../src/capture.ts';
import { syntheticFixture, replay, type ReplayRun } from '../src/replay.ts';
import { toEvidenceJson } from '../src/evidence.ts';
import { testDb } from '../../evidence-core/test/helpers.ts';

const drops: (() => Promise<void>)[] = [];
after(async () => { for (const d of drops) await d(); });

async function freshDb() {
  const { db, drop } = await testDb();
  drops.push(drop);
  await migrate(db); await migrateSorobanpulse(db);
  return db;
}

const fixture = syntheticFixture(42);

test('the synthetic fixture is 2,000 events with duplicates, failures and delayed settlements, for two merchants', () => {
  assert.equal(fixture.events, 2000);
  assert.equal(fixture.merchants.length, 2);
  assert.ok(fixture.stats.duplicateMerchantEvents > 0 && fixture.stats.duplicateChainEvents > 0);
  assert.ok(fixture.stats.delayedSettlements > 0);
  for (const m of fixture.merchants) {
    const e = fixture.expected[m.merchantId];
    for (const s of ['PAID_DELIVERED', 'PAID_BUT_REJECTED', 'NOT_PAID', 'SETTLEMENT_UNRESOLVED', 'MISMATCH', 'DUPLICATE_PAYMENT', 'UNCONFIRMED'] as const) {
      assert.ok(e[s] > 0, `${m.merchantId} has no ${s}`);
    }
  }
  assert.deepEqual(syntheticFixture(42), fixture);
});

test('replay totals are identical across orders, a crash and restart, and a second full replay', async () => {
  const runs: ReplayRun[] = [];
  for (const orderSeed of [1, 2, 3]) runs.push(await replay(await freshDb(), fixture, { orderSeed }));
  const crashed = await freshDb();
  runs.push(await replay(crashed, fixture, { orderSeed: 4, crashAfter: 1000 }));
  runs.push(await replay(crashed, fixture, { orderSeed: 5 }));
  for (const r of runs.slice(1)) assert.deepEqual(r.totals, runs[0].totals);
  for (const m of fixture.merchants) {
    const counts = Object.fromEntries(Object.entries(runs[0].totals[m.merchantId].byStatus).map(([s, v]) => [s, v.count]));
    assert.deepEqual(counts, fixture.expected[m.merchantId]);
  }
  assert.doesNotThrow(() => toEvidenceJson(runs));
});
