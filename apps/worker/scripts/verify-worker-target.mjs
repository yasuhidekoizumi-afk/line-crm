import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REHEARSAL_NAME, REHEARSAL_ACCOUNT, REHEARSAL_DB } from './paused-release-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2];
assert.ok(['validation', 'production', 'production-rehearsal'].includes(mode), 'explicit target required');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const redirectPath = resolve(root, '.wrangler/deploy/config.json');
const redirect = read(redirectPath);
assert.equal(typeof redirect.configPath, 'string', 'missing Vite deploy configuration');
const config = read(resolve(dirname(redirectPath), redirect.configPath));
const synthetic = '00000000-0000-4000-8000-000000000001';
const dbs = config.d1_databases ?? [];
assert.equal(dbs.length, 1, 'exactly one D1 binding required');
assert.equal(dbs[0].binding, 'DB', 'incorrect D1 binding');
assert.ok(!config.env || Object.keys(config.env).length === 0, 'build must select a single target');

if (mode === 'validation') {
  assert.equal(config.name, 'crm-local-validation');
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(dbs[0].database_id, synthetic);
  assert.equal(dbs[0].database_name, 'crm-validation-synthetic');
  assert.equal(config.account_id ?? '', '');
  assert.equal(config.r2_buckets?.length ?? 0, 0);
  assert.equal(config.triggers?.crons?.length ?? 0, 0);
  assert.equal(config.routes?.length ?? 0, 0);
  assert.equal(config.services?.length ?? 0, 0);
  assert.equal(Object.keys(config.vars ?? {}).length, 0);
} else {
  const source = read(resolve(root, 'wrangler.json'));
  if (!Array.isArray(config.triggers?.crons) || config.triggers.crons.length !== 0
      || config.keep_vars !== true) {
    throw new Error('Production build must preserve paused cron and dashboard variables');
  }
  // Compare privately supplied settings, without printing their values.
  for (const [actual, expected] of [
    [config.name, source.name],
    [config.account_id, source.account_id],
    [dbs[0].database_id, source.d1_databases[0].database_id],
    [dbs[0].database_name, source.d1_databases[0].database_name],
    [config.r2_buckets?.[0]?.bucket_name, source.r2_buckets[0].bucket_name],
  ]) {
    if (actual !== expected) throw new Error('Production build target changed unexpectedly');
  }
  if (mode === 'production-rehearsal') {
    assert.equal(config.name, REHEARSAL_NAME);
    assert.equal(config.account_id, REHEARSAL_ACCOUNT);
    assert.equal(dbs[0].database_id, REHEARSAL_DB);
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.equal(config.routes?.length ?? 0, 0);
    assert.equal(config.r2_buckets?.[0]?.bucket_name, 'synthetic-only-never-deploy');
  } else if (dbs[0].database_id === synthetic || config.name === 'crm-local-validation' ||
    config.name === REHEARSAL_NAME || config.account_id === REHEARSAL_ACCOUNT || dbs[0].database_id === REHEARSAL_DB) {
    throw new Error('Synthetic configuration cannot be deployed to production');
  }
}
console.log('Verified ' + mode + ' Worker build target');
