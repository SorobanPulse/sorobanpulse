import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const npm = (...args: string[]) => execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('packed evidence-core holds only dist, README, LICENSE and package.json', () => {
  npm('run', 'build', '-w', '@sorobanpulse/evidence-core');
  const [pack] = JSON.parse(npm('pack', '--dry-run', '--json', '--ignore-scripts', '-w', '@sorobanpulse/evidence-core'));
  const files: string[] = pack.files.map((f: { path: string }) => f.path).sort();
  assert.ok(files.includes('dist/index.js') && files.includes('dist/index.d.ts') && files.includes('dist/schema.sql'));
  assert.deepEqual(files.filter(f => !f.startsWith('dist/')), ['LICENSE', 'README.md', 'package.json']);
  assert.ok(files.every(f => !/\.ts$/.test(f) || f.endsWith('.d.ts')), 'no TypeScript sources');
  assert.ok(files.every(f => !/test|\.env|fixture/.test(f)), 'no tests, env files or fixtures');
});

test('built evidence-core runs without the source condition and migrates from dist/schema.sql', () => {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const core = await import('./packages/evidence-core/dist/index.js');
    const sql = await import('node:fs').then(fs => fs.readFileSync('./packages/evidence-core/dist/schema.sql', 'utf8'));
    console.log(typeof core.migrate, typeof core.ingestOnce, typeof core.normalizeEvent, sql.includes('CREATE TABLE IF NOT EXISTS transfers'));
  `], { encoding: 'utf8' });
  assert.equal(out.trim(), 'function function function true');
});
