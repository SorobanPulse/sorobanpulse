import { writeFile } from 'node:fs/promises';
import type pg from 'pg';
import { replay, syntheticFixture, type ReplayRun } from '../src/replay.ts';
import { toEvidenceJson } from '../src/evidence.ts';
import { freshSchema } from './server.ts';

const out = new URL('../../../docs/evidence/d2-replay-log.json', import.meta.url);
const fixture = syntheticFixture(Number(process.env.SEED ?? 2026));


const plan = [
  { schema: 'replay_a', orderSeed: 1 },
  { schema: 'replay_b', orderSeed: 2 },
  { schema: 'replay_c', orderSeed: 3, crashAfter: 1000 },
  { schema: 'replay_c', orderSeed: 4 },
];
const runs: (ReplayRun & { schema: string })[] = [];
const pools = new Map<string, pg.Pool>();
for (const p of plan) {
  if (!pools.has(p.schema)) pools.set(p.schema, await freshSchema(p.schema));
  runs.push({ schema: p.schema, ...(await replay(pools.get(p.schema)!, fixture, p)) });
}
for (const pool of pools.values()) await pool.end();
const identical = runs.every(r => toEvidenceJson(r.totals) === toEvidenceJson(runs[0].totals));
await writeFile(out, toEvidenceJson({
  generatedAt: new Date().toISOString(), seed: fixture.seed, events: fixture.events, stats: fixture.stats, expected: fixture.expected,
  identicalTotals: identical, runs,
}));
console.log(`${runs.length} runs, identical totals: ${identical}, wrote ${out.pathname}`);
process.exit(identical ? 0 : 1);
