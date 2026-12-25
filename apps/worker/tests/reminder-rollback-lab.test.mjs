import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import legacy from './fixtures/rollback-lab/old.mjs';
import candidate from './fixtures/rollback-lab/new.mjs';

// Old fixture generated verbatim from previous main 262862385b1b61848e84242f08adaaddc9b9f4c6.
// The candidate fixture must match the actual current source every time.
test('candidate rollback probe generated from actual helper source', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const generated = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/build-reminder-rollback-lab.mjs', import.meta.url)), 'new', root], { encoding: 'utf8' });
  assert.equal(generated, readFileSync(new URL('./fixtures/rollback-lab/new.mjs', import.meta.url), 'utf8'));
});

test('actual legacy → candidate → legacy: no unconfirmed reminder can be selected after rollback', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec("CREATE TABLE crm_rollback_lab_identity(value TEXT PRIMARY KEY); INSERT INTO crm_rollback_lab_identity VALUES ('synthetic-only-v1')");
  const DB = {
    async batch(stmts) {
      sql.exec('BEGIN');
      try { const results = stmts.map(s => s.execute()); sql.exec('COMMIT'); return results; }
      catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
    prepare(query) {
      const stmt = sql.prepare(query);
      const bound = args => {
        const execute = () => ({ meta: { changes: Number(stmt.run(...args).changes) } });
        return { execute, async run() { return execute(); }, async first() { return stmt.get(...args) ?? null; }, async all() { return { results: stmt.all(...args) }; } };
      };
      return { ...bound([]), bind(...args) { return bound(args); } };
    },
  };
  async function run(worker, path, method = 'GET') {
    const response = await worker.fetch(new Request('https://fixture.invalid' + path, { method, headers: { 'X-CRM-Rollback-Lab': 'synthetic-only' } }), { DB });
    const json = await response.json();
    assert.equal(response.status, 200, JSON.stringify(json));
    assert.equal(json.external_sends, 0);
    return json;
  }
  const original = await run(legacy, '/lab/initialize', 'POST');
  assert.equal(original.due.length, 3);
  const changed = await run(candidate, '/lab/exercise', 'POST');
  assert.equal(changed.due.length, 0);
  assert.equal(changed.duplicate_claims_prevented, true);
  assert.equal(changed.confirmed_deliveries.length, 2);
  const rolled = await run(legacy, '/lab/probe');
  assert.deepEqual(rolled.due, []);
  assert.deepEqual(rolled.states, [{ id: 'lab-cancel', status: 'cancelled' }, { id: 'lab-hold', status: 'cancelled' }, { id: 'lab-ok', status: 'completed' }]);
  assert.deepEqual(rolled.confirmed_deliveries, changed.confirmed_deliveries);
  assert.equal(rolled.confirmed_deliveries.some(row => row.friend_reminder_id === 'lab-hold'), false);
});
