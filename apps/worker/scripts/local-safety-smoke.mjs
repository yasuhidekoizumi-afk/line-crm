import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = mkdtempSync(resolve(tmpdir(), 'crm-local-smoke-'));
const owner = 'synthetic-owner-' + randomBytes(16).toString('hex');
const staff = 'lh_' + randomBytes(16).toString('hex');
const staffHash = createHash('sha256').update(staff).digest('hex');
const endpoint = 'http://127.0.0.1:8799';
const run = (args) => {
  const result = spawnSync('pnpm', ['exec', 'wrangler', ...args], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  assert.equal(result.status, 0, 'local Wrangler command failed');
};
let worker;
try {
  // Deliberately small synthetic schema matching the routes under test.
  // Never copy, export or connect to a remotely provisioned database.
  const fixture = resolve(temp, 'fixture.sql');
  writeFileSync(fixture, `
    CREATE TABLE staff_members (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, api_key TEXT UNIQUE NOT NULL, api_key_hash TEXT, is_active INTEGER NOT NULL, last_used_at TEXT, key_expires_at TEXT);
    CREATE TABLE auth_audit_log (id TEXT PRIMARY KEY, kind TEXT, outcome TEXT, subject TEXT, path TEXT, method TEXT, country TEXT, ua_hash TEXT);
    CREATE TABLE broadcasts (id TEXT PRIMARY KEY, status TEXT NOT NULL, scheduled_at TEXT);
    CREATE TABLE friend_scenarios (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE friend_reminder_deliveries (friend_reminder_id TEXT, reminder_step_id TEXT);
    INSERT INTO staff_members (id,name,role,api_key,api_key_hash,is_active)
      VALUES ('synthetic-staff','Test staff','staff','revoked:synthetic-staff','${staffHash}',1);
    INSERT INTO broadcasts VALUES ('future-broadcast','scheduled','2099-01-01T00:00:00Z'), ('overdue-broadcast','scheduled','2000-01-01T00:00:00Z');
    INSERT INTO friend_scenarios VALUES ('held-enrollment','paused');
  `);
  // Local D1 is isolated using a fresh persistence directory.
  run(['d1','execute','DB','--local','--file',fixture,'--persist-to',temp]);
  worker = spawn('pnpm', ['exec','wrangler','dev','--local','--ip','127.0.0.1','--port','8799','--persist-to',temp,'--var','API_KEY:' + owner], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (worker.exitCode !== null) throw new Error('Local Worker stopped');
    try {
      if ((await fetch(endpoint + '/openapi.json', { signal: AbortSignal.timeout(1000) })).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(500);
  }
  assert.ok(ready, 'local Worker did not start');
  const request = async (path, method='GET', token, body) => {
    const result = await fetch(endpoint + path, { method, headers: { ...(token ? {Authorization:'Bearer ' + token} : {}), ...(body ? {'Content-Type':'application/json'} : {}) }, ...(body ? {body:JSON.stringify(body)} : {}), signal: AbortSignal.timeout(10000) });
    const json = await result.json();
    return { status: result.status, ...json };
  };
  const base = '/api/emergency';
  assert.equal((await request(base + '/status')).status, 401);
  assert.equal((await request(base + '/stop-broadcasts','POST',staff)).status, 403);
  let status = await request(base + '/status','GET',owner);
  assert.equal(status.status, 200);
  assert.equal(status.data.paused, false);
  assert.equal(status.data.scheduledBroadcasts, 2);
  assert.equal(status.data.pausedScenarioEnrollments, 1);
  assert.equal(status.data.dueOrInvalidBroadcasts, 1);
  assert.equal((await request(base + '/stop-broadcasts','POST',owner)).status, 200);
  status = await request(base + '/status','GET',owner);
  assert.equal(status.data.paused, true);
  assert.equal(status.data.scheduledBroadcasts, 2, 'stop must preserve the reservation');
  assert.equal((await request(base + '/resume-broadcasts','POST',owner)).status, 400);
  assert.equal((await request(base + '/status','GET',owner)).data.paused, true);
  assert.equal((await request(base + '/resume-broadcasts','POST',staff,{acknowledgePendingDeliveries:true})).status, 403);
  assert.equal((await request(base + '/resume-broadcasts','POST',owner,{acknowledgePendingDeliveries:true})).status, 200);
  status = await request(base + '/status','GET',owner);
  assert.equal(status.data.paused, false);
  assert.equal(status.data.scheduledBroadcasts, 2);
  console.log('Local D1 Worker safety smoke passed: authentication, role restrictions, stop/resume, reservations preserved');
} finally {
  if (worker && worker.exitCode === null) {
    worker.kill('SIGTERM');
    await Promise.race([new Promise(resolve => worker.once('exit',resolve)), delay(3000)]);
  }
  rmSync(temp,{recursive:true,force:true});
}
