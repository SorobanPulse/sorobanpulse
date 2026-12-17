import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const manifests = [new URL('package.json', root), ...readdirSync(new URL('packages/', root))
  .map(p => new URL(`packages/${p}/package.json`, root)).filter(u => existsSync(u))];

test('x402 and stellar-sdk versions are pinned exactly', () => {
  const pinned = /^@x402\/|^@stellar\/stellar-sdk$/;
  let seen = 0;
  for (const m of manifests) {
    const pkg = JSON.parse(readFileSync(m, 'utf8'));
    for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      if (!pinned.test(name)) continue;
      seen++;
      assert.match(String(range), /^\d+\.\d+\.\d+$/, `${m.pathname}: ${name}@${range}`);
    }
  }
  assert.ok(seen > 0);
});
